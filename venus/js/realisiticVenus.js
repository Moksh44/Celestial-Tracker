/**
 * realisticVenus.js - drops the Venus Sim visuals into the Celestial Tracker.
 *
 * shaders.js / tiles.js stay as copied from the sim. The GLSL is adapted at load
 * time (model-space camera, log depth, lighting modes, display-referred output)
 * and every replacement is asserted.
 *
 * Position comes from the tracker (BSP). Rotation uses the sim's pole and
 * prime meridian and turns the MESH, so uSunDir comes from the Sun at (0,0,0).
 */
import * as THREE from 'three';
import * as SH from './shaders.js';
import { createDetail } from './tiles.js';

const RADIUS_KM = 6051.8;
const CLOUD_RADIUS = 1.0107;
const SHELL_RADIUS = 1.045;
const DEG = Math.PI / 180;

const URLS = {
  surface: new URL('../textures/venus_surface.jpg', import.meta.url).href,
  clouds: new URL('../textures/venus_clouds.jpg', import.meta.url).href,
  normal: new URL('../textures/venus_normal.jpg', import.meta.url).href,
};

async function loadAssets(renderer) {
  const loader = new THREE.TextureLoader(); // DefaultLoadingManager -> your loading bar
  const load = async (name) => {
    let t;
    try {
      t = await loader.loadAsync(URLS[name]);
    } catch (err) {
      if (name !== 'normal') throw err;
      console.warn('venus_normal.jpg missing, using a flat normal map');
      t = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    }
    t.colorSpace = name === 'normal' ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    t.needsUpdate = true;
    return t;
  };
  const [surface, clouds, normal] = await Promise.all(['surface', 'clouds', 'normal'].map(load));
  return { surface, clouds, normal };
}

/* --------------------------- shader adaptation --------------------------- */
function swap(src, from, to, label) {
  if (!src.includes(from)) throw new Error(`realisticVenus: shader patch "${label}" not found`);
  return src.split(from).join(to);
}

// Sim = linear HDR + OutputPass (ACES). The tracker has none, so Venus applies
// ACES itself and pre-inverts the tracker's Reinhard pass.
const HEADER = /* glsl */ `
  #include <logdepthbuf_pars_fragment>
  uniform vec3 uCamLocal;
uniform float uStudio, uNightFill, uDiscAir;
  vec3 venusTone(vec3 c) {
    const mat3 IN_M = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
    const mat3 OUT_M = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
    vec3 v = IN_M * (max(c, vec3(0.0)) / 0.6);
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return clamp(OUT_M * (a / b), 0.0, 0.9995);
  }
`;

// The sim's atmosphere as a function, so it can be composited in linear HDR
// over the disc (inside surface/cloud shaders), exactly as the sim blends it.
function airFunction() {
  let s = SH.atmosphereFragment.replace(/\r\n/g, '\n');
  const start = s.indexOf('const float CLOUD_TOP');
  if (start < 0) throw new Error('realisticVenus: atmosphere source changed');
  s = s.slice(start);
  const main = /void main\(\)\s*\{\s*vec3 ro = cameraPosition, rd = normalize\(vPos - ro\);/;
  if (!main.test(s)) throw new Error('realisticVenus: atmosphere main not found');
  s = s.replace(main, 'vec4 venusAir(vec3 ro, vec3 rd) {');
  // Far away (100s of R), dot(ro,ro) - tc*tc loses all float32 precision:
  // use the cross product, then march from a point near the planet.
  s = swap(s, 'float p2 = dot(ro, ro) - tc * tc;',
    `vec3 perp = cross(ro, rd);
    float p2 = dot(perp, perp);
    float shift = max(tc - uShellRadius - 1.0, 0.0);
    ro += rd * shift;
    tc -= shift;`, 'air precision');
  s = swap(s, 'float c = dot(rd, uSunDir);', 'float c = mix(dot(rd, uSunDir), -1.0, uStudio);', 'air phase');
  s = swap(s, 'float muS = along / r;', 'float muS = mix(along / r, 1.0, uStudio);\n      lit = mix(lit, 1.0, uStudio);', 'air studio');
  s = swap(s, 'gl_FragColor = vec4(sum * 0.82, alpha) * uIntensity;', 'return vec4(sum * 0.82, alpha) * uIntensity;', 'air return');
  return `uniform float uShellRadius, uBaseRadius, uIntensity;\n${s}`;
}

function bodyShader(src, from, studioColour) {
  let s = src.replace(/\r\n/g, '\n');
  s = swap(s, 'cameraPosition', 'uCamLocal', 'camera');
  s = swap(s, 'void main() {', `${airFunction()}\n  void main() {\n    #include <logdepthbuf_fragment>`, 'main');
  s = swap(s, from, `vec3 col = mix(albedo * light, ${studioColour}, uStudio);
    vec4 air = venusAir(uCamLocal, normalize(vPos - uCamLocal)) * uDiscAir;
    vec3 yd = venusTone(col * (1.0 - air.a) + air.rgb);
    yd = max(yd, albedo * uNightFill);   // ENHANCED mode night floor
    gl_FragColor = vec4(yd / (1.0 - yd), ${from.includes('uCloudOpacity') ? 'uCloudOpacity' : '0.0'});`, 'output');
  return HEADER + s;
}

export function adaptShaders() {
  return {
    vertex: /* glsl */ `
      #include <common>
      #include <logdepthbuf_pars_vertex>
      varying vec3 vPos;
      void main() {
        vPos = position;   // model space = Venus-fixed frame, units of R
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #include <logdepthbuf_vertex>
      }
    `,
    surface: bodyShader(SH.venusFragment, 'gl_FragColor = vec4(albedo * light, 1.0);',
      'albedo * vec3(1.0, 0.95, 0.86) * 1.45'),
    clouds: bodyShader(SH.cloudFragment, 'gl_FragColor = vec4(albedo * light, uCloudOpacity);',
      'albedo * 1.18 * (0.74 + 0.26 * sqrt(mu))'),
    // The shell only draws the halo outside the disc
    halo: `${HEADER}
      varying vec3 vPos;
      uniform vec3 uSunDir;
      ${airFunction()}
      void main() {
        #include <logdepthbuf_fragment>
        vec3 rd = normalize(vPos - uCamLocal);
        float p = length(cross(uCamLocal, rd));
        if (p < uBaseRadius - clamp(1.6 * fwidth(p), 0.001, 0.02)) discard;
        vec4 air = venusAir(uCamLocal, rd);
        vec3 yd = venusTone(air.rgb);
        gl_FragColor = vec4(yd / (1.0 - yd), air.a);
      }
    `,
  };
}

/* ------------------------------- rotation -------------------------------- */
const POLE_RA = 272.76 * DEG, POLE_DEC = 67.16 * DEG;
const [cd, sd, ca, sa] = [Math.cos(POLE_DEC), Math.sin(POLE_DEC), Math.cos(POLE_RA), Math.sin(POLE_RA)];
const NODE = [-sa, ca, 0];
const CROSS = [-sd * ca, -sd * sa, cd];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mod = (x, m) => ((x % m) + m) % m;
const daysJ2000 = (ms) => (ms - 946728000000 + 69184) / 86400000;

/** p = mesh.position: (ecliptic x, z, y), ecliptic of date. Returns deg East. */
export function subsolarLongitude(p, ms) {
  const d = daysJ2000(ms);
  const lon = Math.atan2(-p.z, -p.x) - 1.396971 * (d / 36525) * DEG; // back to J2000
  const lat = Math.atan2(-p.y, Math.hypot(p.x, p.z));
  const x = Math.cos(lat) * Math.cos(lon), y = Math.cos(lat) * Math.sin(lon), z = Math.sin(lat);
  const eps = 23.43928 * DEG;
  const s = [x, y * Math.cos(eps) - z * Math.sin(eps), y * Math.sin(eps) + z * Math.cos(eps)];
  const W = mod(160.2 - 1.4813688 * d, 360);
  return mod(Math.atan2(dot(s, CROSS), dot(s, NODE)) / DEG - W + 180, 360) - 180;
}

// Clouds circle in 4 days (westward), relative to the slowly turning crust
const cloudShift = (ms) => mod(daysJ2000(ms) * (1 / 4 - 1 / 243.0226), 1);

/* ------------------------------ main entry ------------------------------ */
const LIGHTING = {
  realistic: { night: 0.0, studio: 0.0 }, // exactly the sim: black night side
  enhanced:  { night: 0.0063, studio: 0.0 },
  studio:    { night: 0.0, studio: 1.0 },
};

export async function attachRealisticVenus(mesh, { renderer, isLowTier = false, lightingMode = 'enhanced' }) {
  const assets = await loadAssets(renderer);
  const code = adaptShaders();
  const detail = createDetail(false); // false = fetch NASA Trek directly from the browser

  const sunDir = new THREE.Vector3(1, 0, 0);
  const camLocal = new THREE.Vector3(0, 0, 10);
  const shared = {
    uSunDir: { value: sunDir },
    uCamLocal: { value: camLocal },
    uStudio: { value: 0 },
    uNightFill: { value: 0 },
    uShellRadius: { value: SHELL_RADIUS },
    uBaseRadius: { value: CLOUD_RADIUS },
    uIntensity: { value: 1 },
    uDiscAir: { value: 1 },
  };
  const make = (fragmentShader, uniforms, extra = {}) => new THREE.ShaderMaterial({
    uniforms: { ...shared, ...uniforms }, vertexShader: code.vertex, fragmentShader, ...extra,
  });
  const surfaceMat = make(code.surface, {
    ...detail.uniforms,
    uSurfaceMap: { value: assets.surface },
    uNormalMap: { value: assets.normal },
    uNormalScale: { value: 0.85 },
    uSurfaceFlip: { value: 0 }, // local textures are already the right way round
    uRadarLamp: { value: 0 },
  });
  // Destination alpha is the tracker's bloom weight: always write 0 (no bloom)
  const noBloom = { blending: THREE.CustomBlending, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.ZeroFactor };
  const cloudMat = make(code.clouds, {
    uCloudMap: { value: assets.clouds }, uCloudShift: { value: 0 }, uCloudOpacity: { value: 1 },
  }, { ...noBloom, transparent: true, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
  const haloMat = make(code.halo, {}, {
    ...noBloom, transparent: true, depthWrite: false, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  });

  const hi = isLowTier ? [192, 96] : [384, 192];
  const low = [
    new THREE.SphereGeometry(1, 64, 48),
    new THREE.SphereGeometry(CLOUD_RADIUS, 64, 48),
    new THREE.SphereGeometry(SHELL_RADIUS, 96, 48),
  ];
  let high = null, usingHigh = false;

  /* swap the tracker's mesh over: keep its CURRENT world radius */
  const worldRadius = mesh.geometry.parameters.radius * mesh.scale.x;
  mesh.geometry.dispose();
  for (const m of new Set([mesh.material, mesh.userData.standardMat, mesh.userData.basicMat])) {
    m?.map?.dispose();
    m?.dispose();
  }
  delete mesh.userData.standardMat;
  delete mesh.userData.basicMat;
  mesh.geometry = low[0];
  mesh.material = surfaceMat;
  mesh.scale.setScalar(worldRadius);
  mesh.userData.poleLine?.geometry.setFromPoints([new THREE.Vector3(0, -4, 0), new THREE.Vector3(0, 4, 0)]);

  const clouds = new THREE.Mesh(low[1], cloudMat);
  const halo = new THREE.Mesh(low[2], haloMat);
  clouds.renderOrder = 3;
  halo.renderOrder = 5;
  clouds.raycast = halo.raycast = () => {}; // clicks/hover hit the planet only
  mesh.add(clouds, halo);
  for (const m of [mesh, clouds, halo]) m.userData.skipStudioSwap = true;

  const q = new THREE.Quaternion(), sun = new THREE.Vector3(), base = new THREE.Vector3();
  const spin = new THREE.Quaternion(), yAxis = new THREE.Vector3(0, 1, 0);
  const inv = new THREE.Matrix4(), tmpS = new THREE.Vector3();
  const localCam = new THREE.PerspectiveCamera(); // camera in Venus's frame, units of R
  let timeMode = 'live', simMs = Date.now(), detailOn = true, altKm = 1e9, last = performance.now();
  let cloudsOn = true, atmosphereOn = true, lampOn = false, lastOpacity = 1;
  let cloudFade = [2.2, 3.2]; // planet radii from centre: gone -> fully opaque

  function setLightingMode(name) {
    const m = LIGHTING[name]; if (!m) return;
    shared.uNightFill.value = m.night;
    shared.uStudio.value = m.studio;
  }
  setLightingMode(lightingMode);

  function useGeometry(wantHigh) {
    if (wantHigh && !high) high = [
      new THREE.SphereGeometry(1, ...hi),
      new THREE.SphereGeometry(CLOUD_RADIUS, ...hi),
      new THREE.SphereGeometry(SHELL_RADIUS, hi[0] / 2, hi[1] / 2),
    ];
    usingHigh = wantHigh;
    [mesh.geometry, clouds.geometry, halo.geometry] = wantHigh ? high : low;
  }

  /** Call once per frame AFTER the tracker's spin loop and controls.update(). */
  function update(camera) {
    const now = performance.now(), dt = Math.min(now - last, 100);
    last = now;
    if (mesh.position.lengthSq() === 0) return; // no telemetry yet
    const ms = timeMode === 'live' ? Date.now() : simMs;

    // 1. turn the mesh so the correct longitude faces the Sun
    mesh.parent.getWorldQuaternion(q).multiply(mesh.userData.baseQuat).invert();
    mesh.getWorldPosition(sun).negate().normalize();
    base.copy(sun).applyQuaternion(q);
    spin.setFromAxisAngle(yAxis, Math.atan2(-base.z, base.x) - subsolarLongitude(mesh.position, ms) * DEG);
    mesh.quaternion.copy(mesh.userData.baseQuat).multiply(spin);

    // 2. Sun and camera in Venus's own frame
    mesh.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();
    inv.copy(mesh.matrixWorld).invert();
    camLocal.copy(camera.position).applyMatrix4(inv);
    mesh.getWorldQuaternion(q).invert();
    sunDir.copy(sun).applyQuaternion(q);
    const distR = camLocal.length();
    altKm = (distR - 1) * RADIUS_KM;

    if (!usingHigh && distR < 14) useGeometry(true);
    else if (usingHigh && distR > 18) useGeometry(false);

    // 3. clouds fade away on approach, atmosphere follows as in the sim
    const opacity = cloudsOn ? THREE.MathUtils.smoothstep(distR, cloudFade[0], cloudFade[1]) : 0;
    lastOpacity = opacity;
    clouds.visible = opacity > 0;
    surfaceMat.visible = opacity < 1; // hide the material only: the mesh holds the children
    cloudMat.uniforms.uCloudOpacity.value = opacity;
    cloudMat.uniforms.uCloudShift.value = cloudShift(ms);
    surfaceMat.uniforms.uRadarLamp.value = lampOn ? 0.8 * (1 - opacity) : 0;
    halo.visible = atmosphereOn;
    shared.uIntensity.value = atmosphereOn ? 0.15 + 0.85 * opacity : 0;
    shared.uDiscAir.value = opacity;
    shared.uBaseRadius.value = 1 + (CLOUD_RADIUS - 1) * opacity;

    // 4. NASA Trek streaming, in Venus's frame
    inv.multiply(camera.matrixWorld);
    inv.decompose(localCam.position, localCam.quaternion, tmpS);
    localCam.matrixWorld.copy(inv);
    localCam.projectionMatrix.copy(camera.projectionMatrix);
    localCam.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    localCam.fov = camera.fov;
    detail.update({ camera: localCam, renderer, enabled: detailOn && opacity < 1, now, dt });
    if (!detailOn || opacity >= 1) detail.uniforms.uTileBlend.value = 0;
  }

  return {
    update,
    setLightingMode,
    /* code-only toggles */
    setAtmosphere(on) { atmosphereOn = !!on; },
    setClouds(on) { cloudsOn = !!on; },
    setCloudFade(gone, full) { cloudFade = [gone, full]; }, // (0, 0) = always on
    setRadarLamp(on) { lampOn = !!on; },
    setDetailStreaming(on) { detailOn = !!on; },
    /* future time controls (positions for that time must come from your API) */
    setTimeMode(m) { timeMode = m === 'simulated' ? 'simulated' : 'live'; },
    setSimulatedTime(t) { simMs = t; },
    /* readouts */
    getAltitudeKm: () => altKm,
    getDetailStatus: () => (lastOpacity >= 0.99 ? 'Cloud Deck 4K' : detail.description()),
  };
}