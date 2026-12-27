import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';

const API = 'https://mokshi85-iss-tracker-api.hf.space';
const EARTH_M = 6371008.8;
const THIRD_M = 250;                  // default (farthest) chase distance, metres
const FOV = 60;
const PITCH = THREE.MathUtils.degToRad(-28); // horizon sits about 20° below level
const MODEL_ROT = new THREE.Euler(0, 0, 0);  // tune once if your model faces the wrong way
const { clamp, degToRad } = THREE.MathUtils;

const toVec = (lat, lon) => {
  const a = degToRad(lat), o = degToRad(lon);
  return new THREE.Vector3(Math.cos(a) * Math.cos(o), Math.sin(a), -Math.cos(a) * Math.sin(o));
};

function placeholder() {
  const g = new THREE.Group(), mat = new THREE.MeshStandardMaterial({ color: 0xbbbbbb });
  const panel = new THREE.MeshStandardMaterial({ color: 0x8a5a22 });
  const box = (w, h, d, x, m = mat) => {
    const b = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    b.position.x = x; g.add(b);
  };
  box(100, 3, 3, 0); box(6, 6, 60, 0);
  for (const x of [-45, -30, 30, 45]) box(11, 0.5, 70, x, panel);
  return g;
}

const SUN = {
  uH0: { value: 1000 },                 // km: height of the Sun's ray above Earth, at station centre
  uRamp: { value: 50 },                 // km of height from dark to full white light
  uStretch: { value: 1 },               // 1 = real physics
  uGrad: { value: new THREE.Vector3(0, 1, 0) },
  uUp: { value: new THREE.Vector3(0, 1, 0) },
  uDay: { value: 1 },
};

const PARS = /* glsl */ `
  uniform float uH0, uRamp, uStretch, uDay;
  uniform vec3 uGrad, uUp;
  varying vec3 vRel;
`;
// Direct sunlight, per pixel: dark -> deep red -> orange -> white.
const SUNLIGHT = /* glsl */ `
  float sunH = uH0 + dot(vRel, uGrad) * 0.001 * uStretch;
  float sunT = clamp(sunH / uRamp, 0.0, 1.0);
  vec3 sunTint = vec3(smoothstep(0.0, 0.4, sunT), smoothstep(0.05, 0.8, sunT), smoothstep(0.2, 1.0, sunT));
`;
// Earthshine: blue light from the planet below, soft and in reflections.
const EARTHSHINE = /* glsl */ `
  {
    vec3 nW = inverseTransformDirection(normal, viewMatrix);
    vec3 rW = inverseTransformDirection(reflect(-normalize(vViewPosition), normal), viewMatrix);
    vec3 earthCol = mix(vec3(0.004, 0.006, 0.012), vec3(0.18, 0.26, 0.40), uDay);
    float blur = 0.05 + roughnessFactor;
    vec3 wide = earthCol * PI * (0.5 - 0.5 * dot(nW, uUp));
    irradiance += wide;
    radiance += earthCol * smoothstep(-blur, blur, -0.34 - dot(rW, uUp));
  }
`;

function patchStation(s) {
  Object.assign(s.uniforms, SUN);
  const put = (key, from, to) => {
    if (!s[key].includes(from)) console.warn('ISS shader patch not found:', from);
    s[key] = s[key].replace(from, () => to);
  };
  put('vertexShader', 'void main() {', 'varying vec3 vRel;\nvoid main() {');
  put('vertexShader', '#include <fog_vertex>', `#include <fog_vertex>
    vec4 rel = vec4(transformed, 1.0);
    #ifdef USE_INSTANCING
      rel = instanceMatrix * rel;
    #endif
    vRel = (modelMatrix * rel).xyz;`);
  put('fragmentShader', 'void main() {', PARS + 'void main() {');
  const info = 'getDirectionalLightInfo( directionalLight, directLight );';
  const begin = THREE.ShaderChunk.lights_fragment_begin;
  if (!begin.includes(info)) console.warn('ISS sunlight patch not found in this three.js version');
  put('fragmentShader', '#include <lights_fragment_begin>',
    SUNLIGHT + begin.replace(info, info + '\n directLight.color *= sunTint;'));
  put('fragmentShader', '#include <lights_fragment_maps>', '#include <lights_fragment_maps>' + EARTHSHINE);
  // Alpha feeds the bloom pass: only strong Sun glints may glow.
  put('fragmentShader', '#include <dithering_fragment>', `#include <dithering_fragment>
    gl_FragColor.a = 0.25 * smoothstep(1.5, 4.0, dot(reflectedLight.directSpecular, vec3(0.2126, 0.7152, 0.0722)));`);
}

function prepare(root) {
  root.traverse(o => {
    if (o.isMesh) o.castShadow = o.receiveShadow = true;
    for (const m of [].concat(o.material || [])) {
      m.transparent = false;
      if (m.isMeshStandardMaterial) {
        m.metalness = Math.min(m.metalness, 0.85);
        m.roughness = Math.max(m.roughness, 0.25);
        m.onBeforeCompile = patchStation;
      } else {
        m.onBeforeCompile = s => {
          s.fragmentShader = s.fragmentShader.replace('#include <dithering_fragment>',
            '#include <dithering_fragment>\ngl_FragColor.a = 0.0;');
        };
      }
      m.needsUpdate = true;
    }
  });
  return root;
}

export function createFlyby({ camera, canvas, composer }) {
  // The station has its own scene in metres, drawn over the Earth. This avoids precision
  // problems, size presets, the studio material swap and planet raycasting.
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(FOV, camera.aspect, 0.5, 5000);
  const pass = new RenderPass(scene, cam);
  pass.clear = false; pass.clearDepth = true; pass.enabled = false;
  composer.insertPass(pass, 1);

  const sun = new THREE.DirectionalLight(0xfff5e6, 3);
  const fill = new THREE.HemisphereLight(0x8899bb, 0x7799bb, 1);
  const holder = new THREE.Group();
  // The station shades itself. No light in the tracker's own scene casts shadows.
  composer.renderer.shadowMap.enabled = true;
  composer.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  sun.castShadow = true;
  const small = matchMedia('(pointer:coarse)').matches;
  sun.shadow.mapSize.setScalar(small ? 1024 : 2048);
  Object.assign(sun.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 50, far: 350 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.15;
  const stationSize = new THREE.Vector3(100, 6, 70);
  let sweep = true, test = null;
  window.flybySweep = on => { sweep = on; };
  window.flybyTest = (dir = 1) => { test = { dir, start: performance.now() / 1000 }; }; // 1 sunrise, -1 sunset
  holder.add(prepare(placeholder()));
  scene.add(sun, fill, holder);

  const telemetry = { lat: null, lon: null, altKm: null, velKmh: null, country: null,
                      nearest: null, timestamp: null, status: 'idle' };
  let earth = null, sample = null, offset = null, run = 0, abort = null, listeners = null;
  let yaw = 0, pitch = PITCH, zoom = 1, zoomTarget = 1, modelRequested = false;

  const api = { active: false, telemetry, start, stop, update };

  function loadModel() {
    if (modelRequested) return;
    modelRequested = true;
    const loader = new GLTFLoader(new THREE.LoadingManager()); // never touches your loading bar
    loader.setMeshoptDecoder(MeshoptDecoder);
    loader.load(new URL('./models/iss.glb', import.meta.url).href, ({ scene: model }) => {
      model.rotation.copy(MODEL_ROT);
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      const s = 109 / Math.max(size.x, size.y, size.z);
      const wrap = new THREE.Group();
      model.position.sub(box.getCenter(new THREE.Vector3()));
      wrap.add(model); wrap.scale.setScalar(s);
      new THREE.Box3().setFromObject(wrap).getSize(stationSize);
      holder.clear(); holder.add(prepare(wrap));
    }, undefined, err => { modelRequested = false; console.warn('ISS model not loaded:', err); });
  }

  async function getJSON(path) {
    const res = await fetch(API + path, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function poll(id, ready) {
    let countryAt = 0;
    while (id === run) {
      const t0 = Date.now();
      try {
        if (!document.hidden) {
          const d = await getJSON('/api/telemetry');
          if (id !== run) break;
          if (d.next_latitude === undefined) throw new Error('API has no next_latitude yet');
          const est = d.timestamp - (t0 + Date.now()) / 2000; // server clock minus local clock
          offset = offset === null ? est : offset + (est - offset) * 0.1;
          sample = { a: toVec(d.latitude, d.longitude), b: toVec(d.next_latitude, d.next_longitude),
                     alt: d.altitude, nextAlt: d.next_altitude, dt: d.next_seconds, t: d.timestamp };
          Object.assign(telemetry, { lat: d.latitude, lon: d.longitude, altKm: d.altitude,
                                     velKmh: d.velocity, timestamp: d.timestamp, status: 'live' });
          ready(true);
          if (Date.now() - countryAt > 10000) {
            countryAt = Date.now();
            getJSON(`/api/location?lat=${d.latitude}&lon=${d.longitude}`)
              .then(l => {
                if (id !== run) return;
                Object.assign(telemetry, { country: l.country, nearest: l.nearest });
                window.dispatchEvent(new CustomEvent('flyby:telemetry', { detail: { ...telemetry } }));
              })
              .catch(() => {});
          }
          window.dispatchEvent(new CustomEvent('flyby:telemetry', { detail: { ...telemetry } }));
        }
      } catch (err) {
        if (id !== run) break;
        telemetry.status = 'stale';
        console.warn('ISS telemetry:', err.message);
        if (!sample) { ready(false); break; } // could not start at all
      }
      await new Promise(r => setTimeout(r, Math.max(0, 1000 - (Date.now() - t0))));
    }
    ready(false);
  }

  function bindInput() {
    listeners = new AbortController();
    const opt = { signal: listeners.signal };
    const points = new Map();
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let pinch = 0;
    let tap = null;

    const zoomBy = v => { zoomTarget = clamp(zoomTarget + v, 0, 1); };
    canvas.addEventListener('wheel', e => { e.preventDefault(); zoomBy(e.deltaY * 0.001); },
      { ...opt, passive: false });

    canvas.addEventListener('pointerdown', e => {
      points.set(e.pointerId, [e.clientX, e.clientY]);
      canvas.setPointerCapture(e.pointerId);
      pinch = 0;
      tap = points.size === 1
        ? { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false }
        : null;
    }, opt);

    canvas.addEventListener('pointermove', e => {
      const p = points.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p[0], dy = e.clientY - p[1];
      points.set(e.pointerId, [e.clientX, e.clientY]);
      if (tap && e.pointerId === tap.id && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 6) {
        tap.moved = true;
      }
      if (points.size === 1) {
        yaw += dx * 0.004;
        pitch = clamp(pitch - dy * 0.004, -1.48, 1.48);
      } else {
        const [m, n] = [...points.values()];
        const d = Math.hypot(m[0] - n[0], m[1] - n[1]);
        if (pinch) zoomBy((pinch - d) * 0.004);
        pinch = d;
      }
    }, opt);

    canvas.addEventListener('pointerup', e => {
      if (tap && e.pointerId === tap.id && !tap.moved && holder.visible) {
        const rect = canvas.getBoundingClientRect();
        ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        holder.updateWorldMatrix(true, true);
        cam.updateMatrixWorld();
        raycaster.setFromCamera(ndc, cam);
        if (raycaster.intersectObject(holder, true).length > 0) {
          window.dispatchEvent(new CustomEvent('flyby:toggle-hud'));
        }
      }
      if (tap && e.pointerId === tap.id) tap = null;
      points.delete(e.pointerId);
      pinch = 0;
    }, opt);

    canvas.addEventListener('pointercancel', e => {
      if (tap && e.pointerId === tap.id) tap = null;
      points.delete(e.pointerId);
      pinch = 0;
    }, opt);
  }

  /** Resolves true once live data has arrived and the flyby camera is in charge. */
  async function start(earthMesh) {
    stop();
    earth = earthMesh; abort = new AbortController();
    telemetry.status = 'connecting';
    loadModel();
    const id = ++run;
    const ok = await new Promise(ready => poll(id, ready));
    if (!ok || id !== run) return false;
    yaw = 0; pitch = PITCH; zoom = zoomTarget = 1;
    bindInput();
    api.active = pass.enabled = true;
    return true;
  }

  function stop() {
    run++;
    abort?.abort(); listeners?.abort();
    sample = offset = null;
    api.active = pass.enabled = false;
    Object.assign(telemetry, {
      lat: null, lon: null, altKm: null, velKmh: null,
      country: null, nearest: null, timestamp: null, status: 'idle'
    });
  }

  const up = new THREE.Vector3(), fwd = new THREE.Vector3(), right = new THREE.Vector3();
  const dir = new THREE.Vector3(), pos = new THREE.Vector3(), sunDir = new THREE.Vector3();
  const q = new THREE.Quaternion(), basis = new THREE.Matrix4();

  function update(dt) {
    if (!api.active || !sample) return;
    // Position along the orbit for this frame, holding after 30 s without data.
    const f = clamp(Date.now() / 1000 + offset - sample.t, -2, 30) / sample.dt;
    const axis = new THREE.Vector3().crossVectors(sample.a, sample.b).normalize();
    const local = sample.a.clone().applyAxisAngle(axis, sample.a.angleTo(sample.b) * f);
    const altM = (sample.alt + (sample.nextAlt - sample.alt) * f) * 1000;
    fwd.crossVectors(axis, local).normalize();
    local.multiplyScalar(1 + altM / EARTH_M); // Earth radii, Earth-fixed

    earth.updateWorldMatrix(true, false);
    earth.getWorldQuaternion(q);
    up.copy(local).normalize().applyQuaternion(q);
    fwd.applyQuaternion(q);
    right.crossVectors(fwd, up);

    zoom += (zoomTarget - zoom) * (1 - Math.exp(-8 * dt));
    const dist = zoom * THIRD_M;
    dir.copy(fwd).multiplyScalar(Math.cos(yaw)).addScaledVector(right, Math.sin(yaw))
      .multiplyScalar(Math.cos(pitch)).addScaledVector(up, Math.sin(pitch));

    pos.copy(local);
    earth.localToWorld(pos);
    camera.position.copy(pos).addScaledVector(dir, -dist * earth.scale.x / EARTH_M);
    camera.up.copy(up);
    camera.lookAt(pos.copy(camera.position).add(dir));

    cam.aspect = camera.aspect; cam.updateProjectionMatrix();
    cam.quaternion.copy(camera.quaternion);
    cam.position.copy(dir).multiplyScalar(-dist);
    holder.visible = dist > 70; // closer than this is first person
    holder.quaternion.setFromRotationMatrix(basis.makeBasis(right, up, fwd.clone().negate()));

    // Sunlight. h = height (km) at which the Sun's ray to the station passes Earth.
    earth.getWorldPosition(sunDir).negate().normalize();
    const now = performance.now() / 1000;
    let testKm = null;
    if (test) {
      testKm = test.dir * (-15 + (now - test.start) * 2.65); // real shadow-edge speed, km/s
      if (test.dir < 0) testKm += sweep ? 5 : 44;
      if (now - test.start > 28) test = null;
      else sunDir.copy(fwd).multiplyScalar(0.94).addScaledVector(up, -0.34); // Sun 20 deg below level
    }
    const station = local.clone().applyQuaternion(q);
    const along = station.dot(sunDir);
    const grad = station.addScaledVector(sunDir, -along);
    const h = testKm ?? (along > 0 ? 10000 : (grad.length() - 1) * EARTH_M / 1000);
    if (testKm === null) SUN.uGrad.value.copy(grad).normalize();
    else SUN.uGrad.value.copy(up);

    // Cinematic sweep: stretch the shadow edge so the far end of the station lags about 5 s.
    const n = SUN.uGrad.value;
    const extent = Math.abs(n.dot(right)) * stationSize.x + Math.abs(n.dot(up)) * stationSize.y
      + Math.abs(n.dot(fwd)) * stationSize.z;
    SUN.uStretch.value = sweep ? 13000 / Math.max(extent, 10) : 1;
    SUN.uRamp.value = sweep ? 6 : 50;
    SUN.uH0.value = h;
    SUN.uUp.value.copy(up);
    SUN.uDay.value = THREE.MathUtils.smoothstep(up.dot(sunDir), -0.25, 0.35);

    sun.color.setRGB(1, 0.96, 0.9); // reddening now happens per pixel
    sun.position.copy(sunDir).multiplyScalar(200);
    sun.intensity = 3;
    fill.position.copy(up);
    const sunOn = THREE.MathUtils.smoothstep(h, 0, SUN.uRamp.value);
    fill.intensity = THREE.MathUtils.lerp(1.2, 0.15, sunOn);
  }

  return api;
}