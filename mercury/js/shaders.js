/* =========================================================================
       MODULE: shaders.js — Pure GLSL Exports (Celestial Tracker Drop-In Ready)
       ========================================================================= */
    // Photometric calibration: at zero phase and normal incidence the USGS MDIS LOI mosaic value
    // IS the surface reflectance (a photometrically normalized I/F map). The airless regolith BRDF
    // (Lommel-Seeliger ~0.966 + Hapke opposition surge 1.34) returns ~1.29x that reflectance at
    // reference geometry, so the solar gain is 0.586 to make the rendered globe reproduce the
    // measured albedo honestly instead of over-lighting it. (Was an arbitrary 2.15 = ~3.7x too hot.)
    const SOLAR_REFERENCE_GAIN = 0.586;

    const Shaders = (() => {
      // Host Celestial Tracker patching conventions preserved:
      //  - mercuryVertex keeps simple vUv + vPos assignment
      //  - mercuryFragment uses cameraPosition, vPos, uSunDir
      //  - explicit `float mu = dot(N, uSunDir);` line present
      //  - outputs linear HDR RGB via `gl_FragColor = vec4(surface, 1.0);`
      const mercuryVertex = /* glsl */`
        // @hook:logdepth_pars
        out vec2 vUv;
        out vec3 vPos;
        void main() {
          vUv = uv;
          vPos = (modelMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * viewMatrix * vec4(vPos, 1.0);
          // @hook:logdepth_vert
        }
      `;

      const mercuryFragment = /* glsl */`
        precision highp float;
        precision highp int;
        precision highp sampler2DArray;
        // @hook:logdepth_pars

        in vec2 vUv;
        in vec3 vPos;

        layout(location = 0) out vec4 pc_fragOutput;
        #define gl_FragColor pc_fragOutput

        uniform sampler2D uAlbedo;        // Global 4K monochrome (RedFormat, flipY=false, v=1 North)
        uniform sampler2D uNormalMap;     // Global 4K tangent-space XY (RGFormat, +X East, +Y North)
        uniform sampler2DArray uTileTex;  // LRU streamed NASA Trek 256x256 tiles (RedFormat, row 0 North)
        uniform sampler2D uTileTable;     // 256x128 RGBA8: (slice, level, fade, valid)
        uniform sampler2D uTileParent;    // 256x128 RGBA8: (parentSlice, parentLevel, parentFade, valid)
        uniform sampler2D uTileRef;       // 512x256 global low-freq reference of active WMTS layer (RedFormat)
        uniform float uHasDetail;         // 0.0 or 1.0
        uniform float uHasTileRef;        // 0.0 or 1.0 (enables continuous tone-matching)
        uniform float uBaseLowMip;        // mip level of uAlbedo corresponding to ~128x64
        uniform float uZoomBlend;         // 0..1 ramps in smoothly below 2.35 R
        uniform float uMicroStrength;     // subtle isotropic finite-difference micro-normal gain
        uniform float uReliefScale;       // calibrated topographic slope multiplier
        uniform float uSunRadiance;       // normalized solar irradiance (1.0 at Mercury's mean distance)
        uniform vec3 uSunDir;             // unit vector toward Sun in body-fixed frame

        // Exact integer-aligned tile UV (eliminates fract() vs NearestFilter 1px vertical seam glitches)
        vec2 computeTileFrac(float uWrap, float vTop, ivec2 lutCoord, int lvl, out ivec2 tileIdx, out int span) {
          span = 1 << (7 - lvl);
          tileIdx = lutCoord / span;
          float tilesX = float(2 << lvl);
          float tilesY = float(1 << lvl);
          return clamp(vec2(uWrap * tilesX - float(tileIdx.x), vTop * tilesY - float(tileIdx.y)), 0.0, 1.0);
        }

        float sampleTileAt(float sliceIdx, vec2 tFrac) {
          vec2 tUv = clamp(tFrac, 0.5 / 256.0, 255.5 / 256.0);
          return textureLod(uTileTex, vec3(tUv, sliceIdx), 0.0).r;
        }

        // Cross-border tile sample so linear filtering bridges across tile joins and +/-180 deg seamlessly
        float sampleTileCrossX(float sliceIdx, vec2 tFrac, ivec2 lutCoord, int lvl, ivec2 tileIdx, int span) {
          float halfTex = 0.5 / 256.0;
          float yUv = clamp(tFrac.y, halfTex, 1.0 - halfTex);
          if (tFrac.x >= halfTex && tFrac.x <= 1.0 - halfTex) {
            return textureLod(uTileTex, vec3(tFrac.x, yUv, sliceIdx), 0.0).r;
          }
          float cHere = textureLod(uTileTex, vec3(clamp(tFrac.x, halfTex, 1.0 - halfTex), yUv, sliceIdx), 0.0).r;
          bool isWestEdge = (tFrac.x < halfTex);
          int nbLutX = isWestEdge ? ((tileIdx.x * span - 1 + 256) & 255) : ((tileIdx.x * span + span) & 255);
          vec4 nb = texelFetch(uTileTable, ivec2(nbLutX, lutCoord.y), 0);
          if (nb.a > 0.5) {
            float nbSlice = floor(nb.r * 255.0 + 0.5);
            int nbLvl = clamp(int(floor(nb.g * 255.0 + 0.5)), 0, 7);
            if (nbSlice < 250.0 && nbLvl == lvl && nb.b > 0.85) {
              float nbX = isWestEdge ? (1.0 - halfTex) : halfTex;
              float cThere = textureLod(uTileTex, vec3(nbX, yUv, nbSlice), 0.0).r;
              float w = isWestEdge ? (0.5 - tFrac.x * 256.0) : (tFrac.x * 256.0 - 255.5);
              return mix(cHere, cThere, clamp(w, 0.0, 0.5));
            }
          }
          return cHere;
        }

        // Returns neighbor's fade weight [0..1] if loaded at >= lvl, else 0.0
        float neighborWeight(ivec2 c, int lvl) {
          ivec2 wc = ivec2((c.x + 256) & 255, clamp(c.y, 0, 127));
          vec4 e = texelFetch(uTileTable, wc, 0);
          if (e.a < 0.5) return 0.0;
          int nl = int(floor(e.g * 255.0 + 0.5));
          return (nl >= lvl) ? e.b : 0.0;
        }

        // Continuous global low-frequency tone match + nodata pinhole protection
        float matchTileTone(float rawTile, float baseRaw, float toneRatio) {
          float validPx = smoothstep(0.004, 0.028, rawTile);
          float matched = clamp(rawTile * toneRatio, 0.0, 1.0);
          return mix(baseRaw, matched, validPx);
        }

        // Exact IEC 61966-2-1 sRGB -> linear
        float srgbToLinear(float c) {
          c = clamp(c, 0.0, 1.0);
          return c <= 0.04045 ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4);
        }

        // Analytic tangent-space frame on unit sphere: T = +East, B = +North
        void sphereTBN(vec3 nGeo, out vec3 T, out vec3 B) {
          vec3 rawT = vec3(nGeo.z, 0.0, -nGeo.x);
          float len = length(rawT);
          T = (len < 1e-4) ? vec3(1.0, 0.0, 0.0) : (rawT / len);
          B = normalize(cross(nGeo, T));
        }

        // Physically exact Oren-Nayar rough diffuse reflectance (alpha = max, beta = min)
        float orenNayar(float muI, float muE, vec3 L, vec3 V, vec3 N, float sigma) {
          float s2 = sigma * sigma;
          float A = 1.0 - 0.5 * s2 / (s2 + 0.33);
          float B = 0.45 * s2 / (s2 + 0.09);
          float sinI = sqrt(max(0.0, 1.0 - muI * muI));
          float sinE = sqrt(max(0.0, 1.0 - muE * muE));
          vec3 Lp = L - N * muI;
          vec3 Vp = V - N * muE;
          float lLen = length(Lp);
          float vLen = length(Vp);
          float cosAz = (lLen > 1e-4 && vLen > 1e-4) ? max(0.0, dot(Lp / lLen, Vp / vLen)) : 0.0;
          float sinAlpha = max(sinI, sinE);
          float tanBeta = min(sinI, sinE) / max(max(muI, muE), 1e-3);
          return muI * (A + B * cosAz * sinAlpha * min(tanBeta, 2.0));
        }

        void main() {
          // @hook:logdepth_frag
          vec3 N_geo = normalize(vPos);
          vec3 V = normalize(cameraPosition - vPos);
          vec3 T, B;
          sphereTBN(N_geo, T, B);

          float absY = abs(N_geo.y);
          float cosLat = sqrt(max(0.0, 1.0 - absY * absY));

          // Seamless global 4K monochrome base (always sampled in uniform control flow)
          float baseRaw = texture(uAlbedo, vUv).r;
          vec2 nRaw = texture(uNormalMap, vUv).rg;

          // Fade equirectangular WMTS detail out above ~68°..78° lat (keep edge0 < edge1 for GLSL ES 3.00)
          float polarTileMask = 1.0 - smoothstep(0.925, 0.978, absY);
          float detailWeight = uZoomBlend * polarTileMask;

          float detailRaw = baseRaw;
          float microDx = 0.0;
          float microDy = 0.0;

          if (uHasDetail > 0.5 && detailWeight > 0.001) {
            float uWrap = fract(vUv.x);
            float vTop = clamp(1.0 - vUv.y, 0.0, 0.999999);
            ivec2 lutCoord = ivec2(
              clamp(int(floor(uWrap * 256.0)), 0, 255),
              clamp(int(floor(vTop * 128.0)), 0, 127)
            );
            vec4 entry = texelFetch(uTileTable, lutCoord, 0);
            float sliceIdx = floor(entry.r * 255.0 + 0.5);

            if (entry.a > 0.5 && sliceIdx < 250.0) {
              int lvl = clamp(int(floor(entry.g * 255.0 + 0.5)), 0, 7);
              float fade = entry.b;

              // Continuous global tone ratio (zero per-tile discontinuity across shared borders)
              float toneRatio = 1.0;
              if (uHasTileRef > 0.5) {
                float tileLow = max(textureLod(uTileRef, vUv, 2.5).r, 0.08);
                float baseLow = max(textureLod(uAlbedo, vUv, uBaseLowMip + 0.5).r, 0.04);
                toneRatio = clamp(baseLow / tileLow, 0.5, 2.0);
              }

              ivec2 tileIdx;
              int span;
              vec2 tFrac = computeTileFrac(uWrap, vTop, lutCoord, lvl, tileIdx, span);
              float sRaw = sampleTileCrossX(sliceIdx, tFrac, lutCoord, lvl, tileIdx, span);
              float sVal = matchTileTone(sRaw, baseRaw, toneRatio);

              // Parent ancestor fallback for gap-free multi-level cross-fading
              float parentVal = baseRaw;
              vec4 pEntry = texelFetch(uTileParent, lutCoord, 0);
              float pSlice = floor(pEntry.r * 255.0 + 0.5);
              if (pEntry.a > 0.5 && pSlice < 250.0) {
                int pLvl = clamp(int(floor(pEntry.g * 255.0 + 0.5)), 0, 7);
                ivec2 pIdx;
                int pSpan;
                vec2 pFrac = computeTileFrac(uWrap, vTop, lutCoord, pLvl, pIdx, pSpan);
                float pRaw = sampleTileCrossX(pSlice, pFrac, lutCoord, pLvl, pIdx, pSpan);
                parentVal = mix(baseRaw, matchTileTone(pRaw, baseRaw, toneRatio), pEntry.b);
              }

              // Feather tile edges ONLY against missing, coarser, or still-fading neighbors
              float fW = 0.16;
              float edgeFade = 1.0;
              ivec2 baseCell = tileIdx * span;
              bool nearL = tFrac.x < fW;
              bool nearR = tFrac.x > 1.0 - fW;
              bool nearU = tFrac.y < fW;
              bool nearD = tFrac.y > 1.0 - fW;

              if (nearL) {
                float wL = neighborWeight(ivec2(baseCell.x - 1, lutCoord.y), lvl);
                edgeFade = min(edgeFade, mix(wL, 1.0, smoothstep(0.0, fW, tFrac.x)));
              }
              if (nearR) {
                float wR = neighborWeight(ivec2(baseCell.x + span, lutCoord.y), lvl);
                edgeFade = min(edgeFade, mix(wR, 1.0, smoothstep(0.0, fW, 1.0 - tFrac.x)));
              }
              if (nearU) {
                float wU = neighborWeight(ivec2(lutCoord.x, baseCell.y - 1), lvl);
                edgeFade = min(edgeFade, mix(wU, 1.0, smoothstep(0.0, fW, tFrac.y)));
              }
              if (nearD) {
                float wD = neighborWeight(ivec2(lutCoord.x, baseCell.y + span), lvl);
                edgeFade = min(edgeFade, mix(wD, 1.0, smoothstep(0.0, fW, 1.0 - tFrac.y)));
              }
              // Diagonal corner continuity
              if (nearL && nearU) {
                float wC = neighborWeight(ivec2(baseCell.x - 1, baseCell.y - 1), lvl);
                edgeFade = min(edgeFade, mix(wC, 1.0, smoothstep(0.0, fW, length(vec2(tFrac.x, tFrac.y)))));
              }
              if (nearR && nearU) {
                float wC = neighborWeight(ivec2(baseCell.x + span, baseCell.y - 1), lvl);
                edgeFade = min(edgeFade, mix(wC, 1.0, smoothstep(0.0, fW, length(vec2(1.0 - tFrac.x, tFrac.y)))));
              }
              if (nearL && nearD) {
                float wC = neighborWeight(ivec2(baseCell.x - 1, baseCell.y + span), lvl);
                edgeFade = min(edgeFade, mix(wC, 1.0, smoothstep(0.0, fW, length(vec2(tFrac.x, 1.0 - tFrac.y)))));
              }
              if (nearR && nearD) {
                float wC = neighborWeight(ivec2(baseCell.x + span, baseCell.y + span), lvl);
                edgeFade = min(edgeFade, mix(wC, 1.0, smoothstep(0.0, fW, length(vec2(1.0 - tFrac.x, 1.0 - tFrac.y)))));
              }

              float localFade = fade * edgeFade;
              detailRaw = mix(parentVal, sVal, localFade);

              // Subtle isotropic finite-difference micro-normals (one-sided at 1-texel rim = no flat grid ribbon)
              // Attenuate gradient within 3 texels of +/-180 deg so one-sided edge diffs never pinch
              float seamDistTex = min(uWrap, 1.0 - uWrap) * float(2 << lvl) * 256.0;
              float microSeamMask = smoothstep(0.5, 3.5, seamDistTex);
              float activeBlend = localFade * detailWeight * microSeamMask * smoothstep(0.02, 0.08, sRaw);
              if (activeBlend > 0.002) {
                float epsY = 1.0 / 256.0;
                float epsX = min(3.0 / 256.0, epsY / max(cosLat, 0.35));
                float xMin = 0.5 / 256.0;
                float xMax = 255.5 / 256.0;
                float hC = sRaw;
                float dX;
                if (tFrac.x - epsX < xMin) {
                  dX = 2.0 * (hC - sampleTileAt(sliceIdx, vec2(tFrac.x + epsX, tFrac.y)));
                } else if (tFrac.x + epsX > xMax) {
                  dX = 2.0 * (sampleTileAt(sliceIdx, vec2(tFrac.x - epsX, tFrac.y)) - hC);
                } else {
                  dX = sampleTileAt(sliceIdx, vec2(tFrac.x - epsX, tFrac.y)) - sampleTileAt(sliceIdx, vec2(tFrac.x + epsX, tFrac.y));
                }
                float dY;
                if (tFrac.y - epsY < xMin) {
                  dY = 2.0 * (sampleTileAt(sliceIdx, vec2(tFrac.x, tFrac.y + epsY)) - hC);
                } else if (tFrac.y + epsY > xMax) {
                  dY = 2.0 * (hC - sampleTileAt(sliceIdx, vec2(tFrac.x, tFrac.y - epsY)));
                } else {
                  dY = sampleTileAt(sliceIdx, vec2(tFrac.x, tFrac.y + epsY)) - sampleTileAt(sliceIdx, vec2(tFrac.x, tFrac.y - epsY));
                }
                microDx = clamp(dX * uMicroStrength, -0.35, 0.35) * activeBlend;
                microDy = clamp(dY * uMicroStrength, -0.35, 0.35) * activeBlend;
              }
            }
          }

          float albedoSrgb = mix(baseRaw, detailRaw, detailWeight);
          // Calibrated neutral monochrome silicate regolith reflectance (zero tint)
          float albedo = mix(0.032, 0.76, srgbToLinear(albedoSrgb));

          // Decode exact-zero-centered RG tangent-space normal map (128 -> 0.0) with true slope scaling
          vec2 nXY0 = (nRaw * 255.0 - 128.0) / 127.0;
          float nZ0 = sqrt(max(0.04, 1.0 - min(0.96, dot(nXY0, nXY0))));
          // Smoothly attenuate tangent perturbation right at the exact pole singularity (|lat| > 86°)
          float poleNormalFade = 1.0 - smoothstep(0.9945, 0.9997, absY);
          vec2 slope = ((nXY0 / nZ0) * uReliefScale + vec2(microDx, microDy)) * poleNormalFade;
          vec3 N = normalize(T * slope.x + B * slope.y + N_geo);

          // Explicit solar incidence line (patch hook for external Celestial Tracker)
          float mu = dot(N, uSunDir);
          float mu0 = dot(N_geo, uSunDir);
          float muI = max(mu, 0.0);
          float muE_geo = max(dot(N_geo, V), 0.0);
          float muE = max(dot(N, V), 0.0);

          // Knife-sharp airless terminator sculpted strictly by topography (no twilight band, no night leak)
          float macroShadow = smoothstep(-0.028, 0.012, mu0);

          // Phase angle g between Sun and observer (clamped away from pi for safe tan(g/2))
          float cosPhase = clamp(dot(uSunDir, V), -0.9998, 1.0);
          float phaseRad = acos(cosPhase);
          float phaseDeg = degrees(phaseRad);

          // McEwen (1996) Lunar-Lambert / Lommel-Seeliger + Oren-Nayar rough silicate regolith
          float muE_ls = mix(muE_geo, muE, 0.30);
          float lommelSeeliger = (2.0 * muI) / max(muI + muE_ls + 0.035, 1e-4);
          float roughDiffuse = orenNayar(muI, muE_ls, uSunDir, V, N, 0.52);

          float mcewenL = 1.0 + phaseDeg * (-0.019 + phaseDeg * (0.242e-3 - phaseDeg * 1.46e-6));
          float lsWeight = clamp(mix(0.42, 0.92, clamp(mcewenL, 0.0, 1.0)), 0.38, 0.92);
          float regolithBRDF = mix(roughDiffuse, lommelSeeliger, lsWeight);

          // Hapke shadow-hiding opposition surge near zero phase angle (strictly matte, zero specular)
          float opposition = 1.0 + 0.34 / (1.0 + tan(min(phaseRad, 3.10) * 0.5) / 0.075);

          // Pure monochrome linear HDR radiance (clamped below Sun bloom threshold so zero limb glow)
          float lum = min(albedo * regolithBRDF * opposition * macroShadow * uSunRadiance, 2.5);
          vec3 surface = vec3(lum);

          gl_FragColor = vec4(surface, 1.0);
        }
      `;

      const skyVertex = /* glsl */`
        void main() {
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `;

      const skyFragment = /* glsl */`
        precision highp float;
        void main() {
          gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
        }
      `;

      const starVertex = /* glsl */`
        attribute float aSize;
        attribute vec3 aColor;
        attribute float aBright;
        varying vec3 vColor;
        varying float vBright;
        uniform float uPixelRatio;
        void main() {
          vColor = aColor;
          vBright = aBright;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = max(1.0, aSize * uPixelRatio);
          gl_Position = projectionMatrix * mv;
        }
      `;

      const starFragment = /* glsl */`
        precision highp float;
        varying vec3 vColor;
        varying float vBright;
        void main() {
          vec2 c = gl_PointCoord - 0.5;
          float r = length(c) * 2.0;
          if (r > 1.0) discard;
          float core = exp(-r * r * 5.4);
          gl_FragColor = vec4(vColor * vBright * core, core);
        }
      `;

      const sunVertex = /* glsl */`
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `;

      const sunFragment = /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform float uIntensity;
        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float r = length(p);
          if (r > 1.0) discard;
          float mu = sqrt(max(0.0, 1.0 - r * r));
          // Eddington solar limb darkening profile
          float limb = 0.42 + 0.58 * mu;
          float edgeAA = 1.0 - smoothstep(0.96, 1.0, r);
          vec3 col = mix(vec3(1.0, 0.96, 0.90), vec3(1.0, 0.995, 0.985), mu);
          gl_FragColor = vec4(col * limb * uIntensity, edgeAA);
        }
      `;

      return { mercuryVertex, mercuryFragment, skyVertex, skyFragment, starVertex, starFragment, sunVertex, sunFragment };
    })();
    
export { SOLAR_REFERENCE_GAIN, Shaders };