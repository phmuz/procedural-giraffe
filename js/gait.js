/* gait.js — G.createGait(giraffe): procedural locomotion for the giraffe rig.
 *
 * Owns all motion: moves giraffe.group along G.path (pure pursuit steering) and
 * poses every bone each frame. Lateral-sequence, lateral-couplet walk (LH → LF → RH → RF,
 * limb phase 0.14) driven by a global phase, with the slow, nearly constant cadence and long
 * strides measured in walking giraffes (Bernstein-Kurtycz et al. 2023; Basu et al. 2019):
 *     v (m/s)      0.5    1.1    1.2    2.0    2.2
 *     stride (s)   2.37   2.22   2.09   1.36   1.26      f = max(0.40 + 0.045 v, v·duty / 1.6 m)
 *     duty         0.68   0.64   0.64   0.59   0.58      duty = 0.71 − 0.06 v
 *     stride (m)   1.18   2.45   2.51   2.71   2.77      (≈ 1.13 × shoulder height at 1.1 m/s)
 * Planted hooves are locked in world space and solved
 * with an analytic swing-plane IK (front: shoulder → fetlock with a carpus-dependent
 * virtual segment, hind: hip → fetlock with a hock-dependent virtual segment).
 * Swinging legs are animated in JOINT space: every joint blends from its lift-off angle
 * and angular velocity (no pops) to the IK solution of the predicted touchdown (arriving
 * with most of the joint velocity the stance will start with, so the hoof settles onto the
 * ground instead of slapping or sliding), plus flexion profiles (carpus/elbow, hock/stifle,
 * fetlock, coffin); a clearance pass scales the flexion if a hoof would scuff (now or ~0.1 s
 * ahead; the gain follows a critically damped spring, so it never kinks a joint), and in the
 * final approach the hoof is tilted about the coffin joint if toe or heel would dip. Fore swing:
 * the carpus folds to ≈ 65–75° and stays flexed while the forearm protracts, then extends as the
 * limb reaches forward; peak hoof clearance ≈ 0.2 m at 1.1 m/s, ≈ 0.25 m at 2.2 m/s, the sole
 * turns at most ≈ 100° from the ground (no high "hackney" lift). The curled fore hoof turns to its
 * landing pitch (flat + heel-first toe-up) over s ≈ 0.1–0.68 of the swing (fetlock / coffin then
 * hold that pitch while the carpus finishes extending), and the limb carries a joint offset that
 * raises the landing fetlock LIFT_H straight up (eased in over s 0.12–0.48, out over s 0.74–1,
 * quintic ramps), so at 1.1 m/s the toe stays ≈ 0.1–0.16 m up from s ≈ 0.4 to 0.8 (the uncurl
 * passes ≈ 9 cm at s ≈ 0.36) and the last ≈ 0.2 s is an almost vertical set-down (no low, sliding
 * skim over the grass). Hind hoof clearance ≈ 0.1 m
 * mid-swing; ipsilateral hind and fore hooves stay ≥ 0.2 m apart in a steady walk. Hooves land
 * heel first (pitched 6–9° toe-up about the coffin joint, Muirhead et al. 2024) and roll flat
 * over the first 8 % of the stance (the toe's ground position never moves). Touchdown
 * spots are predicted for mid-stance, so hooves stay under the body on curves and while
 * speeding up / stopping. The neck pumps twice per stride in the phase measured on walking
 * giraffes (most extended in early fore stance, most flexed at fore mid-stance; ≈ 10–12° range
 * at 1.2 m/s). Standing, the head drifts 1–2° (0.1–0.3 Hz) between look-around turns and the
 * ears drift slowly.
 *
 * Conventions (see common.js): metres, +Y up, +Z forward, +X = left.
 * Rotation about +X by a positive angle swings a downward-pointing segment backward
 * (flexion of carpus / fetlock / break-over); all 2-D leg maths below is done in the
 * (y, z) plane of a "leg plane" frame whose x axis is the leg's lateral axis.
 * Assumes giraffe.group's parent has an identity world transform (e.g. the scene).
 *
 * Robustness: update(dt) accepts any dt (clamped to 0.25 s, sub-stepped at ≤ 1/30 s; rates and
 * filters are per second, so tiny or irregular steps give the same motion); targetSpeed may
 * change at any moment; nothing grows without bound over long sessions (phase, yaw and the
 * breathing / chewing phases are wrapped); gait.js allocates nothing per frame; reset() restores
 * the complete fresh state (every leg's state is snapshotted at creation) and replays exactly,
 * whatever ran before and whatever targetSpeed is set (the giraffe always restarts standing);
 * a non-finite state (never observed) restarts the walk on the path instead of sticking.
 * debug.feet[i]: name, target (planted toe spot / predicted touchdown spot), planted (stance, from
 * the heel-first touchdown on: the toe may still be up to ≈ 3.5 cm above the terrain while the hoof
 * rolls flat) and flat (planted AND that roll has finished: the toe is on the terrain; stays true
 * through break-over, which pivots about the toe). Terrain / hover checks should use flat.
 */
(function () {
  'use strict';
  const G = window.G;
  const THREE = window.THREE;
  const U = G.util;
  const clamp = U.clamp, lerp = U.lerp, smoothstep = U.smoothstep, damp = U.damp, fract = U.fract;
  const DEG = Math.PI / 180, TAU = Math.PI * 2;

  /* ------------------------------ tunables ------------------------------ */
  const MAX_SPEED = 2.2;
  const SPEED_W = 2.2;          // speed filter: critically damped, natural freq (rad/s) → ~1.5 s ramps
  const ACC_MAX = 0.9;          // m/s²
  const LOOKAHEAD = 6;          // pure-pursuit look-ahead (m)
  const YAW_RATE_MAX = 0.35;    // rad/s
  const IK_MAX = 0.9995;        // 2-bone reach clamp (never fully straight)
  const R_SOFT = 0.985;         // reach ratio the smoothed trunk drop aims for
  const R_HARD = 0.995;         // reach ratio enforced immediately for planted legs
  const MAX_DROP = 0.25;        // m
  const DROP_W_IN = 9, DROP_W_OUT = 4; // rad/s, trunk drop spring (lowering / recovering)
  const STOP_SPEED = 0.45;      // below this (with target 0) legs may skip steps
  const STEP_TOL = 0.12;        // corrective step if a hoof is farther than this from neutral
  const IDLE_STEP_T = 0.95;     // s, duration of an idle corrective swing
  const SUBSTEP = 1 / 30;
  const VTP_W = 4;              // rad/s, critically damped filter of the target speed seen by footstep planning
                                // (slow enough that a slider change re-plans swinging legs without jerks)
  const TD_DT = 0.04;           // s, finite-difference step for the landing joint velocity
  const TD_VEL = 0.7;           // fraction of the stance joint velocity reached at touchdown (the rest
                                // is the contact impact; full matching over-retracts the hoof)
  const LIMB_PHASE = 0.14;      // hind → ipsilateral fore touchdown lag (fraction of a stride)
  const BO_START = 0.75;        // fraction of stance at which the heel starts to rise
  const FRONT_TD_DZ = -0.07;    // fore hoof lands this much (× speed, m) behind neutral-at-midstance
  const HIND_TD_DZ = 0.0;       // ... hind hoof
  const SIG_BIAS = 6, SIG_AMP = 7;  // scapula: mean retraction / swing amplitude (deg); the
                                    // sloping blade rises when protracted, so it mostly retracts
  const BO_FAST = 0.05;         // fore heel-off starts this much earlier (stance fraction) in a fast
                                // walk, where the limb is at full reach late in the stance
  const STANCE_SWEEP = 1.6;     // m, longest stance sweep (v · duty / f) the legs reach comfortably
  const HEEL_PITCH = 6, HEEL_PITCH_FAST = 9, HEEL_PITCH_IDLE = 4; // deg, toe-up hoof pitch at touchdown
  const HEEL_ROLL = 0.08;       // fraction of the stance over which a heel-first landing rolls flat
  const GAIN_W = 8;             // rad/s, critically damped follower of the swing clearance gain
  const GAIN_LOOK = 0.12;       // s, the clearance pass also checks the swing pose this far ahead
  const LIFT_H = 0.05;          // m, fore swing: joint offset that would raise the landing fetlock this much ...
  const LIFT_IN = [0.12, 0.48], LIFT_OUT = 0.74;  // ... eased in over these swing fractions, set down from LIFT_OUT
  const LEVEL_S = [0.1, 0.68];  // fore swing: the hoof turns from its curl to the landing pitch over these fractions

  /** Stride frequency (Hz) and duty factor from speed. Walking giraffes keep a slow, nearly
   *  constant cadence and lengthen the stride with speed (field data: strides ≈ 2.2–2.3 s,
   *  relative stride ≈ 1.1–1.25 × shoulder height, duty 0.64–0.70, limb phase 0.13–0.15 at
   *  1.1–1.2 m/s); above ≈ 1.1 m/s the stance sweep (v · duty / f ≤ 1.6 m) bounds the stride
   *  length so the hoof stays within the legs' reach, and the frequency rises with speed. */
  function strideFreq(v) { v = clamp(v, 0, 2.4); return Math.max(0.40 + 0.045 * v, (v * dutyFactor(v)) / STANCE_SWEEP); }
  function dutyFactor(v) { return clamp(0.71 - 0.06 * v, 0.57, 0.70); }

  /* ------------------------------ helpers ------------------------------- */
  function setQx(q, a) { const h = 0.5 * a; return q.set(Math.sin(h), 0, 0, Math.cos(h)); }
  function setQy(q, a) { const h = 0.5 * a; return q.set(0, Math.sin(h), 0, Math.cos(h)); }
  function setQz(q, a) { const h = 0.5 * a; return q.set(0, 0, Math.sin(h), Math.cos(h)); }
  const _eul = new THREE.Euler();
  /** q = Ry(yaw) · Rx(pitch) · Rz(roll) */
  function setQypr(q, yaw, pitch, roll) { _eul.set(pitch, yaw, roll, 'YXZ'); return q.setFromEuler(_eul); }
  /** Signed angle (rotation about +X) taking 2-D vector a=(y,z) to b. */
  function angle2(ay, az, by, bz) { return Math.atan2(ay * bz - az * by, ay * by + az * bz); }
  function wrapPi(a) { return a - TAU * Math.floor((a + Math.PI) / TAU); }
  function minJerk(s) { s = clamp(s, 0, 1); return s * s * s * (10 + s * (-15 + 6 * s)); }
  /** Quintic with p(0)=0, p'(0)=1 and p(1)=p'(1)=p''(0)=p''(1)=0: carries a start velocity. */
  function vel5(s) { s = clamp(s, 0, 1); const s2 = s * s; return s - 6 * s2 * s + 8 * s2 * s2 - 3 * s2 * s2 * s; }
  /** Mirror of vel5: carries an END velocity (q(1)=0, q'(1)=1, all else zero). */
  function vel5e(s) { return -vel5(1 - s); }
  /** Smooth bump: 0 at s ≤ a and s ≥ e, 1 at s = p, zero slope at a, p and e (raised cosines). */
  function bump3(s, a, p, e) {
    if (s <= a || s >= e) return 0;
    if (s < p) return 0.5 - 0.5 * Math.cos((Math.PI * (s - a)) / (p - a));
    return 0.5 + 0.5 * Math.cos((Math.PI * (s - p)) / (e - p));
  }
  /** Smooth upper limit: x below lim − k untouched, then eases into lim (C1). */
  function softMax(x, lim, k) {
    const a = lim - k;
    if (x <= a) return x;
    return a + k * Math.tanh((x - a) / k);
  }
  /** Signed rotation angle about +X of the twist part of q. */
  function twistX(q) { return wrapPi(2 * Math.atan2(q.x, q.w)); }
  /** Rotate local (lx, lz) by yaw and translate: group-local → world (x, z). */
  function toWorldXZ(lx, lz, px, pz, yw, out) {
    const c = Math.cos(yw), s = Math.sin(yw);
    out.x = px + lx * c + lz * s;
    out.z = pz - lx * s + lz * c;
    return out;
  }
  function isBad(x) { return !(x === x) || x === Infinity || x === -Infinity; }

  /* ===================================================================== */
  G.createGait = function (giraffe) {
    const group = giraffe.group;
    const rig = giraffe.rig;
    const B = rig.bones, RL = rig.restLocal, RW = rig.restWorld;
    let rand = null;                        // seeded in resetSecondary()
    const UP = new THREE.Vector3(0, 1, 0);
    const V = () => new THREE.Vector3();
    const Qn = () => new THREE.Quaternion();

    const P0 = new THREE.Vector3(0, 2.4, 0.0);       // trunk pitch/roll pivot (group-local)
    const Z_F = RW.humerus_L.z, Z_H = RW.femur_L.z;  // fore / hind ends of the trunk lever

    // temporaries (no per-frame allocation)
    const _v1 = V(), _v2 = V(), _v3 = V(), _la = V();
    const _q1 = Qn(), _q2 = Qn(), _qa = Qn(), _qb = Qn(), _qi = Qn(), _qh = Qn();
    const _w = { y: 0, z: 0 };
    const _pred = { x: 0, z: 0, yaw: 0, v: 0 };
    const _sp = { flex: 0, el: 0, phi: 0, psi: 0, pro: 0, T: null };

    // world frames of the trunk chain (filled by poseTrunk)
    const Pg = V(), Qg = Qn(), Proot = V(), Qroot = Qn(), Phips = V(), Qhips = Qn();
    const Pspine = V(), Qspine = Qn(), Pchest = V(), Qchest = Qn();
    const qRootL = Qn(), qHipsL = Qn(), qSpineL = Qn(), qChestL = Qn();

    /* ------------------------------- legs ------------------------------- */
    // Joint state of a leg (radians): abduction, upper (humerus/femur, rel. trunk), mid joint
    // (elbow/stifle: radius/tibia rel. upper), carpus/hock flexion, fetlock (pastern rel.
    // cannon), coffin (hoof rel. pastern), scapula rotation (front only).
    const JK = ['beta', 'th1', 'el', 'flex', 'phi', 'psi', 'sig'];
    const Jn = () => ({ beta: 0, th1: 0, el: 0, flex: 0, phi: 0, psi: 0, sig: 0, ratio: 0 });
    function jCopy(a, b) { for (let i = 0; i < 7; i++) a[JK[i]] = b[JK[i]]; return a; }

    function makeLeg(name, side, front, offset) {
      const sx = side > 0 ? '_L' : '_R';
      const names = front ? ['scapula', 'humerus', 'radius', 'metacarpus', 'pastern', 'hoof', 'toe']
        : [null, 'femur', 'tibia', 'metatarsus', 'hpastern', 'hhoof', 'htoe'];
      const bn = names.map((n) => (n ? n + sx : null));
      const w = bn.map((n) => (n ? RW[n] : null));
      const seg1 = w[2].clone().sub(w[1]);   // humerus / femur
      const segA = w[3].clone().sub(w[2]);   // radius / tibia
      const segB = w[4].clone().sub(w[3]);   // cannon (metacarpus / metatarsus)
      const heel = new THREE.Vector3(w[6].x, 0.004, w[6].z - 0.21); // back of the sole
      return {
        name, side, front, offset,
        bScap: front ? B[bn[0]] : null, bUpper: B[bn[1]], bMid: B[bn[2]], bLower: B[bn[3]],
        bPast: B[bn[4]], bHoof: B[bn[5]], bToe: B[bn[6]],
        scapRest: front ? RL[bn[0]].clone() : null, upperRest: RL[bn[1]].clone(),
        // lateral (x) parts are kept constant; IK works on the sagittal (y, z) parts
        l1: seg1.x, l2: segA.x + segB.x, s1y: seg1.y, s1z: seg1.z, L1: Math.hypot(seg1.y, seg1.z),
        aY: segA.y, aZ: segA.z, bY: segB.y, bZ: segB.z,
        FC: w[5].clone().sub(w[4]),            // fetlock → coffin (rest)
        CT: w[6].clone().sub(w[5]),            // coffin → toe tip (rest)
        CH: heel.sub(w[5]),                    // coffin → heel (rest)
        nToe: w[6].clone(), nF: w[4].clone(),  // neutral toe / fetlock (group-local)
        // gait state
        stance: true, T: V(), yawF: 0, nrm: new THREE.Vector3(0, 1, 0),
        bo: 0, u: 0, skip: false, decided: false, willLift: true, pPrev: 0, prelift: false, idleLoad: 0, c0: 0, early: false, resumeT: 1e3,
        s: 0, swPhase: 0, swLen: 0.4, swDur: 0.6, idleStep: false, kc: 1, kcV: 0,
        hs: 0, hs0: 0, hsTd: 0, tSt: 1e3, hsDur: 0.1, tdNow: false,   // heel-first contact: toe-up hoof pitch (rad), its roll-out
        Ttd: V(), Ftd: V(), yawTd: 0, nTd: new THREE.Vector3(0, 1, 0), qTd: Qn(),
        pTd: V(), pTdYaw: 0, pTd2: V(), pTd2Yaw: 0,     // predicted body pose at touchdown (and TD_DT later)
        Frel: V(), qTdRel: Qn(), j1b: Jn(), j1d: Jn(), jl: Jn(),  // landing target seen from it; landing state + velocity; fore lift offset
        // joint-space swing: lift-off state, its angular velocity (rad/s), touchdown state
        j: Jn(), jLast: Jn(), jPrev: Jn(), dtLast: 0, nHist: 0, j0: Jn(), v0: Jn(), j1: Jn(), jt: Jn(),
        R0: Qn(), R1: Qn(),                    // non-twist residuals of the pastern (lift-off / touchdown)
        // per-frame working values
        F: V(), Fact: V(), C: V(), toeW: V(), heelW: V(),
        flex: 0, thBo: 0, thPs: 0, sigma: 0, dz: 0, hN: 0,
        S: V(), Std: V(), sigmaTd: 0, qTrunk: Qn(), qParent: Qn(), qPlane: Qn(), qLowerW: Qn(), thLower: 0,
        qP: Qn(), qH: Qn(), ratio: 0, beta: 0, ikErr: 0, Lsum: 0,
      };
    }
    // offsets = touchdown times in the stride (lateral sequence LH → LF → RH → RF)
    const legs = [makeLeg('LH', 1, false, 0.0), makeLeg('LF', 1, true, LIMB_PHASE),
      makeLeg('RH', -1, false, 0.5), makeLeg('RF', -1, true, 0.5 + LIMB_PHASE)];
    /** Fresh-state snapshot of a leg (numbers, flags, vectors, quaternions, joint states);
     *  reset() restores it, so no swing / history value of an earlier run survives a reset. */
    function snapLeg(leg) {
      const s = {};
      for (const k of Object.keys(leg)) {
        const v = leg[k];
        if (typeof v === 'number' || typeof v === 'boolean') s[k] = v;
        else if (v && (v.isVector3 || v.isQuaternion)) s[k] = v.clone();
        else if (v && typeof v === 'object' && !v.isObject3D && 'th1' in v && 'psi' in v) s[k] = Object.assign({}, v);
      }
      return s;
    }
    function restoreLeg(leg, s) {
      for (const k in s) {
        const v = s[k];
        if (v && (v.isVector3 || v.isQuaternion)) leg[k].copy(v);
        else if (v && typeof v === 'object') Object.assign(leg[k], v);
        else leg[k] = v;
      }
    }
    const legFresh = legs.map(snapLeg);

    /** Sagittal virtual segment (radius+cannon or tibia+cannon) for a joint flex angle. */
    function virt(leg, flex, out) {
      const a = leg.front ? flex : -flex; // carpus folds the cannon back (+X); hock flexion brings it forward
      const c = Math.cos(a), s = Math.sin(a);
      out.y = leg.aY + leg.bY * c - leg.bZ * s;
      out.z = leg.aZ + leg.bY * s + leg.bZ * c;
      return out;
    }
    function legLen(leg, flex) { virt(leg, flex, _w); return leg.L1 + Math.hypot(_w.y, _w.z); }
    /** Scapula rotation (rad) for a fetlock that is dz metres ahead of its neutral spot:
     *  protraction (−) when the limb reaches forward, retraction (+) when it trails. */
    function sigmaOf(dz) { return (SIG_BIAS * walkF - SIG_AMP * Math.tanh(dz / 0.55)) * DEG; }

    /* --------------------------- gait state ---------------------------- */
    const pos = V();
    let yaw = 0, yawRate = 0, speed = 0, accel = 0, sPath = 0, phase = 0, mode = 'idle', clock = 0;
    let walkF = 0, ampF = 0, idleCooldown = 0, stepShift = 0, breathPh = 0;
    let startT = 1e3; // time since the walk started (eases the first heel-off in; capped)
    let vtPred = 0, vtPredV = 0; // target speed as seen by footstep planning (critically damped,
                      // so a changed slider re-plans swinging legs smoothly instead of making them jump)
    const trunk = { hF: 0, hH: 0, hL: 0, hR: 0, yF0: 0, yH0: 0, sway: 0, surge: 0, roll: 0, slope: 0, dF: 0, dH: 0, vF: 0, vH: 0, useF: 0, useH: 0 };
    const look = {}, tail = { lat: [0, 0, 0, 0, 0], fa: [0, 0, 0, 0, 0], prevP: V(), prevV: V(), acc: V() };
    const ears = [{}, {}], jaw = {}, blink = {};
    /** (Re)initialise the secondary motion (look-around, tail, ears, jaw, blinks) and its RNG,
     *  so reset() replays exactly the same animation whatever ran before. */
    function resetSecondary() {
      rand = U.mulberry32(0x6a1f2e);
      Object.assign(look, { yaw: 0, pitch: 0, vy: 0, vp: 0, tYaw: 0, tPitch: 0, timer: 2, glance: 0 });
      Object.assign(tail, { a: 0, va: 0, b: 0, vb: 0, swishT: -1, swishTimer: 4, init: false, nHist: 0 });
      tail.lat.fill(0); tail.fa.fill(0); tail.prevP.set(0, 0, 0); tail.prevV.set(0, 0, 0); tail.acc.set(0, 0, 0);
      Object.assign(ears[0], { sw: 0, tsw: 0, raise: 0, timer: 1.3, flickT: -1, swTimer: 2 });
      Object.assign(ears[1], { sw: 0, tsw: 0, raise: 0, timer: 2.9, flickT: -1, swTimer: 3 });
      Object.assign(jaw, { env: 0, on: false, timer: 3, ph: 0 });
      Object.assign(blink, { timer: 2.5, t: -1 });
    }

    const targetV = () => clamp(+gait.targetSpeed || 0, 0, MAX_SPEED);

    /** Predicted group pose after dtA seconds (closed-form speed filter, constant yaw rate). */
    function predict(dtA, out, vtNow) {
      const T = Math.max(0, dtA), w = SPEED_W, vt = vtNow ? targetV() : clamp(vtPred, 0, MAX_SPEED);
      const e = speed - vt, b = accel + w * e, ex = Math.exp(-w * T);
      let dist = vt * T + (e * (1 - ex)) / w + (b * (1 - ex * (1 + w * T))) / (w * w);
      let vEnd = vt + (e + b * T) * ex;
      if (mode !== 'walk') { dist = 0; vEnd = 0; }
      dist = Math.max(0, dist); vEnd = clamp(vEnd, 0, MAX_SPEED);
      const dpsi = mode === 'walk' ? yawRate * T : 0, ch = yaw + 0.5 * dpsi;
      out.x = pos.x + dist * Math.sin(ch);
      out.z = pos.z + dist * Math.cos(ch);
      out.yaw = yaw + dpsi;
      out.v = vEnd;
      return out;
    }

    /** Foot frame: terrain alignment · heading · pitch about the toe (break-over). */
    function footFrame(n, yw, pitch, out) {
      out.setFromUnitVectors(UP, n);
      out.multiply(setQy(_q1, yw));
      if (pitch) out.multiply(setQx(_q1, pitch));
      return out;
    }

    /** Touchdown target for a swinging leg: the hoof is put where its neutral spot will be
     *  at the predicted MID-STANCE pose (so the stance sweep is centred under the girdle, also
     *  on curves and while accelerating / stopping). The hoof lands heel first: pitched toe-up about the coffin joint
     *  with the heel on the terrain (the toe tip lands on the spot as the hoof rolls flat). */
    function computeTouchdown(leg, dtA, idleStep) {
      let lz = leg.nToe.z;
      if (idleStep) { predict(0, _pred); leg.pTd.copy(pos); leg.pTdYaw = yaw; leg.pTd2.copy(pos); leg.pTd2Yaw = yaw; }
      else {
        // body pose at touchdown and a moment later (for the landing joint velocity)
        predict(dtA + TD_DT, _pred);
        leg.pTd2.set(_pred.x, G.terrainHeight(_pred.x, _pred.z), _pred.z); leg.pTd2Yaw = _pred.yaw;
        predict(dtA, _pred);
        leg.pTd.set(_pred.x, G.terrainHeight(_pred.x, _pred.z), _pred.z); leg.pTdYaw = _pred.yaw;
        const v = _pred.v;
        predict(dtA + (0.5 * dutyFactor(v)) / strideFreq(v), _pred);
        lz += (leg.front ? FRONT_TD_DZ : HIND_TD_DZ) * v;
      }
      toWorldXZ(leg.nToe.x, lz, _pred.x, _pred.z, _pred.yaw, leg.Ttd);
      leg.Ttd.y = G.terrainHeight(leg.Ttd.x, leg.Ttd.z);
      G.terrainNormal(leg.Ttd.x, leg.Ttd.z, leg.nTd);
      leg.yawTd = _pred.yaw;
      footFrame(leg.nTd, leg.yawTd, 0, leg.qTd);                  // pastern frame at touchdown
      leg.hsTd = (idleStep ? HEEL_PITCH_IDLE : lerp(HEEL_PITCH, HEEL_PITCH_FAST, smoothstep(0.15, 1.9, speed))) * DEG;
      _qh.copy(leg.qTd).multiply(setQx(_q1, -leg.hsTd));          // hoof: toe up about the coffin
      const lift = heelLift(leg, leg.qTd, _qh, leg.nTd);
      _v1.copy(leg.CT).applyQuaternion(_qh);
      leg.Ftd.copy(leg.Ttd).sub(_v1);
      leg.Ftd.y += lift;
      _v1.copy(leg.FC).applyQuaternion(leg.qTd);
      leg.Ftd.sub(_v1);
    }
    /** Toe lift (m, along world up) that keeps the heel on the ground plane when the hoof frame
     *  qHf is pitched toe-up relative to the flat frame qFlat (the toe's x, z do not change). */
    function heelLift(leg, qFlat, qHf, n) {
      _v2.copy(leg.CT).sub(leg.CH).applyQuaternion(qHf);        // heel → toe, pitched
      _v3.copy(leg.CT).sub(leg.CH).applyQuaternion(qFlat);      // ... flat
      return Math.max(0, _v2.sub(_v3).dot(n) / Math.max(n.y, 0.5));
    }

    /** Planted leg: hoof frame from the toe anchor (break-over pitches it about the toe; right
     *  after a heel-first landing it is still pitched toe-up about the coffin joint with the heel
     *  on the ground and the toe straight above its anchor); fetlock target derived from it. */
    function stanceTargets(leg) {
      footFrame(leg.nrm, leg.yawF, leg.thBo, leg.qP);
      let lift = 0;
      leg.qH.copy(leg.qP);
      if (leg.hs > 1e-7) {
        leg.qH.multiply(setQx(_q1, -leg.hs));
        lift = heelLift(leg, leg.qP, leg.qH, leg.nrm);
      }
      leg.qP.multiply(setQx(_q1, leg.thPs));
      _v1.copy(leg.CT).applyQuaternion(leg.qH);
      leg.C.copy(leg.T).sub(_v1);
      leg.C.y += lift;
      _v1.copy(leg.FC).applyQuaternion(leg.qP);
      leg.F.copy(leg.C).sub(_v1);
    }

    function neutralToeWorld(leg, px, pz, yw, out) {
      toWorldXZ(leg.nToe.x, leg.nToe.z, px, pz, yw, out);
      out.y = G.terrainHeight(out.x, out.z);
      return out;
    }
    /** Horizontal distance of the planted hoof from its neutral spot (optionally at the predicted stop pose). */
    function distToNeutral(leg, predicted) {
      if (predicted) predict(4, _pred, true); else { _pred.x = pos.x; _pred.z = pos.z; _pred.yaw = yaw; }
      toWorldXZ(leg.nToe.x, leg.nToe.z, _pred.x, _pred.z, _pred.yaw, _v2);
      return Math.hypot(leg.T.x - _v2.x, leg.T.z - _v2.z);
    }

    /** Swing flexion profiles added on top of the lift-off → touchdown joint blend:
     *  amplitude (rad) and timing [start, peak, end] in swing fractions.
     *  Front: the carpus folds the cannon back right after lift-off and stays well flexed while
     *  the forearm protracts (elbow lifting it), then extends late as the limb reaches forward,
     *  so the hoof travels forward in one low arc (≈ 0.2 m clearance at 1.1 m/s, the sole turned
     *  ≤ ≈ 100°, no high-stepping "hackney" lift); the straight limb finally sets down. Hind: hock
     *  and stifle flex together, the hip protracts past its landing angle and the limb sets
     *  down from above. Fetlock and coffin curl the hoof under (moderately). */
    const SWP = {
      front: { flex: [0, 0.34, 0.9], el: [0.02, 0.46, 0.93], pro: [0.3, 0.62, 1], phi: [0, 0.27, 0.62] },
      hind: { flex: [0, 0.44, 1], el: [0, 0.5, 1], pro: [0.12, 0.5, 1], phi: [0, 0.32, 0.8] },
    };
    function swingParams(leg, idleStep, out) {
      const k = idleStep ? 0 : smoothstep(0.15, 1.9, speed);
      if (leg.front) {
        out.flex = (idleStep ? 38 : lerp(54, 56, k)) * DEG;   // carpus
        out.el = -(idleStep ? 16 : 14) * DEG;                 // elbow
        out.pro = -(idleStep ? 1 : lerp(1, 2, k)) * DEG;      // humerus protraction overshoot
        out.phi = (idleStep ? 22 : lerp(16, 14, k)) * DEG;    // fetlock
        out.psi = (idleStep ? 8 : 10) * DEG;                  // coffin
        out.T = SWP.front;
      } else {
        out.flex = (idleStep ? 20 : lerp(34, 44, k)) * DEG;   // hock
        out.el = (idleStep ? 10 : lerp(18, 26, k)) * DEG;     // stifle
        out.pro = -(idleStep ? 2 : lerp(3, 5, k)) * DEG;      // femur protraction overshoot
        out.phi = (idleStep ? 22 : lerp(16, 24, k)) * DEG;
        out.psi = (idleStep ? 6 : lerp(8, 14, k)) * DEG;
        out.T = SWP.hind;
      }
      return out;
    }

    /* ---------------------------- events ------------------------------- */
    /** ds = swing progress already made in this step (so the first swing frame moves on). */
    function liftOff(leg, p, idleStep, ds) {
      leg.stance = false;
      leg.idleStep = idleStep;
      if (idleStep) { leg.swLen = 1; leg.swDur = IDLE_STEP_T; leg.swPhase = 0; leg.s = ds; }
      else {
        leg.swLen = Math.max(0.18, 1 - p);   // phase units until scheduled touchdown (p = 1)
        leg.swDur = leg.swLen / Math.max(strideFreq(speed), 0.05);
        leg.swPhase = ds; leg.s = ds / leg.swLen;
      }
      // joint state and angular velocity at lift-off (from the last two stance frames)
      jCopy(leg.j0, leg.jLast);
      const ok = leg.nHist >= 2 && leg.dtLast > 1e-5;
      for (let i = 0; i < 7; i++) {
        const k = JK[i];
        leg.v0[k] = ok ? clamp((leg.jLast[k] - leg.jPrev[k]) / leg.dtLast, -6, 6) : 0;
      }
      leg.bo = 0; leg.prelift = false; leg.kc = 1; leg.kcV = 0;
      if (gait.onEvent) gait.onEvent(leg.name, 'liftoff', clock);
    }
    function touchDown(leg) {
      leg.stance = true; leg.s = 1;
      leg.T.copy(leg.Ttd); leg.yawF = leg.yawTd; leg.nrm.copy(leg.nTd);
      leg.bo = 0; leg.skip = false; leg.decided = false; leg.prelift = false; leg.nHist = 0; leg.idleLoad = 0;
      leg.pPrev = mode === 'walk' ? fract(phase - leg.offset) : 0;
      leg.early = leg.pPrev >= 0.5;
      leg.c0 = leg.early ? leg.pPrev - 1 : leg.pPrev;
      leg.u = 0;
      leg.hs0 = leg.hsTd; leg.tSt = 0; leg.tdNow = true;   // heel-first landing: roll flat over ~8 % of the stance
      leg.hsDur = mode === 'walk' ? clamp((HEEL_ROLL * dutyFactor(speed)) / strideFreq(speed), 0.06, 0.16) : 0.12;
      if (mode === 'idle') idleCooldown = 0.35;
      if (gait.onEvent) gait.onEvent(leg.name, 'touchdown', clock);
    }
    function startWalk() {
      mode = 'walk'; startT = 0;
      // all four planted with LH at the end of its stance (LF follows a little later); the
      // heel-off of legs that are already late in their stance is eased in (boCap)
      phase = dutyFactor(0) - 0.0005;
      for (const leg of legs) {
        leg.pPrev = fract(phase - leg.offset);
        leg.decided = false; leg.willLift = true; leg.c0 = 0; leg.early = false; leg.skip = false;
      }
    }

    /* ----------------------- state machines ---------------------------- */
    function walkStates(dt, f, duty, vt) {
      const dphi = f * dt;
      phase = fract(phase + dphi);
      startT = Math.min(startT + dt, 1e3);
      const boCap = smoothstep(0, 0.25, startT);   // never jump into a heel-off at the start
      const stopping = vt < 0.01 && speed < STOP_SPEED;
      for (const leg of legs) {
        const p = fract(phase - leg.offset);
        const wrapped = p < leg.pPrev - 0.5;
        leg.pPrev = p;
        if (leg.stance) {
          if (wrapped) { leg.skip = false; leg.decided = false; if (!leg.early) leg.c0 = 0; leg.early = false; }
          // stance progress 0 → 1 from the actual touchdown (a late touchdown compresses the
          // stance, one landing just before the scheduled instant stretches it slightly)
          const pS = leg.early ? p - 1 : p;
          const u = clamp((pS - leg.c0) / Math.max(duty - leg.c0, 0.05), 0, 1);
          leg.u = u;
          // walking again (or never stopping): a leg that had decided to skip its step during a
          // stop steps now, instead of staying planted until its next cycle while the body
          // accelerates away from it (over-stretched stance, trunk drop, joint pops)
          if (!stopping) {
            if (leg.skip || !leg.willLift) leg.resumeT = 0;   // its heel-off is eased in again (no kink)
            leg.willLift = true; leg.decided = false; leg.skip = false;
          }
          else if (!leg.decided && u >= 0.7) { leg.willLift = distToNeutral(leg, true) > STEP_TOL; leg.decided = true; }
          leg.resumeT = Math.min(leg.resumeT + dt, 1e3);
          // break-over: the heel rises and the hoof rolls over the toe, accelerating into
          // lift-off (ease-in, so the hoof is still rotating when it leaves the ground);
          // rate limited for late starts
          let boT = 0;
          const boS = BO_START - (leg.front ? BO_FAST * smoothstep(0.8, 2.0, speed) : 0);
          if (leg.willLift && !leg.skip && u > boS) { const x = (u - boS) / (1 - boS); boT = Math.min(x * x, boCap, smoothstep(0, 0.3, leg.resumeT)); }
          if (boT > leg.bo) leg.bo = Math.min(boT, leg.bo + (dt * f) / (0.09 * duty));
          else leg.bo = Math.max(boT, leg.bo - dt * 4);
          if (p >= duty && !leg.skip) {
            if (leg.willLift) { if (leg.bo >= 0.999) liftOff(leg, p, false, dphi); }
            else leg.skip = true;
          }
        } else {
          leg.swPhase += dphi;
          leg.s = leg.swPhase / leg.swLen;
          // current swing duration (stride frequency follows speed changes), so the blended
          // joint velocities stay right while accelerating / stopping
          leg.swDur = leg.swLen / Math.max(f, 0.05);
          if (leg.s >= 1) touchDown(leg);
        }
      }
      if (vt < 0.01 && speed < 0.03 && allSettled()) {
        mode = 'idle'; speed = 0; accel = 0; idleCooldown = 0.6;
      }
    }
    function allSettled() {
      for (let i = 0; i < 4; i++) if (!legs[i].stance || legs[i].bo >= 0.02) return false;
      return true;
    }

    function idleStates(dt, vt) {
      let busy = false;
      for (const leg of legs) {
        leg.u = 0;
        if (!leg.stance) {
          busy = true;
          leg.s += dt / IDLE_STEP_T;
          if (leg.s >= 1) touchDown(leg);
        } else if (leg.prelift) {
          busy = true;
          leg.bo = Math.min(1, leg.bo + dt / 0.3);
          if (leg.bo >= 0.999) liftOff(leg, 0, true, dt / IDLE_STEP_T);
        } else {
          leg.bo = Math.max(0, leg.bo - dt * 4);
        }
      }
      if (busy) return;
      if (vt > 0.01 && !inReset) { startWalk(); return; }   // (reset() itself always leaves the giraffe standing)
      idleCooldown -= dt;
      if (idleCooldown > 0) return;
      let worst = null, wd = STEP_TOL;
      for (const leg of legs) { const d = distToNeutral(leg, false); if (d > wd) { wd = d; worst = leg; } }
      if (worst) { worst.prelift = true; idleCooldown = 0.35; }
    }

    /* --------------------------- leg targets --------------------------- */
    /** Joint-space swing blend of one coordinate: lift-off value + velocity → touchdown value. */
    function hermJ(leg, key, target, sAt) {
      // progress is front-loaded: the fore limb protracts early (out of the way of the hind hoof
      // coming in behind it; its distal joints follow a little less eagerly), the hind limb
      // protracts evenly (its hoof passes under the fore hoof late in its swing)
      const s = sAt === undefined ? leg.s : sAt;
      const pw = leg.front ? (key === 'th1' || key === 'sig' || key === 'beta' ? 2.0 : 1.8)
        : (key === 'th1' || key === 'sig' || key === 'beta' ? 1.0 : 1.1);
      const sw = 1 - Math.pow(1 - s, pw);
      // lift-off velocity carried into the swing (continuous, no kink at lift-off); the fore carpus /
      // fetlock / coffin spend it within the first half of the swing (the full break-over rate
      // would flick the hoof up and over, sole to the sky)
      const c = leg.front && (key === 'flex' || key === 'phi' || key === 'psi') ? 0.5 : 1;
      return leg.j0[key] + (target - leg.j0[key]) * minJerk(sw) + leg.v0[key] * leg.swDur * c * vel5(s / c);
    }

    function legTargets(f, dt) {
      const k = smoothstep(0.15, 1.9, speed);
      for (const leg of legs) {
        if (leg.stance) {
          const u = leg.u;
          if (leg.tdNow) leg.tdNow = false; else leg.tSt = Math.min(leg.tSt + dt, 1e3);   // time since touchdown
          leg.hs = leg.hs0 * (1 - smoothstep(0, leg.hsDur, leg.tSt));   // heel-first landing rolls flat
          const boMax = leg.prelift || mode === 'idle' ? 26 * DEG : (leg.front ? lerp(28, 42, k) : lerp(26, 38, k)) * DEG;
          leg.thBo = leg.bo * boMax;
          leg.thPs = -lerp(4, 8, k) * DEG * walkF * Math.sin(Math.PI * u) * (1 - leg.bo); // fetlock sinks under load
          // standing: fetlocks of the legs carrying more weight (side the trunk leans to) sink
          // more; eased in after each touchdown so the landing pose stays exact
          const load = clamp(0.5 + leg.side * trunk.sway / 0.04, 0, 1);
          leg.idleLoad = damp(leg.idleLoad, (1 - walkF) * (1 + 3 * load) * DEG, 3, dt);
          leg.thPs -= leg.idleLoad * (1 - leg.bo);
          // carpus starts to fold during break-over; the hock yields under load in early stance
          // (shock absorption, keeps the hind limb out of the fully stretched IK range), then
          // extends in push-off
          leg.flex = leg.front ? 18 * DEG * leg.bo
            : walkF * lerp(5, 9, k) * DEG * bump3(u, 0, 0.3, 0.92) - 5 * DEG * leg.bo;
          stanceTargets(leg);
          toWorldXZ(leg.nF.x, leg.nF.z, pos.x, pos.z, yaw, _v1);
          leg.dz = (leg.F.x - _v1.x) * Math.sin(yaw) + (leg.F.z - _v1.z) * Math.cos(yaw);
          leg.sigma = leg.sigmaTd = leg.front ? sigmaOf(leg.dz) : 0;
        } else {
          const dtA = leg.idleStep ? 0 : ((1 - leg.s) * leg.swLen) / Math.max(f, 1e-3);
          computeTouchdown(leg, dtA, leg.idleStep);
          // landing fetlock as seen from the body pose predicted for touchdown (body frame → now)
          setQy(_q2, yaw - leg.pTdYaw);
          leg.Frel.copy(leg.Ftd).sub(leg.pTd).applyQuaternion(_q2).add(pos);
          if (leg.front) {
            // scapula angle the limb will have at touchdown (relative to the body then)
            toWorldXZ(leg.nF.x, leg.nF.z, pos.x, pos.z, yaw, _v1);
            const dzTd = (leg.Ftd.x - _v1.x) * Math.sin(yaw) + (leg.Ftd.z - _v1.z) * Math.cos(yaw) - speed * dtA;
            leg.sigmaTd = sigmaOf(dzTd);
            leg.sigma = hermJ(leg, 'sig', leg.sigmaTd);
          } else leg.sigma = leg.sigmaTd = 0;
        }
      }
    }

    /* ----------------------------- trunk ------------------------------- */
    function trunkTargets(dt, duty) {
      const gy = pos.y;
      for (const leg of legs) {
        toWorldXZ(leg.nToe.x, leg.nToe.z, pos.x, pos.z, yaw, _v1);
        leg.hN = G.terrainHeight(_v1.x, _v1.z) - gy;
      }
      const hF = 0.5 * (legs[1].hN + legs[3].hN), hH = 0.5 * (legs[0].hN + legs[2].hN);
      const hL = 0.5 * (legs[0].hN + legs[1].hN), hR = 0.5 * (legs[2].hN + legs[3].hN);
      trunk.hF = damp(trunk.hF, hF, 6, dt); trunk.hH = damp(trunk.hH, hH, 6, dt);
      trunk.hL = damp(trunk.hL, hL, 6, dt); trunk.hR = damp(trunk.hR, hR, 6, dt);

      const A = ampF, wf = walkF;
      // vertical bob twice per stride: each end highest early in the stance of its legs
      // (vaulting over the leg while it is still in front of / under its girdle)
      const bobF = 0.010 * A * Math.cos(2 * TAU * (phase - (0.15 + 0.33 * duty)));
      const bobH = 0.010 * A * Math.cos(2 * TAU * (phase - 0.33 * duty));
      trunk.yF0 = trunk.hF + bobF;
      trunk.yH0 = trunk.hH + bobH;
      trunk.slope = Math.atan2(trunk.hF - trunk.hH, Z_F - Z_H);

      // lateral sway toward the supporting (left/right) side once per stride
      const cL = Math.cos(TAU * (phase - (0.075 + 0.5 * duty)));
      let stepTarget = 0;
      for (const leg of legs) if (mode === 'idle' && (leg.prelift || !leg.stance)) stepTarget = -0.022 * leg.side;
      stepShift = damp(stepShift, stepTarget, 3, dt);
      const idleW = 1 - wf;
      trunk.sway = 0.015 * wf * cL + idleW * 0.022 * (2 * U.noise2(clock * 0.09, 3.7) - 1) + stepShift;
      trunk.surge = idleW * 0.014 * (2 * U.noise2(clock * 0.07, 11.3) - 1);
      // idle: shifting the weight onto one side compresses those legs a little (roll toward it)
      const idleLean = idleW * (trunk.sway - stepShift);
      trunk.roll = 0.6 * Math.atan2(trunk.hL - trunk.hR, 0.56) + 0.8 * DEG * wf * cL + idleW * 6 * stepShift * DEG
        - 12 * DEG * idleLean;

      // pelvis / thorax yaw & roll (ipsilateral pairs move nearly together in this pace-like walk)
      const bend = clamp(yawRate / Math.max(speed, 0.5), -0.06, 0.06) * 1.2;
      const ay = 1.4 * DEG * wf, ar = 0.6 * DEG * wf;
      const pelYaw = -ay * Math.cos(TAU * phase) - 0.5 * bend;
      const chYaw = -ay * Math.cos(TAU * (phase - 0.15)) + 0.5 * bend;
      const pelRoll = ar * Math.cos(TAU * (phase - 0.5 * duty));
      const chRoll = ar * Math.cos(TAU * (phase - 0.15 - 0.5 * duty));
      breathPh = (breathPh + dt * TAU * (0.22 + 0.2 * wf)) % TAU;
      const breath = 0.35 * DEG * Math.sin(breathPh);
      setQypr(qHipsL, pelYaw, 0, pelRoll);
      setQypr(qSpineL, 0.5 * (chYaw - pelYaw), 0.5 * breath, 0.5 * (chRoll - pelRoll));
      qChestL.copy(qSpineL);
    }

    /** Pose root/hips/spine/chest for given end drops and compute world frames + leg roots. */
    function poseTrunk(dF, dH) {
      const yF = trunk.yF0 - dF, yH = trunk.yH0 - dH;
      const pitch = -Math.atan2(yF - yH, Z_F - Z_H);          // front higher → nose up (−X)
      const yMid = yH + ((0 - Z_H) / (Z_F - Z_H)) * (yF - yH);
      setQypr(qRootL, 0, pitch, trunk.roll);
      _v1.copy(P0).applyQuaternion(qRootL);
      B.root.position.set(P0.x + trunk.sway - _v1.x, P0.y + yMid - _v1.y, P0.z + trunk.surge - _v1.z);
      B.root.quaternion.copy(qRootL);
      B.hips.quaternion.copy(qHipsL);
      B.spine.quaternion.copy(qSpineL);
      B.chest.quaternion.copy(qChestL);
      Pg.copy(group.position); Qg.copy(group.quaternion);
      Qroot.copy(Qg).multiply(qRootL); Proot.copy(B.root.position).applyQuaternion(Qg).add(Pg);
      Qhips.copy(Qroot).multiply(qHipsL); Phips.copy(RL.hips).applyQuaternion(Qroot).add(Proot);
      Qspine.copy(Qhips).multiply(qSpineL); Pspine.copy(RL.spine).applyQuaternion(Qhips).add(Phips);
      Qchest.copy(Qspine).multiply(qChestL); Pchest.copy(RL.chest).applyQuaternion(Qspine).add(Pspine);
      for (const leg of legs) {
        if (leg.front) {
          leg.qTrunk.copy(Qchest);
          _v1.copy(leg.scapRest).applyQuaternion(Qchest).add(Pchest);          // scapula (dorsal tip)
          leg.qParent.copy(Qchest).multiply(setQx(_q1, leg.sigma));
          leg.S.copy(leg.upperRest).applyQuaternion(leg.qParent).add(_v1);    // shoulder joint
          _q2.copy(Qchest).multiply(setQx(_q1, leg.sigmaTd));                 // ... at touchdown scapula angle
          leg.Std.copy(leg.upperRest).applyQuaternion(_q2).add(_v1);
        } else {
          leg.qTrunk.copy(Qhips);
          leg.qParent.copy(Qhips);
          leg.S.copy(leg.upperRest).applyQuaternion(Qhips).add(Phips);         // hip joint
          leg.Std.copy(leg.S);
        }
      }
    }

    /** Vertical drop of the leg root needed so |S − F| ≤ R. */
    function neededDrop(S, F, R) {
      const dx = S.x - F.x, dy = S.y - F.y, dz = S.z - F.z, h2 = dx * dx + dz * dz;
      if (h2 >= R * R) return dy;
      return dy - Math.sqrt(R * R - h2);
    }

    function solveTrunk(dt) {
      poseTrunk(0, 0);
      let softF = 0, softH = 0, hardF = 0, hardH = 0;
      for (const leg of legs) {
        let soft = 0, hard = 0;
        if (leg.stance) {
          const L = legLen(leg, leg.flex);
          soft = neededDrop(leg.S, leg.F, R_SOFT * L);
          hard = neededDrop(leg.S, leg.F, R_HARD * L);
        } else if (!leg.idleStep && leg.s > 0.3) {
          // anticipate the reach needed at touchdown (landing posture relative to the body)
          soft = smoothstep(0.3, 0.8, leg.s) * neededDrop(leg.Std, leg.Frel, R_SOFT * legLen(leg, 0));
          // final approach: a landing beyond the hard reach (target re-planned late, e.g. a sudden
          // speed-up) lowers the trunk during the last fifth of the swing instead of all at once
          // on contact (no-op in a normal walk)
          hard = smoothstep(0.8, 1, leg.s) * neededDrop(leg.Std, leg.Frel, R_HARD * legLen(leg, 0));
        }
        if (leg.front) { softF = Math.max(softF, soft); hardF = Math.max(hardF, hard); }
        else { softH = Math.max(softH, soft); hardH = Math.max(hardH, hard); }
      }
      softF = Math.min(softF, MAX_DROP); softH = Math.min(softH, MAX_DROP);
      // critically damped springs (fast to drop, slow to recover): no acceleration spikes
      // in the trunk height; the hard limit below still guarantees reach every frame
      const wF = softF > trunk.dF ? DROP_W_IN : DROP_W_OUT, wH = softH > trunk.dH ? DROP_W_IN : DROP_W_OUT;
      trunk.vF += (wF * wF * (softF - trunk.dF) - 2 * wF * trunk.vF) * dt; trunk.dF += trunk.vF * dt;
      trunk.vH += (wH * wH * (softH - trunk.dH) - 2 * wH * trunk.vH) * dt; trunk.dH += trunk.vH * dt;
      trunk.useF = clamp(Math.max(trunk.dF, hardF), 0, MAX_DROP);
      trunk.useH = clamp(Math.max(trunk.dH, hardH), 0, MAX_DROP);
      const nd = gait.debug.need;
      nd.softF = softF; nd.softH = softH; nd.hardF = hardF; nd.hardH = hardH; nd.smoothF = trunk.dF; nd.smoothH = trunk.dH;
      poseTrunk(trunk.useF, trunk.useH);
      // exact residual: pure vertical translation if any planted leg is still beyond reach
      let extra = 0;
      for (const leg of legs) if (leg.stance) extra = Math.max(extra, neededDrop(leg.S, leg.F, (IK_MAX - 0.002) * legLen(leg, leg.flex)));
      if (extra > 1e-6) {
        extra = Math.min(extra, MAX_DROP);
        trunk.useF += extra; trunk.useH += extra;
        poseTrunk(trunk.useF, trunk.useH);
      }
    }

    /* ------------------------------ leg IK ------------------------------ */
    /** Analytic swing-plane 2-bone IK from S to F for a given carpus/hock flexion, relative to
     *  the leg's trunk frame (leg.qTrunk). Writes beta, th1, el, flex, ratio into out. */
    function ikSolve(leg, S, F, flex, out) {
      _qi.copy(leg.qTrunk).invert();
      _v1.copy(F).sub(S).applyQuaternion(_qi);
      const a = _v1.x, b = _v1.y, cz = _v1.z;
      const c = leg.l1 + leg.l2;
      // abduction β about the trunk's forward axis so the plane-local x of the target equals c
      const R = Math.hypot(a, b);
      let beta = R > 1e-6 ? Math.atan2(b, a) + Math.acos(clamp(c / R, -1, 1)) : 0;
      beta = clamp(wrapPi(beta), -0.4, 0.4);
      const cb = Math.cos(beta), sb = Math.sin(beta);
      const y2 = -a * sb + b * cb, z2 = cz;
      virt(leg, flex, _w);
      const L1 = leg.L1, L2 = Math.hypot(_w.y, _w.z);
      const D = Math.hypot(y2, z2);
      let uy = -1, uz = 0;
      if (D > 1e-6) { uy = y2 / D; uz = z2 / D; }
      const Dc = clamp(D, Math.abs(L1 - L2) + 1e-4, (L1 + L2) * IK_MAX);
      const cosA = clamp((L1 * L1 + Dc * Dc - L2 * L2) / (2 * L1 * Dc), -1, 1);
      const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
      // pole: elbow bends backward (front), stifle forward (hind)
      const py = leg.front ? -uz : uz, pz = leg.front ? uy : -uy;
      const s1y = L1 * (cosA * uy + sinA * py), s1z = L1 * (cosA * uz + sinA * pz);
      const s2y = Dc * uy - s1y, s2z = Dc * uz - s1z;
      const th1 = angle2(leg.s1y, leg.s1z, s1y, s1z);
      const th2 = angle2(_w.y, _w.z, s2y, s2z);
      out.beta = beta; out.th1 = th1; out.el = wrapPi(th2 - th1); out.flex = flex;
      out.ratio = D / (L1 + L2);
      return out;
    }

    /** Forward kinematics of the proximal chain for a joint state: sets the upper / mid /
     *  lower (and scapula) bones and leg.qPlane, qLowerW, thLower, Fact (fetlock, world).
     *  leg.S / leg.qParent must correspond to st.sig (poseTrunk). */
    function fkApply(leg, st) {
      leg.qPlane.copy(leg.qTrunk).multiply(setQz(_q1, st.beta));
      const th1 = st.th1, th2 = st.th1 + st.el;
      const lowerRel = leg.front ? st.flex : -st.flex;
      leg.thLower = th2 + lowerRel;
      leg.qLowerW.copy(leg.qPlane).multiply(setQx(_q1, leg.thLower));
      virt(leg, st.flex, _w);
      const c1 = Math.cos(th1), s1 = Math.sin(th1), c2 = Math.cos(th2), s2 = Math.sin(th2);
      const y = leg.s1y * c1 - leg.s1z * s1 + _w.y * c2 - _w.z * s2;
      const z = leg.s1y * s1 + leg.s1z * c1 + _w.y * s2 + _w.z * c2;
      leg.Fact.set(leg.l1 + leg.l2, y, z).applyQuaternion(leg.qPlane).add(leg.S);
      _q2.copy(leg.qPlane).multiply(setQx(_q1, th1));                 // upper, world
      leg.bUpper.quaternion.copy(_qi.copy(leg.qParent).invert()).multiply(_q2);
      setQx(leg.bMid.quaternion, st.el);
      setQx(leg.bLower.quaternion, lowerRel);
      if (leg.front) setQx(leg.bScap.quaternion, st.sig);
      leg.beta = st.beta; leg.ratio = st.ratio;
    }

    function distalFK(leg) {
      leg.C.copy(leg.FC).applyQuaternion(leg.qP).add(leg.Fact);
      leg.toeW.copy(leg.CT).applyQuaternion(leg.qH).add(leg.C);
      leg.heelW.copy(leg.CH).applyQuaternion(leg.qH).add(leg.C);
    }

    /** Planted leg: IK to the fetlock target, distal segments from the hoof frame; records the
     *  joint state (and its history, for the lift-off velocity). */
    function stanceLeg(leg, dt) {
      const J = leg.j;
      ikSolve(leg, leg.S, leg.F, leg.flex, J);
      J.sig = leg.sigma;
      fkApply(leg, J);
      _qa.copy(leg.qLowerW).invert().multiply(leg.qP);          // pastern rel. cannon
      J.phi = twistX(_qa);
      leg.R0.copy(setQx(_q1, -J.phi)).multiply(_qa);            // non-twist residual
      _qb.copy(leg.qP).invert().multiply(leg.qH);
      J.psi = twistX(_qb);
      if (dt > 0) { jCopy(leg.jPrev, leg.jLast); jCopy(leg.jLast, J); leg.dtLast = dt; leg.nHist++; }
    }

    /** Joint state that puts the hoof flat on its touchdown spot, with the body at pose (P, yw)
     *  (translated into the current body frame); keepR stores the out-of-plane residual. */
    function landingState(leg, P, yw, out, keepR, dLow, raise) {
      setQy(_q2, yaw - yw);
      _v3.copy(leg.Ftd).sub(P).applyQuaternion(_q2).add(pos);
      if (raise) _v3.y += raise;                                  // (lift offset: same landing, fetlock raised)
      leg.qTdRel.copy(_q2).multiply(leg.qTd);
      _v2.copy(leg.Std); _v2.y -= dLow;
      ikSolve(leg, _v2, _v3, 0, out);
      out.sig = leg.sigmaTd;
      _qa.copy(leg.qTrunk).multiply(setQz(_q1, out.beta)).multiply(setQx(_q2, out.th1 + out.el));
      _qa.invert().multiply(leg.qTdRel);                          // landing pastern rel. cannon
      out.phi = twistX(_qa);
      if (keepR) leg.R1.copy(setQx(_q1, -out.phi)).multiply(_qa);
      out.psi = -leg.hsTd;                                        // hoof toe-up about the coffin (heel first)
      return out;
    }

    /** Swinging leg, animated in joint space: lift-off state + velocity → touchdown IK state,
     *  plus flexion bumps; a clearance pass scales the flexion if toe or heel would scuff. */
    function swingLeg(leg, dt) {
      const s = leg.s, j1 = leg.j1, jt = leg.jt;
      // landing state: the predicted touchdown fetlock / hoof frame as seen from the body pose
      // predicted for that instant (so the target posture does not depend on how far the body
      // still has to travel), solved with the current trunk posture. Its rate of change (same
      // target seen TD_DT later) is the joint velocity the stance phase will start with; the
      // swing ends with TD_VEL of that velocity, so the hoof decelerates to (almost) rest in the
      // world as it lands (swing-phase retraction) and joint motion stays smooth through it.
      // (solved as if the trunk had already sunk as far as this landing needs, so the target
      // posture never sits in the singular, fully stretched IK range; faded out before landing)
      const dLow = Math.max(0, neededDrop(leg.Std, leg.Frel, R_SOFT * legLen(leg, 0))) * (1 - smoothstep(0.75, 1, s));
      landingState(leg, leg.pTd, leg.pTdYaw, j1, true, dLow);
      landingState(leg, leg.pTd2, leg.pTd2Yaw, leg.j1b, false, dLow);
      // fore lift offset: joint change that raises the landing fetlock LIFT_H straight up (same
      // carpus); it varies only as slowly as the landing target, so weighting it in / out adds no
      // jerk, and away from the landing pose it still lifts the hoof (evalPose)
      if (leg.front && !leg.idleStep) {
        landingState(leg, leg.pTd, leg.pTdYaw, _jr, false, dLow, LIFT_H);
        leg.jl.beta = _jr.beta - j1.beta; leg.jl.th1 = _jr.th1 - j1.th1; leg.jl.el = _jr.el - j1.el;
      }
      for (let i = 0; i < 6; i++) {
        const key = JK[i];
        leg.j1d[key] = TD_VEL * clamp((leg.j1b[key] - j1[key]) / TD_DT, -3, 3);
      }
      const sp = swingParams(leg, leg.idleStep, _sp);
      swingBlend(leg, s, jt, _ev, sp);
      // clearance gain: the smallest flexion scale that keeps toe and heel above the margin now
      // and GAIN_LOOK seconds ahead (short / decelerating steps: the cannon swings through under
      // a forearm that is barely protracted), followed by a critically damped spring, so the
      // gain rises early enough and never kinks a joint trajectory (frame-rate independent)
      const dtc = Math.max(dt, 0);
      let kT = 1;
      if (s > 0.06 && s < 0.9) {
        if (s < 0.8) {
          swingBlend(leg, Math.min(0.88, s + GAIN_LOOK / Math.max(leg.swDur, 0.2)), _jtF, _evF, sp);
          kT = gainFor(leg, sp, _jtF, _evF);
        }
        if (s > 0.1) kT = Math.max(kT, gainFor(leg, sp, jt, _ev));
      }
      leg.kcV += (GAIN_W * GAIN_W * (kT - leg.kc) - 2 * GAIN_W * leg.kcV) * dtc;
      leg.kc = clamp(leg.kc + leg.kcV * dtc, 1, 2.5);
      if (leg.kc <= 1 && leg.kcV < 0) leg.kcV = 0;
      evalPose(leg, sp, leg.kc, jt, _ev);
      // final approach: the blend into the landing posture (which carries part of the stance
      // joint velocity) can tip the toe a few mm into the ground just before contact (fast walk
      // on tight bends) where no flexion bump is left to lift it; tilt the hoof about the coffin
      // joint just enough to keep toe and heel out of the ground (no-op without penetration)
      if (s > 0.6) hoofGuard(leg, smoothstep(0.6, 0.75, s));
      leg.flex = leg.j.flex;
      leg.F.copy(leg.Fact);
    }
    /** Joint blend (lift-off state + velocity → landing state + velocity) and flexion-bump
     *  weights / clearance margin at swing progress s. */
    function swingBlend(leg, s, jt, E, sp) {
      for (let i = 0; i < 6; i++) { const key = JK[i]; jt[key] = hermJ(leg, key, leg.j1[key], s) + leg.j1d[key] * leg.swDur * vel5e(s); }
      jt.sig = leg.sigma;
      jt.ratio = leg.j1.ratio;
      // fore (walking) swing: terminal-swing lift weight and hoof-levelling weight (see evalPose)
      const fw = leg.front && !leg.idleStep;
      // (quintic ramps: no acceleration step where they start / end, none at touchdown)
      E.wl = fw ? minJerk((s - LIFT_IN[0]) / (LIFT_IN[1] - LIFT_IN[0])) * (1 - minJerk((s - LIFT_OUT) / (1 - LIFT_OUT))) : 0;
      E.wLev = fw ? minJerk((s - LEVEL_S[0]) / (LEVEL_S[1] - LEVEL_S[0])) : 0;
      const TT = sp.T;
      E.bFlex = bump3(s, TT.flex[0], TT.flex[1], TT.flex[2]); E.bEl = bump3(s, TT.el[0], TT.el[1], TT.el[2]);
      E.bPhi = bump3(s, TT.phi[0], TT.phi[1], TT.phi[2]); E.bPro = bump3(s, TT.pro[0], TT.pro[1], TT.pro[2]);
      E.w0 = 1 - smoothstep(0, 0.4, s); E.w1 = smoothstep(0.55, 1, s);
      // clearance margin (lowest of toe / heel above the terrain): hind hooves are kept ≈ 8 cm up
      E.margin = (leg.front ? 0.045 : 0.08) * smoothstep(0.04, 0.25, s) * (1 - smoothstep(0.7, 0.95, s));
    }
    /** Smallest clearance gain in [1, 2.5] that keeps toe and heel above the margin (secant). */
    function gainFor(leg, sp, jt, E) {
      const d = evalPose(leg, sp, 1, jt, E);
      if (d <= 1e-4) return 1;
      let k0 = 1, d0 = d, k1 = 1.1, d1 = evalPose(leg, sp, k1, jt, E);
      for (let it = 0; it < 5 && d1 > 1e-4 && k1 < 2.5; it++) {
        const slope = (d1 - d0) / (k1 - k0);
        const k2 = clamp(slope < -1e-3 ? k1 - d1 / slope : k1 + 0.3, k1 + 0.005, 2.5);
        k0 = k1; d0 = d1; k1 = k2; d1 = evalPose(leg, sp, k1, jt, E);
      }
      return k1;
    }
    function hoofGuard(leg, w) {
      const dT = leg.toeW.y - G.terrainHeight(leg.toeW.x, leg.toeW.z);
      const dH = leg.heelW.y - G.terrainHeight(leg.heelW.x, leg.heelW.z);
      if ((dT >= 0 && dH >= 0) || w <= 0) return;
      // height change of toe / heel per radian of hoof rotation about its lateral axis: (a × r).y
      _v1.set(1, 0, 0).applyQuaternion(leg.qH);
      const kT = _v1.z * (leg.toeW.x - leg.C.x) - _v1.x * (leg.toeW.z - leg.C.z);
      const kH = _v1.z * (leg.heelW.x - leg.C.x) - _v1.x * (leg.heelW.z - leg.C.z);
      if (Math.abs(kT - kH) < 1e-4) return;
      // lift the lower point to the ground (eased in: pen²/(pen+ε) has zero slope at contact, so
      // the hoof does not flick at small time steps; leaves < ε); if that would sink the other
      // point, level them instead
      const lowT = dT < dH, d = lowT ? dT : dH, k = lowT ? kT : kH, dO = lowT ? dH : dT, kO = lowT ? kH : kT;
      const pen = -d, lift = (pen * pen) / (pen + 0.0015);
      let a = Math.abs(k) > 1e-4 ? lift / k : 0;
      if (dO + kO * a < 0 || Math.abs(k) <= 1e-4) a = (dH - dT) / (kT - kH);
      a = clamp(a, -5 * DEG, 5 * DEG) * w;
      if (Math.abs(a) < 1e-6) return;
      leg.qH.multiply(setQx(_q1, a));
      distalFK(leg);
    }
    /** Swing pose for clearance gain kc from the joint blend jt and bump weights E (swingBlend);
     *  returns how far toe or heel is below the clearance margin (m, > 0 = scuffing). */
    const _ev = { bFlex: 0, bEl: 0, bPhi: 0, bPro: 0, w0: 0, w1: 0, margin: 0, wl: 0, wLev: 0 };
    const _evF = { bFlex: 0, bEl: 0, bPhi: 0, bPro: 0, w0: 0, w1: 0, margin: 0, wl: 0, wLev: 0 }, _jtF = Jn();   // look-ahead
    const _jr = Jn();   // raised landing state (lift offset)
    function evalPose(leg, sp, kc, jt, E) {
      const J = leg.j;
      jCopy(J, jt);
      J.th1 = jt.th1 + sp.pro * E.bPro;
      J.flex = softMax(jt.flex + kc * sp.flex * E.bFlex, (leg.front ? 105 : 75) * DEG, 18 * DEG);
      J.el = jt.el + kc * sp.el * E.bEl;
      J.phi = softMax(jt.phi + kc * sp.phi * E.bPhi, 86 * DEG, 22 * DEG);
      J.psi = jt.psi + sp.psi * E.bPhi;
      J.ratio = jt.ratio;
      if (E.wl > 0) {
        // lift (fore swing): the hoof rides higher through terminal swing and is set down almost
        // vertically; the weight is 0 (zero slope / curvature) at touchdown, so the landing is unchanged
        const jl = leg.jl;
        J.beta += E.wl * jl.beta; J.th1 += E.wl * jl.th1; J.el += E.wl * jl.el;
      }
      if (E.wLev > 0) {
        // levelling: the fetlock / coffin take the angles that give the pastern and hoof their
        // landing pitch with the CURRENT proximal joints (the hoof is presented flat, heel first,
        // while the carpus is still extending); at touchdown this equals the landing state
        const lr = leg.front ? 1 : -1, j1 = leg.j1;
        const dProx = J.th1 + J.el + lr * J.flex - (j1.th1 + j1.el + lr * j1.flex);
        J.phi = lerp(J.phi, j1.phi - dProx, E.wLev);
        J.psi = lerp(J.psi, j1.psi, E.wLev);
      }
      fkApply(leg, J);
      // distal: pure flexion about the joint axes, plus the small out-of-plane residual
      // (hoof yaw / terrain tilt) blended out after lift-off and in before touchdown
      leg.qP.copy(leg.qLowerW).multiply(setQx(_q1, J.phi));
      if (E.w0 > 0) leg.qP.multiply(_q2.identity().slerp(leg.R0, E.w0));
      if (E.w1 > 0) leg.qP.multiply(_q2.identity().slerp(leg.R1, E.w1));
      leg.qH.copy(leg.qP).multiply(setQx(_q1, J.psi));
      distalFK(leg);
      const d1 = G.terrainHeight(leg.toeW.x, leg.toeW.z) + E.margin - leg.toeW.y;
      const d2 = G.terrainHeight(leg.heelW.x, leg.heelW.z) + E.margin - leg.heelW.y;
      return Math.max(d1, d2);
    }

    function legsIK(dt) {
      for (const leg of legs) {
        if (leg.stance) stanceLeg(leg, dt); else swingLeg(leg, dt);
        leg.bPast.quaternion.copy(_qi.copy(leg.qLowerW).invert()).multiply(leg.qP);
        leg.bHoof.quaternion.copy(_qi.copy(leg.qP).invert()).multiply(leg.qH);
        distalFK(leg);
        leg.ikErr = leg.Fact.distanceTo(leg.F);
      }
    }

    /* ---------------------- neck, head, ears, jaw, tail ----------------- */
    const NECK = [B.neck1, B.neck2, B.neck3, B.neck4];
    const TAIL = [B.tail1, B.tail2, B.tail3, B.tail4, B.tail5];
    const NY = [0.22, 0.22, 0.2, 0.16], NP = [0.32, 0.26, 0.2, 0.1], NO = [1, 0.6, 0.35, 0.18];
    const TAIL_LAG = [30, 14, 10, 7, 5];   // rad/s, follow rate of each tail segment
    const _qn = Qn(), _qd = Qn(), _qf = Qn();

    function lookTargets(dt) {
      look.timer -= dt;
      if (mode === 'idle' || speed < 0.1) {
        if (look.timer <= 0) {
          const r = rand();
          if (r < 0.3) { look.tYaw = 0; look.tPitch = 0; }
          else { look.tYaw = (rand() * 2 - 1) * 0.75; look.tPitch = -0.22 + rand() * 0.4; }
          look.timer = 2.5 + rand() * 6;
        }
      } else {
        // anticipate turns: look toward a point further along the path
        G.path.pointAt(sPath + 12, _la);
        const ang = wrapPi(Math.atan2(_la.x - pos.x, _la.z - pos.z) - yaw);
        if (look.timer <= 0) { look.glance = rand() < 0.5 ? (rand() * 2 - 1) * 0.3 : 0; look.timer = 3 + rand() * 7; }
        look.tYaw = clamp(ang * 0.9, -0.45, 0.45) + look.glance;
        look.tPitch = -0.04 + 0.03 * Math.sin(clock * 0.31);
      }
      // critically damped springs → eased head turns
      const w = 2.6;
      look.vy += (w * w * (look.tYaw - look.yaw) - 2 * w * look.vy) * dt; look.yaw += look.vy * dt;
      look.vp += (w * w * (look.tPitch - look.pitch) - 2 * w * look.vp) * dt; look.pitch += look.vp * dt;
    }

    function poseNeckHead(dt) {
      lookTargets(dt);
      // fore-aft neck oscillation twice per stride, locked to the fore footfalls (LF 0.14, RF 0.64)
      // giraffe neck pump (field data): most extended in early fore stance, most flexed
      // (forward / down) at fore mid-stance, twice per stride; larger at faster walks
      const osc = 3.5 * DEG * ampF * Math.cos(2 * TAU * (phase - (LIMB_PHASE + 0.5 * dutyFactor(speed))));
      const breath = 0.4 * DEG * Math.sin(breathPh - 0.6);
      const mean = 4 * DEG * walkF;     // neck carried a little more forward when walking
      // standing, the head is never statue-still between look-around turns: slow 0.1–0.3 Hz drift
      // of ≈ 1–2° in yaw and pitch (smooth value noise of the clock, so reset() replays it)
      const idleW = 1 - walkF;
      const lYaw = look.yaw + idleW * 2.4 * DEG * (2 * U.noise2(clock * 0.17, 3.3) - 1 + 0.5 * (2 * U.noise2(clock * 0.29, 8.1) - 1));
      const lPitch = look.pitch + idleW * 1.8 * DEG * (2 * U.noise2(clock * 0.13, 5.7) - 1 + 0.5 * (2 * U.noise2(clock * 0.27, 1.9) - 1));
      _qn.copy(Qchest);
      for (let k = 0; k < 4; k++) {
        const p = NP[k] * lPitch + NO[k] * osc + (k === 0 ? mean + breath : 0);
        setQypr(NECK[k].quaternion, NY[k] * lYaw, p, 0);
        _qn.multiply(NECK[k].quaternion);
      }
      // gaze stabilisation: head keeps a steady world orientation (80 %) relative to heading
      setQypr(_qd, lYaw, 0.12 * lPitch - 0.5 * trunk.slope, 0);
      _qd.premultiply(Qg);
      _qi.copy(_qn).invert();
      _qd.premultiply(_qi);                                  // stabilised local
      setQypr(_qf, 0.18 * lYaw, 0.12 * lPitch, 0);           // free local
      B.head.quaternion.copy(_qf).slerp(_qd, 0.8);
    }

    function poseJawEarsBlink(dt) {
      // chewing (rumination) bouts, mostly when standing
      jaw.timer -= dt;
      if (jaw.timer <= 0) {
        const idle = mode === 'idle' || speed < 0.1;
        jaw.on = rand() < (idle ? 0.7 : 0.2);
        jaw.timer = jaw.on ? 6 + rand() * 14 : 4 + rand() * 10;
      }
      jaw.env = damp(jaw.env, jaw.on ? 1 : 0, 2.5, dt);
      jaw.ph = (jaw.ph + dt * TAU * 1.35) % TAU;
      // ruminants grind sideways with the lips nearly closed: small gape, larger lateral swing
      const open = jaw.env * (0.5 + 2.5 * (0.5 - 0.5 * Math.cos(jaw.ph))) * DEG;
      setQypr(B.jaw.quaternion, jaw.env * 3.5 * DEG * Math.sin(jaw.ph + 0.9), open, 0);

      for (let i = 0; i < 2; i++) {
        const e = ears[i];
        e.swTimer -= dt;
        if (e.swTimer <= 0) { e.tsw = (rand() * 2 - 1) * 0.35 - 0.1 * walkF; e.swTimer = 1.5 + rand() * 5; }
        e.sw = damp(e.sw, e.tsw, 3, dt);
        e.timer -= dt;
        if (e.timer <= 0) { e.flickT = 0; e.timer = 2 + rand() * 6; }
        let fl = 0;
        if (e.flickT >= 0) {
          e.flickT += dt;
          const x = e.flickT / 0.32;
          fl = x < 1 ? Math.sin(Math.PI * x) : 0;
          if (x >= 1) e.flickT = -1;
        }
        const drift = (1 - 0.6 * walkF) * 0.07 * (2 * U.noise2(clock * 0.21, 13.7 + 5 * i) - 1);   // slow ear drift
        const sw = e.sw + 0.55 * fl + drift, raise = 0.06 + 0.04 * Math.sin(clock * 0.7 + i * 2) - 0.25 * fl + 0.4 * drift;
        const bone = i === 0 ? B.ear_L : B.ear_R, sg = i === 0 ? 1 : -1;
        setQypr(bone.quaternion, sg * sw, 0, sg * raise);
      }

      if (giraffe.setBlink) {
        blink.timer -= dt;
        if (blink.timer <= 0) { blink.t = 0; blink.timer = 3 + rand() * 5; if (rand() < 0.15) blink.timer = 0.35; }
        let v = 0;
        if (blink.t >= 0) {
          blink.t += dt;
          const t = blink.t;
          v = t < 0.07 ? smoothstep(0, 0.07, t) : 1 - smoothstep(0.07, 0.2, t);
          if (t >= 0.2) { blink.t = -1; v = 0; }
        }
        giraffe.setBlink(v);
      }
    }

    function poseTail(dt) {
      // hips acceleration in the hips frame drives a damped pendulum; distal segments lag.
      // (finite differences: a zero / sub-0.1 ms step is skipped rather than divided by, and
      // the first velocity after a reset seeds the history instead of reading as a jolt)
      if (!tail.init) { tail.prevP.copy(Phips); tail.prevV.set(0, 0, 0); tail.acc.set(0, 0, 0); tail.nHist = 0; tail.init = true; }
      else if (dt > 1e-4) {
        _v1.copy(Phips).sub(tail.prevP).divideScalar(dt);
        if (tail.nHist > 0) {
          _v2.copy(_v1).sub(tail.prevV).divideScalar(dt);
          tail.acc.lerp(_v2, 1 - Math.exp(-12 * dt));
        }
        tail.prevP.copy(Phips); tail.prevV.copy(_v1); tail.nHist = 1;
      }
      _qi.copy(Qhips).invert();
      _v2.copy(tail.acc).applyQuaternion(_qi);
      const accLat = clamp(_v2.x, -4, 4), accFwd = clamp(_v2.z, -4, 4);
      // swish events
      tail.swishTimer -= dt;
      if (tail.swishTimer <= 0 && tail.swishT < 0) { tail.swishT = 0; tail.swishTimer = (mode === 'idle' ? 4 : 7) + rand() * 9; }
      let env = 0;
      if (tail.swishT >= 0) { tail.swishT += dt; const x = tail.swishT / 1.8; env = x < 1 ? Math.sin(Math.PI * x) : 0; if (x >= 1) tail.swishT = -1; }
      const w0 = TAU * 0.85, z = 0.22;
      const tgtA = -0.8 * trunk.roll, tgtB = 0.8 * trunk.slope + 0.04 * walkF;
      tail.va += (-w0 * w0 * (tail.a - tgtA) - 2 * z * w0 * tail.va - 1.4 * accLat) * dt; tail.a += tail.va * dt;
      tail.vb += (-w0 * w0 * (tail.b - tgtB) - 2 * z * w0 * tail.vb - 1.0 * accFwd) * dt; tail.b += tail.vb * dt;
      tail.a = clamp(tail.a, -0.6, 0.6); tail.b = clamp(tail.b, -0.4, 0.6);
      const walkSway = 3 * DEG * ampF * Math.cos(TAU * (phase - 0.3));
      let prevA = 0, prevB = 0;
      for (let k = 0; k < 5; k++) {
        const lam = TAIL_LAG[k];
        const srcA = k === 0 ? tail.a + walkSway : tail.lat[k - 1];
        const srcB = k === 0 ? tail.b : tail.fa[k - 1];
        tail.lat[k] = damp(tail.lat[k], srcA, lam, dt);
        tail.fa[k] = damp(tail.fa[k], srcB, lam, dt);
        const wave = 0.42 * env * Math.sin(TAU * 1.15 * clock - 0.75 * k);
        const lift = k === 0 ? 0.25 * env : 0;
        setQypr(TAIL[k].quaternion, 0, tail.fa[k] - prevB + lift, tail.lat[k] - prevA + wave);
        prevA = tail.lat[k]; prevB = tail.fa[k];
      }
    }

    /* ------------------------------ step ------------------------------- */
    function step(dt) {
      clock += dt;
      const vt = targetV();
      // footstep planning follows the slider through a critically damped filter (continuous
      // rate of change, so re-planned swings do not kink when the slider moves)
      if (dt > 0) {
        vtPredV += (VTP_W * VTP_W * (vt - vtPred) - 2 * VTP_W * vtPredV) * dt;
        vtPred += vtPredV * dt;
      }                                   // (a zero step leaves the filter as it is)
      // 1. speed (critically damped, acceleration limited)
      if (mode === 'walk') {
        accel += (SPEED_W * SPEED_W * (vt - speed) - 2 * SPEED_W * accel) * dt;
        accel = clamp(accel, -ACC_MAX, ACC_MAX);
        speed += accel * dt;
        if (speed < 0) { speed = 0; if (accel < 0) accel = 0; }
        if (speed > MAX_SPEED) { speed = MAX_SPEED; if (accel > 0) accel = 0; }
      }
      // 2. steering: pure pursuit on G.path, yaw rate limited & smoothed
      if (speed > 1e-4) {
        sPath = G.path.closestS(pos.x, pos.z, sPath);
        G.path.pointAt(sPath + LOOKAHEAD, _la);
        const alpha = wrapPi(Math.atan2(_la.x - pos.x, _la.z - pos.z) - yaw);
        const wCmd = clamp((speed * 2 * Math.sin(alpha)) / LOOKAHEAD, -YAW_RATE_MAX, YAW_RATE_MAX);
        yawRate = damp(yawRate, wCmd, 2.5, dt);
      } else yawRate = damp(yawRate, 0, 4, dt);
      yaw = wrapPi(yaw + yawRate * dt);   // every use of yaw is periodic (sin/cos/quaternions)
      pos.x += speed * Math.sin(yaw) * dt;
      pos.z += speed * Math.cos(yaw) * dt;
      pos.y = G.terrainHeight(pos.x, pos.z);
      group.position.copy(pos);
      setQy(group.quaternion, yaw);

      walkF = smoothstep(0.05, 0.8, speed);
      ampF = clamp(speed / 1.2, 0, 1.4) * walkF;
      const f = strideFreq(speed), duty = dutyFactor(speed);

      // 3. footfall state machine
      if (mode === 'walk') walkStates(dt, f, duty, vt); else idleStates(dt, vt);

      // 4. pose
      G.resetRig(rig);
      trunkTargets(dt, duty);
      legTargets(f, dt);
      solveTrunk(dt);
      legsIK(dt);
      poseNeckHead(dt);
      poseJawEarsBlink(dt);
      poseTail(dt);

      // NaN guard: never let a bad value reach the skeleton
      let bad = false;
      for (const b of rig.list) { const q = b.quaternion; if (isBad(q.x + q.y + q.z + q.w) || isBad(b.position.x + b.position.y + b.position.z)) { bad = true; break; } }
      if (bad) { gait.debug.nanCount++; G.resetRig(rig); }
      nanStreak = bad ? nanStreak + 1 : 0;
      // a non-finite core state (or a pose that stays broken) would never recover by itself:
      // start over on the path (never observed; last-resort safety for hours-long sessions)
      if (!inReset && (nanStreak > 10 || isBad(pos.x + pos.z + yaw + yawRate + speed + accel + phase + trunk.dF + trunk.dH))) {
        gait.debug.nanCount++; nanStreak = 0; reset();
      }

      gait.speed = speed; gait.phase = phase; gait.mode = mode;
      const feet = gait.debug.feet;
      for (let i = 0; i < 4; i++) {
        const leg = legs[i];
        feet[i].planted = leg.stance;
        feet[i].flat = leg.stance && !(leg.hs > 1e-7);   // heel-first roll finished (toe on the terrain)
        feet[i].target.copy(leg.stance ? leg.T : leg.Ttd);
      }
      gait.debug.mode = mode;
      gait.debug.dropFront = trunk.useF; gait.debug.dropHind = trunk.useH;
    }

    /* ------------------------------ reset ------------------------------ */
    let inReset = false, nanStreak = 0;
    function reset() {
      inReset = true;
      G.path.pointAt(0, pos);
      G.path.tangentAt(0, _v1);
      yaw = Math.atan2(_v1.x, _v1.z);
      yawRate = 0; speed = 0; accel = 0; sPath = 0; phase = 0; mode = 'idle'; idleCooldown = 0.5;
      stepShift = 0; clock = 0; breathPh = 0; startT = 1e3; vtPred = 0; vtPredV = 0;
      group.position.copy(pos);
      setQy(group.quaternion, yaw);
      legs.forEach((leg, i) => restoreLeg(leg, legFresh[i]));   // complete fresh leg state
      for (const leg of legs) {
        neutralToeWorld(leg, pos.x, pos.z, yaw, leg.T);
        G.terrainNormal(leg.T.x, leg.T.z, leg.nrm);
        leg.yawF = yaw;
        leg.stance = true; leg.bo = 0; leg.u = 0; leg.skip = false; leg.decided = false; leg.willLift = true; leg.prelift = false;
        leg.s = 0; leg.swPhase = 0; leg.idleStep = false; leg.kc = 1; leg.pPrev = 0; leg.c0 = 0; leg.early = false; leg.idleLoad = 0;
        leg.nHist = 0; leg.dtLast = 0; leg.resumeT = 1e3;
        leg.Ttd.copy(leg.T); leg.yawTd = yaw; leg.nTd.copy(leg.nrm);
      }
      // snap smoothed terrain offsets
      for (const leg of legs) { toWorldXZ(leg.nToe.x, leg.nToe.z, pos.x, pos.z, yaw, _v1); leg.hN = G.terrainHeight(_v1.x, _v1.z) - pos.y; }
      trunk.hF = 0.5 * (legs[1].hN + legs[3].hN); trunk.hH = 0.5 * (legs[0].hN + legs[2].hN);
      trunk.hL = 0.5 * (legs[0].hN + legs[1].hN); trunk.hR = 0.5 * (legs[2].hN + legs[3].hN);
      trunk.dF = trunk.dH = trunk.vF = trunk.vH = 0;
      resetSecondary();
      step(0);
      inReset = false;
    }

    const gait = {
      /** Desired speed in m/s (0..2.2); 0 = stand idle. */
      targetSpeed: 1.1,
      /** Current smoothed speed (m/s), read-only. */
      speed: 0,
      /** Global stride phase [0, 1): LH touchdown at 0, LF 0.14, RH 0.5, RF 0.64. Read-only. */
      phase: 0,
      /** 'walk' or 'idle', read-only. */
      mode: 'idle',
      debug: {
        feet: legs.map((l) => ({ name: l.name, planted: true, flat: true, target: new THREE.Vector3() })),
        mode: 'idle', dropFront: 0, dropHind: 0, nanCount: 0,
        need: { softF: 0, softH: 0, hardF: 0, hardH: 0, smoothF: 0, smoothH: 0 },
        legs: legs,                       // internal leg state (read-only, for inspection and overlays)
        strideFreq: strideFreq, dutyFactor: dutyFactor,
      },
      /** Optional callback (legName, 'touchdown'|'liftoff', time). */
      onEvent: null,
      update(dt) {
        dt = Math.min(Math.max(+dt || 0, 0), 0.25);
        const n = Math.max(1, Math.ceil(dt / SUBSTEP - 1e-9));
        for (let i = 0; i < n; i++) step(dt / n);
      },
      reset: reset,
    };
    reset();
    return gait;
  };
})();
