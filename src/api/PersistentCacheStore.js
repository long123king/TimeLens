/**
 * PersistentCacheStore — multi-tier wrapper for ApiClient response caching.
 *
 * Tier 1 (preferred, browsers with IDB): IndexedDB — large quota, async,
 *   persists across browser sessions. Unavailable in Safari private
 *   mode and some locked-down enterprise policies.
 * Tier 2 (fallback, Safari private mode etc.): localStorage with gzip
 *   compression via the CompressionStream API. localStorage has a ~5MB
 *   origin-wide quota; JSON-encoded responses for this app easily
 *   exceed that uncompressed. CompressionStream is supported in Safari
 *   16.4+ (Sept 2022) and all current Chrome/Firefox/Edge. On browsers
 *   without CompressionStream we fall back to uncompressed storage with
 *   a much smaller cap.
 * Tier 3 (last resort): none — caller falls back to in-memory cache
 *   only. `init()` resolves with an empty Map; `put()`/`delete()`/
 *   `clear()` are silent no-ops.
 *
 * The active tier is detected once at module load and cached in
 * `_activeTier`. IDB failures detected during the first open() demote
 * the tier to localStorage immediately.
 *
 * Public API mirrors what ApiClient needs:
 *   loadAllEntries()  →  Map<url, { url, data, responseSize, timestamp }>
 *   putEntry(url, entry)
 *   deleteEntry(url)
 *   deleteByPrefix(prefix)
 *   clearAll()
 *   getActiveTier()   →  'idb' | 'localstorage' | 'memory'
 */

const IDB_NAME = 'timelens-apiclient';
const IDB_VERSION = 1;
const IDB_STORE = 'responses';
const LS_PREFIX = 'timelens-apiclient:';

// 50 MB soft cap on total payload size; 1000-entry cap on count.
export const MAX_ENTRIES = 1000;
export const MAX_BYTES = 50 * 1024 * 1024;

// localStorage has ~5MB origin-wide cap in most browsers; Safari private
// mode uses the same. We compress JSON with gzip before writing, which
// typically shrinks responses by 50-80%. Compressed budget is still
// shared with any other localStorage consumers (e.g. MemoryPageSvgView's
// 8-entry address history), so we leave 1.5MB headroom.
const LS_MAX_COMPRESSED_BYTES = 1.5 * 1024 * 1024;
const LS_MAX_ENTRIES = 500;

// Fallback for browsers without CompressionStream (Safari < 16.4). Each
// entry must be small enough to fit comfortably alongside other features.
const LS_MAX_UNCOMPRESSED_BYTES = 256 * 1024;
const LS_MAX_UNCOMPRESSED_ENTRIES = 50;

let _activeTier = null;          // 'idb' | 'localstorage' | 'memory'
let _idbPromise = null;          // Promise<IDBDatabase|null>
let _compressionSupported = null; // boolean, lazily resolved

// ---------------------------------------------------------------------------
// CompressionStream helpers (Safari 16.4+, Chrome 80+, Firefox 113+)
// ---------------------------------------------------------------------------

async function gzip(data) {
  if (_compressionSupported === false) return null;
  try {
    const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    _compressionSupported = false;
    return null;
  }
}

async function gunzip(bytes) {
  if (_compressionSupported === false) return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  } catch {
    _compressionSupported = false;
    return null;
  }
}

function detectCompression() {
  if (_compressionSupported !== null) return _compressionSupported;
  _compressionSupported = typeof CompressionStream === 'function'
    && typeof DecompressionStream === 'function';
  return _compressionSupported;
}

// ---------------------------------------------------------------------------
// Tier detection — runs once at module load
// ---------------------------------------------------------------------------

function detectIdbAvailable() {
  if (typeof indexedDB === 'undefined') return false;
  try {
    // Synchronous throw → IDB unavailable (Safari private mode).
    const probe = indexedDB.open('__timelens_probe__');
    probe.onerror = () => {};
    probe.onsuccess = () => {
      try { probe.result.close(); } catch {}
      try { indexedDB.deleteDatabase('__timelens_probe__'); } catch {}
    };
    return true;
  } catch {
    return false;
  }
}

function detectLsAvailable() {
  try {
    if (typeof localStorage === 'undefined') return false;
    const probe = '__timelens_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

function pickTier() {
  if (detectIdbAvailable()) return 'idb';
  if (detectLsAvailable()) return 'localstorage';
  return 'memory';
}

_activeTier = pickTier();

// Surface the active tier for diagnostics. ApiClient logs the result at boot.
export function getActiveTier() {
  return _activeTier;
}

// ---------------------------------------------------------------------------
// IndexedDB tier
// ---------------------------------------------------------------------------

function openIdb() {
  if (_idbPromise) return _idbPromise;
  _idbPromise = new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(IDB_NAME, IDB_VERSION);
    } catch {
      // Synchronous throw (Safari private mode) — demote immediately.
      _activeTier = pickTier();
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'url' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { _activeTier = pickTier(); resolve(null); };
    req.onblocked = () => { _activeTier = pickTier(); resolve(null); };
  });
  return _idbPromise;
}

async function idbRun(mode, fn) {
  const db = await openIdb();
  if (!db) return undefined;
  return new Promise((resolve) => {
    let tx, result;
    try {
      tx = db.transaction(IDB_STORE, mode);
      const store = tx.objectStore(IDB_STORE);
      result = fn(store);
    } catch {
      resolve(undefined);
      return;
    }
    tx.oncomplete = () => resolve(result?.result ?? undefined);
    tx.onerror = () => resolve(undefined);
    tx.onabort = () => resolve(undefined);
  });
}

async function idbLoadAll() {
  const db = await openIdb();
  if (!db) return new Map();
  return new Promise((resolve) => {
    let tx;
    try { tx = db.transaction(IDB_STORE, 'readonly'); }
    catch { resolve(new Map()); return; }
    const store = tx.objectStore(IDB_STORE);
    const req = store.getAll();
    req.onsuccess = () => {
      const out = new Map();
      for (const entry of (req.result ?? [])) {
        if (entry?.url) out.set(entry.url, entry);
      }
      resolve(out);
    };
    req.onerror = () => resolve(new Map());
    tx.onerror = () => resolve(new Map());
  });
}

async function idbDeleteByPrefix(prefix) {
  const db = await openIdb();
  if (!db) return;
  await new Promise((resolve) => {
    let tx;
    try { tx = db.transaction(IDB_STORE, 'readwrite'); }
    catch { resolve(); return; }
    const store = tx.objectStore(IDB_STORE);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (cursor.key.startsWith(prefix)) cursor.delete();
      cursor.continue();
    };
    req.onerror = () => resolve();
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

// ---------------------------------------------------------------------------
// localStorage tier (with optional gzip compression)
// ---------------------------------------------------------------------------
// When compression is available, each cache entry is stored as:
//   key:   LS_PREFIX + url
//   value: JSON.stringify({ gz: 1, data: base64(gzip(JSON.stringify(entry))) })
// Without compression:
//   key:   LS_PREFIX + url
//   value: JSON.stringify(entry)
// Eviction (LRU on timestamp) keeps total compressed bytes under budget.

const LS_HEADER = { gz: 1 };

function lsKey(url) { return LS_PREFIX + url; }

function lsCurrentBytes() {
  let n = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) {
        const v = localStorage.getItem(k);
        if (v) n += v.length;
      }
    }
  } catch {}
  return n;
}

function lsCount() {
  let n = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) n++;
    }
  } catch {}
  return n;
}

function lsCollectEntries() {
  const entries = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(LS_PREFIX)) continue;
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        const e = JSON.parse(raw);
        const url = e?.url;
        const ts = e?.timestamp ?? 0;
        if (url) entries.push({ url, ts, size: raw.length });
      } catch {}
    }
  } catch {}
  return entries;
}

function lsEvictOldest(neededBytes, maxEntries) {
  const entries = lsCollectEntries().sort((a, b) => a.ts - b.ts);
  let freed = 0;
  for (const e of entries) {
    if (freed >= neededBytes && lsCount() <= maxEntries) break;
    try { localStorage.removeItem(lsKey(e.url)); } catch {}
    freed += e.size;
  }
}

async function lsGetAll() {
  const out = new Map();
  const useGz = detectCompression();
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(LS_PREFIX)) continue;
    const raw = localStorage.getItem(k);
    if (!raw) continue;
    try {
      const wrapper = JSON.parse(raw);
      if (!wrapper?.url) continue;
      let entry = wrapper;
      if (wrapper.gz && useGz) {
        const decoded = await gunzip(b64ToBytes(wrapper.data));
        if (!decoded) continue;
        entry = JSON.parse(decoded);
        if (!entry?.url) continue;
      } else if (wrapper.gz && !useGz) {
        // Stored compressed but we don't support decompression — skip.
        continue;
      }
      out.set(entry.url, entry);
    } catch {}
  }
  return out;
}

async function lsPut(url, entry) {
  const useGz = detectCompression();
  let serialized;
  let storedBytes;
  const maxBytes = useGz ? LS_MAX_COMPRESSED_BYTES : LS_MAX_UNCOMPRESSED_BYTES;
  const maxEntries = useGz ? LS_MAX_ENTRIES : LS_MAX_UNCOMPRESSED_ENTRIES;
  try {
    if (useGz) {
      const gz = await gzip(JSON.stringify(entry));
      if (gz) {
        const wrapper = { ...LS_HEADER, url, data: bytesToB64(gz) };
        serialized = JSON.stringify(wrapper);
      }
    }
    if (!serialized) {
      serialized = JSON.stringify(entry);
    }
    storedBytes = serialized.length;
    const current = lsCurrentBytes();
    if (current + storedBytes > maxBytes || lsCount() >= maxEntries) {
      lsEvictOldest(storedBytes, maxEntries);
    }
    localStorage.setItem(lsKey(url), serialized);
  } catch {
    // QuotaExceededError — silent no-op. In-memory cache still works.
  }
}

function lsDelete(url) {
  try { localStorage.removeItem(lsKey(url)); } catch {}
}

function lsDeleteByPrefix(prefix) {
  try {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) {
        const urlPart = k.slice(LS_PREFIX.length);
        if (urlPart.startsWith(prefix)) toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      try { localStorage.removeItem(k); } catch {}
    }
  } catch {}
}

function lsClear() {
  try {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) {
      try { localStorage.removeItem(k); } catch {}
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// base64 helpers — used by the compressed localStorage format
// ---------------------------------------------------------------------------

function bytesToB64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// Public API — routes to the active tier
// ---------------------------------------------------------------------------

export async function loadAllEntries() {
  if (_activeTier === 'idb') return idbLoadAll();
  if (_activeTier === 'localstorage') return lsGetAll();
  return new Map();
}

export async function putEntry(url, entry) {
  if (_activeTier === 'idb') {
    await idbRun('readwrite', (store) => store.put({ ...entry, url }));
  } else if (_activeTier === 'localstorage') {
    await lsPut(url, entry);
  }
}

export async function deleteEntry(url) {
  if (_activeTier === 'idb') {
    await idbRun('readwrite', (store) => store.delete(url));
  } else if (_activeTier === 'localstorage') {
    lsDelete(url);
  }
}

export async function deleteByPrefix(prefix) {
  if (_activeTier === 'idb') {
    await idbDeleteByPrefix(prefix);
  } else if (_activeTier === 'localstorage') {
    lsDeleteByPrefix(prefix);
  }
}

export async function clearAll() {
  if (_activeTier === 'idb') {
    await idbRun('readwrite', (store) => store.clear());
  } else if (_activeTier === 'localstorage') {
    lsClear();
  }
}