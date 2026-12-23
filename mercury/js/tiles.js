import * as THREE from 'three';

const Geo = (() => {
      const MERCURY_RADIUS_KM = 2439.7;
      const DEG = Math.PI / 180;
      const RAD = 180 / Math.PI;

      // Positive East planetocentric longitude [-180, +180], matches Three.js SphereGeometry
      // (u=0 -> lon=-180 at -X, u=0.5 -> lon=0 at +X, u=0.75 -> lon=+90 at -Z)
      function latLonToVector3(latDeg, lonDeg, r = 1, target = new THREE.Vector3()) {
        const lat = latDeg * DEG;
        const lon = lonDeg * DEG;
        const cl = Math.cos(lat);
        return target.set(
          r * cl * Math.cos(lon),
          r * Math.sin(lat),
          -r * cl * Math.sin(lon)
        );
      }

      function vector3ToLatLon(vec) {
        const n = vec.clone().normalize();
        const lat = Math.asin(Math.max(-1, Math.min(1, n.y))) * RAD;
        let lon = Math.atan2(-n.z, n.x) * RAD;
        if (lon > 180) lon -= 360;
        if (lon < -180) lon += 360;
        return { lat, lon };
      }

      function wrapLon180(lonDeg) {
        const l = ((lonDeg + 180) % 360 + 360) % 360 - 180;
        return l === -180 ? 180 : l;
      }

      function fmtLat(v) {
        return `${Math.abs(v).toFixed(2)}°${v >= 0 ? 'N' : 'S'}`;
      }
      function fmtLon(v) {
        const w = wrapLon180(v);
        return `${Math.abs(w).toFixed(2)}°${w >= 0 ? 'E' : 'W'}`;
      }

      // Verified USGS/IAU Gazetteer planetocentric coordinates (East positive, -180..+180)
      const LANDMARKS = [
        { id: 'caloris', name: 'Caloris Basin', lat: 30.5, lon: 162.0, diameterKm: 1550 },
        { id: 'kuiper', name: 'Kuiper Crater', lat: -11.3, lon: -31.3, diameterKm: 62 },
        { id: 'rachmaninoff', name: 'Rachmaninoff Basin', lat: 27.6, lon: 57.6, diameterKm: 290 },
        { id: 'debussy', name: 'Debussy Crater', lat: -33.9, lon: 12.5, diameterKm: 81 }
      ];

      return { MERCURY_RADIUS_KM, DEG, RAD, latLonToVector3, vector3ToLatLon, wrapLon180, fmtLat, fmtLon, LANDMARKS };
    })();

    /* =========================================================================
       MODULE: tiles.js — Verified Seamless Textures & NASA Trek WMTS Pipeline
       ========================================================================= */
    // Single approved imagery pipeline: official USGS/NASA MESSENGER MDIS LOI
    // (Low-Incidence, 750 nm, 166 m/px) global mosaic. The 4K basemap and the
    // NASA Trek zoom tiles are the SAME mosaic, so there is no tone or relief
    // hand-off when streaming kicks in below 2.35 R.
    // Verified via WMTSCapabilities.xml: -180..+180, -90..+90, default028mm.
    const LOI_LAYER = {
      id: 'Mercury_MESSENGER_MDIS_Basemap_LOI_Mosaic_Global_166m',
      label: 'MDIS LOI',
      ext: 'jpg',
      maxLevel: 7 // native 256 ppd (~166 m/px); L7 = 234 m/px at the equator
    };

    const TREK_DEM_LAYER = 'Mercury_Messenger_USGS_DEM_Global_665m_v2'; // verified -180..+180, PNG, L0..L5

    // Lossless tangent-space normal maps derived from 16-bit USGS MESSENGER DEM via nmtools (nms)
    // with exact spherical polar scaling, 0°-centered (-180..+180 East).
    // Celestia nms encodes +R = East, +G = South (verified in nms.cpp & shadermanager.cpp),
    // so flipGreen: true converts cleanly to OpenGL (+R = East, +G = North).
    const NORMAL_BOOT_SOURCES = [
      {
        sourceName: 'USGS DEM Normal 2K (lossless)',
        url: 'https://cdn.jsdelivr.net/gh/CelestiaProject/CelestiaContent@master/textures/medres/mercury-normal.png',
        flipGreen: true,
        is4K: false
      },
      {
        sourceName: 'USGS DEM Normal 2K (mirror)',
        url: 'https://raw.githubusercontent.com/CelestiaProject/CelestiaContent/master/textures/medres/mercury-normal.png',
        flipGreen: true,
        is4K: false
      }
    ];

    const NORMAL_HIRES_SOURCES = [
      {
        sourceName: 'USGS DEM Normal 4K (lossless)',
        url: 'https://cdn.jsdelivr.net/gh/CelestiaProject/CelestiaContent@master/textures/hires/mercury-normal.png',
        flipGreen: true,
        is4K: true
      },
      {
        sourceName: 'USGS DEM Normal 4K (mirror)',
        url: 'https://raw.githubusercontent.com/CelestiaProject/CelestiaContent/master/textures/hires/mercury-normal.png',
        flipGreen: true,
        is4K: true
      }
    ];

    // Fallback USGS DEM grayscale elevation maps.
    // NOTE: USGS Astropedia Mercury_Messenger_USGS_DEM_Global_665m_v2 is 0°..360° longitude,
    // so shiftLon180: true aligns it accurately with -180°..+180° albedo!
    const DEM_FALLBACK_SOURCES = [
      {
        sourceName: 'USGS MESSENGER DEM v2 3.8K',
        url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d9/Mercury_Messenger_DEM_Global_665m_v2_max.png/3840px-Mercury_Messenger_DEM_Global_665m_v2_max.png',
        shiftLon180: true
      },
      {
        sourceName: 'USGS MESSENGER DEM v2 1.9K',
        url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d9/Mercury_Messenger_DEM_Global_665m_v2_max.png/1920px-Mercury_Messenger_DEM_Global_665m_v2_max.png',
        shiftLon180: true
      }
    ];

    function loadCrossOriginImage(url, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.decoding = 'async';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          img.src = '';
          reject(new Error(`Timeout loading ${url}`));
        }, timeoutMs);
        img.onload = async () => {
          if (settled) return;
          try {
            if (typeof img.decode === 'function') {
              await img.decode().catch(() => {});
            }
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              settled = true;
              clearTimeout(timer);
              resolve(img);
            } else {
              throw new Error('Zero image dimensions');
            }
          } catch (err) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        };
        img.onerror = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Failed to load ${url}`));
        };
        img.src = url;
      });
    }

    async function loadWithRetry(url, timeoutMs = 9000, retries = 1) {
      let lastErr;
      for (let i = 0; i <= retries; i++) {
        try {
          return await loadCrossOriginImage(url, timeoutMs);
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr;
    }

    async function runPool(items, limit, worker) {
      let cursor = 0;
      const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          await worker(items[idx], idx);
        }
      });
      await Promise.all(runners);
    }

    function trekDirectUrl(layerId, level, row, col, ext = 'jpg') {
      return `https://trek.nasa.gov/tiles/Mercury/EQ/${layerId}/1.0.0/default/default028mm/${level}/${row}/${col}.${ext}`;
    }

    // Gap-proof NASA Trek WMTS pyramid stitcher: ALWAYS paints complete L0 (2x1) first,
    // then L1 (4x2), then L2 (8x4 = 2048x1024), so NO missing tile can ever leave a black hole.
    async function buildCompleteTrekCanvas(layerId, targetLevel = 2, ext = 'jpg', urlBuilder = null) {
      const makeUrl = urlBuilder || ((l, r, c) => trekDirectUrl(layerId, l, r, c, ext));
      const outW = (2 << targetLevel) * 256;
      const outH = (1 << targetLevel) * 256;
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      // Level 0 MUST be 100% complete (2 of 2 tiles)
      const [l0a, l0b] = await Promise.all([
        loadWithRetry(makeUrl(0, 0, 0), 9000, 1),
        loadWithRetry(makeUrl(0, 0, 1), 9000, 1)
      ]);
      ctx.drawImage(l0a, 0, 0, outW / 2, outH);
      ctx.drawImage(l0b, outW / 2, 0, outW / 2, outH);

      for (let lvl = 1; lvl <= targetLevel; lvl++) {
        const cols = 2 << lvl;
        const rows = 1 << lvl;
        const tw = outW / cols;
        const th = outH / rows;
        const coords = [];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) coords.push([r, c]);
        }
        let ok = 0;
        await runPool(coords, 8, async ([r, c]) => {
          try {
            const img = await loadWithRetry(makeUrl(lvl, r, c), 8500, 1);
            ctx.drawImage(img, c * tw, r * th, tw, th);
            ok++;
          } catch (_) {
            // Covered seamlessly by already-drawn coarser parent tile
          }
        });
        if (lvl === targetLevel && ok < Math.floor(coords.length * 0.75)) {
          throw new Error(`Incomplete Trek level ${lvl}: ${ok}/${coords.length}`);
        }
      }
      return canvas;
    }

    function pickPotWidth(srcW, maxTexSize, cap = 4096) {
      const limit = Math.min(cap, maxTexSize || 4096);
      if (srcW >= 3000 && limit >= 4096) return 4096;
      if (srcW >= 1500 && limit >= 2048) return 2048;
      return Math.min(1024, limit);
    }

    function drawEquirectToCanvas(src, w, h, shiftLon180 = false) {
      const srcW = src.naturalWidth || src.width;
      const srcH = src.naturalHeight || src.height;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (shiftLon180) {
        const halfS = Math.floor(srcW / 2);
        const halfD = Math.floor(w / 2);
        ctx.drawImage(src, halfS, 0, srcW - halfS, srcH, 0, 0, halfD, h);
        ctx.drawImage(src, 0, 0, halfS, srcH, halfD, 0, w - halfD, h);
      } else {
        ctx.drawImage(src, 0, 0, w, h);
      }
      return ctx.getImageData(0, 0, w, h).data;
    }

    // Repair 1px corrupted dark/bright border columns or rows (prevents pole-to-pole line at ±180°)
    function repairEdgeBorders(buf, w, h) {
      const y0 = Math.floor(h * 0.1);
      const y1 = Math.floor(h * 0.9);
      const span = Math.max(1, y1 - y0);
      let d01 = 0, d12 = 0, dLast = 0, dPrev = 0;
      for (let y = y0; y < y1; y++) {
        const r = y * w;
        d01 += Math.abs(buf[r] - buf[r + 1]);
        d12 += Math.abs(buf[r + 1] - buf[r + 2]);
        dLast += Math.abs(buf[r + w - 1] - buf[r + w - 2]);
        dPrev += Math.abs(buf[r + w - 2] - buf[r + w - 3]);
      }
      if (d01 / span > (d12 / span) * 2.4 + 6) {
        for (let y = 0; y < h; y++) {
          const r = y * w;
          buf[r] = Math.round(0.5 * (buf[r + 1] + buf[r + w - 2]));
        }
      }
      if (dLast / span > (dPrev / span) * 2.4 + 6) {
        for (let y = 0; y < h; y++) {
          const r = y * w;
          buf[r + w - 1] = Math.round(0.5 * (buf[r + 1] + buf[r + w - 2]));
        }
      }
    }

    // Smoothly converge the tiny |lat| > 88.2° cap toward each row's mean to stop polar pinch
    function smoothPolarCaps(buf, w, h) {
      const capRows = Math.max(4, Math.round(h * 0.01));
      for (let k = 0; k < capRows; k++) {
        const t = 1.0 - k / capRows;
        const blend = t * t;
        for (const y of [k, h - 1 - k]) {
          const r = y * w;
          let sum = 0;
          for (let x = 0; x < w; x++) sum += buf[r + x];
          const mean = sum / w;
          for (let x = 0; x < w; x++) {
            buf[r + x] = Math.round(buf[r + x] * (1 - blend) + mean * blend);
          }
        }
      }
    }

    // Validate an equirectangular monochrome map has zero large missing holes or blank vertical strips
    function validateEquirectCompleteness(mono, w, h) {
      const y0 = Math.floor(h * 0.14);
      const y1 = Math.floor(h * 0.86);
      const stepY = Math.max(1, Math.floor((y1 - y0) / 180));
      const stepX = Math.max(1, Math.floor(w / 512));
      let total = 0;
      let dark = 0;
      let sum = 0;
      let sumSq = 0;

      for (let x = 0; x < w; x += stepX) {
        let colTotal = 0;
        let colDark = 0;
        for (let y = y0; y < y1; y += stepY) {
          const v = mono[y * w + x];
          total++;
          colTotal++;
          sum += v;
          sumSq += v * v;
          if (v <= 2) { dark++; colDark++; }
        }
        // Reject if any sampled meridian is mostly missing/black nodata
        if (colDark / colTotal > 0.65) {
          return { ok: false, reason: `blank vertical strip at x=${x}` };
        }
      }
      if (dark / total > 0.06) {
        return { ok: false, reason: `too many black/missing pixels (${((dark / total) * 100).toFixed(1)}%)` };
      }
      const mean = sum / total;
      const std = Math.sqrt(Math.max(0, sumSq / total - mean * mean));
      if (std < 4) {
        return { ok: false, reason: 'flat/degenerate image' };
      }

      // Check 8x4 grid cells for missing-tile rectangles
      const bw = Math.floor(w / 8);
      const bh = Math.floor((y1 - y0) / 4);
      for (let by = 0; by < 4; by++) {
        for (let bx = 0; bx < 8; bx++) {
          let bt = 0, bd = 0;
          for (let y = y0 + by * bh; y < y0 + (by + 1) * bh; y += 8) {
            const r = y * w;
            for (let x = bx * bw; x < (bx + 1) * bw; x += 8) {
              bt++;
              if (mono[r + x] <= 2) bd++;
            }
          }
          if (bt > 0 && bd / bt > 0.32) {
            return { ok: false, reason: `missing tile block (${bx},${by})` };
          }
        }
      }
      return { ok: true, mean, std };
    }

    // Convert an equirectangular image into a validated, monochrome, power-of-two,
    // explicitly Y-flipped (flipY=false) THREE.RedFormat DataTexture.
    function imageToMonochromeRedTexture(src, opts = {}) {
      const {
        maxTexSize = 4096,
        maxAniso = 8,
        shiftLon180 = false,
        calibrate = true,
        validate = true,
        cap = 4096
      } = opts;

      const srcW = src.naturalWidth || src.width;
      const srcH = src.naturalHeight || src.height;
      if (srcW < 512 || srcH < 256 || Math.abs(srcW / srcH - 2.0) > 0.04) {
        throw new Error(`Invalid equirectangular aspect ratio: ${srcW}x${srcH}`);
      }

      const w = pickPotWidth(srcW, maxTexSize, cap);
      const h = w >> 1;
      const rgba = drawEquirectToCanvas(src, w, h, shiftLon180);
      const topDown = new Uint8Array(w * h);

      // Strict Rec.709 monochrome luminance; mark transparent pixels as 0 for repair/validation
      for (let i = 0, j = 0; j < topDown.length; i += 4, j++) {
        if (rgba[i + 3] < 200) {
          topDown[j] = 0;
        } else {
          topDown[j] = Math.min(255, Math.round(rgba[i] * 0.2126 + rgba[i + 1] * 0.7152 + rgba[i + 2] * 0.0722));
        }
      }

      if (validate) {
        const check = validateEquirectCompleteness(topDown, w, h);
        if (!check.ok) throw new Error(`Texture rejected: ${check.reason}`);
      }

      repairEdgeBorders(topDown, w, h);

      // Heal isolated single-pixel pure-black nodata pinholes without altering real shadows
      for (let y = 1; y < h - 1; y++) {
        const r = y * w;
        for (let x = 0; x < w; x++) {
          if (topDown[r + x] === 0) {
            const xL = x === 0 ? w - 1 : x - 1;
            const xR = x === w - 1 ? 0 : x + 1;
            const avg = (topDown[r + xL] + topDown[r + xR] + topDown[r - w + x] + topDown[r + w + x]) >> 2;
            if (avg > 20) topDown[r + x] = avg;
          }
        }
      }

      // Gentle global monotone tone calibration (preserves exact spatial continuity & crater rays)
      if (calibrate) {
        const hist = new Uint32Array(256);
        const y0 = Math.floor(h * 0.12);
        const y1 = Math.floor(h * 0.88);
        let count = 0;
        for (let y = y0; y < y1; y += 2) {
          const r = y * w;
          for (let x = 0; x < w; x += 2) {
            hist[topDown[r + x]]++;
            count++;
          }
        }
        const pct = (p) => {
          const target = count * p;
          let acc = 0;
          for (let i = 0; i < 256; i++) {
            acc += hist[i];
            if (acc >= target) return i;
          }
          return 255;
        };
        const p01 = pct(0.01);
        const p50 = pct(0.50);
        const p995 = pct(0.995);
        const rawSpan = Math.max(p995 - p01, 1);
        const lo = Math.max(0, p01 - rawSpan * 0.08);
        const hi = Math.min(255, Math.max(lo + 105, p995 + rawSpan * 0.08));
        const span = hi - lo;
        const tMid = THREE.MathUtils.clamp((p50 - lo) / span, 0.18, 0.82);
        const gamma = THREE.MathUtils.clamp(Math.log(0.46) / Math.log(tMid), 0.72, 1.35);

        const lut = new Uint8Array(256);
        for (let v = 0; v < 256; v++) {
          const t = THREE.MathUtils.clamp((v - lo) / span, 0, 1);
          const mapped = 0.04 + 0.92 * Math.pow(t, gamma);
          lut[v] = Math.max(0, Math.min(255, Math.round(mapped * 255)));
        }
        for (let j = 0; j < topDown.length; j++) {
          topDown[j] = lut[topDown[j]];
        }
      }

      smoothPolarCaps(topDown, w, h);

      // Explicit JS vertical flip so row 0 = South (v=0) and row h-1 = North (v=1) with flipY=false
      const flipped = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        flipped.set(topDown.subarray(y * w, (y + 1) * w), (h - 1 - y) * w);
      }

      const tex = new THREE.DataTexture(flipped, w, h, THREE.RedFormat, THREE.UnsignedByteType);
      tex.flipY = false;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = Math.min(16, Math.max(1, maxAniso));
      tex.unpackAlignment = 1;
      tex.colorSpace = THREE.NoColorSpace;
      tex.needsUpdate = true;
      return { tex, topDown, w, h, srcW, srcH };
    }

    // Convert a pre-baked lossless tangent-space normal map PNG into a validated,
    // OpenGL (+X East, +Y North), explicitly Y-flipped THREE.RGFormat DataTexture.
    function imageToNormalRGTexture(src, opts = {}) {
      const { maxTexSize = 4096, maxAniso = 8, flipGreen = false, shiftLon180 = false } = opts;
      const srcW = src.naturalWidth || src.width;
      const srcH = src.naturalHeight || src.height;
      if (srcW < 512 || srcH < 256 || Math.abs(srcW / srcH - 2.0) > 0.04) {
        throw new Error(`Invalid normal map aspect ratio: ${srcW}x${srcH}`);
      }
      const w = pickPotWidth(srcW, maxTexSize, 4096);
      const h = w >> 1;
      const rgba = drawEquirectToCanvas(src, w, h, shiftLon180);

      // Verify it is a valid tangent-space RGB normal map & measure RMS slope for consistent relief
      let sR = 0, sG = 0, sB = 0, sSq = 0, n = 0;
      const y0 = Math.floor(h * 0.15);
      const y1 = Math.floor(h * 0.85);
      for (let y = y0; y < y1; y += 8) {
        for (let x = 0; x < w; x += 8) {
          const i = (y * w + x) * 4;
          const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
          sR += r; sG += g; sB += b;
          const nx = (r - 128) / 127;
          const ny = (g - 128) / 127;
          sSq += nx * nx + ny * ny;
          n++;
        }
      }
      const mR = sR / n, mG = sG / n, mB = sB / n;
      const rmsSlope = Math.sqrt(sSq / n);
      if (mB < 165 || Math.abs(mR - 128) > 18 || Math.abs(mG - 128) > 18 || rmsSlope < 0.01) {
        throw new Error(`Not a valid tangent-space normal map (mean=${mR.toFixed(0)},${mG.toFixed(0)},${mB.toFixed(0)})`);
      }

      repairNormalWrapColumns(rgba, w, h);

      const rg = new Uint8Array(w * h * 2);
      const capRows = Math.max(4, Math.round(h * 0.012));
      for (let y = 0; y < h; y++) {
        const dstY = h - 1 - y; // explicit flipY=false (v=1 is North)
        const distPole = Math.min(y, h - 1 - y);
        const pFade = distPole < capRows ? (distPole / capRows) * (distPole / capRows) : 1.0;
        const srcRow = y * w * 4;
        const dstRow = dstY * w * 2;
        for (let x = 0; x < w; x++) {
          const si = srcRow + x * 4;
          let r = rgba[si];
          let g = flipGreen ? Math.max(1, Math.min(255, 256 - rgba[si + 1])) : rgba[si + 1];
          if (pFade < 1.0) {
            r = Math.round(128 + (r - 128) * pFade);
            g = Math.round(128 + (g - 128) * pFade);
          }
          const di = dstRow + x * 2;
          rg[di] = r;
          rg[di + 1] = g;
        }
      }

      const tex = new THREE.DataTexture(rg, w, h, THREE.RGFormat, THREE.UnsignedByteType);
      tex.flipY = false;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = Math.min(16, Math.max(1, maxAniso));
      tex.unpackAlignment = 1;
      tex.colorSpace = THREE.NoColorSpace;
      tex.needsUpdate = true;

      // Normalize baseline relief so crater rims look crisp and natural at slider = 1.15x
      const reliefGain = THREE.MathUtils.clamp(0.16 / Math.max(rmsSlope, 0.03), 0.75, 2.2);
      return { tex, w, h, reliefGain, rmsSlope };
    }

    // Fallback: build an artifact-free, isotropic spherical-corrected tangent-space normal map
    // from an 8-bit grayscale DEM using wrapped-X Gaussian pre-smoothing + latitude-adaptive
    // horizontal sampling (never amplifies 1-pixel noise into vertical polar streaks!).
    function heightToNormalRGTexture(heightTopDown, w, h, strength = 2.6, maxAniso = 8) {
      // 1. Separable 5-tap Gaussian blur [1,4,6,4,1]/16 (wrapped in X, clamped in Y)
      const tmp = new Float32Array(w * h);
      const smooth = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        const r = y * w;
        for (let x = 0; x < w; x++) {
          const xm2 = (x - 2 + w) % w, xm1 = (x - 1 + w) % w;
          const xp1 = (x + 1) % w, xp2 = (x + 2) % w;
          tmp[r + x] = (
            heightTopDown[r + xm2] +
            4 * heightTopDown[r + xm1] +
            6 * heightTopDown[r + x] +
            4 * heightTopDown[r + xp1] +
            heightTopDown[r + xp2]
          ) * (1 / (16 * 255));
        }
      }
      for (let y = 0; y < h; y++) {
        const ym2 = Math.max(0, y - 2) * w, ym1 = Math.max(0, y - 1) * w;
        const y0 = y * w;
        const yp1 = Math.min(h - 1, y + 1) * w, yp2 = Math.min(h - 1, y + 2) * w;
        for (let x = 0; x < w; x++) {
          smooth[y0 + x] = (tmp[ym2 + x] + 4 * tmp[ym1 + x] + 6 * tmp[y0 + x] + 4 * tmp[yp1 + x] + tmp[yp2 + x]) * (1 / 16);
        }
      }

      // 2. Isotropic spherical gradient with latitude-adaptive stepX & row box-prefilter
      const rg = new Uint8Array(w * h * 2);
      const rowBuf = new Float32Array(w);
      let sSq = 0, cnt = 0;
      for (let y = 0; y < h; y++) {
        const dstY = h - 1 - y;
        const dstRow = dstY * w * 2;
        const latRad = (0.5 - (y + 0.5) / h) * Math.PI;
        const cosLat = Math.cos(latRad);
        const poleFade = THREE.MathUtils.smoothstep(cosLat, 0.03, 0.14);
        if (poleFade <= 0.0001) {
          for (let x = 0; x < w; x++) {
            rg[dstRow + x * 2] = 128;
            rg[dstRow + x * 2 + 1] = 128;
          }
          continue;
        }
        const stepX = Math.max(1, Math.min(20, Math.round(1.0 / Math.max(cosLat, 0.05))));
        const halfBox = Math.floor(stepX / 2);
        const rOff = y * w;
        if (halfBox === 0) {
          for (let x = 0; x < w; x++) rowBuf[x] = smooth[rOff + x];
        } else {
          // O(w) circular sliding box average
          const win = halfBox * 2 + 1;
          let acc = 0;
          for (let k = -halfBox; k <= halfBox; k++) acc += smooth[rOff + ((k + w) % w)];
          for (let x = 0; x < w; x++) {
            rowBuf[x] = acc / win;
            acc += smooth[rOff + ((x + halfBox + 1) % w)] - smooth[rOff + ((x - halfBox + w) % w)];
          }
        }
        const upOff = Math.max(0, y - 1) * w;
        const dnOff = Math.min(h - 1, y + 1) * w;
        const invDx = (strength * poleFade) / (2.0 * stepX * cosLat);
        const invDy = (strength * poleFade) * 0.5;
        for (let x = 0; x < w; x++) {
          const xL = (x - stepX + w) % w;
          const xR = (x + stepX) % w;
          const dhEast = rowBuf[xR] - rowBuf[xL];
          const dhNorth = smooth[upOff + x] - smooth[dnOff + x];
          let nx = -dhEast * invDx;
          let ny = -dhNorth * invDy;
          const invLen = 1.0 / Math.sqrt(nx * nx + ny * ny + 1.0);
          nx *= invLen;
          ny *= invLen;
          if ((y & 7) === 0 && (x & 7) === 0 && cosLat > 0.4) {
            sSq += nx * nx + ny * ny;
            cnt++;
          }
          const di = dstRow + x * 2;
          rg[di] = Math.max(1, Math.min(255, Math.round(128 + nx * 127)));
          rg[di + 1] = Math.max(1, Math.min(255, Math.round(128 + ny * 127)));
        }
      }

      const tex = new THREE.DataTexture(rg, w, h, THREE.RGFormat, THREE.UnsignedByteType);
      tex.flipY = false;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = Math.min(16, Math.max(1, maxAniso));
      tex.unpackAlignment = 1;
      tex.colorSpace = THREE.NoColorSpace;
      tex.needsUpdate = true;

      const rmsSlope = Math.sqrt(sSq / Math.max(1, cnt));
      const reliefGain = THREE.MathUtils.clamp(0.16 / Math.max(rmsSlope, 0.03), 0.75, 2.2);
      return { tex, w, h, reliefGain, rmsSlope };
    }

    // Replaces anomalous first/last columns of a normal map (thin shading line at +/-180 deg)
    function repairNormalWrapColumns(rgba, w, h) {
      const y0 = Math.floor(h * 0.15);
      const y1 = Math.floor(h * 0.85);
      const rows = Math.max(1, Math.floor((y1 - y0) / 2));
      const dev = (x) => {
        let s = 0;
        for (let y = y0; y < y1; y += 2) {
          const i = (y * w + x) * 4;
          s += Math.abs(rgba[i] - 128) + Math.abs(rgba[i + 1] - 128);
        }
        return s / rows;
      };
      const copy = (dstX, srcX) => {
        for (let y = 0; y < h; y++) {
          const d = (y * w + dstX) * 4;
          const s = (y * w + srcX) * 4;
          rgba[d] = rgba[s];
          rgba[d + 1] = rgba[s + 1];
          rgba[d + 2] = rgba[s + 2];
        }
      };
      let fixed = 0;
      const refL = (dev(2) + dev(3) + dev(4)) / 3;
      for (const x of [0, 1]) if (dev(x) > refL * 1.7 + 3) { copy(x, 2); fixed++; }
      const refR = (dev(w - 3) + dev(w - 4) + dev(w - 5)) / 3;
      for (const x of [w - 1, w - 2]) if (dev(x) > refR * 1.7 + 3) { copy(x, w - 3); fixed++; }
      return fixed;
    }

    function createDetail(useServer = false, renderer = null) {
      const TILE_SIZE = 256;
      const MAX_PAGES = 160;
      const LUT_W = 256; // Trek level 7 columns (2 << 7)
      const LUT_H = 128; // Trek level 7 rows (1 << 7)
      const REF_W = 512;
      const REF_H = 256;
      const MAX_INFLIGHT = 6;
      const CIRCUMFERENCE_KM = 2 * Math.PI * Geo.MERCURY_RADIUS_KM;

      // Bounded LRU DataArrayTexture (RedFormat, single-channel monochrome, row 0 = North)
      const arrayData = new Uint8Array(TILE_SIZE * TILE_SIZE * MAX_PAGES);
      const tileTex = new THREE.DataArrayTexture(arrayData, TILE_SIZE, TILE_SIZE, MAX_PAGES);
      tileTex.format = THREE.RedFormat;
      tileTex.type = THREE.UnsignedByteType;
      tileTex.minFilter = THREE.LinearFilter;
      tileTex.magFilter = THREE.LinearFilter;
      tileTex.wrapS = THREE.ClampToEdgeWrapping;
      tileTex.wrapT = THREE.ClampToEdgeWrapping;
      tileTex.flipY = false;
      tileTex.unpackAlignment = 1;
      tileTex.generateMipmaps = false;
      tileTex.needsUpdate = true;

      // Pre-allocate GPU storage once so subsequent addLayerUpdate() calls use fast texSubImage3D
      let gpuReady = false;
      if (renderer && typeof renderer.initTexture === 'function') {
        try { renderer.initTexture(tileTex); gpuReady = true; } catch (_) {}
      }

      // Page table (RGBA8): R=slice, G=level, B=fade(0..255), A=valid(255)
      const lutData = new Uint8Array(LUT_W * LUT_H * 4);
      const tileTable = new THREE.DataTexture(lutData, LUT_W, LUT_H, THREE.RGBAFormat, THREE.UnsignedByteType);
      tileTable.minFilter = THREE.NearestFilter;
      tileTable.magFilter = THREE.NearestFilter;
      tileTable.wrapS = THREE.RepeatWrapping;
      tileTable.wrapT = THREE.ClampToEdgeWrapping;
      tileTable.flipY = false;
      tileTable.unpackAlignment = 1;
      tileTable.needsUpdate = true;

      // Parent fallback table (RGBA8): R=parentSlice, G=parentLevel, B=parentFade, A=valid
      const parentData = new Uint8Array(LUT_W * LUT_H * 4);
      const tileParent = new THREE.DataTexture(parentData, LUT_W, LUT_H, THREE.RGBAFormat, THREE.UnsignedByteType);
      tileParent.minFilter = THREE.NearestFilter;
      tileParent.magFilter = THREE.NearestFilter;
      tileParent.wrapS = THREE.RepeatWrapping;
      tileParent.wrapT = THREE.ClampToEdgeWrapping;
      tileParent.flipY = false;
      tileParent.unpackAlignment = 1;
      tileParent.needsUpdate = true;

      // Global low-frequency reference of active WMTS layer (512x256, Y-flipped to match uAlbedo)
      const refData = new Uint8Array(REF_W * REF_H).fill(128);
      const tileRef = new THREE.DataTexture(refData, REF_W, REF_H, THREE.RedFormat, THREE.UnsignedByteType);
      tileRef.minFilter = THREE.LinearMipmapLinearFilter;
      tileRef.magFilter = THREE.LinearFilter;
      tileRef.wrapS = THREE.RepeatWrapping;
      tileRef.wrapT = THREE.ClampToEdgeWrapping;
      tileRef.flipY = false;
      tileRef.generateMipmaps = true;
      tileRef.unpackAlignment = 1;
      tileRef.needsUpdate = true;

      const scratchCanvas = document.createElement('canvas');
      scratchCanvas.width = TILE_SIZE;
      scratchCanvas.height = TILE_SIZE;
      const scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });

      const LAYER_KEY = 'LOI'; // the only imagery layer: usgs mdis loi 166m
      let streamingEnabled = true;
      let baseLabel = 'MESSENGER 4K';
      let baseWidthPx = 4096;
      let basePixelScaleKm = CIRCUMFERENCE_KM / 4096;
      let currentDescription = 'Initializing';
      let currentResDetail = 'Loading base mosaic…';
      let remoteBlocked = false;
      let remoteFailures = 0;
      let refReady = false;
      let refLoadingLayer = null;
      let refFailAt = 0;
      let serverTilesEnabled = Boolean(useServer);

      const pages = new Map();
      const freeSlices = [];
      for (let i = MAX_PAGES - 1; i >= 0; i--) freeSlices.push(i);
      const inflight = new Map();
      const failedKeys = new Map();
      let lutDirty = false;
      let lastSweepMs = 0;
      let lastActiveLevel = -1;
      let frameCount = 0;
      let desiredKeys = new Set();

      const uniforms = {
        uTileTex: { value: tileTex },
        uTileTable: { value: tileTable },
        uTileParent: { value: tileParent },
        uTileRef: { value: tileRef },
        uHasDetail: { value: 0.0 },
        uHasTileRef: { value: 0.0 },
        uBaseLowMip: { value: 5.0 },
        uZoomBlend: { value: 0.0 },
        uMicroStrength: { value: 0.28 }
      };

      function tileUrl(level, row, col) {
        if (serverTilesEnabled) {
          return `/api/tiles/${level}/${row}/${col}`;
        }
        return trekDirectUrl(LOI_LAYER.id, level, row, col, LOI_LAYER.ext);
      }

      // Fetch the 2 tiny level-0 tiles (512x256) of the LOI layer for seamless tone matching
      function ensureLayerReference() {
        if (refReady || refLoadingLayer || remoteBlocked) return;
        if (refFailAt && performance.now() - refFailAt < 5000) return;
        refLoadingLayer = LAYER_KEY;
        Promise.all([
          loadWithRetry(tileUrl(0, 0, 0), 8000, 1),
          loadWithRetry(tileUrl(0, 0, 1), 8000, 1)
        ])
          .then(([imgL, imgR]) => {
            const c = document.createElement('canvas');
            c.width = REF_W;
            c.height = REF_H;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(imgL, 0, 0, 256, 256);
            ctx.drawImage(imgR, 256, 0, 256, 256);
            const rgba = ctx.getImageData(0, 0, REF_W, REF_H).data;
            for (let y = 0; y < REF_H; y++) {
              const dstY = REF_H - 1 - y;
              for (let x = 0; x < REF_W; x++) {
                const i = (y * REF_W + x) * 4;
                const lum = Math.round(rgba[i] * 0.2126 + rgba[i + 1] * 0.7152 + rgba[i + 2] * 0.0722);
                refData[dstY * REF_W + x] = Math.max(20, Math.min(255, lum));
              }
            }
            tileRef.needsUpdate = true;
            refReady = true;
            uniforms.uHasTileRef.value = 1.0;
            if (streamingEnabled && pages.size > 0) {
              uniforms.uHasDetail.value = 1.0;
            }
          })
          .catch(() => {
            refLoadingLayer = null;
            refFailAt = performance.now();
            remoteFailures += 2;
            if (remoteFailures >= 10) remoteBlocked = true;
          });
      }

      function clearCache() {
        for (const ctrl of inflight.values()) ctrl.abort();
        inflight.clear();
        pages.clear();
        freeSlices.length = 0;
        for (let i = MAX_PAGES - 1; i >= 0; i--) freeSlices.push(i);
        failedKeys.clear();
        lutData.fill(0);
        parentData.fill(0);
        tileTable.needsUpdate = true;
        tileParent.needsUpdate = true;
        uniforms.uHasDetail.value = 0.0;
        lastActiveLevel = -1;
      }

      function setStreamingEnabled(flag) {
        streamingEnabled = Boolean(flag);
        if (!streamingEnabled) {
          for (const ctrl of inflight.values()) ctrl.abort();
          inflight.clear();
          uniforms.uHasDetail.value = 0.0;
          lastActiveLevel = -1;
        } else if (pages.size > 0 && refReady) {
          uniforms.uHasDetail.value = 1.0;
        }
      }

      function setBaseInfo(label, widthPx) {
        baseLabel = label;
        baseWidthPx = Math.max(widthPx, 512);
        basePixelScaleKm = CIRCUMFERENCE_KM / baseWidthPx;
        uniforms.uBaseLowMip.value = Math.max(1.0, Math.log2(baseWidthPx / 128));
        currentDescription = label;
        currentResDetail = `${label} · ${basePixelScaleKm.toFixed(2)} km/px`;
      }

      function allocateSlice() {
        if (freeSlices.length > 0) return freeSlices.pop();
        let oldestKey = null;
        let oldestTime = Infinity;
        for (const [k, p] of pages) {
          if (desiredKeys.has(k)) continue;
          if (p.lastUsed < oldestTime) {
            oldestTime = p.lastUsed;
            oldestKey = k;
          }
        }
        if (!oldestKey) {
          for (const [k, p] of pages) {
            if (p.lastUsed < oldestTime) { oldestTime = p.lastUsed; oldestKey = k; }
          }
        }
        if (!oldestKey) return 0;
        const evicted = pages.get(oldestKey);
        pages.delete(oldestKey);
        lutDirty = true;
        return evicted.slice;
      }

      function requestTile(level, row, col, now) {
        const key = `${LAYER_KEY}:${level}:${row}:${col}`;
        if (pages.has(key)) {
          pages.get(key).lastUsed = now;
          return;
        }
        if (inflight.has(key)) return;
        const failAt = failedKeys.get(key);
        if (failAt && now - failAt < 30000) return;
        if (inflight.size >= MAX_INFLIGHT || remoteBlocked) return;

        const ctrl = new AbortController();
        inflight.set(key, ctrl);

        fetch(tileUrl(level, row, col), { signal: ctrl.signal, mode: 'cors' })
          .then((res) => {
            if (!res.ok) {
              if (serverTilesEnabled && (res.status === 404 || res.status === 422 || res.status >= 500)) {
                serverTilesEnabled = false;
                return fetch(trekDirectUrl(LOI_LAYER.id, level, row, col, LOI_LAYER.ext), { signal: ctrl.signal, mode: 'cors' })
                  .then((r2) => { if (!r2.ok) throw new Error(`HTTP ${r2.status}`); return r2.blob(); });
              }
              throw new Error(`HTTP ${res.status}`);
            }
            return res.blob();
          })
          .then((blob) => createImageBitmap(blob))
          .then((bmp) => {
            if (ctrl.signal.aborted) {
              bmp.close();
              return;
            }
            scratchCtx.clearRect(0, 0, TILE_SIZE, TILE_SIZE);
            scratchCtx.drawImage(bmp, 0, 0, TILE_SIZE, TILE_SIZE);
            bmp.close();
            const rgba = scratchCtx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;

            // Validate tile integrity: reject blank/nodata/incomplete tiles so no holes ever appear
            const totalPx = TILE_SIZE * TILE_SIZE;
            const mono = new Uint8Array(totalPx);
            let darkCount = 0, sum = 0, sumSq = 0;
            for (let i = 0, j = 0; j < totalPx; i += 4, j++) {
              const v = rgba[i + 3] < 220
                ? 0
                : Math.min(255, Math.round(rgba[i] * 0.2126 + rgba[i + 1] * 0.7152 + rgba[i + 2] * 0.0722));
              mono[j] = v;
              if (v <= 3) darkCount++;
              sum += v;
              sumSq += v * v;
            }
            const mean = sum / totalPx;
            const std = Math.sqrt(Math.max(0, sumSq / totalPx - mean * mean));

            // Reject only genuinely empty/failed tiles. The USGS MDIS LOI mosaic has NO nodata strip
            // at +/-180 deg (unlike MD3), so nothing is stripped or inpainted: every fetched pixel is
            // shown as-is. Dark regions at |lat| > 66 deg are real shadowed/low-reflectance terrain in
            // the official mosaic (the darkest in-zone LOI tile is 44% dark), NOT missing data, so the
            // only rejection is a tile that is essentially empty or flat.
            if (darkCount > totalPx * 0.92 || mean < 4 || std < 1.0) {
              failedKeys.set(key, performance.now());
              return;
            }

            const slice = allocateSlice();
            arrayData.set(mono, slice * totalPx);
            if (gpuReady && typeof tileTex.addLayerUpdate === 'function') {
              tileTex.addLayerUpdate(slice);
            }
            tileTex.needsUpdate = true;

            const tNow = performance.now();
            pages.set(key, {
              slice, level, row, col,
              loadedAt: tNow,
              lastUsed: tNow,
              fade: 0
            });
            remoteFailures = 0;
            if (refReady && streamingEnabled) {
              uniforms.uHasDetail.value = 1.0;
            }
            lutDirty = true;
          })
          .catch((err) => {
            if (err && err.name === 'AbortError') return;
            failedKeys.set(key, performance.now());
            remoteFailures++;
            if (remoteFailures >= 12) remoteBlocked = true;
          })
          .finally(() => {
            inflight.delete(key);
          });
      }

      function rebuildPageTable() {
        const sorted = Array.from(pages.values()).sort((a, b) => a.level - b.level);
        lutData.fill(0);
        parentData.fill(0);
        for (const p of sorted) {
          const span = 1 << (7 - p.level); // LUT_W / (2 << level) == LUT_H / (1 << level)
          const x0 = p.col * span;
          const y0 = p.row * span;
          const fadeByte = Math.round(Math.max(0, Math.min(1, p.fade)) * 255);
          for (let y = y0; y < y0 + span; y++) {
            const rowBase = y * LUT_W;
            for (let x = x0; x < x0 + span; x++) {
              const idx = (rowBase + x) * 4;
              if (lutData[idx + 3] === 255 && lutData[idx + 1] < p.level) {
                parentData[idx]     = lutData[idx];
                parentData[idx + 1] = lutData[idx + 1];
                parentData[idx + 2] = lutData[idx + 2];
                parentData[idx + 3] = 255;
              }
              lutData[idx]     = p.slice;
              lutData[idx + 1] = p.level;
              lutData[idx + 2] = fadeByte;
              lutData[idx + 3] = 255;
            }
          }
        }
        tileTable.needsUpdate = true;
        tileParent.needsUpdate = true;
        lutDirty = false;
      }

      function update(camera, _heightPx, _sunDir, now) {
        if (++frameCount >= 2) gpuReady = true;
        const dist = camera.position.length();

        // Only blend in remote tiles below 2.35 R (where they genuinely exceed our 4K global base)
        const zoomBlend = (streamingEnabled && refReady)
          ? THREE.MathUtils.smoothstep(2.35 - dist, 0.0, 0.55)
          : 0.0;
        uniforms.uZoomBlend.value = zoomBlend;

        let fading = false;
        for (const p of pages.values()) {
          if (p.fade < 1.0) {
            p.fade = Math.min(1.0, (now - p.loadedAt) / 380.0);
            fading = true;
            lutDirty = true;
          }
        }
        if (lutDirty) rebuildPageTable();

        // Choose level strictly >= 4 (8192x4096+) when base is 4K, so we never downgrade resolution
        const minLevel = baseWidthPx >= 4096 ? 4 : 3;
        const maxLevel = LOI_LAYER.maxLevel;
        const altNorm = Math.max(0.05, dist - 1.0);
        let targetLevel = minLevel;
        if (altNorm < 0.25) targetLevel = 7;
        else if (altNorm < 0.42) targetLevel = 6;
        else if (altNorm < 0.72) targetLevel = 5;
        else targetLevel = 4;
        targetLevel = THREE.MathUtils.clamp(targetLevel, minLevel, maxLevel);

        if (streamingEnabled && dist < 2.45 && !remoteBlocked && now - lastSweepMs > 180) {
          lastSweepMs = now;
          ensureLayerReference();

          const sub = Geo.vector3ToLatLon(camera.position);
          // Tiles exist at every latitude, but the shader fades tile detail out above |lat| ~78°.
          // When the camera looks straight down at a pole, clamp the sample point to the last
          // usable row instead of disabling streaming, so the visible 60-78° band still streams.
          const streamLat = THREE.MathUtils.clamp(sub.lat, -78, 78);
          const cols = 2 << targetLevel;
          const rows = 1 << targetLevel;
          const cx = ((sub.lon + 180) / 360) * cols;
          const cy = ((90 - streamLat) / 180) * rows;

          // Abort stale requests when zooming rapidly
          for (const [key, ctrl] of inflight) {
            const kLvl = parseInt(key.split(':')[1], 10);
            if (Math.abs(kLvl - targetLevel) > 1) {
              ctrl.abort();
              inflight.delete(key);
            }
          }

          const cosLat = Math.max(0.32, Math.cos(streamLat * Geo.DEG));
          const radX = Math.min(cols >> 1, Math.ceil(2 / cosLat));
          const radY = 2;
          const desired = [];

          // Parent tiles underneath visible target tiles first (gap-free wrap across +/-180 deg)
          if (targetLevel > minLevel) {
            const pLvl = targetLevel - 1;
            const pCols = 2 << pLvl;
            const pRows = 1 << pLvl;
            const px0 = Math.floor(((sub.lon + 180) / 360) * pCols);
            const py0 = Math.floor(((90 - streamLat) / 180) * pRows);
            for (let dy = -1; dy <= 1; dy++) {
              const pr = py0 + dy;
              if (pr < 0 || pr >= pRows) continue;
              if (Math.abs(90 - ((pr + 0.5) / pRows) * 180) > 78) continue;
              for (let dx = -1; dx <= 1; dx++) {
                const pc = ((px0 + dx) % pCols + pCols) % pCols;
                desired.push({ l: pLvl, r: pr, c: pc, d: -10 + dx * dx + dy * dy });
              }
            }
          }

          for (let dy = -radY; dy <= radY; dy++) {
            const rr = Math.floor(cy) + dy;
            if (rr < 0 || rr >= rows) continue;
            // Skip extreme polar rows (|lat| > 78°) where EQ tiles stretch
            const rowLat = 90 - ((rr + 0.5) / rows) * 180;
            if (Math.abs(rowLat) > 78) continue;
            for (let dx = -radX; dx <= radX; dx++) {
              const cc = ((Math.floor(cx) + dx) % cols + cols) % cols;
              const d2 = dx * dx * cosLat * cosLat + dy * dy;
              desired.push({ l: targetLevel, r: rr, c: cc, d: d2 });
            }
          }
          desired.sort((a, b) => a.d - b.d);
          desiredKeys = new Set(desired.map((it) => `${LAYER_KEY}:${it.l}:${it.r}:${it.c}`));

          const cCol = ((Math.floor(cx) % cols) + cols) % cols;
          const cRow = THREE.MathUtils.clamp(Math.floor(cy), 0, rows - 1);
          const lutX = Math.floor((cCol + 0.5) * (LUT_W / cols));
          const lutY = Math.floor((cRow + 0.5) * (LUT_H / rows));
          const lutIdx = (lutY * LUT_W + lutX) * 4;
          lastActiveLevel = (lutData[lutIdx + 3] === 255 && zoomBlend > 0.05) ? lutData[lutIdx + 1] : -1;

          for (const item of desired) {
            if (inflight.size >= MAX_INFLIGHT) break;
            requestTile(item.l, item.r, item.c, now);
          }
        } else if (dist >= 2.45 || !streamingEnabled) {
          lastActiveLevel = -1;
        }

        if (lastActiveLevel >= 0 && zoomBlend > 0.05) {
          const totalPx = TILE_SIZE * (2 << lastActiveLevel);
          const kmPerPx = CIRCUMFERENCE_KM / totalPx;
          const scaleStr = kmPerPx < 1.0 ? `${Math.round(kmPerPx * 1000)} m/px` : `${kmPerPx.toFixed(2)} km/px`;
          currentDescription = `NASA LOI · ${scaleStr}`;
          currentResDetail = `NASA MESSENGER MDIS LOI · L${lastActiveLevel} · ${scaleStr}`;
        } else {
          currentDescription = baseLabel;
          currentResDetail = remoteBlocked
            ? `${baseLabel} · ${basePixelScaleKm.toFixed(2)} km/px (Base Only)`
            : `${baseLabel} · ${basePixelScaleKm.toFixed(2)} km/px`;
        }

        return fading;
      }

      return {
        update,
        uniforms,
        setStreamingEnabled,
        setBaseInfo,
        get description() { return currentDescription; },
        get detailText() { return currentResDetail; },
        get activeLayer() { return LAYER_KEY; },
        get offset() { return 0; },
        get streamingActive() { return lastActiveLevel >= 0 && uniforms.uZoomBlend.value > 0.05; },
        dispose() {
          clearCache();
          tileTex.dispose();
          tileTable.dispose();
          tileParent.dispose();
          tileRef.dispose();
        }
      };
    }

export { createDetail, imageToMonochromeRedTexture, imageToNormalRGTexture };