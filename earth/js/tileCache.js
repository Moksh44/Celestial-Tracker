// Compressed tile images: a small memory LRU in front of the browser's Cache Storage.
const NAME = 'sat-tiles-v1';
const MEMORY_BYTES = 64e6;
const DISK_TILES = 2500; // oldest stored are removed first
const memory = new Map();
let bytes = 0, writes = 0, disk;

const open = () => disk ??= (globalThis.caches
  ? caches.open(NAME).catch(() => null) : Promise.resolve(null));

function forget(url) {
  const blob = memory.get(url);
  if (blob) { bytes -= blob.size; memory.delete(url); }
}

function remember(url, blob) {
  forget(url);
  memory.set(url, blob);
  bytes += blob.size;
  for (const key of memory.keys()) {
    if (bytes <= MEMORY_BYTES) break;
    forget(key);
  }
}

export const inMemory = url => memory.has(url);

export async function getTile(url) {
  let blob = memory.get(url);
  if (!blob) {
    try { blob = await (await (await open())?.match(url))?.blob(); } catch { /* use network */ }
  }
  if (blob) remember(url, blob);
  return blob ?? null;
}

export async function putTile(url, blob, persist) {
  remember(url, blob);
  if (!persist) return;
  try {
    const cache = await open();
    if (!cache) return;
    await cache.put(url, new Response(blob));
    if (writes++ % 100 === 0) {
      const keys = await cache.keys();
      await Promise.all(keys.slice(0, Math.max(0, keys.length - DISK_TILES)).map(k => cache.delete(k)));
    }
  } catch { /* quota or private mode: memory still works */ }
}

export async function dropTile(url) {
  forget(url);
  try { await (await open())?.delete(url); } catch { /* ignore */ }
}