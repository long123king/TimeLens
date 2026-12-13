/**
 * HomeStatsView — Compact request log for the Home tab's right dock.
 * Shows live queued/in-flight requests plus recent request history
 * (timestamp · path · status · size · elapsed) on a single line each,
 * newest at top, auto-scrolling as new entries arrive.
 */

const POLL_INTERVAL_MS = 300;
const POLL_PATH_BUDGET = 42;     // chars of path allowed on a single line
const MAX_RESP_QUEUE_LEN = 4;    // in-flight + queued rows pinned on top

export default class HomeStatsView {
  constructor(container, apiClient) {
    this._container = container;
    this._apiClient = apiClient;
    this._timer = null;
    this._seenIds = new Set();   // dedupe poll re-renders
    this._buildShell();
    this._timer = setInterval(() => this._refresh(), POLL_INTERVAL_MS);
  }

  setActive(active) {
    if (!active) this._container.style.display = 'none';
    else this._container.style.display = '';
  }

  setDisconnected() {
    if (this._list) this._list.innerHTML = '';
    if (this._empty) this._empty.style.display = 'block';
    if (this._summary) this._summary.textContent = '💾 0 of 0 served from cache';
  }

  destroy() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  // -------------------------------------------------------------------

  _buildShell() {
    this._container.classList.add('hs-root');
    this._container.innerHTML = [
      '<div class="hs-summary" id="hs-summary">💾 0 of 0 served from cache</div>',
      '<div class="hs-list" id="hs-list"></div>',
      '<div class="hs-empty" id="hs-empty">No requests yet</div>',
    ].join('');

    this._summary = this._container.querySelector('#hs-summary');
    this._list = this._container.querySelector('#hs-list');
    this._empty = this._container.querySelector('#hs-empty');
  }

  _refresh() {
    if (!this._apiClient) return;
    const state = this._apiClient.dumpQueueState?.();
    if (!state) return;

    const rows = [];
    // In-flight + queued items first (so they stay visible while pending)
    if (state.processing && state.activeLabel) {
      rows.push({
        kind: 'active',
        label: state.activeLabel,
        // Prefer the FULL URL (activePath) over the truncated label.
        // The label is chopped to 60 chars in ApiClient and parsing it
        // produces duplicate `tid=full, tid=truncated` pairs.
        path: state.activePath || state.activeLabel,
        startTime: state.activeStart,
      });
    }
    for (const item of (state.items ?? []).slice(0, MAX_RESP_QUEUE_LEN)) {
      rows.push({
        kind: 'queued',
        label: item.label,
        path: item._path || item.label,
        priority: item.priority,
      });
    }
    // History entries — newest first
    const history = (state.history ?? []).slice().reverse();
    for (const entry of history) {
      rows.push({
        kind: entry.status,
        cached: !!entry.cached,
        label: entry.label,
        path: entry.path,
        startTime: entry.startTime,
        elapsedMs: entry.elapsedMs,
        responseSize: entry.responseSize ?? 0,
        detail: entry.detail,
      });
    }
    // Render every row we have. The list container scrolls when its
    // content overflows (CSS overflow-y: auto on .hs-list); capping here
    // would leave unused empty space at the bottom of the panel.
    const visible = rows;

    // Skip re-render if nothing changed. Signature includes the head's
    // path/label (truncated) so a same-kind, same-elapsed entry that
    // produces a different formatted path still triggers a re-render.
    const head = visible[0];
    const tail = visible[visible.length - 1];
    const signature = visible.length + ':' +
      (head?.kind ?? '') + ':' + (head?.startTime ?? 0) + ':' + (head?.elapsedMs ?? 0) +
      ':' + (head?.path ?? '').slice(-30) + ':' + (head?.label ?? '').slice(-20) + '|' +
      (tail?.kind ?? '') + ':' + (tail?.startTime ?? 0) + ':' + (tail?.elapsedMs ?? 0);
    if (signature === this._lastSig) return;
    this._lastSig = signature;

    // Cache summary: count cache hits vs total in the history window.
    // The history buffer is capped (200 entries), so this is a moving
    // window — useful as a sanity check that the cache is firing.
    let cachedCount = 0;
    let totalCompleted = 0;
    for (const row of visible) {
      if (row.kind === 'active' || row.kind === 'queued') continue;
      totalCompleted++;
      if (row.cached) cachedCount++;
    }
    if (this._summary) {
      const pct = totalCompleted > 0 ? Math.round((cachedCount / totalCompleted) * 100) : 0;
      this._summary.textContent =
        `💾 ${cachedCount} of ${totalCompleted} served from cache (${pct}%)`;
    }

    this._empty.style.display = visible.length === 0 ? 'block' : 'none';
    if (visible.length === 0) {
      this._list.innerHTML = '';
      return;
    }

    const html = visible.map(row => this._renderRow(row)).join('');
    this._list.innerHTML = html;
  }

  _renderRow(row) {
    const timeStr = row.startTime ? this._formatTime(row.startTime) : '  --:--  ';
    const pathHtml = this._formatRequestHtml(row.path || '', row.label);
    const elapsed = this._formatElapsed(row);
    const size = this._formatSize(row.responseSize);

    let icon, statusCls, badge;
    if (row.kind === 'active') {
      icon = '⋯'; statusCls = 'hs-row-active'; badge = 'busy';
    } else if (row.kind === 'queued') {
      icon = '⌛'; statusCls = 'hs-row-queued'; badge = 'queued';
    } else if (row.cached) {
      // Cache hit: same row layout, but mark with a different status class so
      // CSS can paint the elapsed cell green with "[cache hit]" text.
      icon = '✓'; statusCls = 'hs-row-cached'; badge = 'cached';
    } else if (row.kind === 'ok') {
      icon = '✓'; statusCls = 'hs-row-ok'; badge = 'ok';
    } else if (row.kind === 'error') {
      icon = '✕'; statusCls = 'hs-row-err'; badge = 'err';
    } else if (row.kind === 'cancelled') {
      icon = '◌'; statusCls = 'hs-row-cancelled'; badge = 'cancel';
    } else {
      icon = '·'; statusCls = ''; badge = '';
    }

    return [
      `<div class="hs-row ${statusCls}" title="${this._esc(row.path || row.label || '')}">`,
      `  <span class="hs-time">${timeStr}</span>`,
      `  <span class="hs-icon">${icon}</span>`,
      `  <span class="hs-path">${pathHtml}</span>`,
      `  <span class="hs-meta">`,
      `    <span class="hs-size" title="response size">${size}</span>`,
      `    <span class="hs-elapsed" title="round-trip">${elapsed}</span>`,
      `  </span>`,
      `</div>`,
    ].join('');
  }

  /**
   * Format a request URL into a sequence of `{type, text}` tokens that
   * `_formatRequestHtml` wraps in colored spans. Token types:
   *   - 'cat'    — request category (e.g. "callstack", "page", "pe")
   *   - 'punct'  — punctuation (parens, commas, equals)
   *   - 'key'    — parameter key (e.g. "pos", "tid")
   *   - 'val'    — parameter value, generic (e.g. "150:0", "2")
   *   - 'num'    — value that's a number (digits only)
   *   - 'hex'    — value that's a hex address (0x...)
   *   - 'pct'    — value ending in '%'
   *   - 'str'    — value that's a quoted/encoded string
   * The types drive the CSS classes for syntax coloring.
   */
  _formatRequest(rawPath, label) {
    if (!rawPath || rawPath === '/') {
      return [{ type: 'cat', text: '/' }];
    }
    // Pre-formatted labels (e.g. "mem-access W 0x100–0x200 [10%–50%]") are
    // already compact — pass them through as a single 'str' token.
    if (label && /^[a-z][\w./\-]*\s/.test(label) && !rawPath.includes(label)) {
      return [{ type: 'str', text: label }];
    }
    // Defensive: if the label looks like a TRUNCATED URL (same shape as
    // rawPath but a prefix of it — usually because ApiClient chops
    // displayLabel to 60 chars), parse the FULL path instead. This
    // prevents the formatter from emitting duplicate `tid=full,
    // tid=truncated` pairs when the path has matched `thread_id` and
    // `threadId` query keys with the same full value.
    if (label && label !== rawPath && rawPath.startsWith(label)) {
      // label is a prefix of rawPath (i.e. truncated) — use the full path.
      label = null;
    }
    let s = String(rawPath);
    s = s.replace(/^https?:\/\/[^/]+/, '');
    s = s.replace(/^\/api/, '');
    if (!s || s === '/') return [{ type: 'cat', text: '/' }];

    const qIdx = s.indexOf('?');
    const pathPart = (qIdx >= 0 ? s.substring(0, qIdx) : s).replace(/^\/+/, '');
    const queryPart = qIdx >= 0 ? s.substring(qIdx + 1) : '';
    if (!pathPart) return [{ type: 'cat', text: '/' }];

    const params = {};
    if (queryPart) {
      for (const pair of queryPart.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        const k = eq >= 0 ? pair.substring(0, eq) : pair;
        const v = eq >= 0 ? decodeURIComponent(pair.substring(eq + 1)) : '';
        params[k] = v;
      }
    }

    // Category: last 1-2 segments of the path. `/ttd/mem-access` → `mem-access`.
    const segments = pathPart.split('/').filter(Boolean);
    const category = segments.length >= 2
      ? segments.slice(-2).join('/')
      : segments[segments.length - 1] || pathPart;

    const KEY_ALIAS = {
      major: 'pos', minor: null,
      thread_id: 'tid', threadId: 'tid', tid: 'tid',
      start_addr: 'a0', end_addr: 'a1',
      timeStartMajor: 't0M', timeStartMinor: 't0m',
      timeEndMajor: 't1M', timeEndMinor: 't1m',
      timeStartPct: 't0%', timeEndPct: 't1%',
      maxResults: 'max', timeoutMs: 'ms',
      module: 'mod', function: 'fn',
      expr: 'expr', depth: 'd',
      q: 'q', limit: 'n',
      command: 'cmd',
      address: '',
      imageBase: '',
    };

    const tokens = [{ type: 'cat', text: category }];
    const paramPairs = []; // each: { key?: {type,text}, val: {type,text} }
    const seen = new Set();
    const seenAliasValue = new Set();

    if (params.major != null || params.minor != null) {
      const maj = params.major ?? '';
      const min = params.minor ?? '0';
      paramPairs.push({
        key: { type: 'key', text: 'pos' },
        val: this._classifyValue(`${maj}:${min}`),
      });
      seen.add('major'); seen.add('minor');
    }
    for (const [k, v] of Object.entries(params)) {
      if (seen.has(k)) continue;
      seen.add(k);
      const alias = KEY_ALIAS[k];
      if (alias === null) continue;
      const displayKey = alias;
      const displayVal = String(v ?? '');
      const dedupeKey = displayKey === '' ? `=${displayVal}` : `${displayKey}=${displayVal}`;
      if (seenAliasValue.has(dedupeKey)) continue;
      seenAliasValue.add(dedupeKey);
      paramPairs.push({
        key: displayKey === '' ? null : { type: 'key', text: displayKey },
        val: this._classifyValue(displayVal),
      });
    }
    if (paramPairs.length === 0) return tokens;
    return [
      ...tokens,
      { type: 'punct', text: '(' },
      ...this._joinPairs(paramPairs),
      { type: 'punct', text: ')' },
    ];
  }

  /**
   * Classify a value token by its content — hex, number, percent, or
   * generic string. Drives the CSS class for syntax coloring.
   */
  _classifyValue(v) {
    if (!v) return { type: 'val', text: v };
    if (/^0x[0-9a-fA-F]+$/.test(v)) return { type: 'hex', text: v };
    if (/%$/.test(v)) return { type: 'pct', text: v };
    if (/^-?\d+(\.\d+)?$/.test(v)) return { type: 'num', text: v };
    return { type: 'val', text: v };
  }

  /**
   * Render an array of {key?, val} pairs into the inner tokens. Each
   * pair becomes `[key, punct-=] val` (or just `val` if key is null for
   * bare-value pairs), separated by `, ` punct tokens. The result is a
   * flat array of typed tokens that `_formatRequestHtml` wraps in
   * colored spans.
   */
  _joinPairs(pairs) {
    const out = [];
    for (let i = 0; i < pairs.length; i++) {
      if (i > 0) out.push({ type: 'punct', text: ', ' });
      const p = pairs[i];
      if (p.key) {
        out.push(p.key);
        out.push({ type: 'punct', text: '=' });
      }
      out.push(p.val);
    }
    return out;
  }

  /** Render an array of tokens to HTML spans, escaped per text. */
  _formatRequestHtml(rawPath, label) {
    const tokens = this._formatRequest(rawPath, label);
    return tokens.map(t => `<span class="hs-tok-${t.type}">${this._esc(t.text)}</span>`).join('');
  }

  _trimPath(rawPath) {
    // Legacy fallback for non-URL strings or malformed inputs. New code
    // uses _formatRequest above.
    let s = String(rawPath || '');
    s = s.replace(/^https?:\/\/[^/]+/, '');
    s = s.replace(/^\/api/, '');
    if (s.length <= POLL_PATH_BUDGET) return s || '/';
    return '…' + s.slice(-(POLL_PATH_BUDGET - 1));
  }

  _formatTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  }

  _formatElapsed(row) {
    if (row.kind === 'active') {
      const ms = Date.now() - (row.startTime || Date.now());
      return `${this._ms(ms)}*`;
    }
    if (row.kind === 'queued') return '—';
    if (row.cached) return '[cache hit]';
    return `${this._ms(row.elapsedMs || 0)}`;
  }

  _ms(ms) {
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(2)}s`;
  }

  _formatSize(bytes) {
    if (!bytes || bytes <= 0) return '—';
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
  }

  _esc(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}