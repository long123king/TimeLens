/**
 * HomeView – Minimal "not connected" placeholder.
 *
 * The Home tab's main content (module lanes, thread lanes, x-axis, minimap)
 * is rendered by the shared Pixi Timeline view directly into #pixi-canvas.
 * The module treemap header panel (#timeline-modules) is rendered by
 * App.js _renderTimelineModules(). This view only renders the
 * "not connected" placeholder shown before the dk server is reachable.
 */

export default class HomeView {
  constructor(container) {
    this._container = container;
    this._active = false;
    this._connected = false;
    this._uptimeMs = null;
    this._trace = null;
    this._modules = [];
    this._threads = [];
    this._activeThreadId = null;
    this.onNavigate = null;
    this.onThreadRowClick = null;
    this._buildShell();
  }

  setActive(active) { this._active = active; }

  setDisconnected() {
    this._connected = false;
    this._uptimeMs = null;
    this._renderPlaceholder();
  }

  setTraceInfo(trace) {
    this._trace = trace;
    if (trace?.available) this._showContent();
    else this._renderPlaceholder();
  }

  setThreads(threads, activeThreadId) {
    this._threads = threads ?? [];
    this._activeThreadId = activeThreadId;
  }

  setConnectionStatus(connected, uptimeMs) {
    this._connected = connected;
    this._uptimeMs = uptimeMs;
  }

  _buildShell() {
    this._container.classList.add('hm-root');
    this._container.innerHTML = [
      '<div class="hm-placeholder" id="hm-placeholder">',
      '  <div class="hm-placeholder-icon">◎</div>',
      '  <div class="hm-placeholder-text">Not connected</div>',
      '</div>',
    ].join('');

    this._placeholderEl = this._container.querySelector('#hm-placeholder');

    this._renderPlaceholder();
  }

  _renderPlaceholder() {
    if (this._placeholderEl) this._placeholderEl.style.display = 'flex';
  }

  _showContent() {
    if (this._placeholderEl) this._placeholderEl.style.display = 'none';
  }
}