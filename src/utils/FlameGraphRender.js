/**
 * FlameGraphRender — pure helpers shared between FlameGraphView (multi-thread)
 * and TimelineFlameView (single-thread, horizontally zoomable). No DOM coupling
 * outside of an SVG element passed in.
 */

export const DEFAULT_ROW_HEIGHT = 14;
export const DEFAULT_FONT_SIZE = 9;
export const DEFAULT_MIN_BOX_WIDTH = 1.5;
export const DEFAULT_MIN_ROW_HEIGHT = 6;

/**
 * Format a {major, minor} TTD position as `(hex_major:hex_minor)` with no
 * `0x` prefix — used by hover tooltips to show a frame's trace range.
 */
export function formatPos(pos) {
  if (!pos) return '(?)';
  try {
    const majorHex = BigInt(pos.major).toString(16);
    const minorHex = Number(pos.minor ?? 0).toString(16);
    return `(${majorHex}:${minorHex})`;
  } catch {
    return '(?)';
  }
}

/**
 * Evenly distribute `count` sample positions across [start, end]. Works on
 * major/minor trace positions and handles single-point ranges.
 */
export function computePositionsInRange(count, start, end) {
  if (!start?.major || !end?.major) return [];
  try {
    const firstMajor = BigInt(start.major);
    const lastMajor = BigInt(end.major);
    const firstMinor = Number(start.minor ?? 0);
    const lastMinor = Number(end.minor ?? 0);
    if (lastMajor < firstMajor) return [];

    const span = lastMajor - firstMajor;
    if (span === 0n && lastMinor <= firstMinor) {
      return [{ major: firstMajor.toString(), minor: firstMinor }];
    }

    const positions = [];
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0.5 : i / (count - 1);
      if (span === 0n) {
        positions.push({ major: firstMajor.toString(), minor: firstMinor });
      } else {
        const scaled = BigInt(Math.round(Number(span) * t * 1000000));
        const major = firstMajor + (scaled / 1000000n);
        const minor = firstMinor + Math.round(Number(scaled % 1000000n) / 1000000 * (lastMinor - firstMinor));
        positions.push({ major: major.toString(), minor: Math.max(0, minor) });
      }
    }
    return positions;
  } catch {
    return [];
  }
}

/**
 * Convert a {major, minor} position to a 0..1 fraction of the [first, last]
 * trace bounds. Used for laying out thread lifetime bars and computing
 * pixel offsets along the horizontal axis.
 */
export function positionToFraction(pos, first, last) {
  if (!pos || !first?.major || !last?.major) return 0;
  try {
    const posVal = BigInt(pos.major) * 1000000n + BigInt(pos.minor ?? 0);
    const firstVal = BigInt(first.major) * 1000000n + BigInt(first.minor ?? 0);
    const lastVal = BigInt(last.major) * 1000000n + BigInt(last.minor ?? 0);
    const span = lastVal - firstVal;
    if (span <= 0n) return 0;
    const frac = Number((posVal - firstVal) * 10000n / span) / 10000;
    return Math.max(0, Math.min(1, frac));
  } catch {
    return 0;
  }
}

/**
 * Inverse of positionToFraction — turn a 0..1 fraction of a {start, end}
 * range back into the corresponding {major, minor} position. Clamps the
 * fraction to [0,1] and falls back to the range start on degenerate spans.
 */
export function posAtFraction(fullRange, fraction) {
  if (!fullRange?.start?.major || !fullRange?.end?.major) return null;
  try {
    const sm = BigInt(fullRange.start.major) * 1000000n + BigInt(fullRange.start.minor ?? 0);
    const em = BigInt(fullRange.end.major) * 1000000n + BigInt(fullRange.end.minor ?? 0);
    const span = em - sm;
    if (span <= 0n) return { major: fullRange.start.major, minor: fullRange.start.minor ?? 0 };
    const clamped = Math.max(0, Math.min(1, fraction));
    const v = sm + BigInt(Math.round(Number(span) * clamped));
    return { major: (v / 1000000n).toString(), minor: Number(v % 1000000n) };
  } catch {
    return null;
  }
}

/**
 * Build a flame graph tree from a list of stack frames (each array is a
 * single sample's callstack, caller-last). Frames at different offsets within
 * the same function are merged into a single node.
 *
 * Returns the same shape FlameGraphView uses today, so consumers can render
 * it identically.
 */
export function buildFlameTree(allFrames) {
  const root = { name: 'root', count: 0, children: new Map(), selfCount: 0, minAddr: null, maxAddr: null };
  root.count = allFrames.length;

  for (const frames of allFrames) {
    if (!frames || frames.length === 0) continue;
    const reversed = [...frames].reverse(); // root at bottom
    let node = root;
    for (const frame of reversed) {
      // Strip instruction offset from function name so frames at
      // different offsets within the same function merge into one node
      let name = frame.function || frame.instructionOffset || '?';
      if (typeof name === 'string') {
        const plusIdx = name.indexOf('+0x');
        if (plusIdx >= 0) name = name.substring(0, plusIdx);
      }
      if (!node.children.has(name)) {
        node.children.set(name, { name, count: 0, children: new Map(), selfCount: 0, minAddr: null, maxAddr: null });
      }
      const child = node.children.get(name);
      child.count++;
      if (frame.instructionOffset != null) {
        const addr = BigInt(frame.instructionOffset);
        if (child.minAddr == null || addr < BigInt(child.minAddr)) child.minAddr = '0x' + addr.toString(16);
        if (child.maxAddr == null || addr > BigInt(child.maxAddr)) child.maxAddr = '0x' + addr.toString(16);
      }
      node = child;
    }
    node.selfCount++;
  }

  return convertTree(root);
}

function convertTree(node) {
  const children = [...node.children.values()]
    .map(c => convertTree(c))
    .sort((a, b) => b.count - a.count);
  const selfCount = node.selfCount ?? node.count - children.reduce((s, c) => s + c.count, 0);
  return { name: node.name, count: node.count, selfCount, children, minAddr: node.minAddr, maxAddr: node.maxAddr };
}

export function treeDepth(node) {
  if (!node.children || node.children.length === 0) return 1;
  return 1 + Math.max(...node.children.map(c => treeDepth(c)));
}

/**
 * Build a position-aware flame tree. Each node carries the set of timeline
 * fractions of its descendant samples, so a renderer can lay the node out
 * at [min, max] * svgWidth on the x-axis (instead of count-proportional).
 *
 *   frames            — array of callstack frame arrays (caller-last)
 *   positionFractions — parallel array, one fraction (0..1) per sample.
 *                       Fractions describe where the sample falls along
 *                       the full thread lifetime; samples with the same
 *                       fraction represent a single timeline position.
 *
 * Returns a tree where each node has:
 *   { name, count, selfCount, children, minAddr, maxAddr,
 *     xStartFraction, xEndFraction, depth }
 * Children are sorted by xStartFraction ascending.
 */
export function buildPositionFlameTree(frames, positionFractions) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return {
      name: 'root', count: 0, selfCount: 0, children: [],
      xStartFraction: 0, xEndFraction: 0, depth: 0,
      minAddr: null, maxAddr: null,
    };
  }

  const root = {
    name: 'root',
    count: 0,
    selfCount: 0,
    childrenMap: new Map(),
    fractions: [],
    minAddr: null,
    maxAddr: null,
  };

  const n = Math.min(frames.length, positionFractions?.length ?? 0);
  for (let i = 0; i < n; i++) {
    const stack = frames[i];
    if (!stack || stack.length === 0) continue;
    const f = clamp01(positionFractions[i]);
    const reversed = [...stack].reverse();
    let node = root;
    for (const frame of reversed) {
      let name = frame.function || frame.instructionOffset || '?';
      if (typeof name === 'string') {
        const plusIdx = name.indexOf('+0x');
        if (plusIdx >= 0) name = name.substring(0, plusIdx);
      }
      if (!node.childrenMap.has(name)) {
        node.childrenMap.set(name, {
          name,
          count: 0,
          selfCount: 0,
          childrenMap: new Map(),
          fractions: [],
          minAddr: null,
          maxAddr: null,
        });
      }
      const child = node.childrenMap.get(name);
      child.count++;
      child.fractions.push(f);
      if (frame.instructionOffset != null) {
        const addr = BigInt(frame.instructionOffset);
        if (child.minAddr == null || addr < BigInt(child.minAddr)) child.minAddr = '0x' + addr.toString(16);
        if (child.maxAddr == null || addr > BigInt(child.maxAddr)) child.maxAddr = '0x' + addr.toString(16);
      }
      node = child;
    }
    node.selfCount++;
    node.fractions.push(f);
  }

  root.count = root.fractions.length;
  return finalizePositionNode(root, 0);
}

function clamp01(v) {
  if (typeof v !== 'number' || Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function finalizePositionNode(node, depth) {
  const children = [...node.childrenMap.values()].map(c => finalizePositionNode(c, depth + 1));
  for (const c of children) {
    if (c.minAddr != null && (node.minAddr == null || BigInt(c.minAddr) < BigInt(node.minAddr))) {
      node.minAddr = c.minAddr;
    }
    if (c.maxAddr != null && (node.maxAddr == null || BigInt(c.maxAddr) > BigInt(node.maxAddr))) {
      node.maxAddr = c.maxAddr;
    }
  }
  const fractions = node.fractions;
  let xStart = 0;
  let xEnd = 0;
  if (fractions.length > 0) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const f of fractions) {
      if (f < lo) lo = f;
      if (f > hi) hi = f;
    }
    xStart = lo;
    xEnd = hi;
  }
  children.sort((a, b) => a.xStartFraction - b.xStartFraction);
  return {
    name: node.name,
    count: node.count,
    selfCount: node.selfCount,
    children,
    xStartFraction: xStart,
    xEndFraction: xEnd,
    depth,
    minAddr: node.minAddr,
    maxAddr: node.maxAddr,
  };
}

/** Count levels that have at least one frame wide enough to render. */
export function compactDepth(node, totalWidth, totalCount, minBoxWidth = DEFAULT_MIN_BOX_WIDTH) {
  if (!node.children || node.children.length === 0) return 0;
  let maxChildDepth = 0;
  for (const child of node.children) {
    const childWidth = (child.count / totalCount) * totalWidth;
    if (childWidth < minBoxWidth) continue;
    maxChildDepth = Math.max(maxChildDepth, 1 + compactDepth(child, childWidth, child.count, minBoxWidth));
  }
  return maxChildDepth;
}

/**
 * Calm depth-ramp color. Returns `hsl(h, s%, l%)` interpolated between a
 * deep teal-green (root / outermost caller) and a warm amber (leaf /
 * innermost frame). One continuous gradient across the tree — no hash
 * noise, no per-depth hue shift that creates adjacent-near-identical
 * bands. The visual rhythm is "cool ancestor, warm leaf" — the classic
 * flame-graph convention, but using TimeLens's dark-green palette.
 *
 * `depth` is the row index (0 = synthetic root, 1 = outermost caller,
 * increasing toward the leaf). `maxDepth` is the maximum depth actually
 * drawn. The synthetic-root slot at depth=0 always lands on the
 * deepest teal — this gives the bottom-most rendered row (depth=1) a
 * very-slightly-warmer teal that's still clearly cool, anchoring the
 * tree visually.
 *
 * The ramp is hand-tuned HSL stops. Values are deliberately muted
 * (saturation ≤ 60%, lightness ≤ 75%) so adjacent rows never clash and
 * the whole tree reads as one calm gradient.
 */
export function colorAtDepth(depth, maxDepth) {
  // Stops (depth → HSL). `t` is normalized depth (0..1).
  // depth=0, t=0   → deep teal-green (cool ancestor)
  // depth=N, t=1   → warm amber (leaf frame)
  // Both endpoints chosen to sit comfortably on the #0d1810 canvas.
  const t = maxDepth > 0 ? Math.max(0, Math.min(1, depth / maxDepth)) : 0;
  // HSL stops — hand-tuned for the dark-green TimeLens theme.
  const stops = [
    { t: 0.00, h: 145, s: 28, l: 30 },  // #2f5942-ish deep teal
    { t: 0.40, h: 100, s: 32, l: 42 },  // #4e7a3f-ish forest
    { t: 0.70, h:  68, s: 45, l: 52 },  // #93a557-ish lime
    { t: 1.00, h:  40, s: 75, l: 62 },  // #f0c060-ish amber
  ];
  // Find the bracketing stops and lerp.
  let lo = stops[0], hi = stops[stops.length - 1];
  for (let i = 0; i < stops.length - 1; i++) {
    if (t >= stops[i].t && t <= stops[i + 1].t) {
      lo = stops[i]; hi = stops[i + 1];
      break;
    }
  }
  const span = hi.t - lo.t;
  const k = span > 0 ? (t - lo.t) / span : 0;
  const h = lo.h + (hi.h - lo.h) * k;
  const s = lo.s + (hi.s - lo.s) * k;
  const l = lo.l + (hi.l - lo.l) * k;
  return `hsl(${h.toFixed(1)},${s.toFixed(1)}%,${l.toFixed(1)}%)`;
}

/**
 * Stroke color paired with `colorAtDepth`. 0.5 px lighter shade of the
 * fill, gives adjacent rects a subtle separator without the harsh dark
 * stroke of the previous scheme. Hover-only — the static stroke is
 * always this soft contrast color.
 */
export function strokeAtDepth(depth, maxDepth) {
  const t = maxDepth > 0 ? Math.max(0, Math.min(1, depth / maxDepth)) : 0;
  // Slightly lighter than the fill — bump lightness by ~8%, lower
  // saturation slightly so the stroke reads as a soft highlight rather
  // than a sharp outline.
  const stops = [
    { t: 0.00, h: 145, s: 22, l: 38 },
    { t: 0.40, h: 100, s: 26, l: 50 },
    { t: 0.70, h:  68, s: 38, l: 60 },
    { t: 1.00, h:  40, s: 65, l: 70 },
  ];
  let lo = stops[0], hi = stops[stops.length - 1];
  for (let i = 0; i < stops.length - 1; i++) {
    if (t >= stops[i].t && t <= stops[i + 1].t) {
      lo = stops[i]; hi = stops[i + 1];
      break;
    }
  }
  const span = hi.t - lo.t;
  const k = span > 0 ? (t - lo.t) / span : 0;
  const h = lo.h + (hi.h - lo.h) * k;
  const s = lo.s + (hi.s - lo.s) * k;
  const l = lo.l + (hi.l - lo.l) * k;
  return `hsl(${h.toFixed(1)},${s.toFixed(1)}%,${l.toFixed(1)}%)`;
}

/**
 * Back-compat shim. The old `colorForName(name, intensity, depthShift)`
 * signature is still used by `FlameGraphView` (multi-thread). Forward
 * to the new depth-ramp using a hash-derived `depth` so the multi-thread
 * view still gets per-name color variation. New position-based callers
 * should use `colorAtDepth(depth, maxDepth)` directly.
 */
export function colorForName(name, _intensity = null, _depthShift = 0) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
    hash = hash & hash;
  }
  // Map hash to a synthetic depth in [0, 12] for the multi-thread view.
  // Caps at 12 so the gradient stays smooth (no extreme amber on hot frames).
  const syntheticDepth = Math.abs(hash) % 13;
  return colorAtDepth(syntheticDepth, 12);
}

/**
 * Back-compat shim for `computeIntensityByName`. The position-flame
 * renderer no longer calls it (coloring is depth-only). Multi-thread
 * `FlameGraphView` doesn't call it either. Returning null lets existing
 * callers' `?.get(...) ?? null` chains no-op cleanly.
 */
export function computeIntensityByName(_node) {
  return null;
}

/**
 * Recursively render a flame tree into an SVG. The root fills the entire
 * [xOffset, xOffset+width] range; callees lay out proportionally to their
 * share of the parent's count.
 *
 *   svg        — an existing SVG element (groups will be appended)
 *   node       — root of the tree (typically the result of buildFlameTree)
 *   xOffset    — left edge of the visible window in viewBox pixels
 *   width      — total viewBox width of the visible window
 *   totalCount — node.count at the root, used for percentage labels
 *   svgHeight  — total height of the SVG viewBox
 *   options    — { rowHeight, fontSize, minBoxWidth, maxDepth, levelOffset, renderText }
 */
export function renderFlameRow(svg, node, xOffset, width, totalCount, svgHeight, options = {}) {
  const {
    rowHeight = DEFAULT_ROW_HEIGHT,
    fontSize = DEFAULT_FONT_SIZE,
    minBoxWidth = DEFAULT_MIN_BOX_WIDTH,
    maxDepth = null,
    levelOffset = 0,
    renderText = true,
  } = options;

  const treeDepthMax = maxDepth ?? treeDepth(node);
  renderFlameNode(svg, node, 0, xOffset, width, totalCount, svgHeight, treeDepthMax, {
    rowHeight, fontSize, minBoxWidth, levelOffset, renderText,
  });
}

function renderFlameNode(svg, node, depth, xOffset, width, totalCount, svgHeight, maxDepth, opts) {
  const { rowHeight, fontSize, minBoxWidth, levelOffset, renderText } = opts;
  const adjustedDepth = depth - levelOffset;
  const y = (maxDepth - adjustedDepth) * rowHeight;
  const pct = totalCount > 0 ? ((node.count / totalCount) * 100).toFixed(1) : '0';

  if (node.name !== 'root' && width >= minBoxWidth && adjustedDepth >= 1 && adjustedDepth <= maxDepth) {
    const g = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'fg-frame');
    g.dataset.name = node.name;
    g.dataset.count = String(node.count);
    g.dataset.pct = pct;
    if (node.minAddr) g.dataset.minAddr = node.minAddr;
    if (node.maxAddr) g.dataset.maxAddr = node.maxAddr;

    const rect = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', String(xOffset));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(Math.max(0, width - 0.5)));
    rect.setAttribute('height', String(rowHeight - 1));
    rect.setAttribute('fill', colorForName(node.name));
    rect.setAttribute('stroke', '#1a1a2e');
    rect.setAttribute('stroke-width', '0.3');
    svg.appendChild(g);
    g.appendChild(rect);

    if (renderText && width > 30) {
      const displayName = width > 60 ? node.name : (node.name.split('!').pop() || node.name);
      const textPadding = 4;
      const charWidth = 5.5;
      const maxChars = Math.max(1, Math.floor((width - textPadding) / charWidth));
      const truncated = displayName.length > maxChars
        ? displayName.substring(0, maxChars - 1) + '\u2026'
        : displayName;

      const text = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'text');
      text.setAttribute('x', String(xOffset + 2));
      text.setAttribute('y', String(y + rowHeight / 2 + 3));
      text.setAttribute('fill', '#fff');
      text.setAttribute('font-size', String(fontSize));
      text.setAttribute('font-family', 'Consolas, monospace');
      text.textContent = truncated;
      g.appendChild(text);
    }
  }

  if (node.children && node.children.length > 0 && depth < maxDepth + levelOffset) {
    let cx = xOffset;
    for (const child of node.children) {
      const childWidth = node.count > 0 ? (child.count / node.count) * width : 0;
      renderFlameNode(svg, child, depth + 1, cx, Math.max(0, childWidth), totalCount, svgHeight, maxDepth, opts);
      cx += childWidth;
    }
  }
}

/**
 * Position-based renderer. Each node carries its own xStartFraction/xEndFraction
 * (set by buildPositionFlameTree) and is placed at
 * [xStartFraction * svgWidth, xEndFraction * svgWidth] on the x-axis.
 * Children are NOT count-proportional; they keep their own position-derived
 * x range, so a node can have a wide rect with a narrow child inside it
 * (the child occupies the slice of the lifetime where it was actually sampled).
 *
 * Vertical: the root sits at the BOTTOM of the SVG (depth 1 — the first
 * rendered level, just below the unrendered synthetic root at depth 0 — →
 * y = svgHeight - rowHeight; depth d → y = svgHeight - d * rowHeight).
 * The synthetic root reserves a row of vertical space but is never drawn,
 * so pinning the rendered rows against `svgHeight` keeps the bottom-most
 * frame flush with the canvas edge. When the tree is deeper than what
 * fits in svgHeight, `maxDepthBand` caps emission and rows above the
 * band become hidden placeholders.
 *
 * Coloring is a single calm depth-ramp (deep teal at root → warm amber
 * at leaves), produced by `colorAtDepth(depth, maxDepth)` in this file.
 * No per-name hashing, no heat overlay, no per-row hue shift — adjacent
 * rows differ by a small smooth step instead of by random hue jumps.
 *
 *   svg        — existing SVG element (groups will be appended)
 *   node       — root of the tree (from buildPositionFlameTree)
 *   svgWidth   — total width of the SVG viewBox
 *   svgHeight  — total height of the SVG viewBox
 *   options    — { rowHeight, fontSize, minBoxWidth, maxDepth, renderText }
 */
export function renderPositionFlameRow(svg, node, svgWidth, svgHeight, options = {}) {
  const {
    rowHeight = DEFAULT_ROW_HEIGHT,
    fontSize = DEFAULT_FONT_SIZE,
    minBoxWidth = DEFAULT_MIN_BOX_WIDTH,
    maxDepth = null,
    totalCount = null,
    renderText = true,
    // Visibility pre-pass: skip emitting <g> for nodes whose on-screen
    // width would be below minScreenPx. svgWidth here equals the SVG
    // attribute width (== hostWidth). 1 svg-unit = (svgWidth/vbW) screen-px,
    // so we use `svgWidth / vbW` as the screen-px multiplier. Callers that
    // don't track viewBox pass vbW = svgWidth (scale 1 — the default).
    minScreenPx = 0,
    vbW = svgWidth,
    // Vertical slicing: only emit rows with depth in [minDepth, maxDepth].
    // Out-of-band rows get a hidden <g> placeholder so click/hover context
    // on still-rendered rows is preserved.
    minDepth = 0,
    maxDepthBand = null,
  } = options;

  const computedDepth = (() => {
    let d = 0;
    const walk = (n, cur) => {
      if (cur > d) d = cur;
      for (const c of n.children) walk(c, cur + 1);
    };
    walk(node, 0);
    return d;
  })();
  const treeDepthMax = maxDepth ?? computedDepth;
  const total = totalCount ?? node.count ?? 1;
  // Screen-px multiplier: at the current viewBox, 1 svg-unit = svgWidth/vbW.
  const screenPxPerUnit = svgWidth / Math.max(1, vbW);

  renderPositionFlameNode(svg, node, 0, svgWidth, svgHeight, treeDepthMax, total, {
    rowHeight, fontSize, minBoxWidth, renderText,
    minScreenPx, screenPxPerUnit,
    minDepth, maxDepthBand,
  });
}

function renderPositionFlameNode(svg, node, depth, svgWidth, svgHeight, maxDepth, totalCount, opts, parentRange = null) {
  const { rowHeight, fontSize, minBoxWidth, renderText,
          minScreenPx, screenPxPerUnit, minDepth, maxDepthBand } = opts;
  // Pin the bottom-most rendered row (depth=1, the first real row after the
  // synthetic root at depth=0 which is never rendered) to y = svgHeight -
  // rowHeight so the outermost caller sits flush against the bottom of the
  // SVG. Previously this was `(depth + 1)` which left a one-row-tall empty
  // strip below the bottom-most visible frame — the user reported "the
  // bottom level is not visible" because the synthetic-root slot at depth=0
  // took up a row of vertical space inside the SVG but emitted no rect.
  const y = svgHeight - depth * rowHeight;

  // Visibility pre-pass: compute the rect's on-screen width BEFORE deciding
  // whether to emit a <g>. positionW × screenPxPerUnit = screen-px width.
  // If that's below minScreenPx AND the rect's parent range is also out of
  // view, skip the emit but still recurse — a wide descendant can be wider
  // than its parent's visible slice (merged rectangles bridge gaps).
  const computeRange = () => {
    if (node.name === 'root' || depth < 0 || depth > maxDepth) return null;
    const positionW = (node.xEndFraction - node.xStartFraction) * svgWidth;
    let x = node.xStartFraction * svgWidth;
    let w = positionW;
    if (w < minBoxWidth) {
      const center = (node.xStartFraction + node.xEndFraction) / 2;
      x = center * svgWidth - minBoxWidth / 2;
      w = minBoxWidth;
    }
    if (parentRange) {
      const [pStart, pEnd] = parentRange;
      if (x < pStart) { w -= (pStart - x); x = pStart; }
      if (x + w > pEnd) w = pEnd - x;
    }
    if (x + w > svgWidth) w = svgWidth - x;
    if (x < 0) { w += x; x = 0; }
    if (w <= 0) return null;
    return [x, x + w];
  };

  const myRange = computeRange();

  // Vertical slicing: emit a hidden placeholder for out-of-band rows so the
  // tree's HTML structure (used by label overlay hit-tests) stays intact.
  const inBand = (depth >= minDepth) && (maxDepthBand == null || depth <= maxDepthBand);

  if (myRange && inBand) {
    const [x, xEnd] = myRange;
    const w = xEnd - x;
    // Visibility pre-pass: when minScreenPx > 0 and the rect would render
    // below that floor on screen, skip the <g> emission entirely. We still
    // recurse into children (a wide descendant inside an invisible parent
    // can have its own visible slice — merged rectangles bridge gaps).
    const screenW = w * screenPxPerUnit;
    if (minScreenPx > 0 && screenW < minScreenPx) {
      // Recurse but skip emission.
      if (node.children && node.children.length > 0 && depth < maxDepth) {
        const rangeForChildren = myRange ?? parentRange;
        for (const child of node.children) {
          renderPositionFlameNode(svg, child, depth + 1, svgWidth, svgHeight, maxDepth, totalCount, opts, rangeForChildren);
        }
      }
      return;
    }
    const pct = totalCount > 0 ? ((node.count / totalCount) * 100).toFixed(1) : '0';
    // Calm depth-ramp coloring: the fill is interpolated between deep
    // teal (depth=0, outermost) and warm amber (depth=maxDepth, leaf).
    // No name hashing, no heat overlay. Adjacent rows differ by a small
    // smooth step so the whole tree reads as one continuous gradient.
    const fill = colorAtDepth(depth, maxDepth);

    const g = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'fg-frame');
    g.dataset.name = node.name;
    g.dataset.count = String(node.count);
    g.dataset.pct = pct;
    g.dataset.startFrac = String(node.xStartFraction);
    g.dataset.endFrac = String(node.xEndFraction);
    if (node.minAddr) g.dataset.minAddr = node.minAddr;
    if (node.maxAddr) g.dataset.maxAddr = node.maxAddr;

    const rect = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    // Rects use the full w / rowHeight (no insets). Adjacent bars touch on
    // the edge and the soft stroke provides the visual separator. Keeping
    // dimensions exact lets HTML label overlays match rect bounds without
    // per-pixel coordinate math.
    rect.setAttribute('width', String(Math.max(0, w)));
    rect.setAttribute('height', String(rowHeight));
    rect.setAttribute('fill', fill);
    // Soft stroke — same hue family, slightly lighter. The 0.5 px width
    // is enough to separate adjacent rects without a hard outline.
    rect.setAttribute('stroke', strokeAtDepth(depth, maxDepth));
    rect.setAttribute('stroke-width', '0.5');
    svg.appendChild(g);
    g.appendChild(rect);

    // Always emit a label child. The text content / position are filled in
    // (and re-filled on every viewBox change) by the consumer's per-rect
    // visible-width pass. Keeping the element in the DOM means the viewBox
    // pass can mutate it cheaply without creating/destroying nodes.
    if (renderText) {
      const text = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'text');
      text.setAttribute('class', 'fg-frame-label');
      text.setAttribute('x', String(x + 2));
      text.setAttribute('y', String(y + rowHeight / 2 + 3));
      text.setAttribute('fill', '#fff');
      text.setAttribute('font-size', String(fontSize));
      text.setAttribute('font-family', 'Consolas, monospace');
      text.textContent = '';
      g.appendChild(text);
    }
  }

  if (myRange && !inBand) {
    // Out-of-band row: emit a hidden <g> placeholder so the label overlay
    // (which is keyed on g.fg-frame) keeps a 1:1 mapping and the parent's
    // data attributes are preserved for hover/click on still-rendered rows.
    const [x, xEnd] = myRange;
    const w = xEnd - x;
    const pct = totalCount > 0 ? ((node.count / totalCount) * 100).toFixed(1) : '0';
    const g = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'fg-frame fg-frame-virtualized');
    g.setAttribute('display', 'none');
    g.dataset.name = node.name;
    g.dataset.count = String(node.count);
    g.dataset.pct = pct;
    g.dataset.startFrac = String(node.xStartFraction);
    g.dataset.endFrac = String(node.xEndFraction);
    if (node.minAddr) g.dataset.minAddr = node.minAddr;
    if (node.maxAddr) g.dataset.maxAddr = node.maxAddr;
    const rect = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(Math.max(0, w)));
    rect.setAttribute('height', String(rowHeight));
    rect.setAttribute('fill', colorAtDepth(depth, maxDepth));
    rect.setAttribute('stroke', strokeAtDepth(depth, maxDepth));
    rect.setAttribute('stroke-width', '0.5');
    svg.appendChild(g);
    g.appendChild(rect);
  }

  if (node.children && node.children.length > 0 && depth < maxDepth) {
    // Pass the current node's resolved interval down as the parent range
    // for children. If the current node did not render a rect, propagate
    // the inherited parent range so the constraint is still enforced.
    const rangeForChildren = myRange ?? parentRange;
    for (const child of node.children) {
      renderPositionFlameNode(svg, child, depth + 1, svgWidth, svgHeight, maxDepth, totalCount, opts, rangeForChildren);
    }
  }
}

/**
 * Auto-compress rowHeight so a tree of the given depth fits in availableHeight,
 * while never going below `minRowHeight`. Used by callers that want the
 * bottom row pinned to the bottom of the SVG even when the tree is very deep.
 */
export function fitRowHeight(availableHeight, treeDepth, defaultRowHeight, minRowHeight = 6) {
  if (treeDepth <= 0) return defaultRowHeight;
  const needed = (treeDepth + 1) * defaultRowHeight;
  if (needed <= availableHeight) return defaultRowHeight;
  return Math.max(minRowHeight, Math.floor(availableHeight / (treeDepth + 1)));
}