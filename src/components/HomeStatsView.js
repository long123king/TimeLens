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
        path: state.activeLabel,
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

    // Skip re-render if nothing changed (cheap dedupe on row count + head + tail).
    const head = visible[0];
    const tail = visible[visible.length - 1];
    const signature = visible.length + ':' +
      (head?.kind ?? '') + ':' + (head?.startTime ?? 0) + ':' + (head?.elapsedMs ?? 0) + '|' +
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
    const path = this._trimPath(row.path || row.label || '');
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
      `  <span class="hs-path">${this._esc(path)}</span>`,
      `  <span class="hs-meta">`,
      `    <span class="hs-size" title="response size">${size}</span>`,
      `    <span class="hs-elapsed" title="round-trip">${elapsed}</span>`,
      `  </span>`,
      `</div>`,
    ].join('');
  }

  _trimPath(rawPath) {
    // Strip leading /api (matches ApiClient._baseUrl) and any origin prefix
    // like http://localhost:8080 so only the informative path+query remains.
    let s = String(rawPath || '');
    s = s.replace(/^https?:\/\/[^/]+/, '');
    s = s.replace(/^\/api/, '');
    if (s.length <= POLL_PATH_BUDGET) return s || '/';
    // Keep the tail (path params and query are usually the interesting part)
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