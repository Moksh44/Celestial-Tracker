/**
 * realisticEarth.js - drops the Earth Simulation visuals into the Celestial Tracker.
 *
 * Nothing in shaders.js / tiles.js is edited by hand: this module adapts the
 * simulation GLSL at load time (Earth-local frame, log depth, night/studio
 * uniforms, display-referred output). Every replacement is asserted, so a
 * mismatch fails loudly instead of silently rendering wrong.
 *
 * Frame: the surface mesh is the tracker's existing Earth mesh (unit radius,
 * scaled to the size preset, rotated by the IAU pole + live spin). The shaders
 * run in that mesh's MODEL space, which is exactly the simulation's Earth-fixed
 * frame. Camera and Sun are converted into it every frame.
 */
import * as THREE from 'three';
import * as SH from './shaders.js';
import { createDetail } from './tiles.js';

const EARTH_RADIUS_KM = 6371.0088;

/* ------------------------------ assets ------------------------------ */
const URLS = {
  day: new URL('../textures/earth_day.jpg', import.meta.url).href,
  night: new URL('../textures/earth_night.jpg', import.meta.url).href,
  specular: new URL('../textures/earth_specular.jpg', import.meta.url).href,
  normal: new URL('../textures/earth_normal.jpg', import.meta.url).href,
  clouds: new URL('../textures/earth_clouds.jpg', import.meta.url).href,
  relief: new URL('../detail/cloud_relief.webp', import.meta.url).href,
};

async function loadAssets(renderer) {
  const loader = new THREE.TextureLoader(); // uses DefaultLoadingManager -> your loading bar
  const entries = await Promise.all(
    Object.entries(URLS).map(async ([name, url]) => [name, await loader.loadAsync(url)])
  );
  const a = Object.fromEntries(entries);
  a.day.colorSpace = a.night.colorSpace = THREE.SRGBColorSpace;
  for (const t of Object.values(a)) t.wrapS = THREE.RepeatWrapping;
  // Single-channel masks: do not allocate 4 channels per texel (same as simulation).
  a.specular.format = a.clouds.format = a.relief.format = THREE.RedFormat;
  a.relief.wrapS = a.relief.wrapT = THREE.MirroredRepeatWrapping;
  a.normal.format = THREE.RGFormat;
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  for (const t of Object.values(a)) t.anisotropy = Math.min(maxAniso, t === a.clouds ? 8 : 4);
  return a;
}

/* --------------------------- shader adaptation --------------------------- */
function swap(src, from, to, label) {
  if (!src.includes(from)) throw new Error(`realisticEarth: shader patch "${label}" not found`);
  return src.split(from).join(to);
}

// Simulation outputs linear HDR and relies on OutputPass (ACES + sRGB). The
// tracker has no OutputPass (and must not get one: it would restyle every other
// body), so Earth applies the identical curves itself. Output = display value.
const OUTPUT = /* glsl */ `
  uniform vec3 uCamLocal;
  uniform float uFlyby, uSharp, uNightAmbient, uStudio, uLightsOn, uLightsFade, uAtmoFade, uAtmoWidth, uLightGate, uLightFloor, uTileFloor, uBloomK, uAtmoBloom;
  vec3 RRTAndODTFit_e(vec3 v) {
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / b;
  }
  vec3 earthTone(vec3 c) {
    const mat3 IN_M = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
    const mat3 OUT_M = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
    c = max(c, vec3(0.0)) / 0.6;
    return clamp(OUT_M * RRTAndODTFit_e(IN_M * c), 0.0, 0.9995);
  }
  vec3 earthOut(vec3 c) { vec3 y = earthTone(c); return y / (1.0 - y); }
`;

function adaptVertex() {
  return /* glsl */ `
    #include <common>
    #include <logdepthbuf_pars_vertex>
    varying vec2 vUv;
    varying vec3 vPos;
    void main() {
      vUv = uv;
      vPos = position;                       // model space == Earth-fixed frame, units of R
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      #include <logdepthbuf_vertex>
    }
  `;
}

function adaptFragment(src, kind) {
  let s = src;
  s = swap(s, 'cameraPosition', 'uCamLocal', 'camera');
  s = swap(s, 'void main() {', 'void main() {\n#include <logdepthbuf_fragment>', 'logdepth main');
  if (kind === 'earth') {
    s = swap(s, 'float mu = dot(N, uSunDir);', 'float mu = mix(dot(N, uSunDir), 1.0, uStudio);', 'earth mu');
    s = swap(s, 'pow(max(dot(normal, uSunDir), 0.0), 0.78)', 'mix(pow(max(dot(normal, uSunDir), 0.0), 0.78), 1.0, uStudio)', 'irradiance');
    s = swap(s, '* uCloudsOn * smoothstep(0.0, 0.18, mu);', '* uCloudsOn * smoothstep(0.0, 0.18, mu) * (1.0 - uStudio);', 'cloud shadow');
    s = swap(s, 'mu * mu + 0.012036', 'mu * mu + 0.003603', 'cloud shadow height');
    s = swap(s, 'vec3 lights = gold * energy * gain * (1.0 - cloud * 0.65) * pow(nv, 0.42);', 'vec3 lights = gold * energy * gain * (1.0 - cloud * mix(0.65, 0.45, uFlyby)) * pow(nv, 0.42) * uLightsOn * uLightsFade / (1.0 + 0.8 * uFlyby * max(energy - 0.15, 0.0));', 'lights');
    s = swap(s, 'vec3 gold = mix(vec3(1.0, 0.36, 0.064), vec3(1.0, 0.63, 0.28),',
      'vec3 gold = mix(mix(vec3(1.0, 0.36, 0.064), vec3(1.0, 0.50, 0.17), close), mix(vec3(1.0, 0.63, 0.28), vec3(1.0, 0.80, 0.52), close),', 'light colour');
    s = swap(s, 'vec3 dark = vec3(0.0035, 0.0065, 0.0125) + albedo * vec3(0.019, 0.026, 0.036);', 'vec3 dark = (vec3(0.0035, 0.0065, 0.0125) + albedo * vec3(0.019, 0.026, 0.036)) * uNightAmbient;', 'night ambient');
    s = swap(s, 'surface += vec3(0.004, 0.012, 0.036) * haze * (1.0 - air) * uAtmoOn;', 'surface += vec3(0.004, 0.012, 0.036) * haze * (1.0 - air) * uAtmoOn * uNightAmbient;', 'night haze');
    s = swap(s, '* air * (1.0 - 0.48 * close);', '* air * (1.0 - 0.48 * close) * mix(0.15, 1.0, uAtmoFade);', 'limb rim fade');
    s = swap(s, '* (1.0 - 0.58 * cloud) * uAtmoOn;', '* (1.0 - 0.58 * cloud) * uAtmoOn * mix(0.10, 1.0, uAtmoFade);', 'twilight fade');
    s = swap(s, 'emission = mix(emission, pow(luminance(cities.rgb), 2.2), coverage * cities.a);',
      'float v = luminance(cities.rgb);\n' +
      '      emission = mix(emission, pow(max(v, 1e-5), 1.2) * smoothstep(0.0, 0.08, v), coverage * cities.a);', 'tile lights');
  
      s = swap(s, 'smoothstep(0.10, 0.36, nv);', 'smoothstep(0.10, mix(0.36, 0.22, uFlyby), nv);', 'tile range');
      s = swap(s, 'float energy = pow(max(emission - 0.0064, 0.0), 0.82);',
      'float energy = pow(max(emission - uLightFloor, 0.0), 0.82);', 'light floor');
    // alpha = bloom weight (only city lights bloom; the tracker bloom pass reads it)
    s = swap(s, 'gl_FragColor = vec4(surface, 1.0);', 'vec3 yd = earthTone(surface);\n    gl_FragColor = vec4(yd / (1.0 - yd), clamp(luminance(lights * nightWeight) * 3.0, 0.0, 1.0) * uBloomK * (1.0 - luminance(yd)));', 'surface out');
  } else if (kind === 'clouds') {
    s = swap(s, 'float mu = dot(N, uSunDir);', 'float mu = mix(dot(N, uSunDir), 1.0, uStudio);', 'cloud mu');
    s = swap(s, '* 0.17 * density * uAtmoOn;', '* 0.17 * density * uAtmoOn * mix(0.10, 1.0, uAtmoFade);', 'cloud twilight fade');
    s = swap(s, 'col += vec3(0.0048, 0.0125, 0.027) * (1.0 - light) * optical;', 'col += vec3(0.0048, 0.0125, 0.027) * (1.0 - light) * optical * uNightAmbient;', 'cloud night');
    s = swap(s, 'float density = smoothstep(0.055, 0.97, raw);', 'float density = smoothstep(mix(0.055, 0.13, uFlyby), mix(0.97, 0.87, uFlyby), raw);', 'flyby cloud edges');
    s = swap(s, '* close * 1.75 *', '* close * (1.75 + 0.9 * uFlyby) *', 'flyby cloud grain');
    s = swap(s, 'mix(0.35, 0.98, light)', 'mix(0.20, 0.98, light)', 'night cloud thickness');
    s = swap(s, 'gl_FragColor = vec4(col, alpha);',
      'float limbR = length(cross(uCamLocal, normalize(vPos - uCamLocal)));\n' +
      '    alpha *= 1.0 - smoothstep(0.9997, 1.0006, limbR);\n' +
      '    gl_FragColor = vec4(earthOut(col), alpha);', 'cloud out');
  } else {
    s = swap(s, 'float mu = dot(normalize(tangent), uSunDir);', 'float mu = mix(dot(normalize(tangent), uSunDir), 1.0, uStudio);', 'atmo mu');
    s = swap(s, 'float h = altitude * (1.0 + close * 0.9);', 'float h = altitude * (1.0 + close * 0.9) / uAtmoWidth;', 'atmo width');
    s = swap(s,
      'gl_FragColor = vec4(color * (1.0 - smoothstep(0.024, 0.044, altitude)), 1.0);',
      'vec3 glow = earthOut(color * (1.0 - smoothstep(0.024, 0.044, altitude)) * uAtmoFade);\n' +
      '    gl_FragColor = vec4(glow, mix(1.0, uAtmoBloom, clamp(luminance(glow) * 20.0, 0.0, 1.0)));',
      'atmo out');
  }
  return `#include <logdepthbuf_pars_fragment>\n${OUTPUT}\n${s}`;
}

export const _adapted = () => ({
  vertex: adaptVertex(),
  earth: adaptFragment(SH.earthFragment, 'earth'),
  clouds: adaptFragment(SH.cloudFragment, 'clouds'),
  atmosphere: adaptFragment(SH.atmosphereFragment, 'atmosphere'),
});

/* ------------------------------ main entry ------------------------------ */
const LIGHTING = {
  realistic: { night: 0.0, studio: 0.0 }, // SHADOW : pure black night side, lights stay
  enhanced:  { night: 1.0, studio: 0.0 }, // FLOOD  : simulation default night fill
  studio:    { night: 1.0, studio: 1.0 }, // STUDIO : everything day, no terminator, no night map
};

/**
 * @param {THREE.Mesh} mesh  the tracker's existing Earth mesh (becomes the surface)
 * @param {{renderer:THREE.WebGLRenderer, isLowTier?:boolean, lightingMode?:string}} opts
 */
export async function attachRealisticEarth(mesh, { renderer, isLowTier = false, lightingMode = 'enhanced' }) {
  const assets = await loadAssets(renderer);
  const detail = createDetail(false); // false = fetch NASA GIBS directly from the browser
  const code = _adapted();

  /* shared uniforms */
  const sunDir = new THREE.Vector3(1, 0, 0);
  const camLocal = new THREE.Vector3(0, 0, 10);
  const shared = {
    uSunDir: { value: sunDir },
    uCamLocal: { value: camLocal },
    uCloudShift: { value: 0 },
    uCloudsOn: { value: 1 },
    uAtmoOn: { value: 1 },
    uLightsOn: { value: 1 },
    uAtmoFade: { value: 1 },
    uAtmoWidth: { value: 0.82 },
    uLightsFade: { value: 1 },
    uLightGate: { value: 1 },
    uLightFloor: { value: 0.0064 },
    uTileFloor: { value: 0.26 },
    uNightAmbient: { value: 1 },
    uStudio: { value: 0 },
    uBloomK: { value: 0.35 },     // how strongly city lights feed the tracker bloom
    uAtmoBloom: { value: 0.12 },  // how strongly the limb glow feeds it
    uSharp: { value: 0 },
    uFlyby: { value: 0 },
  };
  const night = assets.night.image;
  const surfaceMat = new THREE.ShaderMaterial({
    uniforms: {
      ...shared, ...detail.uniforms,
      uDayMap: { value: assets.day }, uNightMap: { value: assets.night },
      uCloudsMap: { value: assets.clouds }, uWaterMap: { value: assets.specular },
      uNormalMap: { value: assets.normal },
      uNightTexSize: { value: new THREE.Vector2(night?.width || 4096, night?.height || 2048) },
    },
    vertexShader: code.vertex, fragmentShader: code.earth,
  });
  const cloudMat = new THREE.ShaderMaterial({
    uniforms: { ...shared, ...detail.uniforms, uCloudsMap: { value: assets.clouds }, uCloudRelief: { value: assets.relief } },
    vertexShader: code.vertex, fragmentShader: code.clouds,
    transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor, // keep destination alpha (bloom weight)
  });
  const atmoMat = new THREE.ShaderMaterial({
    uniforms: { ...shared },
    vertexShader: code.vertex, fragmentShader: code.atmosphere,
    side: THREE.BackSide, transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    blendEquationAlpha: THREE.MinEquation, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
  });

  /* geometry: cheap spheres when far, full-detail spheres when close */
  const seg = isLowTier ? [160, 96, 128, 64] : [320, 192, 256, 128];
  const geos = {
    surfLow: new THREE.SphereGeometry(1, 64, 48),
    cloudLow: new THREE.SphereGeometry(1.006, 64, 48),
    atmoLow: new THREE.SphereGeometry(1.045, 96, 48),
    high: null,
  };
  const makeHigh = () => (geos.high = {
    surf: new THREE.SphereGeometry(1, seg[0], seg[1]),
    cloud: new THREE.SphereGeometry(1.0018, seg[0], seg[1]),
    atmo: new THREE.SphereGeometry(1.045, seg[2], seg[3]),
  });

  /* swap the tracker's mesh over: keep its CURRENT world radius */
  const worldRadius = mesh.geometry.parameters.radius * mesh.scale.x;
  const oldMat = mesh.material, oldGeo = mesh.geometry;
  mesh.geometry = geos.surfLow;
  mesh.material = surfaceMat;
  mesh.scale.setScalar(worldRadius);
  oldGeo.dispose(); oldMat.map?.dispose(); oldMat.dispose();
  if (mesh.userData.poleLine) { // pole line was built for the old absolute radius
    mesh.userData.poleLine.geometry.setFromPoints([new THREE.Vector3(0, -4, 0), new THREE.Vector3(0, 4, 0)]);
  }

  const clouds = new THREE.Mesh(geos.cloudLow, cloudMat);
  const atmosphere = new THREE.Mesh(geos.atmoLow, atmoMat);
  clouds.renderOrder = 3; atmosphere.renderOrder = 5;
  clouds.raycast = atmosphere.raycast = () => {}; // clicks/hover must hit the planet only
  mesh.add(clouds, atmosphere);
  for (const m of [mesh, clouds, atmosphere]) m.userData.skipStudioSwap = true;
  mesh.userData.isRealisticEarth = true;

  /* helpers for per-frame frame conversion */
  const inv = new THREE.Matrix4(), tmpQ = new THREE.Quaternion(), tmpP = new THREE.Vector3(), tmpS = new THREE.Vector3();
  const localCam = new THREE.PerspectiveCamera(); // the camera as seen from Earth's frame, in units of R
  let sunOverride = null, detailOn = true, usingHigh = false, altKm = 1e9, status = 'Global 4K';
  let timeMode = 'live', simMs = Date.now();
  let lightsFade = [40, 120];
  let atmoFade = [45, 140];
  const anchorMs = Date.now();
  const clamp = THREE.MathUtils.clamp;

  function setLightingMode(name) {
    const m = LIGHTING[name]; if (!m) return;
    shared.uNightAmbient.value = m.night; shared.uStudio.value = m.studio;
  }
  setLightingMode(lightingMode);

  function useGeometry(high) {
    if (high === usingHigh) return;
    if (high && !geos.high) makeHigh();
    usingHigh = high;
    mesh.geometry = high ? geos.high.surf : geos.surfLow;
    clouds.geometry = high ? geos.high.cloud : geos.cloudLow;
    atmosphere.geometry = high ? geos.high.atmo : geos.atmoLow;
  }

  /** Call once per frame AFTER controls.update() and BEFORE composer.render(). */
  function update(camera) {
    camera.updateMatrixWorld();
    mesh.updateWorldMatrix(true, false);
    inv.copy(mesh.matrixWorld).invert();
    camLocal.copy(camera.position).applyMatrix4(inv);            // camera in Earth frame (R units)
    const distR = camLocal.length();
    altKm = (distR - 1) * EARTH_RADIUS_KM;
    const pxRadius = (renderer.domElement.clientHeight * 0.5 / Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5)) / distR;
    shared.uAtmoFade.value = THREE.MathUtils.smoothstep(pxRadius, atmoFade[0], atmoFade[1]);
    shared.uLightsFade.value = THREE.MathUtils.smoothstep(pxRadius, lightsFade[0], lightsFade[1]);

    // Sun at the world origin -> direction from Earth, expressed in Earth's frame.
    if (sunOverride) sunDir.copy(sunOverride);
    else {
      mesh.getWorldPosition(tmpP).negate().normalize();
      mesh.getWorldQuaternion(tmpQ).invert();
      sunDir.copy(tmpP).applyQuaternion(tmpQ).normalize();
    }

    // geometry LOD with hysteresis
    if (!usingHigh && distR < 14) useGeometry(true);
    else if (usingHigh && distR > 18) useGeometry(false);

    // clouds drift (illustrative ~14 m/s eastward, as in the simulation)
    const ms = timeMode === 'live' ? Date.now() : simMs;
    shared.uCloudShift.value = -(((ms - anchorMs) / 1000) * 3.5e-7) % 1;

    // satellite detail streaming runs in Earth's frame (only inside 2.55 R)
    inv.multiplyMatrices(inv, camera.matrixWorld);               // = Earth^-1 * camera world
    inv.decompose(localCam.position, localCam.quaternion, tmpS);
    localCam.matrixWorld.copy(inv);
    localCam.matrixWorldInverse.copy(inv).invert();
    localCam.projectionMatrix.copy(camera.projectionMatrix);
    localCam.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    localCam.aspect = camera.aspect;
    if (!detailOn) localCam.position.set(0, 0, 1e3);             // forces "far": releases all tiles
    detail.update(localCam, renderer.domElement.height, sunDir, shared.uCloudShift.value, performance.now(), shared.uStudio.value > 0.5);
    status = detail.description();
  }

  return {
    update,
    /* toggles */
    setClouds(on) { clouds.visible = on; shared.uCloudsOn.value = on ? 1 : 0; },
    setAtmosphere(on) { atmosphere.visible = on; shared.uAtmoOn.value = on ? 1 : 0; },
    setCityLights(on) { shared.uLightsOn.value = on ? 1 : 0; },
    setLightsFade(a, b) { lightsFade = [a, b]; },
    setAtmosphereFade(a, b) { atmoFade = [a, b]; },
    setAtmosphereWidth(v) { shared.uAtmoWidth.value = clamp(v, 0.3, 1.5); },
    setLightGate(v) { shared.uLightGate.value = clamp(v, 0, 1); },
    setLightFloor(v) { shared.uLightFloor.value = Math.max(0, v); },
    setTileLightFloor(v) { shared.uTileFloor.value = clamp(v, 0, 0.9); },
    setDetailStreaming(on) { detailOn = !!on; },
    setContinuousDetail(on) {
      detail.setContinuous(on);
      shared.uSharp.value = 0;
      shared.uFlyby.value = on ? 1 : 0;
      shared.uBloomK.value = on ? 0.10 : 0.35;
    },
    /* lighting */
    setLightingMode,
    setNightAmbient(v) { shared.uNightAmbient.value = clamp(v, 0, 1); },
    setStudio(v) { shared.uStudio.value = clamp(v, 0, 1); },
    setBloom(lights = 0.35, atmosphere = 0.12) { shared.uBloomK.value = lights; shared.uAtmoBloom.value = atmosphere; },
    /* future time controls */
    setTimeMode(m) { timeMode = m === 'simulated' ? 'simulated' : 'live'; },
    setSimulatedTime(ms) { simMs = ms; },
    setCloudShift(u) { timeMode = 'simulated'; shared.uCloudShift.value = u; },
    /** Force the Sun to a subsolar point (Earth-fixed lat/lon, deg). null = derive from world geometry. */
    setSubsolar(lat, lon) {
      if (lat == null) { sunOverride = null; return; }
      const a = THREE.MathUtils.degToRad(lat), o = THREE.MathUtils.degToRad(lon);
      sunOverride = new THREE.Vector3(Math.cos(a) * Math.cos(o), Math.sin(a), -Math.cos(a) * Math.sin(o));
    },
    /* readouts */
    getAltitudeKm: () => altKm,
    getDetailStatus: () => status,
    getSunDirLocal: () => sunDir.clone(),
  };
}