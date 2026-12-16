// Linear-light shading. OutputPass performs the only ACES and sRGB transforms.
const lighting = /* glsl */ `
  uniform vec3 uSunDir;
  uniform float uCloudShift, uAtmoOn;
  uniform sampler2D uCloudsMap;
  varying vec2 vUv;
  varying vec3 vPos;

  float lowOrbit() {
    return 1.0 - smoothstep(1.19, 2.55, length(cameraPosition));
  }
  vec3 transmittance(float cosine) {
    float airMass = 1.0 / (max(cosine, 0.0) + 0.043);
    return exp(-vec3(0.041, 0.088, 0.169) * (airMass - 0.959) * uAtmoOn);
  }
  float twilight(float mu) {
    return smoothstep(-0.14, -0.005, mu) * (1.0 - smoothstep(-0.005, 0.16, mu));
  }
`;

const detail = /* glsl */ `
  uniform highp sampler2DArray uLocal;
  uniform highp sampler2DArray uSatellite;
  uniform sampler2D uPages;

  // The page table spans three 160 x 80 grids: local, day and night. All
  // satellite data starts at the NW corner; SphereGeometry UVs start at SW.
  vec3 pageAt(vec2 uv, int layer) {
    ivec2 p = ivec2(fract(uv.x) * 160.0, clamp(uv.y * 80.0, 0.0, 79.9999));
    return texelFetch(uPages, p + ivec2(0, 80 * layer), 0).rgb;
  }

  vec4 samplePage(highp sampler2DArray pool, int layer, vec2 uv) {
    vec2 xy = vec2(uv.x, clamp(1.0 - uv.y, 0.0, 0.999999));
    vec2 dx = dFdx(xy), dy = dFdy(xy);
    vec3 info = pageAt(xy, layer);
    if (info.r < 0.001) return vec4(0.0);
    vec2 grid = vec2(1.0, 0.5) * floor(info.g * 255.0 + 0.5);
    vec2 local = fract(xy * grid);
    float slot = floor(info.r * 255.0 + 0.5) - 1.0;
    float alpha = info.b;
    // Feather only on edges which still border a missing page.
    vec2 edge = min(local, 1.0 - local);
    if (edge.x < 0.065 && pageAt(xy + vec2(sign(local.x - 0.5) * 0.07 / grid.x, 0.0), layer).r == 0.0)
      alpha *= smoothstep(0.0, 0.065, edge.x);
    if (edge.y < 0.065 && pageAt(xy + vec2(0.0, sign(local.y - 0.5) * 0.07 / grid.y), layer).r == 0.0)
      alpha *= smoothstep(0.0, 0.065, edge.y);
    vec3 rgb = textureGrad(pool, vec3(local, slot), grid * dx, grid * dy).rgb;
    return vec4(rgb, alpha);
  }

  float cloudCover(vec2 at, float close) {
    float density = texture2D(uCloudsMap, at).r;
    if (close > 0.0) {
      vec4 page = samplePage(uLocal, 0, at);
      density = mix(density, page.b, page.a * smoothstep(0.0, 0.55, close));
    }
    return density;
  }
`;

export const earthVertex = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vPos;
  void main() {
    vUv = uv;
    vPos = (modelMatrix * vec4(position, 1.0)).xyz;
    gl_Position = projectionMatrix * viewMatrix * vec4(vPos, 1.0);
  }
`;

export const earthFragment = /* glsl */ `
  ${lighting}
  ${detail}
  uniform sampler2D uDayMap, uNightMap, uWaterMap, uNormalMap;
  uniform vec2 uNightTexSize;
  uniform float uCloudsOn;

  void main() {
    vec3 N = normalize(vPos);
    vec3 V = normalize(cameraPosition - vPos);
    float mu = dot(N, uSunDir);
    float nv = clamp(dot(N, V), 0.0, 1.0);
    float close = lowOrbit();
    float air = smoothstep(-0.25, 0.35, mu) * uAtmoOn;
    float dayWeight = smoothstep(-0.18, 0.22, mu);
    float nightWeight = 1.0 - smoothstep(-0.12, 0.052, mu);

    vec3 albedo = texture2D(uDayMap, vUv).rgb;
    float water = smoothstep(0.28, 0.78, texture2D(uWaterMap, vUv).r);
    float emission = luminance(texture2D(uNightMap, vUv, -0.25).rgb);
    if (close > 0.0) {
      float localWeight = smoothstep(0.0, 0.55, close) * smoothstep(0.04, 0.34, nv);
      vec4 local = samplePage(uLocal, 0, vUv);
      vec3 root = sqrt(albedo);
      // Luminance detail preserves the hue of the global color image.
      root += (local.r - dot(root, vec3(0.299, 0.587, 0.114))) * localWeight * local.a;
      emission = mix(emission, pow(local.g, 2.2), local.a * localWeight);

      vec4 land = samplePage(uSatellite, 1, vUv);
      vec4 cities = samplePage(uSatellite, 2, vUv);
      float coverage = smoothstep(0.17, 0.75, close) * smoothstep(0.10, 0.36, nv);
      // The GIBS relief mosaic has darker water than the color base. Recover
      // ocean color without introducing a view-dependent specular highlight.
      float deep = 1.0 - smoothstep(0.066, 0.235, land.r + land.g);
      deep *= smoothstep(-0.045, 0.025, land.b - land.r);
      vec3 blue = vec3(0.085, 0.188, 0.296);
      vec3 terrain = land.rgb * vec3(1.07, 1.065, 1.075) + vec3(0.018, 0.024, 0.029);
      terrain += deep * blue;
      root = mix(root, terrain, coverage * land.a * 0.96);
      water = mix(water, deep, coverage * land.a);
      albedo = root * root;
      emission = mix(emission, pow(luminance(cities.rgb), 2.2), coverage * cities.a);
    }

    vec3 T = vec3(N.z, 0.0, -N.x);
    float cosLat = max(0.0001, length(T));
    T /= cosLat;
    vec3 B = cross(N, T);
    vec3 nm = texture2D(uNormalMap, vUv).xyz * 2.0 - 1.0;
    vec3 normal = normalize(N + (T * nm.x + B * nm.y) * (1.0 - water) * (1.05 - close * 0.42));

    vec2 cloudUv = vUv + vec2(uCloudShift, 0.0);
    float cloud = smoothstep(0.04, 0.92, cloudCover(cloudUv, close)) * uCloudsOn;
    // Trace from the surface toward the Sun to the elevated cloud shell.
    float height = sqrt(max(mu * mu + 0.012036, 0.0)) - mu;
    vec2 offset = vec2(dot(T, uSunDir) / max(0.07, cosLat), 2.0 * dot(B, uSunDir));
    float obstruction = cloudCover(cloudUv + offset * min(height, 0.07) / 6.2831853, close);
    float shadow = smoothstep(0.05, 0.92, obstruction) * uCloudsOn * smoothstep(0.0, 0.18, mu);

    float irradiance = dayWeight * (0.145 + 0.855 * pow(max(dot(normal, uSunDir), 0.0), 0.78));
    vec3 diffuse = albedo * mix(vec3(1.01, 0.995, 0.95), vec3(0.53, 0.76, 0.85), water);
    vec3 day = diffuse * transmittance(mu) * irradiance * (1.34 - 0.35 * close) * (1.0 - 0.52 * shadow);
    // A shoulder before the bloom extraction protects snow, sand and clouds.
    day /= 1.0 + luminance(day) * mix(0.29, 0.52, close);
    day += vec3(1.0, 0.335, 0.075) * twilight(mu) * (0.004 + 0.21 * luminance(albedo))
         * (1.0 - 0.58 * cloud) * uAtmoOn;

    // Black Marble contains a dark blue basemap. Isolate the light signal
    // and compensate for the integrated energy lost to distant mip levels.
    vec2 footprint = fwidth(vUv * uNightTexSize);
    float magnification = clamp(max(footprint.x, footprint.y), 1.0, 6.0);
    float energy = pow(max(emission - 0.0064, 0.0), 0.82);
    float gain = mix(2.8 * pow(magnification, 0.43), 1.46, close);
    vec3 gold = mix(vec3(1.0, 0.36, 0.064), vec3(1.0, 0.63, 0.28), smoothstep(0.018, 0.62, energy));
    vec3 lights = gold * energy * gain * (1.0 - cloud * 0.65) * pow(nv, 0.42);
    vec3 dark = vec3(0.0035, 0.0065, 0.0125) + albedo * vec3(0.019, 0.026, 0.036);
    vec3 surface = day + (lights + dark) * nightWeight;

    float rim = 1.0 - nv;
    float haze = pow(rim, 2.95 + close * 0.8);
    surface *= 1.0 - 0.55 * haze * air;
    surface += (vec3(0.048, 0.198, 0.69) * haze + vec3(0.23, 0.6, 1.3) * pow(rim, 9.0))
             * air * (1.0 - 0.48 * close);
    surface += vec3(0.004, 0.012, 0.036) * haze * (1.0 - air) * uAtmoOn;
    gl_FragColor = vec4(surface, 1.0);
  }
`;

export const cloudVertex = earthVertex;
export const cloudFragment = /* glsl */ `
  ${lighting}
  ${detail}
  uniform sampler2D uCloudRelief;
  void main() {
    vec3 N = normalize(vPos);
    vec3 V = normalize(cameraPosition - vPos);
    float nv = clamp(dot(N, V), 0.0, 1.0);
    float close = lowOrbit();
    vec2 uv = vUv + vec2(uCloudShift, 0.0);
    float raw = cloudCover(uv, close);
    // Use only high frequencies of the cloud composite for sub-texel relief.
    // Multiplying by coverage keeps clear areas clear at every altitude.
    if (close > 0.0) {
      vec2 fine = uv * vec2(38.0, 19.0);
      float grain = texture2D(uCloudRelief, fine).r - 0.5;
      grain += 0.50 * (texture2D(uCloudRelief, fine.yx * 2.0 + 0.19).r - 0.5);
      raw += grain * max(0.0, raw - 0.05) * (1.0 - raw) * close * 1.75 * smoothstep(0.16, 0.5, nv);
    }
    float density = smoothstep(0.055, 0.97, raw);
    if (density < 0.003) discard;
    float mu = dot(N, uSunDir);
    float light = smoothstep(-0.155, 0.185, mu + 0.023);
    float direct = 0.11 + 0.89 * pow(max(mu, 0.0), 0.63);
    vec3 white = vec3(0.97, 0.986, 1.0) * transmittance(mu + 0.04);
    float optical = 0.32 + 0.66 * clamp(raw, 0.0, 1.0);
    vec3 col = white * direct * light * optical * mix(1.33, 0.805, close);
    col += vec3(1.0, 0.39, 0.155) * twilight(mu + 0.029) * 0.17 * density * uAtmoOn;
    col += vec3(0.0048, 0.0125, 0.027) * (1.0 - light) * optical;

    float rim = pow(1.0 - nv, 3.0);
    float exposure = smoothstep(-0.25, 0.35, mu);
    vec3 sky = vec3(0.13, 0.385, 0.84) * (1.0 - 0.45 * close);
    col = mix(col, sky, rim * 0.73 * exposure * uAtmoOn);
    float alpha = density * mix(0.35, 0.98, light) * (1.0 - 0.84 * rim) * smoothstep(0.0, 0.14, nv);
    gl_FragColor = vec4(col, alpha);
  }
`;

export const atmosphereVertex = earthVertex;
export const atmosphereFragment = /* glsl */ `
  uniform vec3 uSunDir;
  varying vec3 vPos;
  void main() {
    vec3 ray = normalize(vPos - cameraPosition);
    vec3 tangent = cameraPosition - ray * dot(cameraPosition, ray);
    float altitude = max(length(tangent) - 1.0, 0.0);
    float mu = dot(normalize(tangent), uSunDir);
    float lit = smoothstep(-0.35, 0.45, mu);
    float close = 1.0 - smoothstep(1.19, 2.55, length(cameraPosition));
    float h = altitude * (1.0 + close * 0.9);
    float core = exp(-h / 0.0031);
    float mid = exp(-h / 0.0083);
    float halo = exp(-h / 0.016);
    float mie = pow(max(dot(ray, uSunDir), 0.0), 8.0) * smoothstep(-0.20, 0.35, mu);
    vec3 color = vec3(0.32, 0.81, 1.32) * core + vec3(0.054, 0.30, 1.13) * mid
               + vec3(0.011, 0.055, 0.31) * halo;
    float sunset = smoothstep(-0.1, 0.02, mu) * (1.0 - smoothstep(0.02, 0.24, mu));
    color += vec3(0.60, 0.20, 0.035) * core * sunset;
    color *= lit * (1.0 + 1.45 * mie) * (1.0 - 0.47 * close);
    gl_FragColor = vec4(color * (1.0 - smoothstep(0.024, 0.044, altitude)), 1.0);
  }
`;

export const skyVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
export const skyFragment = /* glsl */ `
  uniform sampler2D uBackground;
  varying vec2 vUv;
  void main() {
    float dust = texture2D(uBackground, vec2(1.0 - vUv.x, vUv.y)).r;
    vec3 rgb = vec3(0.0011, 0.00185, 0.0039) + vec3(0.020, 0.027, 0.043) * pow(dust, 1.45);
    gl_FragColor = vec4(rgb, 1.0);
  }
`;

export const starVertex = /* glsl */ `
  attribute vec3 colorData;
  attribute float size;
  uniform float uPixelRatio;
  varying vec3 intensity;
  void main() {
    intensity = colorData;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = size * uPixelRatio;
  }
`;
export const starFragment = /* glsl */ `
  varying vec3 intensity;
  void main() {
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    float d = dot(p, p);
    float light = exp(-d * 8.0) + 0.086 * exp(-d * 2.65);
    gl_FragColor = vec4(intensity * light, 1.0);
  }
`;

export const sunVertex = skyVertex;
export const sunFragment = /* glsl */ `
  uniform float uVisibility;
  varying vec2 vUv;
  void main() {
    vec2 p = (vUv - 0.5) * 2.0;
    float r = length(p);
    if (r >= 1.0) discard;
    float disc = 1.0 - smoothstep(0.031, 0.035, r);
    float angle = atan(p.y, p.x);
    float rays = pow(abs(cos(angle * 3.0 + 0.35)), 60.0) * exp(-6.0*r) * 0.25;
    float glow = exp(-r * 15.0) * 2.8 + 0.0025 / (r*r + 0.0006) + rays;
    vec3 light = vec3(1.0, 0.965, 0.89) * (disc * 14.0 + glow);
    gl_FragColor = vec4(light * (1.0 - smoothstep(0.65, 1.0, r)) * uVisibility, 1.0);
  }
`;