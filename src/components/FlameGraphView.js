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
      }
    } finally {
      this._fetching = false;
      this._interrupted = false;
    }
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

    // Refresh
    this._refreshBtn?.addEventListener('click', () => this._startSampling());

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
