/**
 * FlameGraphView — Thread-aware row-by-row flame graph.
 *
 * Each thread gets its own compact flame graph row, sampled within
 * that thread's lifetime range. Rows are sorted by first activity.
 *
 * Layout: position-aware. Each frame is placed at the fraction of the
 * thread lifetime where its sample was captured — same semantics as the
 * Timeline tab. So a function that only ran in the last quarter of the
 * trace appears in the last quarter of its row (instead of being shown
 * count-proportionally).
 *
 * Vertical: caller at bottom, callees on top. Row height auto-compresses
 * for deep trees so each row never overflows vertically.
 *
 * Shared data path with TimelineFlameView: a per-position callstack cache
 * in App.js deduplicates fetches so flipping between tabs reuses samples.
 */

import {
  computePositionsInRange,
  positionToFraction,
  posAtFraction,
  buildPositionFlameTree,
  renderPositionFlameRow,
  fitRowHeight,
  formatPos,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_FONT_SIZE,
  DEFAULT_MIN_BOX_WIDTH,
} from '../utils/FlameGraphRender.js';

const DEFAULT_SAMPLE_COUNT = 10;
const CONCURRENCY = 1;    // dk server is single-threaded — parallel requests can hang
const ROW_HEIGHT = DEFAULT_ROW_HEIGHT;
const FONT_SIZE = DEFAULT_FONT_SIZE;
const MIN_BOX_WIDTH = DEFAULT_MIN_BOX_WIDTH;
const MIN_ROW_HEIGHT = 6;
// Label overlay thresholds, in viewBox units (FlameGraphView rows are not
// zoomed, so viewBox == screen-space).
const MIN_LABEL_WIDTH_PX = 10;
const FULL_NAME_THRESHOLD_PX = 60;

// ---- Global pan/zoom (Option B minimap) ----
// The whole #fg-rows container is a single pannable, zoomable surface.
// Wheel zooms toward the cursor; space+drag or middle-mouse-drag pans.
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 16;
const ZOOM_STEP = 1.2;   // wheel zoom factor per notch (1.2 ≈ +20% / -17%)
const MINIMAP_DEFAULT_W = 200;
const MINIMAP_DEFAULT_H = 150;
const MINIMAP_HEADER_H = 22;

export default class FlameGraphView {
  constructor(container) {
    this._container = container;
    this._active = false;

    // Callbacks set by App
    this.onGetTraceBounds = null;    // () => { first, last }
    this.onGetThreads = null;        // () => [{ threadId }]
    this.onGetThreadLifetimes = null; // () => Map<threadId, { start: {major,minor}, end: {major,minor} }>
    this.onFetchCallstacks = null;   // async ({ positions, threadId, threadRange }) =>
                                          //   [{ position, frames, fraction }]
                                          //   positions and threadRange let the
                                          //   backend cache frames by position
                                          //   and compute sample fractions in
                                          //   one place. Safe to call without
                                          //   threadRange; fractions default 0.
    this.onFetchAllThreadFrames = null; // async (threadId) => [{ frames: [...] }, ...]
                                          // Used in replay mode to read recorded
                                          // callstack fixtures directly without
                                          // per-position sampling. When set,
                                          // Phase 2 bypasses _fetchInBatches.
    this.onClickFrame = null;        // (startAddr, endAddr, mode) => void

    // State
    this._traceBounds = null;    // { first, last } — cached for lifetime-to-pixel mapping
    this._threadTrees = new Map();   // threadId → { tree, validSamples }
    this._fetching = false;
    this._fetchProgress = { done: 0, total: 0 };

    // Global pan/zoom (Option B minimap). Applied as a CSS transform on
    // #fg-rows so the existing per-thread SVG layout is preserved underneath
    // and per-row click/hover/mem-access drill-in still works.
    this._zoom = 1;
    this._panX = 0;
    this._panY = 0;
    this._spaceDown = false;        // tracks spacebar for space+drag pan
    this._minimapVisible = true;
    this._minimapCorner = 'br';     // 'br' | 'bl' | 'tr' | 'tl'
    this._minimapSize = { w: MINIMAP_DEFAULT_W, h: MINIMAP_DEFAULT_H };

    this._buildShell();
  }

  setActive(active) {
    this._active = active;
    if (!active) {
      // Stop any in-progress sampling so new callstack requests
      // don't race with a subsequent mem-access query
      if (this._fetching) this._fetching = false;
    } else if (!this._fetching) {
      // Detect interrupted sampling: threadTrees has placeholder entries
      // (tree === null) from an earlier Phase 1 that never got Phase 2.
      const hasIncomplete = this._threadTrees.size > 0 &&
        [...this._threadTrees.values()].some(e => e.tree === null);
      if (hasIncomplete) {
        this._resumeSampling();
      } else if (this._threadTrees.size === 0) {
        this._renderPlaceholder('◌', 'Sampling...');
        setTimeout(() => this._startSampling(), 0);
      }
    }
  }

  setDisconnected() {
    this._threadTrees = new Map();
    this._renderPlaceholder('◎', 'Not connected to a debug session.');
  }

  // ---- Position computation -----------------------------------------------

  _computePositionsInRange(count, start, end) {
    return computePositionsInRange(count, start, end);
  }

  /**
   * Convert a {major, minor} position to a 0..1 fraction between first and last
   * trace bounds. Used for positioning thread lifetime bars on the SVG timeline.
   */
  _positionToFraction(pos, first, last) {
    return positionToFraction(pos, first, last);
  }

  // ---- Sampling (all threads) ---------------------------------------------

  async _startSampling(sampleCount = DEFAULT_SAMPLE_COUNT) {
    const threads = this.onGetThreads?.() ?? [];
    const lifetimes = this.onGetThreadLifetimes?.() ?? new Map();
    const traceBounds = this.onGetTraceBounds?.();

    if (!traceBounds?.first?.major || threads.length === 0) {
      this._renderPlaceholder('⚠', 'No trace bounds or threads available.');
      return;
    }

    this._traceBounds = traceBounds;   // cache for lifetime-to-pixel mapping
    this._fetching = true;
    this._threadTrees = new Map();
    this._fetchProgress = { done: 0, total: threads.length };
    this._placeholderEl.style.display = 'none';
    this._rowsEl.innerHTML = '';
    this._renderProgress();
    // Build the minimap up-front from the thread lifetimes so the user has
    // context while sampling runs (rows start as placeholders).
    this._renderMinimap();
    const sorted = [...threads];

    // Phase 1: render all rows immediately as placeholders
    for (const t of sorted) {
      const tid = t.threadId;
      const lt = lifetimes.get(tid);
      const range = lt
        ? { start: lt.start, end: lt.end }
        : { start: traceBounds.first, end: traceBounds.last };
      const placeholderEntry = { tree: null, validSamples: 0, range, positions: sampleCount };
      this._threadTrees.set(tid, placeholderEntry);
      this._appendThreadRow(tid, placeholderEntry);
    }
    this._refreshNaturalSize();

    // Yield so the browser paints placeholder rows before Phase 2 API calls
    await new Promise(r => setTimeout(r, 0));
    try {
      for (const t of sorted) {
        // Stop early if tab was switched away
        if (!this._fetching) break;
        const tid = t.threadId;
        const lt = lifetimes.get(tid);
        const range = lt
          ? { start: lt.start, end: lt.end }
          : { start: traceBounds.first, end: traceBounds.last };

        this._fetchProgress.currentTid = tid;
        this._renderProgress();

        const positions = this._computePositionsInRange(sampleCount, range.start, range.end);

        let tree = null;
        let validSamples = 0;
        let positionsCount = positions.length;
        if (this.onFetchAllThreadFrames) {
          // Replay-mode fast path: read every recorded callstack for this
          // thread at once instead of computing per-position samples.
          try {
            const containers = await this.onFetchAllThreadFrames(tid) ?? [];
            const valid = containers
              .map((c, i) => ({ frames: c?.frames, fraction: containers.length > 0 ? (i + 0.5) / containers.length : 0 }))
              .filter(s => Array.isArray(s.frames) && s.frames.length > 0);
            validSamples = valid.length;
            positionsCount = valid.length;
            if (valid.length > 0) {
              tree = this._buildPositionTree(valid);
            }
          } catch (err) {
            console.error('[FG] TID ' + tid + ' replay fetch error:', err);
          }
        } else if (positions.length > 0) {
          try {
            const samples = await this._fetchInBatches(positions, tid, CONCURRENCY, range);
            const valid = samples.filter(s => Array.isArray(s.frames) && s.frames.length > 0);
            validSamples = valid.length;
            if (valid.length > 0) {
              tree = this._buildPositionTree(valid);
            }
          } catch (err) {
            console.error('[FG] TID ' + tid + ' sampling error:', err);
          }
        }

        const entry = { tree, validSamples, range, positions: positionsCount };
        this._threadTrees.set(tid, entry);
        this._fetchProgress.done++;
        this._renderProgress();

        // Update this row's SVG in-place
        this._updateThreadRowSvg(tid, entry);
        this._refreshNaturalSize();
      }
    } finally {
      this._fetching = false;
      this._interrupted = false;
      // Final minimap refresh once all rows have their real trees.
      this._renderMinimap();
    }
  }

  /**
   * Measure the untransformed (natural) size of #fg-rows and feed it to
   * the minimap. We rely on scrollWidth/scrollHeight which reflect the
   * untransformed content size even when CSS transform is applied. This
   * runs after every row add/update so the minimap stays in sync.
   */
  _refreshNaturalSize() {
    if (!this._rowsEl) return;
    const naturalW = Math.max(this._rowsEl.scrollWidth, this._rowsEl.clientWidth);
    const naturalH = Math.max(this._rowsEl.scrollHeight, this._rowsEl.clientHeight);
    this._recordContentSize(naturalW, naturalH);
  }

  /**
   * Resume sampling for threads that were interrupted mid-way.
   * Preserves already-completed threads (tree !== null) and
   * re-samples only incomplete placeholder entries.
   */
  async _resumeSampling(sampleCount = DEFAULT_SAMPLE_COUNT) {
    const threads = this.onGetThreads?.() ?? [];
    const lifetimes = this.onGetThreadLifetimes?.() ?? new Map();
    const traceBounds = this.onGetTraceBounds?.();

    if (!traceBounds?.first?.major || threads.length === 0) {
      this._renderPlaceholder('⚠', 'No trace bounds or threads available.');
      this._interrupted = false;
      return;
    }

    this._interrupted = false;
    this._fetching = true;
    this._placeholderEl.style.display = 'none';

    // Count incomplete threads
    const incomplete = [];
    for (const t of threads) {
      const entry = this._threadTrees.get(t.threadId);
      if (!entry || entry.tree === null) {
        incomplete.push(t);
      }
    }

    if (incomplete.length === 0) {
      // Everything was already done — just update progress display
      this._fetchProgress = { done: this._threadTrees.size, total: this._threadTrees.size };
      this._renderProgress();
      this._loadingEl.style.display = 'none';
      this._fetching = false;
      return;
    }

    this._fetchProgress = { done: 0, total: incomplete.length };
    this._renderProgress();

    for (const t of incomplete) {
      if (!this._fetching) break;
      const tid = t.threadId;
      const lt = lifetimes.get(tid);
      const range = lt
        ? { start: lt.start, end: lt.end }
        : { start: traceBounds.first, end: traceBounds.last };

      this._fetchProgress.currentTid = tid;
      this._renderProgress();

      const positions = this._computePositionsInRange(sampleCount, range.start, range.end);

      let tree = null;
      let validSamples = 0;
      let positionsCount = positions.length;
      if (this.onFetchAllThreadFrames) {
        try {
          const containers = await this.onFetchAllThreadFrames(tid) ?? [];
          const valid = containers
            .map((c, i) => ({ frames: c?.frames, fraction: containers.length > 0 ? (i + 0.5) / containers.length : 0 }))
            .filter(s => Array.isArray(s.frames) && s.frames.length > 0);
          validSamples = valid.length;
          positionsCount = valid.length;
          if (valid.length > 0) {
            tree = this._buildPositionTree(valid);
          }
        } catch (err) {
          console.error('[FG] TID ' + tid + ' resume replay error:', err);
        }
      } else if (positions.length > 0) {
        try {
          const samples = await this._fetchInBatches(positions, tid, CONCURRENCY, range);
          const valid = samples.filter(s => Array.isArray(s.frames) && s.frames.length > 0);
          validSamples = valid.length;
          if (valid.length > 0) {
            tree = this._buildPositionTree(valid);
          }
        } catch (err) {
          console.error('[FG] TID ' + tid + ' resume error:', err);
        }
      }

      const entry = { tree, validSamples, range, positions: positionsCount };
      this._threadTrees.set(tid, entry);
      this._fetchProgress.done++;
      this._renderProgress();

      // Update this row's SVG in-place (placeholder row already exists)
      this._updateThreadRowSvg(tid, entry);
    }

    this._fetching = false;
  }

  /**
   * Per-position fetch with concurrency=1 to avoid hanging the dk server.
   * Returns `[{ position, frames, fraction }]` in input order, with `null`
   * markers for fetch failures (filtered out by callers).
   */
  async _fetchInBatches(positions, threadId, concurrency, threadRange) {
    const allSamples = new Array(positions.length);
    let cursor = 0;

    while (cursor < positions.length) {
      if (!this._fetching) break;   // stopped mid-sampling
      const batch = positions.slice(cursor, cursor + concurrency);
      const results = await Promise.all(
        batch.map(async (pos, idx) => {
          try {
            // Small stagger to avoid hammering the single-threaded dk server
            await new Promise(r => setTimeout(r, idx * 30));
            const sample = await this._fetchOneCallstack(pos, threadId, threadRange);
            allSamples[cursor + idx] = sample;
          } catch {
            allSamples[cursor + idx] = null;
          }
        })
      );
      cursor += batch.length;
    }

    return allSamples.filter(s => s != null && Array.isArray(s.frames) && s.frames.length > 0);
  }

  async _fetchOneCallstack(position, threadId, threadRange) {
    if (!this.onFetchCallstacks) {
      return { position, frames: [], fraction: positionToFraction(position, threadRange?.start, threadRange?.end) };
    }
    try {
      const result = await this.onFetchCallstacks({ positions: [position], threadId, threadRange });
      // Backend returns [{ position, frames, fraction }]; older mock callers
      // may still return plain frames arrays — support both for safety.
      if (Array.isArray(result) && result.length > 0) {
        const first = result[0];
        if (first && typeof first === 'object' && 'frames' in first) {
          return {
            position: first.position ?? position,
            frames: Array.isArray(first.frames) ? first.frames : [],
            fraction: typeof first.fraction === 'number'
              ? first.fraction
              : positionToFraction(position, threadRange?.start, threadRange?.end),
          };
        }
      }
      return { position, frames: [], fraction: positionToFraction(position, threadRange?.start, threadRange?.end) };
    } catch (err) {
      console.error('[FG] fetchOneCallstack TID='+threadId+' error:', err);
      return { position, frames: [], fraction: positionToFraction(position, threadRange?.start, threadRange?.end) };
    }
  }

  /**
   * Build a position-aware flame tree from `{frames, fraction}[]`. The tree
   * preserves each sample's x-fraction so the renderer can place frames at
   * the actual trace position they were captured at.
   */
  _buildPositionTree(samples) {
    const frames = samples.map(s => s.frames);
    const fractions = samples.map(s => Math.max(0, Math.min(1, s.fraction)));
    return buildPositionFlameTree(frames, fractions);
  }

  // ---- Shell --------------------------------------------------------------

  _buildShell() {
    this._container.classList.add('fg-root');
    this._container.innerHTML = [
      '<div class="fg-toolbar">',
      '  <div class="fg-toolbar-title">Flame Graph</div>',
      '  <div class="fg-toolbar-subtitle">Per-thread · lifetime-aware · 10 samples</div>',
      '  <div class="fg-toolbar-right">',
      '    <span id="fg-loading" class="fg-loading" style="display:none"><span class="spinner"></span><span id="fg-progress-text"></span></span>',
      '  </div>',
      '</div>',
      '<div class="fg-body">',
      '  <div class="fg-controls">',
      '    <button id="fg-refresh" class="fg-btn secondary" type="button">↻ Refresh</button>',
      '    <span class="fg-zoom-readout" id="fg-zoom-readout" title="Wheel = zoom · Space+drag / middle-drag = pan · M = toggle map">1.00×</span>',
      '  </div>',
      '  <div class="fg-canvas-wrap" id="fg-canvas-wrap">',
      '    <div id="fg-rows" class="fg-rows"></div>',
      '    <div id="fg-tooltip" class="fg-tooltip" style="display:none"></div>',
      '    <div id="fg-placeholder" class="fg-placeholder"></div>',
      '  </div>',
      '  <div id="fg-legend" class="fg-legend">',
      '    <span class="fg-legend-item"><span class="fg-legend-swatch" style="background:hsl(200,60%,50%)"></span>Wide = hot</span>',
      '    <span class="fg-legend-item"><span class="fg-legend-swatch" style="background:hsl(200,20%,35%)"></span>Narrow = cold</span>',
      '  </div>',
      '  <div class="fg-minimap" id="fg-minimap" data-corner="br">',
      '    <div class="fg-minimap-header" id="fg-minimap-header">',
      '      <span class="fg-minimap-title">Map</span>',
      '      <span class="fg-minimap-hint">Wheel · Space+Drag · M</span>',
      '      <button class="fg-minimap-close" id="fg-minimap-close" type="button" title="Hide (M)">×</button>',
      '    </div>',
      '    <div class="fg-minimap-content" id="fg-minimap-content">',
      '      <svg class="fg-minimap-svg" id="fg-minimap-svg" preserveAspectRatio="none"></svg>',
      '      <div class="fg-minimap-viewport" id="fg-minimap-viewport"></div>',
      '    </div>',
      '  </div>',
      '  <button class="fg-minimap-reopen" id="fg-minimap-reopen" type="button" style="display:none" title="Show minimap (M)">Map</button>',
      '</div>'
    ].join('');

    this._loadingEl = this._container.querySelector('#fg-loading');
    this._progressText = this._container.querySelector('#fg-progress-text');
    this._rowsEl = this._container.querySelector('#fg-rows');
    this._tooltipEl = this._container.querySelector('#fg-tooltip');
    this._placeholderEl = this._container.querySelector('#fg-placeholder');
    this._refreshBtn = this._container.querySelector('#fg-refresh');
    this._canvasWrapEl = this._container.querySelector('#fg-canvas-wrap');
    this._bodyEl = this._container.querySelector('.fg-body');

    // Minimap refs (Option B)
    this._zoomReadoutEl = this._container.querySelector('#fg-zoom-readout');
    this._minimapEl = this._container.querySelector('#fg-minimap');
    this._minimapHeaderEl = this._container.querySelector('#fg-minimap-header');
    this._minimapContentEl = this._container.querySelector('#fg-minimap-content');
    this._minimapSvgEl = this._container.querySelector('#fg-minimap-svg');
    this._minimapViewportEl = this._container.querySelector('#fg-minimap-viewport');
    this._minimapCloseBtn = this._container.querySelector('#fg-minimap-close');
    this._minimapReopenBtn = this._container.querySelector('#fg-minimap-reopen');

    // Refresh
    this._refreshBtn?.addEventListener('click', () => this._startSampling());

    // Global pan/zoom + minimap interaction (Option B)
    this._installPanZoom();
    this._installMinimapInteractions();

    this._renderPlaceholder('◌', 'Click Refresh to begin sampling.');
  }

  // _renderTimelineAxis was removed — per-thread rows are now position-aware
  // (built with buildPositionFlameTree + renderPositionFlameRow) so the row
  // itself shows where in the lifetime each frame lives, no top axis needed.

  _renderProgress() {
    const { done, total, currentTid } = this._fetchProgress;
    if (total === 0) return;
    this._loadingEl.style.display = 'inline-flex';
    const tidStr = currentTid != null ? `TID ${currentTid} · ` : '';
    this._progressText.textContent = `${tidStr}${done}/${total} threads`;
    if (done >= total) {
      this._loadingEl.style.display = 'none';
    }
  }

  _renderPlaceholder(icon, text) {
    this._placeholderEl.innerHTML = [
      '<div class="fg-empty">',
      `  <div class="fg-empty-icon">${this._esc(icon)}</div>`,
      `  <div class="fg-empty-text">${this._esc(text)}</div>`,
      '</div>'
    ].join('');
    this._placeholderEl.style.display = 'flex';
    this._rowsEl.innerHTML = '';
  }

  // ---- Global pan/zoom (Option B minimap) -------------------------------

  /**
   * Install wheel + drag handlers on the canvas wrap. Wheel zooms toward
   * the cursor (Figma-style anchor). Space+drag or middle-mouse-drag pans.
   * Plain left-click on a row is left untouched so per-row frame
   * drill-in (mem-access jump) still works.
   */
  _installPanZoom() {
    const wrap = this._canvasWrapEl;
    if (!wrap) return;

    // Wheel = zoom toward cursor. We preventDefault so the page doesn't
    // scroll while the user is zooming the canvas.
    wrap.addEventListener('wheel', (e) => {
      // Only intercept when the wheel happens over the canvas wrap itself
      // (not the minimap).
      if (e.target.closest('.fg-minimap')) return;
      e.preventDefault();
      const rect = wrap.getBoundingClientRect();
      const cursorX = e.clientX - rect.left;
      const cursorY = e.clientY - rect.top;
      // Negative deltaY = scroll up = zoom in (per Figma convention).
      const factor = e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
      this._zoomAt(cursorX, cursorY, factor);
    }, { passive: false });

    // Pan via space+drag (pointerdown with spaceDown) or middle-mouse.
    let panning = false;
    let panStart = null;
    wrap.addEventListener('pointerdown', (e) => {
      const isMiddle = e.button === 1;
      const isSpaceDrag = e.button === 0 && this._spaceDown;
      if (!isMiddle && !isSpaceDrag) return;
      e.preventDefault();
      panning = true;
      panStart = { x: e.clientX, y: e.clientY, panX: this._panX, panY: this._panY };
      wrap.setPointerCapture(e.pointerId);
      wrap.style.cursor = 'grabbing';
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!panning || !panStart) return;
      this._panX = panStart.panX + (e.clientX - panStart.x);
      this._panY = panStart.panY + (e.clientY - panStart.y);
      this._applyTransform();
    });
    const endPan = (e) => {
      if (!panning) return;
      panning = false;
      panStart = null;
      try { wrap.releasePointerCapture(e.pointerId); } catch {}
      wrap.style.cursor = this._spaceDown ? 'grab' : '';
    };
    wrap.addEventListener('pointerup', endPan);
    wrap.addEventListener('pointercancel', endPan);

    // Keyboard: track spacebar down for space+drag, M to toggle minimap.
    this._onKeyDown = (e) => {
      if (!this._active) return;
      if (e.key === ' ' || e.code === 'Space') {
        if (!this._spaceDown) {
          this._spaceDown = true;
          if (this._canvasWrapEl) this._canvasWrapEl.style.cursor = 'grab';
        }
        e.preventDefault();
      } else if (e.key === 'm' || e.key === 'M') {
        // Don't toggle if the user is typing in an input
        const t = e.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
        this._toggleMinimap();
      } else if (e.key === '0') {
        // 0 = reset view (Photoshop-style)
        this._resetView();
      }
    };
    this._onKeyUp = (e) => {
      if (e.key === ' ' || e.code === 'Space') {
        this._spaceDown = false;
        if (this._canvasWrapEl) this._canvasWrapEl.style.cursor = '';
      }
    };
    document.addEventListener('keydown', this._onKeyDown);
    document.addEventListener('keyup', this._onKeyUp);

    // Resize: refresh the minimap viewport when the wrap changes size.
    this._onResize = () => {
      this._refreshNaturalSize();
      this._updateMinimapViewport();
    };
    if (typeof ResizeObserver !== 'undefined' && this._canvasWrapEl) {
      this._resizeObserver = new ResizeObserver(() => this._onResize());
      this._resizeObserver.observe(this._canvasWrapEl);
    } else {
      window.addEventListener('resize', this._onResize);
    }
  }

  _zoomAt(cursorX, cursorY, factor) {
    const oldZoom = this._zoom;
    const newZoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, oldZoom * factor));
    if (newZoom === oldZoom) return;
    // Anchor: keep the point under the cursor stationary.
    // The visible position of a content point (cx, cy) is:
    //   screenX = panX + cx * zoom
    // We want the same screenX before and after the zoom change:
    //   panX + cursorX = newPanX + cursorX * newZoom / oldZoom
    // Wait — the canvas is inside wrap; content (cx, cy) maps to:
    //   screenX = (cx + panX) * zoom   WRONG; let me redo this.
    // The transform is `transform: translate(panX, panY) scale(zoom)`.
    // A content point (cx, cy) is rendered at:
    //   screenX = panX + cx * zoom
    // So if the user wants (cx, cy) to stay under cursorX:
    //   panX_new + cx * newZoom = cursorX
    //   cx = (cursorX - panX_old) / oldZoom
    //   panX_new = cursorX - cx * newZoom = cursorX - (cursorX - panX_old) * newZoom/oldZoom
    const ratio = newZoom / oldZoom;
    this._panX = cursorX - (cursorX - this._panX) * ratio;
    this._panY = cursorY - (cursorY - this._panY) * ratio;
    this._zoom = newZoom;
    this._applyTransform();
  }

  _resetView() {
    this._zoom = 1;
    this._panX = 0;
    this._panY = 0;
    this._applyTransform();
  }

  _applyTransform() {
    if (!this._rowsEl) return;
    this._rowsEl.style.transform =
      `translate(${this._panX}px, ${this._panY}px) scale(${this._zoom})`;
    this._rowsEl.style.transformOrigin = '0 0';
    if (this._zoomReadoutEl) {
      this._zoomReadoutEl.textContent = `${this._zoom.toFixed(2)}×`;
    }
    this._updateMinimapViewport();
  }

  // ---- Minimap (Option B) -----------------------------------------------

  /**
   * Build the per-thread bars in the minimap SVG. Each thread is rendered
   * as a single horizontal bar positioned by lifetime fraction. The bar
   * color uses the same depth-ramp as the main view, but applied at a
   * synthetic depth derived from the thread index — so the minimap
   * instantly shows thread density / activity without rendering the full
   * flame tree.
   */
  _renderMinimap() {
    const svg = this._minimapSvgEl;
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const tb = this._traceBounds;
    if (!tb?.first?.major || !tb?.last?.major) {
      // No trace yet — leave the SVG empty.
      this._updateMinimapViewport();
      return;
    }
    const threads = this.onGetThreads?.() ?? [];
    const lifetimes = this.onGetThreadLifetimes?.() ?? new Map();
    // SVG viewBox: width = trace span, height = thread count + padding.
    const PADDING_Y = 2;
    const BAR_H = 4;          // each thread bar height in svg-units
    const GAP_Y = 1;          // gap between bars
    const H = PADDING_Y * 2 + threads.length * (BAR_H + GAP_Y);
    svg.setAttribute('viewBox', `0 0 1000 ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    // Trace lives in [0, 1000] in this viewBox; convert positions to fractions
    // (already what _positionToFraction returns).
    let y = PADDING_Y;
    threads.forEach((t, idx) => {
      const tid = t.threadId;
      const lt = lifetimes.get(tid);
      if (!lt?.start || !lt?.end) {
        y += BAR_H + GAP_Y;
        return;
      }
      const x0 = this._positionToFraction(lt.start, tb.first, tb.last) * 1000;
      const x1 = this._positionToFraction(lt.end, tb.first, tb.last) * 1000;
      const w = Math.max(1, x1 - x0);
      const bar = this._svgNS('rect');
      bar.setAttribute('x', String(x0));
      bar.setAttribute('y', String(y));
      bar.setAttribute('width', String(w));
      bar.setAttribute('height', String(BAR_H));
      // Calm depth-ramp at synthetic depth based on row index — gives the
      // minimap a soft gradient that hints at activity density (more bars
      // visually = more threads = busier trace).
      const hue = 140 - idx * 4;
      bar.setAttribute('fill', `hsl(${hue}, 45%, 55%)`);
      bar.setAttribute('opacity', '0.85');
      svg.appendChild(bar);
      y += BAR_H + GAP_Y;
    });
    this._updateMinimapViewport();
  }

  /**
   * Position + size the viewport indicator on the minimap to mirror
   * the current pan/zoom of the main canvas. The viewport rect shows
   * the visible portion of the (pan, zoom)-transformed content.
   *
   * The content's natural width is `_naturalContentWidth` (the unwrapped
   * width of #fg-rows). At zoom=1, pan=0, the visible region is
   * (0, 0) to (wrapWidth, wrapHeight). At zoom z, pan (px, py),
   * the visible content rect is:
   *   contentX = (-panX) / zoom
   *   contentY = (-panY) / zoom
   *   contentW = wrapWidth / zoom
   *   contentH = wrapHeight / zoom
   * Then we map content coords to minimap svg-units.
   */
  _updateMinimapViewport() {
    if (!this._minimapViewportEl || !this._minimapContentEl) return;
    const svg = this._minimapSvgEl;
    const wrap = this._canvasWrapEl;
    if (!svg || !wrap) return;
    const wrapW = wrap.clientWidth;
    const wrapH = wrap.clientHeight;
    if (wrapW === 0 || wrapH === 0) return;
    // Natural content size = unwrapped #fg-rows scroll size. We can't
    // easily measure it while it's transformed, so use a stored baseline
    // set on the first row render. Fall back to wrapW so the viewport
    // still shows.
    const naturalW = this._naturalContentWidth || wrapW;
    const naturalH = this._naturalContentHeight || wrapH;
    // Visible content region in untransformed coords:
    const visX = -this._panX / this._zoom;
    const visY = -this._panY / this._zoom;
    const visW = wrapW / this._zoom;
    const visH = wrapH / this._zoom;
    // Map to minimap svg-units (0..1000 wide, 0..H tall).
    const svgH = Number(svg.getAttribute('viewBox')?.split(' ')?.[3] || 0) || naturalH;
    const mmX = (visX / naturalW) * 1000;
    const mmY = (visY / naturalH) * svgH;
    const mmW = (visW / naturalW) * 1000;
    const mmH = (visH / naturalH) * svgH;
    // Convert minimap-svg-units to screen px (the content area is the
    // minimap content div, which is the SVG's bounding box).
    const contentRect = this._minimapContentEl.getBoundingClientRect();
    if (contentRect.width === 0) return;
    const scaleX = contentRect.width / 1000;
    const scaleY = contentRect.height / svgH;
    let left = mmX * scaleX;
    let top = mmY * scaleY;
    let width = Math.max(6, mmW * scaleX);
    let height = Math.max(6, mmH * scaleY);
    // Clamp inside the minimap content area so the rect never escapes.
    if (left + width > contentRect.width) width = contentRect.width - left;
    if (top + height > contentRect.height) height = contentRect.height - top;
    if (left < 0) { width += left; left = 0; }
    if (top < 0) { height += top; top = 0; }
    const v = this._minimapViewportEl;
    v.style.left = `${left}px`;
    v.style.top = `${top}px`;
    v.style.width = `${Math.max(4, width)}px`;
    v.style.height = `${Math.max(4, height)}px`;
  }

  _installMinimapInteractions() {
    // Close button + reopen button toggle visibility
    this._minimapCloseBtn?.addEventListener('click', () => this._toggleMinimap(false));
    this._minimapReopenBtn?.addEventListener('click', () => this._toggleMinimap(true));

    // Drag the viewport rect to pan the main view
    const v = this._minimapViewportEl;
    let dragging = false;
    let dragStart = null;
    v?.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      dragging = true;
      const r = v.getBoundingClientRect();
      dragStart = {
        x: e.clientX, y: e.clientY,
        panX: this._panX, panY: this._panY,
        rectW: r.width, rectH: r.height,
      };
      v.setPointerCapture(e.pointerId);
      v.style.cursor = 'grabbing';
    });
    v?.addEventListener('pointermove', (e) => {
      if (!dragging || !dragStart) return;
      // Drag deltas in minimap-content pixels → main-view pan deltas.
      // Each minimap pixel = (naturalW / 1000) / zoom content pixels,
      // which equals (mainViewPx / minimapPx) of pan.
      const contentRect = this._minimapContentEl.getBoundingClientRect();
      const svg = this._minimapSvgEl;
      const svgH = Number(svg.getAttribute('viewBox')?.split(' ')?.[3] || 0) || 1;
      const naturalW = this._naturalContentWidth || contentRect.width;
      const naturalH = this._naturalContentHeight || contentRect.height;
      // Pixels per minimap-svg-unit
      const pxPerUnitX = contentRect.width / 1000;
      const pxPerUnitY = contentRect.height / svgH;
      // Convert pixel delta to content-svg-unit delta, then to main-view pixels.
      const dxUnits = (e.clientX - dragStart.x) / pxPerUnitX;
      const dyUnits = (e.clientY - dragStart.y) / pxPerUnitY;
      const dxContent = (dxUnits / 1000) * naturalW;
      const dyContent = (dyUnits / svgH) * naturalH;
      this._panX = dragStart.panX + dxContent * this._zoom;
      this._panY = dragStart.panY + dyContent * this._zoom;
      this._applyTransform();
    });
    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      dragStart = null;
      try { v.releasePointerCapture(e.pointerId); } catch {}
      v.style.cursor = 'grab';
    };
    v?.addEventListener('pointerup', endDrag);
    v?.addEventListener('pointercancel', endDrag);

    // Click outside the viewport (but inside the minimap content) =
    // center the main view on that point.
    this._minimapContentEl?.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.fg-minimap-viewport')) return; // handled above
      const contentRect = this._minimapContentEl.getBoundingClientRect();
      const svg = this._minimapSvgEl;
      const svgH = Number(svg.getAttribute('viewBox')?.split(' ')?.[3] || 0) || 1;
      const naturalW = this._naturalContentWidth || contentRect.width;
      const naturalH = this._naturalContentHeight || contentRect.height;
      const pxPerUnitX = contentRect.width / 1000;
      const pxPerUnitY = contentRect.height / svgH;
      const contentX = ((e.clientX - contentRect.left) / pxPerUnitX / 1000) * naturalW;
      const contentY = ((e.clientY - contentRect.top) / pxPerUnitY / svgH) * naturalH;
      const wrap = this._canvasWrapEl;
      const wrapW = wrap.clientWidth;
      const wrapH = wrap.clientHeight;
      // Center the clicked content point in the main view.
      this._panX = -(contentX - wrapW / 2 / this._zoom) * this._zoom;
      this._panY = -(contentY - wrapH / 2 / this._zoom) * this._zoom;
      this._applyTransform();
    });

    // Header drag = reposition to nearest corner.
    let headerDrag = null;
    this._minimapHeaderEl?.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      headerDrag = { startX: e.clientX, startY: e.clientY, corner: this._minimapCorner };
      this._minimapHeaderEl.setPointerCapture(e.pointerId);
    });
    this._minimapHeaderEl?.addEventListener('pointermove', (e) => {
      if (!headerDrag) return;
      const wrap = this._bodyEl;
      if (!wrap) return;
      const rect = wrap.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const midX = rect.width / 2;
      const midY = rect.height / 2;
      const corner = (cy < midY ? 't' : 'b') + (cx < midX ? 'l' : 'r');
      if (corner !== this._minimapCorner) {
        this._minimapCorner = corner;
        this._minimapEl.dataset.corner = corner;
      }
    });
    const endHeaderDrag = (e) => {
      if (!headerDrag) return;
      headerDrag = null;
      try { this._minimapHeaderEl.releasePointerCapture(e.pointerId); } catch {}
    };
    this._minimapHeaderEl?.addEventListener('pointerup', endHeaderDrag);
    this._minimapHeaderEl?.addEventListener('pointercancel', endHeaderDrag);
  }

  _toggleMinimap(forceVisible) {
    const next = forceVisible != null ? forceVisible : !this._minimapVisible;
    this._minimapVisible = next;
    if (this._minimapEl) this._minimapEl.style.display = next ? '' : 'none';
    if (this._minimapReopenBtn) this._minimapReopenBtn.style.display = next ? 'none' : '';
  }

  /**
   * Called by the row renderer whenever a row is added or updated, so the
   * minimap can track the natural (untransformed) content size. The
   * minimap needs naturalW/H to map the viewport rect correctly.
   */
  _recordContentSize(naturalW, naturalH) {
    this._naturalContentWidth = naturalW;
    this._naturalContentHeight = naturalH;
    this._updateMinimapViewport();
  }

  // ---- Row rendering ------------------------------------------------------

  /**
   * Append a single thread row — used for incremental rendering during sampling.
   */
  _appendThreadRow(tid, entry) {
    const row = this._renderThreadRow(tid, entry);
    row.dataset.tid = String(tid);
    this._rowsEl.appendChild(row);
    if (entry.tree) this._wireRowEvents(row);
  }

  _updateThreadRowSvg(tid, entry) {
    // Find existing row and replace its SVG + label in-place
    const row = this._rowsEl.querySelector(`.fg-thread-row[data-tid="${tid}"]`);
    if (!row) return;

    const tb = this._traceBounds;

    // Compute lifetime proportions for proportional SVG width + positioning
    let startFrac = 0, endFrac = 1;
    if (tb?.first?.major && tb?.last?.major && entry.range) {
      startFrac = this._positionToFraction(entry.range.start, tb.first, tb.last);
      endFrac = this._positionToFraction(entry.range.end, tb.first, tb.last);
    }
    const threadPct = Math.max(0, (endFrac - startFrac) * 100);
    const threadWidth = Math.max(MIN_BOX_WIDTH, Math.round((endFrac - startFrac) * 1200));

    // Update label metadata
    const meta = row.querySelector('.fg-thread-meta');
    if (meta && entry.range) {
      const lifetime = `${entry.range.start?.major ?? '?'}:${entry.range.start?.minor ?? 0}–${entry.range.end?.major ?? '?'}:${entry.range.end?.minor ?? 0}`;
      meta.textContent = `${lifetime} · ${entry.validSamples}/${entry.positions} stacks`;
    }

    // Replace placeholder/spinner with real SVG
    const oldSvg = row.querySelector('.fg-thread-svg');
    const oldEmpty = row.querySelector('.fg-thread-empty');
    if (oldSvg) oldSvg.remove();
    if (oldEmpty) oldEmpty.remove();

    if (entry.tree) {
      row._fgThreadRange = entry.range ?? null;
      const { tree, rowHeight, svgH } =
        this._computeRowLayout(entry);
      // SVG wrapper — fills remaining space after label, SVG positioned within
      const wrapper = document.createElement('div');
      wrapper.style.flex = '1';
      wrapper.style.minWidth = '0';
      wrapper.style.position = 'relative';
      wrapper.style.height = `${svgH}px`;

      const svg = this._svgNS('svg');
      svg.setAttribute('class', 'fg-thread-svg');
      svg.dataset.tid = String(tid);
      svg.setAttribute('viewBox', `0 0 ${threadWidth} ${svgH}`);
      svg.setAttribute('width', String(threadWidth));
      svg.setAttribute('height', String(svgH));
      svg.setAttribute('preserveAspectRatio', 'none');

      // Position proportionally within wrapper (like timeline thread bars)
      svg.style.position = 'absolute';
      svg.style.left = `${startFrac * 100}%`;
      svg.style.width = `${threadPct}%`;
      svg.style.top = '0';
      svg.style.height = '100%';

      // Subtle background bar for thread lifetime region
      const lifeBg = this._svgNS('rect');
      lifeBg.setAttribute('x', '0');
      lifeBg.setAttribute('y', '0');
      lifeBg.setAttribute('width', String(threadWidth));
      lifeBg.setAttribute('height', String(svgH));
      lifeBg.setAttribute('fill', 'rgba(50, 90, 65, 0.25)');
      lifeBg.setAttribute('stroke', 'rgba(90, 145, 110, 0.5)');
      lifeBg.setAttribute('stroke-width', '1');
      svg.appendChild(lifeBg);

      renderPositionFlameRow(svg, tree, threadWidth, svgH, {
        rowHeight,
        fontSize: FONT_SIZE,
        minBoxWidth: MIN_BOX_WIDTH,
        totalCount: tree.count,
      });
      // HTML label overlay — wraps the SVG, mirrors its left/width so labels
      // sit exactly inside each rect. Pattern parallels TimelineFlameView's
      // ftl-label-overlay.
      const { overlay, labelByFrame } = this._buildRowLabelOverlay(svg, startFrac, threadPct);
      wrapper.appendChild(svg);
      wrapper.appendChild(overlay);
      row.appendChild(wrapper);
      // ResizeObserver keeps label dimensions correct across window resize,
      // tab activation, and any CSS-driven width change.
      this._installRowResizeObserver(wrapper, svg, labelByFrame, threadWidth);
      this._positionRowLabels(svg, labelByFrame, wrapper, threadWidth);
      this._wireRowEvents(row);
    } else {
      const empty = document.createElement('div');
      empty.className = 'fg-thread-empty';
      empty.textContent = 'no callstack data';
      row.appendChild(empty);
    }
  }

  _wireRowEvents(row) {
    // Wire up SVG click/hover event delegation on a single row
    const svg = row.querySelector('.fg-thread-svg');
    if (!svg) return;

    svg.addEventListener('mousemove', (e) => {
      const frameEl = e.target.closest('.fg-frame');
      if (frameEl) {
        const name = frameEl.dataset.name || '';
        const count = frameEl.dataset.count || '';
        const pct = frameEl.dataset.pct || '';
        // Translate startFrac/endFrac (set by renderPositionFlameNode) back
        // to TTD positions along this thread's lifetime range — gives the
        // tooltip the same "range: (a:b) → (c:d)" shape as the Timeline tab.
        let rangeStr = '';
        const startFrac = Number(frameEl.dataset.startFrac);
        const endFrac = Number(frameEl.dataset.endFrac);
        const range = row._fgThreadRange;
        if (range && Number.isFinite(startFrac) && Number.isFinite(endFrac)) {
          const startPos = posAtFraction(range, startFrac);
          const endPos = posAtFraction(range, endFrac);
          if (startPos && endPos) {
            rangeStr = `<br>range: ${formatPos(startPos)} → ${formatPos(endPos)}`;
          }
        }
        this._tooltipEl.innerHTML =
          `<strong>${this._esc(name)}</strong><br>${count} samples (${pct}%)${rangeStr}`;
        this._tooltipEl.style.display = 'block';

        // Position near cursor horizontally, centralized vertically
        const bodyRect = this._bodyEl.getBoundingClientRect();
        const tw = this._tooltipEl.offsetWidth;
        const th = this._tooltipEl.offsetHeight;
        const PAD = 16;

        // Horizontal: prefer right of cursor, flip left if near right boundary
        let tx = e.clientX + PAD;
        if (tx + tw > bodyRect.right - PAD) {
          tx = e.clientX - tw - PAD;
        }
        if (tx < bodyRect.left + PAD) tx = bodyRect.left + PAD;

        // Vertical: centered in visible area, loosely near cursor row
        let ty = bodyRect.top + bodyRect.height * 0.35 - th / 2;
        if (ty < bodyRect.top + PAD) ty = bodyRect.top + PAD;
        if (ty + th > bodyRect.bottom - PAD) ty = bodyRect.bottom - th - PAD;

        // Convert to canvas-wrap-relative coordinates
        const wrapRect = this._canvasWrapEl.getBoundingClientRect();
        this._tooltipEl.style.left = (tx - wrapRect.left) + 'px';
        this._tooltipEl.style.top = (ty - wrapRect.top) + 'px';
      } else {
        this._tooltipEl.style.display = 'none';
      }
    });

    svg.addEventListener('mouseleave', () => {
      this._tooltipEl.style.display = 'none';
    });

    svg.addEventListener('click', (e) => {
      const frameEl = e.target.closest('.fg-frame');
      if (frameEl && frameEl.dataset.minAddr && this.onClickFrame) {
        const start = frameEl.dataset.minAddr;
        const end = frameEl.dataset.maxAddr || frameEl.dataset.minAddr;
        // Use actual range from callstack samples, pad slightly for alignment
        const range = BigInt(end) - BigInt(start);
        const pad = range > 0n ? 0x10n : 0x100n; // 16-byte pad, or 256 if single address
        const paddedEnd = '0x' + (BigInt(end) + pad).toString(16);
        this.onClickFrame(start, paddedEnd, 'E');
      }
    });
  }

  _renderThreadRow(tid, entry) {
    const tb = this._traceBounds;
    const row = document.createElement('div');
    row.className = 'fg-thread-row';

    // Compute lifetime proportions for proportional SVG width + positioning
    let startFrac = 0, endFrac = 1;
    if (tb?.first?.major && tb?.last?.major && entry.range) {
      startFrac = this._positionToFraction(entry.range.start, tb.first, tb.last);
      endFrac = this._positionToFraction(entry.range.end, tb.first, tb.last);
    }
    const threadPct = Math.max(0, (endFrac - startFrac) * 100);
    const threadWidth = Math.max(MIN_BOX_WIDTH, Math.round((endFrac - startFrac) * 1200));

    // Label
    const label = document.createElement('div');
    label.className = 'fg-thread-label';

    const lifetime = entry.range
      ? `${entry.range.start?.major ?? '?'}:${entry.range.start?.minor ?? 0}–${entry.range.end?.major ?? '?'}:${entry.range.end?.minor ?? 0}`
      : 'full trace';

    label.innerHTML = [
      `<span class="fg-thread-tid">TID ${tid}</span>`,
      `<span class="fg-thread-meta">${lifetime} · ${entry.validSamples}/${entry.positions} stacks</span>`
    ].join('');

    row.appendChild(label);

    // SVG
    if (entry.tree) {
      row._fgThreadRange = entry.range ?? null;
      const { tree, rowHeight, svgH } =
        this._computeRowLayout(entry);
      // SVG wrapper — fills remaining space after label, SVG positioned within
      const wrapper = document.createElement('div');
      wrapper.style.flex = '1';
      wrapper.style.minWidth = '0';
      wrapper.style.position = 'relative';
      wrapper.style.height = `${svgH}px`;

      const svg = this._svgNS('svg');
      svg.setAttribute('class', 'fg-thread-svg');
      svg.dataset.tid = String(tid);
      svg.setAttribute('viewBox', `0 0 ${threadWidth} ${svgH}`);
      svg.setAttribute('width', String(threadWidth));
      svg.setAttribute('height', String(svgH));
      svg.setAttribute('preserveAspectRatio', 'none');

      // Position proportionally within wrapper (like timeline thread bars)
      svg.style.position = 'absolute';
      svg.style.left = `${startFrac * 100}%`;
      svg.style.width = `${threadPct}%`;
      svg.style.top = '0';
      svg.style.height = '100%';

      // Subtle background bar for thread lifetime region
      const lifeBg = this._svgNS('rect');
      lifeBg.setAttribute('x', '0');
      lifeBg.setAttribute('y', '0');
      lifeBg.setAttribute('width', String(threadWidth));
      lifeBg.setAttribute('height', String(svgH));
      lifeBg.setAttribute('fill', 'rgba(50, 90, 65, 0.25)');
      lifeBg.setAttribute('stroke', 'rgba(90, 145, 110, 0.5)');
      lifeBg.setAttribute('stroke-width', '1');
      svg.appendChild(lifeBg);

      // Render frames — each frame sits at its sample's fraction of the
      // thread lifetime, so a function that only ran in the last quarter of
      // the trace appears in the last quarter of the row (same semantics
      // as the Timeline tab).
      renderPositionFlameRow(svg, tree, threadWidth, svgH, {
        rowHeight,
        fontSize: FONT_SIZE,
        minBoxWidth: MIN_BOX_WIDTH,
        totalCount: tree.count,
      });

      // HTML label overlay — wraps the SVG, mirrors its left/width so labels
      // sit exactly inside each rect. Pattern parallels TimelineFlameView's
      // ftl-label-overlay.
      const { overlay, labelByFrame } = this._buildRowLabelOverlay(svg, startFrac, threadPct);

      wrapper.appendChild(svg);
      wrapper.appendChild(overlay);
      row.appendChild(wrapper);
      this._installRowResizeObserver(wrapper, svg, labelByFrame, threadWidth);
      this._positionRowLabels(svg, labelByFrame, wrapper, threadWidth);
    } else {
      const empty = document.createElement('div');
      empty.className = 'fg-thread-empty';
      empty.textContent = 'no callstack data';
      row.appendChild(empty);
    }

    return row;
  }

  /** Walk the tree once to count its deepest level — same walk
   *  renderPositionFlameRow runs internally. */
  _treeMaxDepth(node) {
    if (!node) return 0;
    let d = 0;
    const walk = (n, cur) => {
      if (cur > d) d = cur;
      for (const c of n.children) walk(c, cur + 1);
    };
    walk(node, 0);
    return d;
  }

  /**
   * Compute row geometry for the position-aware tree:
   *   - preferred rowHeight (usually ROW_HEIGHT) is used when it fits,
   *   - fits deep trees into (depth + 1) rows by shrinking each row
   *     down to MIN_ROW_HEIGHT, so the SVG never overflows vertically.
   */
  _computeRowLayout(entry) {
    const tree = entry.tree;
    const depth = this._treeMaxDepth(tree);
    const targetH = (depth + 1) * ROW_HEIGHT + 2;
    const rowHeight = fitRowHeight(targetH, depth, ROW_HEIGHT, MIN_ROW_HEIGHT);
    const svgH = (depth + 1) * rowHeight + 2;
    return { tree, depth, rowHeight, svgH };
  }

  // ---- HTML label overlay (parallels TimelineFlameView's ftl-label-overlay)

  /**
   * Create an overlay div positioned exactly like the SVG sits inside its
   * wrapper (same left/width/top/height percentages), then populate it with
   * one <div class="fg-row-label"><span class="fg-row-label-text">…</span></div>
   * per <g class="fg-frame"> in the SVG. Returns the overlay element plus a
   * labelByFrame map so the caller can position every label after mount.
   */
  _buildRowLabelOverlay(svg, startFrac, threadPct) {
    const overlay = document.createElement('div');
    overlay.className = 'fg-thread-label-overlay';
    overlay.style.position = 'absolute';
    overlay.style.left = `${startFrac * 100}%`;
    overlay.style.width = `${threadPct}%`;
    overlay.style.top = '0';
    overlay.style.height = '100%';
    overlay.style.pointerEvents = 'none';
    overlay.style.overflow = 'hidden';

    const groups = svg.querySelectorAll('g.fg-frame');
    const labelByFrame = new Map();
    const fragment = document.createDocumentFragment();
    for (const g of groups) {
      const label = document.createElement('div');
      label.className = 'fg-row-label';
      const span = document.createElement('span');
      span.className = 'fg-row-label-text';
      const name = g.dataset.name ?? '';
      // Default to the full name; _positionRowLabels swaps it for the
      // namespace-trimmed version when the rect is too narrow.
      span.textContent = name;
      span.title = name;
      label.appendChild(span);
      fragment.appendChild(label);
      labelByFrame.set(g, label);
    }
    overlay.appendChild(fragment);
    return { overlay, labelByFrame };
  }

  /**
   * Position each overlay label to sit inside its rect's geometry (in
   * viewBox units, since FlameGraphView rows are not zoomed). Labels are
   * hidden below MIN_LABEL_WIDTH_PX and switch to the namespace-tail
   * (`after!`) below FULL_NAME_THRESHOLD_PX. No-op when the overlay has
   * no labels (empty tree).
   *
   * `xScale` converts viewBox units to CSS pixels (`overlay.clientWidth /
   * threadWidth`); pass 1 when unknown and the next ResizeObserver tick
   * will re-apply with the correct scale.
   *
   * `wrapper` is the absolutely-positioned parent of both the SVG and the
   * overlay — its clientWidth is the canonical "screen px per viewBox unit"
   * reference, so we read it directly to recompute xScale per call.
   */
  _positionRowLabels(svg, labelByFrame, wrapper, threadWidth) {
    if (!svg || labelByFrame.size === 0) return;
    const xScale = wrapper && threadWidth > 0
      ? Math.max(0, wrapper.clientWidth / threadWidth)
      : 1;
    for (const [g, label] of labelByFrame) {
      const rect = g.querySelector('rect');
      if (!rect) continue;
      const rectX = Number(rect.getAttribute('x')) || 0;
      const rectY = Number(rect.getAttribute('y')) || 0;
      const rectW = Number(rect.getAttribute('width')) || 0;
      const rectH = Number(rect.getAttribute('height')) || 0;
      // Decide visibility based on the actual on-screen width so very-narrow
      // rects (small xScale) don't try to render an oversized label.
      const screenW = rectW * xScale;
      if (screenW < MIN_LABEL_WIDTH_PX) {
        if (label.style.display !== 'none') label.style.display = 'none';
        continue;
      }
      if (label.style.display === 'none') label.style.display = '';
      label.style.left = `${rectX * xScale}px`;
      label.style.top = `${rectY}px`;
      label.style.width = `${rectW * xScale}px`;
      label.style.height = `${rectH}px`;
      const fullName = g.dataset.name ?? '';
      const tail = fullName.split('!').pop() || fullName;
      const span = label.querySelector('.fg-row-label-text');
      const desired = screenW >= FULL_NAME_THRESHOLD_PX ? fullName : tail;
      if (span && span.textContent !== desired) span.textContent = desired;
    }
  }

  /**
   * Attach a ResizeObserver to the row's wrapper so label coordinates stay
   * correct when the wrapper resizes (window resize, tab activation, label
   * column width change). The observer is stored on the wrapper element so
   * it is disposed when the row is torn down.
   */
  _installRowResizeObserver(wrapper, svg, labelByFrame, threadWidth) {
    if (!wrapper || typeof ResizeObserver === 'undefined') return;
    if (wrapper.__fgResizeObserver) return;
    const ro = new ResizeObserver(() => {
      this._positionRowLabels(svg, labelByFrame, wrapper, threadWidth);
    });
    ro.observe(wrapper);
    wrapper.__fgResizeObserver = ro;
  }

  _svgNS(tag) {
    return document.createElementNS('http://www.w3.org/2000/svg', tag);
  }

  _esc(value) {
    return String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
}
