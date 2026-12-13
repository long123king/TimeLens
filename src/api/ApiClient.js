const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RETRIES = 2;
const RETRY_BASE_MS = 300;

export class ApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

function generateRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * ApiClient — base HTTP client for the dk embedded server.
 *
 * Features:
 * - X-Request-ID header on every request
 * - AbortController-based timeout
 * - Retry with exponential back-off (network errors and 5xx only)
 * - Single-flight queue: requests are processed serially against the
 *   single-threaded dk server (in-flight items are tagged with priority)
 * - Read-through response cache keyed by URL+params. Repeated identical
 *   calls return the stored body and surface as "[cache hit]" in the
 *   request log instead of re-hitting the server. Opt out per-call via
 *   `dedupe: false` for side-effecting endpoints (e.g. executeWindbgCommand).
 * - Persistent cache layer: cache entries are mirrored to IndexedDB so
 *   they survive page reloads and browser sessions. Hydration happens
 *   via `await initPersistence()` at app boot. IDB writes are
 *   fire-and-forget; failures (quota, private mode) silently fall back
 *   to in-memory only.
 * - Structured ApiError from the server's error envelope
 */
import {
  loadAllEntries,
  putEntry,
  deleteEntry,
  deleteByPrefix,
  clearAll as clearPersistentStore,
  MAX_ENTRIES,
  MAX_BYTES,
} from './PersistentCacheStore.js';

export default class ApiClient {
  constructor(baseUrl = '/api') {
    this._baseUrl = baseUrl;
    this._queue = [];           // { id, fn, resolve, reject, priority, label, path }
    this._processing = false;
    this._activeController = null;
    this._activeLabel = '';
    this._activePath = '';     // label of currently-processing item (for debug UI)
    this._activeStart = 0;      // timestamp when current item started
    this._nextId = 1;
    this._history = [];         // [{ id, label, priority, path, startTime, endTime, elapsedMs, status, error? }]
    this._recording = true;
    this._recordingBuffer = []; // [{ path, status, duration, responseBody, responseText }]
    this._interceptor = null;   // StorylineInterceptor instance for replay mode
    this._warnedUrls = new Set(); // dedup "no fixture" warnings in replay mode
    // Response cache: url → { data, responseSize, timestamp }.
    // Keyed by full request URL (path + sorted query string) so every
    // (endpoint, params) tuple has its own entry. Read-through — repeated
    // identical calls return the cached body and surface as "[cache hit]"
    // in the request log instead of hitting the network. Use
    // `cache: false` on _request/_requestText to opt out for side-effecting
    // endpoints (e.g. executeWindbgCommand, stopServer).
    this._cache = new Map();
  }

  /**
   * Wipe every cached response. Call on trace reload, server disconnect,
   * or storyline replay load so stale data isn't surfaced as [cache hit].
   * Clears both the in-memory map and the IndexedDB mirror.
   */
  clearCache() {
    this._cache.clear();
    // Fire-and-forget; IDB errors are already swallowed by the store.
    clearPersistentStore().catch(() => {});
  }

  /**
   * Drop cached entries whose URL starts with `prefix` (relative to
   * `_baseUrl`). Useful when specific data is known to be stale, e.g.
   * a thread's lifetimes shifted after a trace reload. Mirrors to IDB.
   */
  invalidateCache(prefix) {
    const fullPrefix = `${this._baseUrl}${prefix}`;
    for (const url of this._cache.keys()) {
      if (url.startsWith(fullPrefix)) this._cache.delete(url);
    }
    deleteByPrefix(fullPrefix).catch(() => {});
  }

  /**
   * Hydrate the in-memory cache from IndexedDB. Call once at app boot,
   * before any requests fire. Safe to call multiple times — subsequent
   * calls merge new entries without dropping existing ones.
   *
   * Returns the number of entries loaded (0 if IDB unavailable).
   */
  async initPersistence() {
    const entries = await loadAllEntries();
    for (const [url, entry] of entries) {
      // Only hydrate entries that aren't already in memory (e.g. if the
      // constructor ran some requests before init finished).
      if (!this._cache.has(url)) this._cache.set(url, entry);
    }
    return entries.size;
  }

  /**
   * LRU-style soft cap enforcement: drop oldest entries from BOTH the
   * in-memory map and IndexedDB until count and total bytes are within
   * the configured limits. Keeps the two layers in sync so a reload
   * after eviction still serves the surviving entries from cache.
   */
  async _evictOversized() {
    // In-memory side first — fast, no IDB roundtrip.
    let count = this._cache.size;
    let totalBytes = 0;
    for (const entry of this._cache.values()) totalBytes += entry.responseSize || 0;
    if (count <= MAX_ENTRIES && totalBytes <= MAX_BYTES) return 0;

    // Sort oldest-first and drop from the front until under cap.
    const sorted = [...this._cache.entries()].sort(
      (a, b) => (a[1].timestamp ?? 0) - (b[1].timestamp ?? 0),
    );
    let removed = 0;
    for (const [url, entry] of sorted) {
      if (count <= MAX_ENTRIES && totalBytes <= MAX_BYTES) break;
      this._cache.delete(url);
      deleteEntry(url).catch(() => {});
      count--;
      totalBytes -= entry.responseSize || 0;
      removed++;
    }
    return removed;
  }

  drainRecordingBuffer() {
    const buf = this._recordingBuffer;
    this._recordingBuffer = [];
    return buf;
  }

  setInterceptor(interceptor) {
    this._interceptor = interceptor || null;
    // Reset the warned-URL set whenever the interceptor changes so a fresh
    // storyline (or returning to live mode) gets a clean slate.
    this._warnedUrls.clear();
    // Cache is keyed by URL but the response *meaning* depends on which
    // mode (live vs replay) served it. Drop cached bodies so a switch
    // never leaks stale data as a [cache hit].
    this.clearCache();
  }

  /**
   * Cancel all queued (not-yet-started) requests. Does NOT abort the
   * currently-processing request — the single-threaded dk server cannot
   * handle abrupt connection teardown and will crash.
   *
   * Call before starting a priority operation, then call waitForIdle()
   * to let the active request finish naturally.
   */
  drainQueue(reason = 'queue drained') {
    const now = Date.now();
    for (const item of this._queue) {
      item.reject(new ApiError('CANCELLED', reason, 0));
      this._addHistory(item, 'cancelled', now, now, reason);
    }
    this._queue = [];
  }

  _addHistory(item, status, startTime, endTime, detail = '', responseSize = 0, cached = false) {
    const entry = {
      id: item.id,
      label: item.label,
      priority: item.priority,
      path: item._path || item.label || '',
      startTime,
      endTime,
      elapsedMs: endTime - startTime,
      status,
      detail,
      responseSize,
      cached,
    };
    this._history.push(entry);
    if (this._history.length > 200) this._history.shift();
  }

  /**
   * Record a cache hit. Called by DataManager when a request is served
   * from the in-memory cache without going through the network. Pushes a
   * synthetic history entry so the request log can surface it.
   */
  recordCached({ path, label, responseSize }) {
    const now = Date.now();
    const displayLabel = label || path;
    const entry = {
      id: `cache-${now}-${Math.random().toString(36).slice(2, 6)}`,
      label: displayLabel,
      priority: 'normal',
      path,
      startTime: now,
      endTime: now,
      elapsedMs: 0,
      status: 'ok',
      detail: '',
      responseSize,
      cached: true,
    };
    this._history.push(entry);
    if (this._history.length > 200) this._history.shift();
  }

  /**
   * Return current queue state for debugging/visualization.
   */
  dumpQueueState() {
    return {
      processing: this._processing,
      queueLength: this._queue.length,
      activeAborted: this._activeController?.signal?.aborted ?? false,
      activeLabel: this._activeLabel,
      activePath: this._activePath,         // full URL of in-flight request
      activeStart: this._activeStart,
      items: this._queue.map(item => ({
        id: item.id,
        label: item.label,
        _path: item._path || item.label,
        priority: item.priority,
      })),
      history: [...this._history],
    };
  }

  /**
   * Returns a promise that resolves when the queue is fully idle:
   * no item currently processing and no items waiting.
   * Use before enqueuing a priority request to ensure no contending
   * requests are in flight (critical for the single-threaded dk server).
   */
  async waitForIdle(timeoutMs = 5000) {
    if (!this._processing && this._queue.length === 0) return;
    const deadline = Date.now() + timeoutMs;
    while (this._processing) {
      if (Date.now() >= deadline) {
        console.warn('[ApiClient] waitForIdle timed out — proceeding anyway');
        break;
      }
      await new Promise(r => setTimeout(r, 5));
    }
  }

  /** Enqueue a request. priority: 'normal' (default) or 'high'. */
  _enqueue(fn, { priority = 'normal', label = '', _path = '', _cacheable = true } = {}) {
    return new Promise((resolve, reject) => {
      const item = { id: this._nextId++, fn, resolve, reject, priority, label, _path, _cacheable };
      if (priority === 'high') {
        // Insert after any currently-processing item, before other queued items
        const firstNormal = this._queue.findIndex(i => i.priority !== 'high');
        if (firstNormal >= 0) {
          this._queue.splice(firstNormal, 0, item);
        } else {
          this._queue.push(item);
        }
      } else {
        this._queue.push(item);
      }
      this._processQueue();
    });
  }

  async _processQueue() {
    if (this._processing) return;
    this._processing = true;
    while (this._queue.length > 0) {
      const item = this._queue.shift();
      this._activeController = new AbortController();
      this._activeLabel = item.label;
      this._activePath = item._path || item.label;
      this._activeStart = Date.now();
      try {
        const result = await item.fn(this._activeController.signal);
        item.resolve(result);
        const isText = typeof result === 'string';
        const responseSize = isText
          ? result.length
          : (() => { try { return JSON.stringify(result).length; } catch { return 0; } })();
        this._addHistory(item, 'ok', this._activeStart, Date.now(), '', responseSize);
        // Populate the read-through cache so subsequent identical calls
        // become [cache hit] instead of re-hitting the network.
        if (item._cacheable && item._path) {
          const entry = { data: result, responseSize, timestamp: Date.now() };
          this._cache.set(item._path, entry);
          // Mirror to IndexedDB so the cache survives page reloads.
          // Fire-and-forget — quota or IDB errors must not affect the
          // request that just succeeded.
          putEntry(item._path, entry).catch(() => {});
          // Throttle eviction: only check the soft caps occasionally so
          // a burst of requests doesn't trigger many full-table scans.
          if (!this._lastEvictCheck || Date.now() - this._lastEvictCheck > 30_000) {
            this._lastEvictCheck = Date.now();
            this._evictOversized().catch(() => {});
          }
        }
        if (this._recording && !this._interceptor?.active) {
          this._recordingBuffer.push({
            path: item._path || '',
            status: 200,
            duration: Date.now() - this._activeStart,
            responseType: isText ? 'text' : 'json',
            responseBody: isText ? null : result,
            responseText: isText ? result : null,
          });
        }
      } catch (err) {
        item.reject(err);
        this._addHistory(item, 'error', this._activeStart, Date.now(),
          err.message || err.code || String(err), 0);
        if (this._recording && !this._interceptor?.active) {
          this._recordingBuffer.push({
            path: item._path || '',
            status: err.status || 0,
            duration: Date.now() - this._activeStart,
            responseBody: null,
          });
        }
      } finally {
        this._activeController = null;
        this._activeLabel = '';
      }
    }
    this._processing = false;
  }

  // ---- public route methods -----------------------------------------------

  getServerStatus() {
    // Never cache — ConnectionMonitor polls every 15s and the response
    // must reflect the live server state (online/offline, uptime, etc.).
    return this._request('/server/status', { dedupe: false });
  }

  getCallstack({ major, minor, threadId } = {}) {
    const parts = [];
    if (major != null) parts.push(`major=${encodeURIComponent(String(major))}`);
    if (minor != null) parts.push(`minor=${encodeURIComponent(String(minor))}`);
    if (threadId != null) {
      parts.push(`thread_id=${encodeURIComponent(String(threadId))}`);
      parts.push(`threadId=${encodeURIComponent(String(threadId))}`);
    }
    return this._request(`/callstack?${parts.join('&')}`, {
      maxRetries: 0,
      timeoutMs: 10000,
    });
  }

  getPageSvg({ major, minor, threadId, address, dark = true } = {}) {
    const parts = [];
    if (major != null) { parts.push(`major=${encodeURIComponent(String(major))}`); parts.push(`minor=${encodeURIComponent(String(minor ?? 0))}`); }
    if (threadId != null) { parts.push(`thread_id=${encodeURIComponent(String(threadId))}`); parts.push(`threadId=${encodeURIComponent(String(threadId))}`); }
    if (address) parts.push(`address=${encodeURIComponent(String(address))}`);
    if (!dark) parts.push('dark=0');
    return this._requestText(`/page/svg?${parts.join('&')}`, { maxRetries: 0, timeoutMs: 10000 });
  }

  getRegisters({ major, minor, threadId } = {}) {
    const parts = [];
    if (major != null) { parts.push(`major=${encodeURIComponent(String(major))}`); parts.push(`minor=${encodeURIComponent(String(minor ?? 0))}`); }
    if (threadId != null) { parts.push(`thread_id=${encodeURIComponent(String(threadId))}`); parts.push(`threadId=${encodeURIComponent(String(threadId))}`); }
    return this._request(`/registers?${parts.join('&')}`, { maxRetries: 0, timeoutMs: 10000 });
  }

  getPage({ major, minor, threadId, address } = {}) {
    const parts = [];
    if (major != null) { parts.push(`major=${encodeURIComponent(String(major))}`); parts.push(`minor=${encodeURIComponent(String(minor ?? 0))}`); }
    if (threadId != null) { parts.push(`thread_id=${encodeURIComponent(String(threadId))}`); parts.push(`threadId=${encodeURIComponent(String(threadId))}`); }
    if (address) parts.push(`address=${encodeURIComponent(String(address))}`);
    return this._request(`/page?${parts.join('&')}`, { maxRetries: 0, timeoutMs: 10000 });
  }

  getPageRender({ major, minor, threadId, address } = {}) {
    const parts = [];
    if (major != null) { parts.push(`major=${encodeURIComponent(String(major))}`); parts.push(`minor=${encodeURIComponent(String(minor ?? 0))}`); }
    if (threadId != null) { parts.push(`thread_id=${encodeURIComponent(String(threadId))}`); parts.push(`threadId=${encodeURIComponent(String(threadId))}`); }
    if (address) parts.push(`address=${encodeURIComponent(String(address))}`);
    return this._request(`/page/render?${parts.join('&')}`, { maxRetries: 0, timeoutMs: 10000 });
  }

  // Code-page render: returns bytes + disasm only, no annotations.
  // The frontend is expected to have already determined the page type
  // (via PE-section inspection) before calling this.
  getPageRenderCode({ major, minor, threadId, address } = {}) {
    const parts = [];
    if (major != null) { parts.push(`major=${encodeURIComponent(String(major))}`); parts.push(`minor=${encodeURIComponent(String(minor ?? 0))}`); }
    if (threadId != null) { parts.push(`thread_id=${encodeURIComponent(String(threadId))}`); parts.push(`threadId=${encodeURIComponent(String(threadId))}`); }
    if (address) parts.push(`address=${encodeURIComponent(String(address))}`);
    return this._request(`/page/render/code?${parts.join('&')}`, { maxRetries: 0, timeoutMs: 10000 });
  }

  // Data-page render: returns bytes + annotations only, no disasm.
  getPageRenderData({ major, minor, threadId, address } = {}) {
    const parts = [];
    if (major != null) { parts.push(`major=${encodeURIComponent(String(major))}`); parts.push(`minor=${encodeURIComponent(String(minor ?? 0))}`); }
    if (threadId != null) { parts.push(`thread_id=${encodeURIComponent(String(threadId))}`); parts.push(`threadId=${encodeURIComponent(String(threadId))}`); }
    if (address) parts.push(`address=${encodeURIComponent(String(address))}`);
    return this._request(`/page/render/data?${parts.join('&')}`, { maxRetries: 0, timeoutMs: 10000 });
  }

  getMemory({ start, end } = {}) {
    return this._request(`/memory?start=${encodeURIComponent(String(start ?? '0x0'))}&end=${encodeURIComponent(String(end ?? '0xFFFFFFFFFFFFFFFF'))}`, { maxRetries: 0, timeoutMs: 60000 });
  }

  getEvents({ startTime, endTime, type } = {}) {
    let url = `/events?start_time=${encodeURIComponent(String(startTime ?? 0))}&end_time=${encodeURIComponent(String(endTime ?? 10000))}`;
    if (type) url += `&type=${encodeURIComponent(String(type))}`;
    return this._request(url, { maxRetries: 0, timeoutMs: 30000 });
  }

  getTraceInfo() {
    return this._request('/ttd/trace-info');
  }

  getModules() {
    return this._request('/ttd/modules');
  }

  getThreads() {
    return this._request('/ttd/threads');
  }

  getMemoryLayout() {
    return this._request('/memory/layout');
  }

  getEnvironment() {
    return this._request('/environment');
  }

  getPe(imageBase = '') {
    const suffix = imageBase ? `?imageBase=${encodeURIComponent(String(imageBase).trim())}` : '';
    return this._request(`/pe${suffix}`);
  }

  getMemAccess({ startAddr, endAddr, mode = 'W',
                 timeStartMajor, timeStartMinor, timeEndMajor, timeEndMinor,
                 timeStartPct, timeEndPct, timeoutMs = 60000, maxResults = 5000 } = {}) {
    const safeMode = ['R', 'W', 'RW', 'E', 'C'].includes(mode) ? mode : 'W';
    const s = String(startAddr ?? '').trim();
    const e = String(endAddr ?? '').trim();
    let url = `/ttd/mem-access?start_addr=${encodeURIComponent(s)}&end_addr=${encodeURIComponent(e)}&mode=${encodeURIComponent(safeMode)}`;
    // Build a compact label for queue display
    const addrLabel = `${s.substring(0, 18)}–${e.substring(0, 18)}`;
    const rangeParts = [];
    if (timeStartPct !== undefined) rangeParts.push(`${Number(timeStartPct)}%`);
    if (timeEndPct !== undefined) rangeParts.push(`${Number(timeEndPct)}%`);
    const rangeLabel = rangeParts.length ? `[${rangeParts.join('–')}]` : '';
    const displayLabel = `mem-access ${safeMode} ${addrLabel} ${rangeLabel}`.trim();
    if (timeStartMajor != null) url += `&timeStartMajor=${encodeURIComponent(String(timeStartMajor))}`;
    if (timeStartMinor != null) url += `&timeStartMinor=${encodeURIComponent(String(timeStartMinor))}`;
    if (timeEndMajor != null) url += `&timeEndMajor=${encodeURIComponent(String(timeEndMajor))}`;
    if (timeEndMinor != null) url += `&timeEndMinor=${encodeURIComponent(String(timeEndMinor))}`;
    if (timeStartPct !== undefined) url += `&timeStartPct=${encodeURIComponent(Number(timeStartPct))}`;
    if (timeEndPct !== undefined) url += `&timeEndPct=${encodeURIComponent(Number(timeEndPct))}`;
    if (timeoutMs !== undefined) url += `&timeoutMs=${encodeURIComponent(Number(timeoutMs))}`;
    url += `&maxResults=${encodeURIComponent(Number.isFinite(maxResults) ? Math.max(1, Math.min(5000, maxResults)) : 5000)}`;
    url += '&noLimit=true';
    return this._request(url,
      {
        maxRetries: 0,
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 60000,
        priority: 'high',
        label: displayLabel,
      },
    );
  }

  getLifetimeEvents() {
    return this._request('/ttd/events/lifetime', {
      maxRetries: 0,
      timeoutMs: 15000,
    });
  }

  searchStrings(query, limit = 100) {
    const encodedQuery = encodeURIComponent(String(query ?? '').trim());
    const safeLimit = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(500, Number(limit))) : 100;
    return this._request(`/strings?q=${encodedQuery}&limit=${safeLimit}`, {
      maxRetries: 0,
      timeoutMs: 30000,
    });
  }

  queryModel(expression, { depth = 2 } = {}) {
    const expr = encodeURIComponent(String(expression ?? '').trim());
    const safeDepth = Number.isFinite(Number(depth)) ? Math.max(0, Math.min(8, Number(depth))) : 2;
    return this._request(`/model?expr=${expr}&depth=${safeDepth}`, {
      maxRetries: 0,
      timeoutMs: 30000,
    });
  }

  executeWindbgCommand(command) {
    const encodedCommand = encodeURIComponent(command);
    // Side-effecting: don't cache (running !r a second time would re-run
    // the command and might mutate dk state). dedupe: false also blocks
    // retries — executing the same command twice is worse than failing once.
    return this._request(`/command/execute?command=${encodedCommand}`, {
      maxRetries: 0,
      timeoutMs: 30000,
      dedupe: false,
    });
  }

  searchFunctionCalls(target, limit = 200) {
    const encodedTarget = encodeURIComponent(target);
    return this._request(`/function-calls?target=${encodedTarget}&limit=${limit}`, {
      maxRetries: 0,
      timeoutMs: 30000,
    });
  }

  stopServer() {
    // Stop is a command endpoint; avoid retries to prevent duplicate requests.
    return this._request('/server/stop', { maxRetries: 0, dedupe: false });
  }

  // ---- internals -----------------------------------------------------------

  async _request(path, {
    maxRetries = DEFAULT_MAX_RETRIES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    dedupe = true,
    priority = 'normal',
    label = null,
  } = {}) {
    const url = `${this._baseUrl}${path}`;
    const displayLabel = label ?? path.substring(0, 60);
    const cacheable = dedupe !== false;

    // Cache hit: return the stored body, log a [cache hit] history entry,
    // and skip the network entirely. Cache is read-through — entries are
    // populated on the first successful response (see _processQueue).
    if (cacheable) {
      const hit = this._cache.get(url);
      if (hit) {
        this.recordCached({ path: url, label: displayLabel, responseSize: hit.responseSize });
        return hit.data;
      }
    }

    return this._enqueue(
      (signal) => this._doRequestWithRetry(url, maxRetries, timeoutMs, 'json', signal),
      { priority, label: displayLabel, _path: url, _cacheable: cacheable },
    );
  }

  async _requestText(path, {
    maxRetries = DEFAULT_MAX_RETRIES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    priority = 'normal',
    label = null,
  } = {}) {
    const url = `${this._baseUrl}${path}`;
    const displayLabel = label ?? path.substring(0, 60);

    // Same read-through cache as _request (always enabled for text reads).
    const hit = this._cache.get(url);
    if (hit) {
      this.recordCached({ path: url, label: displayLabel, responseSize: hit.responseSize });
      return hit.data;
    }

    return this._enqueue(
      (signal) => this._doRequestWithRetry(url, maxRetries, timeoutMs, 'text', signal),
      { priority, label: displayLabel, _path: url, _cacheable: true },
    );
  }

  async _doRequestWithRetry(url, maxRetries, timeoutMs, responseType = 'json', queueSignal = null) {
    const requestId = generateRequestId();
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, RETRY_BASE_MS * Math.pow(2, attempt - 1)));
      }

      try {
        const response = await this._fetchWithTimeout(url, requestId, timeoutMs, queueSignal);
        const body = responseType === 'text' ? await response.text() : await response.json();

        if (!response.ok) {
          const envelope = responseType === 'text' ? null : body?.error;
          throw new ApiError(
            envelope?.code ?? 'HTTP_ERROR',
            envelope?.message ?? `HTTP ${response.status}`,
            response.status,
          );
        }

        return body;
      } catch (err) {
        lastError = err;
        if (err instanceof ApiError && err.status < 500) break;
        if (err.name === 'AbortError') break;
      }
    }

    throw lastError;
  }

  async _fetchWithTimeout(url, requestId, timeoutMs, _queueSignal = null) {
    if (this._interceptor?.active) {
      const fixture = this._interceptor.intercept(url);
      if (fixture) {
        await new Promise((r) => setTimeout(r, 20));
        const body = fixture.text ?? JSON.stringify(fixture.body);
        return new Response(body, {
          status: fixture.status,
          headers: { 'content-type': fixture.contentType || 'application/json' },
        });
      }
      // Replay mode: the interceptor is active but had no fixture for this
      // URL. Rather than 404-ing against the static host, return an empty
      // 200 and log a single deduped warning so missing fixtures show up in
      // the console instead of as raw network failures.
      if (!this._warnedUrls.has(url)) {
        this._warnedUrls.add(url);
        console.warn(`[ApiClient] replay: no fixture for ${url} — returning empty payload`);
      }
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, {
        headers: { 'X-Request-ID': requestId },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
