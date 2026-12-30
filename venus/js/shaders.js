// All GLSL for the Venus simulation. Self-contained: no imports.
//
// Conventions shared by every shader
//   - planet-centred, planet-fixed frame, Venus radius = 1, north = +Y
//   - direction(lat, lon) = (cos lat cos lon, sin lat, -cos lat sin lon), lon east
//   - maps are equirectangular: u 0..1 = 180W..180E, v 0..1 = 90S..90N
//   - output is linear-light HDR; tone mapping and sRGB happen once, in OutputPass

const common = /* glsl */ `
  #define PI 3.141592653589793
  #define TAU 6.283185307179586

  // Exact unit tangents. East = d(position)/d(lon), north = cross(N, east).
  vec3 eastTangent(vec3 n) {
    vec2 h = vec2(n.z, -n.x);
    float l = length(h);
    return l > 1e-5 ? vec3(h.x / l, 0.0, h.y / l) : vec3(1.0, 0.0, 0.0);
  }
  vec2 sphereUV(vec3 n) {
    return vec2(atan(-n.z, n.x) / TAU + 0.5, asin(clamp(n.y, -1.0, 1.0)) / PI + 0.5);
  }
  // UV derivatives projected from the smooth 3D normal. Longitude itself is
  // never differentiated, so there is no jump at the +-180 meridian.
  void uvGradients(vec3 n, vec3 e, vec3 b, out vec2 gx, out vec2 gy) {
    vec3 dx = dFdx(n), dy = dFdy(n);
    float c = max(length(n.xz), 1e-4);
    gx = vec2(dot(dx, e) / (c * TAU), dot(dx, b) / PI);
    gy = vec2(dot(dy, e) / (c * TAU), dot(dy, b) / PI);
  }
  // Mipmapped when minified, Catmull-Rom when magnified (no bilinear diamonds).
  vec3 sampleMap(sampler2D map, vec2 uv, vec2 gx, vec2 gy) {
    vec3 mip = textureGrad(map, uv, gx, gy).rgb;
    vec2 size = vec2(textureSize(map, 0));
    float footprint = max(length(gx * size), length(gy * size));
    if (footprint > 0.95) return mip;
    vec2 p = uv * size, c = floor(p - 0.5) + 0.5, f = p - c;
    vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    vec2 w3 = f * f * (-0.5 + 0.5 * f);
    vec2 w12 = w1 + w2, o12 = w2 / w12;
    vec2 a = (c - 1.0) / size, m = (c + o12) / size, z = (c + 2.0) / size;
    vec3 s = textureLod(map, vec2(m.x, a.y), 0.0).rgb * w12.x * w0.y
           + textureLod(map, vec2(a.x, m.y), 0.0).rgb * w0.x * w12.y
           + textureLod(map, m, 0.0).rgb * w12.x * w12.y
           + textureLod(map, vec2(z.x, m.y), 0.0).rgb * w3.x * w12.y
           + textureLod(map, vec2(m.x, z.y), 0.0).rgb * w12.x * w3.y;
    float w = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
    return mix(max(s / w, 0.0), mip, smoothstep(0.55, 0.95, footprint));
  }
  // Cubic B-spline over one mip level: a smooth low-pass without blocky texels.
  vec3 smoothMap(sampler2D map, vec2 uv, int lod) {
    vec2 size = vec2(textureSize(map, lod));
    vec2 p = uv * size - 0.5, i = floor(p), f = p - i, g = 1.0 - f;
    vec2 w0 = g * g * g / 6.0, w1 = (4.0 - 6.0 * f * f + 3.0 * f * f * f) / 6.0;
    vec2 w3 = f * f * f / 6.0, w2 = 1.0 - w0 - w1 - w3;
    vec2 s0 = w0 + w1, s1 = w2 + w3;
    vec2 a = (i - 0.5 + w1 / s0) / size, b = (i + 1.5 + w3 / s1) / size;
    float l = float(lod);
    return (textureLod(map, a, l).rgb * s0.x + textureLod(map, vec2(b.x, a.y), l).rgb * s1.x) * s0.y
         + (textureLod(map, vec2(a.x, b.y), l).rgb * s0.x + textureLod(map, b, l).rgb * s1.x) * s1.y;
  }
  // Sunlight under a thick scattering atmosphere. muG is the geometric sun
  // height, mu the same with surface relief. Fades through amber to true zero.
  vec3 sunlight(float mu, float muG) {
    float direct = 0.5 * (mu + sqrt(mu * mu + 0.022));
    float twilight = smoothstep(-0.24, 0.13, muG);
    vec3 path = exp(-vec3(0.10, 0.42, 1.05) * (1.0 - smoothstep(-0.20, 0.36, muG)));
    vec3 scattered = vec3(1.0, 0.56, 0.24) * 0.030 * twilight * (1.0 - smoothstep(0.0, 0.4, muG));
    return direct * twilight * twilight * path + scattered * twilight;
  }
`;

// ---------------------------------------------------------------- surface --

export const venusVertex = /* glsl */ `
  varying vec3 vPos;
  void main() {
    vPos = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const venusFragment = /* glsl */ `
  precision highp sampler2DArray;
  varying vec3 vPos;
  uniform sampler2D uSurfaceMap;
  uniform sampler2D uNormalMap;
  uniform float uNormalScale;
  uniform float uSurfaceFlip;   // 1 = un-rotated remote mirror in use
  uniform vec3 uSunDir;
  uniform float uRadarLamp;     // optional view-aligned light for the night side

  // Streamed Magellan tiles (tiles.js)
  uniform sampler2DArray uTiles;    // R = radar brightness, G = usable coverage
  uniform sampler2D uPageTable;     // 512x256: slot lo, slot hi, level, fade
  uniform float uTileBlend;
  ${common}

  vec4 pageAt(vec2 g) {
    ivec2 cell = ivec2(int(floor(fract(g.x) * 512.0)), int(clamp(floor(g.y * 256.0), 0.0, 255.0)));
    return texelFetch(uPageTable, cell, 0) * 255.0;
  }
  float slotOf(vec4 page) { return floor(page.r + 0.5) + 256.0 * floor(page.g + 0.5); }
  vec2 gridOf(vec4 page) { float r = exp2(floor(page.b + 0.5)); return vec2(r * 2.0, r); }
  vec2 insideTile(vec2 st) { return clamp(st, 0.5 / 256.0, 255.5 / 256.0); }

  // Feather an edge only where the neighbouring tile is absent or arriving.
  float edgeWeight(float d, vec4 neighbour) {
    float open = smoothstep(0.0, 0.16, d);
    return neighbour.b < 0.5 ? open : mix(open, 1.0, neighbour.a / 255.0);
  }

  // Returns detail ratio in x, blend weight in y, brightness slope in zw.
  vec4 radarDetail(vec2 uv, vec2 gx, vec2 gy, float absLat, out float presence) {
    presence = 0.0;
    vec4 none = vec4(1.0, 0.0, 0.0, 0.0);
    float polar = 1.0 - smoothstep(74.0, 79.5, absLat);
    if (uTileBlend * polar <= 0.001) return none;
    vec2 g = vec2(uv.x, 1.0 - uv.y);       // row 0 is north, like the WMTS grid
    vec4 page = pageAt(g);
    if (page.b < 0.5) return none;

    float slot = slotOf(page), level = floor(page.b + 0.5);
    vec2 n = gridOf(page);
    vec2 local = fract(g * n), st = insideTile(local);
    vec2 dx = vec2(gx.x, -gx.y) * n, dy = vec2(gy.x, -gy.y) * n;
    vec2 s = textureGrad(uTiles, vec3(st, slot), dx, dy).rg;

    // Low-frequency reference: a wide mean that reads across tile borders,
    // at a roughly constant ground scale for every level.
    float lod = level - 1.5;
    float mean = textureLod(uTiles, vec3(st, slot), lod).r * 2.0, total = 2.0;
    vec2 reach = 0.7 * exp2(lod) / 256.0 / n;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * PI / 4.0;
      vec2 q = g + vec2(cos(a), sin(a)) * reach * (i % 2 == 0 ? 1.0 : 0.6);
      vec4 p = pageAt(q);
      if (p.b < 0.5) continue;
      float l = max(lod + floor(p.b + 0.5) - level, 0.0);
      mean += textureLod(uTiles, vec3(insideTile(fract(q * gridOf(p))), slotOf(p)), l).r;
      total += 1.0;
    }
    mean /= total;
    // A ratio cancels multiplicative gain differences between orbits.
    float ratio = clamp((s.r + 0.03) / (mean + 0.03), 0.4, 2.1);

    vec2 side = vec2(local.x < 0.5 ? -1.0 : 1.0, local.y < 0.5 ? -1.0 : 1.0);
    vec2 d = min(local, 1.0 - local);
    vec2 hop = side * (d + 0.004) / n;
    float edge = 1.0;
    if (d.x < 0.16) edge *= edgeWeight(d.x, pageAt(g + vec2(hop.x, 0.0)));
    if (d.y < 0.16) edge *= edgeWeight(d.y, pageAt(g + vec2(0.0, hop.y)));
    if (max(d.x, d.y) < 0.16) edge *= edgeWeight(length(d), pageAt(g + hop));

    presence = edge * (page.a / 255.0) * polar * uTileBlend;
    float w = smoothstep(0.05, 0.95, s.g) * presence;

    vec2 texel = max(vec2(1.0 / 256.0), 0.7 * max(abs(dx), abs(dy)));
    float e = textureGrad(uTiles, vec3(insideTile(st + vec2(texel.x, 0.0)), slot), dx, dy).r
            - textureGrad(uTiles, vec3(insideTile(st - vec2(texel.x, 0.0)), slot), dx, dy).r;
    float t = textureGrad(uTiles, vec3(insideTile(st - vec2(0.0, texel.y)), slot), dx, dy).r
            - textureGrad(uTiles, vec3(insideTile(st + vec2(0.0, texel.y)), slot), dx, dy).r;
    return vec4(ratio, w, vec2(e, t) / (mean + 0.12));
  }

  void main() {
    vec3 N = normalize(vPos);
    vec3 T = eastTangent(N), B = cross(N, T);
    vec2 uv = sphereUV(N), gx, gy;
    uvGradients(N, T, B, gx, gy);
    float absLat = abs(uv.y - 0.5) * 180.0;

    vec2 mapUV = mix(uv, 1.0 - uv, uSurfaceFlip);
    vec3 albedo = sampleMap(uSurfaceMap, mapUV, gx, gy);
    vec2 slope = (textureGrad(uNormalMap, uv, gx, gy).xy * 255.0 - 128.0) / 127.0 * uNormalScale;

    float presence;
    vec4 detail = radarDetail(uv, gx, gy, absLat, presence);
    // Frequency separation. Colour and brightness above roughly 30 km always
    // come from the basemap; below that the tile's own backscatter takes over,
    // so magnified basemap blur never sits on top of crisp radar.
    // Stretching the basemap past its own resolution turns its texels into
    // lumps, so it is calmed there too, including in gores no orbit covered.
    vec2 texels = vec2(textureSize(uSurfaceMap, 0));
    float stretched = 1.0 - smoothstep(0.12, 0.75, max(length(gx * texels), length(gy * texels)));
    float calm = max(presence, stretched);
    if (calm > 0.0) {
      vec3 broad = smoothMap(uSurfaceMap, mapUV, 1);
      albedo = mix(albedo, broad, 0.45 * calm);   // calm inside unmapped gaps
      albedo = mix(albedo, broad * pow(detail.x, 1.9), detail.y);
      slope *= 1.0 - 0.9 * calm;
      slope -= detail.zw * 0.22 * detail.y;
    }
    float luma = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
    albedo = mix(luma * vec3(1.42, 0.92, 0.42), albedo, 0.5);
    albedo /= 1.0 + 0.5 * luma;               // hold detail in radar-bright highlands

    vec3 n = normalize(N + T * slope.x + B * slope.y);
    vec3 V = normalize(cameraPosition - vPos);
    float muG = dot(N, uSunDir);
    vec3 light = sunlight(dot(n, uSunDir), muG) * vec3(1.0, 0.95, 0.86) * 1.45;
    light += vec3(1.0, 0.95, 0.88) * uRadarLamp * (0.25 + 0.75 * max(dot(n, V), 0.0));
    gl_FragColor = vec4(albedo * light, 1.0);
  }
`;

// ------------------------------------------------------------- cloud deck --

export const cloudVertex = venusVertex;

export const cloudFragment = /* glsl */ `
  varying vec3 vPos;
  uniform sampler2D uCloudMap;
  uniform vec3 uSunDir;
  uniform float uCloudShift;     // westward drift relative to the crust, turns
  uniform float uCloudOpacity;   // 1 = fully opaque deck
  ${common}

  uvec3 pcg3(uvec3 v) {
    v = v * 1664525u + 1013904223u;
    v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
    v ^= v >> 16u;
    v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
    return v;
  }
  vec3 lattice(ivec3 p) { return vec3(pcg3(uvec3(p + 32768)) >> 8u) / 8388608.0 - 1.0; }

  // Gradient noise: value in x, analytic derivative in yzw.
  vec4 gnoise(vec3 p) {
    vec3 fl = floor(p), f = p - fl;
    ivec3 i = ivec3(fl);
    vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    vec3 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
    vec3 ga = lattice(i), gb = lattice(i + ivec3(1, 0, 0)), gc = lattice(i + ivec3(0, 1, 0));
    vec3 gd = lattice(i + ivec3(1, 1, 0)), ge = lattice(i + ivec3(0, 0, 1)), gf = lattice(i + ivec3(1, 0, 1));
    vec3 gg = lattice(i + ivec3(0, 1, 1)), gh = lattice(i + ivec3(1, 1, 1));
    float va = dot(ga, f), vb = dot(gb, f - vec3(1, 0, 0)), vc = dot(gc, f - vec3(0, 1, 0));
    float vd = dot(gd, f - vec3(1, 1, 0)), ve = dot(ge, f - vec3(0, 0, 1)), vf = dot(gf, f - vec3(1, 0, 1));
    float vg = dot(gg, f - vec3(0, 1, 1)), vh = dot(gh, f - vec3(1, 1, 1));
    float k0 = va - vb - vc + vd, k1 = va - vc - ve + vg, k2 = va - vb - ve + vf;
    float k3 = -va + vb + vc - vd + ve - vf - vg + vh;
    float v = va + u.x * (vb - va) + u.y * (vc - va) + u.z * (ve - va)
            + u.x * u.y * k0 + u.y * u.z * k1 + u.z * u.x * k2 + u.x * u.y * u.z * k3;
    vec3 g = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.z * (ge - ga)
           + u.x * u.y * (ga - gb - gc + gd) + u.y * u.z * (ga - gc - ge + gg)
           + u.z * u.x * (ga - gb - ge + gf) + u.x * u.y * u.z * (-ga + gb + gc - gd + ge - gf - gg + gh)
           + du * (vec3(vb, vc, ve) - va + u.yzx * vec3(k0, k1, k2) + u.zxy * vec3(k2, k0, k1) + u.yzx * u.zxy * k3);
    return vec4(v, g);
  }

  // Cloud-top relief. Octaves fade out as they approach the pixel footprint,
  // so detail keeps arriving on approach but never aliases.
  vec4 cloudRelief(vec3 p, float footprint) {
    vec4 sum = vec4(0.0);
    float f = 13.0, a = 1.0;
    for (int i = 0; i < 9; i++) {
      float keep = 1.0 - smoothstep(0.16, 0.45, f * footprint);
      if (keep <= 0.0) break;
      vec4 n = gnoise(p * f + float(i) * 17.31);
      sum += a * keep * n;
      a *= 0.78;
      f *= 2.03;
    }
    return sum;
  }

  void main() {
    vec3 N = normalize(vPos);
    vec3 T = eastTangent(N), B = cross(N, T);

    // One rotation feeds both the 4K map and the procedural relief, so they
    // cannot drift in different directions. Sampling further east as time
    // passes moves every feature west.
    float a = uCloudShift * TAU, ca = cos(a), sa = sin(a);
    vec3 C = vec3(N.x * ca + N.z * sa, N.y, N.z * ca - N.x * sa);
    vec2 uv = sphereUV(C), gx, gy;
    uvGradients(N, T, B, gx, gy);

    // Natural visible-light colour: the map supplies contrast, not hue.
    float tex = dot(sampleMap(uCloudMap, uv, gx, gy), vec3(0.2126, 0.7152, 0.0722)) / 0.545;
    float lat = asin(clamp(C.y, -1.0, 1.0)), lon = uv.x * TAU;
    float bow = sqrt(lat * lat + 0.02);
    float chevron = sin(lon - 2.6 * bow + 0.35 * sin(2.0 * lon + 3.0 * lat))
                  + 0.6 * sin(2.0 * lon - 5.0 * bow + 1.3);
    float tone = (tex - 1.0) * 0.62 + chevron * 0.014 * cos(lat);

    float altitude = max(length(cameraPosition) - 1.0107, 0.0);
    float near = 1.0 - smoothstep(0.10, 1.25, altitude);
    vec3 stretch = vec3(1.0, 3.1, 1.0);     // zonal winds draw features east-west
    vec3 P = C * stretch;
    float footprint = max(length(dFdx(N) * stretch), length(dFdy(N) * stretch));
    P += 0.035 * vec3(gnoise(C * 5.0).x, gnoise(C * 5.0 + 9.7).x, gnoise(C * 5.0 + 23.1).x);
    vec4 relief = cloudRelief(P, footprint);
    tone += relief.x * mix(0.022, 0.060, near);
    vec3 gc = relief.yzw * stretch;
    vec3 g = vec3(gc.x * ca - gc.z * sa, gc.y, gc.z * ca + gc.x * sa);
    vec3 n = normalize(N - (g - N * dot(g, N)) * mix(0.009, 0.046, near));

    vec3 albedo = mix(vec3(0.79, 0.565, 0.265), vec3(1.0, 0.865, 0.57), smoothstep(-0.34, 0.20, tone));
    albedo *= 1.0 + 0.10 * tone;

    vec3 V = normalize(cameraPosition - vPos);
    float mu = max(dot(N, V), 0.0);
    vec3 light = sunlight(dot(n, uSunDir), dot(N, uSunDir)) * 1.18;
    light *= 0.74 + 0.26 * sqrt(mu);        // gentle limb darkening
    gl_FragColor = vec4(albedo * light, uCloudOpacity);
  }
`;

// ------------------------------------------------------------- atmosphere --

export const atmosphereVertex = venusVertex;

export const atmosphereFragment = /* glsl */ `
  varying vec3 vPos;
  uniform vec3 uSunDir;
  uniform float uShellRadius;
  uniform float uBaseRadius;     // opaque floor: cloud tops, or the crust
  uniform float uIntensity;
  const float CLOUD_TOP = 1.0107;

  float hg(float c, float g) { float g2 = g * g; return (1.0 - g2) / pow(1.0 + g2 - 2.0 * g * c, 1.5); }

  void main() {
    vec3 ro = cameraPosition, rd = normalize(vPos - ro);
    float tc = -dot(ro, rd);
    float p2 = dot(ro, ro) - tc * tc;
    float shell = sqrt(max(uShellRadius * uShellRadius - p2, 0.0));
    float t0 = max(tc - shell, 0.0), t1 = tc + shell;
    // Treat the outermost sliver of the disc as haze, so the antialiased mesh
    // edge is always covered and never shows as a dark hairline.
    float solid = uBaseRadius - clamp(1.6 * fwidth(sqrt(p2)), 0.001, 0.02);
    bool hit = p2 < solid * solid;
    if (hit) t1 = tc - sqrt(uBaseRadius * uBaseRadius - p2);

    // Forward scattering peaks when the view ray heads towards the Sun, i.e.
    // dot(rayDir, sunDir) -> +1, which is what lights a backlit limb.
    float c = dot(rd, uSunDir);
    float mie = 0.96 + 0.20 * min(hg(c, 0.72), 9.0) + 0.10 * hg(c, -0.2);
    float rayleigh = 0.75 * (1.0 + c * c);

    const int STEPS = 18;
    vec3 sum = vec3(0.0);
    float tau = 0.0;
    for (int i = 0; i < STEPS; i++) {
      float x = (float(i) + 0.5) / float(STEPS), t, dt;
      if (hit) {                       // cluster samples just above the floor
        float s = 1.0 - x;
        t = t1 - (t1 - t0) * s * s;
        dt = (t1 - t0) * 2.0 * s / float(STEPS);
      } else {                         // cluster samples around closest approach
        float s = x * 2.0 - 1.0;
        t = tc + shell * s * abs(s);
        dt = shell * 4.0 * abs(s) / float(STEPS);
      }
      if (t < 0.0) continue;
      vec3 p = ro + rd * t;
      float r = length(p), h = max(r - CLOUD_TOP, 0.0);
      float haze = exp(-h / 0.0048) * 10.0;
      float gas = exp(-h / 0.0080) * 0.55;
      // The haze is a layer resting on the cloud tops; the CO2 below is clear
      haze *= exp(-max(CLOUD_TOP - r, 0.0) / 0.0025);
      gas *= exp(-max(CLOUD_TOP - r, 0.0) / 0.0025);
      float edge = 1.0 - smoothstep(uShellRadius - 0.012, uShellRadius, r);
      haze *= edge; gas *= edge;

      // Height at which sunlight grazes past the planet on its way here
      float along = dot(p, uSunDir);
      float graze = along > 0.0 ? r : sqrt(max(r * r - along * along, 0.0));
      float lit = smoothstep(CLOUD_TOP - 0.004, CLOUD_TOP + 0.013, graze);
      lit = mix(lit, 1.0, smoothstep(0.0, 0.15, along));   // sunlit side: nothing in the way
      float muS = along / r;
      vec3 path = exp(-vec3(0.10, 0.36, 0.85) * (1.0 - smoothstep(-0.16, 0.34, muS)) * 1.25);
      float soft = 0.12 * smoothstep(-0.32, 0.10, muS);   // multiple scattering
      vec3 source = path * (lit * (0.12 + 0.88 * smoothstep(-0.10, 0.45, muS)) + soft);

      float step = (haze + gas) * dt;
      float through = exp(-tau) * (1.0 - exp(-step)) / max(step, 1e-5);   // exact within a step
      sum += source * through * dt * (haze * mie * vec3(1.0, 0.87, 0.60)
           + gas * rayleigh * vec3(0.42, 0.66, 1.0));
      tau += step;
    }
    float alpha = 1.0 - exp(-tau);
    if (!hit) {        // optically thick right at the disc edge, thinning outwards
      float thick = 1.0 - smoothstep(uBaseRadius - 0.001, uBaseRadius + 0.007, sqrt(p2));
      sum *= mix(1.0, 1.0 / max(alpha, 1e-3), thick);
      alpha = mix(alpha, 1.0, thick);
    }
    gl_FragColor = vec4(sum * 0.82, alpha) * uIntensity;   // premultiplied
  }
`;

// -------------------------------------------------------------- deep space --

export const skyVertex = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    vec4 p = projectionMatrix * mat4(mat3(viewMatrix * modelMatrix)) * vec4(position, 1.0);
    gl_Position = p.xyww;
  }
`;

export const skyFragment = /* glsl */ `
  varying vec3 vDir;
  uniform vec3 uGalacticPole;    // same (inertial) frame as the sky mesh
  uniform vec3 uGalacticCentre;
  float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float noise(vec3 x) {
    vec3 i = floor(x), f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
               mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
  }
  void main() {
    vec3 d = normalize(vDir);
    float n = noise(d * 4.0) * 0.5 + noise(d * 9.0) * 0.3 + noise(d * 21.0) * 0.2;
    float b = dot(d, uGalacticPole) + (n - 0.5) * 0.10;
    float band = exp(-b * b * 34.0) * (0.35 + 0.65 * smoothstep(-0.6, 1.0, dot(d, uGalacticCentre)));
    float dust = smoothstep(0.35, 0.7, noise(d * 6.0 + 4.0)) * exp(-b * b * 300.0);
    gl_FragColor = vec4(vec3(0.0046, 0.0044, 0.0050) * band * (0.4 + n) * (1.0 - 0.75 * dust), 1.0);
  }
`;

export const starVertex = /* glsl */ `
  attribute vec3 aColor;
  attribute float aFlux;
  varying vec3 vColor;
  uniform float uPixelRatio;
  void main() {
    vec4 p = projectionMatrix * mat4(mat3(viewMatrix * modelMatrix)) * vec4(position, 1.0);
    gl_Position = p.xyww;
    float size = clamp(1.3 + 1.1 * pow(aFlux, 0.4), 1.4, 4.2);
    gl_PointSize = size * uPixelRatio;
    vColor = aColor * aFlux / (size * size) * 2.2;
  }
`;

export const starFragment = /* glsl */ `
  varying vec3 vColor;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    float a = exp(-d * d * 3.5) * (1.0 - smoothstep(0.7, 1.0, d));
    gl_FragColor = vec4(vColor * a, 1.0);
  }
`;

export const sunVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv * 2.0 - 1.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const sunFragment = /* glsl */ `
  varying vec2 vUv;
  uniform float uDisc;           // solar disc radius as a fraction of the quad
  void main() {
    float r = length(vUv), x = r / uDisc;
    float aa = fwidth(x);
    float disc = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, x);
    float limb = 0.45 + 0.55 * sqrt(max(1.0 - x * x, 0.0));
    float edge = 1.0 - smoothstep(0.55, 1.0, r);
    float halo = (0.055 / (0.35 + x * x * 0.22) + 0.012 * exp(-r * 5.0)) * edge;
    vec3 col = vec3(1.0, 0.965, 0.90) * (disc * limb * 22.0 + halo * 4.0);
    gl_FragColor = vec4(col, 1.0);
  }
`;