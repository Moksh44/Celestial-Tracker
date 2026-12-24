/**
 * Sparse equirectangular imagery. Level 0 here is our bundled 8K luminance
 * layer. Levels 4..7 are NASA GIBS EPSG:4326 WMTS (not Web Mercator).
 * The 4K base remains bound throughout, including during a failed request.
 */
import * as THREE from 'three';

const COLS = 160; // highest WMTS level, 160 x 80 tiles of 512 x 512 pixels
const ROWS = COLS / 2;
const DAY = 1, NIGHT = 2;
const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/';

function pageUrl(page, useServer) {
  const { layer, level, x, y } = page;
  if (!layer) return new URL(`../detail/map-${y * 8 + x}.webp`, import.meta.url).href;
  const path = `${level}/${y}/${x}`;
  if (useServer) return `/api/tiles/${layer === DAY ? 'day' : 'night'}/${path}`;
  return layer === DAY
    ? `${GIBS}BlueMarble_ShadedRelief/default/500m/${path}.jpeg`
    : `${GIBS}VIIRS_Black_Marble/default/2016-01-01/500m/${path}.png`;
}

function group(samples, level) {
  const cols = level ? 20 << (level - 4) : 8;
  const pages = new Map();
  for (const s of samples) {
    const x = Math.floor(s.u * cols) % cols;
    const y = Math.min(cols / 2 - 1, Math.floor(s.v * cols / 2));
    const id = `${s.layer}/${level}/${y}/${x}`;
    if (!pages.has(id)) {
      pages.set(id, { id, layer: s.layer, level, cols, x, y, score: 0, error: 0, samples: [] });
    }
    const page = pages.get(id);
    page.samples.push(s);
    page.score += s.weight;
    page.error = Math.max(page.error, s.resolution / (cols * 512));
  }
  return [...pages.values()];
}

// Split the patches with the largest projected texels first, leaving the
// foreshortened horizon at a lower level. Stop at the GPU page budget.
function refine(samples, budget) {
  const leaves = group(samples, 4);
  for (;;) {
    let best = -1, priority = 0;
    for (let i = 0; i < leaves.length; i++) {
      const p = leaves[i];
      const rank = (p.error - 1.25) * Math.sqrt(p.score);
      if (p.level < 7 && rank > priority) { best = i; priority = rank; }
    }
    if (best < 0) break;
    const parent = leaves[best];
    const children = group(parent.samples, parent.level + 1);
    if (leaves.length - 1 + children.length > budget) parent.error = 0;
    else leaves.splice(best, 1, ...children);
  }
  return leaves;
}

function visiblePages(camera, height, sun, cloudShift, budget) {
  const local = [], satellite = [];
  const origin = camera.position, outside = origin.lengthSq() - 1;
  const ray = new THREE.Vector3(), hit = new THREE.Vector3();
  const focal = height * camera.projectionMatrix.elements[5] * 0.5;
  const nx = Math.min(56, Math.max(16, Math.ceil(24 * camera.aspect)));
  for (let j = 0; j <= 24; j++) {
    for (let i = 0; i <= nx; i++) {
      const sx = 2 * i / nx - 1, sy = j / 12 - 1;
      ray.set(sx, sy, 0.5).unproject(camera).sub(origin).normalize();
      const t = -origin.dot(ray);
      if (t <= 0 || t * t <= outside) continue;
      const cosine = Math.sqrt(t * t - outside);
      const distance = t - cosine;
      hit.copy(origin).addScaledVector(ray, distance);
      const u = 0.5 + Math.atan2(-hit.z, hit.x) / (2 * Math.PI);
      const v = Math.acos(THREE.MathUtils.clamp(hit.y, -1, 1)) / Math.PI;
      const weight = 1 / (1 + sx * sx + sy * sy);
      local.push({ u, v, weight, resolution: 0, layer: 0 });
      if (cloudShift) local.push({ u: (u + cloudShift + 1) % 1, v, weight, resolution: 0, layer: 0 });

      const resolution = 2 * Math.PI * focal / distance * (0.95 + 0.45 * cosine);
      if (resolution < 8400 || cosine < 0.12) continue;
      const light = hit.dot(sun);
      if (light > -0.13) satellite.push({ u, v, resolution, weight, layer: DAY });
      if (light < 0.075) satellite.push({ u, v, resolution, weight, layer: NIGHT });
    }
  }
  return [group(local, 0), refine(satellite, budget)];
}

function arrayTexture(size, layers) {
  const data = new Uint8Array(size * size * 4 * layers);
  const texture = new THREE.DataArrayTexture(data, size, size, layers);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

// Each array has a bounded LRU working set. Decoded pixels are retained for
// context restoration. Only changed layers are uploaded on the next draw.
class TilePool {
  constructor(size, budget, useServer) {
    this.size = size;
    this.budget = budget;
    this.useServer = useServer;
    this.uniform = { value: arrayTexture(1, 1) };
    this.resident = new Map();
    this.pending = new Map();
    this.wanted = new Map();
    this.canvas = document.createElement('canvas');
    this.context = this.canvas.getContext('2d', { willReadFrequently: true });
    this.canvas.width = size;
    this.canvas.height = size === 1024 ? size * 3 : size;
    this.failures = 0;
    this.retryAt = 0;
  }

  request(pages) {
    const selected = pages.sort((a, b) => b.score - a.score).slice(0, this.budget);
    this.wanted = new Map(selected.map(p => [p.id, p]));
    for (const [id, ctrl] of this.pending) {
      if (!this.wanted.has(id)) ctrl.abort();
    }
    this.pump();
  }

  pump() {
    if (performance.now() < this.retryAt) return;
    const limit = this.size === 1024 ? 2 : 4;
    for (const page of this.wanted.values()) {
      if (this.pending.size >= limit) break;
      if (this.pending.has(page.id) || this.resident.has(page.id) || page.failed) continue;
      const ctrl = new AbortController();
      this.pending.set(page.id, ctrl);
      this.download(page, ctrl);
    }
  }

  async download(page, ctrl) {
    const timeout = setTimeout(() => ctrl.abort(), 11000);
    let image;
    try {
      const response = await fetch(pageUrl(page, this.useServer), { signal: ctrl.signal });
      if (!response.ok) throw new Error(`Tile ${response.status}`);
      image = await createImageBitmap(await response.blob());
      if (image.width !== this.canvas.width || image.height !== this.canvas.height) {
        throw new Error('Wrong satellite image dimensions');
      }
      if (this.wanted.has(page.id)) this.install(page, image);
      this.failures = 0;
    } catch {
      if (this.wanted.has(page.id)) {
        this.wanted.get(page.id).failed = true;
        if (++this.failures >= 4) this.retryAt = performance.now() + 45000;
      }
    } finally {
      clearTimeout(timeout);
      image?.close();
      this.pending.delete(page.id);
      this.pump();
    }
  }

  install(page, image) {
    let slot = this.resident.size;
    if (slot === this.budget) {
      const evict = [...this.resident.values()].filter(p => !this.wanted.has(p.id))
        .sort((a, b) => a.used - b.used)[0];
      if (!evict) return;
      this.resident.delete(evict.id);
      slot = evict.slot;
    }
    if (this.uniform.value.image.width === 1) {
      this.uniform.value.dispose();
      this.uniform.value = arrayTexture(this.size, this.budget);
    }
    const atlas = this.uniform.value;
    this.context.drawImage(image, 0, 0);
    const pixels = this.context.getImageData(0, 0, image.width, image.height).data;
    const stride = this.size * this.size * 4;
    const dest = atlas.image.data.subarray(slot * stride, (slot + 1) * stride);
    if (page.layer) dest.set(pixels);
    else {
      for (let i = 0; i < stride; i += 4) {
        dest[i] = pixels[i];
        dest[i + 1] = pixels[stride + i];
        dest[i + 2] = pixels[stride * 2 + i];
        dest[i + 3] = 255;
      }
    }
    atlas.addLayerUpdate(slot);
    atlas.needsUpdate = true;
    const now = performance.now();
    const { id, layer, level, x, y, cols } = page;
    this.resident.set(id, { id, layer, level, x, y, cols, slot, used: now, since: now });
    this.dirty = true;
  }

  writeIndex(bytes, now) {
    this.dirty = false;
    // Fine pages supersede their parents, which remain usable during a zoom.
    for (const p of [...this.resident.values()].sort((a, b) => a.level - b.level)) {
      if (this.wanted.has(p.id)) p.used = now;
      const fade = Math.round(255 * THREE.MathUtils.smoothstep(now - p.since, 0, 360));
      if (fade < 255) this.dirty = true;
      const scale = COLS / p.cols;
      const top = p.layer * ROWS + p.y * scale;
      for (let row = top; row < top + scale; row++) {
        let k = (row * COLS + p.x * scale) * 4;
        for (let col = 0; col < scale; col++, k += 4) {
          bytes[k] = p.slot + 1;
          bytes[k + 1] = p.cols;
          bytes[k + 2] = fade;
        }
      }
    }
  }
}

export function createDetail(useServer) {
  const small = (navigator.deviceMemory ?? 8) <= 4 || matchMedia('(pointer:coarse)').matches;
  const local = new TilePool(1024, small ? 6 : 10, false);
  const nasa = new TilePool(512, small ? 28 : 48, useServer);
  const bytes = new Uint8Array(COLS * ROWS * 3 * 4);
  const pages = new THREE.DataTexture(bytes, COLS, ROWS * 3);
  pages.needsUpdate = true;
  const previous = new THREE.Matrix4();
  let changedAt = 0, plannedAt = -Infinity, near = false, continuous = false;

  function update(camera, height, sun, shift, now) {
    if (camera.position.length() >= 2.55) {
      if (near) {
        local.request([]);
        nasa.request([]);
        near = false;
        plannedAt = -Infinity;
      }
      return false;
    }
    near = true;
    const view = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (view.elements.some((n, i) => Math.abs(n - previous.elements[i]) > 0.003)) {
      changedAt = now;
      previous.copy(view);
    }
    // Wait for wheel/preset motion to settle before starting network requests.
    const due = continuous ? now - plannedAt > 1000
      : now - changedAt > 130 && (changedAt > plannedAt || now - plannedAt > 4000);
    if (due) {
      const [base, remote] = visiblePages(camera, height, sun, shift, nasa.budget);
      local.request(base);
      nasa.request(remote);
      plannedAt = now;
    }
    if (!local.dirty && !nasa.dirty) return false;
    bytes.fill(0);
    local.writeIndex(bytes, now);
    nasa.writeIndex(bytes, now);
    pages.needsUpdate = true;
    return true;
  }

  function description() {
    if (!near) return 'Global 4K';
    if (nasa.pending.size || local.pending.size) return 'Refining view...';
    let cols = 0;
    for (const page of nasa.resident.values()) {
      if (nasa.wanted.has(page.id)) cols = Math.max(cols, page.cols);
    }
    if (cols) return `NASA / ${(40075 / (cols * 512)).toFixed(2)} km/px`;
    return local.resident.size ? 'Local 8K' : 'Global 4K';
  }

  return {
    update, description,
    setContinuous(on) { continuous = on; plannedAt = -Infinity; },
    // Same virtual-page addressing as samplePage() for non-WebGL browsers.
    offset(u, v, layer) {
      const index = ((Math.min(ROWS - 1, Math.floor(v * ROWS)) + layer * ROWS) * COLS + Math.floor(u * COLS)) * 4;
      const slot = bytes[index] - 1;
      if (slot < 0) return -1;
      const width = bytes[index + 1];
      const size = layer ? 512 : 1024;
      const x = Math.floor(u * width * size) % size;
      const y = Math.floor(v * width * 0.5 * size) % size;
      return (slot * size * size + y * size + x) * 4;
    },
    dispose() {
      for (const pool of [local, nasa]) {
        pool.request([]);
        pool.uniform.value.dispose();
      }
      pages.dispose();
    },
    uniforms: { uLocal: local.uniform, uSatellite: nasa.uniform, uPages: { value: pages } },
  };
}