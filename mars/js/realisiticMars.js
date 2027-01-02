/**
 * realisticMars.js - drops the Mars Sim visuals into the Celestial Tracker.
 * shaders.js / tiles.js are copied from the sim unchanged. The GLSL is adapted
 * at load time (model-space camera, log depth, lighting modes, display output)
 * and every replacement is asserted.
 * Position comes from the tracker (BSP). Rotation uses the sim's IAU pole and
 * prime meridian and turns the MESH, so the Sun stays at (0,0,0).
 */
import * as THREE from 'three';
import * as SH from './shaders.js';
import { createDetail } from './tiles.js';

const RADIUS_KM = 3389.5;
const CLOUD_RADIUS = 1.004;
const ATMOSPHERE_RADIUS = 1.024;
const DEG = Math.PI / 180;
const SOL_MS = 88775244;
const CLOUD_LAP_MS = 7 * SOL_MS;
const FADE_SECONDS = 0.35;

async function loadAssets(renderer) {
  const loader = new THREE.TextureLoader(); // DefaultLoadingManager -> your loading bar
  const load = async (url, colorSpace, fallback) => {
    let t;
    try {
      t = await loader.loadAsync(url);
    } catch (err) {
      if (!fallback) throw err;
      console.warn(`Mars texture missing, using flat fallback: ${url}`);
      t = new THREE.DataTexture(new Uint8Array(fallback), 1, 1);
    }
    t.colorSpace = colorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.anisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
    t.needsUpdate = true;
    return t;
  };
  const [albedo, normal] = await Promise.all([
    load(new URL('../textures/mars_albedo.jpg', import.meta.url).href, THREE.SRGBColorSpace),
    load(new URL('../textures/mars_normal.jpg', import.meta.url).href, THREE.NoColorSpace, [128, 128, 255, 255]),
  ]);
  return { albedo, normal };
}

/* --------------------------- shader adaptation --------------------------- */
function swap(src, from, to) {
  if (!src.includes(from)) throw new Error(`realisticMars: shader patch not found: ${from}`);
  return src.split(from).join(to);
}

// The sim outputs linear HDR and uses OutputPass (ACES). The tracker has none,
// so Mars applies ACES itself and pre-inverts the tracker's Reinhard pass.
const HEADER = /* glsl */ `
  #include <logdepthbuf_pars_fragment>
  uniform vec3 uCamLocal;
  uniform float uStudio, uNightFill;
  vec3 marsTone(vec3 c) {
    const mat3 IN_M = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
    const mat3 OUT_M = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
    vec3 v = IN_M * (max(c, vec3(0.0)) / 0.6);
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return clamp(OUT_M * (a / b), 0.0, 0.9995);
  }
`;

export function adaptShaders() {
  // The sim's cloud shader, turned into a function
  const cut = SH.cloudFragment.indexOf('void main()');
  const cloudHead = SH.cloudFragment.slice(0, cut);
  let fn = SH.cloudFragment.slice(cut);
  fn = swap(fn, 'void main() {', 'vec4 marsCloud(vec3 P, float pixel, vec3 V) {');
  fn = swap(fn, 'vec3 P = normalize(vWorldPos);', '');
  fn = swap(fn, 'float pixel = max(length(dFdx(vWorldPos)), length(dFdy(vWorldPos)));', '');
  fn = swap(fn, 'if (uCloudsOn <= 0.0 || cosSun < -0.17) discard;',
    'if (uCloudsOn <= 0.0 || (cosSun < -0.17 && uStudio < 0.5)) return vec4(0.0);');
  fn = swap(fn, 'if (density < 0.004) discard;', 'if (density < 0.004) return vec4(0.0);');
  fn = swap(fn, 'vec3 V = normalize(cameraPosition - vWorldPos);', '');
  fn = swap(fn, 'gl_FragColor = vec4(color * uSunIntensity, alpha * uCloudsOn);',
    'color = mix(color, vec3(0.40, 0.445, 0.475), uStudio);\n  return vec4(color * uSunIntensity, alpha * uCloudsOn);');

  // Surface: clouds are composited here, in linear light, exactly as the sim blends them
  let s = swap(SH.marsFragment, 'cameraPosition', 'uCamLocal');
  s = swap(s, 'void main() {', `uniform float uCloudOpacity;\n${fn}\nvoid main() {\n  #include <logdepthbuf_fragment>`);
  s = swap(s, 'if (cosSun < -0.26) {', 'if (cosSun < -0.26 && uStudio < 0.5 && uNightFill <= 0.0) {');
  s = swap(s, 'gl_FragColor = vec4(max(color, 0.0) * uSunIntensity, 1.0);', /* glsl */ `
  vec3 hdr = mix(max(color, 0.0) * uSunIntensity, albedo * 2.0, uStudio);
  vec3 ro = uCamLocal, rd = normalize(vWorldPos - ro);
  vec3 perp = cross(ro, rd);
  float t = -dot(ro, rd) - sqrt(max(${CLOUD_RADIUS * CLOUD_RADIUS} - dot(perp, perp), 0.0));
  float pixel = max(length(dPx), length(dPy));
  vec4 cloud = marsCloud(normalize(ro + rd * t), pixel, -rd);
  vec3 yd = marsTone(mix(hdr, cloud.rgb, cloud.a));
  yd = max(yd, albedo * uNightFill);   // ENHANCED mode night floor
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
  yd = pow(clamp(pow(yd, vec3(1.0 / 2.2)) + noise / 255.0, 0.0, 0.9995), vec3(2.2));   // anti-banding
  gl_FragColor = vec4(yd / (1.0 - yd), 0.0);   // alpha 0 = no tracker bloom`);

  // Thin ring of cloud that sticks out past the disc
  const cloudLimb = `${cloudHead}
  ${fn}
  void main() {
    #include <logdepthbuf_fragment>
    vec3 rd = normalize(vWorldPos - uCamLocal);
    float pixel = max(length(dFdx(vWorldPos)), length(dFdy(vWorldPos)));
    if (length(cross(uCamLocal, rd)) < 1.0) discard;   // the disc already has its clouds
    vec4 cloud = marsCloud(normalize(vWorldPos), pixel, -rd);
    vec3 yd = marsTone(cloud.rgb * cloud.a);
    gl_FragColor = vec4(yd / (1.0 - yd), cloud.a);
  }`;

  // Atmosphere: cross products keep float precision when the camera is far away
  let a = swap(SH.atmosphereFragment, 'cameraPosition - ray * dot(cameraPosition, ray)', 'cross(ray, cross(uCamLocal, ray))');
  a = swap(a, 'cameraPosition', 'uCamLocal');
  a = swap(a, 'void main() {', 'uniform float uAtmoFade;\nvoid main() {\n  #include <logdepthbuf_fragment>');
  a = swap(a, 'float c = dot(ray, uSunDir);', 'float c = mix(dot(ray, uSunDir), -1.0, uStudio);');
  a = swap(a, 'dot(S, uSunDir) / radius', 'mix(dot(S, uSunDir) / radius, 1.0, uStudio)');
  a = swap(a, 'gl_FragColor = vec4(light * uSunIntensity, opacity) * uAtmoOn;',
    'vec3 yd = marsTone(light * uSunIntensity * uAtmoOn * uAtmoFade);\n  gl_FragColor = vec4(yd / (1.0 - yd), opacity * uAtmoOn * uAtmoFade);');

  return {
    vertex: /* glsl */ `
      #include <common>
      #include <logdepthbuf_pars_vertex>
      varying vec3 vWorldPos;
      void main() {
        vWorldPos = position;   // model space = Mars-fixed frame, units of R
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #include <logdepthbuf_vertex>
      }
    `,
    surface: HEADER + s,
    clouds: HEADER + cloudLimb,
    atmosphere: HEADER + a,
  };
}

/* ------------------------------- rotation -------------------------------- */
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mod = (x, m) => ((x % m) + m) % m;
const daysJ2000 = (ms) => (ms - 946728000000 + 69184) / 86400000;

/** p = mesh.position: (ecliptic x, z, y), ecliptic of date. Returns deg East. */
export function subsolarLongitude(p, ms) {
  const d = daysJ2000(ms), T = d / 36525;
  const lon = Math.atan2(-p.z, -p.x) - 1.396971 * T * DEG; // back to J2000
  const lat = Math.atan2(-p.y, Math.hypot(p.x, p.z));
  const x = Math.cos(lat) * Math.cos(lon), y = Math.cos(lat) * Math.sin(lon), z = Math.sin(lat);
  const eps = 23.43928 * DEG;
  const s = [x, y * Math.cos(eps) - z * Math.sin(eps), y * Math.sin(eps) + z * Math.cos(eps)];
  const ra = (317.68143 - 0.1061 * T) * DEG, dec = (52.8865 - 0.0609 * T) * DEG;
  const node = [-Math.sin(ra), Math.cos(ra), 0];
  const east = [-Math.sin(dec) * Math.cos(ra), -Math.sin(dec) * Math.sin(ra), Math.cos(dec)];
  const W = mod(176.63 + 350.89198226 * d, 360);
  return mod(Math.atan2(dot(s, east), dot(s, node)) / DEG - W + 180, 360) - 180;
}

/* ------------------------------ main entry ------------------------------ */
const LIGHTING = {
  realistic: { night: 0.0, studio: 0.0 },   // exactly the sim: black night side
  enhanced:  { night: 0.012, studio: 0.0 }, // very faint night side
  studio:    { night: 0.0, studio: 1.0 },
};

export async function attachRealisticMars(mesh, { renderer, isLowTier = false, lightingMode = 'enhanced' }) {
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
    uSunIntensity: { value: 3.1 },
    uAtmoOn: { value: 1 },
    uCloudsOn: { value: 1 },
    uCloudShift: { value: 0 },
    uCloudOpacity: { value: 0.38 },
  };
  const make = (fragmentShader, uniforms = {}, extra = {}) => new THREE.ShaderMaterial({
    uniforms: { ...shared, ...uniforms }, vertexShader: code.vertex, fragmentShader, ...extra,
  });
  // premultiplied blending, destination alpha (bloom weight) forced to 0
  const overlay = {
    transparent: true, depthWrite: false, blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.ZeroFactor,
  };
  const surfaceMat = make(code.surface, {
    ...detail.uniforms,
    uAlbedoTex: { value: assets.albedo },
    uNormalTex: { value: assets.normal },
    uNormalStrength: { value: 0.55 },
  });
  const cloudMat = make(code.clouds, {}, overlay);
  const atmoMat = make(code.atmosphere, { uAtmoRadius: { value: ATMOSPHERE_RADIUS }, uAtmoFade: { value: 1 } }, { ...overlay, side: THREE.BackSide });

  const geometries = ([w, h], [sw, sh]) => [
    new THREE.SphereGeometry(1, w, h),
    new THREE.SphereGeometry(CLOUD_RADIUS, sw, sh),
    new THREE.SphereGeometry(ATMOSPHERE_RADIUS, sw, sh),
  ];
  const low = geometries([64, 48], [96, 48]);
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
  const atmosphere = new THREE.Mesh(low[2], atmoMat);
  clouds.renderOrder = 3;
  atmosphere.renderOrder = 5;
  clouds.raycast = atmosphere.raycast = () => {}; // clicks/hover hit the planet only
  mesh.add(clouds, atmosphere);
  for (const m of [mesh, clouds, atmosphere]) m.userData.skipStudioSwap = true;

  const q = new THREE.Quaternion(), sun = new THREE.Vector3(), base = new THREE.Vector3();
  const spin = new THREE.Quaternion(), yAxis = new THREE.Vector3(0, 1, 0);
  const inv = new THREE.Matrix4(), tmpS = new THREE.Vector3();
  const localCam = new THREE.PerspectiveCamera(); // camera in Mars's frame, units of R
  let timeMode = 'live', simMs = Date.now(), detailOn = true, altKm = 1e9, last = performance.now();
  let cloudsTarget = 1, atmoTarget = 1;
  let atmoFade = [45, 140];

  function setLightingMode(name) {
    const m = LIGHTING[name]; if (!m) return;
    shared.uNightFill.value = m.night;
    shared.uStudio.value = m.studio;
  }
  setLightingMode(lightingMode);

  function useGeometry(wantHigh) {
    if (wantHigh && !high) high = isLowTier ? geometries([192, 96], [128, 64]) : geometries([256, 128], [192, 96]);
    usingHigh = wantHigh;
    [mesh.geometry, clouds.geometry, atmosphere.geometry] = wantHigh ? high : low;
  }

  const fade = (u, target, step) => {
    u.value = target > u.value ? Math.min(target, u.value + step) : Math.max(target, u.value - step);
  };

  /** Call once per frame AFTER the tracker's spin loop and controls.update(). */
  function update(camera) {
    const now = performance.now(), dt = Math.min((now - last) / 1000, 0.1); // seconds
    last = now;
    if (mesh.position.lengthSq() === 0) return; // no telemetry yet
    const ms = timeMode === 'live' ? Date.now() : simMs;

    // 1. turn the mesh so the correct longitude faces the Sun
    mesh.parent.getWorldQuaternion(q).multiply(mesh.userData.baseQuat).invert();
    mesh.getWorldPosition(sun).negate().normalize();
    base.copy(sun).applyQuaternion(q);
    spin.setFromAxisAngle(yAxis, Math.atan2(-base.z, base.x) - subsolarLongitude(mesh.position, ms) * DEG);
    mesh.quaternion.copy(mesh.userData.baseQuat).multiply(spin);

    // 2. Sun and camera in Mars's own frame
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

    // 3. cloud drift and layer fades
    shared.uCloudShift.value = mod(ms / CLOUD_LAP_MS, 1) * 2 * Math.PI;
    fade(shared.uCloudsOn, cloudsTarget, dt / FADE_SECONDS);
    fade(shared.uAtmoOn, atmoTarget, dt / FADE_SECONDS);
    clouds.visible = shared.uCloudsOn.value > 0;
    const pxRadius = (renderer.domElement.clientHeight * 0.5 / Math.tan(camera.fov * DEG * 0.5)) / distR;
    const glow = THREE.MathUtils.smoothstep(pxRadius, atmoFade[0], atmoFade[1]);
    atmoMat.uniforms.uAtmoFade.value = glow;
    atmosphere.visible = shared.uAtmoOn.value > 0 && glow > 0;

    // 4. NASA Trek streaming, in Mars's frame
    inv.multiply(camera.matrixWorld);
    inv.decompose(localCam.position, localCam.quaternion, tmpS);
    localCam.projectionMatrix.copy(camera.projectionMatrix);
    localCam.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    if (!detailOn) localCam.position.set(0, 0, 1e3); // "far": releases requests
    detail.update(localCam, renderer.domElement.height, dt);
  }

  return {
    update,
    setLightingMode,
    /* code-only toggles */
    setAtmosphere(on) { atmoTarget = on ? 1 : 0; },
    setClouds(on) { cloudsTarget = on ? 1 : 0; },
    setAtmosphereFade(gone, full) { atmoFade = [gone, full]; },
    setDetailStreaming(on) { detailOn = !!on; },
    /* future time controls (positions for that time must come from your API) */
    setTimeMode(m) { timeMode = m === 'simulated' ? 'simulated' : 'live'; },
    setSimulatedTime(ms) { simMs = ms; },
    /* readouts */
    getAltitudeKm: () => altKm,
    getDetailStatus: () => detail.description(),
  };
}