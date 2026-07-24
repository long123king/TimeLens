/**
 * TimelineFlameView — single-thread flame graph that spans the full thread
 * lifetime. Two orthogonal control layers:
 *
 *   1. Viewport move  (mouse: wheel + drag)
 *      - Changes _viewportOffset only.
 *      - Updates the SVG viewBox x coordinate. The rendered whole-lifetime
 *        tree stays untouched — no fetch, no rebuild, no DOM diff.
 *
 *   2. Viewport zoom  (toolbar slider)
 *      - Changes _viewportScale only.
 *      - Updates the SVG viewBox width. The rendered tree stays the same;
 *        the user sees a scaled view of it (zoom in narrows the viewBox).
 *      - Range: 0.25× to 1000×.
 *
 * Vertical: the SVG fills the canvas host height, the bottom row of the
 * tree is anchored at the bottom of the SVG, and the row height auto-
 * compresses when the tree is deeper than the available space — so the
 * bottom row never shifts vertically no matter how the tree grows.
 *
 * Sample density: the target is 24 callstacks per viewport. After every
 * viewport change the view checks how many of the desired positions in
 * the visible range are already cached; the missing ones are fetched in
 * a single batch call (no one-at-a-time progressive loop) and cached by
 * position key (never re-fetched). The total cache is capped at
 * 24 × 1000 = 24 000 samples per thread (24 per screen at 1000× zoom).
 *
 * The x-axis strip below the toolbar visualizes the visible viewport
 * range. It is read-only — pan/zoom is via mouse + slider.
 */

import {
  computePositionsInRange,
  positionToFraction,
  posAtFraction,
  buildPositionFlameTree,
  renderPositionFlameRow,
  formatPos,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_FONT_SIZE,
  DEFAULT_MIN_BOX_WIDTH,
} from '../utils/FlameGraphRender.js';

const ROW_HEIGHT = 22;
const FONT_SIZE = 11;
const MIN_BOX_WIDTH = 2.0;
const AXIS_HEIGHT = 28;

const TARGET_SAMPLES_PER_VIEWPORT = 24;
const MAX_LIFETIME_SAMPLES = TARGET_SAMPLES_PER_VIEWPORT * 1000;
const INITIAL_OVERVIEW_SAMPLES = 16;
const FETCH_BATCH_CAP = 256;

const VIEWPORT_SCALE_MIN = 0.25;
const VIEWPORT_SCALE_MAX = 1000;
// Logarithmic slider: s∈[0,1] → scale = 2^(-2 + 12·s)
//   s=0    → 0.25×
//   s≈0.5  → 1.0×
//   s=1    → 1024× (clamped to 1000)
const SLIDER_LOG2_MIN = Math.log2(VIEWPORT_SCALE_MIN);
const SLIDER_LOG2_MAX = Math.log2(VIEWPORT_SCALE_MAX);
const VIEWPORT_SLIDER_MIN = 0;
const VIEWPORT_SLIDER_MAX = 1;
const VIEWPORT_SLIDER_STEP = 0.005;

const DENSITY_DEBOUNCE_MS = 60;

export default class TimelineFlameView {
  constructor(container) {
    this._container = container;
    this._active = false;

    // Callbacks wired by App
    this.onGetTraceBounds = null;
    this.onGetThreads = null;
    this.onGetThreadLifetimes = null;
    this.onGetActiveThreadId = null;
    this.onFetchCallstacks = null;
    this.onFetchAllThreadFrames = null;
    this.onClickFrame = null;
    this.onRecordZoom = null;
    this.onRecordRefine = null;

    // ── Data state ──
    this._threadId = null;
    this._traceBounds = null;
    this._threadRange = null;

    // Global position-keyed sample cache. `key = "${major}:${minor}"`.
    // Value: { frames, fraction } where fraction is the sample's
    // position in the thread lifetime (0..1).
    this._samplesCache = new Map();
    this._fetching = false;
    this._fetchAbort = false;
    this._fetchSeq = 0;
    this._densityTimer = null;
    this._replayLoaded = false;
    this._recordZoomTimer = null;

    // Last-rendered tree (kept for height-based recompute on resize only).
    this._expandedTree = null;
    this._rowHeight = ROW_HEIGHT;
    this._lastLabelViewBox = '';

    // ── Viewport state (changes only the viewBox) ──
    this._viewportScale = 1;
    this._viewportOffset = 0;

    this._buildShell();
  }

  // ---- public API ---------------------------------------------------------

  setActive(active) {
    const wasActive = this._active;
    this._active = active;
    if (!active) {
      this._fetchAbort = true;
      this._fetching = false;
      this._fetchSeq++;
      this._clearDensityTimer();
    } else if (!wasActive) {
      this._kickOffInitialSampling();
    }
  }

  setDisconnected() {
    this._fetchAbort = true;
    this._fetching = false;
    this._fetchSeq++;
    this._clearDensityTimer();
    this._samplesCache = new Map();
    this._replayLoaded = false;
    this._expandedTree = null;
    this._renderPlaceholder('◎', 'Not connected to a debug session.');
  }

  setActiveThreadId(threadId) {
    if (threadId == null || threadId === this._threadId) return;
    this._threadId = threadId;
    this._samplesCache = new Map();
    this._replayLoaded = false;
    this._expandedTree = null;
    // Drop any pending density check from the previous thread so a stale
    // 24-sample follow-up fetch doesn't fire on top of the 16-sample
    // initial-overview fetch for the new thread.
    this._clearDensityTimer();
    // Invalidate any in-flight fetch from the previous thread.
    this._fetchAbort = true;
    this._fetchSeq++;
    this._viewportScale = 1;
    this._viewportOffset = 0;
    this._fetching = true;
    this._clearLabelOverlay();
    this._renderAxis();
    this._refreshAxisViewport();
    this._applySliderValue();
    // Paint a "Loading samples…" placeholder immediately so the user
    // gets instant feedback that the switch is in progress.
    this._renderCurrentView();
    if (this._active) this._kickOffInitialSampling();
    else {
      this._fetching = false;
      this._refreshToolbar();
    }
  }

  applyReplayView({ threadId, viewStart, viewEnd, samples, level } = {}) {
    if (threadId != null && threadId !== this._threadId) {
      this._threadId = threadId;
      this._samplesCache = new Map();
      this._replayLoaded = false;
      this._expandedTree = null;
    }
    this._refreshThreadSelect();
    if (!this._threadId) return;
    // Drop any pending density check and invalidate in-flight fetches so a
    // stale 24-sample follow-up doesn't fire on top of the replay fetch.
    this._clearDensityTimer();
    this._fetchAbort = true;
    this._fetchSeq++;

    const traceBounds = this.onGetTraceBounds?.();
    if (traceBounds?.first?.major) {
      this._traceBounds = traceBounds;
      const lifetimes = this.onGetThreadLifetimes?.() ?? new Map();
      const lt = lifetimes.get(this._threadId);
      this._threadRange = lt
        ? { start: lt.start, end: lt.end }
        : { start: traceBounds.first, end: traceBounds.last };
    }

    let fracLo = 0;
    let fracHi = 1;
    if (viewStart && viewEnd && this._threadRange) {
      // New semantic: viewStart/viewEnd describe the visible viewport range
      // (not a data window). Convert to a viewport scale + offset that
      // shows exactly that range.
      fracLo = this._fractionOf(viewStart, this._threadRange);
      fracHi = this._fractionOf(viewEnd, this._threadRange);
      const visibleSpan = Math.max(0.0005, Math.min(1, fracHi - fracLo));
      const targetScale = Math.min(VIEWPORT_SCALE_MAX, Math.max(VIEWPORT_SCALE_MIN, 1 / visibleSpan));
      const center = (fracLo + fracHi) / 2;
      this._viewportScale = targetScale;
      this._viewportOffset = this._offsetForCenter(center, targetScale);
      // level (if present) overrides the scale derived from the range
      if (typeof level === 'number' && Number.isFinite(level)) {
        const replayScale = Math.pow(2, level);
        if (replayScale >= VIEWPORT_SCALE_MIN && replayScale <= VIEWPORT_SCALE_MAX) {
          this._viewportScale = replayScale;
          this._viewportOffset = this._offsetForCenter(center, replayScale);
        }
      }
    } else {
      this._viewportScale = 1;
      this._viewportOffset = 0;
    }
    this._applySliderValue();
    this._refreshAxisViewport();
    this._refreshToolbar();
    this._renderAxis();
    const want = samples ?? TARGET_SAMPLES_PER_VIEWPORT;
    this._ensureViewportDensity(fracLo, fracHi, want).catch(() => {});
  }

  onThreadsChanged() {
    const prevThreadId = this._threadId;
    this._refreshThreadSelect();
    if (this._active && this._samplesCache.size === 0) {
      const threads = this.onGetThreads?.() ?? [];
      const traceBounds = this.onGetTraceBounds?.();
      if (!traceBounds?.first?.major || threads.length === 0) return;
      const active = this.onGetActiveThreadId?.();
      if (active != null && active !== prevThreadId) {
        this.setActiveThreadId(active);
        return;
      }
      this._kickOffInitialSampling();
    }
  }

  // ---- shell --------------------------------------------------------------

  _buildShell() {
    this._container.classList.add('ftl-root');
    this._container.innerHTML = [
      '<div class="ftl-toolbar">',
      '  <select class="ftl-thread-select"></select>',
      '  <div class="ftl-toolbar-group ftl-viewport-group">',
      '    <span class="ftl-toolbar-label">View</span>',
      '    <input class="ftl-slider" type="range" id="ftl-viewport-slider"',
      `      min="${VIEWPORT_SLIDER_MIN}" max="${VIEWPORT_SLIDER_MAX}" step="${VIEWPORT_SLIDER_STEP}" value="${this._scaleToSlider(1)}"`,
      '      title="Viewport horizontal scale (0.25× to 1000×)">',
      '    <span class="ftl-slider-label" id="ftl-viewport-label">1.0×</span>',
      '  </div>',
      '  <div class="ftl-toolbar-right">',
      '    <button class="ftl-btn secondary" type="button" id="ftl-btn-refine" title="Fetch denser samples in the current visible viewport">Refine</button>',
      '    <button class="ftl-btn secondary" type="button" id="ftl-btn-reset" title="Reset viewport to the full thread lifetime">Reset</button>',
      '  </div>',
      '</div>',
      '<div class="ftl-axis-wrap" id="ftl-axis-wrap">',
      '  <svg class="ftl-axis-svg" id="ftl-axis-svg" preserveAspectRatio="none"></svg>',
      '</div>',
      '<div class="ftl-body">',
      '  <div class="ftl-canvas-host" id="ftl-canvas-host">',
      '    <svg class="ftl-canvas-svg" id="ftl-canvas-svg" preserveAspectRatio="none"></svg>',
      '    <div class="ftl-label-overlay" id="ftl-label-overlay"></div>',
      '  </div>',
      '  <div class="ftl-tooltip" id="ftl-tooltip" style="display:none"></div>',
      '  <div class="ftl-placeholder" id="ftl-placeholder"></div>',
      '</div>'
    ].join('');

    this._toolbarEl = this._container.querySelector('.ftl-toolbar');
    this._bodyEl = this._container.querySelector('.ftl-body');
    this._axisWrapEl = this._container.querySelector('#ftl-axis-wrap');
    this._axisSvg = this._container.querySelector('#ftl-axis-svg');
    this._canvasHostEl = this._container.querySelector('#ftl-canvas-host');
    this._canvasSvg = this._container.querySelector('#ftl-canvas-svg');
    this._labelOverlay = this._container.querySelector('#ftl-label-overlay');
    this._labelByFrame = new Map();
    this._tooltipEl = this._container.querySelector('#ftl-tooltip');
    this._placeholderEl = this._container.querySelector('#ftl-placeholder');
    this._threadSelectEl = this._container.querySelector('.ftl-thread-select');
    this._btnRefine = this._container.querySelector('#ftl-btn-refine');
    this._btnReset = this._container.querySelector('#ftl-btn-reset');
    this._viewportSlider = this._container.querySelector('#ftl-viewport-slider');
    this._viewportLabel = this._container.querySelector('#ftl-viewport-label');

    this._threadSelectEl.addEventListener('change', () => {
      const v = this._threadSelectEl.value;
      const tid = v === '' ? null : Number(v);
      this.setActiveThreadId(tid);
    });

    this._btnReset?.addEventListener('click', () => this._resetView());
    this._btnRefine?.addEventListener('click', () => this._refineCurrentViewport());

    // Slider → viewport scale (viewBox-only; never re-renders the tree).
    this._viewportSlider?.addEventListener('input', () => {
      const raw = Number(this._viewportSlider.value);
      this._viewportScale = this._sliderToScale(raw);
      this._viewportOffset = this._clampViewportOffset(this._viewportOffset);
      this._updateViewportLabel();
      this._applyViewBox();
      this._refreshAxisViewport();
      this._scheduleDensity();
      this._recordZoom();
    });

    this._wireCanvasInteractions();
    this._renderPlaceholder('◌', 'Awaiting thread data.');
    this._applySliderValue();
    this._refreshAxisViewport();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this._onResize());
      ro.observe(this._canvasHostEl);
      ro.observe(this._axisWrapEl);
    }
  }

  _onResize() {
    this._renderAxis();
    this._refreshAxisViewport();
    // Re-render only if we already have a tree (so height recomputes).
    if (this._expandedTree) this._renderCurrentView();
  }

  _renderPlaceholder(icon, text, { loading = false } = {}) {
    if (!this._placeholderEl) return;
    this._placeholderEl.innerHTML = [
      '<div class="ftl-empty">',
      loading ? '  <div class="spinner"></div>' : `  <div class="ftl-empty-icon">${this._esc(icon)}</div>`,
      `  <div class="ftl-empty-text">${this._esc(text)}</div>`,
      '</div>'
    ].join('');
    this._placeholderEl.style.display = 'flex';
  }

  _hidePlaceholder() {
    if (!this._placeholderEl) return;
    this._placeholderEl.style.display = 'none';
  }

  // ---- data: pick thread, compute range -----------------------------------

  _kickOffInitialSampling() {
    this._refreshThreadSelect();
    this._renderAxis();

    const threads = this.onGetThreads?.() ?? [];
    const traceBounds = this.onGetTraceBounds?.();
    const lifetimes = this.onGetThreadLifetimes?.() ?? new Map();
    if (!traceBounds?.first?.major || threads.length === 0) {
      this._renderPlaceholder('◌', 'Awaiting trace data…');
      return;
    }

    if (this._threadId == null) {
      const active = this.onGetActiveThreadId?.();
      const fallback = threads[0]?.threadId ?? null;
      this._threadId = active != null ? active : fallback;
    }
    if (this._threadId == null) {
      this._renderPlaceholder('⚠', 'No thread selected.');
      return;
    }

    this._traceBounds = traceBounds;
    const lt = lifetimes.get(this._threadId);
    this._threadRange = lt
      ? { start: lt.start, end: lt.end }
      : { start: traceBounds.first, end: traceBounds.last };

    this._samplesCache = new Map();
    this._replayLoaded = false;
    this._expandedTree = null;
    this._viewportScale = 1;
    this._viewportOffset = 0;
    this._refreshThreadSelect();
    this._applySliderValue();
    this._refreshAxisViewport();
    this._refreshToolbar();
    this._renderAxis();

    // Sparse overview across the full lifetime so the first paint isn't
    // empty. Subsequent pan/zoom will densify as the user explores.
    this._ensureViewportDensity(0, 1, INITIAL_OVERVIEW_SAMPLES).catch(() => {});
  }

  _refreshThreadSelect() {
    const threads = this.onGetThreads?.() ?? [];
    const sel = this._threadSelectEl;
    if (!sel) return;
    const opts = ['<option value="">— pick a thread —</option>'];
    for (const t of threads) {
      const tid = t.threadId;
      const sym = t?.procSymbol?.name ? String(t.procSymbol.name).split('!').pop() : '';
      const label = `TID ${tid}${sym ? ' · ' + sym : ''}`;
      opts.push(`<option value="${this._esc(String(tid))}">${this._esc(label)}</option>`);
    }
    sel.innerHTML = opts.join('');
    if (this._threadId != null) {
      sel.value = String(this._threadId);
    }
  }

  // ---- samples: global position cache + batch fetch -----------------------

  _posKey(pos) {
    return `${pos?.major ?? ''}:${pos?.minor ?? 0}`;
  }

  _fractionOf(view, full) {
    return positionToFraction(view, full.start, full.end);
  }

  // _posAtFraction delegated to utils.posAtFraction.

  // Format a {major, minor} TTD position as (hex_major:hex_minor) with no
  // 0x prefix. Used by the hover tooltip to show the rect's trace range.
  // (now delegated to utils.formatPos)

  /**
   * Sample-fetch dispatcher. Routes to the replay fast path
   * (onFetchAllThreadFrames, no per-position calls) when available, and
   * otherwise issues a SINGLE batched onFetchCallstacks call for all the
   * missing positions. No progressive loop, no double-fetch.
   */
  async _fetchMissingBatch(missingPositions) {
    if (missingPositions.length === 0) return;
    if (this._threadId == null) return;
    const tid = this._threadId;
    const fetchId = ++this._fetchSeq;

    if (this.onFetchAllThreadFrames) {
      // Replay mode: a single archive pull covers the whole lifetime.
      // The containers don't carry their own trace positions, so we
      // distribute them evenly across the thread lifetime by index.
      // _replayLoaded prevents re-invoking onFetchAllThreadFrames on
      // every density check.
      if (this._replayLoaded) {
        this._renderCurrentView();
        return;
      }
      this._fetching = true;
      this._fetchAbort = false;
      try {
        const containers = await this.onFetchAllThreadFrames(tid) ?? [];
        if (fetchId !== this._fetchSeq) return;
        const all = containers
          .map(c => c?.frames)
          .filter(f => Array.isArray(f) && f.length > 0);
        const span = all.length > 0 ? all.length : 1;
        for (let i = 0; i < all.length; i++) {
          const fraction = (i + 0.5) / span;
          this._samplesCache.set(`replay:${tid}:${i}`, {
            frames: all[i],
            fraction,
          });
        }
        this._replayLoaded = true;
      } catch (err) {
        console.error('[TimelineFlame] replay fetch error', err);
      } finally {
        this._fetching = false;
      }
      if (fetchId === this._fetchSeq) this._renderCurrentView();
      return;
    }

    if (!this.onFetchCallstacks) return;

    this._fetching = true;
    this._fetchAbort = false;
    try {
      const slice = missingPositions.slice(0, FETCH_BATCH_CAP);
      const results = await this.onFetchCallstacks({ positions: slice, threadId: tid });
      if (fetchId !== this._fetchSeq) return;
      for (let i = 0; i < slice.length; i++) {
        const p = slice[i];
        const frames = Array.isArray(results?.[i]?.frames) ? results[i].frames : [];
        this._samplesCache.set(this._posKey(p), {
          frames,
          fraction: this._fractionOf(p, this._threadRange),
        });
      }
    } catch (err) {
      console.error('[TimelineFlame] batch fetch error', err);
    } finally {
      this._fetching = false;
    }
    if (fetchId === this._fetchSeq) this._renderCurrentView();
  }

  /**
   * Ensure the visible fraction range [fracStart, fracEnd] has at least
   * `targetCount` samples distributed across it. Cached samples are
   * reused; missing ones are batched into a single fetch.
   */
  async _ensureViewportDensity(fracStart, fracEnd, targetCount) {
    if (this._threadId == null || !this._threadRange) return;
    const range = this._threadRange;
    const a = Math.max(0, Math.min(1, fracStart));
    const b = Math.max(0, Math.min(1, fracEnd));
    if (b <= a) return;
    const n = Math.max(1, Math.min(MAX_LIFETIME_SAMPLES, Math.round(targetCount)));
    const positions = computePositionsInRange(n, posAtFraction(range, a), posAtFraction(range, b));
    if (positions.length === 0) return;

    const missing = [];
    for (const p of positions) {
      if (!this._samplesCache.has(this._posKey(p))) missing.push(p);
    }
    if (missing.length === 0) {
      this._renderCurrentView();
      return;
    }
    // Honour the lifetime cap.
    const cap = Math.max(0, MAX_LIFETIME_SAMPLES - this._samplesCache.size);
    await this._fetchMissingBatch(missing.slice(0, cap));
  }

  _scheduleDensity() {
    if (this._densityTimer) clearTimeout(this._densityTimer);
    this._densityTimer = setTimeout(() => {
      this._densityTimer = null;
      this._runDensityCheck();
    }, DENSITY_DEBOUNCE_MS);
  }

  _clearDensityTimer() {
    if (this._densityTimer) {
      clearTimeout(this._densityTimer);
      this._densityTimer = null;
    }
  }

  _runDensityCheck() {
    if (this._threadId == null || !this._threadRange) return;
    if (this._samplesCache.size >= MAX_LIFETIME_SAMPLES) return;
    const { fracStart, fracEnd } = this._visibleFractionRange();
    const want = TARGET_SAMPLES_PER_VIEWPORT;
    this._ensureViewportDensity(fracStart, fracEnd, want).catch(() => {});
  }

  // ---- viewport math ------------------------------------------------------

  _visibleFractionRange() {
    const scale = this._viewportScale;
    const hostWidth = Math.max(1, this._canvasHostEl?.clientWidth ?? 1);
    const svgWidth = hostWidth;
    const vbW = svgWidth / Math.max(VIEWPORT_SCALE_MIN, scale);
    const scrollable = Math.max(0, svgWidth - vbW);
    const vbX = scrollable <= 0 ? 0 : this._clampViewportOffset(this._viewportOffset) * scrollable;
    const fracStart = vbX / svgWidth;
    const fracEnd = (vbX + vbW) / svgWidth;
    return { fracStart, fracEnd };
  }

  _sliderToScale(s) {
    const lo = SLIDER_LOG2_MIN;
    const hi = SLIDER_LOG2_MAX;
    const log2 = lo + s * (hi - lo);
    return Math.pow(2, log2);
  }

  _scaleToSlider(scale) {
    const c = Math.max(VIEWPORT_SCALE_MIN, Math.min(VIEWPORT_SCALE_MAX, scale));
    const log2 = Math.log2(c);
    const lo = SLIDER_LOG2_MIN;
    const hi = SLIDER_LOG2_MAX;
    return (log2 - lo) / (hi - lo);
  }

  _applySliderValue() {
    if (!this._viewportSlider) return;
    const s = this._scaleToSlider(this._viewportScale);
    const clamped = Math.max(VIEWPORT_SLIDER_MIN, Math.min(VIEWPORT_SLIDER_MAX, s));
    this._viewportSlider.value = String(clamped);
    this._updateViewportLabel();
  }

  _updateViewportLabel() {
    if (this._viewportLabel) {
      const v = this._viewportScale;
      const txt = v >= 100
        ? `${Math.round(v)}×`
        : v.toFixed(2).replace(/\.?0+$/, '') + '×';
      this._viewportLabel.textContent = txt;
    }
  }

  _clampViewportOffset(offset) {
    const hostWidth = Math.max(1, this._canvasHostEl?.clientWidth ?? 0);
    const vbW = hostWidth / this._viewportScale;
    const scrollablePx = Math.max(0, hostWidth - vbW);
    if (scrollablePx <= 0) return 0;
    return Math.max(0, Math.min(1, offset));
  }

  /** Given a desired center fraction, compute the offset that places
   *  the center of the viewBox there. */
  _offsetForCenter(centerFraction, scale) {
    const hostWidth = Math.max(1, this._canvasHostEl?.clientWidth ?? 1);
    const svgWidth = hostWidth;
    const vbW = svgWidth / scale;
    const scrollable = Math.max(0, svgWidth - vbW);
    if (scrollable <= 0) return 0;
    const targetVbX = centerFraction * svgWidth - vbW / 2;
    return this._clampViewportOffset(targetVbX / scrollable);
  }

  // ---- canvas rendering --------------------------------------------------

  _renderCurrentView() {
    if (!this._threadId || !this._threadRange) {
      this._renderPlaceholder('◌', 'Select a thread to begin.');
      return;
    }

    const hostWidth = Math.max(1, this._canvasHostEl?.clientWidth ?? 800);
    const hostHeight = Math.max(1, this._canvasHostEl?.clientHeight ?? 480);
    const svgWidth = hostWidth;
    let svgHeight = hostHeight;

    // Build (frames, fractions) for the entire cache.
    const frames = [];
    const fractions = [];
    const entries = [...this._samplesCache.values()].filter(e => Array.isArray(e?.frames) && e.frames.length > 0);
    entries.sort((a, b) => a.fraction - b.fraction);
    for (const e of entries) {
      frames.push(e.frames);
      fractions.push(e.fraction);
    }

    if (frames.length === 0) {
      const msg = this._fetching ? 'Loading samples…' : 'No callstack data available';
      this._renderPlaceholder(msg.includes('Loading') ? '◌' : '◌', msg, { loading: this._fetching });
      this._expandedTree = null;
      this._refreshToolbar();
      // Still keep the SVG sized to the host so the viewBox math is sane.
      const svg = this._canvasSvg;
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      svg.setAttribute('viewBox', `0 0 ${svgWidth} ${svgHeight}`);
      svg.setAttribute('width', String(svgWidth));
      svg.setAttribute('height', String(svgHeight));
      if (this._labelOverlay) this._labelOverlay.style.height = `${svgHeight}px`;
      this._clearLabelOverlay();
      this._applyViewBox();
      return;
    }

    const tree = buildPositionFlameTree(frames, fractions);
    this._expandedTree = tree;

    const depth = (() => {
      let d = 0;
      const walk = (n, cur) => {
        if (cur > d) d = cur;
        for (const c of n.children) walk(c, cur + 1);
      };
      walk(tree, 0);
      return d;
    })();
    // Always render rows at their natural ROW_HEIGHT so font + padding
    // never overflow. When the tree is deeper than the host can show,
    // grow the SVG beyond the host height and let the canvas host scroll
    // vertically; the renderer anchors the root at the bottom, so a
    // default scroll-to-bottom reveals the root frame (and any frames
    // above it that fit in the viewport).
    this._rowHeight = ROW_HEIGHT;
    const naturalHeight = (depth + 1) * ROW_HEIGHT;
    if (naturalHeight > hostHeight) svgHeight = naturalHeight;

    const svg = this._canvasSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    svg.setAttribute('viewBox', `0 0 ${svgWidth} ${svgHeight}`);
    svg.setAttribute('width', String(svgWidth));
    svg.setAttribute('height', String(svgHeight));
    // Sync the label overlay's height to the SVG so labels at the
    // bottom (root frame) sit at the bottom of the scrollable area and
    // scroll with the rest when the user pans up/down.
    if (this._labelOverlay) this._labelOverlay.style.height = `${svgHeight}px`;

    renderPositionFlameRow(svg, tree, svgWidth, svgHeight, {
      rowHeight: this._rowHeight,
      fontSize: FONT_SIZE,
      minBoxWidth: MIN_BOX_WIDTH,
      totalCount: tree.count,
      renderText: false,
    });

    this._buildLabelOverlay();
    this._hidePlaceholder();
    this._refreshToolbar();
    this._applyViewBox();
    // Apply the new rect coordinates against the current viewBox so the
    // very first paint already shows the right labels.
    this._lastLabelViewBox = '';
    this._updateLabelsForViewBox();
    // Default-scroll the canvas to the bottom so the root frame (anchored
    // at y = svgHeight - rowHeight) is visible on first paint. Without
    // this the user would have to scroll past a sea of inner frames to
    // see the top-level caller — same mental model as the old
    // fitRowHeight-pinned layout.
    this._scrollToBottom();
  }

  /**
   * Apply the current viewport state to the SVG viewBox. Pure viewBox
   * update — does NOT touch data state, sample cache, or the tree.
   */
  _applyViewBox() {
    if (!this._canvasSvg) return;
    const hostWidth = Math.max(1, this._canvasHostEl?.clientWidth ?? 800);
    const scale = Math.max(VIEWPORT_SCALE_MIN, Math.min(VIEWPORT_SCALE_MAX, this._viewportScale));
    // Use the SVG's intrinsic height (set in _renderCurrentView to either
    // hostHeight for shallow trees, or (depth+1)*ROW_HEIGHT for deep ones
    // that need vertical scrolling). Falling back to hostHeight keeps the
    // math sane before the first render.
    const attrH = Number(this._canvasSvg.getAttribute('height'));
    const hostHeight = Math.max(1, this._canvasHostEl?.clientHeight ?? 480);
    const svgWidth = hostWidth;
    const svgHeight = Number.isFinite(attrH) && attrH > 0 ? attrH : hostHeight;
    const vbW = svgWidth / scale;
    const scrollable = Math.max(0, svgWidth - vbW);
    const vbX = scrollable <= 0 ? 0 : this._clampViewportOffset(this._viewportOffset) * scrollable;
    this._canvasSvg.setAttribute('viewBox', `${vbX} 0 ${vbW} ${svgHeight}`);
    // Keep the HTML labels in SVG-content pixels vertically. The SVG's
    // intrinsic height already matches svgHeight; scrolling clips that
    // content instead of scaling it to the host viewport.
    this._updateLabelsForViewBox();
  }

  /**
   * Scroll the canvas host to its bottom edge. Used after every render
   * when the SVG is taller than the host so the root frame (anchored at
   * the bottom of the SVG) is visible without manual scrolling. Cheap
   * enough to run unconditionally — a no-op when the SVG already fits.
   */
  _scrollToBottom() {
    const host = this._canvasHostEl;
    if (!host) return;
    // The label overlay sits inside the host with explicit height matching
    // the SVG. Both scroll together because the overlay is part of the
    // host's normal content flow (top: 0, no bottom inset). Setting
    // scrollTop here moves both at once.
    host.scrollTop = host.scrollHeight;
  }

  /**
   * Build the HTML label overlay: one <div class="ftl-label"> per
   * <g class="fg-frame">. Labels are positioned in screen pixels on
   * every viewBox change by _updateLabelsForViewBox. Truncation is
   * handled by CSS text-overflow: ellipsis on a fixed label width.
   */
  _buildLabelOverlay() {
    if (!this._labelOverlay) return;
    this._labelOverlay.replaceChildren();
    this._labelByFrame.clear();
    const groups = this._canvasSvg?.querySelectorAll('g.fg-frame') ?? [];
    if (groups.length === 0) return;
    const fragment = document.createDocumentFragment();
    for (const g of groups) {
      const label = document.createElement('div');
      label.className = 'ftl-label';
      const span = document.createElement('span');
      span.className = 'ftl-label-text';
      const name = g.dataset.name ?? '';
      span.textContent = name;
      span.title = name;
      label.appendChild(span);
      fragment.appendChild(label);
      this._labelByFrame.set(g, label);
    }
    this._labelOverlay.appendChild(fragment);
  }

  _clearLabelOverlay() {
    if (this._labelOverlay) this._labelOverlay.replaceChildren();
    this._labelByFrame.clear();
  }

  /**
   * Reposition every HTML label so it sits inside the currently-visible
   * portion (intersection with the viewBox) of its rect. Position and
   * width are in screen pixels, derived from the rect's viewBox
   * intersection via screenScale = hostWidth / vbW. No-op if the
   * viewBox hasn't changed since the last pass.
   */
  _updateLabelsForViewBox() {
    if (!this._canvasSvg || !this._labelOverlay) return;
    const vbAttr = this._canvasSvg.getAttribute('viewBox');
    if (!vbAttr) return;
    if (vbAttr === this._lastLabelViewBox) return;
    this._lastLabelViewBox = vbAttr;

    const parts = vbAttr.split(/\s+/);
    const vbX = Number(parts[0]) || 0;
    const vbW = Number(parts[2]) || 0;
    if (vbW <= 0) return;

    const groups = this._canvasSvg.querySelectorAll('g.fg-frame');
    if (groups.length === 0) return;

    const hostWidth = Math.max(1, this._canvasHostEl?.clientWidth ?? 1);
    // Vertical coordinates stay in the SVG's intrinsic content space. Deep
    // trees make the SVG taller and are clipped by the scrolling host; they
    // are not scaled back down to the host height.
    const xScale = hostWidth / vbW;
    const yScale = 1;
    const rowHeight = this._rowHeight || ROW_HEIGHT;
    const screenRowHeight = rowHeight * yScale;
    const minScreenWidth = 10;
    const fullNameThresholdPx = 60;
    const visibleLabelsByRow = new Map();

    for (const g of groups) {
      const rect = g.querySelector('rect');
      const label = this._labelByFrame.get(g);
      if (!rect || !label) continue;
      const rectX = Number(rect.getAttribute('x')) || 0;
      const rectY = Number(rect.getAttribute('y')) || 0;
      const rectW = Number(rect.getAttribute('width')) || 0;
      const rectH = Number(rect.getAttribute('height')) || rowHeight;
      const visibleLeft = Math.max(rectX, vbX);
      const visibleRight = Math.min(rectX + rectW, vbX + vbW);
      const visibleWidth = visibleRight - visibleLeft;
      const screenVisibleWidth = visibleWidth * xScale;
      const rowLabels = visibleLabelsByRow.get(rectY) ?? [];
      const overlapsVisibleLabel = rowLabels.some(([left, right]) =>
        visibleLeft < right && visibleRight > left);
      if (screenVisibleWidth < minScreenWidth || overlapsVisibleLabel) {
        if (label.style.display !== 'none') label.style.display = 'none';
        continue;
      }
      rowLabels.push([visibleLeft, visibleRight]);
      visibleLabelsByRow.set(rectY, rowLabels);
      if (label.style.display === 'none') label.style.display = '';
      const screenLeft = (visibleLeft - vbX) * xScale;
      const screenTop = rectY * yScale;
      label.style.left = `${screenLeft}px`;
      label.style.top = `${screenTop}px`;
      label.style.width = `${screenVisibleWidth}px`;
      label.style.height = `${Math.max(1, rectH * yScale)}px`;
      const fullName = g.dataset.name ?? '';
      const desiredText = screenVisibleWidth > fullNameThresholdPx
        ? fullName
        : (fullName.split('!').pop() || fullName);
      const span = label.querySelector('.ftl-label-text');
      if (span && span.textContent !== desiredText) span.textContent = desiredText;
    }
  }

  _refreshToolbar() {
    if (this._btnRefine) this._btnRefine.disabled = this._fetching;
  }

  // ---- viewport move (mouse, viewBox-only) --------------------------------

  _moveViewportByPixels(pixelDelta) {
    const hostWidth = Math.max(1, this._canvasHostEl?.clientWidth ?? 0);
    if (hostWidth <= 0) return;
    const scale = Math.max(VIEWPORT_SCALE_MIN, this._viewportScale);
    const vbW = hostWidth / scale;
    const scrollablePx = Math.max(0, hostWidth - vbW);
    if (scrollablePx <= 0) return;
    const deltaFraction = pixelDelta / scrollablePx;
    this._viewportOffset = this._clampViewportOffset(this._viewportOffset + deltaFraction);
    this._applyViewBox();
    this._refreshAxisViewport();
    this._scheduleDensity();
  }

  _resetView() {
    if (!this._threadRange) return;
    this._viewportScale = 1;
    this._viewportOffset = 0;
    this._applySliderValue();
    this._refreshAxisViewport();
    this._refreshToolbar();
    this._applyViewBox();
    this._scheduleDensity();
    this._recordZoom();
  }

  async _refineCurrentViewport() {
    if (this._threadId == null || !this._threadRange) return;
    const { fracStart, fracEnd } = this._visibleFractionRange();
    const want = Math.min(MAX_LIFETIME_SAMPLES, TARGET_SAMPLES_PER_VIEWPORT * Math.ceil(this._viewportScale));
    await this._ensureViewportDensity(fracStart, fracEnd, want);
    this.onRecordRefine?.({
      threadId: this._threadId,
      viewStart: posAtFraction(this._threadRange, fracStart),
      viewEnd: posAtFraction(this._threadRange, fracEnd),
      samples: want,
    });
  }

  // ---- canvas interactions (viewport move only) --------------------------

  _wireCanvasInteractions() {
    const host = this._canvasHostEl;
    if (!host) return;

    host.addEventListener('wheel', (e) => {
      e.preventDefault();
      let pixelDelta = e.deltaY || e.deltaX;
      if (e.deltaMode === 1) pixelDelta *= 16;
      else if (e.deltaMode === 2) pixelDelta *= 100;
      this._moveViewportByPixels(pixelDelta);
    }, { passive: false });

    let dragState = null;
    host.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragState = { startX: e.clientX, startOffset: this._viewportOffset };
      host.style.cursor = 'grabbing';
      host.setPointerCapture?.(e.pointerId);
    });

    host.addEventListener('pointermove', (e) => {
      if (!dragState) {
        this._updateTooltipFromEvent(e);
        return;
      }
      const hostWidth = Math.max(1, host.clientWidth);
      const dx = e.clientX - dragState.startX;
      const scale = Math.max(VIEWPORT_SCALE_MIN, this._viewportScale);
      const vbW = hostWidth / scale;
      const scrollablePx = Math.max(0, hostWidth - vbW);
      let deltaFraction = 0;
      if (scrollablePx > 0) deltaFraction = dx / scrollablePx;
      this._viewportOffset = this._clampViewportOffset(dragState.startOffset + deltaFraction);
      this._applyViewBox();
      this._refreshAxisViewport();
    });

    const finishDrag = () => {
      if (!dragState) return;
      const wasDragging = dragState != null;
      dragState = null;
      host.style.cursor = '';
      this._tooltipEl.style.display = 'none';
      if (wasDragging) {
        this._scheduleDensity();
        this._recordZoom();
      }
    };
    host.addEventListener('pointerup', finishDrag);
    host.addEventListener('pointercancel', finishDrag);
    host.addEventListener('pointerleave', () => {
      if (!dragState) host.style.cursor = '';
    });

    // Frame clicks — open mem-access via onClickFrame.
    this._canvasHostEl?.addEventListener('click', (e) => {
      const frameEl = e.target?.closest?.('.fg-frame');
      if (frameEl && frameEl.dataset.minAddr && this.onClickFrame) {
        const start = frameEl.dataset.minAddr;
        const end = frameEl.dataset.maxAddr || frameEl.dataset.minAddr;
        let paddedEnd;
        try {
          const range = BigInt(end) - BigInt(start);
          const pad = range > 0n ? 0x10n : 0x100n;
          paddedEnd = '0x' + (BigInt(end) + pad).toString(16);
        } catch {
          paddedEnd = end;
        }
        this.onClickFrame(start, paddedEnd, 'E');
      }
    });
  }

  // ---- x-axis strip (visualization of the visible viewport) --------------

  _renderAxis() {
    const svg = this._axisSvg;
    if (!svg) return;
    const wrap = this._axisWrapEl;
    const wrapWidth = Math.max(1, wrap.clientWidth);
    const wrapHeight = AXIS_HEIGHT;
    svg.setAttribute('viewBox', `0 0 ${wrapWidth} ${wrapHeight}`);
    svg.setAttribute('width', String(wrapWidth));
    svg.setAttribute('height', String(wrapHeight));
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    const bg = svgNS('rect');
    bg.setAttribute('x', '0');
    bg.setAttribute('y', String(Math.floor(wrapHeight * 0.45)));
    bg.setAttribute('width', String(wrapWidth));
    bg.setAttribute('height', String(Math.floor(wrapHeight * 0.2)));
    bg.setAttribute('fill', 'rgba(50, 90, 65, 0.25)');
    bg.setAttribute('stroke', 'rgba(90, 145, 110, 0.5)');
    bg.setAttribute('stroke-width', '1');
    svg.appendChild(bg);

    const tb = this._traceBounds;
    if (tb?.first?.major && tb?.last?.major) {
      try {
        const firstM = BigInt(tb.first.major);
        const lastM = BigInt(tb.last.major);
        const span = lastM - firstM;
        if (span > 0n) {
          const labelEvery = span > 64n ? Math.max(1n, span / 16n) : 1n;
          for (let m = firstM; m <= lastM; m++) {
            const frac = Number((m - firstM) * 10000n / span) / 10000;
            const x = Math.round(frac * wrapWidth);
            const tick = svgNS('line');
            tick.setAttribute('x1', String(x));
            tick.setAttribute('x2', String(x));
            tick.setAttribute('y1', '0');
            tick.setAttribute('y2', String(wrapHeight));
            tick.setAttribute('stroke', 'rgba(122, 184, 144, 0.3)');
            tick.setAttribute('stroke-width', '0.5');
            svg.appendChild(tick);

            if ((m - firstM) % labelEvery === 0n) {
              const label = svgNS('text');
              label.setAttribute('x', String(Math.min(wrapWidth - 4, x + 3)));
              label.setAttribute('y', String(Math.floor(wrapHeight * 0.55)));
              label.setAttribute('fill', '#7ab890');
              label.setAttribute('font-size', '9');
              label.setAttribute('font-family', 'Consolas, monospace');
              label.textContent = '0x' + m.toString(16).toUpperCase();
              svg.appendChild(label);
            }
          }
        }
      } catch { /* noop */ }
    }

    this._refreshAxisViewport();
  }

  _refreshAxisViewport() {
    const svg = this._axisSvg;
    if (!svg) return;
    const wrap = this._axisWrapEl;
    const wrapWidth = Math.max(1, wrap.clientWidth);
    const wrapHeight = AXIS_HEIGHT;

    let rect = svg.querySelector('.ftl-axis-viewport');
    if (!rect) {
      rect = svgNS('rect');
      rect.setAttribute('class', 'ftl-axis-viewport');
      rect.setAttribute('rx', '2');
      rect.setAttribute('ry', '2');
      svg.appendChild(rect);
    }

    const { fracStart, fracEnd } = this._visibleFractionRange();
    const lo = Math.max(0, Math.min(1, fracStart));
    const hi = Math.max(lo + 0.001, Math.min(1, fracEnd));
    const x = Math.round(lo * wrapWidth);
    const w = Math.max(2, Math.round((hi - lo) * wrapWidth));
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', '0');
    rect.setAttribute('width', String(w));
    rect.setAttribute('height', String(wrapHeight));
    rect.style.display = '';
  }

  // ---- tooltip ------------------------------------------------------------

  _updateTooltipFromEvent(e) {
    const frameEl = e.target?.closest?.('.fg-frame');
    if (frameEl) {
      const name = frameEl.dataset.name || '';
      const count = frameEl.dataset.count || '';
      const pct = frameEl.dataset.pct || '';
      const startFrac = Number(frameEl.dataset.startFrac ?? '0');
      const endFrac = Number(frameEl.dataset.endFrac ?? '0');
      const startPos = this._threadRange ? posAtFraction(this._threadRange, startFrac) : null;
      const endPos   = this._threadRange ? posAtFraction(this._threadRange, endFrac)   : null;
      const rangeStr = startPos && endPos
        ? `<br>range: ${formatPos(startPos)} → ${formatPos(endPos)}`
        : '';
      const hostRect = this._canvasHostEl.getBoundingClientRect();
      const hostWidth = Math.max(1, this._canvasHostEl.clientWidth);
      const vb = (this._canvasSvg.getAttribute('viewBox') || '').split(/\s+/).map(Number);
      const vbX = Number.isFinite(vb[0]) ? vb[0] : 0;
      const vbW = Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : hostWidth;
      const hoverFrac = Math.max(0, Math.min(1,
        (vbX + (e.clientX - hostRect.left) * vbW / hostWidth) / hostWidth));
      const samples = [...this._samplesCache.values()]
        .filter(item => Array.isArray(item?.frames) && item.frames.length > 0);
      const frameNameOf = frame => {
        let frameName = frame?.symbol?.name ?? frame?.name ?? frame?.function ?? frame?.functionName ?? frame?.module ?? 'unknown';
        if (typeof frameName === 'string') {
          const plusIdx = frameName.indexOf('+0x');
          if (plusIdx >= 0) frameName = frameName.substring(0, plusIdx);
        }
        return frameName;
      };
      // A merged rect may span gaps where this frame was not sampled. Resolve
      // only among samples that actually contain the hovered frame, otherwise
      // nearest-X can return an unrelated callstack from inside that gap.
      const matchingSamples = samples.filter(item => item.frames.some(frame => frameNameOf(frame) === name));
      const candidates = matchingSamples.length > 0 ? matchingSamples : samples;
      const sample = candidates.reduce((closest, item) =>
        !closest || Math.abs(item.fraction - hoverFrac) < Math.abs(closest.fraction - hoverFrac)
          ? item
          : closest, null);
      const stackLines = sample?.frames?.map((frame, index) => {
        const frameName = frameNameOf(frame);
        const selected = frameName === name
          ? ' class="ftl-tooltip-frame-current" aria-current="true"'
          : '';
        const marker = frameName === name ? '▶ CURRENT FRAME ' : '';
        const displayName = frameName.length > 56 ? `${frameName.slice(0, 53)}...` : frameName;
        return `<div${selected} title="${this._esc(frameName)}"><span class="ftl-tooltip-frame-marker">${marker}</span><span class="ftl-tooltip-frame-name">${index}. ${this._esc(displayName)}</span></div>`;
      }).join('') ?? '';
      const stackPos = sample && this._threadRange
        ? formatPos(posAtFraction(this._threadRange, sample.fraction))
        : '';
      const stackStr = stackLines
        ? `<div class="ftl-tooltip-stack"><strong>Callstack${stackPos ? ` @ ${stackPos}` : ''}</strong><div class="ftl-tooltip-frames">${stackLines}</div></div>`
        : '';
      this._tooltipEl.innerHTML =
        `<strong>${this._esc(name)}</strong><br>${count} samples (${pct}%)${rangeStr}${stackStr}`;
      this._tooltipEl.style.display = 'block';
      const bodyRect = this._bodyEl.getBoundingClientRect();
      const stackEl = this._tooltipEl.querySelector('.ftl-tooltip-stack');
      const framesEl = this._tooltipEl.querySelector('.ftl-tooltip-frames');
      if (stackEl && framesEl) {
        stackEl.style.maxHeight = '';
        stackEl.style.overflowY = '';
        framesEl.style.columnWidth = '';
        const fullHeight = this._tooltipEl.scrollHeight;
        const availableHeight = Math.max(80, bodyRect.height - 28);
        if (fullHeight > availableHeight) {
          const chromeHeight = fullHeight - stackEl.scrollHeight;
          const frameCount = framesEl.children.length;
          const columns = frameCount > 24 ? 3 : 2;
          const tooltipWidth = Math.min(1100, Math.max(320, bodyRect.width - 28));
          framesEl.style.columnWidth = `${Math.max(220, Math.floor((tooltipWidth - 28 - (columns - 1) * 18) / columns))}px`;
          const multiColumnHeight = this._tooltipEl.scrollHeight;
          if (multiColumnHeight > availableHeight) {
            stackEl.style.maxHeight = `${Math.max(40, availableHeight - chromeHeight)}px`;
            stackEl.style.overflowY = 'auto';
          }
        }
      }
      const tw = this._tooltipEl.offsetWidth;
      const th = this._tooltipEl.offsetHeight;
      const PAD = 14;
      let tx = e.clientX + PAD;
      if (tx + tw > bodyRect.right - PAD) tx = e.clientX - tw - PAD;
      if (tx < bodyRect.left + PAD) tx = bodyRect.left + PAD;
      let ty = bodyRect.top + bodyRect.height * 0.4 - th / 2;
      if (ty < bodyRect.top + PAD) ty = bodyRect.top + PAD;
      if (ty + th > bodyRect.bottom - PAD) ty = bodyRect.bottom - th - PAD;
      this._tooltipEl.style.left = `${tx - bodyRect.left}px`;
      this._tooltipEl.style.top = `${ty - bodyRect.top}px`;
    } else {
      this._tooltipEl.style.display = 'none';
    }
  }

  // ---- storyline hooks ----------------------------------------------------

  _recordZoom() {
    if (this._recordZoomTimer) clearTimeout(this._recordZoomTimer);
    this._recordZoomTimer = setTimeout(() => {
      this._recordZoomTimer = null;
      this._fireRecordZoom();
    }, 250);
  }

  _fireRecordZoom() {
    if (!this.onRecordZoom) return;
    if (!this._threadId || !this._threadRange) return;
    const { fracStart, fracEnd } = this._visibleFractionRange();
    const viewStart = posAtFraction(this._threadRange, fracStart);
    const viewEnd = posAtFraction(this._threadRange, fracEnd);
    this.onRecordZoom({
      threadId: this._threadId,
      level: Math.round(Math.log2(this._viewportScale) * 10) / 10,
      viewStart,
      viewEnd,
    });
  }

  // ---- misc ---------------------------------------------------------------

  _esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
}

function svgNS(tag) {
  return document.createElementNS('http://www.w3.org/2000/svg', tag);
}
