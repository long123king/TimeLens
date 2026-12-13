/**
 * HomeRightDock — Right-dock panels for the Home tab.
 *
 * Two stacked dock panels under `#connection-panel`:
 *   1. Modules panel  — d3-hierarchy treemap mirroring `#timeline-modules` data
 *   2. Thread Detail  — selected thread summary (TID, symbol, lifetime, etc.)
 *
 * Visibility is controlled by App.js via `setActive(boolean)`.
 * Click handlers (module jump, thread pick) flow through App.js callbacks.
 */

import { treemap, treemapSquarify, hierarchy } from 'd3-hierarchy';

const MODULE_COLORS = [
  '#4ec9b0', '#dcdcaa', '#9cdcfe', '#ce9178', '#c586c0',
  '#4fc1ff', '#b5cea8', '#f44747',
];

import { escapeHtml } from '../utils/Formatters.js';

export default class HomeRightDock {
  constructor(modulesContainer, threadContainer) {
    this._modsEl = modulesContainer;
    this._threadEl = threadContainer;
    this._active = false;

    this._modules = [];
    this._threads = [];
    this._activeThreadId = null;
    this._threadLifetimes = new Map(); // tid → { start: {major,minor}, end: {major,minor} }
    this._traceBounds = null;          // { first, last }

    // Callbacks set by App.js
    this.onModuleClick = null;     // (mod) => void   — module tile click → memory layout
    this.onThreadClick = null;     // (tid) => void   — select another thread from the list

    if (this._modsEl) {
      this._modsEl.classList.add('hrd-modules-panel');
      this._modsEl.innerHTML = [
        '<div class="panel-title">Modules</div>',
        '<div class="hrd-modules-meta" id="hrd-modules-meta"></div>',
        '<div class="hrd-modules-bars" id="hrd-modules-bars">',
        '  <div class="hm-module-bars-empty">No modules loaded</div>',
        '</div>',
      ].join('');
    }

    if (this._threadEl) {
      this._threadEl.classList.add('hrd-thread-panel');
      this._threadEl.innerHTML = [
        '<div class="panel-title">Thread Detail</div>',
        '<div class="hrd-thread-head">',
        '  <span class="hrd-thread-tid" id="hrd-thread-tid">—</span>',
        '  <span class="hrd-thread-sym" id="hrd-thread-sym">no thread</span>',
        '</div>',
        '<div class="hrd-thread-rows" id="hrd-thread-rows"></div>',
        '<div class="hrd-thread-list-head">',
        '  <span>All threads</span>',
        '  <span class="hrd-thread-list-count" id="hrd-thread-list-count"></span>',
        '</div>',
        '<div class="hrd-thread-list" id="hrd-thread-list"></div>',
      ].join('');
    }

    this._cacheEls();
    this._renderThreadDetail();
    this._renderThreadList();
  }

  // --- public API ---

  setActive(active) {
    this._active = !!active;
    // Visibility is owned by CSS via [data-active-tab] selectors —
    // JS only owns the in-panel rendering triggers.
    if (this._active) {
      // Re-flow the treemap in case container size changed while hidden.
      this._layoutMosaic();
    }
  }

  setModules(modules) {
    this._modules = modules ?? [];
    this._renderModules();
  }

  setThreads(threads) {
    this._threads = threads ?? [];
    this._renderThreadDetail();
    this._renderThreadList();
  }

  setActiveThreadId(threadId) {
    this._activeThreadId = threadId ?? null;
    this._renderThreadDetail();
    this._renderThreadList();
  }

  setThreadLifetimes(lifetimesMap) {
    this._threadLifetimes = lifetimesMap ?? new Map();
    this._renderThreadDetail();
  }

  setTraceBounds(bounds) {
    this._traceBounds = bounds ?? null;
    this._renderThreadDetail();
  }

  // --- modules panel ---

  _cacheEls() {
    if (this._modsEl) {
      this._modsMetaEl = this._modsEl.querySelector('#hrd-modules-meta');
      this._modsBarsEl = this._modsEl.querySelector('#hrd-modules-bars');
    }
    if (this._threadEl) {
      this._threadTidEl    = this._threadEl.querySelector('#hrd-thread-tid');
      this._threadSymEl    = this._threadEl.querySelector('#hrd-thread-sym');
      this._threadRowsEl   = this._threadEl.querySelector('#hrd-thread-rows');
      this._threadListEl   = this._threadEl.querySelector('#hrd-thread-list');
      this._threadCountEl  = this._threadEl.querySelector('#hrd-thread-list-count');
    }
  }

  _renderModules() {
    if (!this._modsEl || !this._modsBarsEl) return;
    const modules = this._modules;

    if (!modules.length) {
      this._modsBarsEl.innerHTML = '<div class="hm-module-bars-empty">No modules loaded</div>';
      if (this._modsMetaEl) this._modsMetaEl.textContent = '';
      return;
    }

    if (this._modsMetaEl) {
      const main = modules.find(m => m.isMain);
      const totalMB = modules.reduce((sum, m) => sum + (m.imageSize || 0), 0) / 1024 / 1024;
      this._modsMetaEl.textContent =
        `${modules.length} loaded · ${totalMB.toFixed(1)} MB` +
        (main ? ` · main: ${main.name || main.path || '?'}` : '');
    }

    const sorted = [...modules].sort((a, b) => {
      if (a.isMain) return 1;
      if (b.isMain) return -1;
      return (b.imageSize || 0) - (a.imageSize || 0);
    });

    this._modsBarsEl.innerHTML = sorted.map((m, i) => {
      const rawName = m.name || m.path || '?';
      const safeName = this._esc(rawName).trim();
      const initial = safeName.charAt(0).toUpperCase() || '?';
      const rest = safeName.slice(1);
      const sizeText = m.imageSize ? `${(m.imageSize / 1024 / 1024).toFixed(1)} MB` : '';
      return `<span class="hm-module-bar-wrap">
        <button class="hm-module-bar">
          <span class="hm-module-bar-label">
            <span class="hm-label-initial">${initial}</span><span class="hm-label-rest">${rest}</span>
          </span>
          <span class="hm-module-bar-size">${sizeText || '?'}</span>
          <svg class="hm-label-initial-svg" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
            <text x="50" y="50" text-anchor="middle" dominant-baseline="central">${initial}</text>
          </svg>
        </button>
      </span>`;
    }).join('');

    this._layoutMosaic();

    // Wire clicks → App.js callback
    if (this.onModuleClick) {
      this._modsBarsEl.querySelectorAll('.hm-module-bar').forEach(btn => {
        btn.addEventListener('click', () => {
          const wrap = btn.closest('.hm-module-bar-wrap');
          const idx = Array.prototype.indexOf.call(this._modsBarsEl.children, wrap);
          const m = sorted[idx];
          if (m) this.onModuleClick(m);
        });
      });
    }
  }

  _layoutMosaic() {
    if (!this._modsBarsEl) return;
    const sorted = [...this._modules].sort((a, b) => {
      if (a.isMain) return 1;
      if (b.isMain) return -1;
      return (b.imageSize || 0) - (a.imageSize || 0);
    });
    if (!sorted.length) return;

    const rect = this._modsBarsEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      requestAnimationFrame(() => this._layoutMosaic());
      return;
    }

    const colorById = {};
    const data = {
      children: sorted.map((m, i) => {
        const id = m.id ?? m.baseAddress ?? i;
        if (!colorById[id]) {
          colorById[id] = MODULE_COLORS[Object.keys(colorById).length % MODULE_COLORS.length];
        }
        const addr = m.baseAddress != null ? '0x' + BigInt(m.baseAddress).toString(16).toUpperCase() : '';
        const sizeText = m.imageSize ? `${(m.imageSize / 1024 / 1024).toFixed(1)} MB` : '';
        return {
          name: m.name || m.path || '?',
          value: m.imageSize || 1,
          color: colorById[id],
          isMain: !!m.isMain,
          index: i,
          addr,
          sizeText,
          path: m.path || '',
        };
      }),
    };

    const root = hierarchy(data).sum(d => d.value).sort((a, b) => b.value - a.value);
    const layout = treemap()
      .tile(treemapSquarify)
      .size([rect.width, rect.height])
      .padding(1)
      .round(true);
    layout(root);

    root.leaves().forEach(leaf => {
      const wrap = this._modsBarsEl.children[leaf.data.index];
      if (!wrap) return;
      const w = leaf.x1 - leaf.x0;
      const h = leaf.y1 - leaf.y0;
      wrap.style.left = leaf.x0 + 'px';
      wrap.style.top = leaf.y0 + 'px';
      wrap.style.width = w + 'px';
      wrap.style.height = h + 'px';
      const sizeMetric = Math.sqrt(w * h);
      const labelFs = Math.max(8, Math.min(18, Math.floor(sizeMetric / 3.5)));
      const sizeFs = Math.max(6, Math.min(13, Math.floor(sizeMetric / 5)));
      const initialFs = Math.max(14, Math.min(26, Math.floor(sizeMetric / 2.5)));
      wrap.style.setProperty('--tile-fs-label', labelFs + 'px');
      wrap.style.setProperty('--tile-fs-size', sizeFs + 'px');
      wrap.style.setProperty('--tile-fs-initial', initialFs + 'px');

      const btn = wrap.querySelector('.hm-module-bar');
      if (!btn) return;
      btn.style.background = leaf.data.color;
      btn.style.width = '100%';
      btn.style.height = '100%';
      if (!leaf.data.isMain) {
        btn.style.border = '1px solid rgba(255,255,255,0.08)';
      }
      if (leaf.data.isMain) btn.classList.add('hm-module-bar-main');
    });
  }

  // --- thread detail panel ---

  _renderThreadDetail() {
    if (!this._threadEl) return;
    const threads = this._threads;
    if (!threads.length) {
      if (this._threadTidEl) this._threadTidEl.textContent = '—';
      if (this._threadSymEl) this._threadSymEl.textContent = 'no threads';
      if (this._threadRowsEl) this._threadRowsEl.innerHTML = '';
      return;
    }

    const active = threads.find(t => t.threadId === this._activeThreadId) ?? threads[0];
    if (this._threadTidEl) this._threadTidEl.textContent = active?.threadId != null ? `TID ${active.threadId}` : '—';
    if (this._threadSymEl) {
      const sym = active?.procSymbol?.name ? active.procSymbol.name.split('!').pop() : '—';
      this._threadSymEl.textContent = sym || '—';
    }

    const lt = this._threadLifetimes.get(active?.threadId);
    const rows = [];

    rows.push({ label: 'Thread ID', value: active?.threadId != null ? String(active.threadId) : '—' });
    rows.push({
      label: 'Module',
      value: active?.procSymbol?.module ?? active?.procSymbol?.name?.split('!')[0] ?? '—',
    });
    rows.push({
      label: 'Symbol',
      value: active?.procSymbol?.name ? active.procSymbol.name.split('!').pop() : '—',
    });
    if (lt?.start && lt?.end && this._traceBounds?.first && this._traceBounds?.last) {
      rows.push({ label: 'Lifetime', value: `${this._frac(lt.start)} → ${this._frac(lt.end)}` });
      rows.push({ label: 'Span', value: this._spanPct(lt.start, lt.end) + '%' });
    } else if (lt?.start || lt?.end) {
      rows.push({
        label: 'Lifetime',
        value: `${this._posStr(lt.start)} → ${this._posStr(lt.end)}`,
      });
    } else {
      rows.push({ label: 'Lifetime', value: '—' });
    }
    rows.push({
      label: 'Trace',
      value: this._traceBounds ? `${this._posStr(this._traceBounds.first)} → ${this._posStr(this._traceBounds.last)}` : '—',
    });

    if (this._threadRowsEl) {
      this._threadRowsEl.innerHTML = rows.map(r =>
        `<div class="hrd-row"><span class="hrd-row-label">${this._esc(r.label)}</span><span class="hrd-row-value">${this._esc(r.value)}</span></div>`
      ).join('');
    }
  }

  _renderThreadList() {
    if (!this._threadEl || !this._threadListEl) return;
    const threads = this._threads;
    if (this._threadCountEl) {
      this._threadCountEl.textContent = threads.length ? `${threads.length}` : '';
    }
    if (!threads.length) {
      this._threadListEl.innerHTML = '<div class="hrd-thread-empty">No threads loaded</div>';
      return;
    }

    this._threadListEl.innerHTML = threads.map(t => {
      const id = t.threadId;
      const sym = t.procSymbol?.name ? this._esc(t.procSymbol.name).split('!').pop() : '—';
      const active = id === this._activeThreadId;
      return `<button class="hrd-thread-row${active ? ' hrd-thread-row-active' : ''}" data-tid="${id}">
        <span class="hrd-thread-row-tid">TID ${id}</span>
        <span class="hrd-thread-row-sym">${sym}</span>
      </button>`;
    }).join('');

    if (this.onThreadClick) {
      this._threadListEl.querySelectorAll('.hrd-thread-row').forEach(btn => {
        btn.addEventListener('click', () => {
          const tid = Number(btn.dataset.tid);
          if (Number.isFinite(tid)) this.onThreadClick(tid);
        });
      });
    }
  }

  // --- helpers ---

  _posStr(pos) {
    if (!pos) return '—';
    try {
      const major = BigInt(pos.major ?? '0').toString(16).toUpperCase();
      const minor = Number(pos.minor ?? 0).toString(16).toUpperCase();
      return `${major}:${minor}`;
    } catch {
      return '—';
    }
  }

  _frac(pos) {
    if (!pos || !this._traceBounds?.first || !this._traceBounds?.last) return '—';
    try {
      const v = BigInt(pos.major ?? '0') * 1000000n + BigInt(pos.minor ?? 0);
      const f = BigInt(this._traceBounds.first.major ?? '0') * 1000000n + BigInt(this._traceBounds.first.minor ?? 0);
      const l = BigInt(this._traceBounds.last.major  ?? '0') * 1000000n + BigInt(this._traceBounds.last.minor  ?? 0);
      const span = l - f;
      if (span <= 0n) return '—';
      return ((Number(v - f) / Number(span)) * 100).toFixed(2) + '%';
    } catch {
      return '—';
    }
  }

  _spanPct(start, end) {
    if (!start || !end || !this._traceBounds?.first || !this._traceBounds?.last) return '—';
    try {
      const s = BigInt(start.major ?? '0') * 1000000n + BigInt(start.minor ?? 0);
      const e = BigInt(end.major   ?? '0') * 1000000n + BigInt(end.minor   ?? 0);
      const f = BigInt(this._traceBounds.first.major ?? '0') * 1000000n + BigInt(this._traceBounds.first.minor ?? 0);
      const l = BigInt(this._traceBounds.last.major  ?? '0') * 1000000n + BigInt(this._traceBounds.last.minor  ?? 0);
      const span = l - f;
      if (span <= 0n) return '—';
      return (((Number(e - s) / Number(span))) * 100).toFixed(2);
    } catch {
      return '—';
    }
  }

  _esc(value) {
    return escapeHtml(value);
  }
}