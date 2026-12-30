// Sparse streaming of NASA Venus Trek Magellan radar tiles into one bounded
// texture array. Self-contained: imports only three.
//
//   const detail = createDetail(useServer);
//   Object.assign(material.uniforms, detail.uniforms);
//   detail.update({ camera, renderer, enabled, now, dt });   // every frame
//
// useServer true  -> ./api/tiles/magellan/{level}/{row}/{col}  (app.py composites)
// useServer false -> trek.nasa.gov directly, composited here on a canvas

import * as THREE from 'three';

const LAYERS = {
  left: 'Venus_Magellan_LeftLook_mosaic_global_75m',
  right: 'Venus_Magellan_RightLook_mosaic_global_75m',
  cycle3: 'Venus_Magellan_C3-MDIR_Global_Mosaic_2025m', // published to level 5 only
};
const CYCLE3_MAX_LEVEL = 5;
const UPSCALED = 251; // alpha tag: valid, but enlarged from a coarser level
const MIN_LEVEL = 5;
const MAX_LEVEL = 8;
const SIZE = 256;
const TEXELS = SIZE * SIZE;
const GRID_W = 512; // level 8 grid
const GRID_H = 256;
const START_DISTANCE = 2.55;
const POLAR_LIMIT = 80;
const MAX_REQUESTS = 12;
const UPLOAD_BATCH = 6;
const UPLOAD_GAP = 90; // ms; each upload also refreshes the array's mipmaps
const FADE_MS = 450;
const RETRIES = 3;
// Relative high-frequency energy below which a patch is upsampled fill, not SAR.
// Measured over random Left/Right-Look tiles: about half the 1st percentile.
const BLUR_LIMIT = { 5: 0.0032, 6: 0.0048, 7: 0.0080, 8: 0.0120 };

const RADIUS_KM = 6051.8;
export const kmPerPixel = (level) => (Math.PI * 2 * RADIUS_KM) / (SIZE * 2 ** (level + 1));

const trekUrl = (layer, l, r, c) =>
  `https://trek.nasa.gov/tiles/Venus/EQ/${layer}/1.0.0/default/default028mm/${l}/${r}/${c}.png`;
const keyOf = (l, r, c) => (l * GRID_H + r) * GRID_W + c;
const smooth = (a, b, x) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

export function createDetail(useServer) {
  const pageData = new Uint8Array(GRID_W * GRID_H * 4);
  const pageTable = new THREE.DataTexture(pageData, GRID_W, GRID_H, THREE.RGBAFormat, THREE.UnsignedByteType);
  pageTable.minFilter = pageTable.magFilter = THREE.NearestFilter;
  pageTable.generateMipmaps = false;
  pageTable.needsUpdate = true;

  const uniforms = {
    uTiles: { value: null },
    uPageTable: { value: pageTable },
    uTileBlend: { value: 0 },
  };

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const tiles = new Map(); // key -> tile record
  const ready = []; // decoded, waiting for upload
  let array = null;
  let slots = []; // slot -> tile | null
  let wanted = [];
  let wantedKeys = new Set();
  let active = false;
  let lastSelect = -1e9;
  let lastUpload = -1e9;
  let pagesDirty = false;
  let disposed = false;
  let label = 'Global 4K';
  const lastEye = new THREE.Vector3();

  function allocate(renderer) {
    const gl = renderer.getContext();
    const roomy = Math.min(window.innerWidth, window.innerHeight) > 700;
    const count = Math.min(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS), roomy ? 448 : 224);
    array = new THREE.DataArrayTexture(new Uint8Array(TEXELS * 2 * count), SIZE, SIZE, count);
    array.format = THREE.RGFormat; // R radar brightness, G usable coverage
    array.type = THREE.UnsignedByteType;
    array.minFilter = THREE.LinearMipmapLinearFilter;
    array.magFilter = THREE.LinearFilter;
    array.wrapS = array.wrapT = THREE.ClampToEdgeWrapping;
    array.generateMipmaps = true;
    array.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    slots = new Array(count).fill(null);
    uniforms.uTiles.value = array;
  }

  // ---- choosing tiles ------------------------------------------------------

  const eye = new THREE.Vector3();
  const ray = new THREE.Vector3();

  function select(camera, renderer) {
    eye.setFromMatrixPosition(camera.matrixWorld);
    const height = renderer.getContext().drawingBufferHeight;
    const pixelAngle = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / height;
    const c = eye.lengthSq() - 1;
    const found = new Map();
    const COLS = 40;
    const ROWS = 26;
    for (let j = 0; j <= ROWS; j++) {
      for (let i = 0; i <= COLS; i++) {
        const nx = ((i / COLS) * 2 - 1) * 1.04;
        const ny = ((j / ROWS) * 2 - 1) * 1.04;
        ray.set(nx, ny, 0.5).unproject(camera).sub(eye).normalize();
        const b = eye.dot(ray);
        const disc = b * b - c;
        if (disc <= 0) continue;
        const t = -b - Math.sqrt(disc);
        const x = eye.x + ray.x * t;
        const y = eye.y + ray.y * t;
        const z = eye.z + ray.z * t;
        const lat = Math.asin(Math.min(1, Math.max(-1, y))) * THREE.MathUtils.RAD2DEG;
        if (Math.abs(lat) > POLAR_LIMIT) continue;
        const facing = Math.max(-(ray.x * x + ray.y * y + ray.z * z), 0.12);
        const footprint = (t * pixelAngle * RADIUS_KM) / Math.sqrt(facing);
        const level = Math.min(MAX_LEVEL, Math.max(MIN_LEVEL,
          Math.ceil(MIN_LEVEL + Math.log2(kmPerPixel(MIN_LEVEL) / footprint) + 0.35)));
        const u = Math.atan2(-z, x) / (2 * Math.PI) + 0.5;
        const v = 0.5 - lat / 180;
        const centre = nx * nx + ny * ny;
        for (let l = level; l >= MIN_LEVEL; l--) {
          const col = Math.floor(u * 2 ** (l + 1)) % 2 ** (l + 1);
          const row = Math.min(2 ** l - 1, Math.floor(v * 2 ** l));
          const key = keyOf(l, row, col);
          const rank = (l - MIN_LEVEL) * 10 + centre; // parents first, then centre-out
          const old = found.get(key);
          if (!old) found.set(key, { key, level: l, row, col, rank });
          else if (rank < old.rank) old.rank = rank;
        }
      }
    }
    wanted = [...found.values()].sort((a, b) => a.rank - b.rank).slice(0, slots.length - 16);
    wantedKeys = new Set(wanted.map((w) => w.key));
    for (const tile of tiles.values()) {
      if (tile.state === 'loading' && !wantedKeys.has(tile.key)) abort(tile);
    }
  }

  function abort(tile) {
    tile.controller.abort();
    tiles.delete(tile.key);
  }

  function stop() {
    for (const tile of [...tiles.values()]) if (tile.state === 'loading') abort(tile);
    wanted = [];
    wantedKeys.clear();
  }

  // ---- fetching and compositing --------------------------------------------

  async function fetchPixels(url, signal) {
    const res = await fetch(url, { signal, mode: 'cors', credentials: 'omit' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bitmap = await createImageBitmap(await res.blob(), {
      premultiplyAlpha: 'none', colorSpaceConversion: 'none',
    });
    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.drawImage(bitmap, 0, 0, SIZE, SIZE);
    bitmap.close();
    return ctx.getImageData(0, 0, SIZE, SIZE).data;
  }

  // Coverage comes from alpha alone: dark lava plains are real data.
  function hasGaps(px) {
    if (!px) return true;
    for (let i = 3; i < px.length; i += 4) if (px[i] < 250) return true;
    return false;
  }

  const gapShare = (px) => {
    if (!px) return 1;
    let n = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] < 250) n++;
    return n / TEXELS;
  };

  // Cycle 3's mosaic has an opaque black rim around missing data; drop it.
  async function fetchCycle3(l, r, c, signal) {
    const px = await fetchPixels(trekUrl(LAYERS.cycle3, l, r, c), signal);
    if (!px || !hasGaps(px)) return px;
    const mask = new Uint8Array(TEXELS);
    for (let p = 0; p < TEXELS; p++) mask[p] = px[p * 4 + 3] >= 250 ? 1 : 0;
    const { d } = gapDistance(mask.map((m) => 1 - m)); // distance to nearest nodata
    for (let p = 0; p < TEXELS; p++) if (d[p] < 2.9) px[p * 4 + 3] = 0;
    return px;
  }

  // Wide gores have no 75 m data at all. Cycle 3's level 5 tile is still four
  // times finer than the basemap, so enlarge the matching part of it.
  const parents = new Map();
  async function cycle3Upscaled(l, r, c) {
    const k = l - CYCLE3_MAX_LEVEL;
    const key = `${r >> k}/${c >> k}`;
    if (!parents.has(key)) {
      if (parents.size > 24) parents.delete(parents.keys().next().value);
      const job = fetchCycle3(CYCLE3_MAX_LEVEL, r >> k, c >> k, undefined);
      job.catch(() => parents.delete(key));
      parents.set(key, job);
    }
    const src = await parents.get(key);
    if (!src) return null;
    const size = SIZE >> k;
    const ox = (c % (1 << k)) * size;
    const oy = (r % (1 << k)) * size;
    const out = new Uint8ClampedArray(TEXELS * 4);
    for (let y = 0; y < SIZE; y++) {
      const fy = Math.min(255, Math.max(0, oy + (y + 0.5) / 2 ** k - 0.5));
      const y0 = Math.floor(fy), y1 = Math.min(255, y0 + 1), ty = fy - y0;
      for (let x = 0; x < SIZE; x++) {
        const fx = Math.min(255, Math.max(0, ox + (x + 0.5) / 2 ** k - 0.5));
        const x0 = Math.floor(fx), x1 = Math.min(255, x0 + 1), tx = fx - x0;
        const near = ((Math.round(fy) << 8) + Math.round(fx)) * 4;
        if (src[near + 3] < 250) continue;
        const i = (y * SIZE + x) * 4;
        out[i] = (src[((y0 << 8) + x0) * 4] * (1 - tx) + src[((y0 << 8) + x1) * 4] * tx) * (1 - ty)
               + (src[((y1 << 8) + x0) * 4] * (1 - tx) + src[((y1 << 8) + x1) * 4] * tx) * ty;
        out[i + 3] = UPSCALED;
      }
    }
    return out;
  }

  // Fill transparent parts of `top` from `under`, matching radar gain.
  function fillGaps(top, under) {
    if (!top || !under) return top || under;
    let n = 0;
    let a = 0;
    let b = 0;
    for (let i = 0; i < top.length; i += 4) {
      if (top[i + 3] >= 250 && under[i + 3] >= 250) { n++; a += top[i]; b += under[i]; }
    }
    const gain = n > 600 ? Math.min(2, Math.max(0.5, a / Math.max(b, 1))) : 1;
    const mask = new Uint8Array(TEXELS);
    for (let p = 0; p < TEXELS; p++) mask[p] = top[p * 4 + 3] >= 250 ? 1 : 0;
    for (let p = 0; p < TEXELS; p++) {
      const i = p * 4;
      if (under[i + 3] < 250) continue;
      const w = mask[p] ? boxMean(mask, p) : 0; // one-pixel soft join
      if (w === 1) continue;
      top[i] = top[i] * w + Math.min(255, under[i] * gain) * (1 - w);
      if (!mask[p]) top[i + 3] = under[i + 3];
    }
    return top;
  }

  function boxMean(mask, p) {
    const x = p & 255;
    const y = p >> 8;
    let sum = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = Math.min(255, Math.max(0, y + dy)) << 8;
      for (let dx = -1; dx <= 1; dx++) sum += mask[yy + Math.min(255, Math.max(0, x + dx))];
    }
    return sum / 9;
  }

  // Smooth fill for nodata pixels: average valid pixels down a pyramid, then
  // interpolate back up. Returns a full 256x256 brightness field.
  function inpaint(px, mask) {
    const levels = [];
    let n = SIZE;
    let sum = new Float32Array(TEXELS);
    let weight = new Float32Array(TEXELS);
    for (let p = 0; p < TEXELS; p++) if (mask[p]) { sum[p] = px[p * 4]; weight[p] = 1; }
    levels.push({ n, sum, weight });
    while (n > 1) {
      const m = n / 2;
      const s = new Float32Array(m * m);
      const w = new Float32Array(m * m);
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const q = (y >> 1) * m + (x >> 1);
          s[q] += sum[y * n + x];
          w[q] += weight[y * n + x];
        }
      }
      for (let q = 0; q < s.length; q++) if (w[q] > 1) { s[q] /= w[q]; w[q] = 1; }
      levels.push({ n: m, sum: s, weight: w });
      [n, sum, weight] = [m, s, w];
    }
    let coarse = levels[levels.length - 1].sum;
    for (let k = levels.length - 2; k >= 0; k--) {
      const { n: size, sum: s, weight: w } = levels[k];
      const m = size / 2;
      const field = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const fy = Math.min(m - 1, Math.max(0, y / 2 - 0.25));
        const y0 = Math.floor(fy), y1 = Math.min(m - 1, y0 + 1), ty = fy - y0;
        for (let x = 0; x < size; x++) {
          const q = y * size + x;
          if (w[q] >= 1) { field[q] = s[q]; continue; }
          const fx = Math.min(m - 1, Math.max(0, x / 2 - 0.25));
          const x0 = Math.floor(fx), x1 = Math.min(m - 1, x0 + 1), tx = fx - x0;
          const c = (coarse[y0 * m + x0] * (1 - tx) + coarse[y0 * m + x1] * tx) * (1 - ty)
                  + (coarse[y1 * m + x0] * (1 - tx) + coarse[y1 * m + x1] * tx) * ty;
          field[q] = s[q] + c * (1 - w[q]); // s is already weighted
        }
      }
      coarse = field;
    }
    return coarse;
  }

  // Distance in pixels from each nodata pixel to the nearest real one, and
  // which one that is.
  function gapDistance(mask) {
    const d = new Float32Array(TEXELS);
    const source = new Int32Array(TEXELS);
    for (let p = 0; p < TEXELS; p++) { d[p] = mask[p] ? 0 : 999; source[p] = p; }
    const relax = (p, q, c) => { if (d[q] + c < d[p]) { d[p] = d[q] + c; source[p] = source[q]; } };
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const p = y * SIZE + x;
        if (x) relax(p, p - 1, 1);
        if (y) { relax(p, p - SIZE, 1); if (x) relax(p, p - SIZE - 1, 1.41); if (x < 255) relax(p, p - SIZE + 1, 1.41); }
      }
    }
    for (let y = SIZE - 1; y >= 0; y--) {
      for (let x = SIZE - 1; x >= 0; x--) {
        const p = y * SIZE + x;
        if (x < 255) relax(p, p + 1, 1);
        if (y < 255) { relax(p, p + SIZE, 1); if (x) relax(p, p + SIZE - 1, 1.41); if (x < 255) relax(p, p + SIZE + 1, 1.41); }
      }
    }
    return { d, source };
  }

  function hasUpscaled(px) {
    for (let i = 3; i < px.length; i += 4) if (px[i] === UPSCALED) return true;
    return false;
  }

  // RGBA -> RG slice. Returns null for tiles that are more than 90% empty.
  function buildSlice(px, level) {
    const mask = new Uint8Array(TEXELS);
    let count = 0;
    let total = 0;
    for (let p = 0; p < TEXELS; p++) {
      if (px[p * 4 + 3] >= 250) { mask[p] = 1; count++; total += px[p * 4]; }
    }
    if (count < TEXELS * 0.1) return null;
    const tileMean = total / count;

    // Per 16 px block: mean brightness and sharpness, to suppress blurry fill.
    const N = 16;
    const blockMean = new Float32Array(N * N);
    const sharp = new Float32Array(N * N);
    const limit = BLUR_LIMIT[level];
    for (let by = 0; by < N; by++) {
      for (let bx = 0; bx < N; bx++) {
        let m = 0, k = 0, h = 0, hk = 0;
        for (let y = by * 16; y < by * 16 + 16; y++) {
          for (let x = bx * 16; x < bx * 16 + 16; x++) {
            const p = y * SIZE + x;
            if (!mask[p]) continue;
            m += px[p * 4];
            k++;
            if (x < 1 || y < 1 || x > 254 || y > 254 || px[p * 4 + 3] === UPSCALED) continue;
            if (!(mask[p - 1] && mask[p + 1] && mask[p - SIZE] && mask[p + SIZE])) continue;
            h += Math.abs(px[p * 4] - (px[p * 4 - 4] + px[p * 4 + 4] + px[(p - SIZE) * 4] + px[(p + SIZE) * 4]) / 4);
            hk++;
          }
        }
        const b = by * N + bx;
        blockMean[b] = k > 12 ? m / k : tileMean;
        sharp[b] = hk > 24 ? smooth(limit, limit * 1.8, h / hk / (blockMean[b] + 8)) : 1;
      }
    }

    // Orbital seams are bridged cosmetically: interpolated brightness plus the
    // surrounding terrain texture mirrored in from the gap's edge. Wider gaps
    // hand over softly to the basemap. No valid pixel is ever eroded.
    const whole = count === TEXELS;
    const filled = whole ? null : inpaint(px, mask);
    const gap = whole ? null : gapDistance(mask);
    const bridge = 9 * 2 ** (level - MIN_LEVEL) + 3; // about 20 km either side
    // Enlarged Cycle 3 fill has true brightness but no fine texture of its own
    const fine = whole && !hasUpscaled(px) ? null : mask.map((m, p) => (m && px[p * 4 + 3] !== UPSCALED ? 1 : 0));
    const near = fine && gapDistance(fine);
    const mirrored = (p) => {
      if (near.d[p] > bridge * 2) return 0;
      const q = near.source[p];
      const mx = 2 * (q & 255) - (p & 255);
      const my = 2 * (q >> 8) - (p >> 8);
      if (mx < 0 || my < 0 || mx > 255 || my > 255) return 0;
      const m = (my << 8) + mx;
      return fine[m] ? 0.8 * px[m * 4] - 0.8 * blockMean[(my >> 4) * N + (mx >> 4)] : 0;
    };

    const out = new Uint8Array(TEXELS * 2);
    for (let y = 0; y < SIZE; y++) {
      const fy = Math.min(N - 1, Math.max(0, (y + 0.5) / 16 - 0.5));
      const y0 = Math.floor(fy), y1 = Math.min(N - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < SIZE; x++) {
        const p = y * SIZE + x;
        const fx = Math.min(N - 1, Math.max(0, (x + 0.5) / 16 - 0.5));
        const x0 = Math.floor(fx), x1 = Math.min(N - 1, x0 + 1), tx = fx - x0;
        const s = (sharp[y0 * N + x0] * (1 - tx) + sharp[y0 * N + x1] * tx) * (1 - ty)
                + (sharp[y1 * N + x0] * (1 - tx) + sharp[y1 * N + x1] * tx) * ty;
        const base = mask[p] ? px[p * 4] : filled[p];
        out[p * 2] = !fine || fine[p] ? base : Math.min(255, Math.max(0, base + mirrored(p)));
        out[p * 2 + 1] = 255 * s * (mask[p] ? 1 : 1 - smooth(bridge * 0.5, bridge * 1.5, gap.d[p]));
      }
    }
    return out;
  }

  async function load(tile) {
    const { level: l, row: r, col: c, controller: { signal } } = tile;
    try {
      let px;
      if (useServer) {
        px = await fetchPixels(`./api/tiles/magellan/${l}/${r}/${c}`, signal);
      } else {
        px = await fetchPixels(trekUrl(LAYERS.left, l, r, c), signal);
        if (hasGaps(px)) px = fillGaps(px, await fetchPixels(trekUrl(LAYERS.right, l, r, c), signal));
        if (l <= CYCLE3_MAX_LEVEL && hasGaps(px)) {
          px = fillGaps(px, await fetchCycle3(l, r, c, signal));
        } else if (l > CYCLE3_MAX_LEVEL && gapShare(px) > 0.02) {
          px = fillGaps(px, await cycle3Upscaled(l, r, c));
        }
      }
      if (signal.aborted || disposed) return;
      const slice = px && buildSlice(px, l);
      if (slice) {
        tile.slice = slice;
        tile.state = 'decoded';
        ready.push(tile);
      } else {
        tile.state = 'empty'; // the 4K basemap simply stays visible here
      }
    } catch (err) {
      if (signal.aborted || disposed) return;
      tile.state = 'failed';
      tile.tries++;
      tile.retryAt = performance.now() + (tile.tries >= RETRIES ? 60000 : 1500 * 2 ** tile.tries);
      if (tile.tries >= RETRIES) tile.tries = 0;
    }
  }

  function request(now) {
    let busy = 0;
    for (const tile of tiles.values()) if (tile.state === 'loading') busy++;
    for (const w of wanted) {
      if (busy >= MAX_REQUESTS || ready.length > 24) break;
      let tile = tiles.get(w.key);
      if (tile && !(tile.state === 'failed' && now >= tile.retryAt)) continue;
      if (!tile) {
        tile = { ...w, tries: 0, slot: -1, fade: 0, used: now };
        tiles.set(w.key, tile);
      }
      tile.state = 'loading';
      tile.controller = new AbortController();
      load(tile);
      busy++;
    }
  }

  // ---- texture array and page table ----------------------------------------

  function claimSlot() {
    let best = -1;
    let oldest = Infinity;
    for (let s = 0; s < slots.length; s++) {
      const tile = slots[s];
      if (!tile) return s;
      if (!wantedKeys.has(tile.key) && tile.used < oldest) { oldest = tile.used; best = s; }
    }
    if (best >= 0) tiles.delete(slots[best].key);
    return best;
  }

  function hasParent(tile) {
    for (let l = tile.level - 1; l >= MIN_LEVEL; l--) {
      const k = tile.level - l;
      if (tiles.get(keyOf(l, tile.row >> k, tile.col >> k))?.state === 'ready') return true;
    }
    return false;
  }

  function upload(now) {
    if (!ready.length || now - lastUpload < UPLOAD_GAP) return;
    lastUpload = now;
    let n = 0;
    while (ready.length && n < UPLOAD_BATCH) {
      const tile = ready.shift();
      const slot = wantedKeys.has(tile.key) ? claimSlot() : -1;
      if (slot < 0) { tiles.delete(tile.key); continue; }
      array.image.data.set(tile.slice, slot * TEXELS * 2);
      array.addLayerUpdate(slot); // only this slice goes to the GPU
      slots[slot] = tile;
      tile.slot = slot;
      tile.slice = null;
      // Sharpening an area that already has a parent swaps at once; only
      // brand-new areas fade in over the basemap.
      tile.fade = hasParent(tile) ? 255 : 0;
      tile.state = 'ready';
      n++;
    }
    if (n) { array.needsUpdate = true; pagesDirty = true; }
  }

  function writePages(dt) {
    for (const tile of slots) {
      if (tile && tile.fade < 255) {
        tile.fade = Math.min(255, tile.fade + (dt / FADE_MS) * 255);
        pagesDirty = true;
      }
    }
    if (!pagesDirty) return;
    pagesDirty = false;
    pageData.fill(0);
    for (let l = MIN_LEVEL; l <= MAX_LEVEL; l++) { // finer levels overwrite coarser
      const span = 2 ** (MAX_LEVEL - l);
      for (const tile of slots) {
        if (!tile || tile.level !== l) continue;
        for (let y = tile.row * span; y < (tile.row + 1) * span; y++) {
          let i = (y * GRID_W + tile.col * span) * 4;
          for (let x = 0; x < span; x++, i += 4) {
            pageData[i] = tile.slot & 255;
            pageData[i + 1] = tile.slot >> 8;
            pageData[i + 2] = l;
            pageData[i + 3] = Math.max(1, tile.fade);
          }
        }
      }
    }
    pageTable.needsUpdate = true;
  }

  function levelBelowCamera() {
    const lat = Math.asin(eye.y / eye.length()) / Math.PI;
    const lon = Math.atan2(-eye.z, eye.x) / (2 * Math.PI) + 0.5;
    const x = Math.floor(lon * GRID_W) % GRID_W;
    const y = Math.min(GRID_H - 1, Math.floor((0.5 - lat) * GRID_H));
    return pageData[(y * GRID_W + x) * 4 + 2];
  }

  // ---- public --------------------------------------------------------------

  function update({ camera, renderer, enabled, now, dt }) {
    const distance = camera.position.length();
    const on = enabled && distance < START_DISTANCE;
    uniforms.uTileBlend.value = 1 - smooth(2.05, START_DISTANCE - 0.05, distance);
    if (!on) {
      if (active) stop();
      active = false;
      label = 'Global 4K';
      return;
    }
    if (!array) allocate(renderer);
    if (!active) { active = true; lastSelect = -1e9; }
    if (now - lastSelect > 160 && (lastSelect < 0 || camera.position.distanceToSquared(lastEye) > 1e-8)) {
      lastSelect = now;
      lastEye.copy(camera.position);
      select(camera, renderer);
    }
    for (const w of wanted) { const t = tiles.get(w.key); if (t) t.used = now; }
    request(now);
    upload(now);
    writePages(dt);

    let pending = 0;
    for (const w of wanted) {
      const s = tiles.get(w.key)?.state;
      if (!s || s === 'loading' || s === 'decoded') pending++;
    }
    const level = levelBelowCamera();
    label = pending > wanted.length * 0.1 ? 'Refining view…'
      : level ? `NASA Trek / ${kmPerPixel(level).toFixed(2)} km/px` : 'Global 4K';
  }

  function dispose() {
    disposed = true;
    stop();
    ready.length = 0;
    tiles.clear();
    pageTable.dispose();
    array?.dispose();
  }

  return { update, description: () => label, dispose, uniforms };
}