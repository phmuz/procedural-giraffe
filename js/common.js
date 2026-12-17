/* common.js — shared rig definition, terrain, walking path and helpers.
 * Loaded first (after THREE is on window). Classic script, no imports.
 * Coordinate system (giraffe-local / bind space): metres, +Y up, +Z forward
 * (the giraffe faces +Z), +X is the giraffe's LEFT side. Ground at y = 0.
 */
(function () {
  'use strict';
  const G = window.G;
  const THREE = window.THREE;

  /* ------------------------------------------------------------------ */
  /* Math helpers                                                        */
  /* ------------------------------------------------------------------ */
  const U = (G.util = {});
  U.clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  U.lerp = (a, b, t) => a + (b - a) * t;
  U.smoothstep = (a, b, x) => {
    const d = b - a;
    const t = d !== 0 ? U.clamp((x - a) / d, 0, 1) : (x < a ? 0 : 1);
    return t * t * (3 - 2 * t);
  };
  /** Frame-rate independent exponential smoothing toward target. */
  U.damp = (current, target, lambda, dt) => U.lerp(current, target, 1 - Math.exp(-lambda * dt));
  /** Wrap x into [0, 1). */
  U.fract = (x) => x - Math.floor(x);
  /** Seeded PRNG, returns function () -> [0, 1). */
  U.mulberry32 = function (seed) {
    let a = seed | 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  function hash2(ix, iz) {
    let h = (Math.imul(ix | 0, 374761393) + Math.imul(iz | 0, 668265263)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  /** 2D value noise in [0, 1]. */
  U.noise2 = function (x, z) {
    const ix = Math.floor(x), iz = Math.floor(z);
    const fx = x - ix, fz = z - iz;
    const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
    const a = hash2(ix, iz), b = hash2(ix + 1, iz);
    const c = hash2(ix, iz + 1), d = hash2(ix + 1, iz + 1);
    return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
  };
  /** Fractal value noise in ~[0, 1]. */
  U.fbm2 = function (x, z, octaves) {
    let sum = 0, amp = 0.5, norm = 0;
    for (let i = 0; i < (octaves || 4); i++) {
      sum += amp * U.noise2(x, z);
      norm += amp;
      x = x * 2.03 + 17.1;
      z = z * 2.03 - 9.3;
      amp *= 0.5;
    }
    return sum / norm;
  };

  /* ------------------------------------------------------------------ */
  /* Terrain (single source of truth for ground height)                 */
  /* ------------------------------------------------------------------ */
  /** Ground height in metres at world (x, z). Gentle near the origin
   *  (slopes < ~3%), rising into distant hills beyond ~100 m. */
  G.terrainHeight = function (x, z) {
    let h =
      0.45 * Math.sin(x * 0.041 + 1.3) * Math.cos(z * 0.036 - 0.4) +
      0.22 * Math.sin((x + 0.6 * z) * 0.067 + 2.1) +
      0.07 * Math.sin(x * 0.17 + 0.7) * Math.sin(z * 0.21 + 1.9);
    const r = Math.sqrt(x * x + z * z);
    const t = U.smoothstep(85, 330, r);
    if (t > 0) h += t * t * (3 + 26 * U.fbm2(x * 0.006 + 13.1, z * 0.006 - 7.7, 4));
    return h;
  };
  /** Unit ground normal at (x, z); writes into out (THREE.Vector3) if given. */
  G.terrainNormal = function (x, z, out) {
    const e = 0.25;
    const hx = G.terrainHeight(x + e, z) - G.terrainHeight(x - e, z);
    const hz = G.terrainHeight(x, z + e) - G.terrainHeight(x, z - e);
    out = out || new THREE.Vector3();
    return out.set(-hx, 2 * e, -hz).normalize();
  };

  /* ------------------------------------------------------------------ */
  /* Walking path: a smooth closed loop (~200 m) around the origin.     */
  /* ------------------------------------------------------------------ */
  (function buildPath() {
    const N = 4096;
    const xs = new Float32Array(N + 1), zs = new Float32Array(N + 1), cum = new Float32Array(N + 1);
    for (let i = 0; i <= N; i++) {
      const t = (i / N) * Math.PI * 2;
      const r = 30 + 7 * Math.sin(2 * t + 0.6) + 3.5 * Math.sin(3 * t - 1.1);
      xs[i] = r * Math.cos(t);
      zs[i] = r * Math.sin(t);
      if (i > 0) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
    }
    const length = cum[N];
    // locate(s) sets locI (segment index) and locF (fraction along it); no allocation per call.
    let locI = 0, locF = 0;
    function locate(s) {
      s = ((s % length) + length) % length;
      if (!(s >= 0)) s = 0; // NaN guard
      let lo = 0, hi = N;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] <= s) lo = mid; else hi = mid;
      }
      locI = lo;
      locF = (s - cum[lo]) / Math.max(1e-6, cum[lo + 1] - cum[lo]);
    }
    const path = {
      /** Total loop length in metres. */
      length: length,
      /** Point at arc length s (wraps). out.y = terrain height. */
      pointAt(s, out) {
        locate(s);
        const i = locI, f = locF;
        out = out || new THREE.Vector3();
        out.x = xs[i] + (xs[i + 1] - xs[i]) * f;
        out.z = zs[i] + (zs[i + 1] - zs[i]) * f;
        out.y = G.terrainHeight(out.x, out.z);
        return out;
      },
      /** Unit horizontal tangent (direction of travel, increasing s). */
      tangentAt(s, out) {
        locate(s);
        const i = locI;
        out = out || new THREE.Vector3();
        out.set(xs[i + 1] - xs[i], 0, zs[i + 1] - zs[i]).normalize();
        return out;
      },
      /** Arc length of the closest path point to (x, z). If hintS is given,
       *  searches only +-15 m around it (fast, use per frame). */
      closestS(x, z, hintS) {
        let best = Infinity, bestI = 0;
        if (hintS === undefined) {
          for (let i = 0; i < N; i += 4) {
            const d = (xs[i] - x) ** 2 + (zs[i] - z) ** 2;
            if (d < best) { best = d; bestI = i; }
          }
        } else {
          locate(hintS);
          const c = locI;
          const span = Math.ceil((15 / length) * N);
          for (let k = -span; k <= span; k++) {
            const i = (((c + k) % N) + N) % N;
            const d = (xs[i] - x) ** 2 + (zs[i] - z) ** 2;
            if (d < best) { best = d; bestI = i; }
          }
        }
        return cum[bestI];
      },
      /** Approximate horizontal distance from (x, z) to the path (for placement). */
      distance(x, z) {
        let best = Infinity;
        for (let i = 0; i < N; i += 8) {
          const d = (xs[i] - x) ** 2 + (zs[i] - z) ** 2;
          if (d < best) best = d;
        }
        return Math.sqrt(best);
      },
    };
    G.path = path;
  })();

  /* ------------------------------------------------------------------ */
  /* Rig definition — bind pose, world coordinates (giraffe at origin,  */
  /* facing +Z). Every bone has IDENTITY rest rotation; only positions. */
  /* A bone sits at a joint; its segment runs to its (first) child.     */
  /* ------------------------------------------------------------------ */
  const CENTER = [
    // name,      parent,  [x, y, z]
    ['root', null, [0, 0, 0]],          // ground-level root under the trunk
    ['hips', 'root', [0, 2.30, -0.70]], // lumbosacral / pelvis
    ['spine', 'hips', [0, 2.42, -0.05]], // mid back (thoracolumbar)
    ['chest', 'spine', [0, 2.55, 0.55]], // cranial thorax, under the withers
    ['neck1', 'chest', [0, 2.72, 0.98]], // neck root (C7)
    ['neck2', 'neck1', [0, 3.10, 1.25]],
    ['neck3', 'neck2', [0, 3.48, 1.52]],
    ['neck4', 'neck3', [0, 3.86, 1.79]],
    ['head', 'neck4', [0, 4.22, 2.05]], // atlanto-occipital joint (back/base of skull)
    ['headTip', 'head', [0, 3.86, 2.60]], // leaf: tip of the nose / upper lip
    ['jaw', 'head', [0, 4.11, 2.10]],    // temporomandibular joint
    ['jawTip', 'jaw', [0, 3.81, 2.50]],  // leaf: front of lower lip
    ['tail1', 'hips', [0, 2.45, -1.12]], // tail root, top-rear of rump
    ['tail2', 'tail1', [0, 2.16, -1.21]],
    ['tail3', 'tail2', [0, 1.86, -1.26]],
    ['tail4', 'tail3', [0, 1.56, -1.28]],
    ['tail5', 'tail4', [0, 1.27, -1.29]], // end of tail vertebrae, tuft begins
    ['tailTip', 'tail5', [0, 0.95, -1.29]], // leaf: end of the black tuft
  ];
  // Left side (x > 0). Right side is generated by mirroring x. Parent names
  // without a suffix that are not CENTER bones get the same side suffix.
  const SIDE = [
    // front leg
    ['scapula', 'chest', [0.21, 2.86, 0.46]],      // dorsal tip of shoulder blade
    ['humerus', 'scapula', [0.30, 2.16, 0.88]],    // shoulder joint (point of shoulder)
    ['radius', 'humerus', [0.30, 1.72, 0.66]],     // elbow (at bottom of chest)
    ['metacarpus', 'radius', [0.29, 0.98, 0.70]],  // carpus ("front knee")
    ['pastern', 'metacarpus', [0.29, 0.27, 0.71]], // fetlock
    ['hoof', 'pastern', [0.29, 0.09, 0.81]],       // coffin joint (top of hoof)
    ['toe', 'hoof', [0.29, 0.0, 0.94]],            // leaf: hoof toe tip on ground
    // hind leg
    ['femur', 'hips', [0.27, 2.18, -0.82]],        // hip joint
    ['tibia', 'femur', [0.32, 1.62, -0.55]],       // stifle (knee)
    ['metatarsus', 'tibia', [0.27, 1.02, -0.98]],  // hock (tarsus), apex points back
    ['hpastern', 'metatarsus', [0.27, 0.27, -0.93]], // hind fetlock
    ['hhoof', 'hpastern', [0.27, 0.09, -0.83]],    // hind coffin joint
    ['htoe', 'hhoof', [0.27, 0.0, -0.70]],         // leaf: hind toe tip on ground
    // ear
    ['ear', 'head', [0.085, 4.25, 2.15]],          // ear base
    ['earTip', 'ear', [0.26, 4.29, 2.09]],         // leaf: ear tip (ears point sideways)
  ];

  const centerNames = new Set(CENTER.map((b) => b[0]));
  const BONES = CENTER.map((b) => ({ name: b[0], parent: b[1], pos: b[2] }));
  for (const [side, sx] of [['_L', 1], ['_R', -1]]) {
    for (const [name, parent, p] of SIDE) {
      BONES.push({
        name: name + side,
        parent: centerNames.has(parent) ? parent : parent + side,
        pos: [p[0] * sx, p[1], p[2]],
      });
    }
  }
  /** Ordered bone table: [{name, parent, pos:[x,y,z] (world bind position)}]. */
  G.BONES = BONES;

  /** Surface landmarks (world bind space) to help shape the skin. Not bones. */
  G.LANDMARKS = {
    withersTop: [0, 2.97, 0.60],
    rumpTop: [0, 2.62, -0.80],
    tailRootTop: [0, 2.50, -1.12],
    chestBottom: [0, 1.74, 0.60],   // girth / sternum, lowest point of chest
    bellyBottom: [0, 1.80, 0.00],
    flankBottom: [0, 1.92, -0.45],  // belly line rises toward the stifle fold
    chestFront: [0, 2.20, 1.02],    // prosternum / brisket front
    eye_L: [0.115, 4.15, 2.27], eye_R: [-0.115, 4.15, 2.27],
    ossiconeBase_L: [0.065, 4.28, 2.21], ossiconeTip_L: [0.075, 4.46, 2.20],
    ossiconeBase_R: [-0.065, 4.28, 2.21], ossiconeTip_R: [-0.075, 4.46, 2.20],
    poll: [0, 4.33, 2.13],          // top-back of the skull, between the ears
    nostril_L: [0.035, 3.90, 2.58], nostril_R: [-0.035, 3.90, 2.58],
    chin: [0, 3.78, 2.47],
    // head local frame: origin = head bone, f = toward nose, u = skull "up"
    headForward: [0, -0.548, 0.837],
    headUp: [0, 0.837, 0.548],
  };

  /** Key overall dimensions (metres). */
  G.DIM = { height: 4.46, withers: 2.97, hipHeight: 2.62, hoofSpacingZ: 1.64 };

  /**
   * Build the bone hierarchy. Returns
   * { root, bones: {name: THREE.Bone}, list: [THREE.Bone] (G.BONES order),
   *   skeleton: THREE.Skeleton, index: {name: i},
   *   restWorld: {name: Vector3}, restLocal: {name: Vector3} }.
   * Bones have identity rotation in rest pose. The skeleton's bone inverses
   * are computed here with the root at the origin, so the root must be added
   * to a container that is at the origin when meshes are bound
   * (mesh.bind(rig.skeleton, new THREE.Matrix4())).
   */
  G.buildRig = function () {
    const bones = {}, list = [], restWorld = {}, restLocal = {}, index = {};
    BONES.forEach((def, i) => {
      const b = new THREE.Bone();
      b.name = def.name;
      const w = new THREE.Vector3().fromArray(def.pos);
      restWorld[def.name] = w.clone();
      if (def.parent) {
        b.position.copy(w).sub(restWorld[def.parent]);
        bones[def.parent].add(b);
      } else {
        b.position.copy(w);
      }
      restLocal[def.name] = b.position.clone();
      bones[def.name] = b;
      index[def.name] = i;
      list.push(b);
    });
    bones.root.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(list);
    return { root: bones.root, bones, list, skeleton, index, restWorld, restLocal };
  };

  /** Reset every bone of a rig to its rest pose (identity rotation, rest position, unit scale). */
  G.resetRig = function (rig) {
    for (const b of rig.list) {
      b.position.copy(rig.restLocal[b.name]);
      b.quaternion.identity();
      b.scale.set(1, 1, 1);
    }
  };
})();
