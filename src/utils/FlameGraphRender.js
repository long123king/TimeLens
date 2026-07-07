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

export function colorForName(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
    hash = hash & hash;
  }
  const h = Math.abs(hash) % 360;
  const s = 50 + (Math.abs(hash) % 30);
  const l = 30 + (Math.abs(hash >> 8) % 25);
  return `hsl(${h},${s}%,${l}%)`;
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
 * Vertical: the root sits at the BOTTOM of the SVG (depth 0 -> y = svgHeight - rowHeight,
 * depth d -> y = svgHeight - (d+1) * rowHeight). When the tree is deeper than
 * what fits in svgHeight, rowHeight is auto-compressed (passed in via options)
 * so the bottom row stays glued to the bottom.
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

  renderPositionFlameNode(svg, node, 0, svgWidth, svgHeight, treeDepthMax, total, {
    rowHeight, fontSize, minBoxWidth, renderText,
  });
}

function renderPositionFlameNode(svg, node, depth, svgWidth, svgHeight, maxDepth, totalCount, opts, parentRange = null) {
  const { rowHeight, fontSize, minBoxWidth, renderText } = opts;
  const y = svgHeight - (depth + 1) * rowHeight;

  // Compute the resolved rect interval (in svgWidth units) for the current
  // node, applying the same minBoxWidth + viewBox-edge clamps that the
  // rect render uses. Returns null if the node does not render a rect
  // (root, out-of-range depth, or width clamped to 0).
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

  if (myRange) {
    const [x, xEnd] = myRange;
    const w = xEnd - x;
    const pct = totalCount > 0 ? ((node.count / totalCount) * 100).toFixed(1) : '0';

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
    // the edge and the 0.3px dark stroke provides the visual separator.
    // Keeping dimensions exact lets HTML label overlays match rect bounds
    // without per-pixel coordinate math.
    rect.setAttribute('width', String(Math.max(0, w)));
    rect.setAttribute('height', String(rowHeight));
    rect.setAttribute('fill', colorForName(node.name));
    rect.setAttribute('stroke', '#1a1a2e');
    rect.setAttribute('stroke-width', '0.3');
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