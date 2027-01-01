/**
 * tiles.js: streams NASA Mars Trek imagery onto a fixed unit sphere.
 *
 *     const detail = createDetail(useServer);   // true = FastAPI proxy, false = trek.nasa.gov
 *     const busy = detail.update(camera, viewportHeightPx, dt);   // once per frame
 *     detail.description();                     // text for the HUD
 *     Object.assign(material.uniforms, detail.uniforms);
 *     detail.dispose();
 *
 * Source: Mars_Viking_MDIM21_ClrMosaic_global_232m. WMTSCapabilities.xml gives
 * 256 px JPEG tiles, top-left corner 180 W / 90 N, 2^(L+1) columns by 2^L rows,
 * levels 0-7. Level 3 matches a 4096 x 2048 basemap, so only 4-7 are streamed.
 *
 * GPU layout
 *   uTilePool   LRU pool of tiles, one byte of brightness per texel
 *   uPages      page table: one texel per tile (R = pool slot + 1, G = fade)
 *   uDetailLow  the whole mosaic at 1024 x 512
 *
 * The shader multiplies the basemap by tile / uDetailLow, which is the tile's
 * local detail alone. Both come from one continuous mosaic, so there are no
 * seams at tile edges and the basemap keeps its colour. It also means a tile
 * needs no colour, which cuts memory and upload cost to a quarter.
 */

import {
  ClampToEdgeWrapping,
  DataArrayTexture,
  DataTexture,
  LinearFilter,
  NearestFilter,
  RedFormat,
  RepeatWrapping,
  RGFormat,
  Vector3,
} from 'three';

const TREK_URL =
  'https://trek.nasa.gov/tiles/Mars/EQ/Mars_Viking_MDIM21_ClrMosaic_global_232m/1.0.0/default/default028mm/';
const PROXY_URL = '/api/tiles/mars/';

const TILE = 256;
const MIN_LEVEL = 4;
const MAX_LEVEL = 7;
const MARS_RADIUS_KM = 3389.5;

/** Streaming starts inside this camera distance (planet radii) and fades in. */
export const STREAM_DISTANCE = 2.55;

const POOL_SLOTS = 208; // R8, so 13 MB on the GPU
const BUDGET = 160; // tiles requested per view; the rest of the pool is recent ground
const GRID_X = 33;
const GRID_Y = 21;
const MAX_INFLIGHT = 8;
const UPLOADS_PER_FRAME = 4;
const FADE_SECONDS = 0.4;
const STALE_MS = 250;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mod = (x, n) => ((x % n) + n) % n;

/** First page-table texel of a level: tiles in all coarser streamed levels. */
const pageOffset = (level) => (2 * (4 ** level - 4 ** MIN_LEVEL)) / 3;
const pageIndex = (level, row, col) => pageOffset(level) + row * (2 << level) + col;

export function createDetail(useServer = true) {
  const tileUrl = useServer
    ? (level, row, col) => `${PROXY_URL}${level}/${row}/${col}`
    : (level, row, col) => `${TREK_URL}${level}/${row}/${col}.jpg`;

  // --- GPU resources -------------------------------------------------------

  const pageData = new Uint8Array(256 * 256 * 2);
  const pages = new DataTexture(pageData, 256, 256, RGFormat);
  pages.minFilter = pages.magFilter = NearestFilter;

  const poolData = new Uint8Array(TILE * TILE * POOL_SLOTS);
  const pool = new DataArrayTexture(poolData, TILE, TILE, POOL_SLOTS);
  pool.format = RedFormat;
  pool.minFilter = pool.magFilter = LinearFilter;
  pool.wrapS = pool.wrapT = ClampToEdgeWrapping;

  const lowData = new Uint8Array(1024 * 512).fill(128);
  const low = new DataTexture(lowData, 1024, 512, RedFormat);
  low.minFilter = low.magFilter = LinearFilter;
  low.wrapS = RepeatWrapping;

  for (const texture of [pages, low]) texture.needsUpdate = true;

  const uniforms = {
    uPages: { value: pages },
    uTilePool: { value: pool },
    uDetailLow: { value: low },
    uDetailMaxLevel: { value: 0 },
    uDetailFade: { value: 0 },
  };

  // --- State ---------------------------------------------------------------

  /** page index -> { level, row, col, slot, alpha, seen, pixels, abort } */
  const tiles = new Map();
  /** page index -> { count, until } for tiles that failed to load */
  const failures = new Map();
  const freeSlots = Array.from({ length: POOL_SLOTS }, (_, i) => POOL_SLOTS - 1 - i);

  let wanted = []; // tiles for the current view, most important first
  let wantedSet = new Set();
  let inflight = 0;
  let pausedUntil = 0;
  let failStreak = 0;
  let reference = 'none'; // none | loading | ready
  let centre = null;
  let pagesDirty = false;
  let disposed = false;
  let status = 'Global 4K';

  // --- Decoding ------------------------------------------------------------

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = TILE;
  const context = canvas.getContext('2d', { willReadFrequently: true });

  async function fetchBrightness(level, row, col, signal) {
    const response = await fetch(tileUrl(level, row, col), { signal, credentials: 'omit' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bitmap = await createImageBitmap(await response.blob());
    context.drawImage(bitmap, 0, 0, TILE, TILE);
    bitmap.close();
    const rgba = context.getImageData(0, 0, TILE, TILE).data;
    const out = new Uint8Array(TILE * TILE);
    for (let i = 0, j = 0; i < out.length; i++, j += 4) {
      out[i] = (54 * rgba[j] + 183 * rgba[j + 1] + 19 * rgba[j + 2]) >> 8;
    }
    return out;
  }

  /** The mosaic at level 1, lightly blurred: the denominator for local detail. */
  async function loadReference() {
    reference = 'loading';
    try {
      const raw = new Uint8Array(1024 * 512);
      await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const row = i >> 2;
          const col = i & 3;
          const tile = await fetchBrightness(1, row, col);
          for (let y = 0; y < TILE; y++) {
            raw.set(tile.subarray(y * TILE, (y + 1) * TILE), (row * TILE + y) * 1024 + col * TILE);
          }
        }),
      );
      // Rows flip here: this texture is sampled with v = 1 at the north pole.
      for (let y = 0; y < 512; y++) {
        const up = Math.max(y - 1, 0) * 1024;
        const mid = y * 1024;
        const down = Math.min(y + 1, 511) * 1024;
        for (let x = 0; x < 1024; x++) {
          const l = (x + 1023) & 1023;
          const r = (x + 1) & 1023;
          lowData[(511 - y) * 1024 + x] =
            (raw[up + l] + raw[up + r] + raw[down + l] + raw[down + r] +
              2 * (raw[up + x] + raw[down + x] + raw[mid + l] + raw[mid + r]) + 4 * raw[mid + x]) >> 4;
        }
      }
      low.needsUpdate = true;
      reference = 'ready';
    } catch {
      reference = 'none';
      pausedUntil = performance.now() + 8000;
    }
  }

  // --- Pool ----------------------------------------------------------------

  function writePage(index, slot, alpha) {
    pageData[index * 2] = slot + 1;
    pageData[index * 2 + 1] = Math.round(alpha * 255);
    pagesDirty = true;
  }

  /** A free slot, or the one holding the ground we looked at longest ago. */
  function takeSlot() {
    if (freeSlots.length) return freeSlots.pop();
    let oldest = null;
    for (const [index, tile] of tiles) {
      if (tile.slot < 0 || wantedSet.has(index)) continue;
      if (!oldest || tile.seen < oldest[1].seen) oldest = [index, tile];
    }
    if (!oldest) return -1;
    writePage(oldest[0], -1, 0);
    tiles.delete(oldest[0]);
    return oldest[1].slot;
  }

  async function load(index, { level, row, col }) {
    const tile = { level, row, col, slot: -1, alpha: 0, seen: performance.now(), pixels: null, abort: new AbortController() };
    tiles.set(index, tile);
    inflight++;
    const timer = setTimeout(() => tile.abort.abort('timeout'), 20000);
    try {
      tile.pixels = await fetchBrightness(level, row, col, tile.abort.signal);
      failures.delete(index);
      failStreak = 0;
    } catch {
      // Forget the tile so it can be requested again. Aborting on purpose is
      // not a failure; anything else backs off before the next attempt.
      tiles.delete(index);
      if (tile.abort.signal.reason !== 'stale' && !disposed) {
        const count = (failures.get(index)?.count ?? 0) + 1;
        failures.set(index, { count, until: performance.now() + Math.min(3000 * 2 ** count, 60000) });
        if (++failStreak >= 6) {
          pausedUntil = performance.now() + 20000;
          failStreak = 0;
        }
      }
    } finally {
      clearTimeout(timer);
      tile.abort = null;
      inflight--;
    }
  }

  // --- Coverage ------------------------------------------------------------

  const corner = [new Vector3(), new Vector3(), new Vector3()];
  const samples = new Float64Array(GRID_X * GRID_Y * 4); // u, v from north, level, distance from centre

  /**
   * Cast a grid of rays through the whole viewport, measure how large a pixel
   * is where each one lands, and collect the tiles that match. If the view
   * needs more than the budget, every level is relaxed until it fits.
   */
  function visiblePages(camera, viewportHeight) {
    const o = camera.position;
    // Points on one image plane are affine in NDC, so three corners suffice.
    corner[0].set(0, 0, 0.5).unproject(camera);
    corner[1].set(1, 0, 0.5).unproject(camera).sub(corner[0]);
    corner[2].set(0, 1, 0.5).unproject(camera).sub(corner[0]);
    const [p0, px, py] = corner;
    p0.sub(o);
    const pixelStep = (2 / viewportHeight) * py.length();
    const c = o.lengthSq() - 1;
    centre = null;

    for (let j = 0; j < GRID_Y; j++) {
      for (let i = 0; i < GRID_X; i++) {
        const k = (j * GRID_X + i) * 4;
        const x = (i / (GRID_X - 1)) * 2 - 1;
        const y = (j / (GRID_Y - 1)) * 2 - 1;
        let dx = p0.x + px.x * x + py.x * y;
        let dy = p0.y + px.y * x + py.y * y;
        let dz = p0.z + px.z * x + py.z * y;
        const len = Math.hypot(dx, dy, dz);
        dx /= len; dy /= len; dz /= len;
        const b = o.x * dx + o.y * dy + o.z * dz;
        const disc = b * b - c;
        samples[k + 2] = -1;
        if (disc <= 0 || b >= 0) continue;
        const t = -b - Math.sqrt(disc);
        const hx = o.x + dx * t;
        const hy = clamp(o.y + dy * t, -1, 1);
        const hz = o.z + dz * t;
        const facing = Math.max(-(hx * dx + hy * dy + hz * dz), 0.03);
        const footprint = ((t * pixelStep) / len) / Math.sqrt(facing);
        // Columns converge toward the poles, so tiles there are already denser.
        const crowding = 0.5 * Math.log2(Math.max(Math.sqrt(1 - hy * hy), 0.06));
        samples[k] = Math.atan2(-hz, hx) / (2 * Math.PI) + 0.5;
        samples[k + 1] = 0.5 - Math.asin(hy) / Math.PI;
        samples[k + 2] = Math.max(Math.log2(Math.PI / (TILE * footprint)) + crowding, 0);
        samples[k + 3] = Math.hypot(x, y);
        if (i === (GRID_X - 1) / 2 && j === (GRID_Y - 1) / 2) centre = { u: samples[k], v: samples[k + 1] };
      }
    }

    let found;
    for (let bias = 0.35; ; bias += 0.4) {
      found = collect(bias);
      if (found.size <= BUDGET) break;
    }
    return found;
  }

  function collect(bias) {
    const found = new Map();
    const add = (level, row, col, priority) => {
      const index = pageIndex(level, row, col);
      const known = found.get(index);
      if (!known) found.set(index, { level, row, col, priority });
      else if (priority < known.priority) known.priority = priority;
    };
    const levelAt = (k) => (samples[k + 2] < 0 ? -1 : Math.min(Math.ceil(samples[k + 2] - bias), MAX_LEVEL));

    for (let j = 0; j < GRID_Y; j++) {
      for (let i = 0; i < GRID_X; i++) {
        const k = (j * GRID_X + i) * 4;
        const level = levelAt(k);
        if (level < MIN_LEVEL) continue;
        const cols = 2 << level;
        const rows = 1 << level;
        const col = mod(Math.floor(samples[k] * cols), cols);
        const row = clamp(Math.floor(samples[k + 1] * rows), 0, rows - 1);
        const priority = samples[k + 3];
        add(level, row, col, priority);
        // A coarse ancestor costs a sixteenth as much and fills the view fast.
        if (level - 2 >= MIN_LEVEL) add(level - 2, row >> 2, col >> 2, priority - 10);

        // Rays can step over narrow tiles near the poles: walk to neighbours.
        for (const n of [i + 1 < GRID_X ? k + 4 : -1, j + 1 < GRID_Y ? k + GRID_X * 4 : -1]) {
          if (n < 0 || levelAt(n) !== level) continue;
          const dCol = mod(Math.floor(samples[n] * cols) - col + cols / 2, cols) - cols / 2;
          const dRow = clamp(Math.floor(samples[n + 1] * rows), 0, rows - 1) - row;
          const steps = Math.max(Math.abs(dCol), Math.abs(dRow));
          if (steps < 2 || steps > 40) continue;
          for (let s = 1; s < steps; s++) {
            add(level, row + Math.round((dRow * s) / steps), mod(col + Math.round((dCol * s) / steps), cols), priority + 0.1);
          }
        }
      }
    }
    return found;
  }

  // --- Frame update --------------------------------------------------------

  let lastView = '';

  /** Returns true while tiles are loading or fading, so callers keep drawing. */
  function update(camera, viewportHeight, dt = 1 / 60) {
    if (disposed) return false;
    const now = performance.now();
    const distance = camera.position.length();
    const near = distance < STREAM_DISTANCE;
    uniforms.uDetailFade.value = clamp((STREAM_DISTANCE - distance) / 0.2, 0, 1);

    if (near && reference === 'none' && now > pausedUntil && navigator.onLine !== false) loadReference();

    // Re-plan only when the view changed.
    camera.updateMatrixWorld();
    const m = camera.matrixWorld.elements;
    const p = camera.projectionMatrix.elements;
    const view = near
      ? [m[8], m[9], m[10], m[4], m[5], m[12], m[13], m[14], p[0], p[5], p[8], p[9]].map((x) => x.toFixed(5)).join() + viewportHeight
      : 'far';
    if (view !== lastView) {
      lastView = view;
      const found = near ? visiblePages(camera, viewportHeight) : new Map();
      wanted = [...found].sort((a, b) => a[1].priority - b[1].priority);
      wantedSet = new Set(found.keys());
    }

    // Drop requests for ground that has left the view.
    for (const [index, tile] of tiles) {
      if (wantedSet.has(index)) tile.seen = now;
      else if (tile.abort && now - tile.seen > STALE_MS) tile.abort.abort('stale');
    }

    const online = reference === 'ready' && now > pausedUntil && navigator.onLine !== false;
    let missing = 0;
    let topLevel = 0;
    for (const [index, spec] of wanted) {
      const tile = tiles.get(index);
      if (tile) {
        if (tile.slot < 0) missing++;
        continue;
      }
      if ((failures.get(index)?.until ?? 0) > now) continue;
      missing++;
      if (online && inflight < MAX_INFLIGHT) load(index, spec);
    }

    // Upload a few decoded tiles per frame, then fade them in.
    let uploads = 0;
    let fading = false;
    for (const [index, tile] of tiles) {
      if (tile.pixels && uploads < UPLOADS_PER_FRAME) {
        const slot = takeSlot();
        if (slot >= 0) {
          poolData.set(tile.pixels, slot * TILE * TILE);
          pool.addLayerUpdate(slot);
          pool.needsUpdate = true;
          tile.slot = slot;
          uploads++;
        } else {
          tiles.delete(index);
        }
        tile.pixels = null;
      }
      if (tile.slot >= 0) {
        topLevel = Math.max(topLevel, tile.level);
        if (tile.alpha < 1) {
          tile.alpha = Math.min(1, tile.alpha + dt / FADE_SECONDS);
          writePage(index, tile.slot, tile.alpha);
          fading = true;
        }
      }
    }
    if (pagesDirty) {
      pages.needsUpdate = true;
      pagesDirty = false;
    }
    uniforms.uDetailMaxLevel.value = topLevel;

    const working = near && (inflight > 0 || (online && missing > 0) || reference === 'loading');
    status = describe(near, working);
    return working || fading;
  }

  function describe(near, working) {
    if (!near || !wanted.length) return 'Global 4K';
    if (working) return 'Refining view...';
    // Report the resolution of the imagery actually shown at the centre.
    for (let level = MAX_LEVEL; centre && level >= MIN_LEVEL; level--) {
      const col = Math.min(Math.floor(centre.u * (2 << level)), (2 << level) - 1);
      const row = Math.min(Math.floor(centre.v * (1 << level)), (1 << level) - 1);
      if ((tiles.get(pageIndex(level, row, col))?.slot ?? -1) >= 0) {
        return `NASA Trek / ${((Math.PI * MARS_RADIUS_KM) / (TILE << level)).toFixed(2)} km/px`;
      }
    }
    return 'Global 4K';
  }

  function retryNow() {
    failures.clear();
    failStreak = 0;
    pausedUntil = 0;
  }
  window.addEventListener('online', retryNow);

  function dispose() {
    disposed = true;
    window.removeEventListener('online', retryNow);
    for (const tile of tiles.values()) tile.abort?.abort('stale');
    tiles.clear();
    for (const texture of [pages, pool, low]) texture.dispose();
  }

  /** Counters for debugging and tests. */
  function stats() {
    let resident = 0;
    const slots = new Set();
    for (const tile of tiles.values()) {
      if (tile.slot < 0) continue;
      resident++;
      slots.add(tile.slot);
    }
    const loaded = wanted.filter(([index]) => (tiles.get(index)?.slot ?? -1) >= 0).length;
    return { wanted: wanted.length, loaded, resident, sharedSlots: resident - slots.size, free: freeSlots.length, inflight, failed: failures.size, reference };
  }

  return { update, description: () => status, dispose, uniforms, stats };
}