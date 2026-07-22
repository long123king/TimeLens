import { Graphics, Container, Text } from 'pixi.js';
import { computePositionsInRange } from '../utils/FlameGraphRender.js';

// Lane layout constants
const LABEL_W       = 140; // left-side label column width
const AXIS_AREA     = 28;  // bottom x-axis area height
const MINIMAP_H     = 18;  // minimap strip height
const MINIMAP_PAD   = 6;   // gap below minimap
const TOP_PAD       = 4;   // gap above first lane
const LANE_H_FULL   = 28;  // expanded lane height
const LANE_H_THIN   = 10;  // collapsed (thin) lane height
const LANE_GAP      = 2;   // vertical gap between lanes
const RIBBON_PAD    = 2;   // vertical padding inside lane for ribbon
const SECTION_GAP   = 10;  // gap between module and thread sections
const DEPTH_SAMPLES = 16;  // callstack-depth samples per thread lane (visual complexity sparkline)
                            // Matches TimelineFlameView.INITIAL_OVERVIEW_SAMPLES so the App-level
                            // _callstackCache hits 100% of positions when switching to flame-timeline.
const MAX_DEPTH_BAR = 0.7; // fraction of lane height used by the tallest depth bar
const DEPTH_BAR_W   = 4;   // pixel width of each depth bar in the sparkline

// Colour palette for module lanes (cycles for >8 modules)
const LANE_COLORS = [
  0x4ec9b0, 0xdcdcaa, 0x9cdcfe, 0xce9178, 0xc586c0,
  0x4fc1ff, 0xb5cea8, 0xf44747,
];

// Distinct colour palette for thread lanes
const THREAD_LANE_COLORS = [
  0xff6b6b, 0xffa94d, 0xa8e6cf, 0xffd3b6, 0xffaaa5,
  0xff8b94, 0xf8b500, 0x00d9ff, 0xc1b2f0, 0xa4de6c,
];

// 1 major == MINOR_PER_MAJOR minor steps.  Minor resets at each major boundary.
const MINOR_PER_MAJOR = 100000n;

/**
 * Timeline - TTD timeline visualization.
 *
 * Phase 1: x-axis with major-position ticks, scrubber, minimap.
 * Phase 2: dynamic per-module lane grid with lifespan bars, expand/collapse
 *          skeleton, main module pinned at the bottom lane.
 */
export default class Timeline {
  constructor(container, width, height) {
    this.container = container;
    this.width = width;
    this.height = height;

    this.timeRange = { start: 0, end: 10000 };
    this.currentTime = 0;
    this.events = [];
    this.majorRange = null; // { start: bigint, end: bigint, startMinor?, endMinor? }

    // Phase 2: module lane state
    this._modules = [];          // sorted by laneOrderHint (main last)
    this._laneExpanded = {};     // moduleId -> boolean (skeleton; all collapsed by default)
    this._pinned = {};           // moduleId -> boolean (pinned modules sink to bottom)
    this._moduleColorById = {};  // moduleId -> lane color (stable across pin/unpin)
    this._moduleLaneCenterByKey = new Map(); // normalized module key -> { y, color }
    this._nextModuleColorIndex = 0;
    this._hoveredModuleId = null; // moduleId currently being hovered
    this._unpinnedLaneFitHeight = LANE_H_THIN; // computed per render to fit all unpinned lanes

    // Shared x-axis view window over current domain (0..1 normalized)
    this._xViewStartNorm = 0;
    this._xViewEndNorm = 1;
    // Allow deep zoom for fine-grained inspection.
    this._xZoomMinSpan = 0.000001;

    // Shift+drag range zoom interaction state.
    this._isRangeZoomDragging = false;
    this._rangeZoomStartGlobalX = 0;
    this._rangeZoomCurrentGlobalX = 0;
    this._rangeZoomOverlay = null;
    this._rangeAnchorHintTimer = null;

    // Persistent zoom-limit state (true when current view is at minimum span).
    this._zoomLimitReached = false;

    this._threads = [];           // sorted by threadId ascending
    this._threadsTopOffset = 0;   // px offset for thread lanes (room for module panel)
    this._threadDepthSamples = new Map(); // threadId → { samples: [{major,minor}], depths: number[] }
    this._depthFetchInFlight = new Set(); // threadIds currently being fetched
    this._threadExpanded = {};    // threadId -> boolean

    // Staggered depth enrichment: one thread at a time for visible cascade.
    this._nextDepthEnrichIndex = 0;
    this._hoveredThreadId = null; // threadId currently being hovered
    this._activeThreadId = null;  // single selected thread id
    this._hoveredSyncedEvent = null; // synced function-call event currently hovered
    this._syncedMarkers = [];        // { gfx, event, x, laneY, laneColor } for each rendered circle

    // Plot geometry
    this.leftPad   = 10;
    this.rightPad  = 10;
    this.labelWidth = 150;

    // Visual element containers
    this.background    = null;
    this.lanesLayer    = new Container();   // Phase 2 module lanes
    this.tracksContainer = new Container(); // kept for future event tracks (Phase 4+)
    this.axisLayer     = new Container();
    this.scrubber      = null;
    this.scrubberLabel = null;
    this.minimap       = null;

    // Interaction state
    this.isDraggingScrubber  = false;
    this.isScrubberHovered   = false;
    this._isActive = true;

    // Tooltip div for hover info
    this.tooltipDiv = null;
    this.axisHintDiv = null;
    this._isAxisHovering = false;

    // Keyboard interaction (bound once, reused across resizes)
    this._spaceHotkeyBound = false;
    this._onWindowKeyDown = (e) => this._handleWindowKeyDown(e);

    this.initialize();
  }

  // ---------------------------------------------------------------------------
  // Layout helpers
  // ---------------------------------------------------------------------------

  /** Left x of the plot area (after the label column). */
  getPlotX() { return this.leftPad + LABEL_W; }

  /** Width of the plot area. */
  getPlotWidth() {
    return Math.max(200, this.width - this.leftPad - LABEL_W - this.rightPad);
  }

  /** Y where lanes start (below minimap). */
  get _lanesTop() { return MINIMAP_H + MINIMAP_PAD + TOP_PAD; }

  /** Y of the x-axis line (near bottom edge). */
  get _axisY() { return this.height - AXIS_AREA + 10; }

  get _moduleSectionTop() { return this._lanesTop; }
  get _moduleSectionBottom() {
    if (this._modules.length === 0) return this._lanesTop + (this._threadsTopOffset || 0);
    const avail = Math.max(20, this._axisY - this._lanesTop - SECTION_GAP);
    return this._lanesTop + Math.floor(avail / 2);
  }
  get _threadSectionTop() {
    if (this._modules.length === 0) return this._lanesTop + (this._threadsTopOffset || 0);
    return this._moduleSectionBottom + SECTION_GAP;
  }
  get _threadSectionBottom() { return this._axisY; }

  /** Height of a lane for the given module object. */
  _laneHeight(mod) {
    // Pinned and main modules are always shown at full height
    if (mod.isMain === true || this._pinned[mod.moduleId]) return LANE_H_FULL;
    const isExpanded = this._laneExpanded[mod.moduleId] ?? false;
    const isHovered = this._hoveredModuleId === mod.moduleId;
    return (isExpanded || isHovered) ? LANE_H_FULL : LANE_H_THIN;
  }

  /** Top Y of lane at sorted index `i`. */
  _laneY(index) {
    let y = this._moduleSectionTop;
    for (let i = 0; i < index; i++) {
      y += this._laneHeight(this._modules[i]) + LANE_GAP;
    }
    return y;
  }

  _threadLaneHeight(thread) {
    void thread;
    if (this._threads.length === 0) return LANE_H_FULL;
    const avail = this._axisY - this._threadSectionTop;
    const gaps = (this._threads.length - 1) * LANE_GAP;
    const h = Math.floor((avail - gaps) / this._threads.length);
    return Math.max(6, Math.min(h, LANE_H_FULL));
  }

  _threadLaneY(index) {
    let y = this._threadSectionTop;
    for (let i = 0; i < index; i++) {
      y += this._threadLaneHeight(this._threads[i]) + LANE_GAP;
    }
    return y;
  }


  /**
   * Render an explicit, high-contrast callstack-depth waveform inside a
   * thread lane. Uses a distinct bright cyan/teal palette that stands out
   * against the dark lane background: filled area, bold top edge, and
   * depth-encoded glow dots (cyan→yellow→white for deeper stacks).
   */
  _renderDepthBars(thread, laneY, laneH, color) {
    const tid = thread.threadId;
    const data = this._threadDepthSamples.get(tid);
    if (!data || !data.samples || !data.depths) return;

    const plotX = this.getPlotX();
    const plotWidth = this.getPlotWidth();
    if (!this.majorRange) return;

    const { samples, depths } = data;
    const n = samples.length;
    if (n === 0) return;

    let lifetimeStartNorm = null;
    let lifetimeEndNorm = null;
    if (samples[0]?.major != null && samples[n - 1]?.major != null) {
      lifetimeStartNorm = this._worldNormFromPosition(samples[0]);
      lifetimeEndNorm   = this._worldNormFromPosition(samples[n - 1]);
    }
    if (lifetimeStartNorm == null || lifetimeEndNorm == null) return;

    const viewSpan = this._xViewEndNorm - this._xViewStartNorm;
    if (viewSpan <= 0) return;

    let maxDepth = 1;
    for (const d of depths) if (d > maxDepth) maxDepth = d;

    // Fill the full lane interior — waveform should be prominent.
    const baseY = laneY + laneH;
    const areaH = laneH;

    const pts = [];
    for (let i = 0; i < n; i++) {
      const norm = this._worldNormFromPosition(samples[i]);
      if (norm == null) continue;
      const vn = (norm - this._xViewStartNorm) / viewSpan;
      if (vn < 0 || vn > 1) continue;
      const d = depths[i] ?? 0;
      pts.push({
        x: plotX + vn * plotWidth,
        y: baseY - (d / maxDepth) * areaH,
        depth: d,
      });
    }
    if (pts.length < 2) return;

    const isActive = tid === this._activeThreadId;

    // --- Glow underlay ---
    const gGlow = new Graphics();
    gGlow.moveTo(pts[0].x, baseY);
    for (const p of pts) gGlow.lineTo(p.x, p.y);
    gGlow.lineTo(pts[pts.length - 1].x, baseY);
    gGlow.closePath();
    gGlow.fill({ color, alpha: isActive ? 0.20 : 0.12 });
    this.lanesLayer.addChild(gGlow);
    this._bringThreadWaveformHitAreaToFront(tid);

    // --- Filled area ---
    const gBody = new Graphics();
    gBody.moveTo(pts[0].x, baseY);
    for (const p of pts) gBody.lineTo(p.x, p.y);
    gBody.lineTo(pts[pts.length - 1].x, baseY);
    gBody.closePath();
    gBody.fill({ color, alpha: isActive ? 0.55 : 0.40 });
    this.lanesLayer.addChild(gBody);

    // --- Top edge stroke ---
    const gLine = new Graphics();
    gLine.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) gLine.lineTo(pts[i].x, pts[i].y);
    gLine.stroke({ width: isActive ? 2.5 : 2.0, color, alpha: isActive ? 1.0 : 0.85 });
    this.lanesLayer.addChild(gLine);
    this._bringThreadWaveformHitAreaToFront(tid);

    // Hide the lane bg and the lifetime ribbon — the depth waveform (drawn
    // on top) is now the lane fill. The ribbon spans the full lane width
    // and would otherwise show through as a colored rectangle.
    const bg = this.lanesLayer.children.find(c => c.label === `threadLaneBg:${tid}`);
    if (bg) bg.visible = false;
    const ribbon = this.lanesLayer.children.find(c => c.label === `threadLaneRibbon:${tid}`);
    if (ribbon) ribbon.visible = false;
  }

  _bringThreadWaveformHitAreaToFront(threadId) {
    const hitArea = this.lanesLayer.children.find(
      c => c.label === `threadWaveformHitArea:${threadId}`,
    );
    if (hitArea) this.lanesLayer.addChild(hitArea);
  }

  // ---------------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------------

  initialize() {
    // Create tooltip div for module hover info
    if (!this.tooltipDiv) {
      this.tooltipDiv = document.createElement('div');
      this.tooltipDiv.style.cssText = `
        position: fixed;
        background: rgba(30, 30, 30, 0.95);
        border: 1px solid #3c3c3c;
        border-radius: 4px;
        padding: 8px 10px;
        font-size: 11px;
        font-family: 'Consolas', monospace;
        color: #d4d4d4;
        pointer-events: none;
        display: none;
        z-index: 10000;
        max-width: none;
        white-space: pre;
      `;
      document.body.appendChild(this.tooltipDiv);
    }

    if (!this.axisHintDiv) {
      this.axisHintDiv = document.createElement('div');
      this.axisHintDiv.style.cssText = `
        position: fixed;
        background: rgba(28, 28, 22, 0.96);
        border: 1px solid #ffd54f;
        border-radius: 4px;
        padding: 6px 8px;
        font-size: 11px;
        font-family: 'Consolas', monospace;
        color: #ffd54f;
        pointer-events: none;
        display: none;
        z-index: 10001;
        white-space: pre-line;
      `;
      this.axisHintDiv.textContent = 'Pos: 0:0\nWheel: Zoom X  |  Shift+Wheel: Pan X  |  Shift+Drag: Zoom Range  |  R: Reset';
      document.body.appendChild(this.axisHintDiv);
    }

    this.drawBackground();
    this.container.addChild(this.lanesLayer);
    this.container.addChild(this.tracksContainer);
    this.createMinimap();
    this.createRangeZoomOverlay();
    this.container.addChild(this.axisLayer);
    this.renderXAxis();
    this._renderLanes();
    this.setupInteractions();
  }

  drawBackground() {
    this.background = new Graphics();
    this.background.rect(0, 0, this.width, this.height);
    this.background.fill(0x252526);
    this.background.rect(0, 0, this.width, this.height);
    this.background.stroke({ width: 1, color: 0x3c3c3c });
    this.container.addChild(this.background);
  }

  // ---------------------------------------------------------------------------
  // Phase 2 - Module lane rendering
  // ---------------------------------------------------------------------------

  /**
   * Set module list from /api/ttd/modules response.
   * Non-main modules are sorted by laneOrderHint ascending; main module and 
   * pinned modules are always placed last so they render at the bottom.
   */
  setModules(modules) {
    this._hideTooltip();
    const hasNew = modules.some(m => !(m.moduleId in this._laneExpanded));

    // Assign stable colors once per module so pin/unpin reorder does not change color.
    modules.forEach((m) => {
      const key = String(m.moduleId ?? m.name ?? m.path ?? '');
      if (!key) return;
      if (!(key in this._moduleColorById)) {
        const color = LANE_COLORS[this._nextModuleColorIndex % LANE_COLORS.length];
        this._moduleColorById[key] = color;
        this._nextModuleColorIndex += 1;
      }
    });

    this._modules = [...modules].sort((a, b) => {
      const aMain = a.isMain === true ? 1 : 0;
      const bMain = b.isMain === true ? 1 : 0;
      const aPinned = this._pinned[a.moduleId] ? 1 : 0;
      const bPinned = this._pinned[b.moduleId] ? 1 : 0;

      // Keep pinned modules and main module in a stable bottom group.
      const aBottom = (aPinned || aMain) ? 1 : 0;
      const bBottom = (bPinned || bMain) ? 1 : 0;
      if (aBottom !== bBottom) return aBottom - bBottom;

      // In bottom group, keep main module at the very bottom.
      if (aBottom === 1 && aMain !== bMain) return aMain - bMain;

      // Otherwise preserve backend order hint.
      return (a.laneOrderHint ?? 0) - (b.laneOrderHint ?? 0);
    });
    if (hasNew) {
      this._laneExpanded = {};
      this._applyInitialExpandState();
    }
    this._renderLanes();
    this._bringOverlaysToFront();
  }

  setThreads(threads) {
    this._hideTooltip();
    const hasNew = threads.some(t => !(t.threadId in this._threadExpanded));
    this._threads = [...threads].sort((a, b) => (a.threadId ?? 0) - (b.threadId ?? 0));
    // Drop stale depth samples for threads that no longer exist.
    const incoming = new Set(this._threads.map(t => t.threadId));
    for (const tid of Array.from(this._threadDepthSamples.keys())) {
      if (!incoming.has(tid)) this._threadDepthSamples.delete(tid);
    }
    for (const tid of Array.from(this._depthFetchInFlight)) {
      if (!incoming.has(tid)) this._depthFetchInFlight.delete(tid);
    }

    // Keep exactly one active thread when thread data exists.
    // Note: we update _activeThreadId silently here — do NOT call
    // onThreadSelect, because onThreadSelect routes to flame-timeline
    // tab (via App._onThreadPicked). Tab switching must only happen on
    // explicit thread picks (e.g. user click on a thread lane or
    // HomeView thread row), not on data-load.
    if (this._threads.length === 0) {
      this._activeThreadId = null;
    } else if (!this._threads.some(t => t.threadId === this._activeThreadId)) {
      this._activeThreadId = this._threads[0].threadId;
    }

    if (hasNew) {
      this._threadExpanded = {};
      this._applyInitialThreadExpandState();
    }
    this._renderLanes();
    this._bringOverlaysToFront();
  }

  setThreadsTopOffset(px) {
    if (this._threadsTopOffset === px) return;
    this._threadsTopOffset = px;
    this._renderLanes();
  }

  setActiveThreadId(threadId, { notify = false } = {}) {
    const exists = this._threads.some(t => t.threadId === threadId);
    if (!exists) return false;
    if (this._activeThreadId === threadId) {
      if (notify) this.onThreadSelect?.(threadId);
      return true;
    }
    this._activeThreadId = threadId;

    // Preserve current scrubber position while refreshing active-lane visuals.
    this.setTime(this.currentTime);
    this._renderLanes();
    this._bringOverlaysToFront();
    this._updateThreadDetailPanel();
    if (notify) this.onThreadSelect?.(threadId);
    return true;
  }

  _applyInitialExpandState() {
    const n = this._modules.length;
    if (n === 0) return;
    const availH   = this._moduleSectionBottom - this._moduleSectionTop;
    const allFullH = n * LANE_H_FULL + (n - 1) * LANE_GAP;
    if (allFullH <= availH) {
      // All fit when expanded
      this._modules.forEach(m => { this._laneExpanded[m.moduleId] = true; });
    } else {
      // Main module expanded, others collapsed
      this._modules.forEach(m => {
        this._laneExpanded[m.moduleId] = m.isMain === true;
      });
    }
  }

  _applyInitialThreadExpandState() {
    const n = this._threads.length;
    if (n === 0) return;
    const availH   = this._threadSectionBottom - this._threadSectionTop;
    const allFullH = n * LANE_H_FULL + (n - 1) * LANE_GAP;
    if (allFullH <= availH) {
      this._threads.forEach(t => { this._threadExpanded[t.threadId] = true; });
    } else {
      this._threads.forEach(t => { this._threadExpanded[t.threadId] = false; });
    }
  }

  _renderLanes() {
    this.lanesLayer.removeChildren();
    this._moduleLaneCenterByKey.clear();
    const hasModules = this._modules.length > 0;
    const hasThreads = this._threads.length > 0;
    if (!hasModules && !hasThreads) return;

    const plotX     = this.getPlotX();
    const plotWidth = this.getPlotWidth();

    // Section divider
    if (hasModules && hasThreads) {
      const divY = this._moduleSectionBottom + Math.floor(SECTION_GAP / 2);
      const div = new Graphics();
      div.moveTo(0, divY);
      div.lineTo(this.width, divY);
      div.stroke({ width: 2, color: 0x3a4a54 });
      this.lanesLayer.addChild(div);

      const threadHeader = new Text({
        text: '⧗ Threads',
        style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 11, fill: 0x7fc0f0, fontWeight: 'bold' },
      });
      threadHeader.x = this.leftPad;
      threadHeader.y = this._threadSectionTop - 14;
      this.lanesLayer.addChild(threadHeader);

      // Underline for thread header
      const underline = new Graphics();
      underline.moveTo(this.leftPad, this._threadSectionTop - 8);
      underline.lineTo(this.leftPad + threadHeader.width + 20, this._threadSectionTop - 8);
      underline.stroke({ width: 1, color: 0x4a7a9a });
      this.lanesLayer.addChild(underline);
    }

    // --- Module lanes: split into unpinned (scrollable) above and pinned+main anchored at bottom ---
    const moduleColorMap = new Map(
      this._modules.map((m) => {
        const key = String(m.moduleId ?? m.name ?? m.path ?? '');
        const fallback = LANE_COLORS[0];
        return [m.moduleId, this._moduleColorById[key] ?? fallback];
      }),
    );
    const unpinnedMods = this._modules.filter(m => !this._pinned[m.moduleId] && m.isMain !== true);
    const pinnedMods   = this._modules.filter(m =>  this._pinned[m.moduleId] || m.isMain === true);

    // Pinned zone height anchored to _moduleSectionBottom
    const pinnedTotalH = pinnedMods.length === 0 ? 0 :
      pinnedMods.reduce((acc, m) => acc + this._laneHeight(m) + LANE_GAP, 0) - LANE_GAP;
    const pinnedSep = (pinnedMods.length > 0 && unpinnedMods.length > 0) ? LANE_GAP * 4 : 0;
    const scrollZoneTop    = this._moduleSectionTop;
    const scrollZoneBottom = this._moduleSectionBottom - pinnedTotalH - pinnedSep;
    const scrollZoneH      = Math.max(0, scrollZoneBottom - scrollZoneTop);

    // Fit all unpinned modules into the available space - no vertical scrolling.
    // Hovered unpinned lane is expanded to main-lane height; others compress to fit.
    const unpinnedLaneHeights = new Map();
    if (unpinnedMods.length > 0 && scrollZoneH > 0) {
      const n = unpinnedMods.length;
      const gapsH = (n - 1) * LANE_GAP;
      const lanesH = Math.max(0, scrollZoneH - gapsH);
      const hoveredIdx = unpinnedMods.findIndex(m => m.moduleId === this._hoveredModuleId);

      if (hoveredIdx >= 0) {
        const hoveredH = Math.min(LANE_H_FULL, lanesH);
        const restCount = n - 1;
        const restH = Math.max(0, lanesH - hoveredH);
        const restBase = restCount > 0 ? Math.floor(restH / restCount) : 0;
        let restExtra = restCount > 0 ? (restH - (restBase * restCount)) : 0;

        unpinnedMods.forEach((mod, i) => {
          if (i === hoveredIdx) {
            unpinnedLaneHeights.set(mod.moduleId, hoveredH);
          } else {
            const h = restBase + (restExtra > 0 ? 1 : 0);
            if (restExtra > 0) restExtra -= 1;
            unpinnedLaneHeights.set(mod.moduleId, h);
          }
        });
      } else {
        const base = Math.floor(lanesH / n);
        let extra = lanesH - (base * n);
        unpinnedMods.forEach((mod) => {
          const h = base + (extra > 0 ? 1 : 0);
          if (extra > 0) extra -= 1;
          unpinnedLaneHeights.set(mod.moduleId, h);
        });
      }
    }

    // Shared renderer for a single module lane into any target Container
    const renderModLane = (mod, laneY, target, inPinnedZone) => {
      const laneH    = inPinnedZone ? this._laneHeight(mod) : (unpinnedLaneHeights.get(mod.moduleId) ?? LANE_H_THIN);
      const isMain   = mod.isMain === true;
      const isPinned = this._pinned[mod.moduleId] === true;
      const expandedByState = this._laneExpanded[mod.moduleId] ?? false;
      const expandedByHover = !inPinnedZone && this._hoveredModuleId === mod.moduleId;
      const expanded = expandedByState || expandedByHover;
      const color    = moduleColorMap.get(mod.moduleId);

      const bg = new Graphics();
      bg.rect(0, laneY, this.width, laneH);
      bg.fill(isMain ? 0x192820 : (inPinnedZone ? (expanded ? 0x1e1e2a : 0x1a1a26) : (expanded ? 0x222222 : 0x1c1c1c)));
      bg.rect(0, laneY, this.width, laneH);
      bg.stroke({ width: 1, color: isMain ? 0x2a4a3a : (inPinnedZone ? 0x2a2a42 : 0x262626) });
      bg.eventMode = 'static';
      bg.cursor = 'pointer';

      // Click: pin unpinned module, unpin pinned module (main is fixed)
      bg.on('pointerdown', (evt) => {
        if (evt.shiftKey) {
          evt.stopPropagation();
          this._startRangeZoomDrag(evt.global.x);
          return;
        }
        evt.stopPropagation();
        if (isMain) return;
        this._pinned[mod.moduleId] = !isPinned;
        this.setModules(this._modules);
      });

      bg.on('pointermove', (evt) => {
        if (this._hoveredModuleId !== mod.moduleId) {
          this._hoveredModuleId = mod.moduleId;
          this._renderLanes();
          this._bringOverlaysToFront();
        }
        this._showTooltip(mod, evt.global.x, evt.global.y);
      });

      bg.on('pointerout', () => {
        this._hoveredModuleId = null;
        this._hideTooltip();
        this._renderLanes();
        this._bringOverlaysToFront();
      });

      target.addChild(bg);

      this._indexModuleLane(mod, laneY, laneH, color);

      // Lifetime ribbons
      const ribbonH = Math.max(3, laneH - 2 * RIBBON_PAD);
      const ribbonY = laneY + RIBBON_PAD;
      const lifetimes = mod.lifetimes?.length > 0
        ? mod.lifetimes
        : (mod.loadPosition ? [{ loadPosition: mod.loadPosition, unloadPosition: mod.unloadPosition }] : []);
      lifetimes.forEach(lt => {
        const ribbon = this._buildRibbon(lt.loadPosition, lt.unloadPosition, ribbonY, ribbonH, plotWidth, color);
        if (ribbon) target.addChild(ribbon);
      });

      // Label
      const labelText = mod.name ?? mod.path ?? mod.moduleId ?? '?';
      const fontSize  = expanded ? 11 : 10;
      const label = new Text({
        text: labelText,
        style: {
          fontFamily: 'Consolas, Monaco, monospace',
          fontSize,
          fill: isMain ? 0x5de0c8 : (inPinnedZone ? (expanded ? 0xc8c8d8 : 0xaaaacc) : (expanded ? 0xc8c8d8 : 0xa0a0bc)),
        },
      });
      label.x = Math.max(this.leftPad, plotX - 8 - label.width);
      label.y = laneY + (laneH - label.height) / 2;
      target.addChild(label);

      // Badges
      if (isMain && expanded) {
        const badge = new Text({ text: '[M]', style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 9, fill: 0x4ec9b0 } });
        badge.x = this.leftPad;
        badge.y = laneY + (laneH - badge.height) / 2;
        target.addChild(badge);
      } else if (isPinned && !isMain && expanded) {
        const badge = new Text({ text: '[P]', style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 9, fill: 0xaaaadd } });
        badge.x = this.leftPad;
        badge.y = laneY + (laneH - badge.height) / 2;
        target.addChild(badge);
      }

      // Collapse arrow
      if (expanded) {
        const arrow = new Text({ text: 'v', style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 8, fill: 0x666677 } });
        arrow.x = plotX - arrow.width - 2;
        arrow.y = laneY + (laneH - arrow.height) / 2;
        target.addChild(arrow);
      }
    };

    // --- Unpinned fit-to-window zone (no vertical scroll) ---
    if (unpinnedMods.length > 0 && scrollZoneH > 0) {
      let curY = scrollZoneTop;
      unpinnedMods.forEach((mod, i) => {
        const laneH = unpinnedLaneHeights.get(mod.moduleId) ?? LANE_H_THIN;
        renderModLane(mod, curY, this.lanesLayer, false);
        if (i < unpinnedMods.length - 1) {
          const sep = new Graphics();
          sep.moveTo(0, curY + laneH);
          sep.lineTo(this.width, curY + laneH);
          sep.stroke({ width: 1, color: 0x282828 });
          this.lanesLayer.addChild(sep);
        }
        curY += laneH + LANE_GAP;
      });
    }

    // --- Pinned zone separator ---
    if (pinnedMods.length > 0 && unpinnedMods.length > 0) {
      const sepY = scrollZoneBottom + Math.floor(pinnedSep / 2);
      const sep = new Graphics();
      sep.moveTo(this.leftPad + 8, sepY);
      sep.lineTo(this.width, sepY);
      sep.stroke({ width: 1, color: 0x38384a });
      this.lanesLayer.addChild(sep);
      const sepLabel = new Text({
        text: '── pinned',
        style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 9, fill: 0x7070a0 },
      });
      sepLabel.x = this.leftPad;
      sepLabel.y = sepY - sepLabel.height / 2;
      this.lanesLayer.addChild(sepLabel);
    }

    // --- Pinned+main lanes anchored to bottom of module section ---
    if (pinnedMods.length > 0) {
      let pinnedY = this._moduleSectionBottom;
      for (let i = pinnedMods.length - 1; i >= 0; i--) {
        const mod   = pinnedMods[i];
        const laneH = this._laneHeight(mod);
        pinnedY -= laneH;
        renderModLane(mod, pinnedY, this.lanesLayer, true);
        if (i > 0) {
          const sep = new Graphics();
          sep.moveTo(0, pinnedY + laneH);
          sep.lineTo(this.width, pinnedY + laneH);
          sep.stroke({ width: 1, color: 0x282828 });
          this.lanesLayer.addChild(sep);
        }
        pinnedY -= LANE_GAP;
      }
    }

    // --- Thread lanes: render all immediately (fast skeleton) ---
    // Depth sparklines enrich one-by-one as data arrives (see _sampleNextThreadDepth).
    this._threads.forEach((thread, i) => {
      this._renderOneThreadLane(thread, i, plotX, plotWidth);
    });

    // Start staggered depth enrichment: first thread, then cascade.
    this._nextDepthEnrichIndex = 0;
    this._sampleNextThreadDepth();

    this.renderEvents();
  }

  /**
   * Render a single thread lane skeleton (background, ribbon, label, badge).
   * Depth sparklines are added later via _sampleNextThreadDepth cascade.
   */
  _renderOneThreadLane(thread, i, plotX, plotWidth) {
    const laneY = this._threadLaneY(i);
    const laneH = this._threadLaneHeight(thread);
    const color = THREAD_LANE_COLORS[i % THREAD_LANE_COLORS.length];
    const isActive = thread.threadId === this._activeThreadId;

    const bg = new Graphics();
    bg.label = `threadLaneBg:${thread.threadId}`;
    bg.rect(0, laneY, this.width, laneH);
    bg.fill(0x242a2f);
    bg.rect(0, laneY, this.width, laneH);
    bg.stroke({ width: isActive ? 2.5 : 1, color: isActive ? color : 0x2d3a42 });
    bg.eventMode = 'static';
    bg.cursor = 'pointer';

    bg.on('pointerdown', (evt) => {
      if (evt.shiftKey) {
        evt.stopPropagation();
        this._startRangeZoomDrag(evt.global.x);
        return;
      }
      evt.stopPropagation();
      this.onThreadSelect?.(thread.threadId);
    });

    bg.on('pointermove', (evt) => {
      this._hoveredThreadId = thread.threadId;
      this._showThreadTooltip(thread, evt.global.x, evt.global.y);
    });

    bg.on('pointerout', () => {
      this._hoveredThreadId = null;
      this._hideTooltip();
    });

    this.lanesLayer.addChild(bg);

    // Lifetime ribbons
    const ribbonH = Math.max(3, laneH - 2 * RIBBON_PAD);
    const ribbonY = laneY + RIBBON_PAD;
    const lifetimes = thread.lifetimes?.length > 0
      ? thread.lifetimes
      : (thread.createPosition || thread.terminatePosition
        ? [{ createPosition: thread.createPosition, terminatePosition: thread.terminatePosition }]
        : []);

    lifetimes.forEach(lt => {
      const ribbon = this._buildRibbon(lt.createPosition, lt.terminatePosition, ribbonY, ribbonH, plotWidth, color);
      if (ribbon) {
        ribbon.label = `threadLaneRibbon:${thread.threadId}`;
        this.lanesLayer.addChild(ribbon);
      }
    });

    // Label
    const label = new Text({
      text: `TID ${thread.threadId ?? '?'}${thread.procSymbol?.available ? ` ${thread.procSymbol.name}` : ''}`,
      style: {
        fontFamily: 'Consolas, Monaco, monospace',
        fontSize: 11,
        fill: isActive ? color : 0xa8d5f7,
      },
    });
    label.x = Math.max(this.leftPad, plotX - 8 - label.width);
    label.y = laneY + (laneH - label.height) / 2;
    this.lanesLayer.addChild(label);

    // Render the sampled depth waveform when data is available. The hit area
    // is installed after it so it remains the topmost interactive object.
    this._renderDepthBars(thread, laneY, laneH, color);

    // The depth waveform is the thread's clickable target. Keep it above
    // the lane background and the rendered waveform so it receives clicks.
    const waveformHitArea = new Graphics();
    waveformHitArea.label = `threadWaveformHitArea:${thread.threadId}`;
    waveformHitArea.rect(plotX, laneY, plotWidth, laneH);
    waveformHitArea.fill({ color: 0xffffff, alpha: 0.001 });
    waveformHitArea.eventMode = 'static';
    waveformHitArea.cursor = 'pointer';
    waveformHitArea.on('pointerdown', (evt) => {
      if (evt.shiftKey) return;
      evt.stopPropagation();
      this.onThreadSelect?.(thread.threadId);
    });
    this.lanesLayer.addChild(waveformHitArea);

    // Active thread badge
    if (isActive) {
      const badge = new Text({
        text: '[A]',
        style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 9, fill: color },
      });
      badge.x = this.leftPad;
      badge.y = laneY + (laneH - badge.height) / 2;
      this.lanesLayer.addChild(badge);
    }
  }

  /**
   * Staggered depth enrichment: sample ONE thread's callstack depths,
   * then move to the next. This gives a visible cascade effect where
   * depth sparklines appear thread-by-thread instead of all at once.
   * Uses rAF to yield between threads so the UI stays responsive.
   */
  _sampleNextThreadDepth() {
    // Find the next unsampled thread.
    while (this._nextDepthEnrichIndex < this._threads.length) {
      const thread = this._threads[this._nextDepthEnrichIndex];
      const tid = thread.threadId;
      this._nextDepthEnrichIndex++;

      if (tid == null) continue;
      if (this._threadDepthSamples.has(tid)) continue; // already cached

      // Sample this one thread, then schedule the next.
      // We use the onFetchCallstacks promise chain to know
      // when this thread's data arrived so we can move to the next.
      if (!this.onFetchCallstacks) { this._nextDepthEnrichIndex = this._threads.length; return; }
      if (!this.majorRange) { this._nextDepthEnrichIndex = this._threads.length; return; }

      const lifetimes = thread.lifetimes?.length > 0
        ? thread.lifetimes
        : (thread.createPosition && thread.terminatePosition
            ? [{ createPosition: thread.createPosition, terminatePosition: thread.terminatePosition }]
            : []);
      let startMajor, startMinor = 0, endMajor, endMinor = 0;
      if (lifetimes[0]?.createPosition?.available) {
        startMajor = lifetimes[0].createPosition.major;
        startMinor = lifetimes[0].createPosition.minor ?? 0;
      } else { startMajor = this.majorRange.start; }
      if (lifetimes[0]?.terminatePosition?.available) {
        endMajor = lifetimes[0].terminatePosition.major;
        endMinor = lifetimes[0].terminatePosition.minor ?? 0;
      } else { endMajor = this.majorRange.end; }

      try {
        // Use the same position math as TimelineFlameView so the App-level
        // _callstackCache hits 100% when switching to flame-timeline.
        const samples = computePositionsInRange(
          DEPTH_SAMPLES,
          { major: startMajor, minor: startMinor },
          { major: endMajor, minor: endMinor },
        ).map(p => ({ major: BigInt(p.major), minor: p.minor }));
        if (samples.length === 0) continue;

        this._depthFetchInFlight.add(tid);
        this.onFetchCallstacks({
          positions: samples,
          threadId: tid,
          threadRange: { start: { major: startMajor, minor: startMinor }, end: { major: endMajor, minor: endMinor } },
        })
          .then((results) => {
            const depthByIndex = new Array(samples.length).fill(0);
            let deepestFrames = null;
            let deepestDepth = 0;
            for (let r = 0; r < results.length; r++) {
              const result = results[r];
              if (!result?.position) continue;
              const rm = BigInt(result.position.major);
              for (let j = 0; j < samples.length; j++) {
                if (BigInt(samples[j].major) === rm) {
                  const len = Array.isArray(result.frames) ? result.frames.length : 0;
                  depthByIndex[j] = len;
                  if (len > deepestDepth) { deepestDepth = len; deepestFrames = result.frames; }
                  break;
                }
              }
            }
            // Extract module!symbol for top frames (for tooltip display).
            const topFrames = (deepestFrames || []).slice(0, 5).map(f => {
              const mod = f?.module || f?.mod || '';
              const sym = f?.symbol || f?.name || f?.function || '';
              return sym ? (mod ? `${mod}!${sym}` : sym) : (mod || '?');
            });
            this._threadDepthSamples.set(tid, { samples, depths: depthByIndex, topFrames });
            // Paint depth bars for this thread.
            const idx = this._threads.findIndex(t => t.threadId === tid);
            if (idx >= 0) {
              const laneY = this._threadLaneY(idx);
              const laneH = this._threadLaneHeight(this._threads[idx]);
              const color = THREAD_LANE_COLORS[idx % THREAD_LANE_COLORS.length];
              this._renderDepthBars(this._threads[idx], laneY, laneH, color);
            }
          })
          .catch(() => {
            this._threadDepthSamples.set(tid, { samples, depths: new Array(samples.length).fill(0), topFrames: [] });
          })
          .finally(() => {
            this._depthFetchInFlight.delete(tid);
            // Move to next thread in the next frame for visible cascade.
            requestAnimationFrame(() => this._sampleNextThreadDepth());
          });

        return; // kicked off async — wait for completion before next
      } catch { /* bad positions, skip */ }
    }
    // All threads sampled (or skipped).
    this._nextDepthEnrichIndex = this._threads.length;
  }

    _normalizeModuleToken(value) {
      if (!value) return '';
      let token = String(value).trim().toLowerCase();
      const bang = token.indexOf('!');
      if (bang >= 0) token = token.slice(0, bang);
      token = token.replace(/^.*[\\/]/, '');
      token = token.replace(/\.dll$/i, '');
      return token;
    }

    _indexModuleLane(mod, laneY, laneH, color) {
      const center = laneY + laneH / 2;
      const add = (token) => {
        const key = this._normalizeModuleToken(token);
        if (!key) return;
        this._moduleLaneCenterByKey.set(key, { y: center, color });
      };

      add(mod.moduleId);
      add(mod.name);
      add(mod.path);
    }

    _resolveEventModuleToken(event) {
      if (!event) return '';
      if (event.module) return this._normalizeModuleToken(event.module);
      if (event.function) return this._normalizeModuleToken(event.function);
      if (event.rawFunction) return this._normalizeModuleToken(event.rawFunction);
      return '';
    }

    _resolveModuleForEvent(event) {
      const token = this._resolveEventModuleToken(event);
      if (!token) return null;

      return this._modules.find((mod) => {
        const candidates = [mod.moduleId, mod.name, mod.path]
          .map((value) => this._normalizeModuleToken(value))
          .filter(Boolean);
        return candidates.includes(token);
      }) ?? null;
    }

    _pinModulesForEvents(events) {
      let changed = false;
      events.forEach((event) => {
        const mod = this._resolveModuleForEvent(event);
        if (!mod || mod.isMain === true) return;
        if (this._pinned[mod.moduleId] !== true) {
          this._pinned[mod.moduleId] = true;
          changed = true;
        }
      });
      return changed;
    }

    _eventWorldNorm(event) {
      if (event?.time != null) {
        const denom = this.timeRange.end - this.timeRange.start;
        if (denom > 0) {
          return Math.max(0, Math.min(1, (event.time - this.timeRange.start) / denom));
        }
        return null;
      }

      if (!this.majorRange || !event?.startPosition?.major) return null;
      try {
        const major = BigInt(event.startPosition.major);
        const span = this.majorRange.end - this.majorRange.start;
        if (span <= 0n) return null;
        const clamped = major < this.majorRange.start
          ? this.majorRange.start
          : (major > this.majorRange.end ? this.majorRange.end : major);
        const scaled = ((clamped - this.majorRange.start) * 1000000n) / span;
        return Number(scaled) / 1000000;
      } catch {
        return null;
      }
    }

  /**
   * Build a colored ribbon (horizontal bar) for one lifetime range.
   * ribbonY/ribbonH define the vertical slot inside the lane.
   */
  _buildRibbon(loadPos, unloadPos, ribbonY, ribbonH, plotWidth, color) {
    const plotX = this.getPlotX();

    if (!this.majorRange) {
      // No time bounds yet - full-width placeholder
      const g = new Graphics();
      g.roundRect(plotX, ribbonY, plotWidth, ribbonH, Math.min(3, ribbonH / 3));
      g.fill({ color, alpha: 0.22 });
      return g;
    }

    const visible = this._getVisibleMajorRange();
    if (!visible) return null;
    const rangeStart = visible.start;
    const rangeEnd   = visible.end;
    if (rangeEnd <= rangeStart) return null;

    let xStart = plotX;
    let xEnd   = plotX + plotWidth;

    try {
      if (loadPos?.available && loadPos.major != null) {
        const v = BigInt(loadPos.major);
        xStart = this.mapBigIntToX(v < rangeStart ? rangeStart : v, rangeStart, rangeEnd, plotWidth);
      }
      if (unloadPos?.available && unloadPos.major != null) {
        const v = BigInt(unloadPos.major);
        xEnd = this.mapBigIntToX(v > rangeEnd ? rangeEnd : v, rangeStart, rangeEnd, plotWidth);
      }
    } catch {
      return null;
    }

    // Clip ribbon to visible plot area.
    xStart = Math.max(plotX, xStart);
    xEnd = Math.min(plotX + plotWidth, xEnd);
    if (xEnd <= xStart) return null;

    const w = Math.max(2, xEnd - xStart);
    const r = Math.min(3, ribbonH / 3);
    const g = new Graphics();

    // Detect full-width span: if ribbon touches both edges, draw with inward chamfers.
    const isFullWidth = xStart <= plotX && xEnd >= plotX + plotWidth;
    if (isFullWidth) {
      // Draw body with no corner rounding
      g.rect(xStart, ribbonY, w, ribbonH);
      g.fill({ color, alpha: 0.80 });
      g.rect(xStart, ribbonY, w, ribbonH);
      g.stroke({ width: 1, color, alpha: 1 });

      // Inward chamfers at left and right: small triangles at top-left, bottom-left, top-right, bottom-right
      const chamfSize = Math.min(6, ribbonH / 2, w / 4);
      const chamferColor = color;
      // Top-left inward chamfer
      g.moveTo(xStart, ribbonY);
      g.lineTo(xStart + chamfSize, ribbonY);
      g.lineTo(xStart, ribbonY + chamfSize);
      g.fill(chamferColor);
      // Bottom-left inward chamfer
      g.moveTo(xStart, ribbonY + ribbonH);
      g.lineTo(xStart + chamfSize, ribbonY + ribbonH);
      g.lineTo(xStart, ribbonY + ribbonH - chamfSize);
      g.fill(chamferColor);
      // Top-right inward chamfer
      g.moveTo(xEnd, ribbonY);
      g.lineTo(xEnd - chamfSize, ribbonY);
      g.lineTo(xEnd, ribbonY + chamfSize);
      g.fill(chamferColor);
      // Bottom-right inward chamfer
      g.moveTo(xEnd, ribbonY + ribbonH);
      g.lineTo(xEnd - chamfSize, ribbonY + ribbonH);
      g.lineTo(xEnd, ribbonY + ribbonH - chamfSize);
      g.fill(chamferColor);
    } else {
      // Normal rounded corners for non-full-width ribbons
      g.roundRect(xStart, ribbonY, w, ribbonH, r);
      g.fill({ color, alpha: 0.80 });
      g.roundRect(xStart, ribbonY, w, ribbonH, r);
      g.stroke({ width: 1, color, alpha: 1 });
    }

    return g;
  }

  /** Ensure scrubber and axis stay rendered on top of lanes. */
  _bringOverlaysToFront() {
    if (this.minimap)       this.container.addChild(this.minimap);
    if (this._rangeZoomOverlay) this.container.addChild(this._rangeZoomOverlay);
    if (this.scrubber)      this.container.addChild(this.scrubber);
    if (this.scrubberLabel) this.container.addChild(this.scrubberLabel);
    this.container.addChild(this.axisLayer);
  }

  _showTooltip(module, x, y) {
    if (!this.tooltipDiv) return;
    const addr = module.baseAddress ? `0x${module.baseAddress.toString(16).toUpperCase()}` : 'unknown';
    const size = module.imageSize ? `${(module.imageSize / 1024 / 1024).toFixed(2)} MB` : 'unknown';
    const loadMajor = module.loadPosition?.available ? module.loadPosition.major : 'N/A';
    const loadMinor = module.loadPosition?.available ? module.loadPosition.minor : 'N/A';
    const unloadMajor = module.unloadPosition?.available ? module.unloadPosition.major : 'N/A';
    const unloadMinor = module.unloadPosition?.available ? module.unloadPosition.minor : 'N/A';
    const isMain = module.isMain === true;
    const isPinned = this._pinned[module.moduleId] === true;
    const pinHint = isMain
      ? 'Main module is always pinned'
      : (isPinned ? 'Press Spacebar to unpin the module' : 'Press Spacebar to pin the module');

    const info = `${module.name || module.path || 'Module'}\nBase: ${addr}\nSize: ${size}\nLoad: ${loadMajor}:${loadMinor}\nUnload: ${unloadMajor}:${unloadMinor}`;
    this.tooltipDiv.textContent = '';
    const infoBlock = document.createElement('div');
    infoBlock.style.whiteSpace = 'pre';
    infoBlock.textContent = info;
    const hintBlock = document.createElement('div');
    hintBlock.style.marginTop = '6px';
    hintBlock.style.color = '#ffd54f';
    hintBlock.textContent = `Hint: ${pinHint}`;
    this.tooltipDiv.appendChild(infoBlock);
    this.tooltipDiv.appendChild(hintBlock);
    this.tooltipDiv.style.display = 'block';
    this._positionTooltip(x, y);
  }

  _showThreadTooltip(thread, x, y) {
    if (!this.tooltipDiv) return;
    const createMajor = thread.createPosition?.available ? thread.createPosition.major : 'N/A';
    const createMinor = thread.createPosition?.available ? thread.createPosition.minor : 'N/A';
    const termMajor = thread.terminatePosition?.available ? thread.terminatePosition.major : 'N/A';
    const termMinor = thread.terminatePosition?.available ? thread.terminatePosition.minor : 'N/A';
    const symbol = thread.procSymbol?.available ? thread.procSymbol.name : 'unknown';
    const info = `Thread ${thread.threadId ?? '?'}\nStart: ${symbol}\nCreate: ${createMajor}:${createMinor}\nTerminate: ${termMajor}:${termMinor}`;
    const isActive = thread.threadId === this._activeThreadId;

    // Depth summary from cached samples (no new requests).
    const depthData = this._threadDepthSamples.get(thread.threadId);
    let depthBlock = null;
    if (depthData && depthData.depths && depthData.depths.length > 0) {
      const d = depthData.depths;
      const maxD = Math.max(...d);
      const minD = Math.min(...d);
      const avgD = Math.round(d.reduce((a, b) => a + b, 0) / d.length);
      // Unicode sparkline: ▁▂▃▄▅▆▇█ (8 levels)
      const chars = ' ▁▂▃▄▅▆▇█';
      const bar = d.map(v => chars[Math.min(8, Math.round((v / maxD) * 8))] || '▁').join('');
      let summary = `Depth: ${minD}–${maxD}  avg ${avgD}\n${bar}`;
      if (depthData.topFrames && depthData.topFrames.length > 0) {
        summary += `\n\n${depthData.topFrames.map((f, i) => `${i + 1}. ${f}`).join('\n')}`;
      }
      depthBlock = document.createElement('div');
      depthBlock.style.marginTop = '6px';
      depthBlock.style.color = '#00ffcc';
      depthBlock.style.whiteSpace = 'pre';
      depthBlock.style.fontSize = '11px';
      depthBlock.style.lineHeight = '1.5';
      depthBlock.textContent = summary;
    }

    const hint = isActive
      ? `Active thread · Enter to open\nPos: ${this._getHoverPositionLabel(x)}`
      : '↑↓ Select  ·  Enter/Space to open';
    this.tooltipDiv.textContent = '';
    const infoBlock = document.createElement('div');
    infoBlock.style.whiteSpace = 'pre';
    infoBlock.textContent = info;
    const hintBlock = document.createElement('div');
    hintBlock.style.marginTop = '6px';
    hintBlock.style.color = '#ffd54f';
    hintBlock.textContent = hint;
    this.tooltipDiv.appendChild(infoBlock);
    if (depthBlock) this.tooltipDiv.appendChild(depthBlock);
    this.tooltipDiv.appendChild(hintBlock);
    this.tooltipDiv.style.display = 'block';
    this._positionTooltip(x, y);
  }

  _hideTooltip() {
    if (this.tooltipDiv) {
      this.tooltipDiv.style.display = 'none';
    }
  }

  /**
   * Place the tooltip near (x, y) (cursor viewport coords) and clamp it inside the
   * containing workspace rectangle. If the tooltip would overflow on either side
   * of the workspace, we flip the anchor side and re-clamp. Falls back to viewport
   * clamping when the workspace element isn't reachable.
   *
   * No-op if the tooltip is not currently shown.
   */
  _positionTooltip(x, y) {
    const tt = this.tooltipDiv;
    if (!tt || tt.style.display === 'none') return;
    const PAD = 8;
    // Prefer the workspace DOM element (the natural "canvas" for thread lanes).
    // Fall back to the viewport if the workspace can't be measured.
    const ws = document.getElementById('flame-timeline-workspace');
    let rect = null;
    if (ws) {
      const r = ws.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) rect = r;
    }
    if (!rect) {
      rect = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    }
    const tw = tt.offsetWidth;
    const th = tt.offsetHeight;
    // Reset transform so left/top are absolute (no translateX(-100%) magic).
    tt.style.transform = 'none';
    // Default: anchor tooltip's right edge just left of cursor (matches old behavior).
    let left = x - 10 - tw;
    let top = y + 10;
    // If the default placement overflows the left edge of the workspace, flip
    // to anchor on the right of the cursor instead.
    if (left < rect.left + PAD) {
      left = x + 10;
    }
    // Clamp horizontally inside the workspace rect.
    if (left + tw > rect.right - PAD) left = rect.right - PAD - tw;
    if (left < rect.left + PAD) left = rect.left + PAD;
    // Clamp vertically inside the workspace rect.
    if (top + th > rect.bottom - PAD) top = rect.bottom - PAD - th;
    if (top < rect.top + PAD) top = rect.top + PAD;
    tt.style.left = `${left}px`;
    tt.style.top = `${top}px`;
  }

  setActive(active) {
    const nextActive = active === true;
    if (this._isActive === nextActive) return;
    this._isActive = nextActive;

    if (nextActive) return;

    // Ensure timeline hover overlays never persist when switching tabs.
    const hadHoverState = this._hoveredModuleId != null
      || this._hoveredThreadId != null
      || this._hoveredSyncedEvent != null
      || this._isAxisHovering;

    this._hoveredModuleId = null;
    this._hoveredThreadId = null;
    this._hoveredSyncedEvent = null;
    this._hideTooltip();
    this._setAxisHoverState(false);

    if (hadHoverState) {
      this._updateMarkerVisuals();
      this._renderLanes();
      this._bringOverlaysToFront();
    }
  }

  createMinimap() {
    this.minimap = new Graphics();
    this._drawMinimapBase();
    this.container.addChild(this.minimap);
  }

  _drawMinimapBase() {
    this.minimap.clear();
    this.minimap.rect(this.getPlotX(), 2, this.getPlotWidth(), MINIMAP_H);
    this.minimap.fill(0x1e1e1e);
    this.minimap.rect(this.getPlotX(), 2, this.getPlotWidth(), MINIMAP_H);
    this.minimap.stroke({ width: 1, color: 0x3c3c3c });
  }

  updateMinimap() {
    const plotWidth = this.getPlotWidth();
    const bucketCount = Math.max(20, Math.floor(plotWidth / 2));
    const bucketSize = (this.timeRange.end - this.timeRange.start) / bucketCount;
    const densityMap = new Array(bucketCount).fill(0);

    this.events.forEach(event => {
      const norm = this._eventWorldNorm(event);
      if (norm == null) return;
      const eventTime = this.timeRange.start + norm * (this.timeRange.end - this.timeRange.start);
      const bucket = Math.floor((eventTime - this.timeRange.start) / bucketSize);
      if (bucket >= 0 && bucket < bucketCount) densityMap[bucket]++;
    });

    const maxDensity = Math.max(...densityMap, 1);

    const plotX = this.getPlotX();
    this.minimap.clear();
    this.minimap.rect(plotX, 2, plotWidth, MINIMAP_H);
    this.minimap.fill(0x1e1e1e);

    densityMap.forEach((count, i) => {
      if (count > 0) {
        const barH = (count / maxDensity) * (MINIMAP_H - 2);
        const x = plotX + (i / bucketCount) * plotWidth;
        const w = Math.max(1, plotWidth / bucketCount);
        this.minimap.rect(x, 2 + (MINIMAP_H - barH), w, barH);
        this.minimap.fill(0x4ec9b0);
      }
    });

    this.minimap.rect(plotX, 2, plotWidth, MINIMAP_H);
    this.minimap.stroke({ width: 1, color: 0x3c3c3c });
  }

  // ---------------------------------------------------------------------------
  // Scrubber
  // ---------------------------------------------------------------------------

  createScrubber() {
    this.scrubber = new Graphics();
    this.updateScrubberPosition();
    this.container.addChild(this.scrubber);

    this.scrubberLabel = new Text({
      text: '',
      style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 10, fill: 0xffd54f },
    });
    this.scrubberLabel.visible = true;
    this.container.addChild(this.scrubberLabel);
  }

  createRangeZoomOverlay() {
    this._rangeZoomOverlay = new Graphics();
    this._rangeZoomOverlay.visible = false;
    this.container.addChild(this._rangeZoomOverlay);
  }

  updateScrubberPosition() {
    if (!this.scrubber) return;
    this.scrubber.clear();

    const visible = this._getVisibleTimeWindow();
    const denom = visible.end - visible.start;
    const normalizedTime = denom > 0
      ? (this.currentTime - visible.start) / denom
      : 0;
    const x = this.getPlotX() + Math.max(0, Math.min(1, normalizedTime)) * this.getPlotWidth();

    const lineTop    = this._lanesTop;
    const lineBottom = this._axisY;

    const hovered = this.isScrubberHovered || this.isDraggingScrubber;

    // Glow layers (rendered furthest-back → front when hovered)
    if (hovered) {
      this.scrubber.moveTo(x, lineTop);
      this.scrubber.lineTo(x, lineBottom);
      this.scrubber.stroke({ width: 9, color: 0xff6b6b, alpha: 0.12 });

      this.scrubber.moveTo(x, lineTop);
      this.scrubber.lineTo(x, lineBottom);
      this.scrubber.stroke({ width: 5, color: 0xff8a80, alpha: 0.25 });

      this.scrubber.moveTo(x, lineTop);
      this.scrubber.lineTo(x, lineBottom);
      this.scrubber.stroke({ width: 2.5, color: 0xffb3b3, alpha: 0.55 });
    }

    this.scrubber.moveTo(x, lineTop);
    this.scrubber.lineTo(x, lineBottom);
    this.scrubber.stroke({ width: hovered ? 1.5 : 1, color: hovered ? 0xffa0a0 : 0xff6b6b, alpha: hovered ? 1 : 0.7 });

    // Emphasize the scrubber segment crossing the active thread lane.
    const activeLane = this._getActiveThreadLaneSpan();
    if (activeLane) {
      const segTop = Math.max(lineTop, activeLane.top);
      const segBottom = Math.min(lineBottom, activeLane.bottom);
      if (segBottom > segTop) {
        // White glow layers — always visible
        this.scrubber.moveTo(x, segTop);
        this.scrubber.lineTo(x, segBottom);
        this.scrubber.stroke({ width: 11, color: 0xffffff, alpha: 0.08 });

        this.scrubber.moveTo(x, segTop);
        this.scrubber.lineTo(x, segBottom);
        this.scrubber.stroke({ width: 6, color: 0xffffff, alpha: 0.18 });

        this.scrubber.moveTo(x, segTop);
        this.scrubber.lineTo(x, segBottom);
        this.scrubber.stroke({ width: 3, color: 0xffffff, alpha: 0.40 });

        // Black outline to separate from lane background
        this.scrubber.moveTo(x, segTop);
        this.scrubber.lineTo(x, segBottom);
        this.scrubber.stroke({ width: 3.5, color: 0x000000, alpha: 0.70 });

        // Bright white core
        this.scrubber.moveTo(x, segTop);
        this.scrubber.lineTo(x, segBottom);
        this.scrubber.stroke({ width: 1.5, color: 0xffffff, alpha: 1 });
      }
    }

    // Handle (anchored near x-axis)
    const handleR = hovered ? 7 : 5;
    const handleY = lineBottom - 6;
    if (hovered) {
      // outer glow ring
      this.scrubber.circle(x, handleY, handleR + 5);
      this.scrubber.fill({ color: 0xff6b6b, alpha: 0.12 });
      this.scrubber.circle(x, handleY, handleR + 3);
      this.scrubber.fill({ color: 0xff8a80, alpha: 0.22 });
    }
    this.scrubber.circle(x, handleY, handleR);
    this.scrubber.fill(hovered ? 0xff8a80 : 0xff6b6b);
    this.scrubber.circle(x, handleY, handleR);
    this.scrubber.stroke({ width: hovered ? 1.5 : 1, color: 0xffffff, alpha: hovered ? 1 : 0.9 });

    this.updateScrubberLabel(x);

    this.scrubber.hitArea = {
      x: x - 10, y: lineTop, width: 20, height: lineBottom - lineTop,
      contains(px, py) {
        return px >= this.x && px <= this.x + this.width &&
               py >= this.y && py <= this.y + this.height;
      },
    };
  }

  _getActiveThreadLaneSpan() {
    if (this._activeThreadId == null) return null;
    const index = this._threads.findIndex((thread) => thread.threadId === this._activeThreadId);
    if (index < 0) return null;

    const top = this._threadLaneY(index);
    const laneH = this._threadLaneHeight(this._threads[index]);
    return {
      top,
      bottom: top + laneH,
    };
  }

  // ---------------------------------------------------------------------------
  // Interactions
  // ---------------------------------------------------------------------------

  setupInteractions() {
    // No-op: scrubber UI was removed (timeline seek capability dropped).
    void this.scrubber;
    void this.isDraggingScrubber;

    this.container.eventMode = 'static';
    this.container.on('pointermove', (e) => {
      this._updateAxisHover(e.global.x, e.global.y);
      if (this._isRangeZoomDragging) {
        this._updateRangeZoomDrag(e.global.x);
      }
    });
    this.container.on('pointerup',        () => {
      if (this._isRangeZoomDragging) {
        this._finishRangeZoomDrag(true);
      }
    });
    this.container.on('pointerupoutside', () => {
      if (this._isRangeZoomDragging) {
        this._finishRangeZoomDrag(true);
      }
    });

    this.background.eventMode = 'static';
    this.background.cursor = 'default';
    this.background.on('pointerdown', (e) => {
      if (e.shiftKey) {
        this._startRangeZoomDrag(e.global.x);
      }
    });
    this.background.on('pointerout', () => {
      this._setAxisHoverState(false);
    });

    // Wheel over modules/threads/axis: zoom x-axis; Shift+wheel pans x-axis.
    this.container.on('wheel', (e) => {
      this._handleWheelAxisInteraction(e);
    });

    // Bind Space hotkey once so resize() does not duplicate handlers.
    if (!this._spaceHotkeyBound) {
      window.addEventListener('keydown', this._onWindowKeyDown);
      this._spaceHotkeyBound = true;
    }
  }

  _handleWindowKeyDown(e) {
    if (!e) return;
    const hasHoveredEvent = this._hoveredSyncedEvent != null;
    const jumpKey = e.code === 'Enter' || e.key === 'Enter' || e.code === 'KeyJ' || e.key === 'j' || e.key === 'J';
    if (jumpKey && hasHoveredEvent && !this._isTypingTarget(e.target)) {
      this.onSyncedEventJump?.(this._hoveredSyncedEvent);
      e.preventDefault();
      return;
    }

    if ((e.code === 'KeyR' || e.key === 'r' || e.key === 'R') && !this._isTypingTarget(e.target)) {
      this._resetXAxisView();
      this.renderXAxis();
      this.updateScrubberPosition();
      this._renderLanes();
      this._bringOverlaysToFront();
      e.preventDefault();
      return;
    }

    if ((e.code === 'KeyZ' || e.key === 'z' || e.key === 'Z') && !this._isTypingTarget(e.target)) {
      this._zoomToActiveThread();
      e.preventDefault();
      return;
    }

    // --- Thread lane keyboard navigation (Home tab) ---
    // ArrowUp/Down: move active thread selection up/down.
    // Enter/Space: activate selected thread (route to flame-timeline).
    if (!this._isTypingTarget(e.target) && this._threads.length > 0) {
      if (e.code === 'ArrowUp' || e.key === 'ArrowUp') {
        this._moveActiveThread(-1);
        e.preventDefault();
        return;
      }
      if (e.code === 'ArrowDown' || e.key === 'ArrowDown') {
        this._moveActiveThread(1);
        e.preventDefault();
        return;
      }
      if (e.code === 'Enter' || e.key === 'Enter') {
        if (this._activeThreadId != null) {
          this.onThreadSelect?.(this._activeThreadId);
          e.preventDefault();
          return;
        }
      }
    }

    if (e.code !== 'Space' && e.key !== ' ') return;
    if (this._isTypingTarget(e.target)) return;
    if (this._activateHoveredThread()) {
      e.preventDefault();
      return;
    }
    if (this._toggleHoveredModulePin()) {
      e.preventDefault();
    }
  }

  _isTypingTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = (target.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
  }

  _isInAxisArea(localY) {
    const hoverTop = Math.max(this._lanesTop, this._axisY - 12);
    return localY >= hoverTop && localY <= this.height;
  }

  _updateAxisHover(globalX, globalY) {
    const localY = globalY - this.container.y;
    const active = this._isInAxisArea(localY);
    this._setAxisHoverState(active, globalX, globalY);
  }

  _setAxisHoverState(active, globalX = 0, globalY = 0) {
    if (this._isAxisHovering !== active) {
      this._isAxisHovering = active;
      this.renderXAxis();
      this._bringOverlaysToFront();
    }

    if (!this.axisHintDiv) return;
    if (!active) {
      this.axisHintDiv.style.display = 'none';
      return;
    }

    const posLabel = this._getHoverPositionLabel(globalX);
    const zoomHint = this._zoomLimitReached
      ? '\nMax zoom reached: minimum window is 10 majors'
      : '';
    this.axisHintDiv.textContent = `Pos: ${posLabel}\nWheel: Zoom X  |  Shift+Wheel: Pan X  |  Shift+Drag: Zoom Range  |  R: Reset${zoomHint}`;
    this.axisHintDiv.style.display = 'block';
    this.axisHintDiv.style.left = `${globalX + 14}px`;
    this.axisHintDiv.style.top = `${globalY - 26}px`;
  }

  _getHoverPositionLabel(globalX) {
    const localX = globalX - this.container.x;
    const plotX = this.getPlotX();
    const plotWidth = this.getPlotWidth();
    const xNorm = Math.max(0, Math.min(1, (localX - plotX) / plotWidth));
    const worldNorm = this._xViewStartNorm + xNorm * (this._xViewEndNorm - this._xViewStartNorm);

    if (!this.majorRange) {
      const visible = this._getVisibleTimeWindow();
      const time = visible.start + xNorm * (visible.end - visible.start);
      return `${Math.round(time)}:0`;
    }

    const sm = BigInt(Math.round(this.majorRange.startMinor ?? 0));
    const em = BigInt(Math.round(this.majorRange.endMinor   ?? 0));
    const startAbs = this.majorRange.start * MINOR_PER_MAJOR + sm;
    const endAbs   = this.majorRange.end   * MINOR_PER_MAJOR + em;
    const span     = endAbs - startAbs;
    if (span <= 0n) return '?:?';
    const PREC = 1000000n;
    const w      = Math.max(0, Math.min(1, worldNorm));
    const offset = (span * BigInt(Math.round(w * Number(PREC)))) / PREC;
    const absPos = startAbs + offset;
    const major  = absPos / MINOR_PER_MAJOR;
    const minor  = Number(absPos % MINOR_PER_MAJOR);
    return `${this.formatMajorLabel(major)}:${minor.toString(16).toUpperCase()}`;
  }

  _toggleHoveredModulePin() {
    if (this._hoveredModuleId == null) return false;
    const mod = this._modules.find(m => m.moduleId === this._hoveredModuleId);
    if (!mod) return false;

    // Main module always stays in the pinned group.
    if (mod.isMain === true) return false;

    const currentlyPinned = this._pinned[mod.moduleId] === true;
    this._pinned[mod.moduleId] = !currentlyPinned;
    this.setModules(this._modules);
    return true;
  }

  _activateHoveredThread() {
    if (this._hoveredThreadId == null) return false;
    return this.setActiveThreadId(this._hoveredThreadId, { notify: true });
  }

  /** Move the active thread selection by `delta` steps (+1 down, -1 up). */
  _moveActiveThread(delta) {
    if (this._threads.length === 0) return;
    let idx = this._threads.findIndex(t => t.threadId === this._activeThreadId);
    if (idx < 0) idx = 0;
    const newIdx = Math.max(0, Math.min(this._threads.length - 1, idx + delta));
    const newTid = this._threads[newIdx].threadId;
    if (newTid === this._activeThreadId) return;
    this.setActiveThreadId(newTid);
  }

  /** Update the right-dock #thread-detail panel with active thread info. */
  _updateThreadDetailPanel() {
    const tidEl   = document.getElementById('td-tid');
    const startEl = document.getElementById('td-start');
    const depthEl = document.getElementById('td-depth');
    const modEl   = document.getElementById('td-module');
    if (!tidEl && !startEl && !depthEl && !modEl) return;

    const thread = this._threads.find(t => t.threadId === this._activeThreadId);
    if (!thread) {
      if (tidEl) tidEl.textContent = '—';
      if (startEl) startEl.textContent = '—';
      if (depthEl) depthEl.textContent = '—';
      if (modEl) modEl.textContent = '—';
      return;
    }

    if (tidEl) tidEl.textContent = String(thread.threadId ?? '?');
    if (startEl) {
      const sym = thread.procSymbol?.available ? thread.procSymbol.name : null;
      startEl.textContent = sym || '—';
    }

    // Depth stats from cache (no new fetch).
    if (depthEl) {
      const data = this._threadDepthSamples.get(thread.threadId);
      if (data && data.depths && data.depths.length > 0) {
        const d = data.depths;
        const maxD = Math.max(...d);
        const minD = Math.min(...d);
        const avgD = Math.round(d.reduce((a, b) => a + b, 0) / d.length);
        depthEl.textContent = `${minD}–${maxD} (avg ${avgD})`;
      } else {
        depthEl.textContent = '…';
      }
    }

    // Module from deepest sample's top frame (module!symbol → extract module).
    if (modEl) {
      const data = this._threadDepthSamples.get(thread.threadId);
      if (data?.topFrames?.length > 0) {
        const first = data.topFrames[0];
        const bang = first.indexOf('!');
        modEl.textContent = bang >= 0 ? first.slice(0, bang) : first;
      } else if (thread.procSymbol?.available) {
        const bang = thread.procSymbol.name.indexOf('!');
        modEl.textContent = bang >= 0 ? thread.procSymbol.name.slice(0, bang) : thread.procSymbol.name;
      } else {
        modEl.textContent = '—';
      }
    }
  }

  updateTimeFromPosition(globalX) {
    const localX = globalX - this.container.x;
    const normalizedX = Math.max(0, Math.min(1, (localX - this.getPlotX()) / this.getPlotWidth()));
    const visible = this._getVisibleTimeWindow();
    const newTime = visible.start + normalizedX * (visible.end - visible.start);
    this.setTime(newTime);
    if (this.onTimeChange) this.onTimeChange(this.currentTime);
  }

  emitTimeCommit() {
    if (this.onTimeCommit) this.onTimeCommit(this.currentTime);
  }

  setTime(time) {
    this.currentTime = Math.max(this.timeRange.start, Math.min(this.timeRange.end, time));
    this.updateScrubberPosition();
  }

  setTimeRange(start, end) {
    this.timeRange = { start, end };
    this._resetXAxisView();
    this.renderXAxis();
    this.renderEvents();
  }

  // ---------------------------------------------------------------------------
  // Major-range (TTD positions)
  // ---------------------------------------------------------------------------

  setMajorRange(startMajor, endMajor, startMinor = null, endMinor = null) {
    if (startMajor == null || endMajor == null) {
      this.majorRange = null;
      this._resetXAxisView();
      this.renderXAxis();
      this.updateScrubberPosition();
      this._renderLanes(); // redraw bars (they go full-width when no range)
      return;
    }
    try {
      const start = BigInt(startMajor);
      const end   = BigInt(endMajor);
      this.majorRange = end > start
        ? { start, end, startMinor: this.toOptionalNumber(startMinor), endMinor: this.toOptionalNumber(endMinor) }
        : null;
    } catch {
      this.majorRange = null;
    }
    this._resetXAxisView();
    this.renderXAxis();
    this.updateScrubberPosition();
    this._renderLanes(); // re-position lifespan bars
    this._bringOverlaysToFront();
  }

  // ---------------------------------------------------------------------------
  // Events (Phase 4+, kept for compatibility)
  // ---------------------------------------------------------------------------

  setEvents(events) {
    this.events = Array.isArray(events) ? events : [];
    const pinChanged = this._pinModulesForEvents(this.events);
    if (pinChanged) {
      this.setModules(this._modules);
      return;
    }
    this.renderEvents();
  }

  renderEvents() {
    this.tracksContainer.removeChildren();
    this._hoveredSyncedEvent = null;
    this._syncedMarkers = [];

    if (this.events.length > 0) {
      const plotX = this.getPlotX();
      const plotW = this.getPlotWidth();
      const viewSpan = this._xViewEndNorm - this._xViewStartNorm;
      this.events.forEach((event) => {
        const moduleToken = this._resolveEventModuleToken(event);
        const lane = this._moduleLaneCenterByKey.get(moduleToken);
        if (!lane) return;

        const worldNorm = this._eventWorldNorm(event);
        if (worldNorm == null || viewSpan <= 0) return;

        const viewNorm = (worldNorm - this._xViewStartNorm) / viewSpan;
        if (viewNorm < 0 || viewNorm > 1) return;

        const x = plotX + viewNorm * plotW;
        const laneColor = lane.color ?? 0xffd54f;
        const marker = new Graphics();
        const meta = { gfx: marker, event, x, laneY: lane.y, laneColor };
        this._syncedMarkers.push(meta);

        this._drawMarker(meta, false);

        marker.eventMode = 'static';
        marker.cursor = 'pointer';
        marker.on('pointermove', (evt) => {
          if (this._hoveredSyncedEvent !== event) {
            this._hoveredSyncedEvent = event;
            this._updateMarkerVisuals();
          }
          this._showSyncedEventTooltip(event, evt.global.x, evt.global.y);
        });
        marker.on('pointerout', () => {
          this._hoveredSyncedEvent = null;
          this._updateMarkerVisuals();
          this._hideTooltip();
        });
        marker.on('pointerdown', (evt) => {
          evt.stopPropagation();
          this.onSyncedEventJump?.(event);
        });
        this.tracksContainer.addChild(marker);
      });
    }

    this.updateMinimap();
  }

  _drawMarker(meta, isHovered) {
    const { gfx, x, laneY, laneColor } = meta;
    gfx.clear();
    const r = isHovered ? 7 : 4.5;
    const outlineColor = isHovered ? 0xffffff : laneColor;
    const outlineWidth = isHovered ? 2 : 1.2;
    gfx.circle(x, laneY, r);
    gfx.fill({ color: 0x000000 });
    gfx.circle(x, laneY, r);
    gfx.stroke({ width: outlineWidth, color: outlineColor });
  }

  _updateMarkerVisuals() {
    const hasHover = this._hoveredSyncedEvent != null;
    for (const meta of this._syncedMarkers) {
      const isHovered = hasHover && meta.event === this._hoveredSyncedEvent;
      meta.gfx.alpha = hasHover && !isHovered ? 0.35 : 1.0;
      this._drawMarker(meta, isHovered);
      // bring hovered marker to front
      if (isHovered) {
        this.tracksContainer.setChildIndex(meta.gfx, this.tracksContainer.children.length - 1);
      }
    }
  }

  _showSyncedEventTooltip(event, x, y) {
    if (!this.tooltipDiv) return;
    const fn = event?.function ?? event?.rawFunction ?? '(unknown)';
    const mod = event?.module ?? 'unknown';
    const thread = event?.threadId ?? '?';
    const start = `${event?.startPosition?.major ?? '?'}:${event?.startPosition?.minor ?? 0}`;
    const end = `${event?.endPosition?.major ?? '?'}:${event?.endPosition?.minor ?? 0}`;
    const summary = event?.summary ?? '';

    const info = `${fn}\nModule: ${mod}\nThread: ${thread}\nStart: ${start}\nEnd: ${end}`;
    this.tooltipDiv.textContent = '';

    const infoBlock = document.createElement('div');
    infoBlock.style.whiteSpace = 'pre';
    infoBlock.textContent = info;
    this.tooltipDiv.appendChild(infoBlock);

    if (summary) {
      const summaryBlock = document.createElement('div');
      summaryBlock.style.marginTop = '6px';
      summaryBlock.style.color = '#d8d8d8';
      summaryBlock.style.maxWidth = '360px';
      summaryBlock.style.whiteSpace = 'normal';
      summaryBlock.textContent = summary;
      this.tooltipDiv.appendChild(summaryBlock);
    }

    const hintBlock = document.createElement('div');
    hintBlock.style.marginTop = '6px';
    hintBlock.style.color = '#ffd54f';
    hintBlock.textContent = 'Hint: Enter/J to open this event in Function Calls tab';
    this.tooltipDiv.appendChild(hintBlock);

    this.tooltipDiv.style.display = 'block';
    this.tooltipDiv.style.left = `${x - 10}px`;
    this.tooltipDiv.style.top = `${y + 10}px`;
    this.tooltipDiv.style.transform = 'translateX(-100%)';
  }

  // ---------------------------------------------------------------------------
  // X-axis
  // ---------------------------------------------------------------------------

  renderXAxis() {
    this.axisLayer.removeChildren();
    const plotX     = this.getPlotX();
    const plotWidth = this.getPlotWidth();
    const axisY     = this._axisY;

    if (this._isAxisHovering) {
      const hoverTop = Math.max(this._lanesTop, axisY - 12);
      const hoverH = Math.max(14, this.height - hoverTop - 2);
      const outline = new Graphics();
      outline.roundRect(plotX, hoverTop, plotWidth, hoverH, 4);
      outline.stroke({ width: 1, color: 0xffd54f, alpha: 0.95 });
      this.axisLayer.addChild(outline);
    }

    const axis = new Graphics();
    axis.moveTo(plotX, axisY);
    axis.lineTo(plotX + plotWidth, axisY);
    axis.stroke({ width: 1, color: 0x3c3c3c });
    this.axisLayer.addChild(axis);

    if (this._zoomLimitReached) {
      const badge = new Text({
        text: 'MAX ZOOM (10 majors min)',
        style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 10, fill: 0xffb74d, fontWeight: 'bold' },
      });
      badge.x = plotX + plotWidth - badge.width - 6;
      badge.y = Math.max(2, axisY - 22);
      this.axisLayer.addChild(badge);
    }

    if (this.majorRange) {
      const visible = this._getVisibleMajorRange();
      if (!visible) return;
      this.renderMajorTicks(visible.start, visible.end, axisY, plotWidth);
      this.renderMajorBoundaries(visible.start, visible.end, axisY, plotWidth);
    } else {
      const visible = this._getVisibleTimeWindow();
      this.renderNumericTicks(visible.start, visible.end, axisY, plotWidth);
    }
  }

  renderMajorTicks(startMajor, endMajor, axisY, plotWidth) {
    const range = endMajor - startMajor;
    if (range <= 0n) return;
    const step = this.chooseWholeMajorStep(range);
    let tick = ((startMajor + step - 1n) / step) * step;
    let guard = 0;
    while (tick <= endMajor && guard < 200) {
      if (tick !== startMajor && tick !== endMajor) {
        const x = this.mapBigIntToX(tick, startMajor, endMajor, plotWidth);
        this.drawTickAndLabel(x, axisY, this.formatMajorLabel(tick));
      }
      tick += step;
      guard++;
    }
  }

  renderMajorBoundaries(startMajor, endMajor, axisY, plotWidth) {
    const hTick = 0xff4d4d;
    const hText = 0xff6b6b;
    const startLabel = `${this.formatMajorLabel(startMajor)}:${this.getBoundaryMinor('start').toString(16).toUpperCase()}`;
    const endLabel   = `${this.formatMajorLabel(endMajor)}:${this.getBoundaryMinor('end').toString(16).toUpperCase()}`;
    this.drawTickAndLabel(this.getPlotX(),              axisY, startLabel, hTick, hText);
    this.drawTickAndLabel(this.getPlotX() + plotWidth,  axisY, endLabel,   hTick, hText);
  }

  renderNumericTicks(start, end, axisY, plotWidth) {
    const range = end - start;
    if (range <= 0) return;
    const step  = this.chooseNumericStep(range);
    const first = Math.ceil(start / step) * step;
    for (let tick = first, i = 0; tick <= end && i < 200; tick += step, i++) {
      const x = this.getPlotX() + ((tick - start) / range) * plotWidth;
      this.drawTickAndLabel(x, axisY, `${Math.round(tick)}`);
    }
  }

  drawTickAndLabel(x, axisY, labelText, tickColor = 0x6d6d6d, textColor = 0x9a9a9a) {
    const tick = new Graphics();
    tick.moveTo(x, axisY);
    tick.lineTo(x, axisY - 6);
    tick.stroke({ width: 1, color: tickColor });
    this.axisLayer.addChild(tick);

    const label = new Text({
      text: labelText,
      style: { fontFamily: 'Consolas, Monaco, monospace', fontSize: 9, fill: textColor },
    });
    label.x = x - label.width / 2;
    label.y = axisY + 1;
    this.axisLayer.addChild(label);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  chooseWholeMajorStep(range) {
    const targetTicks = 8n;
    const raw = (range + targetTicks - 1n) / targetTicks;
    if (raw <= 1n) return 1n;
    const digits = raw.toString().length - 1;
    const pow10  = 10n ** BigInt(digits);
    const lead   = Number(raw / pow10);
    if (lead <= 1) return pow10;
    if (lead <= 2) return 2n * pow10;
    if (lead <= 5) return 5n * pow10;
    return 10n * pow10;
  }

  chooseNumericStep(range) {
    const raw  = range / 8;
    if (raw <= 1) return 1;
    const exp  = Math.floor(Math.log10(raw));
    const base = Math.pow(10, exp);
    const n    = raw / base;
    if (n <= 1) return base;
    if (n <= 2) return 2 * base;
    if (n <= 5) return 5 * base;
    return 10 * base;
  }

  _resetXAxisView() {
    this._setXAxisView(0, 1);
  }

  _zoomToActiveThread() {
    if (!this.majorRange || this._activeThreadId == null) return;
    const thread = this._threads.find(t => t.threadId === this._activeThreadId);
    if (!thread) return;

    const lifetimes = thread.lifetimes?.length > 0
      ? thread.lifetimes
      : [{ createPosition: thread.createPosition, terminatePosition: thread.terminatePosition }];

    // Find the earliest createPosition and latest terminatePosition across all lifetimes
    let startPos = null;
    let endPos   = null;

    for (const lt of lifetimes) {
      if (lt?.createPosition?.available) {
        if (!startPos || BigInt(lt.createPosition.major) < BigInt(startPos.major)) {
          startPos = lt.createPosition;
        }
      }
      if (lt?.terminatePosition?.available) {
        if (!endPos || BigInt(lt.terminatePosition.major) > BigInt(endPos.major)) {
          endPos = lt.terminatePosition;
        }
      }
    }

    // If no valid positions, zoom to full range
    if (!startPos || !endPos || !startPos.available || !endPos.available) {
      this._resetXAxisView();
      return;
    }

    // Convert exact major:minor positions to world norms using accurate pipeline
    const startNorm = this._worldNormFromPosition(startPos);
    const endNorm   = this._worldNormFromPosition(endPos);

    if (startNorm == null || endNorm == null) {
      this._resetXAxisView();
      return;
    }

    // Check if thread spans full recording range
    const isFullSpan = startNorm <= 0.00001 && endNorm >= 0.99999;

    // Apply small padding unless full-span
    let finalStart = startNorm;
    let finalEnd = endNorm;

    if (!isFullSpan) {
      const viewSpan = endNorm - startNorm;
      const pad = viewSpan * 0.02; // 2% padding each side
      finalStart = Math.max(0, startNorm - pad);
      finalEnd   = Math.min(1, endNorm + pad);
    }

    this._setXAxisView(finalStart, finalEnd);
    this.renderXAxis();
    this.updateScrubberPosition();
    this._renderLanes();
    this._bringOverlaysToFront();
  }

  _setXAxisView(startNorm, endNorm) {
    let s = Number.isFinite(startNorm) ? startNorm : 0;
    let e = Number.isFinite(endNorm) ? endNorm : 1;
    if (e < s) [s, e] = [e, s];

    const minSpan = this._getMinZoomSpanNorm();
    let span = e - s;
    if (span < minSpan) {
      const mid = (s + e) / 2;
      s = mid - minSpan / 2;
      e = mid + minSpan / 2;
      span = minSpan;
    }
    if (span > 1) {
      s = 0;
      e = 1;
      span = 1;
    }

    if (s < 0) {
      e -= s;
      s = 0;
    }
    if (e > 1) {
      s -= (e - 1);
      e = 1;
    }

    s = Math.max(0, Math.min(1 - minSpan, s));
    e = Math.max(s + minSpan, Math.min(1, e));
    this._xViewStartNorm = s;
    this._xViewEndNorm = e;
    this._zoomLimitReached = this._isAtMinZoomSpan();
  }

  _isAtMinZoomSpan() {
    const span = this._xViewEndNorm - this._xViewStartNorm;
    const minSpan = this._getMinZoomSpanNorm();
    return span <= (minSpan + 1e-12);
  }

  _getMinZoomSpanNorm() {
    let minSpan = this._xZoomMinSpan;
    if (this.majorRange) {
      const totalMajors = this.majorRange.end - this.majorRange.start;
      if (totalMajors > 0n) {
        const minMajorsInView = 10n;
        if (totalMajors <= minMajorsInView) {
          return 1;
        }
        const scale = 1000000000n;
        const ratioScaled = (minMajorsInView * scale + totalMajors - 1n) / totalMajors;
        const majorsLimited = Number(ratioScaled) / Number(scale);
        if (Number.isFinite(majorsLimited)) {
          minSpan = Math.max(minSpan, majorsLimited);
        }
      }
    }
    return Math.max(this._xZoomMinSpan, Math.min(1, minSpan));
  }

  _zoomXAxis(rawDelta, anchorNorm) {
    const span = this._xViewEndNorm - this._xViewStartNorm;
    const zoomFactor = Math.exp(rawDelta * 0.0012);
    const minSpan = this._getMinZoomSpanNorm();
    const newSpan = Math.max(minSpan, Math.min(1, span * zoomFactor));
    const anchor = Math.max(0, Math.min(1, anchorNorm));
    const anchorWorld = this._xViewStartNorm + anchor * span;
    const newStart = anchorWorld - anchor * newSpan;
    this._setXAxisView(newStart, newStart + newSpan);
    return rawDelta < 0 && this._zoomLimitReached;
  }

  _handleWheelAxisInteraction(e) {
    const rawDelta = e?.deltaY ?? e?.deltaX ?? e?.originalEvent?.deltaY ?? 0;
    if (!rawDelta) return;

    const localY = e.global.y - this.container.y;
    const inTimelineBand = localY >= this._lanesTop && localY <= this._axisY;
    if (!inTimelineBand) return;

    const anchorNorm = this._anchorNormFromGlobalX(e.global.x);
    if (e.shiftKey) {
      this._panXAxis(rawDelta * 0.0012);
    } else {
      this._zoomXAxis(rawDelta, anchorNorm);
    }

    this.renderXAxis();
    this.updateScrubberPosition();
    this._renderLanes();
    this._bringOverlaysToFront();
  }

  _anchorNormFromGlobalX(globalX) {
    const localX = globalX - this.container.x;
    const plotX = this.getPlotX();
    const plotW = this.getPlotWidth();
    return Math.max(0, Math.min(1, (localX - plotX) / plotW));
  }

  _startRangeZoomDrag(globalX) {
    this._isRangeZoomDragging = true;
    this._rangeZoomStartGlobalX = globalX;
    this._rangeZoomCurrentGlobalX = globalX;
    this._drawRangeZoomOverlay();
  }

  _updateRangeZoomDrag(globalX) {
    this._rangeZoomCurrentGlobalX = globalX;
    this._drawRangeZoomOverlay();
  }

  _finishRangeZoomDrag(applyZoom) {
    if (!this._isRangeZoomDragging) return;

    const leftGlobalX = Math.min(this._rangeZoomStartGlobalX, this._rangeZoomCurrentGlobalX);
    const rightGlobalX = Math.max(this._rangeZoomStartGlobalX, this._rangeZoomCurrentGlobalX);

    const startNorm = this._anchorNormFromGlobalX(leftGlobalX);
    const endNorm = this._anchorNormFromGlobalX(rightGlobalX);
    const minNorm = Math.min(startNorm, endNorm);
    const maxNorm = Math.max(startNorm, endNorm);

    this._isRangeZoomDragging = false;
    if (this._rangeZoomOverlay) {
      this._rangeZoomOverlay.clear();
      this._rangeZoomOverlay.visible = false;
    }

    if (!applyZoom) return;
    if ((maxNorm - minNorm) < 0.00001) {
      this._flashRangeAnchorHint(this._rangeZoomStartGlobalX, 950, this._zoomLimitReached);
      return;
    }

    const prevStart = this._xViewStartNorm;
    const prevEnd = this._xViewEndNorm;

    const leftPos = this._positionFromGlobalX(leftGlobalX);
    const rightPos = this._positionFromGlobalX(rightGlobalX);

    if (leftPos?.major != null && rightPos?.major != null) {
      const nextStart = this._worldNormFromPosition(leftPos);
      const nextEnd = this._worldNormFromPosition(rightPos);
      if (nextStart != null && nextEnd != null && (nextEnd - nextStart) > 1e-6) {
        this._setXAxisView(nextStart, nextEnd);
      } else {
        const span = this._xViewEndNorm - this._xViewStartNorm;
        this._setXAxisView(this._xViewStartNorm + minNorm * span, this._xViewStartNorm + maxNorm * span);
      }
    } else {
      const span = this._xViewEndNorm - this._xViewStartNorm;
      this._setXAxisView(this._xViewStartNorm + minNorm * span, this._xViewStartNorm + maxNorm * span);
    }

    const unchanged = Math.abs(this._xViewStartNorm - prevStart) < 1e-12
      && Math.abs(this._xViewEndNorm - prevEnd) < 1e-12;
    if (unchanged && this._zoomLimitReached) {
      this._flashRangeAnchorHint(this._rangeZoomStartGlobalX, 1100, true);
    }

    this.renderXAxis();
    this.updateScrubberPosition();
    this._renderLanes();
    this._bringOverlaysToFront();
  }

  _drawRangeZoomOverlay() {
    if (!this._rangeZoomOverlay) return;
    const plotX = this.getPlotX();
    const plotW = this.getPlotWidth();
    const top = this._lanesTop;
    const height = Math.max(6, this._axisY - this._lanesTop);

    const startNorm = this._anchorNormFromGlobalX(this._rangeZoomStartGlobalX);
    const endNorm = this._anchorNormFromGlobalX(this._rangeZoomCurrentGlobalX);
    const minNorm = Math.min(startNorm, endNorm);
    const maxNorm = Math.max(startNorm, endNorm);
    const startX = plotX + startNorm * plotW;
    const x = plotX + minNorm * plotW;
    const w = Math.max(1, (maxNorm - minNorm) * plotW);

    this._rangeZoomOverlay.clear();

    // Bright start-anchor hint so users can always see where range drag began.
    this._rangeZoomOverlay.moveTo(startX, top);
    this._rangeZoomOverlay.lineTo(startX, top + height);
    this._rangeZoomOverlay.stroke({ width: 2, color: 0x79d2ff, alpha: 0.95 });
    this._rangeZoomOverlay.circle(startX, top + 6, 3.5);
    this._rangeZoomOverlay.fill({ color: 0x79d2ff, alpha: 1 });

    this._rangeZoomOverlay.roundRect(x, top, w, height, 4);
    this._rangeZoomOverlay.fill({ color: 0x5aa0ff, alpha: 0.15 });
    this._rangeZoomOverlay.roundRect(x, top, w, height, 4);
    this._rangeZoomOverlay.stroke({ width: 1, color: 0x8bc3ff, alpha: 0.95 });
    this._rangeZoomOverlay.visible = true;
  }

  _flashRangeAnchorHint(globalX, durationMs = 950, noMoreZoom = false) {
    if (!this._rangeZoomOverlay) return;
    if (this._rangeAnchorHintTimer) {
      clearTimeout(this._rangeAnchorHintTimer);
      this._rangeAnchorHintTimer = null;
    }

    const plotX = this.getPlotX();
    const plotW = this.getPlotWidth();
    const top = this._lanesTop;
    const height = Math.max(6, this._axisY - this._lanesTop);
    const anchorNorm = this._anchorNormFromGlobalX(globalX);
    const anchorX = plotX + anchorNorm * plotW;
    const color = noMoreZoom ? 0xffb74d : 0x79d2ff;

    this._rangeZoomOverlay.clear();
    this._rangeZoomOverlay.moveTo(anchorX, top);
    this._rangeZoomOverlay.lineTo(anchorX, top + height);
    this._rangeZoomOverlay.stroke({ width: 3, color, alpha: 1 });
    this._rangeZoomOverlay.circle(anchorX, top + 6, 4.5);
    this._rangeZoomOverlay.fill({ color, alpha: 1 });
    this._rangeZoomOverlay.visible = true;

    this._rangeAnchorHintTimer = setTimeout(() => {
      this._rangeAnchorHintTimer = null;
      if (this._isRangeZoomDragging) return;
      this._rangeZoomOverlay?.clear();
      if (this._rangeZoomOverlay) this._rangeZoomOverlay.visible = false;
    }, durationMs);
  }

  _positionFromGlobalX(globalX) {
    const xNorm = this._anchorNormFromGlobalX(globalX);
    const worldNorm = this._xViewStartNorm + xNorm * (this._xViewEndNorm - this._xViewStartNorm);

    if (!this.majorRange) {
      const visible = this._getVisibleTimeWindow();
      return {
        time: visible.start + xNorm * (visible.end - visible.start),
      };
    }

    const sm = BigInt(Math.round(this.majorRange.startMinor ?? 0));
    const em = BigInt(Math.round(this.majorRange.endMinor   ?? 0));
    const startAbs = this.majorRange.start * MINOR_PER_MAJOR + sm;
    const endAbs   = this.majorRange.end   * MINOR_PER_MAJOR + em;
    const span     = endAbs - startAbs;
    if (span <= 0n) return null;
    const PREC = 1000000n;
    const w      = Math.max(0, Math.min(1, worldNorm));
    const offset = (span * BigInt(Math.round(w * Number(PREC)))) / PREC;
    const absPos = startAbs + offset;
    const major  = absPos / MINOR_PER_MAJOR;
    const minor  = Number(absPos % MINOR_PER_MAJOR);
    return { major, minor };
  }

  _worldNormFromPosition(position) {
    if (!position || !this.majorRange || position.major == null) return null;

    let major;
    try { major = BigInt(position.major); } catch { return null; }

    const minor = BigInt(Math.round(
      Number.isFinite(position.minor) ? Math.max(0, position.minor) : 0
    ));

    const sm = BigInt(Math.round(this.majorRange.startMinor ?? 0));
    const em = BigInt(Math.round(this.majorRange.endMinor   ?? 0));
    const startAbs = this.majorRange.start * MINOR_PER_MAJOR + sm;
    const endAbs   = this.majorRange.end   * MINOR_PER_MAJOR + em;
    const span     = endAbs - startAbs;
    if (span <= 0n) return null;

    // Clamp position to recording bounds before computing norm.
    let absPos = major * MINOR_PER_MAJOR + minor;
    if (absPos < startAbs) absPos = startAbs;
    if (absPos > endAbs)   absPos = endAbs;

    const PREC = 1000000n;
    return Math.max(0, Math.min(1,
      Number(((absPos - startAbs) * PREC) / span) / Number(PREC)
    ));
  }

  _panXAxis(delta) {
    const span = this._xViewEndNorm - this._xViewStartNorm;
    const shift = delta * span;
    this._setXAxisView(this._xViewStartNorm + shift, this._xViewEndNorm + shift);
  }

  _getVisibleTimeWindow() {
    const total = this.timeRange.end - this.timeRange.start;
    const start = this.timeRange.start + total * this._xViewStartNorm;
    const end = this.timeRange.start + total * this._xViewEndNorm;
    return { start, end };
  }

  _getVisibleMajorRange() {
    if (!this.majorRange) return null;
    const total = this.majorRange.end - this.majorRange.start;
    if (total <= 0n) return null;

    const scale = 1000000n;
    const sNorm = BigInt(Math.round(this._xViewStartNorm * Number(scale)));
    const eNorm = BigInt(Math.round(this._xViewEndNorm * Number(scale)));
    let start = this.majorRange.start + (total * sNorm) / scale;
    let end = this.majorRange.start + (total * eNorm) / scale;
    if (end <= start) end = start + 1n;
    return { start, end };
  }

  _getActiveThreadTimeBounds() {
    if (this._activeThreadId == null || !this.majorRange) return null;
    const thread = this._threads.find(t => t.threadId === this._activeThreadId);
    if (!thread) return null;

    const lifetimes = thread.lifetimes?.length > 0
      ? thread.lifetimes
      : [{ createPosition: thread.createPosition, terminatePosition: thread.terminatePosition }];

    let startMajor = null;
    let endMajor = null;
    for (const lt of lifetimes) {
      if (lt?.createPosition?.available && lt.createPosition.major != null) {
        const v = BigInt(lt.createPosition.major);
        startMajor = startMajor == null || v < startMajor ? v : startMajor;
      }
      if (lt?.terminatePosition?.available && lt.terminatePosition.major != null) {
        const v = BigInt(lt.terminatePosition.major);
        endMajor = endMajor == null || v > endMajor ? v : endMajor;
      }
    }

    const majorStart = this.majorRange.start;
    const majorEnd = this.majorRange.end;
    if (majorEnd <= majorStart) return null;
    if (startMajor == null) startMajor = majorStart;
    if (endMajor == null) endMajor = majorEnd;

    if (startMajor < majorStart) startMajor = majorStart;
    if (endMajor > majorEnd) endMajor = majorEnd;
    if (endMajor <= startMajor) return null;

    const majorSpan = Number(majorEnd - majorStart);
    if (!Number.isFinite(majorSpan) || majorSpan <= 0) return null;
    const startNorm = Number(startMajor - majorStart) / majorSpan;
    const endNorm = Number(endMajor - majorStart) / majorSpan;

    const timeSpan = this.timeRange.end - this.timeRange.start;
    return {
      start: this.timeRange.start + startNorm * timeSpan,
      end: this.timeRange.start + endNorm * timeSpan,
    };
  }

  mapBigIntToX(value, start, end, plotWidth) {
    const scaled = ((value - start) * 1000000n) / (end - start);
    return this.getPlotX() + (Number(scaled) / 1000000) * plotWidth;
  }

  formatMajorLabel(value) {
    return BigInt(value).toString(16).toUpperCase();
  }
  updateScrubberLabel(x) {
    if (!this.scrubberLabel) return;
    this.scrubberLabel.visible = true;
    this.scrubberLabel.text = this.getCurrentPositionLabel();
    this.scrubberLabel.x = Math.min(
      Math.max(this.getPlotX(), x + 8),
      this.getPlotX() + this.getPlotWidth() - this.scrubberLabel.width,
    );
    this.scrubberLabel.y = this._axisY - this.scrubberLabel.height - 2;
  }

  getCurrentPositionLabel() {
    if (!this.majorRange) return `${Math.round(this.currentTime)}:0`;
    const normalized = this.getNormalizedCurrentTime();
    const major = this.majorRange.start +
      ((this.majorRange.end - this.majorRange.start) * BigInt(Math.round(normalized * 1000000))) / 1000000n;
    const startMinor = this.majorRange.startMinor ?? 0;
    const endMinor   = this.majorRange.endMinor   ?? 0;
    const minor = Math.max(0, Math.round(startMinor + (endMinor - startMinor) * normalized));
    return `${this.formatMajorLabel(major)}:${minor.toString(16).toUpperCase()}`;
  }

  getNormalizedCurrentTime() {
    const denom = this.timeRange.end - this.timeRange.start;
    if (denom <= 0) return 0;
    return Math.max(0, Math.min(1, (this.currentTime - this.timeRange.start) / denom));
  }

  getBoundaryMinor(side) {
    if (!this.majorRange) return 0;
    return side === 'start' ? (this.majorRange.startMinor ?? 0) : (this.majorRange.endMinor ?? 0);
  }

  toOptionalNumber(value) {
    if (value == null) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  resize(width, height) {
    this.width  = width;
    this.height = height;
    this.container.removeChildren();
    this.lanesLayer     = new Container();
    this.tracksContainer = new Container();
    this.axisLayer      = new Container();
    this.initialize();
    this._renderLanes();
    this.renderEvents();
    // resize() wipes all Pixi graphics but _threadDepthSamples persists.
    // Re-paint cached depth waveforms so lanes show their depth info again
    // after a tab switch / window resize. The cascade in _renderLanes skips
    // cached threads, so this is the only chance to redraw them.
    for (let i = 0; i < this._threads.length; i++) {
      const tid = this._threads[i].threadId;
      if (this._threadDepthSamples.has(tid)) {
        const laneY = this._threadLaneY(i);
        const laneH = this._threadLaneHeight(this._threads[i]);
        const color = THREAD_LANE_COLORS[i % THREAD_LANE_COLORS.length];
        this._renderDepthBars(this._threads[i], laneY, laneH, color);
      }
    }
  }

  update() {
    // Animation hook - reserved for future smooth scrubber motion.
  }

  // Callback set by App
  onTimeChange = null;
  onTimeCommit = null;
  onThreadSelect = null;
  onSyncedEventJump = null;
  onFetchCallstacks = null;
  onGetThreadLifetimes = null;
}

