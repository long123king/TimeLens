/**
 * HomeStatsView — Static usage hints for the Home tab's right dock.
 * Pure static content; no data wiring.
 */

export default class HomeStatsView {
  constructor(container) {
    this._container = container;
    this._buildShell();
  }

  setActive(active) {
    // CSS controls display via #app[data-active-tab="home"] rules.
    if (!active) this._container.style.display = 'none';
    else this._container.style.display = '';
  }

  // Lifecycle setters retained for App.js wiring symmetry — no-op since
  // this view only renders static hints.
  setTraceInfo(_trace) {}
  setTraceBounds(_bounds) {}
  setModules(_modules) {}
  setThreads(_threads) {}
  setConnectionStatus(_connected, _uptimeMs) {}
  setDisconnected() {}

  _buildShell() {
    this._container.innerHTML = [
      '<div class="panel-title">Usage Hints</div>',
      '<ul class="hs-hints">',
      '  <li>Click a thread row on the left to open its flame playground.</li>',
      '  <li>Click a thread lane on Timeline tab to do the same.</li>',
      '  <li>Use flame-timeline tab to inspect call stacks at any position.</li>',
      '  <li>Use Memory Layout / Page Memory / PE tabs for memory analysis.</li>',
      '  <li>Use the Flame Graph tab for a multi-thread flame view.</li>',
      '  <li>Use the Replay bar at the bottom to step through recorded sessions.</li>',
      '</ul>',
    ].join('');
  }
}