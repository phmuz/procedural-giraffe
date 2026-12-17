/* environment.js — East-African savanna at golden hour.
 *
 *   G.createEnvironment(scene, renderer, opts?) -> env      opts.clouds = false: clear sky (fallback)
 *     env.sun                      THREE.DirectionalLight (shadow box follows `focus`)
 *     env.hemi, env.sky            fill light, visible Sky mesh
 *     env.update(dt, time, focus)  per frame: shadow box, wind, throttled IBL / baked-shadow refresh
 *     env.setSunElevation(deg)     sky, sun colour/intensity, haze, exposure, IBL (throttled)
 *     env.setSunAzimuth(deg)       0 = +Z, 90 = +X
 *     env.refresh(opts?)           regenerate IBL + baked far shadows immediately (else 4 Hz throttled);
 *                                  { lost: true } after a WebGL context restore (drops the dead context's objects)
 *     env.sunDirection             unit Vector3 toward the sun (read-only)
 *     env.stats                    build timings, triangle counts, draw calls
 *     env.trees                    [{x, z, H, W}] acacia placements;  env.debug: rock/mound spots, timings
 *
 * Everything is procedural: canvas/data textures are painted at load time.
 * Clouds (visible sky only): scattered fair-weather cumulus (~12 % map cover; power-law sizes from ragged
 * fragments and flat humilis to a few towering mediocris, grouped irregularly, one common flat base)
 * ray-marched in the Sky shader. A baked tileable half-float map (makeCloudMap) holds per texel the
 * distance to the clouds' widest outline, the column top / underside (ellipsoidal puffs widest ~30 % up,
 * so the flat base is inset under bulging sides) and a top envelope; the march sphere-traces clear air
 * with those distance bounds and erodes the shape with a 48^3 two-channel inverted-Worley billow volume
 * (lobe depth grows with cloud size). Lit by the sun (sun-ward light samples consistent with the eroded
 * shape, two-lobe phase, multiple-scattering floor, greyer toward the flat base) and depth-dependent sky /
 * ground fill, fading into the horizon haze; plus faint fibrous cirrus in a few patches. Both drift along their
 * wind (cumulus: the surface wind envWind, slightly veered; offsets wrapped on the CPU, so float32 precision
 * holds for any run time). The cumulus also shade distant ground and vegetation (faded out
 * within ~60-150 m of the giraffe, whose materials are not cloud-aware). Needs WebGL2 (3D texture,
 * half-float map); on WebGL1 or with opts.clouds === false the sky stays clear.
 * Lighting: three's Preetham Sky (+ two warm dust-haze bands near the horizon) for the visible sky;
 * the same sky (+ a ground disc) is PMREM-filtered into scene.environment for image-based
 * lighting. Aerial perspective: this module's materials mix in the sky's horizon radiance (per view
 * azimuth, computed on the CPU with an exact port of the Sky shader) in linear HDR *before* tone
 * mapping, so distant hills melt into the sky exactly. scene.fog (FogExp2) is set to a matched
 * colour for other modules' materials (negligible at giraffe distances).
 * Shadows: a 4096² PCF-soft map in a +-14 m box that follows `focus` (texel-snapped); outside it,
 * terrain and grass use a baked canopy-shadow texture (re-baked when the sun moves).
 * Ground: 1 m terrain patch (+-100 m) inside a polar ring to the horizon; mid-scale patchwork (bleached,
 * dense and bushy stretches, mirrored on the CPU so grass and shrubs follow it), hill-scale bush cover
 * (where the distant groves grow) and filtered bush dots beyond the grass field (only while 1-4 px wide).
 * Vegetation by distance: tube + leaf-card acacias and bushes near the walk; beyond them shrubs from leaf
 * cards (< 250 m) and lite card acacias (mid-distance trees, groves < 520 m), then noise-displaced olive lobe
 * shrubs (a few leaf-spray / twig cards on top) and cheap forked lobe-canopy acacias on the far hills. Baked
 * ground shadows are footprint-sized.
 * Draw calls: terrain 2, grass 16 (4x4 culling cells), trees 4 (shadow-casting near / far),
 * props 1, distant vegetation up to 16 (8 sectors x 2 distance bands, ~5-6 in view), sky 1.
 */
(function () {
  'use strict';
  const G = window.G;
  const THREE = window.THREE;
  const U = G.util;
  const V3 = THREE.Vector3;
  const DEG = Math.PI / 180;

  const CFG = {
    seed: 20240611,
    sunAzimuth: 220,          // degrees; direction toward the sun = (sin az, 0, cos az) horizontally
    sunElevation: 24,
    sky: { turbidity: 7.5, rayleigh: 1.25, mieCoefficient: 0.0048, mieDirectionalG: 0.82 },
    // Dry-season dust haze: warm multipliers on sky radiance near the horizon (GPU sky + CPU port):
    // a dense low band (k, h) and a broad faint one (k2, h2) that warms the lower sky.
    dust: { k: 0.95, h: 0.075, color: [1.3, 1.02, 0.7], k2: 0.4, h2: 0.28, color2: [1.1, 1.0, 0.86] },
    // Clouds (sky shader): fair-weather cumulus layer (common flat base / max thickness in m; cloud map tile
    // size in m and resolution; shape unit in m; baked map cover fraction, ~0.12 reads as 15-30 % of the visible
    // sky, and the layout seed) + thin cirrus. cover = live offset (shape
    // units) subtracted from the outlines (0 = as baked, > 0 = smaller / fewer clouds, 9 = none);
    // shadow = direct-sun loss under a cloud; wind / windCi = drift velocity (x, z) in m/s of the cumulus layer
    // (along the surface wind envWind = (0.8, 0.6), veered ~12 deg) and of the cirrus; cirrus = its opacity.
    clouds: { base: 1500, thick: 1300, tile: 30000, mapN: 1024, unit: 250, mapCover: 0.12, seed: 8080, cover: 0.0, cirrus: 0.3, wind: [3.8, 4.4], windCi: [-9, 13], sunGain: 1.15, shadow: 0.8 },
    skyGain: 0.4,             // visible-sky radiance multiplier (Preetham output is not calibrated to the sun)
    envGain: 0.22,            // IBL sky radiance multiplier (photographic shadow contrast ~3:1)
    sunK: 4.4,                // sun irradiance scale: intensity = sunK * max(transmittance)
    hemiIntensity: 0.22,
    hazeDensity: 0.00095,     // exp2 density (1/m)
    hazeElev: 0.8,            // elevation (deg) at which the horizon colour is sampled
    exposure: 1.03,           // exposure = exposure * brightness^-0.7 (see exposureFor)
    groundAlbedo: [0.30, 0.22, 0.14],
    shadowHalf: 14, shadowMapSize: 4096, shadowDist: 70,
    denseHalf: 100, outerR: 1650, skirtR: 6000,
    trailHalf: 46, trailRes: 1024,
    farHalf: 400, farRes: 800,
    grassCount: 55000, grassR: 104,
    trees: 20, bushes: 75, farTrees: 210, midTrees: 34, farShrubs: 640,
  };

  /* ================================================================== */
  /* Noise helpers (tileable, seeded)                                    */
  /* ================================================================== */
  function hash3(ix, iy, s) {
    let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(s | 0, 1442695041)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  /** Value noise with period P lattice cells (tileable). */
  function tileNoise(x, y, P, s) {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const x0 = ((ix % P) + P) % P, y0 = ((iy % P) + P) % P;
    const x1 = (x0 + 1) % P, y1 = (y0 + 1) % P;
    const a = hash3(x0, y0, s), b = hash3(x1, y0, s), c = hash3(x0, y1, s), d = hash3(x1, y1, s);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  }
  function tileFbm(x, y, P, oct, s) {
    let sum = 0, amp = 0.5, norm = 0, f = 1;
    for (let i = 0; i < oct; i++) {
      sum += amp * tileNoise(x * f, y * f, P * f, s + i * 31);
      norm += amp; amp *= 0.5; f *= 2;
    }
    return sum / norm;
  }
  function noise3(x, y, z) {
    const n = U.noise2;
    return (n(x, y) + n(y + 31.7, z - 11.3) + n(z + 17.3, x + 5.9)) / 3;
  }
  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const fract = (x) => x - Math.floor(x);
  const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const linToSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

  /** Bilinear sample of the 256² RGBA noise data, matching GPU LinearFilter + RepeatWrapping. */
  const NOISE_N = 256;
  function sampleNoise(d, u, v, out) {
    const N = NOISE_N;
    let fx = u * N - 0.5, fy = v * N - 0.5;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    fx -= ix; fy -= iy;
    const x0 = ((ix % N) + N) % N, y0 = ((iy % N) + N) % N, x1 = (x0 + 1) % N, y1 = (y0 + 1) % N;
    const a = (y0 * N + x0) * 4, b = (y0 * N + x1) * 4, c = (y1 * N + x0) * 4, e = (y1 * N + x1) * 4;
    for (let k = 0; k < 4; k++) {
      out[k] = ((d[a + k] * (1 - fx) + d[b + k] * fx) * (1 - fy) + (d[c + k] * (1 - fx) + d[e + k] * fx) * fy) / 255;
    }
    return out;
  }

  /* ================================================================== */
  /* Sky model (exact CPU port of three r160 Sky shader, no sun disc)    */
  /* ================================================================== */
  const TOTAL_RAYLEIGH = [5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5];
  const MIE_CONST = [1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14];
  function skyRadiance(d, s, P, out) {
    const sunE = 1000 * Math.max(0, 1 - Math.exp(-((1.6110731556870734 - Math.acos(Math.max(-1, Math.min(1, s.y)))) / 1.5)));
    const sunfade = 1 - clamp01(1 - Math.exp(s.y / 450000));
    const rc = P.rayleigh - (1 - sunfade);
    const mieC = 0.434 * (0.2 * P.turbidity) * 10e-18;
    const zen = Math.acos(Math.max(0, d.y));
    const inv = 1 / (Math.cos(zen) + 0.15 * Math.pow(93.885 - (zen * 180) / Math.PI, -1.253));
    const sR = 8.4e3 * inv, sM = 1.25e3 * inv;
    const cosT = d.x * s.x + d.y * s.y + d.z * s.z;
    const rPhase = 0.05968310365946075 * (1 + Math.pow(cosT * 0.5 + 0.5, 2));
    const g = P.mieDirectionalG, g2 = g * g;
    const mPhase = (0.07957747154594767 * (1 - g2)) / Math.pow(1 - 2 * g * cosT + g2, 1.5);
    const mixK = clamp01(Math.pow(1 - s.y, 5));
    const expo = 1 / (1.2 + 1.2 * sunfade);
    const add = [0, 0.0003, 0.00075];
    for (let c = 0; c < 3; c++) {
      const bR = TOTAL_RAYLEIGH[c] * rc, bM = mieC * MIE_CONST[c] * P.mieCoefficient;
      const Fex = Math.exp(-(bR * sR + bM * sM));
      const ratio = (bR * rPhase + bM * mPhase) / (bR + bM);
      let Lin = Math.pow(sunE * ratio * (1 - Fex), 1.5);
      Lin *= 1 - mixK + mixK * Math.pow(sunE * ratio * Fex, 0.5);
      out[c] = Math.pow((Lin + 0.1 * Fex) * 0.04 + add[c], expo);
    }
    const D = CFG.dust, y = Math.max(d.y, 0);
    const band = D.k * Math.exp(-y / D.h), band2 = D.k2 * Math.exp(-y / D.h2);
    for (let c = 0; c < 3; c++) out[c] *= (1 + (D.color[c] - 1) * band) * (1 + (D.color2[c] - 1) * band2);
    return out;
  }
  /** three r160 ACESFilmicToneMapping followed by the sRGB OETF (display value 0..1). */
  function acesDisplay(rgb, exposure, out) {
    const e = exposure / 0.6;
    const r = rgb[0] * e, g = rgb[1] * e, b = rgb[2] * e;
    const fit = (v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
    const x = fit(0.59719 * r + 0.35458 * g + 0.04823 * b);
    const y = fit(0.076 * r + 0.90834 * g + 0.01566 * b);
    const z = fit(0.0284 * r + 0.13383 * g + 0.83777 * b);
    out[0] = linToSrgb(clamp01(1.60475 * x - 0.53108 * y - 0.07367 * z));
    out[1] = linToSrgb(clamp01(-0.10208 * x + 1.10813 * y - 0.00605 * z));
    out[2] = linToSrgb(clamp01(-0.00327 * x - 0.07276 * y + 1.07602 * z));
    return out;
  }
  /** Direct-sun spectral transmittance (R,G,B) for a hazy dry-season atmosphere. */
  function sunTransmittance(elDeg, out) {
    const h = Math.max(elDeg, 0.5);
    const m = 1 / (Math.sin(h * DEG) + 0.50572 * Math.pow(h + 6.07995, -1.6364)); // Kasten-Young air mass
    const tauR = [0.035, 0.082, 0.185]; // Rayleigh optical depth at 680/550/450 nm, ~1500 m altitude
    const tauA = [0.12, 0.145, 0.18];   // aerosol (dust) optical depth
    for (let c = 0; c < 3; c++) out[c] = Math.exp(-m * (tauR[c] + tauA[c]));
    return out;
  }

  /* ================================================================== */
  /* Geometry builder                                                    */
  /* ================================================================== */
  function Builder(withColor) {
    this.p = []; this.n = []; this.uv = []; this.c = withColor ? [] : null; this.i = [];
  }
  Builder.prototype.vcount = function () { return this.p.length / 3; };
  Builder.prototype.tris = function () { return this.i.length / 3; };
  Builder.prototype.toGeometry = function () {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    if (this.uv.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.c) g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    g.setIndex(this.vcount() > 65535 ? new THREE.Uint32BufferAttribute(this.i, 1) : new THREE.Uint16BufferAttribute(this.i, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  };
  /** Recompute smooth normals for vertices [v0, end) from triangles [i0, end). */
  Builder.prototype.smoothNormals = function (v0, i0) {
    const p = this.p, n = this.n, I = this.i;
    for (let v = v0 * 3; v < p.length; v++) n[v] = 0;
    for (let k = i0; k < I.length; k += 3) {
      const a = I[k] * 3, b = I[k + 1] * 3, c = I[k + 2] * 3;
      const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
      const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      for (const q of [a, b, c]) { n[q] += nx; n[q + 1] += ny; n[q + 2] += nz; }
    }
    for (let v = v0 * 3; v < p.length; v += 3) {
      const l = Math.hypot(n[v], n[v + 1], n[v + 2]) || 1;
      n[v] /= l; n[v + 1] /= l; n[v + 2] /= l;
    }
  };

  /** Sweep a tube along pts (Vector3[]) with per-point radii (parallel-transport frames). */
  function sweepTube(B, pts, radii, radial, vScale, colFn) {
    const n = pts.length;
    const T = [];
    for (let i = 0; i < n; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
      T.push(new V3().subVectors(b, a).normalize());
    }
    const N = new V3();
    N.crossVectors(T[0], Math.abs(T[0].y) < 0.9 ? new V3(0, 1, 0) : new V3(1, 0, 0)).normalize();
    const q = new THREE.Quaternion(), Bn = new V3(), dir = new V3();
    const base = B.vcount();
    let vacc = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        q.setFromUnitVectors(T[i - 1], T[i]);
        N.applyQuaternion(q).addScaledVector(T[i], -N.dot(T[i])).normalize();
        vacc += pts[i].distanceTo(pts[i - 1]);
      }
      Bn.crossVectors(T[i], N);
      const col = colFn ? colFn(pts[i], i / (n - 1)) : null;
      for (let j = 0; j <= radial; j++) {
        const a = (j / radial) * Math.PI * 2;
        dir.copy(N).multiplyScalar(Math.cos(a)).addScaledVector(Bn, Math.sin(a));
        B.p.push(pts[i].x + dir.x * radii[i], pts[i].y + dir.y * radii[i], pts[i].z + dir.z * radii[i]);
        B.n.push(dir.x, dir.y, dir.z);
        B.uv.push(j / radial, vacc * vScale);
        if (B.c) B.c.push(col[0], col[1], col[2]);
      }
    }
    // (a, b, c) is counter-clockwise seen from outside because Bn = T x N.
    for (let i = 0; i < n - 1; i++) {
      for (let j = 0; j < radial; j++) {
        const a = base + i * (radial + 1) + j, b = a + 1, c = a + radial + 1, d = c + 1;
        B.i.push(a, b, c, b, d, c);
      }
    }
  }
  function bezier3(p0, p1, p2, p3, t, out) {
    const s = 1 - t;
    const a = s * s * s, b = 3 * s * s * t, c = 3 * s * t * t, d = t * t * t;
    return out.set(
      a * p0.x + b * p1.x + c * p2.x + d * p3.x,
      a * p0.y + b * p1.y + c * p2.y + d * p3.y,
      a * p0.z + b * p1.z + c * p2.z + d * p3.z);
  }

  /** Indexed icosphere (unit radius), CCW outward. */
  function icosphere(detail) {
    const t = (1 + Math.sqrt(5)) / 2;
    const v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
      [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map((a) => new V3(a[0], a[1], a[2]).normalize());
    let f = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
      3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
    for (let d = 0; d < detail; d++) {
      const cache = new Map(), nf = [];
      const mid = (a, b) => {
        const k = a < b ? a * 100000 + b : b * 100000 + a;
        let m = cache.get(k);
        if (m === undefined) { m = v.length; v.push(new V3().addVectors(v[a], v[b]).normalize()); cache.set(k, m); }
        return m;
      };
      for (let i = 0; i < f.length; i += 3) {
        const a = f[i], b = f[i + 1], c = f[i + 2];
        const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
        nf.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
      }
      f = nf;
    }
    return { v, f };
  }

  /* ================================================================== */
  /* Procedural textures                                                 */
  /* ================================================================== */
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  /** Copy canvas pixels (rows flipped so canvas-top = v 1) into a DataTexture. */
  function canvasToData(colorCanvas, alphaCanvas) {
    const w = colorCanvas.width, h = colorCanvas.height;
    const c = colorCanvas.getContext('2d').getImageData(0, 0, w, h).data;
    const a = alphaCanvas ? alphaCanvas.getContext('2d').getImageData(0, 0, w, h).data : null;
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * w * 4, dst = y * w * 4;
      for (let x = 0; x < w * 4; x += 4) {
        out[dst + x] = c[src + x]; out[dst + x + 1] = c[src + x + 1]; out[dst + x + 2] = c[src + x + 2];
        out[dst + x + 3] = a ? a[src + x] : 255;
      }
    }
    return out;
  }
  function dataTex(data, w, h, srgb, aniso, format) {
    const t = new THREE.DataTexture(data, w, h, format || THREE.RGBAFormat, THREE.UnsignedByteType);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = aniso || 1;
    t.needsUpdate = true;
    return t;
  }
  /** Draw fn(ctx, ox, oy) at the 9 wrap offsets that can touch a tile of size S (for tileable strokes). */
  function wrapDraw(ctx, S, x, y, ext, fn) {
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const X = x + ox * S, Y = y + oy * S;
        if (X + ext < 0 || X - ext > S || Y + ext < 0 || Y - ext > S) continue;
        fn(ctx, ox * S, oy * S);
      }
    }
  }
  const rgbStr = (r, g, b, a) => 'rgba(' + (r | 0) + ',' + (g | 0) + ',' + (b | 0) + ',' + (a === undefined ? 1 : a) + ')';

  /** 256² RGBA tileable fbm; channels have base periods 4, 8, 16, 32 cells per tile. */
  function makeNoiseData() {
    const N = NOISE_N, d = new Uint8Array(N * N * 4);
    const per = [4, 8, 16, 32], oct = [4, 3, 3, 2];
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const o = (y * N + x) * 4;
        for (let c = 0; c < 4; c++) {
          const P = per[c];
          const v = tileFbm((x / N) * P, (y / N) * P, P, oct[c], 101 + c * 57);
          d[o + c] = Math.max(0, Math.min(255, Math.round((v - 0.5) * 1.7 * 255 + 127.5)));
        }
      }
    }
    return d;
  }

  /** Tileable 3D "billow" volume (N^3 RG8) for cloud erosion, from inverted Worley F1 (rounded balls, creases
   *  between them) with 4, 8 and 16 cells per tile: R = 0.62 * F(4) + 0.38 * F(8) (the cloud-scale lobes),
   *  G = F(16) (the fine lumps). Two channels only: half the texture traffic of RGBA in the march. */
  function makeWorleyVolume(N, seed) {
    const data = new Uint8Array(N * N * N * 2);
    const acc = new Float32Array(N * N * N);
    [4, 8, 16].forEach((P, ci) => {
      const pts = new Float32Array(P * P * P * 3);
      for (let i = 0; i < pts.length; i++) pts[i] = hash3(i, ci, seed);
      const s = P / N;
      for (let z = 0; z < N; z++) {
        const pz = (z + 0.5) * s, cz = Math.floor(pz);
        for (let y = 0; y < N; y++) {
          const py = (y + 0.5) * s, cy = Math.floor(py);
          for (let x = 0; x < N; x++) {
            const px = (x + 0.5) * s, cx = Math.floor(px);
            let best = 9;
            for (let dz = -1; dz <= 1; dz++) {
              const kz = cz + dz, wz = ((kz % P) + P) % P;
              for (let dy = -1; dy <= 1; dy++) {
                const ky = cy + dy, wy = ((ky % P) + P) % P;
                for (let dx = -1; dx <= 1; dx++) {
                  const kx = cx + dx, wx = ((kx % P) + P) % P, o = ((wz * P + wy) * P + wx) * 3;
                  const ex = kx + pts[o] - px, ey = ky + pts[o + 1] - py, ez = kz + pts[o + 2] - pz;
                  const d2 = ex * ex + ey * ey + ez * ez;
                  if (d2 < best) best = d2;
                }
              }
            }
            const v = clamp01(1 - Math.sqrt(best) * 1.15), k = (z * N + y) * N + x;
            if (ci < 2) acc[k] += v * (ci ? 0.38 : 0.62); else data[k * 2 + 1] = Math.round(v * 255);
          }
        }
      }
    });
    for (let k = 0; k < N * N * N; k++) data[k * 2] = Math.round(clamp01(acc[k]) * 255);
    return data;
  }

  const CLOUD_MAP_M = 300;    // m, margin around each puff with exact distances / top envelope (sky shader: CU_HCAP)
  const CLOUD_MAP_RAG = 45;   // m, ragged-outline amplitude
  /** Tileable fair-weather cumulus field: N^2 RGBA half-float over a tileM-metre tile.
   *   R = signed horizontal distance to the clouds' widest outline in shape units of US metres (> 0 inside;
   *       a distance bound out to ~4 km, so the sky shader can sphere-trace the clear air between clouds);
   *   G, B = top and underside height of the cloud column (fractions of the layer depth layerM): domes over a
   *       flat base (B = 0) whose rim curves up into the bulging sides; both continue past the outline so the
   *       billow erosion can also push the sides outward;
   *   A = top envelope (fraction of layerM): the highest puff top nearby, flat over each puff and falling off
   *       at 45 deg outside it -> a true 3D distance bound above the clouds (lets the sky shader stride
   *       through the empty layer over the many low clouds); also a proxy for the cloud's size.
   *  Population: power-law sizes (many small humilis and fragments, a few large mediocris), grouped by a
   *  ~10 km field and around the large clouds; each cloud is a cluster of ellipsoidal puffs whose widest
   *  level is ~30 % up, so the base is inset under the bulging sides (no hat brim). */
  function makeCloudMap(N, seed, tileM, layerM, US, cover, nd) {
    const rng = U.mulberry32(seed);
    const tx = tileM / N, M = CLOUD_MAP_M;  // texel size; exact-distance margin around each puff (m)
    const puffs = [], big = [];
    const DMIN = 150, DMAX = 2600, A1 = -0.85;                      // n(D) ~ D^-1.85
    const pD0 = Math.pow(DMIN, A1), pD1 = Math.pow(DMAX, A1);
    const drawD = () => Math.pow(pD0 + rng() * (pD1 - pD0), 1 / A1);
    const field = (x, z) => tileFbm(x * 3, z * 3, 3, 3, seed + 11);   // ~10 km grouping
    const wrap1 = (v) => v - Math.floor(v);
    // grouping: share of small clouds placed as satellites of a large one; acceptance ~ field^(E0 + D/E1),
    // floor F (large clouds keep to the group cores, small ones also scatter between them)
    const GRP_SAT = 0.35, GRP_E0 = 0.2, GRP_E1 = 1500, GRP_F = 0.2;
    function addCloud(x, z, D, frag) {
      // height: fragments and small humilis are flat, large clouds tower (mediocris); some flat ones at all sizes
      let H = frag ? D * (0.14 + 0.16 * rng()) : D * U.lerp(0.2, 0.56, U.smoothstep(400, 2200, D)) * (0.7 + 0.5 * rng());
      if (!frag && D < 1500 && rng() < 0.25) H *= 0.75;
      H = Math.min(layerM * 0.97, H);
      const R = D / 2, ang = rng() * Math.PI, ca = Math.cos(ang), sa = Math.sin(ang);
      const el = frag ? 1.6 + rng() * 1.8 : 1 + rng() * 0.7, ex = Math.sqrt(el), ey = 1 / ex;
      const lift = frag ? rng() * 0.05 * layerM : 0;
      const n = frag ? 2 + Math.floor(rng() * 3) : 2 + Math.round(D / 300 + rng() * 2);
      const nt = !frag && D > 1000 ? 1 + Math.floor(rng() * 3) : 0;   // tall turrets near the middle
      for (let k = 0; k < n + nt; k++) {
        let u = 0, v = 0, Rk, hk;
        if (k === 0 && !frag) { Rk = R * (0.52 + 0.12 * rng()); hk = H * 0.86; }
        else if (k >= n) {
          const a = rng() * Math.PI * 2, r = R * 0.3 * Math.sqrt(rng());
          u = Math.cos(a) * r; v = Math.sin(a) * r;
          Rk = R * (0.2 + 0.1 * rng()); hk = H * (0.93 + 0.07 * rng());
        } else {
          u = (rng() * 2 - 1) * R * 0.62 * ex; v = (rng() * 2 - 1) * R * 0.62 * ey;
          const rr = Math.min(1, Math.hypot(u / ex, v / ey) / (R * 0.62));
          Rk = R * (frag ? 0.28 + 0.25 * rng() : (0.24 + 0.26 * rng()) * (1 - 0.3 * rr));
          hk = H * (frag ? 0.55 + 0.45 * rng() : (0.45 + 0.5 * rng()) * (1 - 0.45 * rr * rr));
        }
        const kc = frag ? 0.5 : 0.24 + 0.12 * rng(), fb = 0.7 + 0.18 * rng();
        const yc = (lift + kc * hk) / layerM, aup = ((1 - kc) * hk) / layerM;
        const adn = frag ? aup : (kc * hk) / Math.sqrt(1 - fb * fb) / layerM;
        puffs.push({ x: x + (u * ca - v * sa) / tileM, z: z + (u * sa + v * ca) / tileM, R: Rk, yc, aup, adn });
      }
    }
    // sizes first (largest placed first: they anchor the groups), then positions
    const Ds = [];
    for (let acc = 0; acc < cover * 1.35;) { const D = drawD(); Ds.push(D); acc += (Math.PI * D * D * 0.25 * 0.62) / (tileM * tileM); }
    Ds.sort((a, b) => b - a);
    for (const D of Ds) {
      let x = 0, z = 0;
      for (let t = 0; t < 60; t++) {
        if (D < 700 && big.length && rng() < GRP_SAT) {      // satellites: small clouds around a large one
          const b = big[Math.floor(rng() * big.length)], a = rng() * Math.PI * 2;
          const r = (b.D * 0.5 + D * 0.5 + rng() * b.D * 1.3) / tileM;
          x = wrap1(b.x + Math.cos(a) * r); z = wrap1(b.z + Math.sin(a) * r);
        } else { x = rng(); z = rng(); }
        const p = Math.pow(U.smoothstep(0.3, 0.68, field(x, z)), GRP_E0 + D / GRP_E1);
        if (rng() < GRP_F + (1 - GRP_F) * p) break;
      }
      addCloud(x, z, D, D < 420 && rng() < 0.5);
      if (D > 900) big.push({ x, z, D });
    }
    // rasterise. F = max over puffs (exact disc distance within M). Column: texels inside one or more puff discs
    // take the union of those puffs' columns (T = max, B = min); texels outside every disc get a zero-height
    // column at the widest level of the nearest puff (T = B = yc), so the erosion can still push the sides out
    // there. (Extending each puff's column past its rim and mixing it with a neighbour's built smooth conical
    // skirts under the clouds.)
    const NN = N * N, F = new Float32Array(NN).fill(-1e9), T = new Float32Array(NN).fill(0), B = new Float32Array(NN).fill(1), Hc = new Float32Array(NN).fill(-2);
    const Fn = new Float32Array(NN).fill(-1e9), cov = new Uint8Array(NN);   // nearest-puff distance, covered flag
    // smooth unions (~50 m blend): a hard max leaves a crease where two puffs meet, which bilinear filtering
    // turns into a texel-scale zigzag -> vertical striations down the folds of the cloud
    const smax = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.max(a, b) + h * h * k * 0.25; };
    const kF = 50 / US, kT = 50 / layerM;
    const RAG = CLOUD_MAP_RAG;
    for (const P of puffs) {
      const ext = (P.R + M) / tx, cx = P.x * N - 0.5, cz = P.z * N - 0.5;
      for (let z = Math.ceil(cz - ext); z <= Math.floor(cz + ext); z++) {
        const dz = (z - cz) * tx, row = (((z % N) + N) % N) * N;
        for (let x = Math.ceil(cx - ext); x <= Math.floor(cx + ext); x++) {
          const dx = (x - cx) * tx, d = Math.sqrt(dx * dx + dz * dz);
          if (d > P.R + M) continue;
          const k = row + (((x % N) + N) % N);
          const f = (P.R - d) / US;
          if (d < P.R) {
            const sq = Math.sqrt(1 - (d / P.R) * (d / P.R)), t = P.yc + P.aup * sq, b = Math.max(0, P.yc - P.adn * sq);
            if (!cov[k]) { T[k] = t; B[k] = b; cov[k] = 1; } else { T[k] = smax(T[k], t, kT); B[k] = Math.max(0, -smax(-B[k], -b, kT)); }
          } else if (!cov[k] && f > Fn[k]) { T[k] = B[k] = P.yc; }   // outside every disc so far: nearest puff's widest level
          if (f > Fn[k]) Fn[k] = f;
          F[k] = smax(F[k], f, kF);
          const hc = P.yc + P.aup - Math.max(0, d - P.R - RAG) / layerM;
          if (hc > Hc[k]) Hc[k] = hc;
        }
      }
    }
    // beyond the margin: Euclidean distance transform (periodic) to the rasterised region -> distance bound
    const PAD = 160, L = N + 2 * PAD, INF = 1e20, D2 = new Float64Array(NN);
    const f1 = new Float64Array(L), d1 = new Float64Array(L), vv = new Int32Array(L), zz = new Float64Array(L + 1);
    const edt = (n) => {
      let k = 0; vv[0] = 0; zz[0] = -INF; zz[1] = INF;
      for (let q = 1; q < n; q++) {
        let s = (f1[q] + q * q - (f1[vv[k]] + vv[k] * vv[k])) / (2 * q - 2 * vv[k]);
        while (s <= zz[k]) { k--; s = (f1[q] + q * q - (f1[vv[k]] + vv[k] * vv[k])) / (2 * q - 2 * vv[k]); }
        k++; vv[k] = q; zz[k] = s; zz[k + 1] = INF;
      }
      k = 0;
      for (let q = 0; q < n; q++) { while (zz[k + 1] < q) k++; d1[q] = (q - vv[k]) * (q - vv[k]) + f1[vv[k]]; }
    };
    for (let z = 0; z < N; z++) {
      for (let i = 0; i < L; i++) f1[i] = F[z * N + (((i - PAD) % N) + N) % N] > -1e8 ? 0 : INF;
      edt(L);
      for (let x = 0; x < N; x++) D2[z * N + x] = d1[x + PAD];
    }
    for (let x = 0; x < N; x++) {
      for (let i = 0; i < L; i++) f1[i] = D2[((((i - PAD) % N) + N) % N) * N + x];
      edt(L);
      for (let z = 0; z < N; z++) D2[z * N + x] = d1[z + PAD];
    }
    // ragged outlines: ~1 km and ~250 m undulations of the footprint (+-45 m)
    const data = new Uint16Array(NN * 4), hf = THREE.DataUtils.toHalfFloat, nb = [0, 0, 0, 0];
    let inside = 0;
    for (let z = 0; z < N; z++) {
      for (let x = 0; x < N; x++) {
        const k = z * N + x;
        let f, hc;
        if (F[k] > -1e8) {
          sampleNoise(nd, (x / N) * 8, (z / N) * 8, nb);
          // (smooth union minus its bulge: never more than the true distance, so still a valid bound)
          f = F[k] - kF * 0.4 + ((nb[0] - 0.5) * 0.7 + (nb[2] - 0.5) * 0.3) * (2 * RAG / US);
          hc = Hc[k];
        } else {
          const e = M + Math.max(0, Math.sqrt(D2[k]) - 1) * tx;   // >= distance to any puff disc
          f = -(e - RAG) / US;
          hc = 1 - (e - RAG) / layerM;
        }
        f = Math.max(-16, f);
        if (f > 0) inside++;
        data[k * 4] = hf(f); data[k * 4 + 1] = hf(T[k]); data[k * 4 + 2] = hf(B[k]); data[k * 4 + 3] = hf(Math.max(-4, hc));
      }
    }
    return { data, puffs: puffs.length, clouds: Ds.length, cover: inside / NN, F, T, B, Hc };
  }

  /** Luminance-height -> xz slope encoding into two channels of `out` (texture-space rows). */
  function heightToSlope(data, S, out, ch, strength) {
    const h = new Float32Array(S * S);
    for (let i = 0; i < S * S; i++) h[i] = (0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2]) / 255;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const xl = (x + S - 1) % S, xr = (x + 1) % S, yd = (y + S - 1) % S, yu = (y + 1) % S;
        const gx = h[y * S + xr] - h[y * S + xl];   // along +u (world +x)
        const gz = h[yu * S + x] - h[yd * S + x];   // along +v (world +z)
        const o = (y * S + x) * 4 + ch;
        out[o] = Math.round(clamp01(0.5 - gx * strength) * 255);
        out[o + 1] = Math.round(clamp01(0.5 - gz * strength) * 255);
      }
    }
  }

  function paintSoil(nd, rng) {
    const S = 512, cv = makeCanvas(S, S), ctx = cv.getContext('2d');
    const img = ctx.createImageData(S, S), p = img.data;
    const a = [0, 0, 0, 0], b = [0, 0, 0, 0];
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const u = x / S, v = y / S;
        sampleNoise(nd, u * 2, v * 2, a);
        sampleNoise(nd, u * 4 + 0.5, v * 4 + 0.25, b);
        const m = clamp01(0.5 + (a[1] * 0.6 + b[2] * 0.4 - 0.5) * 1.5);
        const f = b[3] - 0.5;
        const grain = (hash3(x, y, 7) - 0.5) * 14;
        const o = (y * S + x) * 4;
        p[o] = U.lerp(118, 172, m) + f * 34 + grain;
        p[o + 1] = U.lerp(80, 126, m) + f * 28 + grain * 0.9;
        p[o + 2] = U.lerp(56, 92, m) + f * 22 + grain * 0.8;
        p[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    // pebbles (with a soft dark contact shadow) and dry litter
    for (let k = 0; k < 1600; k++) {
      const x = rng() * S, y = rng() * S, r = 0.6 + Math.pow(rng(), 3) * 2.6;
      const t = rng();
      const col = t < 0.5 ? [150 + rng() * 40, 120 + rng() * 30, 95 + rng() * 25] : t < 0.8 ? [90 + rng() * 30, 70 + rng() * 20, 55 + rng() * 15] : [205, 195, 180];
      wrapDraw(ctx, S, x, y, r + 2, (c, ox, oy) => {
        c.fillStyle = 'rgba(40,26,16,0.35)';
        c.beginPath(); c.arc(x + ox + 0.5, y + oy + 0.7, r * 1.15, 0, Math.PI * 2); c.fill();
        c.fillStyle = rgbStr(col[0], col[1], col[2]);
        c.beginPath(); c.arc(x + ox, y + oy, r, 0, Math.PI * 2); c.fill();
      });
    }
    ctx.lineCap = 'round';
    for (let k = 0; k < 420; k++) {
      const x = rng() * S, y = rng() * S, L = 4 + rng() * 12, an = rng() * Math.PI * 2;
      const s = 0.75 + rng() * 0.35;
      ctx.strokeStyle = rgbStr(200 * s, 172 * s, 120 * s, 0.85);
      ctx.lineWidth = 0.8 + rng() * 0.8;
      wrapDraw(ctx, S, x, y, L, (c, ox, oy) => {
        c.beginPath(); c.moveTo(x + ox, y + oy); c.lineTo(x + ox + Math.cos(an) * L, y + oy + Math.sin(an) * L); c.stroke();
      });
    }
    return cv;
  }

  function paintCover(nd, rng) {
    const S = 512, cv = makeCanvas(S, S), ctx = cv.getContext('2d');
    // dark soil gaps under the thatch, mottled
    const img = ctx.createImageData(S, S), p = img.data, a = [0, 0, 0, 0];
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        sampleNoise(nd, (x / S) * 4, (y / S) * 4, a);
        const m = a[2], o = (y * S + x) * 4;
        p[o] = 84 + m * 40; p[o + 1] = 64 + m * 30; p[o + 2] = 44 + m * 20; p[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    ctx.lineCap = 'round';
    const pal = [[202, 176, 120], [186, 146, 86], [216, 200, 156], [162, 148, 116], [140, 138, 98], [176, 120, 76]];
    const wts = [0.32, 0.22, 0.16, 0.14, 0.09, 0.07];
    const pick = () => { let r = rng(), i = 0; while (i < wts.length - 1 && (r -= wts[i]) > 0) i++; return pal[i]; };
    for (let pass = 0; pass < 2; pass++) {
      const n = pass === 0 ? 4200 : 5200;
      for (let k = 0; k < n; k++) {
        const x = rng() * S, y = rng() * S, L = 6 + rng() * 26, an = rng() * Math.PI * 2;
        const c = pick(), s = (pass === 0 ? 0.62 : 0.86) + rng() * 0.24;
        const bend = (rng() - 0.5) * L * 0.5;
        ctx.strokeStyle = rgbStr(c[0] * s, c[1] * s, c[2] * s, 0.92);
        ctx.lineWidth = 0.9 + rng() * 1.4;
        const ex = Math.cos(an) * L, ey = Math.sin(an) * L;
        wrapDraw(ctx, S, x, y, L + 2, (g, ox, oy) => {
          g.beginPath(); g.moveTo(x + ox, y + oy);
          g.quadraticCurveTo(x + ox + ex * 0.5 - ey / L * bend, y + oy + ey * 0.5 + ex / L * bend, x + ox + ex, y + oy + ey);
          g.stroke();
        });
      }
    }
    return cv;
  }

  function paintBark(rng) {
    const W = 256, H = 256, cv = makeCanvas(W, H), ctx = cv.getContext('2d');
    const img = ctx.createImageData(W, H), p = img.data;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const u = x / W, v = y / H;
        const warp = tileFbm(u * 4, v * 4, 4, 3, 77) - 0.5;
        const fis = tileFbm(u * 14 + warp * 3, v * 2, 14, 3, 91);       // vertical fissures
        const ridge = Math.abs(fis - 0.5) * 2;
        const crack = 1 - U.smoothstep(0.04, 0.22, ridge);
        const blot = tileFbm(u * 8, v * 8, 8, 3, 33);
        const grain = (hash3(x, y, 3) - 0.5) * 16;
        const base = 0.75 + blot * 0.45;
        const o = (y * W + x) * 4;
        p[o] = (92 * base - crack * 52 + grain);
        p[o + 1] = (82 * base - crack * 46 + grain * 0.9);
        p[o + 2] = (72 * base - crack * 40 + grain * 0.8);
        p[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /** Grass tuft atlas: 2x2 tiles of 512² each, blades grow from the tile bottom. Returns {color, alpha}. */
  function paintGrassAtlas(rng) {
    const S = 1024, T = 512;
    const cc = makeCanvas(S, S), ac = makeCanvas(S, S);
    const cx = cc.getContext('2d'), ax = ac.getContext('2d');
    cx.fillStyle = 'rgb(176,150,102)'; cx.fillRect(0, 0, S, S);
    ax.fillStyle = '#000'; ax.fillRect(0, 0, S, S);
    const pal = [[206, 180, 124], [192, 152, 90], [222, 206, 160], [168, 152, 118], [146, 144, 100], [184, 128, 80]];
    const variants = [
      { n: 85, tall: 0.95, spread: 0.55, heads: 5, pal: [0.35, 0.25, 0.15, 0.12, 0.05, 0.08] },
      { n: 70, tall: 0.78, spread: 0.65, heads: 3, pal: [0.25, 0.2, 0.3, 0.15, 0.05, 0.05] },
      { n: 105, tall: 0.62, spread: 0.7, heads: 0, pal: [0.3, 0.3, 0.1, 0.1, 0.12, 0.08] },
      { n: 60, tall: 0.92, spread: 0.45, heads: 6, pal: [0.3, 0.15, 0.2, 0.15, 0.05, 0.15] },
    ];
    const pick = (w) => { let r = rng(), i = 0; while (i < w.length - 1 && (r -= w[i]) > 0) i++; return pal[i]; };
    function blade(ox, oy, V) {
      const bx = ox + T * (0.5 + (rng() - 0.5) * V.spread * (0.4 + 0.6 * rng()));
      const by = oy + T - 4;
      const h = T * (0.3 + 0.66 * Math.pow(rng(), 0.7)) * V.tall;
      const lean = (rng() - 0.5) * 0.7 + ((bx - (ox + T / 2)) / T) * 1.4;
      const droop = rng() < 0.35 ? rng() * 0.35 : 0;
      const w = 2.2 + rng() * 3.6;
      let tx = bx + lean * h * (0.5 + droop), ty = by - h * (1 - droop * 0.6);
      tx = Math.max(ox + 6, Math.min(ox + T - 6, tx)); ty = Math.max(oy + 6, ty);
      const cxp = bx + lean * h * 0.12, cyp = by - h * 0.75;
      const col = pick(V.pal), s = 0.82 + rng() * 0.3;
      // tapered polygon along the quadratic curve
      const L = [], R = [];
      const K = 10;
      for (let i = 0; i <= K; i++) {
        const t = i / K, s1 = 1 - t;
        const px = s1 * s1 * bx + 2 * s1 * t * cxp + t * t * tx, py = s1 * s1 * by + 2 * s1 * t * cyp + t * t * ty;
        const dx = 2 * s1 * (cxp - bx) + 2 * t * (tx - cxp), dy = 2 * s1 * (cyp - by) + 2 * t * (ty - cyp);
        const dl = Math.hypot(dx, dy) || 1;
        const ww = (w * 0.5) * Math.pow(1 - t, 0.8) + 0.25;
        L.push([px - (dy / dl) * ww, py + (dx / dl) * ww]); R.push([px + (dy / dl) * ww, py - (dx / dl) * ww]);
      }
      const poly = L.concat(R.reverse());
      const grd = cx.createLinearGradient(bx, by, tx, ty);
      grd.addColorStop(0, rgbStr(col[0] * s * 0.78, col[1] * s * 0.74, col[2] * s * 0.7));
      grd.addColorStop(1, rgbStr(Math.min(255, col[0] * s * 1.06), Math.min(255, col[1] * s * 1.05), Math.min(255, col[2] * s * 1.02)));
      for (const [g, fill] of [[cx, grd], [ax, '#fff']]) {
        g.fillStyle = fill;
        g.beginPath(); g.moveTo(poly[0][0], poly[0][1]);
        for (let i = 1; i < poly.length; i++) g.lineTo(poly[i][0], poly[i][1]);
        g.closePath(); g.fill();
      }
    }
    function seedHead(ox, oy) {
      // Nodding seed head (Themeda / Hyparrhenia-like): a culm that arches over at the top, with slender
      // straw-to-russet spikelets hanging along the arch. Geometry is generated ONCE and drawn into both
      // the colour and the alpha canvas (separate random draws per canvas made the alpha cut-outs
      // disagree with the paint -> floating tan/pink flakes).
      const bx = ox + T * (0.5 + (rng() - 0.5) * 0.4), by = oy + T - 4;
      const h = T * (0.72 + rng() * 0.22);
      const side = rng() < 0.5 ? -1 : 1;
      const tx = Math.max(ox + 40, Math.min(ox + T - 40, bx + side * T * (0.04 + rng() * 0.12))), ty = oy + T - h;
      const cxp = (bx + tx) / 2 - side * T * 0.03, cyp = ty + h * 0.25;
      const dx = side * (16 + rng() * 14), dy = 26 + rng() * 18;   // the nodding tip
      const ex = Math.max(ox + 8, Math.min(ox + T - 8, tx + dx)), ey = ty + dy;
      const sc = 0.86 + rng() * 0.22;
      const culm = rgbStr(184 * sc, 160 * sc, 112 * sc);
      const spk = [];
      const nS = 7 + Math.floor(rng() * 5);
      for (let k = 0; k < nS; k++) {
        const u = k / (nS - 1);
        // points along the top of the culm (u < 0.35) and the nodding arch (u >= 0.35)
        let px, py, ang;
        if (u < 0.35) {
          const t = 0.82 + (u / 0.35) * 0.18, s1 = 1 - t;
          px = s1 * s1 * bx + 2 * s1 * t * cxp + t * t * tx; py = s1 * s1 * by + 2 * s1 * t * cyp + t * t * ty;
          ang = Math.atan2(ty - cyp, tx - cxp);
        } else {
          const t = (u - 0.35) / 0.65;
          px = tx + (ex - tx) * t; py = ty + (ey - ty) * t * t;
          ang = Math.atan2(2 * (ey - ty) * t + 1e-3, ex - tx);
        }
        const hang = ang + side * (0.35 + rng() * 0.5) + (rng() - 0.5) * 0.3;     // spikelets droop outward
        const len = 10 + rng() * 8, wid = 1.5 + rng() * 0.8;
        const r = rng();
        const col = r < 0.55 ? [176, 142, 96] : r < 0.85 ? [158, 116, 76] : [196, 172, 124];
        const cs = 0.85 + rng() * 0.25;
        spk.push([px + Math.cos(hang) * len * 0.45, py + Math.sin(hang) * len * 0.45, len * 0.5, wid, hang, rgbStr(col[0] * cs * sc, col[1] * cs * sc, col[2] * cs * sc)]);
      }
      for (const [g, isA] of [[cx, false], [ax, true]]) {
        g.strokeStyle = isA ? '#fff' : culm; g.lineWidth = 2.4; g.lineCap = 'round';
        g.beginPath(); g.moveTo(bx, by); g.quadraticCurveTo(cxp, cyp, tx, ty);
        g.quadraticCurveTo(tx + (ex - tx) * 0.6, ty, ex, ey); g.stroke();
        for (const q of spk) {
          g.fillStyle = isA ? '#fff' : q[5];
          g.beginPath(); g.ellipse(q[0], q[1], q[2], q[3], q[4], 0, Math.PI * 2); g.fill();
        }
      }
    }
    for (let k = 0; k < 4; k++) {
      const ox = (k % 2) * T, oy = Math.floor(k / 2) * T, V = variants[k];
      for (let i = 0; i < V.n; i++) blade(ox, oy, V);
      for (let i = 0; i < V.heads; i++) seedHead(ox, oy);
    }
    return { color: cc, alpha: ac };
  }

  /** Acacia foliage card: twigs with clusters of tiny bipinnate leaves, roughly round. */
  function paintLeaves(rng) {
    const S = 512;
    const cc = makeCanvas(S, S), ac = makeCanvas(S, S);
    const cx = cc.getContext('2d'), ax = ac.getContext('2d');
    cx.fillStyle = 'rgb(96,104,60)'; cx.fillRect(0, 0, S, S);
    ax.fillStyle = '#000'; ax.fillRect(0, 0, S, S);
    const both = (fn) => { fn(cx, false); fn(ax, true); };
    const leafPal = [[92, 104, 56], [112, 120, 66], [78, 90, 48], [130, 134, 84], [104, 110, 70], [122, 118, 62]];
    // twigs radiating from near the centre
    const twigs = [];
    const nT = 7;
    for (let k = 0; k < nT; k++) {
      const a = (k / nT) * Math.PI * 2 + rng() * 0.6;
      const len = S * (0.3 + rng() * 0.14);
      const x0 = S / 2 + (rng() - 0.5) * 30, y0 = S / 2 + (rng() - 0.5) * 30;
      const x2 = x0 + Math.cos(a) * len, y2 = y0 + Math.sin(a) * len;
      const x1 = (x0 + x2) / 2 + (rng() - 0.5) * 50, y1 = (y0 + y2) / 2 + (rng() - 0.5) * 50;
      twigs.push([x0, y0, x1, y1, x2, y2]);
    }
    both((g, isA) => {
      g.lineCap = 'round';
      for (const t of twigs) {
        g.strokeStyle = isA ? '#fff' : 'rgb(74,62,52)';
        g.lineWidth = 2.6;
        g.beginPath(); g.moveTo(t[0], t[1]); g.quadraticCurveTo(t[2], t[3], t[4], t[5]); g.stroke();
      }
    });
    // leaf clusters along twigs + filler: each a short rachis with paired leaflets
    const leaves = [];
    for (const t of twigs) {
      for (let s = 0.12; s < 1; s += 0.035 + rng() * 0.03) {
        const u = 1 - s;
        const px = u * u * t[0] + 2 * u * s * t[2] + s * s * t[4], py = u * u * t[1] + 2 * u * s * t[3] + s * s * t[5];
        for (let k = 0; k < 2; k++) leaves.push([px + (rng() - 0.5) * 30, py + (rng() - 0.5) * 30]);
      }
    }
    for (let k = 0; k < 160; k++) {
      const r = Math.sqrt(rng()) * S * 0.42, a = rng() * Math.PI * 2;
      leaves.push([S / 2 + Math.cos(a) * r, S / 2 + Math.sin(a) * r]);
    }
    for (const [lx, ly] of leaves) {
      const col = leafPal[(rng() * leafPal.length) | 0], s = 0.85 + rng() * 0.3;
      const ang = rng() * Math.PI * 2, len = 12 + rng() * 16, pairs = 5 + ((rng() * 4) | 0);
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const parts = [];
      for (let i = 0; i < pairs; i++) {
        const d = (i / pairs) * len;
        for (const side of [-1, 1]) {
          parts.push([lx + ca * d - sa * side * 3.2, ly + sa * d + ca * side * 3.2, 2.6 + rng() * 1.6, 1.5 + rng() * 0.6, ang + side * 0.9]);
        }
      }
      both((g, isA) => {
        g.fillStyle = isA ? '#fff' : rgbStr(col[0] * s, col[1] * s, col[2] * s);
        for (const q of parts) {
          if (q[0] < 3 || q[1] < 3 || q[0] > S - 3 || q[1] > S - 3) continue;
          g.beginPath(); g.ellipse(q[0], q[1], q[2], q[3], q[4], 0, Math.PI * 2); g.fill();
        }
      });
    }
    // soft circular falloff so card corners are always empty
    const ad = ax.getImageData(0, 0, S, S);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const r = Math.hypot(x - S / 2, y - S / 2) / (S / 2);
        const k = 1 - U.smoothstep(0.82, 0.98, r);
        const o = (y * S + x) * 4;
        ad.data[o] = ad.data[o + 1] = ad.data[o + 2] = ad.data[o] * k;
      }
    }
    ax.putImageData(ad, 0, 0);
    return { color: cc, alpha: ac };
  }

  /* ================================================================== */
  /* Shader snippets                                                     */
  /* ================================================================== */
  const VS_PARS = `
varying vec3 vEnvW;
uniform float envTime;
uniform vec2 envWind;
`;
  const FS_PARS = `
varying vec3 vEnvW;
uniform vec3 envHaze[16];
uniform vec2 envSunH;
uniform vec3 envSunDir;
uniform float envHazeDensity;
uniform vec3 envShC;
`;
  const FS_FARSHADOW = `
uniform sampler2D envFarSh;
uniform vec3 envShR;
uniform vec3 envShU;
uniform float envShHalf;
// Baked canopy shadows for everything outside the real shadow-map box.
float envFarShadow( vec3 p ) {
  vec2 uv = p.xz * ( 0.5 / ENV_FAR_HALF ) + 0.5;
  float s = texture2D( envFarSh, uv ).r;
  vec3 d = p - envShC;
  float a = max( abs( dot( d, envShR ) ), abs( dot( d, envShU ) ) );
  return mix( 1.0, s, smoothstep( envShHalf - 3.0, envShHalf - 0.6, a ) );
}
`;
  // Aerial perspective in linear HDR, before tone mapping. Haze colour = sky radiance at the
  // horizon for this view azimuth (table over azimuth difference to the sun, 0..pi).
  const FS_HAZE = `
{
  vec3 envV = vEnvW - cameraPosition;
  float envDist = length( envV );
  vec2 envH = envV.xz / max( length( envV.xz ), 1e-4 );
  float envT = acos( clamp( dot( envH, envSunH ), -1.0, 1.0 ) ) * ( 15.0 / PI );
#if __VERSION__ >= 300
  int envI = int( envT );
  vec3 envHz = mix( envHaze[ envI ], envHaze[ min( envI + 1, 15 ) ], envT - float( envI ) );
#else
  // WebGL1: fragment shaders may only index uniform arrays with constant-index expressions (loop index)
  vec3 envHz = vec3( 0.0 );
  for ( int envK = 0; envK < 16; envK++ ) envHz += envHaze[ envK ] * max( 0.0, 1.0 - abs( envT - float( envK ) ) );
#endif
  float envF = 1.0 - exp( - envHazeDensity * envHazeDensity * envDist * envDist );
  gl_FragColor.rgb = mix( gl_FragColor.rgb, envHz, envF );
}
`;

  /* Cumulus layer: the baked cloud map (one fetch; cuCell) gives the horizontal distance to each cloud's
   * widest outline, the column top / underside and the cloud scale; cuShape() turns that into domes over a
   * flat, inset base. The sky shader erodes it with the 3D billow volume and ray-marches it; the ground
   * materials use the cheap column only (cloud shadows). Shape units: CU_US metres. */
  const CLOUD_PARS = () => `
#define CU_B ${CFG.clouds.base.toFixed(1)}
#define CU_H ${CFG.clouds.thick.toFixed(1)}
#define CU_US ${CFG.clouds.unit.toFixed(1)}
#define CU_K ( CU_H / CU_US )
uniform sampler2D cuNoise;
uniform sampler2D cuMap;
uniform vec2 cuOff;
uniform vec2 cuOffD;
uniform float cuThr;
float cuShrG = 0.0;   // extra outline shrink (shape units); the sky march grows it with distance
// x: distance to the widest outline (shape units, > 0 inside), y / z: column top / underside, w: top envelope
// (fractions of CU_H; see makeCloudMap). cuOff = wrapped wind drift in map UV.
vec4 cuCell( vec2 p ) {
  vec4 m = texture2DLodEXT( cuMap, mat2( 0.8, -0.6, 0.6, 0.8 ) * p * ( 1.0 / ${CFG.clouds.tile.toFixed(1)} ) + cuOff, 0.0 );
  m.x -= cuThr + cuShrG;
  return m;
}
// un-eroded shape (> 0 inside): nearest of the side, the top and the underside
float cuShape( vec4 c, float hf ) {
  return min( min( c.x, ( c.y - hf ) * CU_K ), ( hf - c.z ) * CU_K );
}
`;
  /* Cloud shadows on the ground and vegetation: the cloud column along the sun ray. Faded out within
   * ~60-150 m of the shadow-box centre (the giraffe), whose materials know nothing of clouds. */
  const CLOUD_SHADOW = () => `
float envCloudSh( vec3 p ) {
  float envFd = smoothstep( 60.0, 150.0, length( p.xz - envShC.xz ) );
  if ( envFd <= 0.0 ) return 1.0;
  vec3 envQ = p + envSunDir * ( ( CU_B + 0.1 * CU_H - p.y ) / max( envSunDir.y, 0.05 ) );
  vec4 envC = cuCell( envQ.xz );
  float envK = smoothstep( -0.1, 0.4, envC.x ) * smoothstep( 0.0, 0.15, envC.y - envC.z ) * ( 0.55 + 0.45 * smoothstep( 0.04, 0.6, envC.w ) );
  return 1.0 - ${CFG.clouds.shadow.toFixed(3)} * envK * envFd;
}
`;
  /* Sky-shader clouds. Lighting inputs (linear, same units as lit scene surfaces):
   * cuSun = radiance of a sunlit white Lambertian surface, cuSky = sky-dome ambient radiance,
   * cuGnd = ground-bounce radiance. Returns (colour, alpha); colour already includes aerial perspective.
   * March: clear air is sphere-traced with the map's distance bound (one fetch per step); inside a cloud's
   * envelope (outline + the erosion's reach) fine steps integrate the eroded density with sun-ward light
   * samples (eroded density near the point, the cheap shape farther out - consistent with the large-scale
   * form, so sunlit hollows are not shadowed by matter that is not there). */
  const SKY_CLOUDS = `
uniform vec3 cuSun;
uniform vec3 cuSky;
uniform vec3 cuGnd;
uniform vec4 ciO1;
uniform vec4 ciO2;
uniform float ciAmt;
#define CU_SIG ( 1.0 / 32.0 )
#define CU_AMP 0.46    // max erosion reach (shape units)
#define CU_AMPH 0.15   // of which the fixed-depth fine lumps
// per-pixel white-noise jitter of the march start. Sine-free hash: fract(sin(x) * 43758.5) loses precision for
// the large arguments of high-res fragment coordinates (GPU sin), and its structure showed up as vertical
// striations wherever rays graze a cloud wall.
float cuJit( vec2 fc ) { vec3 p3 = fract( vec3( fc.xyx ) * 0.1031 ); p3 += dot( p3, p3.yzx + 33.33 ); return fract( ( p3.x + p3.y ) * p3.z ); }
float cuHG( float mu, float g ) { float g2 = g * g; return ( 1.0 - g2 ) / pow( 1.0 + g2 - 2.0 * g * mu, 1.5 ); } // 1 = isotropic
uniform highp sampler3D cuVol;
// billow erosion (shape units): inverted-Worley lobes, rounded bulges with creases between, slightly more
// carving than bulging. The ~200-400 m lobes scale with the cloud (scale s: small clouds stay flatter, big
// ones get deep towers); the ~100 m lumps have a fixed depth. One fetch, shared by the density and the
// short light ray, so lit faces are never shadowed by detail that the density does not have.
float cuErode( vec3 p, float s ) {
  vec2 w1 = textureLod( cuVol, ( p + vec3( cuOffD.x, 0.0, cuOffD.y ) ) * vec3( 1.0 / 1700.0, 1.0 / 1500.0, 1.0 / 1700.0 ), 0.0 ).rg;
  return ( smoothstep( 0.2, 0.6, w1.r ) * 2.0 - 1.1 ) * ( CU_AMP - CU_AMPH ) * ( 0.3 + 0.7 * s )
       + ( smoothstep( 0.15, 0.65, w1.g ) * 2.0 - 1.1 ) * CU_AMPH;
}
// cloud scale 0..1 from the top envelope (cloud height ~ size): small flat clouds 0 .. large towers 1
float cuScale( vec4 c ) { return smoothstep( 0.04, 0.6, c.w ); }
// how far the erosion can push the surface out (shape units), locally and anywhere
float cuReach( float s ) { return 0.9 * ( ( CU_AMP - CU_AMPH ) * ( 0.3 + 0.7 * s ) + CU_AMPH ) + 0.02; }
#define CU_RCH ( 0.9 * CU_AMP + 0.02 )
#define CU_HCAP ${(CLOUD_MAP_M - CLOUD_MAP_RAG).toFixed(1)}
// eroded shape from the column distances (side = min(outline, top), bot = above the underside): the flat
// underside is eroded only slightly (it stays flat), its upturned rim fully
float cuShE( float side, float bot, vec4 c, float er ) {
  return min( side + er, bot + er * ( 0.12 + 0.88 * smoothstep( 0.0, 0.012, c.z ) ) );
}
float cuDensOf( float she, float s ) { return clamp( she * 6.0, 0.0, 1.0 ) * ( 0.4 + 0.6 * smoothstep( 0.0, 0.3, s ) ); }   // small ones thinner
float cuDensL( vec3 p ) {   // short self-shadow ray: eroded with the main lobes only
  vec4 c = cuCell( p.xz );
  float hf = ( p.y - CU_B ) * ( 1.0 / CU_H ), s = cuScale( c );
  float side = min( c.x, ( c.y - hf ) * CU_K ), bot = ( hf - c.z ) * CU_K;
  if ( min( side, bot ) < - cuReach( s ) ) return 0.0;
  return cuDensOf( cuShE( side, bot, c, cuErode( p, s ) ), s );
}
float cuShapeD( vec3 q ) {   // cheap large-scale density (farther light samples)
  return clamp( cuShape( cuCell( q.xz ), ( q.y - CU_B ) * ( 1.0 / CU_H ) ) * 1.6, 0.0, 1.0 );
}
vec4 cuCumulus( vec3 ro, vec3 rd, vec3 S, vec3 bg ) {
  if ( rd.y < 0.01 ) return vec4( 0.0 );
  float t0 = ( CU_B - ro.y ) / rd.y;
  if ( t0 > 45000.0 ) return vec4( 0.0 );   // below ~2 deg the dust haze hides them (faded out below)
  float t1 = min( ( CU_B + CU_H - ro.y ) / rd.y, t0 + 15000.0 );
  float hs = max( length( rd.xz ), 0.02 );
  float dtF = 9.0 + t0 * 0.0012;   // fine step (m), coarser for distant clouds
  float jit = cuJit( gl_FragCoord.xy );
  float t = t0 + dtF * jit;
  float mu = dot( rd, S );
  float ph = mix( cuHG( mu, 0.6 ), cuHG( mu, -0.25 ), 0.5 );   // forward lobe + multiple-scattering back lobe
  // distant clouds light the short ray with the shape only (its eroded detail is sub-pixel there); blended
  // over 11-19 km, so there is neither a seam nor dither noise
  float lodL = smoothstep( 11000.0, 19000.0, t0 );
  float T = 1.0, tS = 0.0, wS = 0.0, tlFar = 0.0;
  vec3 L = vec3( 0.0 ), lumLast = vec3( 0.0 );
  bool inside = false, done = false;
  for ( int i = 0; i < 160; i++ ) {
    if ( T < 0.06 ) { L += T * lumLast; tS += T * t; wS += T; T = 0.0; done = true; break; }   // opaque: finish with the last colour
    if ( t > t1 ) { done = true; break; }
    vec3 p = ro + rd * t;
    // beyond ~15 km the outlines shrink by up to ~75 m: drops sub-pixel specks near the horizon (clutter and
    // cost); grows along the ray, so the distance bounds below stay valid
    cuShrG = smoothstep( 15000.0, 40000.0, t ) * 0.3;
    vec4 c = cuCell( p.xz );
    float hf = ( p.y - CU_B ) * ( 1.0 / CU_H );
    // clear air: two distance bounds (beside the outlines; above the top envelope), sphere-traced. The
    // envelope only knows the puffs within CU_HCAP (m) horizontally, so its bound is capped there.
    float clr = max( ( - c.x - CU_RCH ) * ( CU_US * 0.85 ) / hs, min( ( hf - c.w ) * ( CU_H * 0.7 ), CU_HCAP ) - CU_RCH * CU_US );
    if ( clr > 0.0 ) { t += clamp( clr, dtF * 2.0, 4000.0 ); inside = false; continue; }   // (may graze ~dtF into the reach margin)
    float s = cuScale( c ), rch = cuReach( s );
    float side = min( c.x, ( c.y - hf ) * CU_K ), bot = ( hf - c.z ) * CU_K;
    float sh = min( side, bot );
    if ( sh < - rch ) {   // over / beside / under a column, out of the erosion's reach: stride by the clearance
      t += clamp( ( - sh - rch ) * ( CU_US * 0.5 ), dtF, dtF * 4.0 ); inside = false; continue;
    }
    float she = cuShE( side, bot, c, cuErode( p, s ) );
    float d = cuDensOf( she, s );
    inside = d > 0.0;
    if ( inside ) {
      // sun-ward optical depth; the far part changes slowly, so it is only refreshed while it still matters
      if ( T > 0.4 || wS == 0.0 ) tlFar = cuShapeD( p + S * 200.0 ) * 210.0 + cuShapeD( p + S * 540.0 ) * 420.0;
      float tlN = lodL < 1.0 ? cuDensL( p + S * 60.0 ) : 0.0;
      if ( lodL > 0.0 ) tlN = mix( tlN, cuShapeD( p + S * 60.0 ), lodL );
      float tl = tlN * 65.0 + tlFar;
      float sunT = exp( - tl * CU_SIG * 0.8 );
      float msT = exp( - tl * CU_SIG * 0.035 );   // multiple scattering keeps deep parts grey, not black
      // ambient: sky light falls off with depth below the local top, ground bounce with height above the underside
      float top = exp( - max( c.y - hf, 0.0 ) * ( CU_H / 450.0 ) );
      float low = exp( - max( hf - c.z, 0.0 ) * ( CU_H / 160.0 ) );
      // the lowest part of a cumulus (near the condensation level) is thinner and gets little multiply
      // scattered light from below: greyer toward the flat base, relative to the cloud's height
      float bse = mix( 0.62, 1.0, smoothstep( 0.0, 0.3, hf / max( c.w, 0.04 ) ) );
      vec3 lum = cuSun * ( sunT * ph * bse + msT * 0.3 * ( 0.4 + 0.6 * top ) )
               + cuSky * ( 0.32 + 0.53 * top ) * mix( 0.8, 1.0, bse ) + cuGnd * ( 0.45 * low );
      float a = 1.0 - exp( - d * CU_SIG * dtF );
      L += T * a * lum;
      lumLast = lum;
      tS += T * a * t; wS += T * a;
      T *= 1.0 - a;
      t += dtF;
    } else t += dtF * clamp( 1.0 - she * 4.0, 1.0, 2.5 );   // in the erosion's outer shell
  }
  // ran out of steps while still inside a cloud: treat the rest as opaque (no pinholes)
  if ( !done && inside ) { L += T * lumLast; tS += T * t; wS += T; T = 0.0; }
  float alpha = 1.0 - T;
  if ( alpha < 0.002 ) return vec4( 0.0 );
  vec3 col = L / alpha;
  col = mix( bg, col, exp( - ( tS / wS ) / 42000.0 ) );
  return vec4( col, alpha * smoothstep( 0.034, 0.075, rd.y ) );
}
// thin fibrous cirrus at 9 km; ciO1 / ciO2 = wind drift of each lookup, pre-wrapped to [0, 1) on the CPU
vec4 cuCirrus( vec3 ro, vec3 rd, vec3 S, vec3 bg ) {
  if ( rd.y < 0.02 || ciAmt <= 0.0 ) return vec4( 0.0 );
  float t = ( 9000.0 - ro.y ) / rd.y;
  vec2 p = ro.xz + rd.xz * t;
  float w = texture2D( cuNoise, p * ( 1.0 / 160000.0 ) + ciO1.xy ).r;
  // coverage: a few separate patches a few km across (the 20 km tile's drift = fract(8 x) of the 160 km one's)
  float w2 = texture2D( cuNoise, p * ( 1.0 / 20000.0 ) + fract( ciO1.xy * 8.0 ) ).r;
  float patchy = smoothstep( 0.3, 0.68, w ) * smoothstep( 0.5, 0.7, w2 );
  if ( patchy <= 0.0 ) return vec4( 0.0 );
  vec2 q = mat2( 0.83, 0.56, -0.56, 0.83 ) * p;                    // x = along the upper wind
  vec4 a = texture2D( cuNoise, q * vec2( 1.0 / 90000.0, 1.0 / 20000.0 ) + ciO1.zw );
  q.y += ( a.r - 0.5 ) * 2500.0 + ( w2 - 0.5 ) * 1800.0;           // bend the streaks (patch-scale hooks)
  vec4 b = texture2D( cuNoise, q * vec2( 1.0 / 45000.0, 1.0 / 3200.0 ) + ciO2.xy );
  vec4 c = texture2D( cuNoise, q * vec2( 1.0 / 6000.0, 1.0 / 700.0 ) + ciO2.zw );   // short fibres
  float d = a.g * 0.55 + b.b * 0.45 - ( 1.0 - patchy ) * 0.45;
  d = smoothstep( 0.42, 0.8, d ) * ( 0.35 + 0.65 * c.b ) * ( 0.6 + 0.4 * b.a ) * ciAmt;   // fibres
  float alpha = d * 0.36 * smoothstep( 0.03, 0.2, rd.y );
  float mu = dot( rd, S );
  vec3 col = cuSun * ( 0.45 + 0.2 * cuHG( mu, 0.7 ) ) + cuSky * 0.6;
  col = mix( bg, col, exp( - t / 70000.0 ) );
  return vec4( col, alpha );
}
`;

  /* ================================================================== */
  /* Main factory                                                        */
  /* ================================================================== */
  G.createEnvironment = function (scene, renderer, opts) {
    const T_START = performance.now();
    const env = { debug: {} };
    const timing = {};
    let tMark = performance.now();
    const mark = (k) => { const n = performance.now(); timing[k] = Math.round(n - tMark); tMark = n; };
    const rngMaster = U.mulberry32(CFG.seed);
    const subRng = () => U.mulberry32((rngMaster() * 4294967296) | 0);
    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    // Clouds need WebGL2 (3D billow texture, half-float map); on WebGL1 (or opts.clouds === false) the sky stays clear.
    const CLOUDS = renderer.capabilities.isWebGL2 !== false && !(opts && opts.clouds === false);
    const UPV = new V3(0, 1, 0);
    const R8 = renderer.capabilities.isWebGL2 !== false ? THREE.RedFormat : THREE.LuminanceFormat;   // single-channel data (RED is WebGL2-only)
    const WIND_PERIOD = 40 * Math.PI;   // s; grass / leaf wind frequencies are multiples of 0.05 rad/s
    const VOL_PERIOD = 47600;           // m; multiple of the billow volume tile (1700 m; also of 560 m for a finer octave)

    /* ---------------- shared uniforms ---------------- */
    const SU = {
      envTime: { value: 0 },
      envWind: { value: new THREE.Vector2(0.8, 0.6) },
      envHaze: { value: Array.from({ length: 16 }, () => new V3()) },
      envSunH: { value: new THREE.Vector2(0, 1) },
      envSunDir: { value: new V3(0, 1, 0) },
      envHazeDensity: { value: CFG.hazeDensity },
      envFarSh: { value: null },
      envShC: { value: new V3() },
      envShR: { value: new V3(1, 0, 0) },
      envShU: { value: new V3(0, 0, 1) },
      envShHalf: { value: CFG.shadowHalf },
    };

    /**
     * Patch a MeshStandardMaterial with: world-position varying, optional wind, optional far
     * shadows, optional translucency, linear-space haze. f.key must be unique per variant (the
     * program cache key; onBeforeCompile.toString() alone would collide between variants).
     */
    function patchMaterial(mat, f) {
      mat.fog = false;
      mat.customProgramCacheKey = () => 'savanna-' + f.key;
      mat.onBeforeCompile = (sh) => {
        for (const k in SU) sh.uniforms[k] = SU[k];
        if (CLOUDS) for (const k in CU) sh.uniforms[k] = CU[k];
        if (f.uniforms) for (const k in f.uniforms) sh.uniforms[k] = f.uniforms[k];
        let vs = sh.vertexShader, fs = sh.fragmentShader;
        vs = vs.replace('#include <common>', '#include <common>\n' + VS_PARS + (f.vsPars || ''));
        if (f.vsUv) vs = vs.replace('#include <uv_vertex>', '#include <uv_vertex>\n' + f.vsUv);
        vs = vs.replace('#include <project_vertex>', `
vec4 mvPosition = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  mvPosition = instanceMatrix * mvPosition;
#endif
vec4 envWp = modelMatrix * mvPosition;
${f.wind || ''}
vEnvW = envWp.xyz;
mvPosition = viewMatrix * envWp;
gl_Position = projectionMatrix * mvPosition;
`);
        fs = fs.replace('#include <common>', '#include <common>\n' + (f.defines || '') + FS_PARS +
          (f.farShadow ? FS_FARSHADOW : '') + (CLOUDS ? CLOUD_PARS() + CLOUD_SHADOW() : '') + (f.fsPars || ''));
        if (f.albedo) fs = fs.replace('#include <map_fragment>', f.albedo);
        if (f.afterColor) fs = fs.replace('#include <color_fragment>', '#include <color_fragment>\n' + f.afterColor);
        if (f.noFlip) {
          fs = fs.replace('#include <normal_fragment_begin>',
            THREE.ShaderChunk.normal_fragment_begin.replace('normal *= faceDirection;', ''));
        }
        if (f.normalMod) fs = fs.replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + f.normalMod);
        // Lights: capture the sun's (shadowed) light and apply baked far shadows.
        let lfb = THREE.ShaderChunk.lights_fragment_begin;
        const i0 = lfb.indexOf('getDirectionalLightInfo( directionalLight, directLight );');
        const i1 = i0 >= 0 ? lfb.indexOf('RE_Direct(', i0) : -1;
        if (i1 < 0) throw new Error('environment.js: unexpected lights_fragment_begin chunk');
        lfb = 'vec3 envSunLight = vec3( 0.0 );\n' + lfb.slice(0, i1) +
          (f.farShadow ? 'directLight.color *= envFarShadow( vEnvW );\n' : '') +
          (CLOUDS ? 'directLight.color *= envCloudSh( vEnvW );\n' : '') +
          'envSunLight = directLight.color;\n' + lfb.slice(i1);
        fs = fs.replace('#include <lights_fragment_begin>', lfb);
        if (f.translucency) {
          fs = fs.replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + `
{
  float envBl = pow( saturate( dot( normalize( vEnvW - cameraPosition ), envSunDir ) ), ${(f.transPow || 3).toFixed(2)} );
  reflectedLight.directDiffuse += diffuseColor.rgb * envSunLight * ( ${f.translucency.toFixed(3)} * RECIPROCAL_PI * envBl ) * ( ${f.transMask || '1.0'} );
}`);
        }
        if (f.lightsEnd) fs = fs.replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + f.lightsEnd);
        fs = fs.replace('#include <tonemapping_fragment>', FS_HAZE + '\n#include <tonemapping_fragment>');
        fs = fs.replace('#include <fog_fragment>', '');
        sh.vertexShader = vs;
        sh.fragmentShader = fs;
      };
      return mat;
    }

    /* ---------------- textures ---------------- */
    const noiseData = makeNoiseData();
    const noiseTex = dataTex(noiseData, NOISE_N, NOISE_N, false, 4);
    let volTex = null, cloudMapTex = null;
    if (CLOUDS) {
      const VOL_N = 48;
      volTex = new THREE.Data3DTexture(makeWorleyVolume(VOL_N, 913), VOL_N, VOL_N, VOL_N);
      volTex.format = THREE.RGFormat; volTex.type = THREE.UnsignedByteType;
      volTex.wrapS = volTex.wrapT = volTex.wrapR = THREE.RepeatWrapping;
      volTex.minFilter = volTex.magFilter = THREE.LinearFilter;
      volTex.generateMipmaps = false; volTex.unpackAlignment = 1;
      volTex.needsUpdate = true;
      const C = CFG.clouds, CMAP_N = C.mapN;
      const cmap = makeCloudMap(CMAP_N, C.seed, C.tile, C.thick, C.unit, C.mapCover, noiseData);
      // half floats (filterable in WebGL2): the sun-ward light samples multiply small shape differences
      // by hundreds of metres, so 8-bit steps would show as brightness stripes on the cloud walls
      cloudMapTex = new THREE.DataTexture(cmap.data, CMAP_N, CMAP_N, THREE.RGBAFormat, THREE.HalfFloatType);
      cloudMapTex.wrapS = cloudMapTex.wrapT = THREE.RepeatWrapping;
      cloudMapTex.minFilter = cloudMapTex.magFilter = THREE.LinearFilter;
      cloudMapTex.generateMipmaps = false;
      cloudMapTex.needsUpdate = true;
      env.debug.clouds = { clouds: cmap.clouds, puffs: cmap.puffs, cover: +cmap.cover.toFixed(3) };
    }
    mark('noise');
    const soilCanvas = paintSoil(noiseData, subRng());
    const coverCanvas = paintCover(noiseData, subRng());
    const soilData = canvasToData(soilCanvas), coverData = canvasToData(coverCanvas);
    const soilTex = dataTex(soilData, 512, 512, true, maxAniso);
    const coverTex = dataTex(coverData, 512, 512, true, maxAniso);
    const gnData = new Uint8Array(512 * 512 * 4);
    heightToSlope(soilData, 512, gnData, 0, 3.0);
    heightToSlope(coverData, 512, gnData, 2, 2.2);
    const groundNTex = dataTex(gnData, 512, 512, false, maxAniso);
    const barkTex = dataTex(canvasToData(paintBark(subRng())), 256, 256, true, maxAniso);
    const ga = paintGrassAtlas(subRng());
    const grassTex = dataTex(canvasToData(ga.color, ga.alpha), 1024, 1024, true, maxAniso);
    grassTex.wrapS = grassTex.wrapT = THREE.ClampToEdgeWrapping;
    const lf = paintLeaves(subRng());
    const leafTex = dataTex(canvasToData(lf.color, lf.alpha), 512, 512, true, maxAniso);
    leafTex.wrapS = leafTex.wrapT = THREE.ClampToEdgeWrapping;
    mark('textures');

    /* ---------------- trail distance field ---------------- */
    // trailDist[j*res+i] = distance (m) from texel centre to the path, capped at 4 m.
    const TR = CFG.trailRes, TH = CFG.trailHalf, TTX = (2 * TH) / TR;
    const trailDist = new Float32Array(TR * TR).fill(4);
    {
      const p = new V3(), R = 2.2, rT = Math.ceil(R / TTX);
      for (let s = 0; s < G.path.length; s += 0.09) {
        G.path.pointAt(s, p);
        const ci = Math.floor((p.x + TH) / TTX), cj = Math.floor((p.z + TH) / TTX);
        for (let j = Math.max(0, cj - rT); j <= Math.min(TR - 1, cj + rT); j++) {
          const z = -TH + (j + 0.5) * TTX, dz = z - p.z;
          for (let i = Math.max(0, ci - rT); i <= Math.min(TR - 1, ci + rT); i++) {
            const x = -TH + (i + 0.5) * TTX, d = Math.sqrt((x - p.x) * (x - p.x) + dz * dz);
            const k = j * TR + i;
            if (d < trailDist[k]) trailDist[k] = d;
          }
        }
      }
    }
    const trailBytes = new Uint8Array(TR * TR);
    for (let k = 0; k < TR * TR; k++) trailBytes[k] = Math.round((Math.min(4, trailDist[k]) / 4) * 255);
    const trailTex = dataTex(trailBytes, TR, TR, false, 4, R8);
    trailTex.wrapS = trailTex.wrapT = THREE.ClampToEdgeWrapping;
    function trailDistAt(x, z) {
      const fi = (x + TH) / TTX - 0.5, fj = (z + TH) / TTX - 0.5;
      const i = Math.floor(fi), j = Math.floor(fj);
      if (i < 0 || j < 0 || i >= TR - 1 || j >= TR - 1) return 4;
      const fx = fi - i, fz = fj - j, k = j * TR + i;
      return (trailDist[k] * (1 - fx) + trailDist[k + 1] * fx) * (1 - fz) + (trailDist[k + TR] * (1 - fx) + trailDist[k + TR + 1] * fx) * fz;
    }
    // coarse path-distance grid (2 m) for grass density
    const PG = 2, PH = 112, PN = (2 * PH) / PG + 1;
    const pathGrid = new Float32Array(PN * PN);
    for (let j = 0; j < PN; j++) for (let i = 0; i < PN; i++) pathGrid[j * PN + i] = G.path.distance(-PH + i * PG, -PH + j * PG);
    function pathDistAt(x, z) {
      const fi = (x + PH) / PG, fj = (z + PH) / PG;
      const i = Math.floor(fi), j = Math.floor(fj);
      if (i < 0 || j < 0 || i >= PN - 1 || j >= PN - 1) return G.path.distance(x, z);
      const fx = fi - i, fz = fj - j, k = j * PN + i;
      return (pathGrid[k] * (1 - fx) + pathGrid[k + 1] * fx) * (1 - fz) + (pathGrid[k + PN] * (1 - fx) + pathGrid[k + PN + 1] * fx) * fz;
    }
    mark('trail');

    // Ground macro masks, identical to the terrain shader (so grass follows bare patches/tints).
    const _nA = [0, 0, 0, 0], _nB = [0, 0, 0, 0], _nC = [0, 0, 0, 0], _nM = [0, 0, 0, 0], _nS = [0, 0, 0, 0];
    const BARE_LO = 0.64, BARE_HI = 0.8;
    function groundMasks(x, z, out) {
      sampleNoise(noiseData, x / 181, z / 181, _nA);
      sampleNoise(noiseData, x / 53 + 0.31, z / 53 + 0.67, _nB);
      sampleNoise(noiseData, x / 13.7 + 0.13, z / 13.7 + 0.41, _nC);
      out.bare = U.smoothstep(BARE_LO, BARE_HI, _nB[0] * 0.6 + _nA[1] * 0.4 + (_nC[2] - 0.5) * 0.12);
      out.tint = U.smoothstep(0.32, 0.68, _nA[0]);
      out.bright = 0.8 + 0.4 * _nB[1];
      out.clump = _nC[3];
      // mid-scale patchwork (same formulas as the terrain shader): bleached sparse stretches, denser
      // deeper-gold stands, bushy patches
      sampleNoise(noiseData, x / 460 + 0.53, z / 460 + 0.19, _nM);
      sampleNoise(noiseData, x / 1300 + 0.11, z / 1300 + 0.77, _nS);
      out.pale = U.smoothstep(0.55, 0.8, _nM[1]);
      out.dense = U.smoothstep(0.55, 0.78, _nM[2] * 0.6 + _nM[0] * 0.4);
      out.scrub = U.smoothstep(0.58, 0.8, _nS[0] * 0.7 + _nM[3] * 0.3);
      return out;
    }

    /* ---------------- sky, sun, hemisphere, IBL ---------------- */
    // Cloud uniforms (shared by reference between the sky and the ground materials' cloud shadows).
    const CU = {
      cuNoise: { value: noiseTex },
      cuOff: { value: new THREE.Vector2() },
      cuOffD: { value: new THREE.Vector2() },
      cuThr: { value: CFG.clouds.cover },
      cuSun: { value: new V3() },
      cuSky: { value: new V3() },
      cuGnd: { value: new V3() },
      ciO1: { value: new THREE.Vector4() },
      ciO2: { value: new THREE.Vector4() },
      ciAmt: { value: CFG.clouds.cirrus },
      cuVol: { value: volTex },
      cuMap: { value: cloudMapTex },
    };
    function patchSky(sky, clouds) {
      const m = sky.material;
      m.uniforms.skyGain = { value: 1 };
      if (clouds) Object.assign(m.uniforms, CU);
      const tgt = 'gl_FragColor = vec4( retColor, 1.0 );';
      if (m.fragmentShader.indexOf(tgt) < 0) console.warn('environment.js: Sky shader changed; skyGain ignored');
      const D = CFG.dust, f3 = (a) => a.map((v) => v.toFixed(3)).join(', ');
      m.fragmentShader = 'uniform float skyGain;\n' + (clouds ? CLOUD_PARS() + SKY_CLOUDS : '') + m.fragmentShader.replace(tgt,
        `retColor *= mix( vec3( 1.0 ), vec3( ${f3(D.color)} ), ${D.k.toFixed(3)} * exp( - max( direction.y, 0.0 ) / ${D.h.toFixed(3)} ) );\n` +
        `retColor *= mix( vec3( 1.0 ), vec3( ${f3(D.color2)} ), ${D.k2.toFixed(3)} * exp( - max( direction.y, 0.0 ) / ${D.h2.toFixed(3)} ) );\n` +
        'retColor *= skyGain;\n' +
        (clouds ? `{
  vec4 ci = cuCirrus( cameraPosition, direction, vSunDirection, retColor );
  retColor = mix( retColor, ci.rgb, ci.a );
  vec4 cu = cuCumulus( cameraPosition, direction, vSunDirection, retColor );
  retColor = mix( retColor, cu.rgb, cu.a );
}
` : '') +
        'gl_FragColor = vec4( retColor, 1.0 );');
      for (const k of ['turbidity', 'rayleigh', 'mieCoefficient', 'mieDirectionalG']) m.uniforms[k].value = CFG.sky[k];
      return sky;
    }
    const sky = patchSky(new G.Sky(), CLOUDS);
    sky.scale.setScalar(9000);
    sky.frustumCulled = false;
    sky.renderOrder = 1000;   // draw after opaque geometry so early-z skips hidden sky pixels
    sky.name = 'sky';
    scene.add(sky);

    const envScene = new THREE.Scene();
    const skyEnv = patchSky(new G.Sky(), false);
    skyEnv.scale.setScalar(1500);
    envScene.add(skyEnv);
    const groundEnvMat = new THREE.MeshBasicMaterial({ color: 0x404040 });
    const groundEnv = new THREE.Mesh(new THREE.CircleGeometry(900, 48).rotateX(-Math.PI / 2), groundEnvMat);
    groundEnv.position.y = -30;
    envScene.add(groundEnv);
    let pmrem = new THREE.PMREMGenerator(renderer);
    let envRT = null;

    const sun = new THREE.DirectionalLight(0xffffff, 3);
    sun.name = 'sun';
    sun.castShadow = true;
    sun.shadow.mapSize.set(CFG.shadowMapSize, CFG.shadowMapSize);
    {
      const c = sun.shadow.camera, h = CFG.shadowHalf;
      c.left = -h; c.right = h; c.top = h; c.bottom = -h;
      c.near = 1; c.far = CFG.shadowDist * 2;
      c.updateProjectionMatrix();
    }
    // Depth range is 2*shadowDist (~140 m): bias 7e-5 ~ 1 cm; normal offset handles grazing terrain.
    sun.shadow.bias = -0.00007;
    sun.shadow.normalBias = 0.022;
    scene.add(sun);
    scene.add(sun.target);

    const hemi = new THREE.HemisphereLight(0x9fb4d0, 0x7a5a3a, CFG.hemiIntensity);
    hemi.name = 'hemi';
    scene.add(hemi);

    scene.fog = new THREE.FogExp2(0xd0c4b0, CFG.hazeDensity);

    const sunDir = new V3();
    let sunEl = CFG.sunElevation, sunAz = CFG.sunAzimuth;
    let envDirty = true, farDirty = true, lastRefresh = -1e9, clock = 0;
    const tmp3 = [0, 0, 0], tmp3b = [0, 0, 0];

    function skyIrradiance(sd) {
      // cosine-weighted hemisphere integral of the sky radiance (E = pi * weighted mean L)
      const out = [0, 0, 0], d = new V3();
      let wsum = 0;
      for (let i = 0; i < 8; i++) {
        const el = ((i + 0.5) / 8) * (Math.PI / 2);
        for (let j = 0; j < 24; j++) {
          const az = (j / 24) * Math.PI * 2;
          d.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
          skyRadiance(d, sd, CFG.sky, tmp3);
          const w = Math.sin(el) * Math.cos(el);
          for (let c = 0; c < 3; c++) out[c] += tmp3[c] * w;
          wsum += w;
        }
      }
      for (let c = 0; c < 3; c++) out[c] = (out[c] / wsum) * Math.PI;
      return out;
    }

    const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    function exposureFor(Es) {
      // Partial auto-exposure (like a photographer): scene brightness ~ sky fill + sun on a mix of
      // horizontal (ground) and vertical (grass, giraffe) surfaces; compensate 70 % of the change.
      const e = sunEl * DEG;
      const sunL = sun.intensity * lum(sun.color.toArray());
      const B = lum(Es) * CFG.envGain + sunL * (0.35 * Math.sin(e) + 0.416 * Math.cos(e));
      return CFG.exposure * Math.pow(Math.max(B, 0.05), -0.7);
    }

    function applySun() {
      const el = sunEl * DEG, az = sunAz * DEG;
      sunDir.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)).normalize();
      SU.envSunDir.value.copy(sunDir);
      SU.envSunH.value.set(Math.sin(az), Math.cos(az));
      for (const s of [sky, skyEnv]) s.material.uniforms.sunPosition.value.copy(sunDir);
      sky.material.uniforms.skyGain.value = CFG.skyGain;
      skyEnv.material.uniforms.skyGain.value = CFG.envGain;

      // sun colour & intensity from atmospheric transmittance
      sunTransmittance(sunEl, tmp3);
      const mx = Math.max(tmp3[0], tmp3[1], tmp3[2]);
      sun.color.setRGB(tmp3[0] / mx, tmp3[1] / mx, tmp3[2] / mx);
      sun.intensity = CFG.sunK * mx * U.smoothstep(-1, 3, sunEl);

      // haze table: sky radiance just above the horizon vs. azimuth difference to the sun
      const e0 = CFG.hazeElev * DEG, d = new V3(), avg = [0, 0, 0];
      for (let k = 0; k < 16; k++) {
        const a = az + (k / 15) * Math.PI;
        d.set(Math.cos(e0) * Math.sin(a), Math.sin(e0), Math.cos(e0) * Math.cos(a));
        skyRadiance(d, sunDir, CFG.sky, tmp3);
        SU.envHaze.value[k].set(tmp3[0] * CFG.skyGain, tmp3[1] * CFG.skyGain, tmp3[2] * CFG.skyGain);
        const w = k === 0 || k === 15 ? 0.5 : 1;
        for (let c = 0; c < 3; c++) avg[c] += (tmp3[c] * CFG.skyGain * w) / 15;
      }
      // hemisphere fill: sky colour from irradiance, ground = sunlit soil bounce
      const Es = skyIrradiance(sunDir);
      const expo = exposureFor(Es);
      renderer.toneMappingExposure = expo;
      acesDisplay(avg, expo, tmp3b);
      scene.fog.color.setRGB(tmp3b[0], tmp3b[1], tmp3b[2], THREE.SRGBColorSpace);

      const ms = Math.max(Es[0], Es[1], Es[2]) || 1;
      hemi.color.setRGB(Es[0] / ms, Es[1] / ms, Es[2] / ms);
      const Eg = CFG.groundAlbedo.map((a, c) => a * (sun.intensity * sun.color.toArray()[c] * Math.max(0, sunDir.y) + Es[c] * CFG.envGain));
      const mg = Math.max(Eg[0], Eg[1], Eg[2]) || 1;
      hemi.groundColor.setRGB(Eg[0] / mg, Eg[1] / mg, Eg[2] / mg);
      hemi.intensity = CFG.hemiIntensity * U.lerp(0.6, 1.0, U.smoothstep(3, 25, sunEl));
      // IBL ground disc radiance = albedo * irradiance / pi
      groundEnvMat.color.setRGB(Eg[0] / Math.PI, Eg[1] / Math.PI, Eg[2] / Math.PI);
      // cloud lighting in the visible sky's units: sunlit white surface, sky-dome fill, ground bounce
      {
        const sc = sun.color.toArray(), g = CFG.skyGain, k = CFG.clouds.sunGain / Math.PI;
        const sl = lum(sc), ds = 0.25 * U.smoothstep(6, 30, sunEl);   // clouds read whiter than the raw sun colour (diffuse skylight mixes in)
        CU.cuSun.value.set(sun.intensity * k * U.lerp(sc[0], sl, ds), sun.intensity * k * U.lerp(sc[1], sl, ds), sun.intensity * k * U.lerp(sc[2], sl, ds));
        CU.cuSky.value.set(Es[0] * g / Math.PI, Es[1] * g / Math.PI, Es[2] * g / Math.PI);
        const Gb = CFG.groundAlbedo.map((a, c) => (a * (sun.intensity * sc[c] * Math.max(0, sunDir.y) + Es[c] * g)) / Math.PI);
        CU.cuGnd.value.set(Gb[0], Gb[1], Gb[2]);
      }
      env.debug.Es = Es; env.debug.Eg = Eg; env.debug.hazeAvg = avg;
      envDirty = true; farDirty = true;
    }

    function regenEnv() {
      const rt = pmrem.fromScene(envScene, 0, 0.1, 3000);
      if (envRT) envRT.dispose();
      envRT = rt;
      scene.environment = rt.texture;
      envDirty = false;
    }

    /* ---------------- materials ---------------- */
    const ENV_DEFS = `#define ENV_FAR_HALF ${CFG.farHalf.toFixed(1)}\n#define ENV_TRAIL_HALF ${CFG.trailHalf.toFixed(1)}\n`;
    const terrainMat = patchMaterial(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 }), {
      key: 'terrain', farShadow: true, defines: ENV_DEFS,
      uniforms: { tSoil: { value: soilTex }, tCover: { value: coverTex }, tGroundN: { value: groundNTex }, envNoise: { value: noiseTex }, envTrail: { value: trailTex } },
      fsPars: 'uniform sampler2D tSoil;\nuniform sampler2D tCover;\nuniform sampler2D tGroundN;\nuniform sampler2D envNoise;\nuniform sampler2D envTrail;\n',
      albedo: `
vec2 envWp = vEnvW.xz;
vec4 envNA = texture2D( envNoise, envWp * ( 1.0 / 181.0 ) );
vec4 envNB = texture2D( envNoise, envWp * ( 1.0 / 53.0 ) + vec2( 0.31, 0.67 ) );
vec4 envNC = texture2D( envNoise, envWp * ( 1.0 / 13.7 ) + vec2( 0.13, 0.41 ) );
vec2 envUvA = envWp * ( 1.0 / 3.3 );
vec2 envUvB = mat2( 0.8, 0.6, -0.6, 0.8 ) * envWp * ( 1.0 / 5.1 ) + vec2( 0.37, 0.21 );
vec3 envCover = mix( texture2D( tCover, envUvA ).rgb, texture2D( tCover, envUvB ).rgb, smoothstep( 0.25, 0.75, envNC.r ) );
vec3 envSoil = mix( texture2D( tSoil, envUvA * 0.77 ).rgb, texture2D( tSoil, envUvB * 1.13 ).rgb, smoothstep( 0.3, 0.7, envNC.g ) );
envCover *= mix( vec3( 1.05, 0.97, 0.84 ), vec3( 0.9, 0.93, 0.84 ), smoothstep( 0.32, 0.68, envNA.r ) );
envCover *= 0.80 + 0.40 * envNB.g;
envSoil *= 0.88 + 0.24 * envNB.a;
float envBare = smoothstep( ${BARE_LO.toFixed(3)}, ${BARE_HI.toFixed(3)}, envNB.r * 0.6 + envNA.g * 0.4 + ( envNC.b - 0.5 ) * 0.12 );
float envTrailW = 0.0, envVerge = 0.0;
vec2 envTuv = envWp * ( 0.5 / ENV_TRAIL_HALF ) + 0.5;
if ( envTuv.x > 0.0 && envTuv.x < 1.0 && envTuv.y > 0.0 && envTuv.y < 1.0 ) {
  float envTd = texture2D( envTrail, envTuv ).r * 4.0 + ( envNC.a - 0.5 ) * 0.45 + ( texture2D( envNoise, envWp * 0.31 ).g - 0.5 ) * 0.3;
  // worn track fades in and out along its length (grass encroaches in places)
  float envWear = mix( 0.4, 1.0, smoothstep( 0.3, 0.62, texture2D( envNoise, envWp * ( 1.0 / 40.0 ) ).r ) );
  envTrailW = ( 1.0 - smoothstep( 0.3, 0.74, envTd ) ) * envWear;
  envVerge = ( 1.0 - smoothstep( 0.6, 1.5, envTd ) ) * envWear;
}
vec3 envAlb = mix( envCover, mix( envCover, envSoil, 0.8 ), envBare * 0.75 );
// Toward and beyond the edge of the 3D grass field the ground must read as grass seen from afar:
// more saturated straw, darker looking toward the sun (shaded blade sides), brighter down-sun.
{
  float envFarG = smoothstep( ${(CFG.grassR - 45).toFixed(1)}, ${(CFG.grassR + 5).toFixed(1)}, length( envWp ) );
  vec2 envVd = vEnvW.xz - cameraPosition.xz;
  float envVS = dot( envVd / max( length( envVd ), 1e-3 ), envSunH );
  float envBr = mix( 1.1, 0.86, smoothstep( -0.7, 0.9, envVS ) );
  envAlb = mix( envAlb, envAlb * vec3( 0.96, 0.9, 0.66 ) * envBr, envFarG * ( 1.0 - 0.6 * envBare ) );
  // hill-scale mottling far out: olive scrub-covered and paler sun-cured stretches (~200 m features)
  // Hill-scale cover: bush-covered patches (denser upslope; the far tree groves grow in them, see
  // bushMask()) and paler sun-cured stretches.
  vec4 envND = texture2D( envNoise, envWp * ( 1.0 / 900.0 ) + vec2( 0.71, 0.23 ) );
  vec4 envNE = texture2D( envNoise, envWp * ( 1.0 / 310.0 ) + vec2( 0.29, 0.83 ) );
  float envFar2 = smoothstep( 120.0, 380.0, length( envWp ) );
  float envBush = smoothstep( 0.46, 0.7, envND.r * 0.65 + envNE.g * 0.35 ) * ( 0.5 + 0.5 * smoothstep( 3.0, 14.0, vEnvW.y ) );
  vec3 envHill = mix( vec3( 1.0 ), vec3( 1.1, 1.06, 0.98 ), smoothstep( 0.55, 0.8, envNE.r ) );
  envHill = mix( envHill, vec3( 0.42, 0.45, 0.32 ), envBush * 0.9 );
  envAlb *= mix( vec3( 1.0 ), envHill, envFar2 );
  // Unresolved bushes beyond the grass field: one candidate per 9 m cell (denser in bush cover), a dark
  // canopy disc plus its sun-cast shadow; filtered to the cell's mean darkening once it drops below
  // ~a pixel, so it never shimmers, and also once it would be wider than ~4 pixels (telephoto, hill faces):
  // a resolved flat disc reads as a spot on the ground, not as a bush.
  {
    float envBf = smoothstep( 100.0, 170.0, length( envWp ) );
    float envFw = max( length( fwidth( envWp ) ), 1e-3 );   // outside the branch: derivatives need uniform flow
    float envFx = max( min( length( dFdx( envWp ) ), length( dFdy( envWp ) ) ), 1e-3 );   // pixel size across the view
    if ( envBf > 0.0 ) {
      vec2 envCq = envWp * ( 1.0 / 9.0 ), envCi = floor( envCq );
      // sine-free cell hash (fract(sin(x) * 43758) loses precision / turns periodic for the large arguments
      // of cells kilometres out on some GPUs)
      vec3 envHs = fract( envCi.xyx * vec3( 0.1031, 0.1030, 0.0973 ) );
      envHs += dot( envHs, envHs.yxz + 33.33 );
      envHs = fract( ( envHs.xxy + envHs.yzz ) * envHs.zyx );
      float envProb = 0.1 + 0.6 * envBush;
      float envR = 0.7 + 1.5 * envHs.z;
      vec2 envD = ( envCq - envCi - 0.2 - 0.6 * envHs.xy ) * 9.0;
      float envSl = min( ( 0.6 + envR ) / max( envSunDir.y, 0.12 ), 9.0 ) * 0.5;   // shadow reaches downsun
      vec2 envSd = envD + vec2( envSunH.x, envSunH.y ) * envSl;
      float envDot = 1.0 - smoothstep( envR - envFw, envR + envFw, length( envD ) );
      float envShd = ( 1.0 - smoothstep( envR - envFw, envR + envFw * 1.5 + 0.5, length( vec2( dot( envSd, envSunH ) / ( 1.0 + envSl / envR ), dot( envSd, vec2( -envSunH.y, envSunH.x ) ) ) ) ) ) * ( 1.0 - envDot );
      float envOn = step( envHs.x * 0.37 + envHs.y * 0.63, envProb );
      float envMean = envProb * 3.14159 * 1.45 * 1.45 / 81.0;
      float envLod = max( smoothstep( 0.8, 2.5, envFw ), smoothstep( 3.0, 6.0, 2.9 / envFx ) );
      float envK = mix( envOn * ( envDot * 0.68 + envShd * 0.4 ), envMean * ( 0.68 + 0.4 * ( 1.0 + envSl / 1.45 ) * 0.5 ), envLod );
      envAlb *= 1.0 - envK * envBf * ( 1.0 - envBare * 0.5 );
    }
  }
  // Seen steeply from above, the unresolved fine grass between the 3D tufts hides much of the soil.
  vec3 envVn = normalize( vEnvW - cameraPosition );
  float envTop = smoothstep( 0.25, 0.85, -envVn.y ) * ( 1.0 - envBare * 0.7 ) * ( 1.0 - envFarG );
  envAlb = mix( envAlb, vec3( 0.40, 0.31, 0.16 ) * ( 0.85 + 0.3 * envNB.g ), envTop * 0.45 );
}
// Mid-scale patchwork (tens to hundreds of metres; groundMasks() mirrors it for grass and shrubs):
// bleached sparse stretches, denser deeper-gold stands, and bushy patches that read as olive-brown
// stipple from a distance.
{
  vec4 envNM = texture2D( envNoise, envWp * ( 1.0 / 460.0 ) + vec2( 0.53, 0.19 ) );
  vec4 envNS = texture2D( envNoise, envWp * ( 1.0 / 1300.0 ) + vec2( 0.11, 0.77 ) );
  float envPale = smoothstep( 0.55, 0.8, envNM.g );
  float envDense = smoothstep( 0.55, 0.78, envNM.b * 0.6 + envNM.r * 0.4 );
  float envScrub = smoothstep( 0.58, 0.8, envNS.r * 0.7 + envNM.a * 0.3 );
  vec3 envT = mix( vec3( 1.0 ), vec3( 1.12, 1.07, 0.98 ), envPale * 0.8 );
  envT = mix( envT, vec3( 0.84, 0.74, 0.54 ), envDense * 0.75 );
  float envStip = smoothstep( 0.42, 0.72, texture2D( envNoise, envWp * ( 1.0 / 19.0 ) + vec2( 0.7, 0.2 ) ).a );
  float envDc = length( vEnvW.xz - cameraPosition.xz );
  envT = mix( envT, mix( vec3( 0.86, 0.8, 0.62 ), vec3( 0.46, 0.45, 0.3 ), envStip ), envScrub * 0.8 * smoothstep( 30.0, 90.0, envDc ) );
  envAlb *= envT;
}
envAlb = mix( envAlb, mix( envAlb, envSoil, 0.45 ) * 0.93, envVerge * 0.5 );
envAlb = mix( envAlb, envSoil * vec3( 1.02, 0.95, 0.9 ), envTrailW );
diffuseColor.rgb *= envAlb;
`,
      normalMod: `
{
  vec3 envWN = inverseTransformDirection( normal, viewMatrix );
  vec2 envBc = texture2D( tGroundN, envUvA ).ba * 2.0 - 1.0;
  vec2 envBs = texture2D( tGroundN, envUvA * 0.77 ).rg * 2.0 - 1.0;
  vec2 envBb = mix( envBc, envBs, max( envBare * 0.85, envTrailW ) );
  envWN = normalize( envWN + vec3( envBb.x, 0.0, envBb.y ) * 0.55 );
  normal = normalize( ( viewMatrix * vec4( envWN, 0.0 ) ).xyz );
}
`,
    });

    const grassMat = patchMaterial(new THREE.MeshStandardMaterial({
      map: grassTex, alphaTest: 0.42, side: THREE.DoubleSide, roughness: 0.88, metalness: 0,
    }), {
      key: 'grass', farShadow: true, noFlip: true, defines: ENV_DEFS, translucency: 1.7, transPow: 2.2, transMask: 'vEnvH * vEnvH',
      vsPars: 'varying float vEnvH;\n', fsPars: 'varying float vEnvH;\n',
      vsUv: `
vEnvH = uv.y;
#ifdef USE_INSTANCING
{
  vec2 ip = vec2( instanceMatrix[3].x, instanceMatrix[3].z );
  float hs = fract( sin( dot( ip, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
  vec2 tile = vec2( floor( hs * 2.0 ), floor( fract( hs * 7.31 ) * 2.0 ) );
  vMapUv = ( tile + uv * vec2( 0.97, 0.985 ) + vec2( 0.015, 0.005 ) ) * 0.5;
}
#endif
`,
      wind: `
#ifdef USE_INSTANCING
{
  vec2 envBase = vec2( instanceMatrix[3].x, instanceMatrix[3].z );
  float envHt = length( instanceMatrix[1].xyz );
  float envG = sin( dot( envBase, vec2( 0.093, 0.061 ) ) - envTime * 1.15 ) * 0.5 + 0.5;
  float envS = sin( envTime * 2.3 + envBase.x * 0.71 + envBase.y * 0.53 ) * 0.6 + sin( envTime * 3.7 + envBase.x * 1.31 - envBase.y * 0.7 ) * 0.4;
  float envAmp = 0.06 + 0.16 * envG * envG + envS * 0.045;
  float envHh = uv.y * uv.y;
  envWp.xz += envWind * ( envAmp * envHh * envHt );
  envWp.y -= envAmp * envAmp * envHh * envHt * 0.6;
}
#endif
`,
      afterColor: 'diffuseColor.rgb *= mix( 0.5, 1.06, smoothstep( 0.0, 0.9, vEnvH ) );\n',
      // Thin vertical blades: the faces we see point toward us, so shade with a normal leaning to the
      // viewer (lit when the sun is behind us, dark + translucent when looking into the sun).
      normalMod: `
{
  vec3 envVh = cameraPosition - vEnvW; envVh.y = 0.0;
  envVh /= max( length( envVh ), 1e-4 );
  vec3 envGN = normalize( vec3( 0.0, 0.7, 0.0 ) + envVh * 0.26 + vec3( envSunH.x, 0.0, envSunH.y ) * 0.2 );
  normal = normalize( ( viewMatrix * vec4( envGN, 0.0 ) ).xyz );
}
`,
    });

    const leafMat = patchMaterial(new THREE.MeshStandardMaterial({
      map: leafTex, alphaTest: 0.5, side: THREE.DoubleSide, vertexColors: true, roughness: 0.82, metalness: 0,
    }), {
      key: 'leaf', noFlip: true, translucency: 0.7,
      wind: `
{
  float envPh = envWp.x * 0.37 + envWp.z * 0.29;
  float envA = sin( envTime * 1.6 + envPh ) * 0.022 + sin( envTime * 2.9 + envPh * 2.1 ) * 0.01 + 0.012;
  envWp.xz += envWind * envA;
}
`,
    });
    const barkMat = patchMaterial(new THREE.MeshStandardMaterial({ map: barkTex, vertexColors: true, roughness: 0.95, metalness: 0 }), { key: 'bark' });
    // distant foliage: matte (no sky sheen on dark canopies); world-space clump / gap mottling (two noise
    // lookups, mip-filtered: it averages out with distance instead of shimmering) so the lobes read as
    // foliage, not as smooth stones
    const farMat = patchMaterial(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 }), {
      key: 'far',
      uniforms: { envNoise: { value: noiseTex } },
      fsPars: 'uniform sampler2D envNoise;\n',
      afterColor: `
{
  float envFn = texture2D( envNoise, vEnvW.xz * 0.31 + vEnvW.y * 0.17 ).g * 0.6
              + texture2D( envNoise, vec2( vEnvW.x - vEnvW.z, vEnvW.y * 1.3 ) * 0.16 + 0.37 ).b * 0.4;
  diffuseColor.rgb *= 0.6 + 0.8 * smoothstep( 0.25, 0.75, envFn );
}
`,
      lightsEnd: 'reflectedLight.indirectSpecular *= 0.2;\nreflectedLight.directSpecular *= 0.3;\n',
    });
    // Rocks / termite mounds: triplanar world-space noise for mottling and micro-relief (no UVs needed).
    const propMat = patchMaterial(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 }), {
      key: 'prop',
      uniforms: { envNoise: { value: noiseTex } },
      fsPars: `uniform sampler2D envNoise;
vec4 envTri( vec3 p, vec3 w ) {
  return texture2D( envNoise, p.zy ) * w.x + texture2D( envNoise, p.xz ) * w.y + texture2D( envNoise, p.xy ) * w.z;
}
`,
      afterColor: `
vec3 envPn = normalize( inverseTransformDirection( vNormal, viewMatrix ) );
vec3 envPw = pow( abs( envPn ), vec3( 4.0 ) ); envPw /= dot( envPw, vec3( 1.0 ) );
vec4 envPa = envTri( vEnvW * 0.55, envPw );
vec4 envPb = envTri( vEnvW * 2.9 + 0.37, envPw );
diffuseColor.rgb *= ( 0.8 + 0.4 * envPa.b ) * ( 0.9 + 0.2 * envPb.a );
`,
      normalMod: `
{
  vec3 envPt = ( envTri( vEnvW * 4.7 + 0.11, envPw ).rgb - 0.5 ) * 0.9 + ( envPb.rgb - 0.5 ) * 0.5;
  vec3 envPv = ( viewMatrix * vec4( envPt, 0.0 ) ).xyz;
  normal = normalize( normal + ( envPv - dot( envPv, normal ) * normal ) );
}
`,
    });
    mark('materials');

    /* ---------------- terrain ---------------- */
    function terrainNormalE(x, z, e, out) {
      const hx = G.terrainHeight(x + e, z) - G.terrainHeight(x - e, z);
      const hz = G.terrainHeight(x, z + e) - G.terrainHeight(x, z - e);
      return out.set(-hx, 2 * e, -hz).normalize();
    }
    const terrainGroup = new THREE.Group();
    terrainGroup.name = 'terrain';
    let terrainTris = 0;
    {
      // dense central patch, 1 m spacing
      const half = CFG.denseHalf, n = half * 2 + 1;
      const pos = new Float32Array(n * n * 3), nrm = new Float32Array(n * n * 3), nv = new V3();
      for (let j = 0; j < n; j++) {
        const z = -half + j;
        for (let i = 0; i < n; i++) {
          const x = -half + i, o = (j * n + i) * 3;
          pos[o] = x; pos[o + 1] = G.terrainHeight(x, z); pos[o + 2] = z;
          terrainNormalE(x, z, 0.5, nv);
          nrm[o] = nv.x; nrm[o + 1] = nv.y; nrm[o + 2] = nv.z;
        }
      }
      const idx = new Uint32Array((n - 1) * (n - 1) * 6);
      let q = 0;
      for (let j = 0; j < n - 1; j++) {
        for (let i = 0; i < n - 1; i++) {
          const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
          // alternate the diagonal to avoid directional artefacts; both CCW seen from +Y
          if ((i + j) & 1) { idx[q++] = a; idx[q++] = c; idx[q++] = b; idx[q++] = b; idx[q++] = c; idx[q++] = d; }
          else { idx[q++] = a; idx[q++] = c; idx[q++] = d; idx[q++] = a; idx[q++] = d; idx[q++] = b; }
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, terrainMat);
      m.receiveShadow = true;
      m.name = 'terrainDense';
      terrainGroup.add(m);
      terrainTris += idx.length / 3;
    }
    {
      // coarse polar ring out to the horizon (overlaps the dense patch, sunk 0.08 m beneath it: no z-fighting,
      // and only a sub-centimetre-visible step where it emerges at the patch edge)
      const S = 360, radii = [];
      for (let r = CFG.denseHalf - 12; r < CFG.outerR; r = Math.max(r * 1.045, r + 3)) radii.push(r);
      radii.push(CFG.outerR, 2400, 3600, CFG.skirtR);
      const nr = radii.length;
      const pos = new Float32Array(nr * S * 3), nrm = new Float32Array(nr * S * 3), nv = new V3();
      for (let k = 0; k < nr; k++) {
        const r = radii[k], e = Math.max(0.5, r * 0.03);
        for (let j = 0; j < S; j++) {
          const th = (j / S) * Math.PI * 2, x = r * Math.cos(th), z = r * Math.sin(th);
          const inside = Math.abs(x) < CFG.denseHalf - 0.5 && Math.abs(z) < CFG.denseHalf - 0.5;
          const o = (k * S + j) * 3;
          pos[o] = x; pos[o + 1] = G.terrainHeight(x, z) - (inside ? 0.08 : 0); pos[o + 2] = z;
          terrainNormalE(x, z, e, nv);
          nrm[o] = nv.x; nrm[o + 1] = nv.y; nrm[o + 2] = nv.z;
        }
      }
      const idx = new Uint32Array((nr - 1) * S * 6);
      let q = 0;
      for (let k = 0; k < nr - 1; k++) {
        for (let j = 0; j < S; j++) {
          const j1 = (j + 1) % S;
          const a = k * S + j, b = k * S + j1, c = (k + 1) * S + j, d = (k + 1) * S + j1;
          // theta increases from +X toward +Z, r outward: (a, b, c) is CCW seen from +Y
          idx[q++] = a; idx[q++] = b; idx[q++] = c; idx[q++] = b; idx[q++] = d; idx[q++] = c;
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, terrainMat);
      m.receiveShadow = true;
      m.name = 'terrainOuter';
      terrainGroup.add(m);
      terrainTris += idx.length / 3;
    }
    scene.add(terrainGroup);
    mark('terrain');

    /* ---------------- placement bookkeeping ---------------- */
    const blobs = [];        // shadow casters for the baked far-shadow map: {x, y, z, gy, r, o[, t = vertical half-extent]}
    const exclusions = [];   // grass-free circles: {x, z, r}
    const placed = [];       // footprints of trees / rocks / mounds / bushes: {x, z, r}
    function freeAt(x, z, r) {
      for (const p of placed) if ((p.x - x) ** 2 + (p.z - z) ** 2 < (p.r + r) ** 2) return false;
      return true;
    }

    /* ---------------- acacia trees ---------------- */
    // Trees/bushes near the walk (r < SHADOW_R) can throw shadows into the focus-following shadow box;
    // farther ones go into separate meshes that skip the shadow pass (their ground shadows are baked).
    const SHADOW_R = 105;
    const woodNear = new Builder(true), leafNear = new Builder(true), woodFar = new Builder(true), leafFar = new Builder(true);
    let woodB = woodNear, leafB = leafNear;
    const pickBuilders = (x, z) => { const near = Math.hypot(x, z) < SHADOW_R; woodB = near ? woodNear : woodFar; leafB = near ? leafNear : leafFar; };
    function addCard(B, c, nrmC, size, rng, normalFn, colorFn) {
      const a = new V3(rng() - 0.5, rng() - 0.5, rng() - 0.5).cross(nrmC);
      if (a.lengthSq() < 1e-6) a.set(1, 0, 0).cross(nrmC);
      a.normalize();
      const b = new V3().crossVectors(nrmC, a);
      const hs = size / 2, base = B.vcount();
      const corners = [[-1, -1, 0, 0], [1, -1, 1, 0], [1, 1, 1, 1], [-1, 1, 0, 1]];
      const p = new V3(), nn = new V3();
      for (const k of corners) {
        p.copy(c).addScaledVector(a, k[0] * hs).addScaledVector(b, k[1] * hs);
        normalFn(p, nn);
        const col = colorFn(p);
        B.p.push(p.x, p.y, p.z); B.n.push(nn.x, nn.y, nn.z); B.uv.push(k[2], k[3]); B.c.push(col[0], col[1], col[2]);
      }
      B.i.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    function randTiltNormal(rng, minT, maxT) {
      const t = (minT + rng() * (maxT - minT)) * DEG, ph = rng() * Math.PI * 2;
      return new V3(Math.sin(t) * Math.cos(ph), Math.cos(t), Math.sin(t) * Math.sin(ph));
    }

    /** Acacia from swept tubes + leaf cards. lite = mid-distance tree (230-650 m): coarser tubes, fewer and
     *  larger foliage clumps / cards, flat footprint shadows (same look as the near trees, ~1/6 the triangles). */
    function genAcacia(rng, bx, bz, H, W, lite) {
      const by = G.terrainHeight(bx, bz);
      const O = new V3(bx, by, bz);
      const ct = 1.1 + rng() * 0.7;              // canopy thickness
      const Hc = H - ct;                         // canopy underside height
      const hf = 0.9 + rng() * 1.2;              // fork height
      const r0 = 0.1 + 0.022 * H + rng() * 0.04; // trunk radius
      const lean = rng() * 0.4, leanA = rng() * Math.PI * 2;
      const tint = [0.94 + rng() * 0.12, 0.96 + rng() * 0.08, 0.9 + rng() * 0.12];
      const canopyY = (rho) => by + H - 0.4 - 0.32 * Math.pow(rho / W, 2.5) - rng() * 0.15;
      const woodCol = (p) => { const k = 1.25 - 0.5 * U.smoothstep(by + Hc - 1.2, by + H, p.y); return [k, k * 0.98, k * 0.95]; };
      // trunk with root flare
      const F = new V3(bx + Math.cos(leanA) * lean, by + hf, bz + Math.sin(leanA) * lean);
      const tp = [], tr = [];
      const NTk = lite ? 3 : 6;
      for (let k = 0; k <= NTk; k++) {
        const t = k / NTk;
        const p = new V3().lerpVectors(new V3(bx, by - 0.35, bz), F, t);
        if (k > 0 && k < NTk) { p.x += (rng() - 0.5) * 0.08; p.z += (rng() - 0.5) * 0.08; }
        tp.push(p); tr.push(r0 * (1.0 + 0.55 * (1 - U.smoothstep(0.0, 0.35, t))) * (1 - 0.1 * t));
      }
      sweepTube(woodB, tp, tr, lite ? 5 : 10, 1 / (2 * Math.PI * r0), woodCol);
      if (!lite) blobs.push({ x: bx, y: by + hf * 0.5, z: bz, gy: by, r: r0 * 1.2, o: 0.9 });
      const clumps = [];
      const K = 2 + Math.floor(rng() * 3);
      const a0 = rng() * Math.PI * 2;
      const P = new V3(), Pq = new V3();
      for (let k = 0; k < K; k++) {
        const az = a0 + (k * Math.PI * 2) / K + (rng() - 0.5) * 0.9;
        const dir = new V3(Math.cos(az), 0, Math.sin(az));
        const rho = W * (0.3 + rng() * 0.28);
        const yEnd = by + Hc - 0.1 + (rng() - 0.4) * 0.5;
        const P0 = F.clone().addScaledVector(dir, r0 * 0.3).add(new V3(0, -0.15, 0));
        const P3 = O.clone().addScaledVector(dir, rho); P3.y = yEnd;
        const P1 = P0.clone().addScaledVector(dir, rho * 0.1); P1.y = P0.y + (yEnd - P0.y) * 0.45;
        const P2 = O.clone().addScaledVector(dir, rho * 0.62); P2.y = yEnd - 0.35;
        const lp = [], lr = [];
        const rl0 = (r0 * 0.95) / Math.sqrt(K) * (0.9 + rng() * 0.25);
        const NL = lite ? 4 : 9;
        for (let i = 0; i <= NL; i++) {
          const t = i / NL;
          const p = bezier3(P0, P1, P2, P3, t, new V3());
          if (i > 0) { p.x += (rng() - 0.5) * 0.1; p.y += (rng() - 0.5) * 0.06; p.z += (rng() - 0.5) * 0.1; }
          lp.push(p); lr.push(rl0 * (1 - 0.55 * t));
        }
        sweepTube(woodB, lp, lr, lite ? 5 : 7, 1 / (2 * Math.PI * rl0), woodCol);
        if (!lite) blobs.push({ x: lp[5].x, y: lp[5].y, z: lp[5].z, gy: by, r: rl0 * 1.3, o: 0.8 });
        // secondary branches spreading into the canopy layer
        const nS = lite ? 1 + Math.floor(rng() * 2) : 2 + Math.floor(rng() * 3);
        for (let s = 0; s < nS; s++) {
          const t = 0.5 + (0.5 * (s + rng() * 0.8)) / nS;
          const it = Math.min(NL - 1, Math.round(t * NL));
          const S0 = lp[it].clone();
          const rs0 = lr[it] * 0.72;
          const az2 = az + (rng() - 0.5) * 1.9;
          const d2 = new V3(Math.cos(az2), 0, Math.sin(az2));
          const L2 = W * (0.28 + rng() * 0.38);
          const E = S0.clone().addScaledVector(d2, L2);
          // keep inside the canopy disc
          const hx = E.x - bx, hz = E.z - bz, hr = Math.hypot(hx, hz);
          if (hr > W * 0.95) { E.x = bx + (hx / hr) * W * 0.95; E.z = bz + (hz / hr) * W * 0.95; }
          const rhoE = Math.min(hr, W * 0.95);
          E.y = canopyY(rhoE) - 0.25;
          const C1 = S0.clone().addScaledVector(d2, L2 * 0.3); C1.y = S0.y + (E.y - S0.y) * 0.85;
          const sp = [], sr = [];
          const NS2 = lite ? 4 : 6;
          for (let i = 0; i <= NS2; i++) {
            const tt = i / NS2, u = 1 - tt;
            const p = new V3(u * u * S0.x + 2 * u * tt * C1.x + tt * tt * E.x, u * u * S0.y + 2 * u * tt * C1.y + tt * tt * E.y, u * u * S0.z + 2 * u * tt * C1.z + tt * tt * E.z);
            if (i > 0) { p.x += (rng() - 0.5) * 0.08; p.y += (rng() - 0.5) * 0.05; p.z += (rng() - 0.5) * 0.08; }
            sp.push(p); sr.push(Math.max(0.018, rs0 * (1 - 0.7 * tt)));
          }
          sweepTube(woodB, sp, sr, lite ? 3 : 5, 1 / (2 * Math.PI * Math.max(rs0, 0.03)), woodCol);
          clumps.push({ c: E.clone(), r: (0.9 + rng() * 0.5) * (lite ? 1.3 : 1), th: 0.4 + rng() * 0.2 });
          // tertiary twigs (horizontal, in the canopy layer) each ending in a foliage clump
          const nT = lite ? Math.floor(rng() * 2) : 2 + Math.floor(rng() * 3);
          for (let k3 = 0; k3 < nT; k3++) {
            const i3 = Math.min(sp.length - 2, 2 + Math.floor(rng() * 4));
            const T0 = sp[i3];
            const az3 = az2 + (rng() - 0.5) * 2.4;
            const L3 = 0.7 + rng() * 1.2;
            const E3 = new V3(T0.x + Math.cos(az3) * L3, 0, T0.z + Math.sin(az3) * L3);
            const h3 = Math.hypot(E3.x - bx, E3.z - bz);
            if (h3 > W) { E3.x = bx + ((E3.x - bx) / h3) * W; E3.z = bz + ((E3.z - bz) / h3) * W; }
            E3.y = Math.min(canopyY(Math.min(h3, W)) - 0.1, T0.y + 0.6);
            const M3 = new V3().lerpVectors(T0, E3, 0.5); M3.y += 0.12;
            sweepTube(woodB, [T0, M3, E3], [Math.max(0.016, sr[i3] * 0.7), 0.014, 0.008], 3, 4, woodCol);
            clumps.push({ c: E3.clone(), r: (0.75 + rng() * 0.45) * (lite ? 1.3 : 1), th: 0.35 + rng() * 0.2 });
            if (L3 > 1.2 && !lite) clumps.push({ c: M3.clone().setY(M3.y + 0.15), r: 0.6 + rng() * 0.3, th: 0.3 });
          }
        }
      }
      // fill gaps in the canopy disc so the top reads as one continuous flat umbrella
      const gap = lite ? 1.3 : 0.95;
      for (let k = 0; k < (lite ? 60 : 90); k++) {
        const rr = Math.sqrt(rng()) * W * 0.93, aa = rng() * Math.PI * 2;
        const x = bx + Math.cos(aa) * rr, z = bz + Math.sin(aa) * rr;
        let near = 1e9;
        for (const c of clumps) near = Math.min(near, (c.c.x - x) ** 2 + (c.c.z - z) ** 2);
        if (near > gap * gap) clumps.push({ c: new V3(x, canopyY(rr) - rng() * 0.25, z), r: (0.75 + rng() * 0.4) * (lite ? 1.3 : 1), th: 0.35 + rng() * 0.15 });
      }
      // foliage cards
      const cy0 = by + Hc + ct * 0.4;
      const eN = new V3(), cN = new V3();
      const normalFn = (p, out) => {
        // flattened-ellipsoid canopy normal blended with up: top lit, underside dark, rim side-lit
        eN.set((p.x - bx) / (W * W), (p.y - cy0) / (ct * ct * 0.8), (p.z - bz) / (W * W)).normalize();
        out.copy(eN).multiplyScalar(0.8).addScaledVector(cN, 0.35).addScaledVector(UPV, 0.15).normalize();
        return out;
      };
      for (const cl of clumps) {
        const nCards = lite ? Math.round(4 + cl.r * 2.5) : Math.round(10 + cl.r * 6);
        const ctint = 0.9 + rng() * 0.2, ytint = (rng() - 0.5) * 0.12;
        for (let k = 0; k < nCards; k++) {
          // random point in the flattened clump ellipsoid
          let ox, oy, oz;
          do { ox = rng() * 2 - 1; oy = rng() * 2 - 1; oz = rng() * 2 - 1; } while (ox * ox + oy * oy + oz * oz > 1);
          const c = new V3(cl.c.x + ox * cl.r * 0.9, cl.c.y + oy * cl.th * 0.8, cl.c.z + oz * cl.r * 0.9);
          if (c.y > by + H - 0.15) c.y = by + H - 0.15 - rng() * 0.1;
          cN.set(ox, oy * 1.5 + 0.3, oz).normalize();
          const size = cl.r * (0.95 + rng() * 0.5) * (lite ? 1.3 : 1);
          addCard(leafB, c, randTiltNormal(rng, 10, 80), size, rng, normalFn, (p) => {
            const hf2 = clamp01((p.y - (by + Hc)) / ct);
            const rf = clamp01(Math.hypot(p.x - bx, p.z - bz) / W);
            const ao = (0.38 + 0.62 * Math.pow(hf2, 0.8)) * (0.85 + 0.15 * rf) * ctint;
            return [ao * tint[0] * (1 + ytint), ao * tint[1], ao * tint[2] * (1 - ytint)];
          });
        }
        if (!lite) blobs.push({ x: cl.c.x, y: cl.c.y, z: cl.c.z, gy: by, r: cl.r * 1.05, o: 0.82 });
        else blobs.push({ x: cl.c.x, y: cl.c.y, z: cl.c.z, gy: by, r: cl.r * 0.9, t: cl.th, o: 0.55 });
      }
      if (!lite) exclusions.push({ x: bx, z: bz, r: r0 * 2.2 });
    }

    const treeInfo = [];
    {
      const rng = subRng();
      const quotas = [[15, 70, 4], [70, 140, 6], [140, 260, CFG.trees - 10]];
      for (const [rMin, rMax, count] of quotas) {
        let made = 0, tries = 0;
        while (made < count && tries++ < 4000) {
          const r = rMin + rng() * (rMax - rMin), a = rng() * Math.PI * 2;
          const x = r * Math.cos(a), z = r * Math.sin(a);
          const H = 5.2 + rng() * 3.2, W = H * (0.7 + rng() * 0.4);
          if (G.path.distance(x, z) < Math.max(6, W + 3)) continue;
          if (!freeAt(x, z, W * 0.9 + 4)) continue;
          pickBuilders(x, z);
          genAcacia(subRng(), x, z, H, W);
          placed.push({ x, z, r: W * 0.9 + 4 });
          treeInfo.push({ x, z, H, W });
          made++;
        }
      }
    }
    mark('trees');

    /* ---------------- bushes ---------------- */
    function genBush(rng, bx, bz, hb, rb) {
      const by = G.terrainHeight(bx, bz);
      const kind = rng();
      const tint = kind < 0.45 ? [0.96, 0.95, 1.0] : kind < 0.8 ? [1.04, 0.97, 0.96] : [1.12, 0.97, 0.82];
      const nStem = 3 + Math.floor(rng() * 4);
      for (let k = 0; k < nStem; k++) {
        const a = rng() * Math.PI * 2, d = rb * (0.3 + rng() * 0.4);
        const p0 = new V3(bx + (rng() - 0.5) * 0.15, by - 0.1, bz + (rng() - 0.5) * 0.15);
        const p2 = new V3(bx + Math.cos(a) * d, by + hb * (0.55 + rng() * 0.25), bz + Math.sin(a) * d);
        const p1 = new V3().lerpVectors(p0, p2, 0.5); p1.y += 0.1;
        sweepTube(woodB, [p0, p1, p2], [0.035, 0.022, 0.01], 3, 3, () => [0.8, 0.8, 0.8]);
      }
      const cy0 = by + hb * 0.38;
      const eN = new V3();
      const normalFn = (p, out) => {
        eN.set((p.x - bx) / (rb * rb), (p.y - cy0) / (hb * hb * 0.4), (p.z - bz) / (rb * rb)).normalize();
        return out.copy(eN).addScaledVector(UPV, 0.25).normalize();
      };
      const nClump = 4 + Math.round(rb * 5);
      for (let k = 0; k < nClump; k++) {
        const ph = rng() * Math.PI * 2, el = (12 + rng() * 78) * DEG;
        const c = new V3(bx + Math.cos(el) * Math.cos(ph) * rb * 0.62, cy0 + Math.sin(el) * hb * 0.5, bz + Math.cos(el) * Math.sin(ph) * rb * 0.62);
        const cr = rb * (0.42 + rng() * 0.2);
        for (let j = 0; j < 7; j++) {
          const q = new V3(c.x + (rng() - 0.5) * cr, c.y + (rng() - 0.5) * cr * 0.6, c.z + (rng() - 0.5) * cr);
          addCard(leafB, q, randTiltNormal(rng, 15, 88), cr * (1.0 + rng() * 0.4), rng, normalFn, (p) => {
            const ao = 0.4 + 0.6 * clamp01((p.y - by) / hb);
            return [ao * tint[0], ao * tint[1], ao * tint[2]];
          });
        }
        blobs.push({ x: c.x, y: c.y, z: c.z, gy: by, r: cr * 0.9, o: 0.7 });
      }
      exclusions.push({ x: bx, z: bz, r: rb * 0.35 });
    }
    {
      const rng = subRng();
      let made = 0, tries = 0;
      while (made < CFG.bushes && tries++ < 6000) {
        const r = 8 + Math.pow(rng(), 0.8) * 170, a = rng() * Math.PI * 2;
        const x = r * Math.cos(a), z = r * Math.sin(a);
        const hb = 0.6 + rng() * 1.2, rb = hb * (0.6 + rng() * 0.5);
        if (G.path.distance(x, z) < 6 + rb) continue;
        if (!freeAt(x, z, rb + 0.8)) continue;
        pickBuilders(x, z);
        genBush(subRng(), x, z, hb, rb);
        placed.push({ x, z, r: rb + 0.5 });
        made++;
      }
    }
    mark('bushes');

    /* ---------------- rocks, termite mounds, distant trees (vertex-coloured props) ---------------- */
    const propB = new Builder(true);
    const ico = icosphere(3);
    const smin = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };
    /** Average the normals of coincident seam vertices (ring meshes duplicate the theta = 0 / 2pi column). */
    function weldSeam(B, v0, rings, segs) {
      for (let k = 0; k < rings; k++) {
        const a = (v0 + k * (segs + 1)) * 3, b = (v0 + k * (segs + 1) + segs) * 3;
        let x = B.n[a] + B.n[b], y = B.n[a + 1] + B.n[b + 1], z = B.n[a + 2] + B.n[b + 2];
        const l = Math.hypot(x, y, z) || 1; x /= l; y /= l; z /= l;
        B.n[a] = B.n[b] = x; B.n[a + 1] = B.n[b + 1] = y; B.n[a + 2] = B.n[b + 2] = z;
      }
    }
    /** Weathered granite boulder: a softened convex polytope (random cleavage planes) + noise. */
    function genRock(rng, bx, bz, size) {
      const by = G.terrainHeight(bx, bz);
      const sx = size * (0.85 + rng() * 0.4), sy = size * (0.5 + rng() * 0.3), sz = size * (0.7 + rng() * 0.35);
      const yaw = rng() * Math.PI * 2, cyw = Math.cos(yaw), syw = Math.sin(yaw);
      const seed = rng() * 100;
      const planes = [];
      const nP = 9 + Math.floor(rng() * 6);
      for (let k = 0; k < nP; k++) {
        const u = rng() * 1.6 - 0.6, ph = rng() * Math.PI * 2, q = Math.sqrt(1 - u * u);
        planes.push([q * Math.cos(ph), u, q * Math.sin(ph), 0.7 + rng() * 0.28]);
      }
      const v0 = propB.vcount(), i0 = propB.i.length;
      const disp = [];
      for (const d of ico.v) {
        let r = 1.25;
        for (const pl of planes) {
          const c = d.x * pl[0] + d.y * pl[1] + d.z * pl[2];
          if (c > 0.05) r = smin(r, pl[3] / c, 0.12);
        }
        r *= 1 + 0.07 * (noise3(d.x * 2.2 + seed, d.y * 2.2, d.z * 2.2) - 0.5) * 2 + 0.025 * (noise3(d.x * 7.3, d.y * 7.3 + seed, d.z * 7.3) - 0.5) * 2;
        let x = d.x * r * sx, y = d.y * r * sy, z = d.z * r * sz;
        if (y < -0.2 * sy) y = -0.2 * sy + (y + 0.2 * sy) * 0.25; // flattened, buried base
        const wx = x * cyw - z * syw, wz = x * syw + z * cyw;
        propB.p.push(bx + wx, by + y + 0.06 * sy, bz + wz);
        propB.n.push(0, 1, 0);
        disp.push(r);
      }
      for (let i = 0; i < ico.f.length; i++) propB.i.push(v0 + ico.f[i]);
      propB.smoothNormals(v0, i0);
      let rMax = 0;
      for (const r of disp) rMax = Math.max(rMax, r);
      const tint = 0.9 + rng() * 0.2, warm = rng() * 0.06;
      for (let k = 0; k < ico.v.length; k++) {
        const o = (v0 + k) * 3;
        const px = propB.p[o], py = propB.p[o + 1], pz = propB.p[o + 2], ny = propB.n[o + 1];
        const ao = 0.62 + 0.38 * U.smoothstep(0.55, 0.95, disp[k] / rMax);   // recessed facets darker
        const sp = noise3(px * 3.1 + seed, py * 3.1, pz * 3.1), sp2 = noise3(px * 9.0, py * 9.0 + seed, pz * 9.0);
        // pale weathered granite, warm grey (linear)
        let c = [0.36 + warm, 0.32 + warm * 0.6, 0.27].map((v) => v * tint * ao * (0.82 + 0.36 * sp2));
        if (ny > 0.2 && sp > 0.6) c = c.map((v, i) => U.lerp(v, [0.42, 0.42, 0.36][i], U.smoothstep(0.6, 0.7, sp))); // grey lichen
        if (ny > 0.4 && sp2 > 0.76 && sp > 0.5) c = c.map((v, i) => U.lerp(v, [0.34, 0.21, 0.09][i], 0.6)); // orange crustose lichen
        const streak = U.smoothstep(0.55, 0.8, noise3(Math.atan2(pz - bz, px - bx) * 4 + seed, py * 0.8, 0));
        c = c.map((v) => v * (1 - 0.25 * streak * (1 - Math.max(0, ny))));   // dark run-off streaks on the flanks
        const soil = 1 - U.smoothstep(0.0, 0.3 * size, py - by);              // dusty base
        c = c.map((v, i) => U.lerp(v, [0.24, 0.14, 0.075][i], soil * 0.7));
        propB.c.push(c[0], c[1], c[2]);
      }
      blobs.push({ x: bx, y: by + sy * 0.4, z: bz, gy: by, r: Math.max(sx, sz) * 0.8, o: 0.9 });
      exclusions.push({ x: bx, z: bz, r: Math.max(sx, sz) * 1.0 });
    }
    /** Macrotermes mound: lumpy clay chimney(s) with a broad eroded apron. */
    function genMound(rng, bx, bz) {
      const by = G.terrainHeight(bx, bz);
      const Rb = 0.9 + rng() * 0.6;
      const spires = [{ x: 0, z: 0, h: 2.2 + rng() * 1.6, r: Rb, lean: (rng() - 0.5) * 0.12, la: rng() * Math.PI * 2 }];
      const ns = 1 + Math.floor(rng() * 3);
      for (let k = 0; k < ns; k++) {
        const a = rng() * Math.PI * 2;
        spires.push({ x: Math.cos(a) * Rb * 0.55, z: Math.sin(a) * Rb * 0.55, h: spires[0].h * (0.3 + rng() * 0.35), r: Rb * (0.4 + rng() * 0.2), lean: 0.12 + rng() * 0.1, la: a });
      }
      const seed = rng() * 50;
      for (const sp of spires) {
        const v0 = propB.vcount(), i0 = propB.i.length;
        const R = 26, segs = 28;
        for (let k = 0; k <= R; k++) {
          const t = k / R, y = -0.3 + t * (sp.h + 0.3);
          // chimney profile: slow taper, rounded cap; broad apron of eroded clay at the base
          const prof = sp.r * (0.36 + 0.64 * Math.pow(1 - t, 1.2)) * Math.sqrt(Math.max(0, 1 - Math.pow(t, 4)));
          const apron = sp.r * 0.75 * Math.exp(-Math.max(0, y) * 3.2);
          for (let j = 0; j <= segs; j++) {
            const th = (j / segs) * Math.PI * 2, ct = Math.cos(th), st = Math.sin(th);
            const n1 = noise3(ct * 1.6 + seed, y * 1.1, st * 1.6) - 0.5;            // big lumps
            const n2 = noise3(ct * 4.0 - seed, y * 3.2, st * 4.0) - 0.5;            // knobs
            const n3 = noise3(ct * 11.0 + seed * 2, y * 9.0, st * 11.0) - 0.5;      // surface roughness
            const flute = Math.pow(Math.abs(Math.sin(th * 3.5 + n1 * 3 + seed)), 3) * 0.12; // vertical buttresses
            const rr = (prof + apron) * (1 + n1 * 0.75 + n2 * 0.4 + n3 * 0.14 + flute);
            const lx = sp.lean * y * Math.cos(sp.la), lz = sp.lean * y * Math.sin(sp.la);
            propB.p.push(bx + sp.x + lx + ct * rr, by + y + (k === R ? 0.05 : 0), bz + sp.z + lz + st * rr);
            propB.n.push(0, 1, 0);
          }
        }
        for (let k = 0; k < R; k++) {
          for (let j = 0; j < segs; j++) {
            const a = v0 + k * (segs + 1) + j, b = a + 1, c = a + segs + 1, d = c + 1;
            // theta increases from +X toward +Z, rings go up: (a, c, b) is CCW seen from outside
            propB.i.push(a, c, b, b, c, d);
          }
        }
        propB.smoothNormals(v0, i0);
        weldSeam(propB, v0, R + 1, segs);
        for (let v = v0; v < propB.vcount(); v++) {
          const px = propB.p[v * 3], py = propB.p[v * 3 + 1], pz = propB.p[v * 3 + 2], ny = propB.n[v * 3 + 1];
          const ang = Math.atan2(pz - bz, px - bx);
          const streak = noise3(Math.cos(ang) * 3 + seed, py * 0.35, Math.sin(ang) * 3);
          const grit = noise3(px * 11, py * 11, pz * 11), patch = noise3(px * 2.3 + seed, py * 2.3, pz * 2.3);
          const k = (0.74 + 0.4 * streak) * (0.84 + 0.32 * grit) * (0.85 + 0.3 * patch);
          const top = U.smoothstep(0, sp.h, py - by);
          const dry = 0.08 * Math.max(0, ny);                                   // sun-bleached upper faces
          propB.c.push((0.3 + dry) * k * (1 + 0.1 * top), (0.155 + dry * 0.8) * k * (1 + 0.1 * top), (0.085 + dry * 0.6) * k);
        }
        blobs.push({ x: bx + sp.x, y: by + sp.h * 0.35, z: bz + sp.z, gy: by, r: sp.r * 0.75, o: 0.95 });
      }
      exclusions.push({ x: bx, z: bz, r: Rb * 1.6 });
    }
    {
      const rng = subRng();
      // three rock clusters + singles, 2-3 termite mounds
      let made = 0, tries = 0;
      const rockSpots = [];
      while (rockSpots.length < 7 && tries++ < 3000) {
        const r = 14 + rng() * 170, a = rng() * Math.PI * 2;
        const x = r * Math.cos(a), z = r * Math.sin(a);
        if (G.path.distance(x, z) < 9 || !freeAt(x, z, 3.5)) continue;
        rockSpots.push({ x, z, n: rockSpots.length < 3 ? 3 + Math.floor(rng() * 3) : 1 });
        placed.push({ x, z, r: 3.5 });
      }
      for (const s of rockSpots) {
        for (let k = 0; k < s.n; k++) {
          const size = k === 0 ? 0.6 + rng() * 1.0 : 0.25 + rng() * 0.5;
          const x = s.x + (k ? (rng() - 0.5) * 4 : 0), z = s.z + (k ? (rng() - 0.5) * 4 : 0);
          if (G.path.distance(x, z) < 6 + size) continue;
          genRock(subRng(), x, z, size);
          made++;
        }
      }
      let mounds = 0; tries = 0;
      while (mounds < 3 && tries++ < 3000) {
        const r = (mounds === 0 ? 20 : 30) + rng() * (mounds === 0 ? 40 : 110), a = rng() * Math.PI * 2;
        const x = r * Math.cos(a), z = r * Math.sin(a);
        const pd = G.path.distance(x, z);
        if (pd < 8 || (mounds === 0 && pd > 16) || !freeAt(x, z, 3)) continue;
        genMound(subRng(), x, z); (env.debug.moundSpots = env.debug.moundSpots || []).push([+x.toFixed(1), +z.toFixed(1)]);
        placed.push({ x, z, r: 3 });
        mounds++;
      }
      env.debug.rocks = made; env.debug.mounds = mounds; env.debug.rockSpots = rockSpots.map((s) => [+s.x.toFixed(1), +s.z.toFixed(1)]);
    }
    // Distant vegetation (never inside the shadow box, so separate non-shadow-casting meshes), split into
    // 8 angular sectors x 2 distance bands (inside / beyond FAR_BAND m): the bounding sphere of each piece
    // stays clear of the walk, so frustum culling drops the ones outside the view.
    const FAR_NS = 8, FAR_BAND = 330;
    const farBs = Array.from({ length: FAR_NS * 2 }, () => new Builder(true));
    const farQ = (x, z) => farBs[(Math.floor((Math.atan2(z, x) / (2 * Math.PI) + 1) * FAR_NS) % FAR_NS) + (x * x + z * z >= FAR_BAND * FAR_BAND ? FAR_NS : 0)];
    /** Foliage lobe: an ellipsoid (rotated by `rot` about the vertical) from its top pole down to polar angle
     *  o.phMax, the lower part squashed (lower semi-axis = o.lowK * ry). The radius is displaced by two octaves
     *  of noise (lumpy, irregular outline); normals are the ellipsoid's bent toward up by o.up (soft foliage
     *  shading); vertex colour = o.col on the lit top, darkening to o.ao underneath, mottled by o.mot. */
    function addLobe(B, cx, cy, cz, rx, ry, rz, rot, o) {
      const v0 = B.vcount(), segs = o.segs, rings = o.rings, cr = Math.cos(rot), sr = Math.sin(rot), sd = o.seed;
      for (let k = 0; k <= rings; k++) {
        const ph = (k / rings) * o.phMax;
        for (let j = 0; j <= segs; j++) {
          const th = ((j % segs) / segs) * Math.PI * 2;   // seam column identical to the first (no crack)
          const sx = Math.sin(ph) * Math.cos(th), sy = Math.cos(ph), sz = Math.sin(ph) * Math.sin(th);
          const n1 = noise3(sx * 1.5 + sd, sy * 1.5, sz * 1.5 - sd) - 0.5;
          const n2 = noise3(sx * 4.1 - sd, sy * 4.1 + 3.3, sz * 4.1 + sd) - 0.5;
          const rj = Math.max(0.45, 1 + o.jit * (2.4 * n1 + 2.0 * n2));
          const ly = sy < 0 ? sy * o.lowK : sy;
          const px = sx * rx * rj, pz = sz * rz * rj;
          B.p.push(cx + px * cr - pz * sr, cy + ly * ry * rj, cz + px * sr + pz * cr);
          let nx = sx / rx, ny = (sy < 0 ? sy / o.lowK : sy) / ry, nz = sz / rz;
          const nl = Math.hypot(nx, ny, nz) || 1;
          nx /= nl; ny = ny / nl + o.up; nz /= nl;
          const nm = Math.hypot(nx, ny, nz) || 1;
          B.n.push((nx * cr - nz * sr) / nm, ny / nm, (nx * sr + nz * cr) / nm);
          const ao = (o.ao + (1 - o.ao) * Math.pow(sy * 0.5 + 0.5, 1.4)) * (1 + o.mot * (n2 * 3.0 + n1 * 1.5));
          B.c.push(o.col[0] * ao, o.col[1] * ao, o.col[2] * ao);
        }
      }
      // (a, b, c): theta grows from +X toward +Z, phi grows downward -> CCW seen from outside. The rows
      // touching a pole keep only their non-degenerate triangle.
      const botPole = o.phMax > Math.PI - 1e-6;
      for (let k = 0; k < rings; k++) {
        for (let j = 0; j < segs; j++) {
          const a = v0 + k * (segs + 1) + j, b = a + 1, c = a + segs + 1, d = c + 1;
          if (k > 0) B.i.push(a, b, c);
          if (k < rings - 1 || !botPole) B.i.push(b, d, c);
        }
      }
    }
    /** n small double-sided diamond cards (leaf sprays, or twigs when `w` is small: width / length) sticking up and
     *  out of the upper part of a lobe made by addLobe(B, cx, cy, cz, rx, ry, rz, rot, o): each rooted inside
     *  the lobe's noise-displaced surface (same radius noise), so it breaks the smooth outline of a far shrub on
     *  the skyline. Shaded like the lobe (normal bent up by o.up); colour col, dark at the root. R: private rng. */
    function addSprigs(B, cx, cy, cz, rx, ry, rz, rot, o, n, w, col, R) {
      const cr = Math.cos(rot), sr = Math.sin(rot), sd = o.seed, rm = (rx + ry + rz) / 3;
      for (let q = 0; q < n; q++) {
        const th = R() * Math.PI * 2, ph = (0.1 + R() * 0.72) * Math.PI * 0.5;   // 9-74 deg from the top
        const sx = Math.sin(ph) * Math.cos(th), sy = Math.cos(ph), sz = Math.sin(ph) * Math.sin(th);
        const n1 = noise3(sx * 1.5 + sd, sy * 1.5, sz * 1.5 - sd) - 0.5;
        const n2 = noise3(sx * 4.1 - sd, sy * 4.1 + 3.3, sz * 4.1 + sd) - 0.5;
        const rj = Math.max(0.45, 1 + o.jit * (2.4 * n1 + 2.0 * n2)) * 0.72;
        const lx = sx * rx * rj, lz = sz * rz * rj;
        const bx = cx + lx * cr - lz * sr, by = cy + sy * ry * rj, bz = cz + lx * sr + lz * cr;
        // direction: outward, tilted up; card side: horizontal, perpendicular to it, rolled a little
        const ox = sx * cr - sz * sr, oz = sx * sr + sz * cr;
        let dx = ox, dy = sy + 0.25 + R() * 0.35, dz = oz;
        const dl = Math.hypot(dx, dy, dz); dx /= dl; dy /= dl; dz /= dl;
        const hl = Math.hypot(dx, dz) || 1, tx = -dz / hl, tz = dx / hl;
        const roll = (R() - 0.5) * 1.2, c0 = Math.cos(roll), s0 = Math.sin(roll);
        const ex = tx * c0 + (dy * tz) * s0, ey = (dz * tx - dx * tz) * s0, ez = tz * c0 + (-dy * tx) * s0;   // t rotated about d
        const L = rm * (0.42 + R() * 0.28), hw = 0.5 * L * w * (0.8 + R() * 0.4), m = 0.4 + R() * 0.15;
        let nx = ox, ny = sy + o.up, nz = oz;
        const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
        const v0 = B.vcount(), tint = 0.85 + R() * 0.3;
        const pts = [[bx, by, bz, 0.5], [bx + dx * L * m + ex * hw, by + dy * L * m + ey * hw, bz + dz * L * m + ez * hw, 0.78],
          [bx + dx * L, by + dy * L, bz + dz * L, 0.9], [bx + dx * L * m - ex * hw, by + dy * L * m - ey * hw, bz + dz * L * m - ez * hw, 0.78]];
        for (const [x, y, z, a] of pts) {
          B.p.push(x, y, z); B.n.push(nx, ny, nz);
          B.c.push(col[0] * a * tint, col[1] * a * tint, col[2] * a * tint);
        }
        B.i.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3, v0, v0 + 2, v0 + 1, v0, v0 + 3, v0 + 2);   // both sides
      }
    }
    /** Tapered 4-sided prism from p0 to p1 (cheap far trunk/limb). */
    function addPrism(B, p0, p1, r0, r1, col) {
      const v0 = B.vcount();
      const ax = new V3().subVectors(p1, p0).normalize();
      const u = new V3().crossVectors(ax, Math.abs(ax.y) < 0.9 ? UPV : new V3(1, 0, 0)).normalize();
      const w = new V3().crossVectors(ax, u);
      for (let k = 0; k < 2; k++) {
        const c = k ? p1 : p0, r = k ? r1 : r0;
        for (let j = 0; j < 4; j++) {
          const th = (j / 4) * Math.PI * 2, ct = Math.cos(th), st = Math.sin(th);
          const nx = u.x * ct + w.x * st, ny = u.y * ct + w.y * st, nz = u.z * ct + w.z * st;
          B.p.push(c.x + nx * r, c.y + ny * r, c.z + nz * r);
          B.n.push(nx, ny, nz);
          B.c.push(col[0], col[1], col[2]);
        }
      }
      // ring direction u -> w is counter-clockwise around ax (w = ax x u): (j, j1, j+4) is outward-CCW
      for (let j = 0; j < 4; j++) {
        const j1 = (j + 1) % 4;
        B.i.push(v0 + j, v0 + j1, v0 + 4 + j, v0 + j1, v0 + 4 + j1, v0 + 4 + j);
      }
    }
    /** CPU mirror of the terrain shader's hill bush-cover mask (0..1). */
    const _nD = [0, 0, 0, 0], _nE = [0, 0, 0, 0];
    function bushMask(x, z) {
      sampleNoise(noiseData, x / 900 + 0.71, z / 900 + 0.23, _nD);
      sampleNoise(noiseData, x / 310 + 0.29, z / 310 + 0.83, _nE);
      return U.smoothstep(0.46, 0.7, _nD[0] * 0.65 + _nE[1] * 0.35) * (0.5 + 0.5 * U.smoothstep(3, 14, G.terrainHeight(x, z)));
    }
    const FAR_BARK = [0.055, 0.047, 0.04];
    const inFarMap = (x, z) => Math.abs(x) < CFG.farHalf - 2 && Math.abs(z) < CFG.farHalf - 2;
    /**
     * Acacia for the hill groves beyond 520 m (a few to ~15 px tall at the default zoom), with genAcacia's
     * anatomy at low cost: a trunk forking at 14-34 % of the height into 2-4 limbs that spread 25-40 deg from
     * vertical (steep, then flaring: vase-shaped), each with a side branch, under a thin flat-topped canopy of
     * 5-7 overlapping, noise-displaced foliage lobes (pads over the limb ends, sky showing between some).
     * `det`: 1 = 10 x 4 lobes + side branches (< 900 m), 0 = 8 x 4, 4-6 lobes. Draws the same numbers from
     * `rng` in a fixed pattern (later placements stay put); the shape comes from a private generator.
     */
    /** Draws a fixed number of values from `rng` (so later placements do not depend on the tree's
     *  shape) and returns a private generator seeded from them. */
    function farStream(rng) {
      const s0 = rng(); rng(); rng();
      const nl0 = 3 + Math.floor(rng() * 3); rng();
      for (let k = 0; k < 7 * nl0; k++) rng();
      return U.mulberry32((s0 * 4294967296) | 0);
    }
    function farAcacia(rng, x, z, H, W, v, det) {
      const R = farStream(rng);
      const gy = G.terrainHeight(x, z), farB = farQ(x, z);
      const ct = H * (0.14 + R() * 0.07);              // canopy thickness
      const Hc = H - ct;                                // canopy underside above the ground
      const hf = H * (0.14 + R() * 0.2);                // fork height
      const r0 = 0.12 + H * 0.024;                      // trunk radius
      const lean = R() * 0.35, leanA = R() * Math.PI * 2;
      const F = new V3(x + Math.cos(leanA) * lean, gy + hf, z + Math.sin(leanA) * lean);
      addPrism(farB, new V3(x, gy - 0.3, z), F, r0 * 1.2, r0, FAR_BARK);
      const canopyY = (rho) => gy + H - 0.35 * Math.pow(Math.min(rho / W, 1), 2.5);   // flat, slightly domed top
      const K = 2 + Math.floor(R() * 3), a0 = R() * Math.PI * 2;
      const rl = (r0 * 0.9) / Math.sqrt(K) + 0.03;
      const pads = [];
      for (let k = 0; k < K; k++) {
        const az = a0 + (k / K) * Math.PI * 2 + (R() - 0.5) * 0.9;
        const ca = Math.cos(az), sa = Math.sin(az);
        const yEnd = gy + Hc - 0.15 - R() * 0.3;
        const rho = Math.min(W * 0.62, (yEnd - F.y) * Math.tan((25 + R() * 15) * DEG));
        const M1 = new V3(F.x + ca * rho * 0.3, F.y + (yEnd - F.y) * 0.55, F.z + sa * rho * 0.3);
        const E = new V3(x + ca * rho, yEnd, z + sa * rho);
        addPrism(farB, F, M1, rl, rl * 0.85, FAR_BARK);
        addPrism(farB, M1, E, rl * 0.85, rl * 0.5, FAR_BARK);
        pads.push(E);
        // a side branch from the upper limb into the canopy layer
        const az2 = az + (R() < 0.5 ? -1 : 1) * (0.6 + R() * 0.6), L2 = W * (0.3 + R() * 0.25);
        const S0 = new V3().lerpVectors(M1, E, 0.3);
        const E2 = new V3(S0.x + Math.cos(az2) * L2, 0, S0.z + Math.sin(az2) * L2);
        const h2 = Math.hypot(E2.x - x, E2.z - z);
        if (h2 > W * 0.8) { E2.x = x + ((E2.x - x) / h2) * W * 0.8; E2.z = z + ((E2.z - z) / h2) * W * 0.8; }
        E2.y = gy + Hc - 0.1;
        if (det) addPrism(farB, S0, E2, rl * 0.55, rl * 0.3, FAR_BARK);
        pads.push(E2);
      }
      // canopy lobes: one over each limb / branch end, then fillers away from the existing ones
      const nLobe = det ? 5 + Math.floor(R() * 3) : 4 + Math.floor(R() * 3);
      const lobes = [];
      for (let k = 0; k < pads.length && lobes.length < nLobe; k++) {
        const p = pads[k], push = 1 + R() * 0.25;
        lobes.push([x + (p.x - x) * push, z + (p.z - z) * push]);
      }
      for (let tries = 0; lobes.length < nLobe && tries < 40; tries++) {
        const rr = Math.sqrt(R()) * W * 0.75, aa = R() * Math.PI * 2;
        const lx = x + Math.cos(aa) * rr, lz = z + Math.sin(aa) * rr;
        let near = 1e9;
        for (const l of lobes) near = Math.min(near, (l[0] - lx) ** 2 + (l[1] - lz) ** 2);
        if (near > (W * 0.35) ** 2) lobes.push([lx, lz]);
      }
      const tintG = 0.94 + R() * 0.12;
      const lo = { segs: det ? 10 : 8, rings: 4, phMax: Math.PI, lowK: 0.55, jit: 0.55, up: 0.6, ao: 0.48, mot: 0.22, col: null, seed: 0 };
      for (const [lx0, lz0] of lobes) {
        const rx = W * (0.3 + R() * 0.16), rz = rx * (0.7 + R() * 0.45);
        // keep every lobe inside the canopy disc
        let lx = lx0, lz = lz0;
        const rho = Math.hypot(lx - x, lz - z), lim = Math.max(0.1, W - rx * 0.75);
        if (rho > lim) { lx = x + ((lx - x) / rho) * lim; lz = z + ((lz - z) / rho) * lim; }
        const rh = Math.hypot(lx - x, lz - z);
        const ry = ct * (0.42 + R() * 0.22);
        const cy = canopyY(rh + rx * 0.5) - ry - R() * ct * 0.45;
        const lt = v * tintG * (0.9 + R() * 0.2), hue = (R() - 0.5) * 0.12;
        lo.col = [0.097 * lt * (1 + hue), 0.108 * lt, 0.056 * lt * (1 - hue)];
        lo.seed = R() * 40;
        addLobe(farB, lx, cy, lz, rx, ry, rz, R() * Math.PI, lo);
        if (inFarMap(lx, lz)) blobs.push({ x: lx, y: cy, z: lz, gy, r: (rx + rz) * 0.42, t: ry * 0.7, o: 0.5 });
      }
    }
    /** Far shrub from leaf cards (a lighter genBush), for the distant shrubs within FAR_CARD_R m so that they
     *  match the near bushes. flat: young acacia (stems fork under a thin flat-topped crown). */
    const FAR_CARD_R = 250;
    function genShrubCards(R, bx, bz, hb, rb, tint, flat) {
      const by = G.terrainHeight(bx, bz);
      const nStem = flat ? 2 + Math.floor(R() * 2) : 1 + Math.floor(R() * 2);
      for (let k = 0; k < nStem; k++) {
        const a = R() * Math.PI * 2, d = rb * (flat ? 0.4 + R() * 0.25 : 0.25 + R() * 0.35);
        const p2 = new V3(bx + Math.cos(a) * d, by + hb * (flat ? 0.88 : 0.5 + R() * 0.2), bz + Math.sin(a) * d);
        sweepTube(woodFar, [new V3(bx, by - 0.1, bz), p2], [flat ? 0.05 : 0.035, 0.015], 3, 3, () => [0.8, 0.8, 0.8]);
      }
      const cy0 = by + hb * (flat ? 0.9 : 0.4), eN = new V3();
      const ky = flat ? 0.08 : 0.4;
      const normalFn = (p, out) => {
        eN.set((p.x - bx) / (rb * rb), (p.y - cy0) / (hb * hb * ky), (p.z - bz) / (rb * rb)).normalize();
        return out.copy(eN).addScaledVector(UPV, 0.25).normalize();
      };
      const nClump = 3 + Math.round(rb * 2.5);
      for (let k = 0; k < nClump; k++) {
        const ph = R() * Math.PI * 2, el = (15 + R() * 70) * DEG;
        const c = flat
          ? new V3(bx + Math.cos(ph) * rb * 0.55 * Math.sqrt(R()), by + hb * (0.9 + R() * 0.06), bz + Math.sin(ph) * rb * 0.55 * Math.sqrt(R()))
          : new V3(bx + Math.cos(el) * Math.cos(ph) * rb * 0.6, cy0 + Math.sin(el) * hb * 0.48, bz + Math.cos(el) * Math.sin(ph) * rb * 0.6);
        const cr = rb * (flat ? 0.5 + R() * 0.15 : 0.45 + R() * 0.2);
        for (let j = 0; j < 5; j++) {
          const q = new V3(c.x + (R() - 0.5) * cr, c.y + (R() - 0.5) * cr * (flat ? 0.2 : 0.6), c.z + (R() - 0.5) * cr);
          addCard(leafFar, q, randTiltNormal(R, flat ? 5 : 15, flat ? 45 : 88), cr * (1.1 + R() * 0.4), R, normalFn, (p) => {
            const ao = 0.4 + 0.6 * clamp01((p.y - by) / hb);
            return [ao * tint[0], ao * tint[1], ao * tint[2]];
          });
        }
      }
    }
    const midSpots = [];
    {
      // distant acacias clustered in groves on the hills
      const rng = subRng();
      let made = 0, tries = 0;
      while (made < CFG.farTrees && tries++ < 20000) {
        const r = 260 + Math.pow(rng(), 0.7) * 1250, a = rng() * Math.PI * 2;
        const x = r * Math.cos(a), z = r * Math.sin(a);
        if (rng() > 0.1 + 0.9 * bushMask(x, z)) continue;
        const H = 4.5 + rng() * 4, W = H * (0.55 + rng() * 0.45);
        if (r < 520) {   // nearer grove trees: tubes + leaf cards like the mid-distance ones
          rng();
          pickBuilders(x, z);
          genAcacia(farStream(rng), x, z, H, W, true);
        } else farAcacia(rng, x, z, H, W, 0.85 + rng() * 0.3, r < 900 ? 1 : 0);
        made++;
      }
      // plus lone trees scattered through the middle distance (depth cues between the walk and the hills)
      let lone = 0; tries = 0;
      while (lone < CFG.midTrees && tries++ < 6000) {
        const r = 230 + Math.pow(rng(), 0.8) * 420, a = rng() * Math.PI * 2;
        const x = r * Math.cos(a), z = r * Math.sin(a);
        if (!freeAt(x, z, 12)) continue;
        const H = 4.8 + rng() * 3.6, W = H * (0.6 + rng() * 0.45);
        rng();   // reserved draw (keeps later placements stable)
        // tubes + leaf cards like the near trees (lite): from 230 m a canopy clump is still several pixels wide
        pickBuilders(x, z);
        genAcacia(farStream(rng), x, z, H, W, true);
        placed.push({ x, z, r: W + 4 });
        midSpots.push([+x.toFixed(1), +z.toFixed(1), +H.toFixed(2)]);
        lone++;
      }
      env.debug.farTrees = made; env.debug.midTrees = lone; env.debug.midTreeSpots = midSpots;
    }
    {
      // Low shrubs between the grass field and the hills, clustered in the bushy patches of the ground
      // patchwork: olive evergreen thicket, grey-green whistling thorn, dusty leafless scrub, young flat-topped
      // acacias. Leaf cards within FAR_CARD_R; beyond, lumpy lobe crowns narrowing toward the base (9 x 4 to
      // 450 m, 8 x 4 beyond: a few pixels), olive / grey-green with a dark core (they must not read as grey
      // boulders through the haze), with a few leaf-spray or twig cards breaking the skyline outline. Same
      // random-number stream as before (sprigs use private generators): placements and grass exclusions are unchanged.
      const rng = subRng();
      const gmS = {};
      const shrubSpots = [];
      const so = { segs: 12, rings: 5, phMax: 150 * DEG, lowK: 0.55, jit: 0.7, up: 0.5, ao: 0.3, mot: 0.34, col: null, seed: 0 };
      let made = 0, tries = 0;
      while (made < CFG.farShrubs && tries++ < 30000) {
        const r = 70 + Math.pow(rng(), 0.85) * 640, a = rng() * Math.PI * 2;
        const x = r * Math.cos(a), z = r * Math.sin(a);
        groundMasks(x, z, gmS);
        if (rng() > 0.2 + 0.8 * gmS.scrub) continue;
        if (!freeAt(x, z, 1)) continue;
        const gy = G.terrainHeight(x, z), farB = farQ(x, z);
        const k = rng(), v = 0.85 + rng() * 0.3;
        let s = 0.5 + Math.pow(rng(), 2) * 1.7;
        so.segs = r < 220 ? 12 : r < 450 ? 9 : 8; so.rings = r < 220 ? 5 : 4;
        if (k < 0.88) {
          // lobe colours (saturated: the dark crowns must stay olive under the bright horizon haze): olive,
          // grey-green, khaki-olive (dusty scrub); sprigs: leaf sprays, narrower and browner (twiggy) on the scrub
          const col = (k < 0.4 ? [0.07, 0.138, 0.03] : k < 0.66 ? [0.086, 0.14, 0.06] : [0.104, 0.132, 0.046]).map((c) => c * v);
          const spw = k < 0.66 ? 0.6 : 0.3, spCol = k < 0.66 ? col : [0.09 * v, 0.096 * v, 0.05 * v];
          // leaf-card tints (x leaf texture) for the same three kinds
          const tint = (k < 0.4 ? [0.86, 0.92, 0.86] : k < 0.66 ? [1.02, 1.0, 1.0] : [1.12, 0.92, 0.78]).map((c) => c * v);
          if (k >= 0.4 && k < 0.66) s *= 0.75;   // thorn shrubs: smaller, more open
          const nlobe = 1 + Math.floor(rng() * (k < 0.4 ? 4 : 3));
          let hMax = 0;
          for (let j = 0; j < nlobe; j++) {
            const ss = s * (j ? 0.5 + rng() * 0.35 : 1), al = rng() * Math.PI * 2, dd = j ? s * (0.5 + rng() * 0.4) : 0;
            const ry = ss * (0.6 + rng() * 0.35);
            const rx = ss * (0.75 + rng() * 0.35), rz = ss * (0.75 + rng() * 0.35);
            so.seed = rng() * 40; so.col = col;
            const lx = x + Math.cos(al) * dd, lz = z + Math.sin(al) * dd;
            if (r < FAR_CARD_R) genShrubCards(U.mulberry32((so.seed * 1e8) | 0), lx, lz, ry * 1.3, (rx + rz) * 0.5, tint, false);
            // centre raised so the crown narrows toward its base (a shrub on its stems, not a boulder)
            else {
              const ly = G.terrainHeight(lx, lz) + ry * 0.42;
              addLobe(farB, lx, ly, lz, rx, ry, rz, so.seed, so);
              const nsp = ss < 0.6 ? 0 : Math.round((j ? 1 : 3) + (r < 450 ? 1.5 : 0.5) + ss * (j ? 1 : 2.5));   // more on big crowns
              if (nsp) addSprigs(farB, lx, ly, lz, rx, ry, rz, so.seed, so, nsp, spw, spCol, U.mulberry32(((so.seed * 1e8) | 0) ^ 0x5bd1e995));
            }
            hMax = Math.max(hMax, ry * 1.42);
          }
          // footprint-sized ground shadow (none for sub-pixel shrubs)
          if (s >= 0.7 && inFarMap(x, z)) blobs.push({ x, y: gy + hMax * 0.45, z, gy, r: s * 0.8, t: hMax * 0.45, o: k < 0.4 ? 0.55 : k < 0.66 ? 0.45 : 0.35 });
        } else {
          // young acacia: a short stem forking into two limbs under a small flat canopy of 2-3 lobes
          const H = 1.8 + rng() * 1.6, W = H * (0.5 + rng() * 0.3);
          const t0 = rng(), t1 = rng(), sd = rng();
          const R = U.mulberry32((sd * 4294967296) | 0);
          if (r < FAR_CARD_R) {
            genShrubCards(R, x, z, H, W, [0.95 * v, 1.0 * v, 0.92 * v], true);
            if (W >= 0.7 && inFarMap(x, z)) blobs.push({ x, y: gy + H - 0.3, z, gy, r: W * 0.8, t: 0.25, o: 0.45 });
            if (r < CFG.grassR + 3) exclusions.push({ x, z, r: W * 0.8 });
            shrubSpots.push([+x.toFixed(1), +z.toFixed(1), +W.toFixed(2), 3]);
            made++;
            continue;
          }
          const F = new V3(x, gy + H * 0.35, z), top = gy + H - 0.25 - t0 * 0.15;
          addPrism(farB, new V3(x, gy - 0.2, z), F, 0.07, 0.055, FAR_BARK);
          const nL = 2 + Math.floor(R() * 2), b0 = R() * Math.PI * 2;
          so.col = [0.088 * v, 0.098 * v, 0.058 * v];
          for (let j = 0; j < nL; j++) {
            const az = b0 + (j / nL) * Math.PI * 2 + (R() - 0.5) * 0.8, d = W * (0.3 + R() * 0.25);
            const E = new V3(x + Math.cos(az) * d, top - 0.25, z + Math.sin(az) * d);
            addPrism(farB, F, E, 0.045, 0.025, FAR_BARK);
            const lr = W * (0.5 + R() * 0.2);
            so.seed = R() * 40;
            addLobe(farB, E.x, top - 0.12, E.z, lr, 0.18 + t1 * 0.12, lr * (0.75 + R() * 0.3), R() * Math.PI, { ...so, phMax: Math.PI, lowK: 0.45, ao: 0.38, jit: 0.6, mot: 0.26, segs: r < 450 ? 9 : 7, rings: r < 450 ? 4 : 3 });
          }
          if (W >= 0.7 && inFarMap(x, z)) blobs.push({ x, y: top - 0.15, z, gy, r: W * 0.85, t: 0.2, o: 0.45 });
          s = W;
        }
        if (r < CFG.grassR + 3) exclusions.push({ x, z, r: s * 0.8 });
        shrubSpots.push([+x.toFixed(1), +z.toFixed(1), +s.toFixed(2), k < 0.4 ? 0 : k < 0.66 ? 1 : k < 0.88 ? 2 : 3]);
        made++;
      }
      env.debug.shrubs = made; env.debug.shrubSpots = shrubSpots;
    }
    mark('props');

    const woodMesh = new THREE.Mesh(woodNear.toGeometry(), barkMat);
    woodMesh.castShadow = true; woodMesh.receiveShadow = true; woodMesh.name = 'acaciaWood';
    const leafMesh = new THREE.Mesh(leafNear.toGeometry(), leafMat);
    leafMesh.castShadow = true; leafMesh.receiveShadow = true; leafMesh.name = 'acaciaLeaves';
    const woodFarMesh = new THREE.Mesh(woodFar.toGeometry(), barkMat);
    woodFarMesh.receiveShadow = true; woodFarMesh.name = 'acaciaWoodFar';
    const leafFarMesh = new THREE.Mesh(leafFar.toGeometry(), leafMat);
    leafFarMesh.receiveShadow = true; leafFarMesh.name = 'acaciaLeavesFar';
    scene.add(woodFarMesh, leafFarMesh);
    const propMesh = new THREE.Mesh(propB.toGeometry(), propMat);
    propMesh.castShadow = true; propMesh.receiveShadow = true; propMesh.name = 'props';
    scene.add(woodMesh, leafMesh, propMesh);
    for (const B of farBs) {
      if (!B.tris()) continue;
      const m = new THREE.Mesh(B.toGeometry(), farMat);
      m.castShadow = false; m.receiveShadow = false; m.name = 'farVegetation';
      scene.add(m);
    }

    /* ---------------- grass ---------------- */
    let grassTris = 0, grassCount = 0;
    const grassGroup = new THREE.Group();
    grassGroup.name = 'grass';
    {
      // tuft = 3 crossed vertical cards (6 triangles), base at y=0, height 1, normals up
      const p = [], n = [], uv = [], idx = [];
      for (let k = 0; k < 3; k++) {
        const a = (k / 3) * Math.PI + 0.2, ca = Math.cos(a) * 0.5, sa = Math.sin(a) * 0.5;
        const b = p.length / 3;
        // splay the top edge outward along the card normal so tufts also read from above
        const sp = [0.34, -0.3, 0.26][k], nx = -Math.sin(a) * sp, nz = Math.cos(a) * sp;
        p.push(-ca, 0, -sa, ca, 0, sa, ca + nx, 0.95, sa + nz, -ca + nx, 0.95, -sa + nz);
        for (let i = 0; i < 4; i++) n.push(0, 1, 0);
        uv.push(0, 0, 1, 0, 1, 1, 0, 1);
        idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
      }
      const tuft = new THREE.BufferGeometry();
      tuft.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
      tuft.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3));
      tuft.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      tuft.setIndex(idx);

      const rng = subRng();
      const R = CFG.grassR, NC = 4, CS = (2 * R) / NC;
      const cells = Array.from({ length: NC * NC }, () => []);
      const gm = {};
      const excl = exclusions;
      let tries = 0;
      const maxTries = CFG.grassCount * 12;
      while (grassCount < CFG.grassCount && tries++ < maxTries) {
        const rr = R * Math.sqrt(rng()), th = rng() * Math.PI * 2;
        const x = rr * Math.cos(th), z = rr * Math.sin(th);
        const radial = 1 - U.smoothstep(R - 32, R, rr);
        if (radial <= 0) continue;
        const dp = pathDistAt(x, z);
        const band = 0.28 + 0.72 * (1 - U.smoothstep(8, 26, dp));
        const td = dp < 4 ? trailDistAt(x, z) : 4;
        const trail = 0.03 + 0.97 * U.smoothstep(0.45, 1.15, td);
        groundMasks(x, z, gm);
        const dens = radial * band * trail * (1 - 0.85 * gm.bare) * (0.55 + 0.45 * U.smoothstep(0.3, 0.7, gm.clump)) *
          (1 - 0.18 * gm.pale) * (1 + 0.25 * gm.dense);
        if (rng() > dens) continue;
        let blocked = false;
        for (const e of excl) if ((e.x - x) ** 2 + (e.z - z) ** 2 < e.r * e.r) { blocked = true; break; }
        if (blocked) continue;
        let h = (0.26 + 0.5 * Math.pow(rng(), 1.3)) * (0.82 + 0.36 * gm.clump);
        h *= 0.6 + 0.4 * U.smoothstep(0.5, 2.5, td);
        h *= (1 - 0.1 * gm.pale) * (1 + 0.22 * gm.dense);
        h = Math.min(0.9, Math.max(0.2, h));
        const w = h * (1.0 + 0.9 * rng());
        const tint = gm.tint, br = gm.bright * (0.9 + rng() * 0.2);
        const col = [U.lerp(1.05, 0.9, tint) * br, U.lerp(0.97, 0.93, tint) * br, U.lerp(0.84, 0.84, tint) * br];
        const pk = gm.pale * 0.7, dk = gm.dense * 0.55;   // same tones as the terrain patchwork, a bit weaker
        col[0] *= U.lerp(1, 1.12, pk) * U.lerp(1, 0.84, dk);
        col[1] *= U.lerp(1, 1.07, pk) * U.lerp(1, 0.74, dk);
        col[2] *= U.lerp(1, 0.98, pk) * U.lerp(1, 0.54, dk);
        const ci = Math.min(NC - 1, Math.floor((x + R) / CS)), cj = Math.min(NC - 1, Math.floor((z + R) / CS));
        cells[cj * NC + ci].push(x, G.terrainHeight(x, z) - 0.04, z, w, h, rng() * Math.PI * 2, (rng() - 0.5) * 0.25, (rng() - 0.5) * 0.25, col[0], col[1], col[2]);
        grassCount++;
      }
      const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new V3(), t = new V3(), c = new THREE.Color();
      for (const arr of cells) {
        const cnt = arr.length / 11;
        if (!cnt) continue;
        const im = new THREE.InstancedMesh(tuft, grassMat, cnt);
        for (let k = 0; k < cnt; k++) {
          const o = k * 11;
          e.set(arr[o + 6], arr[o + 5], arr[o + 7], 'YXZ');
          q.setFromEuler(e);
          m4.compose(t.set(arr[o], arr[o + 1], arr[o + 2]), q, s.set(arr[o + 3], arr[o + 4], arr[o + 3]));
          im.setMatrixAt(k, m4);
          im.setColorAt(k, c.setRGB(arr[o + 8], arr[o + 9], arr[o + 10]));
        }
        im.instanceMatrix.needsUpdate = true;
        im.instanceColor.needsUpdate = true;
        im.computeBoundingSphere();
        im.receiveShadow = true;
        im.castShadow = false;
        grassGroup.add(im);
        grassTris += cnt * 6;
      }
      env.debug.grassTries = tries;
    }
    scene.add(grassGroup);
    mark('grass');

    /* ---------------- baked far shadows ---------------- */
    const FR = CFG.farRes, FH = CFG.farHalf, FTX = (2 * FH) / FR;
    const farData = new Uint8Array(FR * FR).fill(255);
    const farTex = dataTex(farData, FR, FR, false, 4, R8);
    farTex.wrapS = farTex.wrapT = THREE.ClampToEdgeWrapping;
    farTex.generateMipmaps = false;
    farTex.minFilter = THREE.LinearFilter;
    SU.envFarSh.value = farTex;
    function bakeFarShadows() {
      farData.fill(255);
      const sy = Math.max(sunDir.y, 0.05);
      const hl = Math.hypot(sunDir.x, sunDir.z) || 1, hx = sunDir.x / hl, hz = sunDir.z / hl;
      const elong = 1 / Math.max(sy, 0.12), cot = Math.min(hl / sy, 8);
      for (const b of blobs) {
        const hgt = b.y - b.gy;
        const cx = b.x - (sunDir.x / sy) * hgt, cz = b.z - (sunDir.z / sy) * hgt;
        // along-sun semi-axis: a sphere (r) stretches to r / sin(elevation); a flattened caster with vertical
        // half-extent t (distant canopies, shrubs) to sqrt(r^2 + (t cot(elevation))^2), i.e. its footprint
        const A = b.t === undefined ? b.r * elong : Math.hypot(b.r, b.t * cot), Bm = b.r, ext = Math.max(A, Bm) + FTX;
        const i0 = Math.max(1, Math.floor((cx - ext + FH) / FTX)), i1 = Math.min(FR - 2, Math.ceil((cx + ext + FH) / FTX));
        const j0 = Math.max(1, Math.floor((cz - ext + FH) / FTX)), j1 = Math.min(FR - 2, Math.ceil((cz + ext + FH) / FTX));
        for (let j = j0; j <= j1; j++) {
          const z = -FH + (j + 0.5) * FTX - cz;
          for (let i = i0; i <= i1; i++) {
            const x = -FH + (i + 0.5) * FTX - cx;
            const u = (x * hx + z * hz) / A, v = (-x * hz + z * hx) / Bm;
            const qq = u * u + v * v;
            if (qq >= 1) continue;
            const dap = 0.8 + 0.2 * hash3(i, j, 5);
            const val = 255 * (1 - b.o * dap * (1 - U.smoothstep(0.45, 1.0, qq)));
            const k = j * FR + i;
            if (val < farData[k]) farData[k] = val;
          }
        }
      }
      farTex.needsUpdate = true;
      farDirty = false;
    }

    /* ---------------- shadow box that follows the focus ---------------- */
    const _R = new V3(), _Up = new V3(), _c = new V3(), _focus = new V3();
    function placeShadow(focus) {
      _R.crossVectors(UPV, sunDir);
      if (_R.lengthSq() < 1e-8) _R.set(1, 0, 0);
      _R.normalize();
      _Up.crossVectors(sunDir, _R);
      // snap the box centre to whole shadow-map texels in light space (no shimmering)
      const texel = (2 * CFG.shadowHalf) / CFG.shadowMapSize;
      const a = focus.dot(_R), b = focus.dot(_Up);
      _c.copy(focus).addScaledVector(_R, Math.round(a / texel) * texel - a).addScaledVector(_Up, Math.round(b / texel) * texel - b);
      sun.target.position.copy(_c);
      sun.position.copy(_c).addScaledVector(sunDir, CFG.shadowDist);
      sun.target.updateMatrixWorld();
      sun.updateMatrixWorld();
      SU.envShC.value.copy(_c); SU.envShR.value.copy(_R); SU.envShU.value.copy(_Up);
    }

    /* ---------------- public API ---------------- */
    env.sun = sun;
    env.hemi = hemi;
    env.sky = sky;
    env.sunDirection = sunDir;
    env.config = CFG;
    env.setSunElevation = function (deg) {
      sunEl = U.clamp(+deg || 0, 1, 89);
      env.sunElevation = sunEl;
      applySun();
    };
    env.setSunAzimuth = function (deg) {
      sunAz = +deg || 0;
      applySun();
    };
    env.update = function (dt, time, focus) {
      clock += dt || 0;
      const tc = time !== undefined ? time : clock;
      // Shader time stays small (float32 uniform; the sim may run for hours): every wind frequency is a
      // multiple of 0.05 rad/s, so wrapping at 2*pi/0.05 s is seamless.
      SU.envTime.value = tc % WIND_PERIOD;
      // Cloud drift (the billow field moves slightly faster than the clouds, so they slowly churn). The
      // offsets are wrapped here in double precision: map / noise UVs to [0, 1), the billow offset to a
      // common period of its lookups.
      if (CLOUDS) {
        const C = CFG.clouds, fr = fract;
        // A lookup at (p + off) shows the feature from p - off: the offsets run against the wind, so the
        // clouds (and their ground shadows) drift along it.
        const ox = -C.wind[0] * tc, oz = -C.wind[1] * tc;
        CU.cuOff.value.set(fr((0.8 * ox + 0.6 * oz) / C.tile), fr((-0.6 * ox + 0.8 * oz) / C.tile));   // = mat2(0.8,-0.6,0.6,0.8) * off
        const vp = (d) => d - Math.floor(d / VOL_PERIOD) * VOL_PERIOD;
        CU.cuOffD.value.set(vp(-(C.wind[0] * 1.1 + 0.4) * tc), vp(-C.wind[1] * 1.1 * tc));
        const cx = -C.windCi[0] * tc, cz = -C.windCi[1] * tc, qx = 0.83 * cx - 0.56 * cz, qz = 0.56 * cx + 0.83 * cz;
        CU.ciO1.value.set(fr(cx / 160000 + 0.73), fr(cz / 160000 + 0.29), fr(qx / 90000), fr(qz / 20000));
        CU.ciO2.value.set(fr(qx / 45000 + 0.3), fr(qz / 3200 + 0.6), fr(qx / 6000 + 0.1), fr(qz / 700 + 0.8));
      }
      _focus.set(0, G.terrainHeight(0, 0), 0);
      if (focus) _focus.copy(focus);
      placeShadow(_focus);
      // IBL + baked shadows are refreshed at most 4x per second while the sun moves
      const wall = performance.now() / 1000; // wall clock: must also refresh while the simulation is paused (dt = 0)
      if ((envDirty || farDirty) && wall - lastRefresh >= 0.25) {
        const t0 = performance.now();
        if (envDirty) regenEnv();
        const t1 = performance.now();
        if (farDirty) bakeFarShadows();
        env.debug.regenMs = +(t1 - t0).toFixed(2); env.debug.bakeMs = +(performance.now() - t1).toFixed(2);
        lastRefresh = wall;
      }
    };
    /** Regenerate the IBL map and baked far shadows now (skips the 4 Hz throttle). opts.lost: after a WebGL
     *  context restore the renderer starts from fresh GPU state, and the env render target and the PMREM
     *  generator's targets / materials belong to the dead context: disposing them would make three delete
     *  foreign handles (INVALID_OPERATION warnings), so they are dropped instead. Every texture is re-uploaded
     *  from its CPU data on first use; the baked far-shadow data texture is flagged anyway. */
    env.refresh = function (opts) {
      if (opts && opts.lost) {
        envRT = null;
        pmrem = new THREE.PMREMGenerator(renderer);
        farTex.needsUpdate = true;
      }
      regenEnv(); bakeFarShadows();
      lastRefresh = performance.now() / 1000;
    };
    /** Live-tune lighting constants from the console (not used by the page itself). */
    env.tune = function (o) {
      for (const k in o) {
        if (k in CFG.sky) CFG.sky[k] = o[k]; else if (k in CFG.clouds) CFG.clouds[k] = o[k]; else CFG[k] = o[k];
      }
      CU.cuThr.value = CFG.clouds.cover; CU.ciAmt.value = CFG.clouds.cirrus;
      for (const s of [sky, skyEnv]) for (const k in CFG.sky) s.material.uniforms[k].value = CFG.sky[k];
      SU.envHazeDensity.value = CFG.hazeDensity;
      scene.fog.density = CFG.hazeDensity;
      applySun();
      regenEnv(); bakeFarShadows();
    };

    applySun();
    placeShadow(new V3(0, G.terrainHeight(0, 0), 0));
    regenEnv();
    bakeFarShadows();
    mark('lighting');

    env.stats = {
      buildMs: Math.round(performance.now() - T_START),
      timing,
      triangles: {
        terrain: terrainTris, grass: grassTris, grassTufts: grassCount,
        wood: woodNear.tris() + woodFar.tris(), leaves: leafNear.tris() + leafFar.tris(), shadowCastingTreeTris: woodNear.tris() + leafNear.tris(), props: propB.tris(), farVegetation: farBs.reduce((a, B) => a + B.tris(), 0),
      },
      trees: treeInfo.length,
      drawCalls: 2 + grassGroup.children.length + 5 + farBs.filter((B) => B.tris()).length + 1,
    };
    env.trees = treeInfo;
    env.debug.cloudUniforms = CU;
    return env;
  };
})();
