/**
 * realisticMercury.js - drops the Mercury Sim visuals into the Celestial Tracker.
 *
 * shaders.js / tiles.js stay exactly as copied from the sim. This module adapts
 * the GLSL at load time (model-space frame, log depth, lighting modes,
 * display-referred output with alpha 0) and every replacement is asserted.
 *
 * Position comes from the tracker (BSP). Rotation uses the sim's IAU model and
 * turns the MESH, so uSunDir always comes from the real Sun at (0,0,0).
 */
import * as THREE from 'three';
import { Shaders, SOLAR_REFERENCE_GAIN } from './shaders.js';
import { createDetail, imageToMonochromeRedTexture, imageToNormalRGTexture } from './tiles.js';

const RADIUS_KM = 2439.7;
const SEMI_MAJOR_AU = 0.387098;
const DEG = Math.PI / 180;

const URLS = {
  albedo: new URL('../textures/mercury_loi.jpg', import.meta.url).href,
  normal: new URL('../textures/mercury_normal.png', import.meta.url).href,
};

async function loadAssets(renderer) {
  const loader = new THREE.ImageLoader(); // uses DefaultLoadingManager -> your loading bar
  const [albedoImg, normalImg] = await Promise.all([
    loader.loadAsync(URLS.albedo),
    loader.loadAsync(URLS.normal),
  ]);
  const opts = {
    maxTexSize: renderer.capabilities.maxTextureSize,
    maxAniso: renderer.capabilities.getMaxAnisotropy(),
  };
  // Same processing as the sim (tone calibration, seam and pole repair)
  const albedo = imageToMonochromeRedTexture(albedoImg, opts);
  albedo.topDown = null;
  // flipGreen false: fetch_textures.py already saves the normal map north-up
  const normal = imageToNormalRGTexture(normalImg, { ...opts, flipGreen: false });
  return { albedo, normal };
}

/* --------------------------- shader adaptation --------------------------- */
function swap(src, from, to, label) {
  if (!src.includes(from)) throw new Error(`realisticMercury: shader patch "${label}" not found`);
  return src.split(from).join(to);
}

// The sim relies on OutputPass (ACES). The tracker has none, so Mercury applies
// ACES itself and pre-inverts the tracker's Reinhard pass.
const OUTPUT = /* glsl */ `
  uniform vec3 uCamLocal;
  uniform float uStudio, uNightFill;
  vec3 mercuryTone(vec3 c) {
    const mat3 IN_M = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
    const mat3 OUT_M = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
    vec3 v = IN_M * (max(c, vec3(0.0)) / 0.6);
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return clamp(OUT_M * (a / b), 0.0, 0.9995);
  }
`;

export function adaptShaders() {
  let v = Shaders.mercuryVertex;
  v = swap(v, '// @hook:logdepth_pars', '#include <common>\n#include <logdepthbuf_pars_vertex>', 'vertex pars');
  v = swap(v, 'vPos = (modelMatrix * vec4(position, 1.0)).xyz;', 'vPos = position;', 'model space');
  v = swap(v, 'projectionMatrix * viewMatrix * vec4(vPos, 1.0)', 'projectionMatrix * modelViewMatrix * vec4(position, 1.0)', 'projection');
  v = swap(v, '// @hook:logdepth_vert', '#include <logdepthbuf_vertex>', 'vertex depth');

  let f = Shaders.mercuryFragment;
  f = swap(f, '// @hook:logdepth_pars', `#include <logdepthbuf_pars_fragment>\n${OUTPUT}`, 'fragment pars');
  f = swap(f, '// @hook:logdepth_frag', '#include <logdepthbuf_fragment>', 'fragment depth');
  f = swap(f, 'cameraPosition', 'uCamLocal', 'camera');
  f = swap(f, 'gl_FragColor = vec4(surface, 1.0);',
    `// studio: the sim's noon brightness everywhere
          vec3 yd = mercuryTone(mix(surface, vec3(albedo * 0.75), uStudio));
          // enhanced: same night floor as the other planets' ambient light
          yd = max(yd, vec3(albedo * uNightFill));
          gl_FragColor = vec4(yd / (1.0 - yd), 0.0); // alpha 0 = no bloom`, 'output');
  return { vertex: v, fragment: f };
}

/* ------------------------------- rotation -------------------------------- */
/**
 * Subsolar longitude (deg East) from the tracker's heliocentric position and
 * the sim's IAU 2015 pole + prime meridian.
 * p is mesh.position: (ecliptic x, ecliptic z, ecliptic y), ecliptic OF DATE.
 */
export function subsolarLongitude(p, ms) {
  const d = ms / 86400000 + 2440587.5 - 2451545.0;
  const T = d / 36525;

  // Sun direction, precessed from ecliptic of date back to J2000
  const lon = Math.atan2(-p.z, -p.x) - 1.396971 * T * DEG;
  const lat = Math.atan2(-p.y, Math.hypot(p.x, p.z));
  const x = Math.cos(lat) * Math.cos(lon), y = Math.cos(lat) * Math.sin(lon), z = Math.sin(lat);
  const eps = 23.4392911 * DEG;
  const s = [x, y * Math.cos(eps) - z * Math.sin(eps), y * Math.sin(eps) + z * Math.cos(eps)];

  const a0 = (281.0103 - 0.0328 * T) * DEG;
  const d0 = (61.4155 - 0.0049 * T) * DEG;
  const M1 = (174.7910857 + 4.092335 * d) * DEG;
  const W = (329.5988 + 6.1385108 * d
    + 0.01067257 * Math.sin(M1) - 0.00112309 * Math.sin(2 * M1) - 0.00011040 * Math.sin(3 * M1)
    - 0.00002539 * Math.sin(4 * M1) - 0.00000571 * Math.sin(5 * M1)) % 360 * DEG;

  const n = [-Math.sin(a0), Math.cos(a0), 0];
  const m = [-Math.cos(a0) * Math.sin(d0), -Math.sin(a0) * Math.sin(d0), Math.cos(d0)];
  const sn = s[0] * n[0] + s[1] * n[1] + s[2] * n[2];
  const sm = s[0] * m[0] + s[1] * m[1] + s[2] * m[2];
  return Math.atan2(-Math.sin(W) * sn + Math.cos(W) * sm, Math.cos(W) * sn + Math.sin(W) * sm) / DEG;
}

/* ------------------------------ main entry ------------------------------ */
const LIGHTING = {
  realistic: { night: 0.0, studio: 0.0 }, // exactly the sim: black night side
  enhanced:  { night: 0.02, studio: 0.0 },
  studio:    { night: 0.0, studio: 1.0 },
};

/**
 * @param {THREE.Mesh} mesh  the tracker's existing Mercury mesh
 * @param {{renderer:THREE.WebGLRenderer, sceneScale:number, isLowTier?:boolean, lightingMode?:string}} opts
 */
export async function attachRealisticMercury(mesh, { renderer, sceneScale, isLowTier = false, lightingMode = 'enhanced' }) {
  const { albedo, normal } = await loadAssets(renderer);
  const code = adaptShaders();
  const detail = createDetail(false, renderer); // false = fetch NASA Trek directly from the browser
  detail.setBaseInfo('MDIS LOI 4K', albedo.w);

  const sunDir = new THREE.Vector3(1, 0, 0);
  const camLocal = new THREE.Vector3(0, 0, 10);
  const uniforms = {
    ...detail.uniforms,
    uAlbedo: { value: albedo.tex },
    uNormalMap: { value: normal.tex },
    uSunDir: { value: sunDir },
    uCamLocal: { value: camLocal },
    uSunRadiance: { value: SOLAR_REFERENCE_GAIN },
    uReliefScale: { value: 1.15 * normal.reliefGain }, // sim's default relief
    uStudio: { value: 0 },
    uNightFill: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms,
    vertexShader: code.vertex,
    fragmentShader: code.fragment,
  });

  const low = new THREE.SphereGeometry(1, 64, 48);
  let high = null, usingHigh = false;

  /* swap the tracker's mesh over: keep its CURRENT world radius */
  const worldRadius = mesh.geometry.parameters.radius * mesh.scale.x;
  mesh.geometry.dispose();
  for (const m of new Set([mesh.material, mesh.userData.standardMat, mesh.userData.basicMat])) {
    m?.map?.dispose();
    m?.dispose();
  }
  delete mesh.userData.standardMat; // in case STUDIO was picked while loading
  delete mesh.userData.basicMat;
  mesh.geometry = low;
  mesh.material = material;
  mesh.scale.setScalar(worldRadius);
  mesh.userData.skipStudioSwap = true;
  mesh.userData.poleLine?.geometry.setFromPoints([new THREE.Vector3(0, -4, 0), new THREE.Vector3(0, 4, 0)]);

  const inv = new THREE.Matrix4(), q = new THREE.Quaternion(), sun = new THREE.Vector3();
  const spin = new THREE.Quaternion(), yAxis = new THREE.Vector3(0, 1, 0);
  let timeMode = 'live', simMs = Date.now(), detailOn = true, altKm = 1e9;

  function setLightingMode(name) {
    const m = LIGHTING[name]; if (!m) return;
    uniforms.uNightFill.value = m.night;
    uniforms.uStudio.value = m.studio;
  }
  setLightingMode(lightingMode);

  /** Call once per frame AFTER the tracker's spin loop and controls.update(). */
  function update(camera) {
    const distAU = mesh.position.length() / sceneScale;
    if (distAU === 0) return; // no telemetry yet

    // 1. turn the mesh so the correct longitude faces the Sun at (0,0,0)
    const lon = subsolarLongitude(mesh.position, timeMode === 'live' ? Date.now() : simMs);
    mesh.parent.getWorldQuaternion(q).multiply(mesh.userData.baseQuat).invert();
    mesh.getWorldPosition(sun).negate().normalize();
    const base = sun.clone().applyQuaternion(q);
    spin.setFromAxisAngle(yAxis, Math.atan2(-base.z, base.x) - lon * DEG);
    mesh.quaternion.copy(mesh.userData.baseQuat).multiply(spin);

    // 2. Sun and camera in Mercury's own frame
    mesh.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();
    inv.copy(mesh.matrixWorld).invert();
    camLocal.copy(camera.position).applyMatrix4(inv); // units of planet radius
    mesh.getWorldQuaternion(q).invert();
    sunDir.copy(sun).applyQuaternion(q);
    uniforms.uSunRadiance.value = SOLAR_REFERENCE_GAIN * (SEMI_MAJOR_AU / distAU) ** 2;

    const distR = camLocal.length();
    altKm = (distR - 1) * RADIUS_KM;

    // geometry LOD with hysteresis
    if (!usingHigh && distR < 14) {
      high ||= new THREE.SphereGeometry(1, isLowTier ? 160 : 320, isLowTier ? 96 : 192);
      mesh.geometry = high; usingHigh = true;
    } else if (usingHigh && distR > 18) {
      mesh.geometry = low; usingHigh = false;
    }

    // 3. NASA Trek streaming (the tile code only reads camera.position)
    detail.setStreamingEnabled(detailOn);
    detail.update({ position: camLocal }, 0, sunDir, performance.now());
  }

  return {
    update,
    setLightingMode,
    setDetailStreaming(on) { detailOn = !!on; },
    setRelief(v) { uniforms.uReliefScale.value = v * normal.reliefGain; },
    /* future time controls (positions for that time must come from your API) */
    setTimeMode(m) { timeMode = m === 'simulated' ? 'simulated' : 'live'; },
    setSimulatedTime(ms) { simMs = ms; },
    /* readouts */
    getAltitudeKm: () => altKm,
    getDetailStatus: () => detail.description,
  };
}