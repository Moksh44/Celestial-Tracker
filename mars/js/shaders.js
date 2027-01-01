/**
 * shaders.js: every GLSL program in the simulation.
 *
 * Plain Three.js ShaderMaterial source. All fragment shaders write linear-light
 * HDR colour to gl_FragColor; OutputPass applies ACES and sRGB once at the end.
 *
 * Scene frame: planet fixed at the origin with radius 1, +Y to the north pole,
 * +X to 0 E, -Z to 90 E. Only uSunDir moves.
 *
 * To reuse the surface shader elsewhere, supply an equirectangular colour map
 * (uAlbedoTex, sRGB colour space) and a tangent-space normal map (uNormalTex,
 * +X east, +Y north), both with 180 W at the left edge, plus the uniforms that
 * tiles.js exposes. Set uDetailMaxLevel to 0 to run without tiles.
 */

// ---------------------------------------------------------------------------
// Shared chunks
// ---------------------------------------------------------------------------

const COMMON_GLSL = /* glsl */ `
#define PI 3.141592653589793
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
`;

/** Value noise on an integer hash: exact at every zoom, no banding or repeats. */
export const NOISE_GLSL = /* glsl */ `
const mat3 OCTAVE = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);

float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = p - i;
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  const uvec3 K = uvec3(1597334673u, 3812015801u, 2798796415u);
  uvec3 a = uvec3(ivec3(i)) * K;
  uvec3 b = a + K;
  uvec4 xy = uvec4(a.x ^ a.y, b.x ^ a.y, a.x ^ b.y, b.x ^ b.y);
  uvec4 lo = (xy ^ uvec4(a.z)) * K.x;
  uvec4 hi = (xy ^ uvec4(b.z)) * K.x;
  vec4 n = mix(vec4(lo >> 8u), vec4(hi >> 8u), f.z) / 16777215.0;
  vec2 m = mix(n.xz, n.yw, f.x);
  return mix(m.x, m.y, f.y);
}

float fbm(vec3 p, int octaves) {
  float sum = 0.0, amp = 0.5, total = 0.0;
  for (int i = 0; i < octaves; i++) {
    sum += amp * noise3(p);
    total += amp;
    p = OCTAVE * p * 2.03;
    amp *= 0.5;
  }
  return sum / total;
}
`;

/** Thin CO2 air carrying fine dust, plus a detached ice haze. Lengths in planet radii. */
export const AIR_GLSL = /* glsl */ `
const float DUST_H = 0.0032;                      // 11 km scale height
const vec3 DUST_TAU = vec3(0.088, 0.102, 0.130);  // vertical optical depth
const vec3 DUST_TINT = vec3(1.00, 0.655, 0.430);  // dust absorbs blue
const float ICE_ALT = 0.0125;                     // 42 km
const float ICE_WIDTH = 0.0050;
const float ICE_TAU = 0.0085;
const vec3 ICE_TINT = vec3(0.56, 0.75, 1.00);

// Chapman function: air mass along a ray including curvature, valid below the
// horizon. x = radius / scale height, c = cosine of the zenith angle.
float airmass(float x, float c) {
  float k = sqrt(0.5 * PI * x);
  if (c >= 0.0) return k / ((k - 1.0) * c + 1.0);
  float x0 = x * sqrt(max(1.0 - c * c, 0.0));
  return 2.0 * sqrt(0.5 * PI * x0) * exp(min(x - x0, 50.0)) - k / (1.0 - (k - 1.0) * c);
}

vec3 sunThroughDust(float altitude, float c) {
  return exp(-DUST_TAU * exp(-altitude / DUST_H) * airmass((1.0 + altitude) / DUST_H, c));
}

// Fine dust throws blue light into a tighter forward lobe than red. That is why
// Martian sunsets are blue while the rest of the sky is butterscotch.
vec3 dustPhase(float c) {
  vec3 g = vec3(0.60, 0.67, 0.78);
  vec3 lobe = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * c, vec3(1.5));
  float glow = 0.19 / pow(1.81 - 1.8 * c, 1.5); // diffraction peak close to the Sun
  vec3 p = 0.4 + 0.5 * lobe + vec3(0.14, 0.22, 0.34) * glow;
  return p / (1.0 + 0.20 * p); // stands in for the light lost to multiple scattering
}

float icePhase(float c) {
  return 0.6 + 0.3 * c * c + 3.0 * pow(max(c, 0.0), 14.0);
}

// Light scattered toward the camera by the dust above a point on the ground:
// four-point Gauss-Laguerre quadrature over altitude, so the glow carries past
// the terminator for as long as the upper dust still sees the Sun.
vec3 hazeOverGround(float cosView, float cosSun, float cosScatter, out vec3 through) {
  const vec4 X = vec4(0.32255, 1.74576, 4.53662, 9.39507);
  const vec4 W = vec4(0.603154, 0.357419, 0.038888, 0.000539);
  float x0 = 1.0 / DUST_H;
  float viewMass = airmass(x0, cosView);
  through = exp(-DUST_TAU * viewMass);
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    float density = exp(-X[i]);
    sum += W[i] * exp(-DUST_TAU * density * (viewMass + airmass(x0 + X[i], cosSun)));
  }
  vec3 dust = DUST_TINT * dustPhase(cosScatter) * DUST_TAU * viewMass * sum;

  float iceSlant = ICE_TAU / sqrt(1.0 - (1.0 - cosView * cosView) * 0.9755);
  float iceLit = smoothstep(-0.17, 0.0, cosSun);
  return 0.25 * (dust + ICE_TINT * icePhase(cosScatter) * iceSlant * iceLit);
}
`;

/** Where Martian clouds form, and what they look like when they do. */
export const CLOUD_GLSL = /* glsl */ `
// Upslope cloud on a volcano: hugs the flank, trails west on the easterlies,
// and leaves the caldera poking through.
float plume(vec2 lonLat, vec2 peak, float reach) {
  float dx = mod(lonLat.x - peak.x + 180.0, 360.0) - 180.0;
  float dy = lonLat.y - peak.y;
  float along = dx > 0.0 ? dx / 3.0 : dx / reach;
  float width = 3.0 + 0.14 * max(-dx, 0.0);
  float summit = 1.0 - 0.9 * exp(-(dx * dx + dy * dy) / 1.1);
  return summit * exp(-along * along - dy * dy / (width * width));
}

float cloudRegion(vec3 P, vec3 sun) {
  vec2 lonLat = degrees(vec2(atan(-P.z, P.x), asin(clamp(P.y, -1.0, 1.0))));
  float decl = sun.y;
  // Positive in the local afternoon, when upslope clouds peak.
  float afternoon = smoothstep(-0.5, 0.7, P.x * sun.z - P.z * sun.x);
  // Northern spring and summer (aphelion) are the cold, cloudy half of the year.
  float aphelion = smoothstep(-0.08, 0.26, decl);

  float peaks = (0.55 + 0.45 * aphelion) * (0.45 + 0.55 * afternoon);
  float clear = 1.0;
  clear *= 1.0 - peaks * plume(lonLat, vec2(226.2, 18.65), 9.0);        // Olympus Mons
  clear *= 1.0 - peaks * plume(lonLat, vec2(239.9, -8.35), 14.0);       // Arsia Mons
  clear *= 1.0 - peaks * 0.9 * plume(lonLat, vec2(247.0, 1.48), 9.0);   // Pavonis Mons
  clear *= 1.0 - peaks * plume(lonLat, vec2(255.9, 11.92), 10.0);       // Ascraeus Mons
  clear *= 1.0 - peaks * 0.7 * plume(lonLat, vec2(250.4, 40.47), 13.0); // Alba Mons
  clear *= 1.0 - peaks * 0.9 * plume(lonLat, vec2(147.2, 25.02), 9.0);  // Elysium Mons

  float belt = (lonLat.y - 9.0) / 14.0;
  clear *= 1.0 - 0.36 * aphelion * exp(-belt * belt);                                  // aphelion belt
  clear *= 1.0 - 0.95 * smoothstep(44.0, 66.0, lonLat.y) * (1.0 - smoothstep(-0.20, 0.16, decl));
  clear *= 1.0 - 0.95 * smoothstep(38.0, 62.0, -lonLat.y) * smoothstep(-0.16, 0.20, decl);
  clear *= 1.0 - 0.20 * smoothstep(18.0, 44.0, abs(lonLat.y));                         // stray streamers
  return 1.0 - clear;
}

// Cloud amount 0..1. "octaves" sets the filament detail; 0 gives a soft version
// for shadows. The pattern drifts with uCloudShift, the regions stay put.
float cloudDensity(vec3 P, vec3 sun, float shift, float octaves) {
  float region = cloudRegion(P, sun);
  if (region < 0.03) return 0.0;

  float c = cos(shift), s = sin(shift);
  // Faster variation north-south than east-west makes broad zonal sheets.
  vec3 q = vec3(c * P.x - s * P.z, P.y, c * P.z + s * P.x) * vec3(2.7, 7.0, 2.7);
  vec3 w = vec3(noise3(q * 0.7 + 11.3), noise3(q * 0.7 + 47.1), noise3(q * 0.7 + 83.9)) - 0.5;
  q += w * vec3(1.9, 1.5, 1.9);

  float threshold = mix(0.60, 0.30, region);
  float density = smoothstep(threshold, threshold + 0.44, fbm(q, 4)) * smoothstep(0.03, 0.62, region);
  if (octaves > 0.0 && density > 0.0) {
    // Fibres drawn out along the wind. The stretch is kept at every octave, so
    // they stay streaks however close the camera gets.
    vec3 r = q * vec3(2.0, 4.6, 2.0) + w * 2.2;
    float amp = 0.5, sum = 0.0, total = 0.0;
    for (int i = 0; i < 8; i++) {
      float use = clamp(octaves - float(i), 0.0, 1.0);
      if (use <= 0.0) break;
      sum += amp * use * noise3(r);
      total += amp * use;
      r = r * 2.07 + 19.7;
      amp *= 0.66;
    }
    density *= clamp(0.12 + 1.75 * sum / total, 0.25, 1.4);
  }
  return min(density, 1.0);
}
`;

// ---------------------------------------------------------------------------
// Surface
// ---------------------------------------------------------------------------

export const marsVertex = /* glsl */ `
varying vec3 vWorldPos;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorldPos = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

export const marsFragment = /* glsl */ `
uniform sampler2D uAlbedoTex;
uniform sampler2D uNormalTex;
uniform float uNormalStrength;
uniform float uSunIntensity;
uniform vec3 uSunDir;
uniform float uAtmoOn;
uniform float uCloudsOn;
uniform float uCloudShift;

// From tiles.js
uniform sampler2D uPages;
uniform mediump sampler2DArray uTilePool;
uniform sampler2D uDetailLow;
uniform float uDetailMaxLevel;
uniform float uDetailFade;

varying vec3 vWorldPos;

${COMMON_GLSL}
${NOISE_GLSL}
${AIR_GLSL}
${CLOUD_GLSL}

// NASA tiles add structure finer than the 4K map without changing its colour.
// uDetailLow is the same mosaic at low resolution, so tile / low is pure local
// detail: continuous across tile edges, whatever each mosaic's colour balance.
vec3 addTileDetail(vec3 base, vec2 uv) {
  float covered = 0.0, value = 0.0;
  int finest = int(uDetailMaxLevel + 0.5);
  for (int level = finest; level >= 4; level--) {
    int rows = 1 << level;
    vec2 t = vec2(uv.x * float(rows * 2), (1.0 - uv.y) * float(rows));
    ivec2 cell = ivec2(floor(t));
    cell.x = ((cell.x % (rows * 2)) + rows * 2) % (rows * 2);
    cell.y = clamp(cell.y, 0, rows - 1);
    int page = 2 * ((1 << (2 * level)) - 256) / 3 + cell.y * rows * 2 + cell.x;
    vec2 entry = texelFetch(uPages, ivec2(page & 255, page >> 8), 0).rg;
    if (entry.r > 0.0) {
      float slot = floor(entry.r * 255.0 + 0.5) - 1.0;
      float share = entry.g * (1.0 - covered);
      value += share * textureLod(uTilePool, vec3(t - floor(t), slot), 0.0).r;
      covered += share;
      if (covered > 0.995) break;
    }
  }
  if (covered < 0.004) return base;

  float low = textureLod(uDetailLow, uv, 0.0).r;
  float detail = clamp((value / covered + 0.02) / (low + 0.02), 0.3, 2.4);
  float lod = log2(float(textureSize(uAlbedoTex, 0).x) / 1024.0);
  float target = luma(textureLod(uAlbedoTex, uv, lod).rgb) * pow(detail, 1.55);
  vec3 refined = base * clamp(target / max(luma(base), 0.004), 0.2, 4.0);
  return mix(base, refined, covered * uDetailFade);
}

// The source map is stretched for display: vivid orange, with dark plains six
// times darker than dust. Measured reflectances differ by about three and are
// far less saturated, so pull both back.
vec3 naturalColor(vec3 c) {
  float y = max(luma(c), 1e-4);
  float ice = smoothstep(0.55, 0.85, c.b / max(c.r, 1e-3)) * smoothstep(0.22, 0.5, y);
  // Bright ground is dust (butterscotch); dark ground is basalt (grey-brown).
  vec3 rock = mix(vec3(1.0, 0.985, 0.95), vec3(0.90, 1.07, 0.70), smoothstep(0.05, 0.22, y));
  vec3 hue = mix(vec3(1.0), c / y, 0.56) * mix(rock, vec3(1.0), ice);
  return hue / luma(hue) * 0.200 * pow(y / 0.2476, 0.73);
}

// Oren-Nayar: rough, matte regolith. Both denominators are kept off zero.
float roughDiffuse(vec3 n, vec3 l, vec3 v) {
  const float S2 = 0.80;
  float nl = max(dot(n, l), 0.0), nv = max(dot(n, v), 0.0);
  float s = max(dot(l, v) - nl * nv, 0.0);
  return nl * (1.0 - 0.5 * S2 / (S2 + 0.33) + 0.45 * S2 / (S2 + 0.09) * s / max(max(nl, nv), 0.1));
}

void main() {
  vec3 P = normalize(vWorldPos);
  vec3 dPx = dFdx(vWorldPos), dPy = dFdy(vWorldPos);
  float cosSun = dot(P, uSunDir);
  if (cosSun < -0.26) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }

  // Longitude and latitude with analytic gradients: no seam at 180 E and no
  // pinched triangles at the poles.
  float r2 = max(P.x * P.x + P.z * P.z, 1e-7), r = sqrt(r2);
  vec2 uv = vec2(atan(-P.z, P.x) / (2.0 * PI) + 0.5, asin(clamp(P.y, -1.0, 1.0)) / PI + 0.5);
  vec2 gx = vec2((P.z * dPx.x - P.x * dPx.z) / (r2 * 2.0 * PI), dPx.y / (r * PI)) * 0.8;
  vec2 gy = vec2((P.z * dPy.x - P.x * dPy.z) / (r2 * 2.0 * PI), dPy.y / (r * PI)) * 0.8;

  vec3 base = textureGrad(uAlbedoTex, uv, gx, gy).rgb;
  if (uDetailMaxLevel > 3.5 && uDetailFade > 0.0) base = addTileDetail(base, uv);
  vec3 albedo = naturalColor(base);

  vec3 east = vec3(P.z, 0.0, -P.x) / r;
  vec3 north = cross(P, east);
  vec3 n = textureGrad(uNormalTex, uv, gx, gy).xyz * 2.0 - 1.0;
  vec3 N = normalize(east * n.x * uNormalStrength + north * n.y * uNormalStrength + P * max(n.z, 0.05));

  vec3 V = normalize(cameraPosition - vWorldPos);
  float cosView = max(dot(P, V), 0.0);

  vec3 air = sunThroughDust(0.0, cosSun);
  vec3 sunlight = mix(vec3(smoothstep(-0.004, 0.004, cosSun)), air, uAtmoOn);
  if (uCloudsOn > 0.0 && cosSun > 0.0) {
    // The shadow lands down-Sun of the cloud that casts it.
    vec3 caster = normalize(P + uSunDir * 0.004 / max(cosSun, 0.12));
    sunlight *= 1.0 - 0.32 * uCloudsOn * cloudDensity(caster, uSunDir, uCloudShift, 0.0);
  }

  // Skylight: butterscotch by day. Around the terminator the ground is lit by
  // the forward-scattered glow around the Sun, which is blue on Mars.
  float dusk = exp(-pow(max(-cosSun, 0.0) / 0.065, 1.3)) * (1.0 - smoothstep(0.0, 0.25, cosSun));
  vec3 skylight = vec3(1.0, 0.72, 0.50) * (1.0 - air) * 0.5 * max(cosSun, 0.0) + vec3(0.60, 0.76, 1.0) * 0.020 * dusk;

  vec3 color = albedo * (roughDiffuse(N, uSunDir, V) * sunlight + skylight * uAtmoOn);
  if (uAtmoOn > 0.0) {
    vec3 through;
    vec3 haze = hazeOverGround(cosView, cosSun, -dot(V, uSunDir), through);
    color = mix(color, color * through + haze, uAtmoOn);
  }
  gl_FragColor = vec4(max(color, 0.0) * uSunIntensity, 1.0);
}
`;

// ---------------------------------------------------------------------------
// Clouds: a slightly raised shell
// ---------------------------------------------------------------------------

export const cloudVertex = marsVertex;

export const cloudFragment = /* glsl */ `
uniform vec3 uSunDir;
uniform float uSunIntensity;
uniform float uAtmoOn;
uniform float uCloudsOn;
uniform float uCloudShift;
uniform float uCloudOpacity;

varying vec3 vWorldPos;

${COMMON_GLSL}
${NOISE_GLSL}
${AIR_GLSL}
${CLOUD_GLSL}

void main() {
  vec3 P = normalize(vWorldPos);
  float pixel = max(length(dFdx(vWorldPos)), length(dFdy(vWorldPos)));
  float cosSun = dot(P, uSunDir);
  if (uCloudsOn <= 0.0 || cosSun < -0.17) discard;

  // As many filament octaves as the screen can resolve, and no more.
  float octaves = clamp(log2(0.02 / max(pixel, 1e-6)) / 1.08, 1.5, 8.0);
  float density = cloudDensity(P, uSunDir, uCloudShift, octaves);
  if (density < 0.004) discard;

  vec3 V = normalize(cameraPosition - vWorldPos);
  float cosView = max(abs(dot(P, V)), 0.05);
  // Thin ice looks denser edge-on, but never hides the ground.
  float alpha = min(1.0 - pow(1.0 - uCloudOpacity * density, clamp(1.0 / cosView, 1.0, 1.9)), 0.42);

  vec3 light = mix(vec3(smoothstep(-0.02, 0.02, cosSun)), sunThroughDust(0.004, cosSun), uAtmoOn);
  light *= 0.36 + 0.64 * max(cosSun, 0.0);
  vec3 color = vec3(0.40, 0.445, 0.475) * light + vec3(0.012, 0.016, 0.022) * smoothstep(-0.16, 0.05, cosSun);
  gl_FragColor = vec4(color * uSunIntensity, alpha * uCloudsOn);
}
`;

// ---------------------------------------------------------------------------
// Limb: backside shell, visible only as a ring around the planet
// ---------------------------------------------------------------------------

export const atmosphereVertex = marsVertex;

/** Premultiplied output: haze adds its own light and dims whatever is behind it. */
export const atmosphereFragment = /* glsl */ `
uniform vec3 uSunDir;
uniform float uSunIntensity;
uniform float uAtmoOn;
uniform float uAtmoRadius;

varying vec3 vWorldPos;

${COMMON_GLSL}
${AIR_GLSL}

void main() {
  vec3 ray = normalize(vWorldPos - cameraPosition);
  vec3 nearest = cameraPosition - ray * dot(cameraPosition, ray);
  float half2 = uAtmoRadius * uAtmoRadius - dot(nearest, nearest);
  if (uAtmoOn <= 0.0 || half2 <= 0.0) discard;
  float halfChord = sqrt(half2);

  float c = dot(ray, uSunDir);
  vec3 dustSource = 0.25 * DUST_TINT * dustPhase(c) * DUST_TAU / DUST_H;
  vec3 iceSource = 0.25 * ICE_TINT * icePhase(c) * vec3(ICE_TAU / (ICE_WIDTH * 1.7725));

  vec3 light = vec3(0.0);
  vec3 through = vec3(1.0);
  const int STEPS = 20;
  for (int i = 0; i < STEPS; i++) {
    // Quadratic spacing packs samples around the tangent point.
    float u = (float(i) + 0.5) / float(STEPS) * 2.0 - 1.0;
    float len = halfChord * 4.0 * abs(u) / float(STEPS);
    vec3 S = nearest + ray * halfChord * u * abs(u);
    float radius = length(S);
    float altitude = max(radius - 1.0, 0.0);
    float edge = 1.0 - smoothstep(0.7, 1.0, altitude / (uAtmoRadius - 1.0));

    float dust = exp(-altitude / DUST_H) * edge;
    float layer = (altitude - ICE_ALT) / ICE_WIDTH;
    float ice = exp(-layer * layer) * edge;
    vec3 sunlight = sunThroughDust(altitude, dot(S, uSunDir) / radius);

    light += through * (dustSource * dust + iceSource * ice) * sunlight * len;
    through *= exp(-DUST_TAU / DUST_H * dust * len);
  }
  float opacity = 1.0 - luma(through);
  gl_FragColor = vec4(light * uSunIntensity, opacity) * uAtmoOn;
}
`;

// ---------------------------------------------------------------------------
// Landmark markers: small rings of constant screen size
// ---------------------------------------------------------------------------

export const pinVertex = /* glsl */ `
uniform float uPixelRatio;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = 15.0 * uPixelRatio;
}
`;

export const pinFragment = /* glsl */ `
uniform float uOpacity;
void main() {
  float d = length(gl_PointCoord - 0.5) * 15.0;
  float ring = 1.0 - smoothstep(0.55, 1.25, abs(d - 5.0));
  float dot_ = 1.0 - smoothstep(1.0, 1.9, d);
  float alpha = max(ring * 0.85, dot_) * uOpacity;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(vec3(1.0, 0.93, 0.84), alpha);
}
`;

// ---------------------------------------------------------------------------
// Sky. Everything here is infinitely far away: camera rotation only, drawn on
// the far plane behind the planet.
// ---------------------------------------------------------------------------

const AT_INFINITY_GLSL = /* glsl */ `
vec4 atInfinity(vec3 viewDir) {
  vec4 p = projectionMatrix * vec4(viewDir, 1.0);
  p.z = p.w * 0.999999;
  return p;
}
`;

export const skyVertex = /* glsl */ `
varying vec3 vDir;
${AT_INFINITY_GLSL}
void main() {
  vDir = position;
  gl_Position = atInfinity(mat3(viewMatrix) * mat3(modelMatrix) * position);
}
`;

/** A faint Milky Way in its true position. vDir is a J2000 equatorial direction. */
export const skyFragment = /* glsl */ `
varying vec3 vDir;
${COMMON_GLSL}
${NOISE_GLSL}
void main() {
  vec3 d = normalize(vDir);
  vec3 g = vec3(
    dot(d, vec3(-0.0548755604, -0.8734370902, -0.4838350155)),
    dot(d, vec3(0.4941094279, -0.4448296300, 0.7469822445)),
    dot(d, vec3(-0.8676661490, -0.1980763734, 0.4559837762)));
  float toCentre = 0.5 + 0.5 * g.x;
  float width = mix(0.09, 0.17, toCentre * toCentre);
  float band = exp(-g.z * g.z / (width * width)) * mix(0.30, 1.0, toCentre * toCentre);
  if (band < 0.01) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  float grain = fbm(g * vec3(5.0, 5.0, 11.0), 5);
  float lane = smoothstep(0.42, 0.68, fbm(g * vec3(4.0, 4.0, 15.0) + 9.0, 4)) * exp(-g.z * g.z / 0.006);
  float glow = band * (0.35 + 1.1 * grain * grain) * (1.0 - 0.75 * lane);
  gl_FragColor = vec4(vec3(0.0125, 0.0120, 0.0128) * glow, 1.0);
}
`;

export const starVertex = /* glsl */ `
attribute float aMagnitude;
attribute vec3 aColor;
uniform float uPixelRatio;
varying vec3 vColor;
${AT_INFINITY_GLSL}
void main() {
  gl_Position = atInfinity(mat3(viewMatrix) * mat3(modelMatrix) * position);
  float flux = pow(10.0, -0.4 * (aMagnitude - 2.0));
  gl_PointSize = clamp(1.7 + 0.95 * log2(1.0 + 2.0 * flux), 1.7, 7.0) * uPixelRatio;
  vColor = aColor * min(1.25 * pow(flux, 0.60), 3.6);
}
`;

export const starFragment = /* glsl */ `
varying vec3 vColor;
void main() {
  vec2 p = gl_PointCoord - 0.5;
  float glow = exp(-dot(p, p) * 18.0) - 0.011;
  if (glow <= 0.0) discard;
  gl_FragColor = vec4(vColor * glow, 1.0);
}
`;

export const sunVertex = /* glsl */ `
uniform vec3 uSunDir;
uniform float uExtent;
varying vec2 vOffset;
${AT_INFINITY_GLSL}
void main() {
  vOffset = position.xy * uExtent;
  gl_Position = atInfinity(mat3(viewMatrix) * uSunDir + vec3(vOffset, 0.0));
}
`;

/** Disc at its true angular size, with a restrained camera glare around it. */
export const sunFragment = /* glsl */ `
uniform float uDiscRadius;
uniform float uExtent;
varying vec2 vOffset;
void main() {
  float r = length(vOffset);
  float disc = 1.0 - smoothstep(uDiscRadius * 0.9, uDiscRadius * 1.1, r);
  float glare = 2.6 * exp(-r / 0.0065) + 0.20 * exp(-r / 0.024) + 0.022 * exp(-r / 0.075);
  float fade = 1.0 - smoothstep(0.55, 1.0, r / uExtent);
  gl_FragColor = vec4((vec3(1.0, 0.975, 0.94) * disc * 9.0 + vec3(1.0, 0.95, 0.89) * glare) * fade, 1.0);
}
`;