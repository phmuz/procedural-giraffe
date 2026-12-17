/* body.js — procedural, skinned adult giraffe: G.createGiraffe().
 *
 * Bind space = world space at rest (giraffe at the origin, facing +Z, +X = its left).
 *
 * Construction
 *  - MAIN LOFT (rump -> trunk -> neck -> head -> muzzle): rings swept between two side-profile
 *    rails, a dorsal rail D and a ventral rail V (both in the x = 0 plane). Every ring lies in the
 *    plane spanned by +X and (D - V), so two rings can only intersect if their D–V segments cross
 *    in the side view; the keyframes below are laid out so they never do (the trunk->neck and
 *    neck->head bends are "fans" pivoting about the inner side of the bend). The cross-section is a
 *    two-exponent superellipse with a vertical warp (moves the widest level), ridge/keel narrowing
 *    and gaussian lateral bulges; all keyframe values are interpolated with C1 splines.
 *  - HEAD: the front end of the main loft (rings perpendicular to the head axis, real side-profile
 *    rails: domed forehead, straight nasal bridge, deep jaw angle, slim lower jaw). From the mid-face
 *    on (MZ_F0) each ring's outline is the smooth union, in polar radius about a point inside both,
 *    of two sections (muzzleSec): U = face / upper lip and L = lower jaw / lower lip / chin. Behind
 *    the mouth corner they merge with a wide fillet; in front of it the fillet is ~2.5 mm, so the
 *    squarish upper lip overhangs the separately rounded lower lip and the two meet in a real
 *    concave mouth line (CREASE3, extracted from the union); the lower lip rounds off ~3 cm behind
 *    the blunt front of the upper lip. A HEAD SCULPT layer (headSculpt: a smooth displacement field
 *    in the head frame along the pre-sculpt normals) adds orbits / brows, frontal lump, cheeks,
 *    mandible border, jowls, throatlatch notch, the channel between the rami, a soft groove and a
 *    commissure pit along the mouth line, and the nostril slits with raised margins. Trunk / neck
 *    rings have 64 vertices, from the upper neck on 96 (zipped together); head rings are spaced by
 *    arc length with extra density along the mouth line (one vertex row runs exactly along it) and
 *    at the nostrils.
 *  - LEG LOFTS along each leg's soft-tissue centre line (4-extent cross-sections: front, back,
 *    lateral, medial), starting deep inside the trunk; TAIL loft; EARS; OSSICONES (lofts grafted
 *    onto the skull: their lowest rings follow the skull surface by ray casts, so the base flares
 *    out in a concave fillet that meets the skin tangentially; tapering shaft, domed knob under a
 *    black hair tuft);
 *    cloven HOOVES (matte horn, dusty toward the sole: vertex colours); EYES: eyeball + lashes in an
 *    eye group under the head bone, lids = shells skinned to four small lid bones (their own
 *    Skeleton, mesh 'lids') drawn with the coat material so the lid hair continues the face, with a
 *    thin bare dark margin (coat tint < -1); hair cards / strands for the mane (tinted by the coat
 *    pattern under it via G.coatSampler, ragged top), tail tuft, ossicone tufts; dark decals for the
 *    nostril slits and the lip crease (the shading inside the sculpted grooves).
 *  - SKIN WEIGHTS from the station (parametric position) along each loft: joints are placed at
 *    the station of the ring plane through each bone, and weights blend smoothly across each joint.
 *    Where meshes overlap (leg/tail roots inside the trunk) the weights are the same function of
 *    bind position for both meshes, so the overlapping skins deform identically (no sliding gaps).
 *  - COAT attribute (cellSize, plainness, tint) is one global function of bind position, so the
 *    procedural pattern is continuous wherever two meshes meet.
 */
(function () {
  'use strict';
  const G = window.G;

  /* ===================================================================== */
  /* Math helpers                                                          */
  /* ===================================================================== */
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const s01 = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
  const sstep = (a, b, x) => s01((x - a) / (b - a));
  const lerp = (a, b, t) => a + (b - a) * t;
  const sq = (x) => x * x;
  const len3 = (v) => Math.hypot(v[0], v[1], v[2]);
  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const mul3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const madd3 = (a, b, s) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm3 = (a) => { const l = len3(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const lerp3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
  function distN(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += sq(a[i] - b[i]); return Math.sqrt(s); }

  /** Centripetal Catmull–Rom between p1 and p2 (arrays of any dimension), u in [0, 1]. */
  function crPoint(p0, p1, p2, p3, u) {
    const t1 = Math.sqrt(Math.max(distN(p0, p1), 1e-7));
    const t2 = t1 + Math.sqrt(Math.max(distN(p1, p2), 1e-7));
    const t3 = t2 + Math.sqrt(Math.max(distN(p2, p3), 1e-7));
    const t = t1 + (t2 - t1) * u;
    const out = new Array(p1.length);
    for (let i = 0; i < p1.length; i++) {
      const a1 = ((t1 - t) * p0[i] + t * p1[i]) / t1;
      const a2 = ((t2 - t) * p1[i] + (t - t1) * p2[i]) / (t2 - t1);
      const a3 = ((t3 - t) * p2[i] + (t - t2) * p3[i]) / (t3 - t2);
      const b1 = ((t2 - t) * a1 + t * a2) / t2;
      const b2 = ((t3 - t) * a2 + (t - t1) * a3) / (t3 - t1);
      out[i] = ((t2 - t) * b1 + (t - t1) * b2) / (t2 - t1);
    }
    return out;
  }
  /** Point on a centripetal C-R spline through pts at parameter t in [0, n-1]. */
  function splineP(pts, t) {
    const n = pts.length;
    const k = clamp(Math.floor(t), 0, n - 2), u = clamp(t - k, 0, 1);
    const p1 = pts[k], p2 = pts[k + 1];
    const p0 = k > 0 ? pts[k - 1] : p1.map((v, i) => 2 * v - p2[i]);
    const p3 = k + 2 < n ? pts[k + 2] : p2.map((v, i) => 2 * v - p1[i]);
    return crPoint(p0, p1, p2, p3, u);
  }
  /** Monotone cubic Hermite (Fritsch–Carlson) through scalar keys at integer t. No overshoot. */
  function splineS(v, t) {
    const n = v.length;
    const k = clamp(Math.floor(t), 0, n - 2), u = clamp(t - k, 0, 1);
    const p1 = v[k], p2 = v[k + 1];
    const p0 = k > 0 ? v[k - 1] : 2 * p1 - p2;
    const p3 = k + 2 < n ? v[k + 2] : 2 * p2 - p1;
    const d = p2 - p1;
    let m1 = (p2 - p0) * 0.5, m2 = (p3 - p1) * 0.5;
    if ((p1 - p0) * d <= 0) m1 = 0;
    if ((p3 - p2) * d <= 0) m2 = 0;
    if (Math.abs(d) < 1e-12) { m1 = 0; m2 = 0; } else {
      const a = m1 / d, b = m2 / d, s = a * a + b * b;
      if (s > 9) { const tau = 3 / Math.sqrt(s); m1 = tau * a * d; m2 = tau * b * d; }
    }
    const u2 = u * u, u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * p1 + (u3 - 2 * u2 + u) * m1 + (-2 * u3 + 3 * u2) * p2 + (u3 - u2) * m2;
  }

  /* ===================================================================== */
  /* Cross-section                                                          */
  /* ===================================================================== */
  // Shape parameters (all interpolated along a loft):
  //  nT/nB  superellipse exponent of the upper/lower (front/back) half (2 = ellipse, >2 boxier)
  //  bias   vertical warp b' = b + bias(1-b^2): moves the widest level to b' = bias
  //  kt,t0  narrowing of the top (dorsal ridge / front edge) above level t0
  //  kb,b0  narrowing of the bottom (keel / tendon) below level -b0
  //  e1*,e2* lateral gaussian bulges: amplitude a, level v, width s
  const SHAPE_KEYS = ['nT', 'nB', 'bias', 'kt', 't0', 'kb', 'b0', 'e1a', 'e1v', 'e1s', 'e2a', 'e2v', 'e2s'];
  const SHAPE_DEF = { nT: 2.2, nB: 2.1, bias: 0, kt: 0, t0: 0.5, kb: 0, b0: 0.4, e1a: 0, e1v: 0.5, e1s: 0.2, e2a: 0, e2v: -0.5, e2s: 0.2 };

  /** Ring point at angle phi (0 = top/front, +pi/2 = +a side). Returns [a, b]. */
  function ringShape(phi, sp) {
    const c = Math.cos(phi), s = Math.sin(phi);
    const e = 2 / (c >= 0 ? sp.nT : sp.nB);
    let b = Math.sign(c) * Math.pow(Math.abs(c), e);
    let a = Math.sign(s) * Math.pow(Math.abs(s), e);
    b = b + sp.bias * (1 - b * b);
    let m = 1;
    if (sp.kt) m *= 1 - sp.kt * s01((b - sp.t0) / (1 - sp.t0));
    if (sp.kb) m *= 1 - sp.kb * s01((-b - sp.b0) / (1 - sp.b0));
    if (sp.e1a) m *= 1 + sp.e1a * Math.exp(-sq((b - sp.e1v) / sp.e1s));
    if (sp.e2a) m *= 1 + sp.e2a * Math.exp(-sq((b - sp.e2v) / sp.e2s));
    a *= m;
    return [a * (a >= 0 ? sp.lat : sp.med), b * (b >= 0 ? sp.top : sp.bot)];
  }

  /* ===================================================================== */
  /* Geometry accumulation                                                 */
  /* ===================================================================== */
  // coat attribute: (cellSize, plainness, tint, lineTone) — see coat.js
  const CD = 4;
  class Part {
    constructor(name, colDim) { this.name = name; this.pos = []; this.w = []; this.coat = []; this.uv = []; this.col = []; this.nrm = []; this.idx = []; this.colDim = colDim || 3; }
    get count() { return this.w.length; }
    vert(p, w, extra) {
      this.pos.push(p[0], p[1], p[2]);
      this.w.push(w);
      if (extra) {
        if (extra.coat) this.coat.push(extra.coat[0], extra.coat[1], extra.coat[2], extra.coat.length > 3 ? extra.coat[3] : 1);
        if (extra.uv) this.uv.push(extra.uv[0], extra.uv[1]);
        if (extra.col) { for (let k = 0; k < this.colDim; k++) this.col.push(k < extra.col.length ? extra.col[k] : 1); }
        if (extra.nrm) this.nrm.push(extra.nrm[0], extra.nrm[1], extra.nrm[2]);
      }
      return this.count - 1;
    }
    tri(a, b, c) { this.idx.push(a, b, c); }
    p(i) { return [this.pos[3 * i], this.pos[3 * i + 1], this.pos[3 * i + 2]]; }
    c(i) { return this.coat.slice(CD * i, CD * i + CD); }
  }
  // Connect closed rings (arrays of vertex indices, equal length) into a tube; outward winding
  // when ring order runs along +T and vertex order runs from the "top" toward the +a side.
  function tube(part, rings) {
    for (let i = 0; i + 1 < rings.length; i++) {
      const r0 = rings[i], r1 = rings[i + 1], M = r0.length;
      for (let j = 0; j < M; j++) {
        const j1 = (j + 1) % M;
        part.tri(r0[j], r1[j], r0[j1]);
        part.tri(r0[j1], r1[j], r1[j1]);
      }
    }
  }
  /** Connect two closed rings with different vertex counts (angles phiA / phiB in [0, 2pi), both
   *  starting at 0 and increasing), same winding as tube(): advance on whichever ring's next vertex
   *  comes first in angle. */
  function zipRings(part, ra, phiA, rb, phiB) {
    const na = ra.length, nb = rb.length;
    let a = 0, b = 0;
    const ang = (phi, n, k) => (k >= n ? 2 * Math.PI + phi[k - n] : phi[k]);
    while (a < na || b < nb) {
      const nextA = a < na ? ang(phiA, na, a + 1) : Infinity, nextB = b < nb ? ang(phiB, nb, b + 1) : Infinity;
      if (nextA <= nextB) { part.tri(ra[a % na], rb[b % nb], ra[(a + 1) % na]); a++; }
      else { part.tri(ra[a % na], rb[b % nb], rb[(b + 1) % nb]); b++; }
    }
  }
  function fanStart(part, pole, ring) { const M = ring.length; for (let j = 0; j < M; j++) part.tri(pole, ring[j], ring[(j + 1) % M]); }
  function fanEnd(part, ring, pole) { const M = ring.length; for (let j = 0; j < M; j++) part.tri(ring[j], pole, ring[(j + 1) % M]); }

  /** Duplicate vertices [v0, v1) and triangles [i0, i1) mirrored in x (left -> right side). */
  function mirrorRange(part, v0, v1, i0, i1, mirrorBone) {
    const off = part.count - v0;
    const hasCoat = part.coat.length > 0, hasUv = part.uv.length > 0, hasCol = part.col.length > 0, hasN = part.nrm.length > 0;
    const cdim = part.colDim;
    for (let v = v0; v < v1; v++) {
      part.pos.push(-part.pos[3 * v], part.pos[3 * v + 1], part.pos[3 * v + 2]);
      part.w.push(part.w[v].map((e) => [mirrorBone[e[0]], e[1]]));
      if (hasCoat) for (let k = 0; k < CD; k++) part.coat.push(part.coat[CD * v + k]);
      if (hasUv) part.uv.push(part.uv[2 * v], part.uv[2 * v + 1]);
      if (hasCol) for (let k = 0; k < cdim; k++) part.col.push(part.col[cdim * v + k]);
      if (hasN) part.nrm.push(-part.nrm[3 * v], part.nrm[3 * v + 1], part.nrm[3 * v + 2]);
    }
    for (let i = i0; i < i1; i += 3) part.idx.push(part.idx[i] + off, part.idx[i + 2] + off, part.idx[i + 1] + off);
  }

  /** Weight maps ([[bone, w], ...]) -> top-4 normalized skinIndex / skinWeight arrays. */
  function packWeights(list) {
    const n = list.length, si = new Uint16Array(n * 4), sw = new Float32Array(n * 4);
    const acc = new Map();
    for (let i = 0; i < n; i++) {
      acc.clear();
      for (const e of list[i]) if (e[1] > 1e-6) acc.set(e[0], (acc.get(e[0]) || 0) + e[1]);
      const arr = Array.from(acc.entries()).sort((a, b) => b[1] - a[1]).slice(0, 4);
      let s = 0;
      for (const e of arr) s += e[1];
      if (!(s > 0)) { arr.length = 0; arr.push([0, 1]); s = 1; }
      for (let k = 0; k < arr.length; k++) { si[i * 4 + k] = arr[k][0]; sw[i * 4 + k] = arr[k][1] / s; }
    }
    return { si, sw };
  }
  function mixW(wa, wb, t) {
    if (t <= 0) return wa;
    if (t >= 1) return wb;
    const out = [];
    for (const e of wa) out.push([e[0], e[1] * (1 - t)]);
    for (const e of wb) out.push([e[0], e[1] * t]);
    return out;
  }

  function toGeometry(THREE, part) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(part.pos, 3));
    if (part.coat.length) g.setAttribute('coat', new THREE.Float32BufferAttribute(part.coat, CD));
    if (part.uv.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(part.uv, 2));
    if (part.col.length) g.setAttribute('color', new THREE.Float32BufferAttribute(part.col, part.colDim));
    const { si, sw } = packWeights(part.w);
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
    g.setIndex(part.count > 65535 ? new THREE.Uint32BufferAttribute(part.idx, 1) : new THREE.Uint16BufferAttribute(part.idx, 1));
    if (part.nrm.length === part.pos.length) g.setAttribute('normal', new THREE.Float32BufferAttribute(part.nrm, 3));
    else g.computeVertexNormals();
    return g;
  }

  /* ===================================================================== */
  /* Lofts: rings with frames + station; weights by station                */
  /* ===================================================================== */
  // A loft is { rings: [{c, T, A, B, st, sp, verts?}], ... } where c = centre, T = unit tangent
  // (direction of increasing station), A/B = side/up axes of the ring plane, st = station (m).

  /** Station of point p along a loft: interpolated between the two ring planes enclosing p. */
  // Candidates: every pair of consecutive ring planes that brackets p, plus extrapolation before
  // the first / after the last ring; the candidate whose interpolated centre is nearest p wins
  // (a curved loft, e.g. the tail, can put p "behind" the first ring plane yet far down the loft).
  function stationOf(loft, p) {
    const R = loft.rings, n = R.length;
    let prev = dot3(sub3(p, R[0].c), R[0].T);
    let best = null, bestD = Infinity;
    if (prev < 0) { bestD = len3(sub3(p, R[0].c)); best = R[0].st + prev; }
    for (let i = 0; i + 1 < n; i++) {
      const cur = dot3(sub3(p, R[i + 1].c), R[i + 1].T);
      if (prev >= 0 && cur < 0) {
        const f = prev / (prev - cur);
        const c = lerp3(R[i].c, R[i + 1].c, f);
        const d = len3(sub3(p, c));
        if (d < bestD) { bestD = d; best = lerp(R[i].st, R[i + 1].st, f); }
      }
      prev = cur;
    }
    if (prev >= 0) {
      const d = len3(sub3(p, R[n - 1].c));
      if (d < bestD) { bestD = d; best = R[n - 1].st + prev; }
    }
    return best;
  }

  /** Chain = weighted bones with joint stations and blend half-widths. */
  function chainWeights(ch, st) {
    const out = [];
    let prevT = 1;
    const n = ch.bones.length;
    for (let k = 1; k <= n; k++) {
      const t = k < n ? sstep(ch.js[k] - ch.win[k], ch.js[k] + ch.win[k], st) : 0;
      const w = prevT - t;
      if (w > 1e-6) out.push([ch.bones[k - 1], w]);
      prevT = t;
    }
    return out;
  }

  /* ===================================================================== */
  /* MAIN LOFT keyframes                                                   */
  /* ===================================================================== */
  // Side-view helpers, coordinates [z, y].
  const HB = [2.05, 4.22], HF = [0.837, -0.548], HU = [0.548, 0.837]; // head bone, head fwd/up
  const hf = (f, u) => [HB[0] + f * HF[0] + u * HU[0], HB[1] + f * HF[1] + u * HU[1]];
  const N1 = [0.98, 2.72], NA = [0.5809, 0.8139], NN = [-0.8139, 0.5809]; // neck1, neck axis, dorsal normal
  const nk = (a, o) => [N1[0] + a * NA[0] + o * NN[0], N1[1] + a * NA[1] + o * NN[1]];

  function K(D, V, w, o) { return Object.assign({ D, V, w, ds: 0.04 }, SHAPE_DEF, o || {}); }
  function neckK(a, od, ov, w, o) { return K(nk(a, od), nk(a, -ov), w, Object.assign({ nT: 2.0, nB: 2.15, bias: -0.14, kt: 0.34, t0: 0.25, e2a: 0.05, e2v: -0.55, e2s: 0.3, ds: 0.032 }, o)); }
  function headK(f, ud, uv, w, o) { return K(hf(f, ud), hf(f, uv), w, Object.assign({ ds: 0.012 }, o)); }

  /* --------------------------------------------------------------------- */
  /* MUZZLE: union of two bodies per ring (head frame f / u / x)            */
  /* --------------------------------------------------------------------- */
  // From f = MZ_F0 on, a head ring's outline is the smooth union (in polar radius about the ring
  // centre) of two cross-sections: U = face / upper lip (top line -> its own bottom) and L = lower
  // jaw / lower lip / chin. Behind the mouth corner the two merge with a wide fillet (one smooth
  // section: rounded-trapezoid face over a narrower lower jaw); in front of it the fillet is only
  // ~2.5 mm, so the upper lip overhangs the separately rounded lower lip and the two meet in a real
  // concave crease (the mouth line). The lower lip rounds off ~3 cm behind the front of the upper
  // lip; the upper lip closes in a blunt, slightly squarish rounded end (no cap, no step).
  const MZ_F0 = 0.38, F_TIP = 0.692, U_TC = -0.018, F_LR = 0.644, F_LF = 0.664, F_TR = 0.612;
  const MZ = {
    // dorsal line: straight / slightly dished nasal bridge, gentle rise over the nostrils
    top: [[0.38, 0.097], [0.42, 0.089], [0.46, 0.0815], [0.50, 0.075], [0.54, 0.0695], [0.57, 0.0662], [0.59, 0.0648], [0.605, 0.0644], [0.612, 0.0643]],
    // ventral line (bottom of the lower jaw): chin bump ~0.60, mentolabial dip ~0.627, lower lip
    V: [[0.38, -0.099], [0.42, -0.0945], [0.45, -0.0918], [0.50, -0.0885], [0.55, -0.0862], [0.585, -0.0858], [0.60, -0.0868], [0.613, -0.0866], [0.627, -0.0836], [0.636, -0.0843], [0.644, -0.0856]],
    gap: [[0.43, 0.0], [0.47, 0.012], [0.49, 0.019], [0.51, 0.0168], [0.53, 0.0145], [0.60, 0.0145], [0.645, 0.0142]], // U bottom above V
    w: [[0.38, 0.078], [0.42, 0.0725], [0.46, 0.068], [0.50, 0.065], [0.54, 0.0642], [0.58, 0.0655], [0.61, 0.0678], [0.635, 0.0694], [0.645, 0.0694]],
    Ltop: [[0.40, -0.062], [0.46, -0.048], [0.49, -0.044], [0.52, -0.048], [0.55, -0.051], [0.60, -0.053], [0.645, -0.0545]],
    Lc: [[0.40, -0.078], [0.46, -0.0645], [0.49, -0.0598], [0.52, -0.0618], [0.55, -0.064], [0.60, -0.0655], [0.625, -0.0665], [0.645, -0.0678]], // widest level of L
    Lw: [[0.38, 0.03], [0.44, 0.041], [0.47, 0.050], [0.49, 0.054], [0.51, 0.0515], [0.55, 0.0475], [0.60, 0.046], [0.63, 0.045], [0.644, 0.043]],
    Lin: [[0.38, 0.008], [0.44, 0.0]],                  // L tucked inside U where it starts
    nT: [[0.38, 2.4], [0.45, 2.4], [0.60, 2.7], [0.64, 2.8]],
    nB: [[0.38, 2.3], [0.45, 2.4], [0.50, 2.8], [0.62, 2.9]],
    bias: [[0.38, -0.12], [0.45, -0.17], [0.52, -0.12], [0.63, -0.06]],
    kt: [[0.38, 0.2], [0.45, 0.24], [0.55, 0.2], [0.62, 0.1]],
    t0: [[0.38, 0.22], [0.45, 0.2], [0.55, 0.25], [0.62, 0.35]],
    kb: [[0.38, 0.34], [0.44, 0.3], [0.48, 0.0]],
    k: [[0.40, 0.02], [0.475, 0.02], [0.50, 0.004], [0.52, 0.0025], [0.66, 0.0025]], // fillet
  };
  /** Monotone cubic (Fritsch–Carlson) through [[x, y], ...], clamped outside. */
  function tabS(T, x) {
    const n = T.length;
    if (x <= T[0][0]) return T[0][1];
    if (x >= T[n - 1][0]) return T[n - 1][1];
    let k = 0;
    while (k < n - 2 && x > T[k + 1][0]) k++;
    const sl = (i) => (T[i + 1][1] - T[i][1]) / (T[i + 1][0] - T[i][0]);
    const tg = (i) => {
      if (i === 0) return sl(0);
      if (i === n - 1) return sl(n - 2);
      const d0 = sl(i - 1), d1 = sl(i);
      if (d0 * d1 <= 0) return 0;
      const h0 = T[i][0] - T[i - 1][0], h1 = T[i + 1][0] - T[i][0];
      return 3 * (h0 + h1) / ((2 * h1 + h0) / d0 + (h1 + 2 * h0) / d1);
    };
    const h = T[k + 1][0] - T[k][0], t = (x - T[k][0]) / h, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * T[k][1] + (t3 - 2 * t2 + t) * h * tg(k) + (-2 * t3 + 3 * t2) * T[k + 1][1] + (t3 - t2) * h * tg(k + 1);
  }
  /** Superellipse-style rounding factor: 1 up to f0, -> 0 at f1 (exponent p). */
  const rndF = (f, f0, f1, p) => (f <= f0 ? 1 : Math.pow(Math.max(0, 1 - Math.pow(Math.min(1, (f - f0) / (f1 - f0)), p)), 1 / p));
  /** Muzzle section at head f: U and L as ringShape parameter sets (+ c = centre u), fillet k. */
  function muzzleSec(f) {
    const T = (key) => tabS(MZ[key], f);
    const top = U_TC + (T('top') - U_TC) * rndF(f, F_TR, F_TIP, 2.5);
    const V = T('V');
    const ub = U_TC - (U_TC - (V + T('gap'))) * rndF(f, 0.65, F_TIP, 2.7);
    const w = T('w') * rndF(f, 0.645, F_TIP, 2.8);
    const hU = (top - ub) / 2;
    const U = Object.assign({}, SHAPE_DEF, { nT: T('nT'), nB: T('nB'), bias: T('bias'), kt: T('kt'), t0: T('t0'), kb: T('kb'), b0: 0.12, lat: w, med: w, top: hU, bot: hU, c: (top + ub) / 2 });
    let L = null;
    const rho = rndF(f, F_LR, F_LF, 2.0);
    if (rho > 2e-3) {
      const lin = T('Lin'), lc = T('Lc'), lw = (T('Lw') - lin) * rho;
      L = Object.assign({}, SHAPE_DEF, { nT: 2.2, nB: 2.3, kb: 0.25, b0: 0.3, lat: lw, med: lw, top: T('Ltop') - lc, bot: (lc - V - lin) * rho, c: lc });
    }
    return { f, top, bot: L ? Math.min(ub, L.c - L.bot) : ub, U, L, k: T('k') };
  }
  const NTH = 360;   // polar bins over [0, pi]
  /** Outer envelope r(theta) about (x 0, u uc) of a ringShape outline (theta 0 = up). */
  function polarEnv(sp, uc, out) {
    out.fill(0);
    const NP = 300;
    let t0 = 0, r0 = 0;
    for (let i = 0; i <= NP; i++) {
      const ab = ringShape((i / NP) * Math.PI, sp);
      const x = i === 0 || i === NP ? 0 : Math.abs(ab[0]), u = sp.c + ab[1] - uc;
      const t1 = Math.atan2(x, u), r1 = Math.hypot(x, u);
      if (i > 0) {
        const lo = Math.min(t0, t1), hi = Math.max(t0, t1);
        for (let k = Math.max(0, Math.ceil((lo / Math.PI) * NTH)); k <= Math.min(NTH, Math.floor((hi / Math.PI) * NTH)); k++) {
          const th = (k / NTH) * Math.PI;
          const r = hi - lo < 1e-12 ? Math.max(r0, r1) : lerp(r0, r1, (th - t0) / (t1 - t0));
          if (r > out[k]) out[k] = r;
        }
      }
      t0 = t1; r0 = r1;
    }
    // (a shape that does not contain the centre leaves the bins it does not cover at 0)
    return out;
  }
  /** Polynomial smooth maximum (fillet of width k). */
  function smaxK(a, b, k) { const h = clamp(0.5 + (0.5 * (a - b)) / k, 0, 1); return b + (a - b) * h + k * h * (1 - h); }
  /** Union outline of a muzzle section about the polar origin (x 0, u uc): {r, rU, rL, crease: {th, x, u} | null}. */
  function muzzlePolar(ms, uc) {
    const rU = polarEnv(ms.U, uc, new Float32Array(NTH + 1));
    const r = new Float32Array(NTH + 1);
    let rL = null, crease = null;
    if (ms.L) {
      rL = polarEnv(ms.L, uc, new Float32Array(NTH + 1));
      for (let k = 0; k <= NTH; k++) r[k] = rL[k] > 0 ? smaxK(rU[k], rL[k], ms.k) : rU[k];
      for (let k = 1; k <= NTH; k++) {
        const d0 = rL[k - 1] - rU[k - 1], d1 = rL[k] - rU[k];
        if (rL[k - 1] > 0 && rL[k] > 0 && d0 < 0 && d1 >= 0) {
          const t = -d0 / (d1 - d0), th = ((k - 1 + t) / NTH) * Math.PI, rr = lerp(r[k - 1], r[k], t);
          crease = { th, x: rr * Math.sin(th), u: uc + rr * Math.cos(th) };
          break;
        }
      }
    } else r.set(rU);
    return { r, rU, rL, crease };
  }
  /** Linear lookup in a polar table at theta in [0, pi]. */
  function polarAt(tab, th) {
    const x = clamp(th / Math.PI, 0, 1) * NTH, k = Math.min(NTH - 1, Math.floor(x));
    return lerp(tab[k], tab[k + 1], x - k);
  }

  function mainKeys() {
    const k = [];
    // --- rump & trunk (vertical rings) ---
    k.push(K([-1.222, 2.43], [-1.222, 2.16], 0.10, { nT: 2.1, nB: 2.0, kb: 0.2, ds: 0.03 }));
    k.push(K([-1.175, 2.495], [-1.175, 2.08], 0.185, { kt: 0.04, kb: 0.25, bias: 0.08, ds: 0.035 }));
    k.push(K([-1.085, 2.553], [-1.085, 2.015], 0.265, { kt: 0.06, kb: 0.25, bias: 0.12, e1a: 0.07, e1v: 0.7, e1s: 0.15 }));
    k.push(K([-0.94, 2.59], [-0.94, 1.972], 0.33, { kt: 0.08, kb: 0.2, bias: 0.12, e1a: 0.08, e1v: 0.72, e1s: 0.14 }));
    k.push(K([-0.75, 2.62], [-0.75, 1.938], 0.365, { kt: 0.1, kb: 0.12, bias: 0.04, e1a: 0.04, e1v: 0.75, e1s: 0.15 }));
    k.push(K([-0.45, 2.655], [-0.45, 1.888], 0.395, { kt: 0.12, t0: 0.55, kb: 0.05, bias: -0.06 }));
    k.push(K([-0.15, 2.705], [-0.15, 1.824], 0.415, { kt: 0.12, t0: 0.55, kb: 0.05, bias: -0.13 }));
    k.push(K([0.12, 2.79], [0.12, 1.784], 0.412, { kt: 0.15, t0: 0.5, kb: 0.1, bias: -0.1 }));
    k.push(K([0.37, 2.895], [0.37, 1.754], 0.385, { kt: 0.22, t0: 0.5, kb: 0.2, bias: -0.06 }));
    k.push(K([0.58, 2.965], [0.58, 1.74], 0.352, { kt: 0.3, t0: 0.45, kb: 0.3, bias: -0.02 }));
    // --- trunk -> neck fan (pivots about the dorsal concavity in front of the withers) ---
    const J = { kt: 0.3, t0: 0.42, kb: 0.3, bias: 0.0, ds: 0.04 };
    k.push(K([0.70, 2.968], [0.76, 1.765], 0.328, J));
    k.push(K([0.79, 2.975], [0.905, 1.865], 0.298, J));
    k.push(K([0.865, 2.995], [1.005, 2.02], 0.268, Object.assign({}, J, { kb: 0.26 })));
    k.push(K([0.93, 3.025], [1.065, 2.20], 0.243, Object.assign({}, J, { kb: 0.18, bias: -0.05 })));
    k.push(K([0.99, 3.07], [1.13, 2.37], 0.226, Object.assign({}, J, { kb: 0.08, bias: -0.1, t0: 0.35 })));
    k.push(K([1.02, 3.10], [1.21, 2.52], 0.212, Object.assign({}, J, { kb: 0.02, bias: -0.12, t0: 0.3 })));
    k.push(K([1.035, 3.12], [1.30, 2.66], 0.202, { nT: 2.0, nB: 2.15, kt: 0.32, t0: 0.28, bias: -0.14, e2a: 0.05, e2v: -0.55, e2s: 0.3 }));
    k.push(K([1.047, 3.138], [1.38, 2.77], 0.195, { nT: 2.0, nB: 2.15, kt: 0.34, t0: 0.25, bias: -0.14, e2a: 0.05, e2v: -0.55, e2s: 0.3 }));
    // --- neck (rings perpendicular to the neck axis) ---
    // (neck2..neck4 about 10% deeper and wider than the reference minimum: real necks are muscular)
    k.push(neckK(0.40, 0.196, 0.309, 0.196));
    k.push(neckK(0.62, 0.179, 0.277, 0.180));
    k.push(neckK(0.85, 0.159, 0.236, 0.160));
    k.push(neckK(1.05, 0.144, 0.209, 0.145));
    k.push(neckK(1.22, 0.133, 0.187, 0.135, { e2a: 0.03 }));
    k.push(neckK(1.38, 0.125, 0.173, 0.126, { e2a: 0.02 }));
    // --- neck -> head fan (pivots about the throatlatch) ---
    // The throat narrows into the throatlatch: the fan's ventral rail climbs the throat into a
    // notch behind the jaw angle (f ~0.06, u ~-0.135 in the head frame), from where the head's
    // ventral line drops again around the jowl (see the head keys).
    const H = { nT: 2.1, nB: 2.1, bias: -0.05, kt: 0.25, t0: 0.3, ds: 0.02 };
    k.push(K([1.785, 4.055], [1.962, 3.858], 0.117, H));
    k.push(K([1.885, 4.17], [1.985, 3.95], 0.106, H));
    k.push(K([1.975, 4.262], [1.995, 4.015], 0.101, Object.assign({}, H, { kt: 0.15, bias: 0.0, ds: 0.014 })));
    k.push(K([2.055, 4.315], [2.005, 4.045], 0.099, Object.assign({}, H, { kt: 0.05, bias: 0.05, ds: 0.011 })));
    k.push(K(hf(-0.005, 0.135), hf(0.058, -0.142), 0.1, { nT: 2.4, nB: 2.3, bias: 0.06, kb: 0.1, b0: 0.3, ds: 0.009 }));
    k.push(K(hf(0.05, 0.143), hf(0.074, -0.146), 0.102, { nT: 2.5, nB: 2.5, bias: 0.04, kb: 0.1, b0: 0.3, ds: 0.008 }));
    // --- head (rings perpendicular to the head axis) ---
    // Dorsal line: broad skull top at the ossicones, domed forehead between the eyes (the median
    // frontal lump is sculpted on top), then a long straight-to-slightly-dished nasal bridge that
    // rises gently into the muzzle. Ventral line: deep jaw angle (jowl) below/behind the eye, then a
    // nearly straight jaw line narrowing to a slim chin; the lower lip is set back under the
    // overhanging upper lip (the ventral rail steps up at the mouth, f ~0.62).
    // Cross-sections: square-ish skull with wide-set jaw rami at the back; widest at the orbits
    // (sculpted orbit domes on top of that); a rounded-trapezoid nasal region (narrow ridge, wide
    // at the upper-tooth level, narrower lower jaw); the muzzle widens again (pear from the front).
    const HK = [
      // f      uD      uV      w       shape
      [0.10, 0.146, -0.152, 0.102, { nT: 2.5, nB: 2.5, bias: 0.0, kb: 0.1, b0: 0.4, ds: 0.007 }],
      [0.14, 0.146, -0.153, 0.107, { nT: 2.6, nB: 2.4, bias: 0.04, kb: 0.15, b0: 0.3, e1a: 0.03, e1v: 0.45, e1s: 0.25, ds: 0.007 }],
      [0.18, 0.143, -0.141, 0.110, { nT: 2.7, nB: 2.4, bias: 0.1, kb: 0.2, b0: 0.2, e1a: 0.05, e1v: 0.42, e1s: 0.25, ds: 0.007 }],
      [0.22, 0.138, -0.129, 0.110, { nT: 2.8, nB: 2.3, bias: 0.15, kb: 0.28, b0: 0.08, e1a: 0.05, e1v: 0.42, e1s: 0.25, ds: 0.007 }],
      [0.265, 0.128, -0.119, 0.099, { nT: 2.7, nB: 2.3, bias: 0.1, kb: 0.3, b0: 0.05, e1a: 0.02, e1v: 0.42, e1s: 0.25, ds: 0.007 }],
      [0.315, 0.1135, -0.109, 0.085, { nT: 2.5, nB: 2.3, bias: 0.0, kt: 0.1, t0: 0.35, kb: 0.3, b0: 0.08, ds: 0.007 }],
    ];
    for (const [f, ud, uv, w, o] of HK) k.push(headK(f, ud, uv, w, o));
    // muzzle region (union rings, see muzzleSec): keys only carry the rails (dorsal line, union
    // bottom), ring spacing and U's shape (the union replaces the keyed section from MZ_F0 on)
    const mzKey = (f, ds) => {
      const m = muzzleSec(f), U = m.U;
      k.push(headK(f, m.top, m.bot, U.lat, { nT: U.nT, nB: U.nB, bias: U.bias, kt: U.kt, t0: U.t0, kb: U.kb, b0: U.b0, ds }));
    };
    const dsAt = (f) => tabS([[0.38, 0.007], [0.45, 0.006], [0.50, 0.005], [0.55, 0.0045], [0.585, 0.004], [0.61, 0.0035], [0.63, 0.003]], f);
    for (let f = MZ_F0; f < 0.6375; f += 0.0125) mzKey(f, dsAt(f));
    for (let f = 0.64; f < 0.6555; f += 0.004) mzKey(f, 0.003);
    // tip: keys spaced by the angle of the dorsal rounding (all three roundings close at F_TIP)
    for (let i = 0; i <= 16; i++) {
      const th = 0.25 + (i / 16) * 1.25;
      const f = F_TR + (F_TIP - F_TR) * Math.pow(Math.sin(th), 2 / 2.5);
      if (f > 0.6575) mzKey(f, 0.003);
    }
    return k;
  }

  /** Build main-loft rings (side-view rails D/V -> planar rings containing +X). */
  function buildMainRings(M) {
    const keys = mainKeys();
    const nK = keys.length;
    const Dp = keys.map((k) => k.D), Vp = keys.map((k) => k.V);
    const S = {};
    for (const nm of SHAPE_KEYS.concat(['w', 'ds'])) S[nm] = keys.map((k) => k[nm]);
    // Dense sampling -> cumulative "ring budget" (outer side of bends gets enough rings).
    const SUB = 48, NS = (nK - 1) * SUB;
    const ts = [0], cum = [0];
    let pD = splineP(Dp, 0), pV = splineP(Vp, 0);
    for (let i = 1; i <= NS; i++) {
      const t = i / SUB;
      const D = splineP(Dp, t), V = splineP(Vp, t);
      const step = Math.max(distN(D, pD), distN(V, pV));
      cum.push(cum[i - 1] + step / splineS(S.ds, t - 0.5 / SUB));
      ts.push(t);
      pD = D; pV = V;
    }
    const nR = Math.max(4, Math.round(cum[NS]));
    const rings = [];
    let seg = 0, st = 0, prevC = null;
    for (let r = 0; r <= nR; r++) {
      const target = (r / nR) * cum[NS];
      while (seg < NS - 1 && cum[seg + 1] < target) seg++;
      const f = (target - cum[seg]) / Math.max(1e-9, cum[seg + 1] - cum[seg]);
      const t = lerp(ts[seg], ts[seg + 1], clamp(f, 0, 1));
      const D = splineP(Dp, t), V = splineP(Vp, t);
      const sp = {};
      for (const nm of SHAPE_KEYS) sp[nm] = splineS(S[nm], t);
      const w = splineS(S.w, t);
      const dz = D[0] - V[0], dy = D[1] - V[1], dl = Math.hypot(dz, dy);
      const h = dl / 2;
      sp.top = sp.bot = h; sp.lat = sp.med = w;
      const c = [0, (D[1] + V[1]) / 2, (D[0] + V[0]) / 2];
      const B = [0, dy / dl, dz / dl];        // ring up axis (towards D)
      const A = [1, 0, 0];                    // side axis
      const T = [0, -B[2], B[1]];             // = A x B (forward along the loft)
      if (prevC) st += 0.5 * (distN(D, rings[r - 1].D) + distN(V, rings[r - 1].V));
      const ring = { t, D, V, c, A, B, T, sp, st, w, h };
      // muzzle rings: outline = union of U and L about the ring centre (head frame)
      const hz = c[2] - HB[0], hy = c[1] - HB[1];
      const fh = (hz * HF[0] + hy * HF[1]) / (HF[0] * HF[0] + HF[1] * HF[1]), uh = (hz * HU[0] + hy * HU[1]) / (HU[0] * HU[0] + HU[1] * HU[1]);
      if (fh >= MZ_F0 && fh < 1) {
        // (polar origin inside both bodies, on L's widest level: the union of two star-shaped
        // sections about a common point is star-shaped, so the crease is a clean concave corner
        // even where the lower lip tucks in under the overhanging upper lip)
        const ms = muzzleSec(fh), uo = ms.L ? clamp(ms.L.c, ms.U.c - 0.8 * ms.U.bot, ms.U.c + 0.5 * ms.U.top) : ms.U.c;
        ring.fh = fh; ring.ms = ms; ring.mz = muzzlePolar(ms, uo); ring.mzOff = uo - uh;
      }
      rings.push(ring);
      prevC = c;
    }
    return { rings, keys };
  }

  /* ===================================================================== */
  /* HEAD SCULPT: smooth displacement field in the head frame               */
  /* ===================================================================== */
  // The main loft gives the head its overall profile and cross-sections; this layer adds the local
  // anatomy: orbit domes and brows, frontal lump, cheek (masseter), the mandible's posterior border
  // with the hollow behind it, the jowl at the jaw angle, the throatlatch notch, the channel between
  // the mandible rami, the mouth crease with the upper-lip roll over it, lower lip and chin, and the
  // nostril slits with their raised margins. Every term is a smooth bump / crease applied along the
  // pre-sculpt surface normal, small against its own width and the local curvature radius, so the
  // surface stays manifold and free of self-intersection. Coordinates: f (head forward), u (head
  // up), ax = |x|; the normal in the head frame (nf, nu, nx), nx > 0 = outward on the own side.
  const H3m = [0, HB[1], HB[0]], F3m = [0, HF[1], HF[0]], U3m = [0, HU[1], HU[0]];
  const toHead = (p) => { const d = sub3(p, H3m); return [dot3(d, F3m), dot3(d, U3m), p[0]]; };
  const fromHead = (f, u, x) => [x, H3m[1] + f * F3m[1] + u * U3m[1], H3m[2] + f * F3m[2] + u * U3m[2]];
  const gau = (z) => Math.exp(-z * z);
  /** Distance from point q to a polyline (arrays of equal dimension). */
  function polyDist(pts, q) {
    let best = Infinity;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      let ab = 0, aq = 0;
      for (let k = 0; k < q.length; k++) { ab += sq(b[k] - a[k]); aq += (q[k] - a[k]) * (b[k] - a[k]); }
      const t = clamp(aq / Math.max(ab, 1e-12), 0, 1);
      let d = 0;
      for (let k = 0; k < q.length; k++) d += sq(q[k] - (a[k] + (b[k] - a[k]) * t));
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }
  // Mouth corner (the mouth line itself comes from the muzzle union: CREASE3 in createGiraffe)
  const CREASE_F0 = 0.488;
  // Mandible: posterior border of the ramus (angle -> condyle) and the hollow behind it.
  const JAWBORDER = [[0.128, -0.163], [0.104, -0.145], [0.09, -0.115], [0.084, -0.08], [0.086, -0.045], [0.094, -0.02]];
  const JAWHOLLOW = JAWBORDER.map(([f, u], i) => [f - 0.03 + 0.006 * (i / 5), u - 0.004]);

  /** Displacement (m, along the outward normal) at head-frame point (f, u, ax), normal (nf, nu, nx). */
  function headSculpt(f, u, ax, nf, nu, nx, ctx) {
    if (f < -0.12 || f > 0.72 || u < -0.32) return 0;
    const side = sstep(0.15, 0.55, nx);                 // lateral surfaces
    const top = sstep(0.25, 0.7, nu), bottom = sstep(0.2, 0.65, -nu);
    const E = ctx.eye;                                   // eye (f, u)
    let d = 0;
    // --- orbit: rounded bulge carrying the eye, a soft brow above it, hollows around ---
    d += 0.010 * gau((f - E[0]) / 0.048) * gau((u - E[1]) / 0.042) * side;
    d += 0.005 * gau((f - E[0] + 0.012) / 0.05) * gau((u - E[1] - 0.05) / 0.02) * sstep(-0.1, 0.35, nx);
    d -= 0.004 * gau((f - E[0] + 0.075) / 0.03) * gau((u - E[1] - 0.02) / 0.035) * side;   // temporal hollow
    d -= 0.006 * gau((f - E[0] - 0.09) / 0.035) * gau((u - E[1] + 0.03) / 0.05) * side;    // face narrows in front
    d -= 0.003 * gau((f - E[0] - 0.035) / 0.03) * gau((u - E[1] + 0.065) / 0.02) * side;   // below the eye
    // --- frontal (median) lump between / just in front of the eyes ---
    d += 0.008 * gau((f - 0.255) / 0.035) * gau(ax / 0.028) * top;
    // --- cheek (masseter) below the eye ---
    d += 0.008 * gau((f - 0.175) / 0.055) * gau((u + 0.068) / 0.04) * side;
    // --- mandible: posterior border ridge, hollow behind it, jowl at the angle ---
    const jb = polyDist(JAWBORDER, [f, u]), jh = polyDist(JAWHOLLOW, [f, u]);
    d += 0.0035 * gau(jb / 0.012) * side;
    d -= 0.007 * gau(jh / 0.016) * sstep(-0.2, 0.4, nx);
    d += 0.005 * gau((f - 0.12) / 0.035) * gau((u + 0.155) / 0.025) * sstep(0.0, 0.5, 0.5 * nx - 0.85 * nu);
    // --- throatlatch notch: the throat meets the head behind the jaw angle ---
    d -= 0.008 * gau((f - 0.058) / 0.022) * gau((u + 0.14) / 0.024) * sstep(-0.3, 0.2, -nu - 0.3 * nf);
    // --- channel between the mandible rami (seen from below), the rami a little rounded out ---
    d -= 0.0075 * gau(ax / 0.024) * sstep(0.1, 0.19, f) * sstep(0.5, 0.34, f) * bottom;
    d += 0.002 * gau((ax - 0.045) / 0.014) * sstep(0.12, 0.2, f) * sstep(0.48, 0.34, f) * bottom;
    // --- mouth: a soft groove along the mouth line (the concave crease itself is the union of the
    // two muzzle bodies), a small commissure pit at the corner ---
    if (f > 0.42 && ctx.crease) {
      const dc = polyDist(ctx.crease, [f, u, ax]);
      d -= 0.0016 * gau(dc / 0.0032) * sstep(CREASE_F0 - 0.006, CREASE_F0 + 0.012, f);
      const C0 = ctx.corner;
      d -= 0.0028 * gau(Math.hypot(f - C0[0] + 0.004, u - C0[1] + 0.0025) / 0.0065) * side;
      // nostrils: indented slit with a raised muscular margin (difference of gaussians)
      if (ctx.nostril) {
        const dn = polyDist(ctx.nostril, [f, u, ax]);
        d += 0.0048 * gau(dn / 0.0105) - 0.0085 * gau(dn / 0.0048);
      }
    }
    return d;
  }

  /* ===================================================================== */
  /* LEG / TAIL / small lofts (3D centre line + 4-extent sections)         */
  /* ===================================================================== */
  // station: { c:[x,y,z], fr, bk, lat, med, (shape keys), ds, att }
  function LS(c, fr, bk, lat, med, o) { return Object.assign({ c, fr, bk, lat, med, ds: 0.03, att: 1 }, SHAPE_DEF, { nT: 2.2, nB: 2.2 }, o || {}); }

  function frontLegStations() {
    return [
      LS([0.215, 2.78, 0.53], 0.09, 0.09, 0.05, 0.05, { ds: 0.05, att: 0.25 }),
      LS([0.250, 2.56, 0.63], 0.19, 0.17, 0.085, 0.08, { ds: 0.05, att: 0.55 }),
      LS([0.278, 2.25, 0.73], 0.215, 0.235, 0.10, 0.09, { ds: 0.045, att: 0.9 }),
      LS([0.292, 1.98, 0.715], 0.17, 0.215, 0.098, 0.09, { ds: 0.04 }),
      LS([0.298, 1.79, 0.68], 0.125, 0.15, 0.088, 0.08, { ds: 0.032 }),
      LS([0.300, 1.63, 0.665], 0.097, 0.115, 0.08, 0.072, { ds: 0.03, kb: 0.15, b0: 0.3 }),
      LS([0.300, 1.40, 0.675], 0.074, 0.068, 0.065, 0.059, { ds: 0.035, nB: 2.1 }),
      LS([0.295, 1.13, 0.690], 0.055, 0.054, 0.053, 0.049, { ds: 0.03, kb: 0.1 }),
      LS([0.290, 0.99, 0.700], 0.062, 0.067, 0.066, 0.06, { ds: 0.014, nT: 2.7, nB: 2.6 }),
      LS([0.290, 0.88, 0.703], 0.049, 0.055, 0.048, 0.045, { ds: 0.02, nT: 2.4, kb: 0.15 }),
      LS([0.290, 0.62, 0.705], 0.046, 0.052, 0.042, 0.041, { ds: 0.035, nT: 2.5, kb: 0.25, b0: 0.2 }),
      LS([0.290, 0.37, 0.705], 0.047, 0.055, 0.044, 0.043, { ds: 0.025, nT: 2.4, kb: 0.2, b0: 0.2 }),
      LS([0.290, 0.275, 0.700], 0.054, 0.067, 0.059, 0.057, { ds: 0.014, nT: 2.3 }),
      LS([0.290, 0.18, 0.745], 0.043, 0.046, 0.043, 0.043, { ds: 0.014 }),
      LS([0.290, 0.105, 0.795], 0.051, 0.05, 0.055, 0.055, { ds: 0.014 }),
      LS([0.290, 0.06, 0.805], 0.048, 0.044, 0.05, 0.05, { ds: 0.014 }),
    ];
  }
  function hindLegStations() {
    return [
      LS([0.17, 2.50, -0.86], 0.15, 0.15, 0.07, 0.07, { ds: 0.05, att: 0.3 }),
      LS([0.235, 2.30, -0.875], 0.24, 0.28, 0.112, 0.10, { ds: 0.045, att: 0.7 }),
      LS([0.272, 2.05, -0.85], 0.27, 0.315, 0.118, 0.10, { ds: 0.04, nT: 2.3, nB: 2.3 }),
      LS([0.292, 1.83, -0.80], 0.258, 0.27, 0.108, 0.095, { ds: 0.035, nT: 2.3, nB: 2.3 }),
      LS([0.302, 1.64, -0.78], 0.232, 0.21, 0.094, 0.085, { ds: 0.03, kt: 0.1, t0: 0.5, kb: 0.1 }),
      LS([0.298, 1.47, -0.80], 0.14, 0.17, 0.079, 0.071, { ds: 0.03, kb: 0.3, b0: 0.2 }),
      LS([0.290, 1.30, -0.86], 0.085, 0.105, 0.06, 0.055, { ds: 0.03, kb: 0.5, b0: 0.15 }),
      // lower gaskin: tibia in front, the Achilles tendon a narrow cord behind (concave back line)
      LS([0.280, 1.15, -0.925], 0.066, 0.078, 0.047, 0.044, { ds: 0.024, kb: 0.62, b0: 0.05 }),
      // point of hock (calcaneal tuber): sharp rear prominence, then the back steps in
      LS([0.272, 1.05, -0.958], 0.06, 0.11, 0.057, 0.055, { ds: 0.012, nT: 2.5, nB: 1.75, kb: 0.5, b0: 0.25 }),
      LS([0.271, 0.99, -0.964], 0.058, 0.08, 0.056, 0.054, { ds: 0.012, nT: 2.5, nB: 2.2, kb: 0.3, b0: 0.2 }),
      LS([0.270, 0.93, -0.966], 0.05, 0.062, 0.048, 0.046, { ds: 0.02, nT: 2.4, kb: 0.15 }),
      LS([0.270, 0.62, -0.955], 0.045, 0.05, 0.04, 0.04, { ds: 0.035, nT: 2.5, kb: 0.25, b0: 0.2 }),
      LS([0.270, 0.37, -0.940], 0.046, 0.053, 0.042, 0.042, { ds: 0.025, nT: 2.4, kb: 0.2, b0: 0.2 }),
      LS([0.270, 0.275, -0.935], 0.053, 0.066, 0.058, 0.056, { ds: 0.014, nT: 2.3 }),
      LS([0.270, 0.18, -0.890], 0.042, 0.045, 0.042, 0.042, { ds: 0.014 }),
      LS([0.270, 0.105, -0.845], 0.05, 0.05, 0.055, 0.055, { ds: 0.014 }),
      LS([0.270, 0.06, -0.835], 0.047, 0.044, 0.05, 0.05, { ds: 0.014 }),
    ];
  }
  function tailStations() {
    const r = (c, rad, o) => LS(c, rad, rad, rad, rad, Object.assign({ nT: 2, nB: 2, ds: 0.03 }, o));
    return [
      r([0, 2.37, -1.00], 0.06, { att: 0 }),
      r([0, 2.445, -1.095], 0.048, { att: 0.4 }),
      r([0, 2.415, -1.16], 0.038, { att: 1 }),
      r([0, 2.31, -1.195], 0.031),
      r([0, 2.16, -1.21], 0.027),
      r([0, 1.86, -1.255], 0.022),
      r([0, 1.56, -1.278], 0.018),
      r([0, 1.30, -1.289], 0.015),
      r([0, 1.20, -1.29], 0.012),
    ];
  }

  /** Sample a 3D-centre-line loft into rings with rotation-minimizing-ish frames. */
  function buildLoftRings(stations, sideRef, dsScale) {
    dsScale = dsScale || 1;   // >1 = coarser ring spacing (triangle budget)
    const n = stations.length;
    const cs = stations.map((s) => s.c);
    const scal = {};
    const names = SHAPE_KEYS.concat(['fr', 'bk', 'lat', 'med', 'ds', 'att']);
    for (const nm of names) scal[nm] = stations.map((s) => s[nm]);
    const SUB = 40, NS = (n - 1) * SUB;
    const ts = [0], cum = [0], arc = [0];
    let prev = splineP(cs, 0);
    for (let i = 1; i <= NS; i++) {
      const t = i / SUB, c = splineP(cs, t);
      const d = distN(c, prev);
      cum.push(cum[i - 1] + d / (dsScale * splineS(scal.ds, t - 0.5 / SUB)));
      arc.push(arc[i - 1] + d);
      ts.push(t);
      prev = c;
    }
    const nR = Math.max(3, Math.round(cum[NS]));
    const rings = [];
    let seg = 0;
    for (let r = 0; r <= nR; r++) {
      const target = (r / nR) * cum[NS];
      while (seg < NS - 1 && cum[seg + 1] < target) seg++;
      const f = clamp((target - cum[seg]) / Math.max(1e-9, cum[seg + 1] - cum[seg]), 0, 1);
      const t = lerp(ts[seg], ts[seg + 1], f);
      const st = lerp(arc[seg], arc[seg + 1], f);
      const c = splineP(cs, t);
      const e = 1e-3;
      const T = norm3(sub3(splineP(cs, Math.min(n - 1, t + e)), splineP(cs, Math.max(0, t - e))));
      let B = cross3(T, sideRef);                // front axis (T x side)
      if (len3(B) < 1e-4) B = cross3(T, [0, 0, 1]);
      B = norm3(B);
      const A = cross3(B, T);                     // side axis
      const sp = {};
      for (const nm of SHAPE_KEYS) sp[nm] = splineS(scal[nm], t);
      sp.top = splineS(scal.fr, t); sp.bot = splineS(scal.bk, t);
      sp.lat = splineS(scal.lat, t); sp.med = splineS(scal.med, t);
      rings.push({ t, c, T, A, B, sp, st, att: clamp(splineS(scal.att, t), 0, 1), ds: splineS(scal.ds, t) });
    }
    return { rings };
  }

  /** Ring vertex positions for a loft ring (M around). */
  function ringVerts(ring, M) {
    const out = [];
    for (let j = 0; j < M; j++) {
      const ab = ringShape((j / M) * Math.PI * 2, ring.sp);
      out.push(add3(ring.c, add3(mul3(ring.A, ab[0]), mul3(ring.B, ab[1]))));
    }
    return out;
  }
  /** Rounded end cap rings: scale the end ring towards its centre while advancing along dir. */
  function capRings(ring, verts, dir, len, steps, lift) {
    const out = [];
    for (let k = 1; k <= steps; k++) {
      const a = (k / (steps + 0.6)) * Math.PI * 0.5;
      const s = Math.cos(a), d = Math.sin(a) * len;
      const shift = add3(mul3(dir, d), lift ? mul3(lift, Math.sin(a) * Math.sin(a)) : [0, 0, 0]);
      out.push(verts.map((v) => add3(add3(ring.c, mul3(sub3(v, ring.c), s)), shift)));
    }
    const pole = add3(add3(ring.c, mul3(dir, len)), lift || [0, 0, 0]);
    return { rings: out, pole };
  }

  /* ===================================================================== */
  /* Hair textures (procedural canvas)                                     */
  /* ===================================================================== */
  function hairTexture(THREE, kind) {
    const W = 128, H = 256;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    g.clearRect(0, 0, W, H);
    const rnd = G.util.mulberry32(kind === 'tuft' ? 913 : 271);
    g.lineCap = 'round';
    if (kind === 'tuft') {
      // long strands of varied length (thinning towards the tip)
      for (let i = 0; i < 420; i++) {
        const x0 = rnd() * W;
        const L = H * (0.45 + 0.55 * Math.pow(rnd(), 0.6));
        const wv = (rnd() - 0.5) * 16;
        const grey = Math.floor(180 + 75 * rnd());
        g.strokeStyle = 'rgba(' + grey + ',' + grey + ',' + grey + ',' + (0.55 + 0.45 * rnd()).toFixed(2) + ')';
        g.lineWidth = 0.8 + 1.4 * rnd();
        g.beginPath();
        g.moveTo(x0, 0);
        g.bezierCurveTo(x0 + wv * 0.3, L * 0.35, x0 + wv, L * 0.7, x0 + wv * 1.4, L);
        g.stroke();
      }
    } else {
      // stiff brush (mane): dense fine hairs of nearly even length; the last 15% of each hair is
      // fainter, so the top edge is a soft fringe instead of a sawtooth
      for (let i = 0; i < 1500; i++) {
        const x0 = rnd() * W;
        const L = H * (0.68 + 0.32 * Math.sqrt(rnd()));
        const wv = (rnd() - 0.5) * 5;
        const grey = Math.floor(125 + 130 * Math.pow(rnd(), 0.7));
        const c = 'rgba(' + grey + ',' + grey + ',' + grey + ',';
        g.lineWidth = 0.7 + 1.0 * rnd();
        g.strokeStyle = c + (0.7 + 0.3 * rnd()).toFixed(2) + ')';
        g.beginPath(); g.moveTo(x0, 0); g.quadraticCurveTo(x0 + wv * 0.3, L * 0.45, x0 + wv * 0.8, L * 0.85); g.stroke();
        g.strokeStyle = c + '0.45)';
        g.beginPath(); g.moveTo(x0 + wv * 0.8, L * 0.85); g.lineTo(x0 + wv, L); g.stroke();
      }
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    return tex;
  }

  /** Eyeball texture (equirectangular, SphereGeometry UVs; the eye axis +Z is at u = 0.25, v = 0.5):
   *  a large, very dark brown iris with radial fibres, a warmer ring around the pupil and a darker
   *  limbus, and a near-black horizontal oval pupil; dark brown conjunctiva in the corners. */
  function eyeTexture(THREE) {
    const W = 256, H = 128;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    const img = g.createImageData(W, H), d = img.data;
    const rnd = G.util.mulberry32(17);
    const NF = 90, fib = [];
    for (let i = 0; i < NF; i++) fib.push(rnd());
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const phi = ((x + 0.5) / W) * Math.PI * 2, th = ((y + 0.5) / H) * Math.PI;
        const dx = -Math.cos(phi) * Math.sin(th), dy = Math.cos(th), dz = Math.sin(phi) * Math.sin(th);
        const ang = Math.acos(clamp(dz, -1, 1));
        let r = 30, gg = 21, b = 16;                       // sclera (hardly ever visible): dark
        if (ang < 1.25) {                                   // the iris fills the whole lid aperture
          const t = ang / 1.25;
          const az = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) * NF;
          const k0 = Math.floor(az) % NF, k1 = (k0 + 1) % NF, fa = az - Math.floor(az);
          const fibre = 0.8 + 0.4 * lerp(fib[k0], fib[k1], fa);
          let v = fibre * (0.78 + 0.42 * Math.exp(-sq((t - 0.33) / 0.13)));
          v *= 1 - 0.5 * sstep(0.85, 1.0, t);              // limbal ring (hidden under the lids)
          r = 82 * v; gg = 53 * v; b = 32 * v;
          const pe = Math.hypot(dx / 0.42, dy / 0.17);       // horizontal oval pupil
          const pp = sstep(1.0, 0.84, pe);
          r = lerp(r, 4, pp); gg = lerp(gg, 3, pp); b = lerp(b, 3, pp);
        }
        const o = 4 * (y * W + x);
        d[o] = r; d[o + 1] = gg; d[o + 2] = b; d[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  /* ===================================================================== */
  /* G.createGiraffe                                                       */
  /* ===================================================================== */
  G.createGiraffe = function (opts) {
    opts = opts || {};
    const THREE = window.THREE;
    const rig = G.buildRig();
    const BI = rig.index;
    const RW = (n) => rig.restWorld[n].toArray();
    const LM = G.LANDMARKS;
    const mirrorBone = rig.list.map((b, i) => {
      const nm = b.name;
      if (nm.endsWith('_L')) return BI[nm.slice(0, -2) + '_R'];
      if (nm.endsWith('_R')) return BI[nm.slice(0, -2) + '_L'];
      return i;
    });
    const one = (name) => [[BI[name], 1]];
    const H3 = [0, HB[1], HB[0]], F3 = [0, HF[1], HF[0]], U3 = [0, HU[1], HU[0]];
    const headFU = (p) => { const d = sub3(p, H3); return [dot3(d, F3), dot3(d, U3)]; };
    const headDbg = {};

    /* ---------------- main loft rings & spine chain ---------------- */
    // Trunk and neck rings have MT vertices; from the upper neck on (within RING_SPLIT m of the head
    // bone) MM, so the head is tessellated finely; the two counts are zipped together (zipRings).
    const MT = 64, MM = 96, RING_SPLIT = 0.55;
    const main = buildMainRings(MM);
    const mainLoft = { rings: main.rings };
    const ringSplit = main.rings.findIndex((r) => len3(sub3(r.c, H3m)) < RING_SPLIT);
    const mainPhi = [];
    // Head ring vertices are spaced by arc length (weighted by a density that is higher along the
    // mouth crease and around the nostrils, so those small features are resolved without
    // aliasing), symmetric about the midline (j and M - j mirror each other).
    const ringPt = (r, phi) => {
      if (r.mz) {
        // muzzle ring: polar union outline (head up = ring B for head rings)
        const th = phi <= Math.PI ? phi : 2 * Math.PI - phi, rr = polarAt(r.mz.r, th);
        return add3(r.c, add3(mul3(r.A, (phi <= Math.PI ? 1 : -1) * rr * Math.sin(th)), mul3(r.B, r.mzOff + rr * Math.cos(th))));
      }
      const ab = ringShape(phi, r.sp);
      return add3(r.c, add3(mul3(r.A, ab[0]), mul3(r.B, ab[1])));
    };
    // crease (mouth line) point of a muzzle ring, head frame (f, u, x)
    const creaseOf = (r) => (r.mz && r.mz.crease ? [r.fh, r.mz.crease.u, r.mz.crease.x] : null);
    const ringDensity = (p, r) => {
      const h = toHead(p), f = h[0], u = h[1], ax = Math.abs(h[2]);
      if (f < 0.4) return 1;
      let rho = 1;
      const cr = creaseOf(r);
      if (cr) rho += 1.3 * gau(Math.hypot(u - cr[1], ax - cr[2]) / 0.011) * sstep(0.455, 0.475, f) * (1 - sstep(0.652, F_LF, f));
      rho += 0.7 * sstep(0.575, 0.6, f) * (1 - sstep(0.655, 0.67, f)) * sstep(0.0, 0.03, u) * gau((ax - 0.03) / 0.025);
      return rho;
    };
    const NSAMP = 480;
    /** Weighted arc length over the half ring (phi 0..pi) and where the side passes the crease. */
    const ringArc = (r) => {
      const cum = [0];
      let prev = ringPt(r, 0);
      for (let k = 1; k <= NSAMP; k++) {
        const p = ringPt(r, (k / NSAMP) * Math.PI);
        cum.push(cum[k - 1] + len3(sub3(p, prev)) * ringDensity(lerp3(p, prev, 0.5), r));
        prev = p;
      }
      let sc = -1;
      if (r.mz && r.mz.crease) {
        const x = (r.mz.crease.th / Math.PI) * NSAMP, k = Math.min(NSAMP - 1, Math.floor(x));
        sc = lerp(cum[k], cum[k + 1], x - k);
      }
      return { cum, sc, f: toHead(r.c)[0] };
    };
    // The vertex row CJ runs exactly along the mouth crease (so the dark crease and the lips'
    // parting are the same on every ring: no stair-stepping)
    const CJ = (() => {
      let best = null;
      for (const r of main.rings) { const f = toHead(r.c)[0]; if (r.mz && r.mz.crease && (!best || Math.abs(f - 0.56) < Math.abs(best.f - 0.56))) best = { r, f }; }
      const a = ringArc(best.r);
      return Math.round((a.sc / a.cum[NSAMP]) * (MM / 2));
    })();
    const mainPts = main.rings.map((r, i) => {
      const M = i >= ringSplit ? MM : MT;
      const wB = i < ringSplit ? 0 : toHead(r.c)[0] > 0.12 ? 1 : sstep(RING_SPLIT, 0.3, len3(sub3(r.c, H3m)));
      const phis = [];
      for (let j = 0; j < M; j++) phis.push((j / M) * Math.PI * 2);
      if (wB > 0) {
        const { cum, sc, f } = ringArc(r);
        const half = M / 2, tot = cum[NSAMP];
        const al = sc > 0 ? sstep(0.476, 0.492, f) * (1 - sstep(0.638, 0.65, f)) : 0;
        let k = 0;
        for (let j = 0; j <= half; j++) {
          let tgt = (j / half) * tot;
          if (al > 0) tgt = lerp(tgt, j <= CJ ? (j / CJ) * sc : sc + ((j - CJ) / (half - CJ)) * (tot - sc), al);
          while (k < NSAMP - 1 && cum[k + 1] < tgt) k++;
          const fr = clamp((tgt - cum[k]) / Math.max(1e-12, cum[k + 1] - cum[k]), 0, 1);
          phis[j] = lerp(phis[j], ((k + fr) / NSAMP) * Math.PI, wB);
        }
        for (let j = half + 1; j < M; j++) phis[j] = 2 * Math.PI - phis[M - j];
      }
      mainPhi.push(phis);
      return phis.map((phi) => ringPt(r, phi));
    });
    /** Ray vs the main-loft grid (rings i0..i1 of the point array P): nearest hit point or null. */
    function rayGrid(P, i0, i1, o, d) {
      let bt = Infinity;
      for (let i = Math.max(0, i0); i < Math.min(P.length - 1, i1); i++) {
        const r0 = P[i], r1 = P[i + 1], M = r0.length;
        if (r1.length !== M) continue;
        for (let j = 0; j < M; j++) {
          const j1 = (j + 1) % M;
          for (const [A, B, C] of [[r0[j], r1[j], r0[j1]], [r0[j1], r1[j], r1[j1]]]) {
            const e1 = sub3(B, A), e2 = sub3(C, A), pv = cross3(d, e2), det = dot3(e1, pv);
            if (Math.abs(det) < 1e-12) continue;
            const inv = 1 / det, tv = sub3(o, A), uu = dot3(tv, pv) * inv;
            if (uu < 0 || uu > 1) continue;
            const qv = cross3(tv, e1), vv = dot3(d, qv) * inv;
            if (vv < 0 || uu + vv > 1) continue;
            const t = dot3(e2, qv) * inv;
            if (t > 0 && t < bt) bt = t;
          }
        }
      }
      return bt < Infinity ? madd3(o, d, bt) : null;
    }

    /* ---------------- mouth line (crease between the two muzzle bodies) ---------------- */
    // CREASE3: the crease on the left side in the head frame (f, u, |x|), from the mouth corner
    // forward and around the front of the lower lip to the midline. lipSide[i][j] = rL - rU at a
    // muzzle-ring vertex (> 0: on the lower lip / jaw body; used by the jaw weights).
    const CREASE3 = [];
    for (const r of main.rings) {
      const cr = creaseOf(r);
      if (cr && r.fh >= CREASE_F0 && r.fh <= F_LF) CREASE3.push(cr);
    }
    if (CREASE3.length) { const e = CREASE3[CREASE3.length - 1]; CREASE3.push([e[0] + 0.0015, e[1], 0]); }
    const lipSide = main.rings.map((r, i) => (r.mz && r.mz.rL ? mainPhi[i].map((phi) => {
      const th = phi <= Math.PI ? phi : 2 * Math.PI - phi, rl = polarAt(r.mz.rL, th);
      return rl > 0 ? rl - polarAt(r.mz.rU, th) : -1;
    }) : null));
    /** Distance (m) from head-frame point (f, u, ax) to the mouth line. */
    const creaseDist = (f, u, ax) => polyDist(CREASE3, [f, u, ax]);
    /** Mouth-line height u at f (flat past the ends). */
    const creaseU = (f) => {
      const C = CREASE3;
      if (f <= C[0][0]) return C[0][1];
      for (let i = 0; i + 1 < C.length; i++) if (f <= C[i + 1][0]) return lerp(C[i][1], C[i + 1][1], (f - C[i][0]) / Math.max(1e-9, C[i + 1][0] - C[i][0]));
      return C[C.length - 1][1];
    };
    /* ---------------- head sculpt (see headSculpt) ---------------- */
    const headRing0 = ringSplit;
    const muzzleRing0 = main.rings.findIndex((r, i) => i >= headRing0 && toHead(r.c)[0] > 0.5);
    {
      const nR = main.rings.length;
      // outward normals of the pre-sculpt grid (central differences along the ring and the loft)
      const nrm = [];
      for (let i = headRing0; i < nR; i++) {
        const row = [];
        for (let j = 0; j < MM; j++) {
          const ta = sub3(mainPts[Math.min(nR - 1, i + 1)][j], mainPts[i > headRing0 ? i - 1 : i][j]);
          const tb = sub3(mainPts[i][(j + 1) % MM], mainPts[i][(j + MM - 1) % MM]);
          row.push(norm3(cross3(ta, tb)));
        }
        nrm.push(row);
      }
      // nostril slits on the top-front of the muzzle, diverging backward / outward / upward: cast
      // from above-in-front onto the pre-sculpt surface (head frame points)
      const nostril = [];
      const nd = norm3(add3(mul3(U3m, -0.92), mul3(F3m, -0.4)));
      // (~6 cm long: from ~4.5 cm behind the front of the upper lip, 3 cm apart, back to ~8 cm apart)
      for (let k = 0; k <= 10; k++) {
        const t = k / 10;
        const f = lerp(0.647, 0.59, t), ax = lerp(0.015, 0.042, t) + 0.005 * Math.sin(Math.PI * t);
        const hit = rayGrid(mainPts, muzzleRing0, nR, madd3(fromHead(f, 0.0, ax), nd, -0.25), nd);
        if (hit) nostril.push(toHead(hit).map((v, q) => (q === 2 ? Math.abs(v) : v)));
      }
      const eyeH = toHead(LM.eye_L);
      const ctx = { eye: [eyeH[0], eyeH[1]], nostril: nostril.length > 4 ? nostril : null, crease: CREASE3, corner: CREASE3[0] };
      // Where the rings crowd together (the neck->head fan pivots about the throatlatch) the
      // displacement keeps only its in-plane part, so neighbouring rings can never cross.
      const disp = [];
      for (let i = headRing0; i < nR; i++) {
        const row = [], T = main.rings[i].T;
        for (let j = 0; j < MM; j++) {
          const p = mainPts[i][j], n = nrm[i - headRing0][j];
          const h = toHead(p);
          const sx = p[0] >= 0 ? 1 : -1;
          const dd = headSculpt(h[0], h[1], Math.abs(h[2]), dot3(n, F3m), dot3(n, U3m), n[0] * sx, ctx);
          if (!dd) { row.push(null); continue; }
          let gap = Infinity;
          if (i + 1 < nR) gap = Math.min(gap, dot3(sub3(mainPts[i + 1][j], p), T));
          if (i > headRing0) gap = Math.min(gap, dot3(sub3(p, mainPts[i - 1][j]), main.rings[i - 1].T));
          const v = mul3(n, dd);
          row.push(madd3(v, T, -dot3(v, T) * (1 - sstep(0.0015, 0.0045, gap))));
        }
        disp.push(row);
      }
      for (let i = headRing0; i < nR; i++) for (let j = 0; j < MM; j++) { const v = disp[i - headRing0][j]; if (v) mainPts[i][j] = add3(mainPts[i][j], v); }
      headDbg.nostril = nostril;
    }

    /* ---------------- eye placement (needed by the coat field) ---------------- */
    // Eye axis o (lateral, a little forward / up). The skin point lateral to the eye landmark is
    // found by a ray from the head midline; the eyeball centre sits EYE_SINK radii inside it along
    // o, so the large ball bulges well out of the side of the head (visible from the front too).
    const EYE_R = 0.029, EYE_SINK = 0.45;
    const eyeFrame = (() => {
      const o = norm3([0.82, 0.1, 0.56]);
      const up = norm3(sub3(U3, mul3(o, dot3(U3, o))));
      const hx = cross3(up, o);
      const eyeW = LM.eye_L;
      const inner = [0, eyeW[1], eyeW[2]], dRay = [1, 0, 0];
      let bt = Infinity;
      for (let i = 0; i + 1 < mainPts.length; i++) {
        const r0 = mainPts[i], r1 = mainPts[i + 1], M = r0.length;
        if (Math.abs(r0[0][1] - eyeW[1]) > 0.2 || Math.abs(r0[0][2] - eyeW[2]) > 0.2 || r1.length !== M) continue;
        for (let j = 0; j < M; j++) {
          const j1 = (j + 1) % M;
          for (const [A, B, C] of [[r0[j], r1[j], r0[j1]], [r0[j1], r1[j], r1[j1]]]) {
            const e1 = sub3(B, A), e2 = sub3(C, A), pv = cross3(dRay, e2), det = dot3(e1, pv);
            if (Math.abs(det) < 1e-12) continue;
            const inv = 1 / det, tv = sub3(inner, A), u = dot3(tv, pv) * inv;
            if (u < 0 || u > 1) continue;
            const qv = cross3(tv, e1), v = dot3(dRay, qv) * inv;
            if (v < 0 || u + v > 1) continue;
            const t = dot3(e2, qv) * inv;
            if (t > 0 && t < bt) bt = t;
          }
        }
      }
      const skinP = bt < Infinity ? madd3(inner, dRay, bt) : eyeW;
      return { o, up, hx, skinP, centre: madd3(skinP, o, -EYE_SINK * EYE_R) };
    })();
    const EYE_C = eyeFrame.centre;
    const spineNames = ['hips', 'spine', 'chest', 'neck1', 'neck2', 'neck3', 'neck4', 'head'];
    const spineWin = [0, 0.28, 0.26, 0.2, 0.15, 0.14, 0.13, 0.085];
    const spine = { bones: spineNames.map((n) => BI[n]), js: spineNames.map((n) => stationOf(mainLoft, RW(n))), win: spineWin };
    const spineW = (st) => chainWeights(spine, st);

    /* ---------------- appendage lofts ---------------- */
    const legDefs = [
      { name: 'frontL', st: frontLegStations(), bones: ['scapula_L', 'humerus_L', 'radius_L', 'metacarpus_L', 'pastern_L', 'hoof_L'], win: [0, 0.14, 0.09, 0.04, 0.035, 0.02] },
      { name: 'hindL', st: hindLegStations(), bones: ['femur_L', 'tibia_L', 'metatarsus_L', 'hpastern_L', 'hhoof_L'], win: [0, 0.11, 0.045, 0.035, 0.02] },
    ];
    const apps = [];
    for (const d of legDefs) {
      const loft = buildLoftRings(d.st, [1, 0, 0], 1.2);
      const ch = { bones: d.bones.map((n) => BI[n]), js: d.bones.map((n) => stationOf(loft, RW(n))), win: d.win };
      // the trunk follows the leg only around its root: fade out before the elbow / at the stifle
      const inflCut = d.name === 'frontL' ? ch.js[2] - 0.04 : ch.js[1] + 0.02;
      // The back of the limb next to the trunk (triceps behind the elbow / hamstrings under the
      // point of the buttock) is partly anchored to the trunk: share k of its weight with the body
      // chain on the rear side (normalized back coordinate n0..n1) above station s0, fading out by
      // s1. Spreads the shear of a strongly protracted (fore) / retracted (hind) limb over the
      // muscle instead of folding the skin at the limb-trunk junction.
      const rear = d.name === 'frontL'
        ? { k: 0.7, n0: 0.0, n1: 0.7, s0: ch.js[2] - 0.3, s1: ch.js[2] - 0.06 }
        : { k: 0.65, n0: 0.0, n1: 0.7, s0: ch.js[1] - 0.4, s1: ch.js[1] - 0.12 };
      apps.push({ name: d.name, loft, ch, mirror: true, M: 32, inflCut, rear: opts.rearAttach === false ? null : rear });
    }
    {
      const loft = buildLoftRings(tailStations(), [1, 0, 0]);
      const names = ['hips', 'tail1', 'tail2', 'tail3', 'tail4', 'tail5'];
      const ch = { bones: names.map((n) => BI[n]), js: names.map((n) => stationOf(loft, RW(n))), win: [0, 0.05, 0.07, 0.07, 0.07, 0.07] };
      // only the tail root drags the rump skin (the hanging tail lies against the buttocks)
      apps.push({ name: 'tail', loft, ch, mirror: false, M: 14, inflCut: ch.js[1] + 0.07 });
    }

    /** Attachment of a limb ring point to the limb (1) vs the trunk, from its front/back offset qb. */
    function rearAtt(app, r, qb) {
      const R = app.rear;
      if (!R || qb >= 0 || r.st >= R.s1) return r.att;
      return r.att * (1 - R.k * sstep(R.n0, R.n1, -qb / r.sp.bot) * sstep(R.s1, R.s0, r.st));
    }
    /** Influence of an appendage on a point near its root: returns {alpha, w} or null. */
    function appInfluence(app, p) {
      const R = app.loft.rings;
      let best = null, bestRho = 1.6;
      for (let i = 0; i < R.length; i++) {
        const r = R[i];
        if (r.att <= 0.001) continue;
        const d = sub3(p, r.c);
        const s = dot3(d, r.T);
        if (Math.abs(s) > r.ds * 0.75 + 0.01) continue;
        const qa = dot3(d, r.A), qb = dot3(d, r.B);
        const ea = qa >= 0 ? r.sp.lat : r.sp.med, eb = qb >= 0 ? r.sp.top : r.sp.bot;
        const rho = Math.sqrt(sq(qa / ea) + sq(qb / eb));
        if (rho < bestRho) { bestRho = rho; best = { r, s, qb }; }
      }
      if (!best) return null;
      const alpha = rearAtt(app, best.r, best.qb) * (1 - sstep(1.05, 1.6, bestRho)) * (1 - sstep(app.inflCut - 0.1, app.inflCut, best.r.st));
      if (alpha <= 0.001) return null;
      return { alpha, w: chainWeights(app.ch, best.r.st + best.s) };
    }
    /** Trunk-region weights for any point (main chain + leg/tail root influences). */
    function bodyWeights(p, stMain, skipApp) {
      let w = spineW(stMain);
      for (const app of apps) {
        if (app === skipApp) continue;
        const sides = app.mirror ? [1, -1] : [1];
        for (const sx of sides) {
          const q = sx > 0 ? p : [-p[0], p[1], p[2]];
          const inf = appInfluence(app, q);
          if (!inf) continue;
          const lw = sx > 0 ? inf.w : inf.w.map((e) => [mirrorBone[e[0]], e[1]]);
          w = mixW(w, lw, inf.alpha);
        }
      }
      return w;
    }
    /** Jaw share of the head weight (lower jaw below the lip line; soft over the cheek). */
    // Behind the mouth corner a soft split runs back over the cheek toward the jaw joint (the cheek
    // stretches over ~2-4 cm). In front of the corner the lips part along the mouth line: lipS (rL - rU
    // of the muzzle union at a loft vertex; > 0 = lower lip / jaw body) picks the side; the lips'
    // own soft tissue follows only partly near the line (the upper lip's edge droops with the jaw,
    // the lower lip lags), so the visible gap is a lens that grows from nothing at the corner to
    // LIP_GAP of the jaw's motion at the front, and the stretch is spread over ~2 cm of lip.
    const LIP_GAP = 0.3, LIP_W = 0.022;
    function jawShare(p, lipS) {
      const fu = headFU(p), f = fu[0], u = fu[1];
      if (f < -0.02) return 0;
      const u0 = CREASE3[0][1];
      const ubB = lerp(u0, -0.078, sstep(CREASE_F0, 0.15, f));
      const W = lerp(LIP_W, 0.045, sstep(CREASE_F0, 0.3, f));
      let j = sstep(ubB + W, ubB - W, u);
      if (f > CREASE_F0 - 0.02) {
        const ax = Math.abs(p[0]);
        const dc = creaseDist(f, u, ax);
        const eps = lerp(0.0012, 0.003, sstep(0.636, 0.656, f));  // (softer where the line wraps round the lower lip)
        const side = lipS === undefined || lipS === null ? 0 : sstep(-eps, eps, lipS);
        const base = 0.5 - 0.5 * LIP_GAP * sstep(CREASE_F0, CREASE_F0 + 0.06, f);
        const ramp = sstep(LIP_W, 0, dc);
        const jU = base * ramp * (1 - sstep(F_LF - 0.008, F_LF + 0.02, f));
        const jF = lerp(jU, 1 - base * ramp, side);
        j = lerp(j, jF, sstep(CREASE_F0 - 0.02, CREASE_F0, f));
      }
      return j * sstep(0.0, 0.13, f);
    }
    function withJaw(w, p, lipS) {
      const j = jawShare(p, lipS);
      if (j <= 0) return w;
      const hb = BI.head, out = [];
      for (const e of w) {
        if (e[0] === hb) { out.push([hb, e[1] * (1 - j)]); out.push([BI.jaw, e[1] * j]); } else out.push(e);
      }
      return out;
    }

    /* ---------------- coat field (global function of bind position) ---------------- */
    const stNeck1 = spine.js[3], stHead = spine.js[7];
    /** Head coat [cell, plain, tint, tone] in the head frame: small irregular low-contrast patches on
     *  the face, pale areas around the eyes / cheeks / lower jaw, muzzle fading to cream-tan. */
    function headCoat(p) {
      const fu = headFU(p), f = fu[0], u = fu[1];
      // cell size: ~6.5 cm behind the skull -> ~5 cm forehead -> ~4 cm on the nose
      let cell = lerp(0.068, 0.05, sstep(-0.04, 0.14, f));
      cell = lerp(cell, 0.041, sstep(0.24, 0.48, f));
      // face: buff/tan lines (low contrast), paler chestnut patches, slightly separated (irregular)
      const face = sstep(-0.02, 0.16, f);
      const nz = G.util.noise2(p[1] * 31 + p[0] * 17, p[2] * 31 - p[0] * 11) - 0.5;
      let tone = lerp(1.0, 0.25, face);
      let tint = lerp(0.1, 0.4, face);
      let plain = face * (0.14 + 0.2 * nz);
      // nose bridge: a little darker, very low contrast (uniform tan-brown)
      const bridge = sstep(0.24, 0.4, f) * (1 - sstep(0.5, 0.6, f)) * sstep(-0.02, 0.06, u);
      tone = lerp(tone, 0.14, bridge);
      tint = lerp(tint, 0.15, bridge);
      // cheeks / side of the face below the eye line: paler, patches fading
      const cheek = sstep(0.03, -0.06, u) * sstep(0.06, 0.18, f);
      plain = lerp(plain, 0.5 + 0.15 * nz, cheek);
      tint = lerp(tint, 0.5, cheek);
      tone = lerp(tone, 0.62, cheek);
      // lower jaw / chin: pale
      const jawp = sstep(-0.07, -0.11, u) * sstep(-0.02, 0.1, f);
      plain = lerp(plain, 0.74, jawp);
      tint = lerp(tint, 0.55, jawp);
      tone = lerp(tone, 0.72, jawp);
      // around the eye (lids included): soft tan, patches faded to low-contrast spots
      const de = Math.hypot(Math.abs(p[0]) - EYE_C[0], p[1] - EYE_C[1], p[2] - EYE_C[2]);
      const er = 1 - sstep(0.04, 0.075, de);
      plain = lerp(plain, 0.3, er);
      tint = lerp(tint, 0.1, er);
      tone = lerp(tone, 0.42, er);
      // eye ring + lids: an even mid-brown (no cream lines) right at the lid line, fading back into
      // the face within ~2 cm, so a lid (open or shut) reads as a soft brown skin fold and the dark
      // eyeball does not sit in a hard pale outline. (The lids lie at de ~ 29-31 mm.) The dark tint
      // reaches further out than the plainness, so the blend never passes through a pale, plain
      // but still light-tinted halo.
      const eiT = 1 - sstep(0.032, 0.06, de), eiP = 1 - sstep(0.03, 0.04, de);
      plain = lerp(plain, 0.95, eiP);
      tint = lerp(tint, -0.85, eiT);
      tone = lerp(tone, 0.0, eiP);
      // muzzle: patches fade out gradually into a pale cream-tan (top a little darker, lips paler)
      const mz = sstep(0.42, 0.6, f);
      const lips = sstep(0.0, -0.05, u);
      plain = lerp(plain, lerp(0.88, 0.97, lips), mz);
      tone = lerp(tone, lerp(0.34, 0.5, lips), mz);
      tint = lerp(tint, lerp(0.45, 0.55, lips), mz);
      return [cell, plain, tint, tone];
    }
    function coatAt(p, stMain) {
      const x = p[0], y = p[1], ax = Math.abs(x);
      // along the main chain
      let cell = 0.235;
      if (stMain > stNeck1 - 0.35) cell = lerp(0.235, 0.205, sstep(stNeck1 - 0.35, stNeck1 + 0.1, stMain));
      if (stMain > stNeck1 + 0.1) cell = lerp(0.205, 0.12, sstep(stNeck1 + 0.1, stHead - 0.1, stMain));
      let plain = 0, tint = 0, tone = 1;
      // trunk: slightly darker top line, paler lower flanks, plain-ish belly midline
      if (stMain < stNeck1) {
        tint = 0.14 * sstep(2.55, 1.95, y) - 0.12 * sstep(2.6, 2.95, y);
        plain = 0.65 * (1 - sstep(0.05, 0.2, ax)) * sstep(2.08, 1.86, y);
      }
      // head: blend in the head coat over the upper throat / poll
      if (stMain > stHead - 0.3) {
        const hw = sstep(stHead - 0.3, stHead + 0.02, stMain);
        const hc = headCoat(p);
        cell = lerp(cell, hc[0], hw);
        plain = lerp(plain, hc[1], hw);
        tint = lerp(tint, hc[2], hw);
        tone = lerp(tone, hc[3], hw);
      }
      // legs (only exist below the trunk): smaller patches downwards; below the carpus / hock the
      // spots shrink and fade gradually down the cannon into a warm, dusty off-white
      let legCell = lerp(0.235, 0.115, sstep(1.85, 1.02, y));
      legCell = lerp(legCell, 0.068, sstep(1.0, 0.45, y));
      if (legCell < cell) cell = legCell;
      plain = Math.max(plain, sstep(1.24, 0.3, y));
      tint = lerp(tint, 0.42, sstep(1.0, 0.45, y));
      tone = lerp(tone, 0.8, sstep(0.95, 0.4, y));
      tint = clamp(tint, -1, 1);
      // mouth crease: bare dark skin in the groove (tint < -1); it is also what fills the gap
      // between the lips when the jaw opens
      if (stMain > stHead - 0.3) {
        const fu = headFU(p);
        if (fu[0] > 0.44) {
          const kc = sstep(0.0036, 0.0016, creaseDist(fu[0], fu[1], Math.abs(p[0]))) * sstep(CREASE_F0 - 0.01, CREASE_F0 + 0.008, fu[0]);
          tint = lerp(tint, -2, kc);
          plain = lerp(plain, 1, kc);
        }
      }
      return [cell, clamp(plain, 0, 1), tint, clamp(tone, 0, 1)];
    }

    /* ================================================================== */
    /* Build the coat-covered skin (one merged SkinnedMesh)                */
    /* ================================================================== */
    const skin = new Part('skin');
    // --- main loft vertices ---
    const mainRingIdx = [];
    for (const r of main.rings) {
      const ids = [];
      const vw = spineW(r.st);
      for (let j = 0; j < mainPts[mainRingIdx.length].length; j++) {
        const p = mainPts[mainRingIdx.length][j];
        let w = bodyWeights(p, r.st, null);
        if (vw.some((e) => e[0] === BI.head)) w = withJaw(w, p, lipSide[mainRingIdx.length] ? lipSide[mainRingIdx.length][j] : undefined);
        ids.push(skin.vert(p, w, { coat: coatAt(p, r.st) }));
      }
      mainRingIdx.push(ids);
    }
    const mainV0 = 0;
    tube(skin, mainRingIdx.slice(0, ringSplit));
    zipRings(skin, mainRingIdx[ringSplit - 1], mainPhi[ringSplit - 1], mainRingIdx[ringSplit], mainPhi[ringSplit]);
    tube(skin, mainRingIdx.slice(ringSplit));
    // rounded caps (rump end and muzzle tip)
    function addCap(ringIdxArr, ring, dir, len, steps, isStart, lift) {
      const verts = ringIdxArr.map((i) => skin.p(i));
      const cap = capRings(ring, verts, dir, len, steps, lift);
      const rows = [];
      for (const rv of cap.rings) rows.push(rv.map((p, j) => skin.vert(p, skin.w[ringIdxArr[j]], { coat: skin.c(ringIdxArr[j]) })));
      const pw = skin.w[ringIdxArr[0]];
      const pole = skin.vert(cap.pole, isStart ? pw : withJaw(spineW(ring.st), cap.pole), { coat: coatAt(cap.pole, ring.st) });
      if (isStart) { tube(skin, rows.slice().reverse().concat([ringIdxArr])); fanStart(skin, pole, rows[rows.length - 1]); }
      else { tube(skin, [ringIdxArr].concat(rows)); fanEnd(skin, rows[rows.length - 1], pole); }
    }
    const r0 = main.rings[0], rN = main.rings[main.rings.length - 1];
    addCap(mainRingIdx[0], r0, mul3(r0.T, -1), 0.045, 4, true);
    addCap(mainRingIdx[mainRingIdx.length - 1], rN, rN.T, 0.0004, 2, false);
    const mainV1 = skin.count;

    // --- appendage lofts (legs mirrored, tail) ---
    const appRings = {};
    for (const app of apps) {
      const v0 = skin.count, i0 = skin.idx.length;
      const R = app.loft.rings, M = app.M;
      const rowsIdx = [];
      for (const r of R) {
        const ids = [];
        const lw = chainWeights(app.ch, r.st);
        for (const p of ringVerts(r, M)) {
          let w = lw;
          const att = rearAtt(app, r, dot3(sub3(p, r.c), r.B));
          if (att < 1) w = mixW(bodyWeights(p, stationOf(mainLoft, p), app), lw, att);
          let coat = coatAt(p, stationOf(mainLoft, p));
          if (app.name === 'tail') {
            const tl = clamp((2.42 - p[1]) / 1.1, 0, 1);
            coat = [lerp(0.14, 0.07, tl), lerp(coat[1], 0.35, sstep(0.1, 0.8, tl)), lerp(coat[2], -0.35, sstep(0.3, 1, tl)), lerp(coat[3], 0.55, sstep(0.3, 1, tl))];
          }
          ids.push(skin.vert(p, w, { coat }));
        }
        rowsIdx.push(ids);
      }
      tube(skin, rowsIdx);
      // caps at both ends (top buried in the trunk, bottom inside the hoof / tuft)
      const first = R[0], last = R[R.length - 1];
      const cs = capRings(first, rowsIdx[0].map((i) => skin.p(i)), mul3(first.T, -1), 0.03, 2);
      const ps = skin.vert(cs.pole, skin.w[rowsIdx[0][0]], { coat: skin.c(rowsIdx[0][0]) });
      const csRows = cs.rings.map((rv, k) => rv.map((p, j) => skin.vert(p, skin.w[rowsIdx[0][j]], { coat: skin.c(rowsIdx[0][j]) })));
      tube(skin, csRows.slice().reverse().concat([rowsIdx[0]]));
      fanStart(skin, ps, csRows[csRows.length - 1]);
      const ce = capRings(last, rowsIdx[rowsIdx.length - 1].map((i) => skin.p(i)), last.T, app.name === 'tail' ? 0.02 : 0.025, 2);
      const lastRow = rowsIdx[rowsIdx.length - 1];
      const ceRows = ce.rings.map((rv) => rv.map((p, j) => skin.vert(p, skin.w[lastRow[j]], { coat: skin.c(lastRow[j]) })));
      tube(skin, [lastRow].concat(ceRows));
      const pe = skin.vert(ce.pole, skin.w[lastRow[0]], { coat: skin.c(lastRow[0]) });
      fanEnd(skin, ceRows[ceRows.length - 1], pe);
      appRings[app.name] = rowsIdx;
      if (app.mirror) mirrorRange(skin, v0, skin.count, i0, skin.idx.length, mirrorBone);
    }

    /* ---------------- ears (left, mirrored) ---------------- */
    // Cupped leaf with some thickness, held sideways and drooping slightly: the back is
    // coat-coloured (tan, small faint patches), the inside pale cream with darker shading deep in
    // the cup and whiter hair along the rims, the tip a little darker.
    const earRim = [];   // left-ear rim samples for the inner hair fringe: {p, d (inward), uu}
    {
      const v0 = skin.count, i0 = skin.idx.length;
      const Bp = RW('ear_L'), Tp = RW('earTip_L');
      const eb = norm3(sub3(Tp, Bp));
      const e1 = norm3([eb[0], eb[1] - 0.32, eb[2]]);       // ~6 deg below horizontal
      const L = len3(sub3(Tp, Bp)) * 1.1;
      const fw = [0, -0.3, 1];
      const e2 = norm3(sub3(fw, mul3(e1, dot3(fw, e1))));   // concave (inner) side faces forward-down
      const e3 = cross3(e1, e2);
      const M = 24, NR = 24, rows = [];
      const ew = one('ear_L');
      const lerp4 = (a, b, t) => a.map((v, i) => lerp(v, b[i], t));
      const earCoat = (p, uu, ca, sa) => {
        const hc = coatAt(p, stHead + 0.05), kb = sstep(0.0, 0.3, uu);  // skull coat at the ear root
        const inner = s01((sa + 0.25) / 0.5) * sstep(0.02, 0.15, uu);
        const rim = Math.pow(Math.abs(ca), 1.6);
        const deep = Math.pow(1 - rim, 1.5) * (1 - 0.35 * sstep(0.4, 0.95, uu));
        const cO = [0.04, 0.74, 0.35, 0.25];  // back: buff-tan, a few small faint spots
        // inside: whitish hair along the rims, darker grey-brown skin / shading down the middle
        const cI = [0.042, 1.0, lerp(0.6, -0.6, deep), lerp(1.0, 0.3, deep)];
        let ce = lerp4(cO, cI, inner);
        const tip = sstep(0.76, 0.97, uu);
        ce = [ce[0], lerp(ce[1], 0.8, tip), lerp(ce[2], -0.6, tip), lerp(ce[3], 0.25, tip)];
        return lerp4(hc, ce, kb);
      };
      for (let k = 0; k <= NR; k++) {
        const u = lerp(-0.18, 0.985, k / NR);
        const uu = clamp(u, 0, 1);
        const W = u <= 0 ? 0.016 : 0.016 * sq(1 - uu) + 0.047 * Math.pow(Math.sin(Math.PI * Math.pow(uu, 0.8)), 0.85) * (1 - 0.15 * uu);
        const th = u <= 0 ? 0.018 : lerp(0.018, 0.0078, sstep(0.0, 0.35, uu)) * (1 - 0.45 * sstep(0.7, 1, uu));
        // rolled into a funnel at the base, opening into a cupped leaf toward the tip
        const cup = W * lerp(1.05, 0.44, sstep(0.05, 0.95, uu)) * sstep(-0.02, 0.1, uu);
        const c = add3(add3(add3(Bp, mul3(e1, u * L)), [0, -0.032 * uu * uu, 0]), mul3(e2, -0.45 * cup));
        const ids = [];
        for (let j = 0; j < M; j++) {
          const ps = (j / M) * Math.PI * 2;
          const ca = Math.cos(ps), sa = Math.sin(ps);
          const a = W * ca, b = th * sa + cup * ca * ca;
          const p = add3(c, add3(mul3(e3, a), mul3(e2, b)));
          ids.push(skin.vert(p, ew, { coat: earCoat(p, uu, ca, sa) }));
          if ((j === 0 || j === M / 2) && uu > 0.12 && uu < 0.9) {
            // inward = toward the leaf centre line and into the cup
            earRim.push({ p, d: norm3(add3(mul3(e3, -ca), mul3(e2, 0.6))), uu });
          }
        }
        rows.push(ids);
      }
      // vertex order runs from +e3 towards +e2; tube normal at psi=0 is T x e2 = e1 x e2 = e3 (outward).
      tube(skin, rows);
      const tipP = add3(add3(Bp, mul3(e1, 1.0 * L)), [0, -0.032, 0]);
      fanEnd(skin, rows[rows.length - 1], skin.vert(tipP, ew, { coat: [0.042, 0.8, -0.6, 0.25] }));
      const baseP = add3(Bp, mul3(e1, -0.22 * L));
      fanStart(skin, skin.vert(baseP, ew, { coat: coatAt(baseP, stHead + 0.05) }), rows[0]);
      mirrorRange(skin, v0, skin.count, i0, skin.idx.length, mirrorBone);
    }

    /* ---------------- ossicones (left, mirrored) ---------------- */
    // Skin-covered bony horns grafted onto the skull: the lowest rings follow the sculpted skull
    // surface (ray casts along the ossicone axis), so the base flares out in a concave fillet that
    // meets the skull tangentially (no intersection line); a short skirt continues just under the
    // skin and closes inside the head. Above the fillet the rings turn perpendicular to the axis;
    // the shaft tapers slightly, curves a little back, swells into a knob and closes in a dome. The
    // black hair tuft is built over the knob further down (ossicone tufts).
    const ossTips = [];
    {
      const v0 = skin.count, i0 = skin.idx.length;
      const Bp = LM.ossiconeBase_L, Tp = LM.ossiconeTip_L;
      const ax = norm3(sub3(Tp, Bp)), L = len3(sub3(Tp, Bp));
      const back = norm3(cross3([1, 0, 0], ax)); // points backward-ish (perpendicular to ax in sagittal plane)
      const side = norm3(cross3(ax, back));
      const M = 28, hw = one('head');
      const radial = (ps) => add3(mul3(side, Math.sin(ps)), mul3(back, -Math.cos(ps)));
      // shaft radius along the axis (fraction u = s / L): slight taper, swelling into the knob
      const SH = [[-0.3, 0.0236], [0.25, 0.0232], [0.45, 0.0219], [0.66, 0.0207], [0.78, 0.0212], [0.86, 0.0226], [0.9, 0.0231]];
      const UD = 0.9, RD = 0.0231, UT = UD + RD / L;          // dome start, radius, top (fractions)
      const rad = (u) => (u >= UD ? RD * Math.sqrt(Math.max(0, 1 - sq(((u - UD) * L) / RD))) : tabS(SH, u));
      const cen = (u) => add3(add3(Bp, mul3(ax, u * L)), mul3(back, -0.012 * sq(Math.max(0, u))));
      // skull height (axial coordinate s, m from Bp) under the point at distance rho in direction ps
      const iA = main.rings.findIndex((r) => len3(sub3(r.c, H3m)) < 0.3);
      let iB = iA;
      while (iB + 1 < main.rings.length && toHead(main.rings[iB + 1].c)[0] < 0.28) iB++;
      const skullS = (ps, rho) => {
        const o = add3(add3(Bp, mul3(ax, 0.12)), mul3(radial(ps), rho));
        const hit = rayGrid(mainPts, iA, iB + 1, o, mul3(ax, -1));
        return hit ? dot3(sub3(hit, Bp), ax) : null;
      };
      const R0 = 0.0236, RF = 0.019, HF = 0.03;               // shaft radius at the base, fillet extents
      const flare = (h) => R0 + RF * (1 - Math.sqrt(Math.max(0, 1 - sq(1 - clamp(h / HF, 0, 1)))));
      // ring specs: [height above the skull h (m) | null for flat rings, radius, flat axial s]
      const HS = [0, 0.0006, 0.0018, 0.0038, 0.0068, 0.011, 0.0165, 0.023, 0.03, 0.038, 0.047, 0.057];
      const psAt = (j) => (j / M) * Math.PI * 2;
      // skull heights per direction for every skull-following ring (and the skirt below it)
      const sk = HS.map((h) => { const r = flare(h); return Array.from({ length: M }, (_, j) => skullS(psAt(j), r)); });
      const skirtR = flare(0) + 0.0015, skS = Array.from({ length: M }, (_, j) => skullS(psAt(j), skirtR));
      for (const row of sk.concat([skS])) for (let j = 0; j < M; j++) if (row[j] === null) row[j] = row[(j + M - 1) % M] !== null ? row[(j + M - 1) % M] : 0;
      const S0 = Math.max(...sk[sk.length - 1]);              // the shaft above runs on flat rings
      const H1 = HS[HS.length - 1];
      const rowsP = [];                                       // ring point lists, bottom -> top
      // buried: a closing ring deep in the head, a wall, a skirt ~4 mm under the skin
      rowsP.push(Array.from({ length: M }, (_, j) => add3(add3(Bp, mul3(ax, sk[0][j] - 0.03)), mul3(radial(psAt(j)), R0 * 0.6))));
      rowsP.push(Array.from({ length: M }, (_, j) => add3(add3(Bp, mul3(ax, sk[0][j] - 0.012)), mul3(radial(psAt(j)), flare(0) - 0.002))));
      rowsP.push(Array.from({ length: M }, (_, j) => add3(add3(Bp, mul3(ax, skS[j] - 0.004)), mul3(radial(psAt(j)), skirtR))));
      // fillet + transition to flat rings
      HS.forEach((h, k) => {
        const wF = sstep(0.022, H1, h);
        rowsP.push(Array.from({ length: M }, (_, j) => {
          const sAx = lerp(sk[k][j] + h, S0 + h, wF);
          const r = lerp(flare(h), rad(sAx / L), sstep(HF, H1, h));
          return add3(add3(Bp, mul3(ax, sAx)), add3(mul3(back, -0.012 * sq(Math.max(0, sAx / L))), mul3(radial(psAt(j)), r)));
        }));
      });
      // shaft and knob (flat rings), dome
      const uS = [];
      for (const u of [0.36, 0.44, 0.52, 0.6, 0.67, 0.73, 0.79, 0.845, UD]) if (u * L > S0 + H1 + 0.006) uS.push(u);
      for (let k = 1; k <= 7; k++) uS.push(UD + (RD / L) * Math.sin((k / 8) * Math.PI * 0.5));
      for (const u of uS) rowsP.push(Array.from({ length: M }, (_, j) => add3(cen(u), mul3(radial(psAt(j)), rad(u)))));
      const ossCoat = (p, u) => {
        // match the skull's coat at the base, small patches up the shaft (darker, plain under the
        // black hair at the top)
        const ca = coatAt(p, stHead + 0.05), kb = sstep(0.05, 0.5, u), kt = sstep(0.46, 0.74, u);
        return [lerp(ca[0], 0.045, kb), lerp(lerp(ca[1], 0.1, kb), 0.85, kt), lerp(lerp(ca[2], 0.05, kb), -1, kt), lerp(lerp(ca[3], 0.55, kb), 0.0, kt)];
      };
      const rows = rowsP.map((rp) => rp.map((p) => skin.vert(p, hw, { coat: ossCoat(p, dot3(sub3(p, Bp), ax) / L) })));
      // winding: A = side, B = -back, T = ax
      const AxB = cross3(side, mul3(back, -1));
      const rr = dot3(AxB, ax) > 0 ? rows : rows.map((r) => r.slice().reverse());
      tube(skin, rr);
      fanEnd(skin, rr[rr.length - 1], skin.vert(cen(UT), hw, { coat: ossCoat(cen(UT), 1) }));
      const botC = add3(Bp, mul3(ax, Math.min(...sk[0]) - 0.035));
      fanStart(skin, skin.vert(botC, hw, { coat: coatAt(botC, stHead + 0.05) }), rr[0]);
      ossTips.push({ ax, rad, cen, side, back, L, UD, RD, UT });
      mirrorRange(skin, v0, skin.count, i0, skin.idx.length, mirrorBone);
    }

    /* ================================================================== */
    /* Hooves (cloven, two claws each)                                     */
    /* ================================================================== */
    const hoofPart = new Part('hooves');
    const lin = (hex) => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
    const CC = G.COAT_COLORS || {};
    const hoofBase = CC.hoof ? [CC.hoof.r, CC.hoof.g, CC.hoof.b] : lin(0x675b4d);
    const hoofDark = mul3(hoofBase, 0.72), hoofDust = lin(0x987f63);  // (dust: warm dry earth)
    {
      const v0 = hoofPart.count, i0 = hoofPart.idx.length;
      for (const [toeName, boneName] of [['toe_L', 'hoof_L'], ['htoe_L', 'hhoof_L']]) {
        const toe = RW(toeName);
        const Lh = 0.215, zMid = toe[2] - Lh / 2, cx = toe[0];
        const hw = one(boneName);
        // dark grey-brown horn (albedo ~0.11, not black), a little darker / fresher at the coronet,
        // dusty over the lower ~40% of the wall (relative to the local wall height) and toward the
        // toe, faint vertical growth streaks
        const hoofCol = (p) => {
          const f = clamp((p[2] - zMid) / (Lh / 2), -1, 1), y = p[1];
          const rel = y / lerp(0.042, 0.1, sq(s01((f + 1) / 2)));
          const streak = G.util.noise2(p[0] * 220 + p[2] * 140, y * 9);
          let c = lerp3(hoofBase, hoofDark, 0.45 * sstep(0.055, 0.1, y));
          c = mul3(c, 0.9 + 0.2 * streak);
          const dust = 0.72 * (1 - sstep(0.0, 0.42, rel)) + 0.3 * sstep(0.1, 1, f) * (1 - sstep(0.0, 0.075, y));
          return lerp3(c, hoofDust, clamp(dust * (0.75 + 0.5 * G.util.noise2(p[0] * 90, p[2] * 90)), 0, 0.85));
        };
        for (const side of [-1, 1]) {
          const ccx = cx + side * 0.037, Wc = 0.036, M = 24;
          const sole = [], top = [];
          for (let j = 0; j < M; j++) {
            const ps = (j / M) * Math.PI * 2;      // 0 = toe, +pi/2 = abaxial
            const c = Math.cos(ps), s = Math.sin(ps);
            const e = 2 / 2.5;
            let f = Math.sign(c) * Math.pow(Math.abs(c), e);
            let a = Math.sign(s) * Math.pow(Math.abs(s), e);
            a *= 1 - 0.5 * s01(f);                  // pointed toe
            if (a < 0) a *= 0.88;                   // straighter axial (cleft) side
            const x = ccx + side * (a * Wc) - side * 0.005 * sq(s01(f));
            const z = zMid + f * Lh / 2;
            sole.push([x, 0, z]);
            const hgt = lerp(0.042, 0.1, s01((f + 1) / 2) * s01((f + 1) / 2));
            const zt = z - Math.max(0, f + 0.2) * 0.058;
            top.push([ccx + (x - ccx) * 0.86, hgt, zt]);
          }
          const rows = [];
          // sole inset ring, rim, wall rings
          const solC = [ccx, 0, zMid];
          const ringsP = [];
          ringsP.push(sole.map((p) => [lerp(solC[0], p[0], 0.86), 0, lerp(solC[2], p[2], 0.86)]));
          ringsP.push(sole.map((p) => [p[0], 0.0, p[2]]));
          ringsP.push(sole.map((p) => [lerp(solC[0], p[0], 1.0) + side * 0.0, 0.004, p[2]]));
          const KW = 5;
          for (let k = 1; k <= KW; k++) {
            const t = k / KW;
            ringsP.push(sole.map((p, j) => {
              const q = lerp3(p, top[j], t);
              const out = norm3([q[0] - ccx, 0, (q[2] - zMid) * 0.4]);
              return add3(q, mul3(out, 0.003 * Math.sin(Math.PI * t)));
            }));
          }
          for (const rp of ringsP) rows.push(rp.map((p) => hoofPart.vert(p, hw, { col: hoofCol(p) })));
          // ring basis: vertex order toe -> abaxial(+side x); rings go upward (T = +y).
          // A x B with A = side*x, B = +z: side*(x cross z) = side*(-y). Outward needs A x B = T(+y) => reverse when side>0.
          const rr = side > 0 ? rows.map((r) => r.slice().reverse()) : rows;
          fanStart(hoofPart, hoofPart.vert([ccx, 0, zMid], hw, { col: hoofCol([ccx, 0, zMid]) }), rr[0]);
          tube(hoofPart, rr);
          const tc = top.reduce((s, p) => add3(s, p), [0, 0, 0]).map((v) => v / M);
          fanEnd(hoofPart, rr[rr.length - 1], hoofPart.vert(add3(tc, [0, 0.01, 0]), hw, { col: hoofCol(add3(tc, [0, 0.01, 0])) }));
        }
      }
      mirrorRange(hoofPart, v0, hoofPart.count, i0, hoofPart.idx.length, mirrorBone);
    }

    /* ================================================================== */
    /* Hair: mane + tail tuft (alpha cards), ossicone tufts (strands)      */
    /* ================================================================== */
    // coat material first: the mane samples its pattern (G.coatSampler)
    const maneDebug = [];
    const coatMat = typeof G.createCoatMaterial === 'function' ? G.createCoatMaterial({ seed: opts.seed }) : null;
    const cards = new Part('maneCards');
    const tuftCards = new Part('tuftCards');
    const strands = new Part('hairStrands');
    const tuftCol = lin(0x161210);
    // --- mane: a short, stiff, dense brush of hair (5-7 cm) along the dorsal midline (ring vertex
    // j = 0) from the poll to the withers. Like a real giraffe's, the hair carries the coat pattern:
    // chestnut tufts over the patches, pale buff over the cream lines (CPU port of the coat shader,
    // box-filtered over each card column, then tent-averaged over +-3 cm along the crest so the
    // bands have soft edges), pale parts a dull buff (not cream), tips darker; ragged top edge (+-30% height noise at a
    // few-cm wavelength, independent per card). Four parallel alpha cards, the outer ones splayed;
    // each card has a front and a back copy whose normals lean toward the skin normal, so the brush
    // is lit like the neck under it (no black fin).
    {
      const patchRoot = [lin(0x8a4c2a), lin(0x66321d)], lineRoot = lin(0xa8957b), lineTip = lin(0x6f5a45);
      const sampler = coatMat && typeof G.coatSampler === 'function' ? G.coatSampler(coatMat) : null;
      const stA = stationOf(mainLoft, [0, 2.97, 0.62]), stB = stationOf(mainLoft, RW('head')) - 0.05;
      const pts = [];
      for (let i = 0; i < main.rings.length; i++) {
        const r = main.rings[i];
        if (r.st < stA || r.st > stB) continue;
        const vi = mainRingIdx[i][0];
        pts.push({ p: skin.p(vi), w: skin.w[vi], up: r.B, T: r.T, st: r.st, cv: skin.c(vi) });
      }
      let arc = 0;
      for (let i = 0; i < pts.length; i++) {
        const q = pts[i];
        if (i > 0) arc += len3(sub3(q.p, pts[i - 1].p));
        q.arc = arc;
        let line = 0, cell = [0.5, 0.5, 0.5, 0.5];
        if (sampler) {
          const dA = i > 0 ? len3(sub3(q.p, pts[i - 1].p)) : 0.03, dB = i + 1 < pts.length ? len3(sub3(pts[i + 1].p, q.p)) : 0.03;
          const NS = 4;
          for (let k = 0; k < NS; k++) {
            const d = lerp(-0.5 * dA, 0.5 * dB, (k + 0.5) / NS);
            const r = sampler(madd3(q.p, q.T, d), q.up, q.cv);
            line += r.line / NS;
            if (k === 1) cell = r.cell;
          }
        }
        q.pr = mul3(lerp3(patchRoot[0], patchRoot[1], cell[0]), 0.86 + 0.28 * cell[1]);
        q.line0 = line;
      }
      // soften the band edges: tent average of the column coverage over +-3 cm along the crest
      for (const q of pts) {
        let sw = 0, sl = 0;
        for (const o of pts) {
          const wgt = 1 - Math.abs(o.arc - q.arc) / 0.03;
          if (wgt > 0) { sw += wgt; sl += wgt * o.line0; }
        }
        q.line = sl / sw;
        // (a column only partly over a line stays mostly dark: pale hair where the line really is)
        const lw = sstep(0.15, 0.8, q.line);
        q.root = lerp3(q.pr, lineRoot, lw);
        q.tip = lerp3(mul3(q.pr, 0.36), lineTip, lw);
      }
      maneDebug.push(...pts.map((q) => +q.line.toFixed(2)));
      for (const [ci, off] of [-0.0095, -0.0032, 0.0032, 0.0095].entries()) {
        const outer = Math.abs(off) > 0.006;
        const B = [], Tp = [], U = [], Wt = [], Nup = [], CR = [], CT = [];
        let u = ci * 0.31;
        for (let i = 0; i < pts.length; i++) {
          const q = pts[i];
          const t = (q.st - stA) / (stB - stA);
          if (i > 0) u += len3(sub3(q.p, pts[i - 1].p)) / 0.12;
          // smooth profile: short at the withers, ~6.5 cm along the neck, shorter toward the poll;
          // slow wobble only (no per-card sawtooth)
          const wob = 0.94 + 0.12 * G.util.noise2(q.st * 9.0 + ci * 5.3, 1.7);
          const rag = 1 + 0.3 * clamp((2 * G.util.noise2(q.st / 0.05 + ci * 17.3, ci * 5.1 + 3.3) - 1) / 0.7, -1, 1);
          const hgt = 0.06 * lerp(0.3, 1, sstep(0.0, 0.16, t)) * lerp(1, 0.6, sstep(0.8, 1.0, t)) * (outer ? 0.8 : 1) * wob * rag;
          const tilt = norm3(add3(q.up, mul3(q.T, 0.1)));
          const base = add3(add3(q.p, mul3(q.up, -0.012)), [off, 0, 0]);
          const tip = add3(add3(base, mul3(tilt, hgt + 0.012)), [off * (outer ? 1.9 : 1.4), 0, 0]);
          B.push(base); Tp.push(tip); U.push(u); Wt.push(q.w); Nup.push(q.up); CR.push(q.root); CT.push(q.tip);
        }
        for (const face of [1, -1]) {
          let prev = null;
          for (let i = 0; i < B.length; i++) {
            const n = norm3(add3(mul3(Nup[i], 0.8), [0.6 * face, 0, 0]));
            const a = cards.vert(B[i], Wt[i], { uv: [U[i], 1], col: CR[i], nrm: n });
            const b = cards.vert(Tp[i], Wt[i], { uv: [U[i], 0.02], col: CT[i], nrm: n });
            if (prev) {
              // front face toward +x for face = 1 (base->tip = up, prev->cur = forward: up x fwd = +x)
              if (face > 0) { cards.tri(prev[0], prev[1], a); cards.tri(prev[1], b, a); }
              else { cards.tri(prev[0], a, prev[1]); cards.tri(prev[1], a, b); }
            }
            prev = [a, b];
          }
        }
      }
    }
    // --- tail tuft: cards hanging from the end of the tail ---
    {
      const rnd = G.util.mulberry32(77);
      const tw = (y) => (y > 1.27 ? mixW(one('tail4'), one('tail5'), sstep(1.42, 1.27, y)) : one('tail5'));
      const tailAt = (y) => [0, y, lerp(-1.278, -1.29, clamp((1.56 - y) / 0.3, 0, 1))];
      const NC = 26;
      for (let i = 0; i < NC; i++) {
        const ang = (i / NC) * Math.PI * 2 + rnd() * 0.3;
        const dir = [Math.sin(ang), 0, Math.cos(ang)];
        const tan = [Math.cos(ang), 0, -Math.sin(ang)];
        const y0 = lerp(1.43, 1.24, rnd());
        const Lc = lerp(0.24, 0.40, rnd()) * (y0 > 1.34 ? 1.0 : 0.85);
        const wd = lerp(0.03, 0.05, rnd());
        const spread = lerp(0.025, 0.05, rnd());
        const root = add3(tailAt(y0), mul3(dir, 0.012));
        const SEG = 5;
        let prev = null;
        for (let s = 0; s <= SEG; s++) {
          const t = s / SEG;
          const bulge = Math.sin(Math.PI * Math.pow(t, 0.8)) * spread + 0.01 * t;
          const c = add3(add3(root, [0, -Lc * t, 0]), mul3(dir, bulge));
          const wdt = wd * (0.6 + 0.6 * Math.sin(Math.PI * Math.min(1, t * 0.9 + 0.1)));
          const wv = tw(c[1]);
          const a = tuftCards.vert(add3(c, mul3(tan, -wdt / 2)), wv, { uv: [i * 0.37, 1 - t], col: tuftCol });
          const b = tuftCards.vert(add3(c, mul3(tan, wdt / 2)), wv, { uv: [i * 0.37 + 0.35, 1 - t], col: tuftCol });
          if (prev) { tuftCards.tri(prev[0], a, prev[1]); tuftCards.tri(prev[1], a, b); }
          prev = [a, b];
        }
      }
      // stray strands
      for (let i = 0; i < 70; i++) {
        const ang = rnd() * Math.PI * 2;
        const dir = [Math.sin(ang), 0, Math.cos(ang)];
        const y0 = lerp(1.42, 1.22, rnd());
        const Lc = lerp(0.2, 0.42, rnd());
        const root = add3(tailAt(y0), mul3(dir, 0.01));
        addStrand(strands, root, [dir[0] * 0.25, -1, dir[2] * 0.25], Lc, 0.0025, tuftCol, tw, 0.04 * rnd(), dir);
      }
    }
    /** Thin tapered ribbon strand (3 segments), bending along `bend` by `curl`. */
    function addStrand(part, root, dir, L, width, col, wfun, curl, bend) {
      dir = norm3(dir);
      let side = cross3(dir, [0, 1, 0.3]);
      if (len3(side) < 1e-3) side = [1, 0, 0];
      side = norm3(side);
      let prev = null;
      const SEG = 3;
      for (let s = 0; s <= SEG; s++) {
        const t = s / SEG;
        const c = add3(add3(root, mul3(dir, L * t)), mul3(bend || [0, 0, 0], curl * t * t));
        const wd = width * (1 - 0.85 * t);
        const w = wfun(c[1]);
        const a = part.vert(add3(c, mul3(side, -wd)), w, { col });
        const b = part.vert(add3(c, mul3(side, wd)), w, { col });
        if (prev) { part.tri(prev[0], a, prev[1]); part.tri(prev[1], a, b); }
        prev = [a, b];
      }
    }
    // --- ossicone tufts: a rounded brush of black hair over the knob ---
    // A thin clumpy hair shell offset from the ossicone surface (thickening from nothing on the
    // upper shaft to ~5 mm over the dome, so the outline is never a cut-off cap), then many longer
    // strands standing up out of it (a brush that closes in a rounded point, not a pompom) and a
    // fringe lying down over the shaft below it.
    {
      const rnd = G.util.mulberry32(31);
      const o = ossTips[0];
      const capDark = lin(0x120d0a), capBrown = lin(0x2c1d13);
      const L = o.L;
      // surface point / outward normal of the ossicone at (u, psi), left side
      const radial = (ps) => add3(mul3(o.side, Math.sin(ps)), mul3(o.back, -Math.cos(ps)));
      const surf = (u, ps) => {
        const rd = radial(ps), r = o.rad(u);
        let n;
        if (u >= o.UD) { const z = clamp((u - o.UD) / (o.RD / L), 0, 1); n = norm3(add3(mul3(rd, Math.sqrt(1 - z * z)), mul3(o.ax, z))); }
        else { const dr = (o.rad(u + 0.01) - o.rad(u - 0.01)) / (0.02 * L); n = norm3(madd3(rd, o.ax, -dr)); }
        return { p: add3(o.cen(Math.min(u, o.UT)), mul3(rd, r)), n };
      };
      const thick = (u, ps) => lerp(-0.0012, 0.0024, sstep(0.7, 0.83, u + 0.025 * Math.sin(3 * (ps || 0) + 1) + 0.018 * Math.sin(5 * (ps || 0) + 2))) + 0.0022 * sstep(0.86, o.UT, u);
      const clump = (u, ps, k) => 1 + 0.18 * Math.sin(3 * ps + 1.3 + k) * Math.sin(5 * u + 2 * ps) + 0.1 * Math.sin(7 * ps - 3 * u + k);
      const MS = 22, uS = [0.66, 0.7, 0.74, 0.78, 0.82, 0.86, 0.9];
      for (let k = 1; k <= 6; k++) uS.push(o.UD + (o.RD / L) * Math.sin((k / 7) * Math.PI * 0.5));
      for (const sx of [1, -1]) {
        const hw = () => one('head');
        const mir = (p) => [p[0] * sx, p[1], p[2]];
        const rows = [];
        for (let k = 0; k < uS.length; k++) {
          const u = uS[k], ids = [];
          for (let j = 0; j < MS; j++) {
            const ps = (j / MS) * Math.PI * 2;
            const q = surf(u, ps);
            const t = thick(u, ps) * (thick(u, ps) > 0 ? clump(u, ps, sx) : 1);
            const c = lerp3(capBrown, capDark, clamp(0.4 + 0.6 * (u - 0.64) / 0.3 + 0.15 * Math.sin(5 * ps), 0, 1));
            ids.push(strands.vert(mir(madd3(q.p, q.n, t)), one('head'), { col: c }));
          }
          rows.push(sx > 0 ? ids : ids.slice().reverse());
        }
        // (vertex order runs from the front toward +side: outward for the left tuft; the mirrored
        // copy is reversed)
        const AxB = cross3(o.side, mul3(o.back, -1));
        tube(strands, dot3(AxB, o.ax) > 0 ? rows : rows.map((r) => r.slice().reverse()));
        const topC = mir(madd3(o.cen(o.UT), o.ax, thick(o.UT) * 1.05));
        const lastRow = rows[rows.length - 1];
        fanEnd(strands, dot3(AxB, o.ax) > 0 ? lastRow : lastRow.slice().reverse(), strands.vert(topC, one('head'), { col: capDark }));
        // strands standing out of the tuft: up and out, longer toward the top, curling inward
        for (let i = 0; i < 340; i++) {
          const u = lerp(0.74, o.UT - 0.004, Math.pow(rnd(), 0.55));
          const ps = rnd() * Math.PI * 2;
          const q = surf(u, ps);
          const root = madd3(q.p, q.n, Math.max(0, thick(u, ps)) * 0.8);
          const upw = lerp(1.8, 3.2, sstep(0.74, o.UT, u));
          const dir = add3(add3(mul3(q.n, 0.55), mul3(o.ax, upw)), [(rnd() - 0.5) * 0.6, (rnd() - 0.5) * 0.6, (rnd() - 0.5) * 0.6]);
          const len = lerp(0.008, 0.017, rnd()) * lerp(0.7, 1.15, sstep(0.76, o.UT, u));
          addStrand(strands, mir(root), mir(dir), len, 0.001, rnd() < 0.3 ? capBrown : capDark, hw, 0.004, mir(mul3(q.n, -1)));
        }
        // fringe: hairs lying down over the shaft below the tuft (no hard lower edge)
        for (let i = 0; i < 40; i++) {
          const u = lerp(0.72, 0.8, rnd()), ps = rnd() * Math.PI * 2;
          const q = surf(u, ps);
          const root = madd3(q.p, q.n, Math.max(0.001, thick(u, ps)) * 0.7);
          const dir = add3(mul3(o.ax, -1), mul3(q.n, 0.12 + 0.12 * rnd()));
          addStrand(strands, mir(root), mir(dir), lerp(0.006, 0.011, rnd()), 0.001, capBrown, hw, 0.001, mir(q.n));
        }
      }
    }
    // --- ear fringe: a few short pale hairs along the inner rims, combed into the cup ---
    {
      const rnd = G.util.mulberry32(43);
      const fringe = lin(0xe6dac2);
      for (const sx of [1, -1]) {
        const ew = () => one(sx > 0 ? 'ear_L' : 'ear_R');
        for (const e of earRim) {
          if (rnd() < 0.35) continue;
          const root = [e.p[0] * sx + (rnd() - 0.5) * 0.004, e.p[1] + (rnd() - 0.5) * 0.004, e.p[2] + (rnd() - 0.5) * 0.004];
          const d = [e.d[0] * sx + (rnd() - 0.5) * 0.7, e.d[1] + (rnd() - 0.5) * 0.7, e.d[2] + (rnd() - 0.5) * 0.7];
          addStrand(strands, root, d, lerp(0.006, 0.013, rnd()) * (1 - 0.35 * e.uu), 0.0008, fringe, ew, 0.002, [0, -1, 0]);
        }
      }
    }

    /* ================================================================== */
    /* Nostril slits and lip crease: soft vertex-alpha decals on the muzzle */
    /* ================================================================== */
    // The slits and the crease are sculpted into the skin (headSculpt); these decals only add the
    // dark shading inside them: a thin shell over the skin triangles around each feature, lifted
    // ~0.7 mm along the skin normal (same skin weights, so they open with the mouth), whose
    // vertex alpha falls off with the distance to the slit / crease line.
    const nose = new Part('nose', 4);   // RGBA vertex colours (alpha = decal opacity)
    const rgba = (c, a) => [c[0], c[1], c[2], a];
    const decalCore = lin(0x2a1f19), decalShade = lin(0x5a4535);
    {
      const nV = mainV1, P = skin.pos, I = skin.idx;
      const N = new Float32Array(nV * 3);
      for (let t = 0; t < I.length; t += 3) {
        const a = I[t], b = I[t + 1], c = I[t + 2];
        if (a >= nV || b >= nV || c >= nV) continue;
        const n = cross3(sub3(skin.p(b), skin.p(a)), sub3(skin.p(c), skin.p(a)));
        for (const v of [a, b, c]) { N[3 * v] += n[0]; N[3 * v + 1] += n[1]; N[3 * v + 2] += n[2]; }
      }
      const nost = headDbg.nostril;
      // [alpha, shade(0) .. core(1)] at a skin vertex
      const dec = new Map();
      const decalAt = (v) => {
        if (dec.has(v)) return dec.get(v);
        const p = [P[3 * v], P[3 * v + 1], P[3 * v + 2]];
        const h = toHead(p), f = h[0], u = h[1], ax = Math.abs(h[2]);
        let al = 0, core = 0;
        if (f > 0.45 && f < 0.72) {
          // lip crease: a thin dark line with a faint shadow under the upper lip
          // (thinner and fainter toward the corner)
          const dc = creaseDist(f, u, ax), cf = sstep(CREASE_F0 - 0.004, CREASE_F0 + 0.02, f) * lerp(0.55, 1, sstep(CREASE_F0, 0.56, f));
          const aC = cf * (0.5 * gau(dc / 0.0019) + 0.12 * gau(dc / 0.0045));
          // nostril surroundings: a faint darker halo over the indentation
          const aN = nost ? 0.16 * gau(polyDist(nost, [f, u, ax]) / 0.008) : 0;
          al = Math.max(aC, aN);
          core = aC >= aN ? gau(dc / 0.0032) : 0;
        }
        const r = [al, core];
        dec.set(v, r);
        return r;
      };
      const remap = new Map();
      const dv = (v) => {
        if (remap.has(v)) return remap.get(v);
        const [al, core] = decalAt(v);
        const n = norm3([N[3 * v], N[3 * v + 1], N[3 * v + 2]]);
        const id = nose.vert(madd3(skin.p(v), n, 0.0007), skin.w[v], { col: rgba(lerp3(decalShade, decalCore, core), al) });
        remap.set(v, id);
        return id;
      };
      for (let t = 0; t < I.length; t += 3) {
        const a = I[t], b = I[t + 1], c = I[t + 2];
        if (a >= nV || b >= nV || c >= nV) continue;
        if (Math.abs(P[3 * a + 1] - 3.9) > 0.15) continue;
        if (decalAt(a)[0] < 0.01 && decalAt(b)[0] < 0.01 && decalAt(c)[0] < 0.01) continue;
        nose.tri(dv(a), dv(b), dv(c));
      }
      // nostril slits: crisp dark comma-shaped openings (wider at the front-lower end), ray-cast
      // onto the sculpted skin along the slit (same direction as the sculpt's slit placement)
      if (nost) {
        const tris = [];
        for (let t = 0; t < I.length; t += 3) {
          const a = I[t], b = I[t + 1], c = I[t + 2];
          if (a >= nV || b >= nV || c >= nV) continue;
          const h = toHead(skin.p(a));
          if (h[0] > 0.56 && h[1] > -0.02) tris.push([a, b, c]);
        }
        const ray = (o, d) => {
          let best = null, bt = Infinity;
          for (const tr of tris) {
            const A = skin.p(tr[0]), B = skin.p(tr[1]), C = skin.p(tr[2]);
            const e1 = sub3(B, A), e2 = sub3(C, A), pv = cross3(d, e2), det = dot3(e1, pv);
            if (Math.abs(det) < 1e-12) continue;
            const inv = 1 / det, tv = sub3(o, A), uu = dot3(tv, pv) * inv;
            if (uu < 0 || uu > 1) continue;
            const qv = cross3(tv, e1), vv = dot3(d, qv) * inv;
            if (vv < 0 || uu + vv > 1) continue;
            const tt = dot3(e2, qv) * inv;
            if (tt > 1e-5 && tt < bt) {
              bt = tt;
              const w = [];
              for (const e of skin.w[tr[0]]) w.push([e[0], e[1] * (1 - uu - vv)]);
              for (const e of skin.w[tr[1]]) w.push([e[0], e[1] * uu]);
              for (const e of skin.w[tr[2]]) w.push([e[0], e[1] * vv]);
              best = { p: add3(o, mul3(d, tt)), n: norm3(cross3(e1, e2)), w };
            }
          }
          return best;
        };
        const nd = norm3(add3(mul3(U3, -0.92), mul3(F3, -0.4)));
        const nn = nost.length - 1;
        const slitAt = (t, sx) => { const x = clamp(t, 0, 1) * nn, k = Math.min(nn - 1, Math.floor(x)), fr = x - k; const h = lerp3(nost[k], nost[k + 1], fr); return fromHead(h[0], h[1], h[2] * sx); };
        for (const sx of [1, -1]) {
          const dirW = norm3(sub3(slitAt(1, sx), slitAt(0, sx)));
          const perp = norm3(cross3(dirW, mul3(nd, -1)));
          // rings: [extent along (fraction of the half length), half width (m), alpha, colour]
          const RINGS = [[0.55, 0.0011, 0.92, decalCore], [0.86, 0.0024, 0.85, decalCore], [0.95, 0.0042, 0.3, decalShade], [1.0, 0.0068, 0.0, decalShade]];
          const NRr = 24, rings = [];
          let ok = true;
          for (const [ra, rb, al, cl] of RINGS) {
            const ring = [];
            for (let j = 0; j < NRr && ok; j++) {
              const an = (j / NRr) * Math.PI * 2;
              const t = 0.5 - 0.5 * Math.cos(an) * ra;                  // 0 = front-lower end
              const q = Math.sin(an) * rb * (1.35 - 0.7 * t);           // comma: wider at the front
              const P0 = madd3(slitAt(t, sx), perp, q);
              const hit = ray(madd3(P0, nd, -0.06), nd);
              if (!hit) { ok = false; break; }
              ring.push(nose.vert(madd3(hit.p, hit.n, 0.0008), hit.w, { col: rgba(cl, al) }));
            }
            rings.push(ring);
          }
          if (!ok) continue;
          const ctr = ray(madd3(slitAt(0.45, sx), nd, -0.06), nd);
          if (!ctr) continue;
          fanStart(nose, nose.vert(madd3(ctr.p, ctr.n, 0.0008), ctr.w, { col: rgba(decalCore, 0.92) }), rings[0]);
          tube(nose, rings);
        }
      }
    }

    /* ================================================================== */
    /* Materials                                                           */
    /* ================================================================== */
    const materials = {};
    materials.coat = coatMat || new THREE.MeshStandardMaterial({ color: new THREE.Color(0xa8693a), roughness: 0.85 });
    materials.hoof = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
    // (each mane card has a front and a back copy with their own normals -> single-sided)
    materials.mane = new THREE.MeshStandardMaterial({ map: hairTexture(THREE, 'brush'), vertexColors: true, roughness: 0.85, side: THREE.FrontSide, alphaTest: 0.5 });
    materials.tuft = new THREE.MeshStandardMaterial({ map: hairTexture(THREE, 'tuft'), vertexColors: true, roughness: 0.75, side: THREE.DoubleSide, alphaTest: 0.4 });
    materials.hairStrands = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, side: THREE.DoubleSide });
    // eyelashes: fully rough, weak sky reflection, so thin lashes seen edge-on never turn pale grey
    materials.lash = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1.0, envMapIntensity: 0.3, side: THREE.DoubleSide });
    // soft decals (nostrils, lip crease): RGBA vertex colours, blended over the skin
    materials.nose = new THREE.MeshStandardMaterial({ vertexColors: true, transparent: true, depthWrite: false, roughness: 0.7, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    // eye: soft, very dark brown iris (texture) under a thin wet clear coat (not glassy)
    materials.eye = new THREE.MeshPhysicalMaterial({ map: eyeTexture(THREE), roughness: 0.6, clearcoat: 0.3, clearcoatRoughness: 0.15, specularIntensity: 0.25, envMapIntensity: 0.7 });
    // (the eyelids use materials.coat: see the eyes section)

    /* ================================================================== */
    /* Assemble                                                            */
    /* ================================================================== */
    const group = new THREE.Group();
    group.name = 'giraffe';
    group.add(rig.root);
    rig.root.updateMatrixWorld(true);
    const meshes = [];
    const geoms = {};
    function addMesh(part, mat, name) {
      if (!part.count) return null;
      const g = toGeometry(THREE, part);
      geoms[name] = g;
      const m = new THREE.SkinnedMesh(g, mat);
      m.name = name;
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = true;
      group.add(m);
      m.bind(rig.skeleton, new THREE.Matrix4());
      meshes.push(m);
      return m;
    }
    const skinMesh = addMesh(skin, materials.coat, 'skin');
    addMesh(hoofPart, materials.hoof, 'hooves');
    addMesh(cards, materials.mane, 'mane');
    addMesh(tuftCards, materials.tuft, 'tuft');
    addMesh(strands, materials.hairStrands, 'hairStrands');
    const noseMesh = addMesh(nose, materials.nose, 'nose');
    if (noseMesh) noseMesh.castShadow = false;

    /* ---------------- eyes: eyeball, blinking lids, lashes ---------------- */
    // Eyeball: a plain mesh in an eye group (child of the head bone) at the eye centre, axes
    // (hx, up, o). Lids: spherical shells around the ball (a little larger, so they never touch it)
    // skinned 100% to two small bones per eye at the eye centre and drawn with the COAT material,
    // so the lid hair continues the surrounding coat; the shell's rim rolls over onto the ball as a
    // thin lip of bare dark skin (coat tint < -1). setBlink rotates the lid bones about hx.
    // Upper lashes: long dark strands on each upper-lid bone, curving up and out.
    const headBone = rig.bones.head;
    const headRest = rig.restWorld.head;
    const lids = [];
    const lidBones = [];                                    // [up_L, lo_L, up_R, lo_R]
    const D2R = Math.PI / 180;
    // Aperture (almond). Each lid shell is a hemisphere (margin = great circle through +-hx, the
    // lid rotation axis) whose pole is tilted back by beta: upper margin 53 deg from "up" on the eye
    // axis, lower margin 123 deg. Toward the corners each margin bends (lidTh) onto the horizontal
    // plane through the eye axis, so the two margins meet in pointed canthi well inside the visible
    // part of the ball and run on together as one closed slit out to the skin. Because both margins
    // pass through the rotation axis, the shut lids (upper swung down past the raised lower one)
    // cover the whole ball: no corner gaps at any shut angle >= ~1.1 rad.
    const betaU = 37 * D2R, thU = 90 * D2R, betaL = 33 * D2R, thL = 90 * D2R;
    const BLINK_UP = 1.2, BLINK_LO = 0.16;                  // lid rotations (rad) when shut (closed from v ~ 0.92)
    const CANTH = Math.sin(0.19 * Math.PI);                 // margin azimuth of the canthi (sin ph)
    /** Margin polar angle at shell azimuth ph (ph = pi/2: front of the eye; 0, pi: the corners).
     *  The hidden back half (sin ph < 0) stays a plain hemisphere: bent up to the horizontal it
     *  would swing its lip out over the top of the ball when the upper lid shuts. */
    const lidTh = (ph, beta) => {
      const s = Math.max(0, Math.sin(ph));
      const w = Math.pow(clamp((1 - s) / (1 - CANTH), 0, 1), 1.5);
      const thH = Math.PI / 2 + Math.atan(s * Math.tan(beta)) + 1 * D2R; // 1 deg past the horizontal
      return Math.PI / 2 + w * (thH - Math.PI / 2);
    };
    const lidPart = new Part('lids');
    {
      // The lower shell is smaller than every part of the upper one (incl. its flatter cap), so the
      // shut upper lid slides over it and no lower-lid vertex pokes through the upper's flat facets;
      // both stay clear of the eyeball's vertices (checked numerically, open and shut).
      const rEye = EYE_R, rLid = rEye * 1.05, rLo = rEye * 1.028, rIn = rEye * 1.008, rCap = rEye * 1.03;
      // shell profile [polar angle from the cap pole, radius, bare-skin amount, extra darkening]
      // for the base margin angle thM; the rows are bent toward the corners per vertex (lidTh)
      const profile = (thM, upper) => {
        const rO = upper ? rLid : rLo;
        const rho = (rO - rIn) / 2, rm = (rO + rIn) / 2;
        const te = thM - rho / rm;
        const rows = upper
          // upper lid: the cap (only seen when shut) is flatter and a little darker toward its top
          // (the fold under the brow); a ~2.5 mm darkening band in front of the bare lip
          // (rows <= ~0.3 rad apart even where bent, so the flat facets never dip into the ball)
          ? [[0.35, rCap, 0, 0.1], [0.65, lerp(rCap, rLid, 0.3), 0, 0.05], [0.95, lerp(rCap, rLid, 0.75), 0, 0], [1.2, rLid, 0, 0],
            [thM - 0.19, rLid, 0, 0], [thM - 0.11, rLid, 0.35, 0], [thM - 0.07, rLid, 1, 0]]
          // (coat -> bare over one ~1 mm band, so no darkened-coat zone shows in between)
          : [[0.4, rLo, 0, 0], [0.72, rLo, 0, 0], [1.0, rLo, 0, 0], [1.22, rLo, 0, 0], [thM - 0.19, rLo, 0, 0], [thM - 0.1, rLo, 0, 0], [thM - 0.068, rLo, 1, 0]];
        for (const k of [0, 1, 2, 3]) { const ps = k * Math.PI / 3; rows.push([te + (rho / rm) * Math.sin(ps), rm + rho * Math.cos(ps), 1, 0]); }
        rows.push([te - 0.14, rIn, 1, 0]);                  // inner face, against the eyeball
        return rows;
      };
      const { o, up, hx } = eyeFrame;
      const toW = (q) => add3(add3(add3(EYE_C, mul3(hx, q[0])), mul3(up, q[1])), mul3(o, q[2]));
      // lid coat: the even brown eye ring of the coat field (headCoat), so the whole shell (also
      // the cap that only shows when shut) is a plain skin fold, not a sample of the pattern
      const lidCoat = (pw, bare, dk) => {
        const c = coatAt(pw, stationOf(mainLoft, pw));
        c[2] -= dk;
        if (bare > 0) c[2] = lerp(c[2], -2, bare);
        return c;
      };
      // azimuths: 16 segments over the front half (ph 0..pi, the part that shows when open); the back
      // half is mostly hidden: fine next to the corners (where the lip, rolled in to 1.008 R, would
      // otherwise let the ball show through its flat facets), coarse at the very back; the upper
      // one a little finer there, as its pole region swings out under the brow when shut
      const MF = 16;
      const BACK = { up: [0, 8, 20, 38, 60, 90, 120, 142, 160, 172, 180], lo: [0, 8, 20, 40, 90, 140, 160, 172, 180] }; // deg
      for (const [bi, upper] of [[0, true], [1, false]]) {
        const beta = upper ? betaU : betaL, sy = upper ? 1 : -1;
        const back = upper ? BACK.up : BACK.lo, M = MF + back.length - 1;
        const phOf = (j) => (j <= MF ? (j / MF) * Math.PI : Math.PI + back[j - MF] * D2R);
        const rows = [];
        const thM = upper ? thU : thL;
        for (const [th0, r, bare, dk] of profile(thM, upper)) {
          const ids = [];
          for (let j = 0; j < M; j++) {
            const ph = phOf(j);
            const th = th0 + (lidTh(ph, beta) - thM) * Math.min(1, th0 / thM); // bend toward the canthi
            const q = [-r * Math.cos(ph) * Math.sin(th), sy * r * Math.cos(th), r * Math.sin(ph) * Math.sin(th)];
            // tilt the cap pole back (toward -o) by beta
            const qt = [q[0], q[1] * Math.cos(beta) + sy * q[2] * Math.sin(beta), -sy * q[1] * Math.sin(beta) + q[2] * Math.cos(beta)];
            const pw = toW(qt);
            // (past the canthi the closed slit out to the skin is a furred crease, not a dark lip)
            const bareC = bare * lerp(0.15, 1, sstep(CANTH - 0.1, CANTH, Math.sin(ph)));
            ids.push(lidPart.vert(pw, [[bi, 1]], { coat: lidCoat(pw, bareC, dk) }));
          }
          rows.push(ids);
        }
        // outward winding: check one outer-surface triangle against the radial direction
        const a = lidPart.p(rows[1][4]), b = lidPart.p(rows[2][4]), c2 = lidPart.p(rows[1][5]);
        const nrm = cross3(sub3(b, a), sub3(c2, a));
        const rr = dot3(nrm, sub3(a, EYE_C)) > 0 ? rows : rows.map((r) => r.slice().reverse());
        tube(lidPart, rr);
        // close the shell at its pole (a shut upper lid swings the pole region out of the skin)
        const rp = upper ? rCap : rLo;
        const qp = [0, sy * rp * Math.cos(beta), -rp * Math.sin(beta)];
        const pp = toW(qp);
        fanStart(lidPart, lidPart.vert(pp, [[bi, 1]], { coat: lidCoat(pp, 0, upper ? 0.1 : 0) }), rr[0]);
      }
      mirrorRange(lidPart, 0, lidPart.count, 0, lidPart.idx.length, [2, 3, 0, 1]);

      // lashes (upper-cap frame: pole = +Y before the tilt; a mesh under each upper-lid bone).
      // ~45 lashes in small clumps along the open margin. They leave the lid edge outward along
      // the eye axis and forward (a little down), then curl up late: an arc, not upright spikes.
      // Longest a little in front of the middle, shorter toward both corners, shortest and least
      // curled at the back corner (so the far eye's lashes stay inside the head's outline).
      const lashPart = new Part('lashes');
      const lashCol = lin(0x110b08);
      const lr = G.util.mulberry32(29);
      const NL = 46;
      const cbU = Math.cos(betaU), sbU = Math.sin(betaU);
      const oC = [0, -sbU, cbU], upC = [0, cbU, sbU], fwdC = [-1, 0, 0]; // eye axis, up, forward (cap frame)
      let clump = null;
      for (let i = 0; i < NL; i++) {
        // lashes come in small clumps (shared root region and direction)
        if (!clump || lr() < 0.4) clump = { t: (i + 0.5) / NL, d: [(lr() - 0.5) * 0.25, (lr() - 0.5) * 0.2], L: 0.88 + 0.24 * lr() };
        const t = clamp(clump.t + (lr() - 0.5) * 0.6 / NL, 0.01, 0.99);
        const ph = lerp(0.2, 0.8, t) * Math.PI;          // along the open margin, canthus to canthus
        const thm = lidTh(ph, betaU);
        const m = [-Math.cos(ph) * Math.sin(thm), Math.cos(thm), Math.sin(ph) * Math.sin(thm)];
        const root = add3(mul3(m, rLid * 0.995), mul3(upC, 0.0006));
        let dir = add3(add3(mul3(m, 0.65), mul3(oC, 0.5)), add3(mul3(fwdC, lerp(1.0, 0.15, t)), mul3(upC, -0.45)));
        dir = norm3(add3(dir, [clump.d[0] + (lr() - 0.5) * 0.08, clump.d[1] + (lr() - 0.5) * 0.08, 0]));
        const prof = Math.pow(Math.sin(Math.PI * clamp(t * 1.08, 0, 1)), 0.8);
        const L = (0.008 + 0.012 * prof) * (1 - 0.35 * sstep(0.55, 1.0, t)) * clump.L * (0.9 + 0.2 * lr());
        const curl = (0.35 + 0.2 * lr()) * (1 - 0.5 * sstep(0.55, 1.0, t));
        const w0 = 0.0005 * (0.8 + 0.4 * lr());
        // two crossed ribbons so a lash reads from any side; the curl (toward up) comes late (u^3)
        const s1 = norm3(cross3(dir, [0, 1, 0.3])), s2 = norm3(cross3(dir, s1));
        for (const sd of [s1, s2]) {
          let prev = null;
          for (let k = 0; k <= 3; k++) {
            const u = k / 3;
            const c = add3(add3(root, mul3(dir, L * u)), mul3(upC, curl * L * u * u * u));
            const wd = w0 * (1 - 0.85 * u);
            const va = lashPart.vert(add3(c, mul3(sd, -wd)), [[0, 1]], { col: lashCol });
            const vb = lashPart.vert(add3(c, mul3(sd, wd)), [[0, 1]], { col: lashCol });
            if (prev) { lashPart.tri(prev[0], va, prev[1]); lashPart.tri(prev[1], va, vb); }
            prev = [va, vb];
          }
        }
      }
      const lashGeo = new THREE.BufferGeometry();
      lashGeo.setAttribute('position', new THREE.Float32BufferAttribute(lashPart.pos, 3));
      lashGeo.setAttribute('color', new THREE.Float32BufferAttribute(lashPart.col, 3));
      lashGeo.setIndex(lashPart.idx);
      lashGeo.computeVertexNormals();

      const eyeGeo = new THREE.SphereGeometry(rEye, 22, 16);
      for (const sx of [1, -1]) {
        const ctr = [EYE_C[0] * sx, EYE_C[1], EYE_C[2]];
        const oS = [o[0] * sx, o[1], o[2]], upS = [up[0] * sx, up[1], up[2]];
        const hxS = cross3(upS, oS);
        const eg = new THREE.Group();
        eg.name = sx > 0 ? 'eye_L' : 'eye_R';
        eg.position.set(ctr[0] - headRest.x, ctr[1] - headRest.y, ctr[2] - headRest.z);
        eg.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(
          new THREE.Vector3().fromArray(hxS), new THREE.Vector3().fromArray(upS), new THREE.Vector3().fromArray(oS)));
        const ball = new THREE.Mesh(eyeGeo, materials.eye);
        ball.castShadow = false; ball.receiveShadow = true;
        eg.add(ball);
        const upB = new THREE.Bone(), loB = new THREE.Bone();
        upB.name = sx > 0 ? 'lidUp_L' : 'lidUp_R';
        loB.name = sx > 0 ? 'lidLo_L' : 'lidLo_R';
        const lashFrame = new THREE.Object3D();
        lashFrame.rotation.x = -betaU;
        const lash = new THREE.Mesh(lashGeo, materials.lash);
        lash.castShadow = false;
        lashFrame.add(lash);
        upB.add(lashFrame);
        eg.add(upB, loB);
        headBone.add(eg);
        lidBones.push(upB, loB);
        lids.push({ up: upB, lo: loB });
      }
    }
    // bind the lid shells to their own small skeleton (group at the origin = bind pose)
    group.updateMatrixWorld(true);
    {
      const lidSkel = new THREE.Skeleton(lidBones);
      const g = toGeometry(THREE, lidPart);
      geoms.lids = g;
      const m = new THREE.SkinnedMesh(g, materials.coat);
      m.name = 'lids';
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = true;
      group.add(m);
      m.bind(lidSkel, new THREE.Matrix4());
      meshes.push(m);
    }
    function setBlink(t) {
      t = clamp(t, 0, 1);
      for (const l of lids) {
        l.up.rotation.x = t * BLINK_UP;   // upper lid sweeps down over the eye
        l.lo.rotation.x = -t * BLINK_LO;  // lower lid rises a little
      }
    }

    group.updateMatrixWorld(true);

    // Debug data: construction internals, for inspection from the console
    const debug = {
      mainRings: main.rings.map((r) => ({ D: r.D, V: r.V, st: r.st, c: r.c, T: r.T })),
      mainRingIdx, MM, ringSplit, creaseRow: CJ, crease: CREASE3,
      spineJoints: spine.js,
      apps: apps.map((a) => ({ name: a.name, rings: a.loft.rings.map((r) => ({ c: r.c, T: r.T, st: r.st })), joints: a.ch.js })),
      geoms,
      maneLine: maneDebug,
      eye: { centre: EYE_C, skin: eyeFrame.skinP, o: eyeFrame.o },
    };

    return { group, rig, meshes, materials, setBlink, skinMesh, debug };
  };
})();
