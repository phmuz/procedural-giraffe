/* coat.js — procedural reticulated-giraffe coat material.
 *
 * G.createCoatMaterial(opts?) -> THREE.MeshPhysicalMaterial patched via onBeforeCompile.
 * G.COAT_COLORS -> { base, patch, patchDark, mane, hoof, tuft, nose, eye } (THREE.Color, linear).
 *
 * The pattern is evaluated per fragment from the BIND-POSE object-space position (the raw
 * `position` attribute, before skinning/morphing), so it sticks to the skin while it deforms.
 * Per-vertex attribute `coat` (vec3, or vec4): x = cell size (typical patch diameter, metres),
 * y = plainness 0..1 (1 = plain cream), z = tint -1..1 (-1 darker/redder, +1 paler; a dark tint
 * also dims the cream), optional w = line tone 0..1 (1 = cream lines, the default when the
 * attribute only has 3 components; 0 = light-tan lines, i.e. a low-contrast tan-brown coat as on
 * the face; plain areas take the same tone, e.g. a cream-tan muzzle; below ~0.6 the line network
 * also varies in width and fades in places, so a low-contrast face does not read as an even net).
 * A missing `coat` attribute reads as (0,0,0) and falls back to cell size 0.2.
 * Tint below -1 (down to -2) blends to bare dark skin (no fur, a little moist), e.g. the eyelid
 * margin; the body never produces it elsewhere.
 *
 * Pattern = domain-warped 3D Voronoi, lines from the (F2 - F1) border distance.
 * Varying cell size without seams: two nested lattice levels (spacing Gc and Gf = Gc/2).
 * Every coarse point also belongs to the fine level, and the fine level's extra points fade
 * in one by one (additively weighted distance) as the target spacing shrinks, while the
 * inherited coarse points glide to their fine-level positions. At the octave switch both
 * descriptions give the same point set, so the cell structure is continuous everywhere on
 * the surface for any smoothly varying cell size. Every site lives in its own fine-lattice
 * cell, so the fine pass only needs a 3x3x3 window; coarse ownership of fine cells is
 * passed from the coarse pass as a 3-bit-per-cell mask.
 *
 * Fur: anisotropic value noise aligned with an approximate hair-flow field (bind space)
 * perturbs the shading normal (screen-space surface-gradient method using the analytic
 * bind-space gradient, so it works on skinned meshes), roughens the cream/patch edge, and
 * tints the sheen lobe. Everything that would alias is faded by the pixel footprint, and
 * sub-pixel cells fade to the area-weighted mean colour of the pattern.
 * All hashes are float-only (fast on every GPU).
 *
 * G.coatSampler(material) -> sample(p, n, coat, footprint?) is a CPU port of the pattern (same
 * uniforms, hashes, warp, nested Voronoi and line logic; fur fuzz omitted) returning
 * { line: cream-line coverage 0..1, e: border distance (m), cell: per-patch randoms [4] }, so
 * hair that grows out of the skin (the mane) can carry the pattern. Keep it in sync with the GLSL.
 */
(function () {
  'use strict';
  const G = window.G;
  const THREE = window.THREE;

  // Colours are authored in sRGB; THREE.Color(hex) converts them to the linear working space.
  const C = (hex) => new THREE.Color(hex);
  G.COAT_COLORS = {
    base: C(0xe9d8b5),      // warm cream lines and plain areas
    patch: C(0x8e4c2a),     // liver-chestnut patch (light end)
    patchDark: C(0x683520), // liver patch (dark end)
    mane: C(0x7a4224),      // chestnut mane hair (tips darker)
    hoof: C(0x675b4d),      // dark grey-brown horn (linear albedo ~0.11; the hooves add dust)
    tuft: C(0x17120e),
    nose: C(0x3e3129),      // dark brown-grey (lip crease, nostril shading)
    eye: C(0x24160d),       // very dark brown iris
  };
  // Extra internal shades.
  const BASE_WARM = C(0xdbc39a);  // cream next to the patches (hair tips mix)
  const PATCH_DEEP = C(0x4e2716); // darkest patch centres
  const SKIN_BARE = C(0x211812);  // bare skin (eyelid margin)

  /* ---------------------------------------------------------------- */
  /* GLSL                                                              */
  /* ---------------------------------------------------------------- */
  const VERT_PARS = /* glsl */ `
attribute vec4 coat; // a 3-component buffer reads w = 1 (default line tone)
varying vec3 vCoatPos;
varying vec4 vCoatData;
varying vec3 vCoatNrm;
`;
  const VERT_MAIN = /* glsl */ `
	vCoatPos = position;   // bind-pose object space (before morph / skinning)
	vCoatData = coat;
	vCoatNrm = normal;
`;

  const FRAG_PARS = /* glsl */ `
uniform vec3 uCoatOffset;    // seed-dependent domain offset (m)
uniform float uCoatG0;       // coarsest lattice spacing (m)
uniform float uCoatSpacing;  // lattice spacing / patch diameter
uniform float uCoatLine;     // line half-width / patch diameter
uniform float uCoatWarp;     // domain-warp strength
uniform float uCoatNormalK;  // Voronoi metric stretch along the surface normal
uniform float uCoatFur;      // fur normal strength
uniform float uCoatEdge;     // ragged hair edge amplitude (m)
uniform float uCoatLod;      // debug: 1 forces the far (averaged) colour
uniform float uCoatWin4;     // debug: 1 uses a 4x4x4 fine window (reference)
uniform float uCoatDebug;    // 0 off, 1 cell colours, 2 border field, 3 normal, 4 albedo
uniform vec3 uCoatBase;
uniform vec3 uCoatBaseWarm;
uniform vec3 uCoatPatchA;
uniform vec3 uCoatPatchB;
uniform vec3 uCoatPatchC;
uniform vec3 uCoatSkin;      // bare skin (tint < -1), e.g. the eyelid margin
varying vec3 vCoatPos;
varying vec4 vCoatData;
varying vec3 vCoatNrm;

// --- float hashes ("hash without sine", D. Hoskins); inputs are integer lattice coordinates
vec4 coatHash4(vec3 c, float salt) {
	vec4 p4 = fract(vec4(c, salt) * vec4(0.1031, 0.1030, 0.0973, 0.1099));
	p4 += dot(p4, p4.wzxy + 33.33);
	return fract((p4.xxyz + p4.yzzw) * p4.zywx);
}
// cheap scalar hash (activation rank of a fine site, tested before the full hash)
float coatHash1(vec3 c, float salt) {
	vec3 p = fract(c * 0.1031 + salt * 0.1379);
	p += dot(p, p.zyx + 31.32);
	return fract((p.x + p.y) * p.z);
}
vec3 coatHash3(vec3 p3) {
	p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973));
	p3 += dot(p3, p3.yxz + 33.33);
	return fract((p3.xxy + p3.yxx) * p3.zyx);
}
// vec3 value noise in [-1,1]; salt shifts the lattice (integer)
vec3 coatNoise3(vec3 x, float salt) {
	vec3 i = floor(x);
	vec3 f = x - i;
	vec3 u = f * f * (3.0 - 2.0 * f);
	i += salt * vec3(71.0, 113.0, 37.0);
	vec3 n000 = coatHash3(i);
	vec3 n100 = coatHash3(i + vec3(1.0, 0.0, 0.0));
	vec3 n010 = coatHash3(i + vec3(0.0, 1.0, 0.0));
	vec3 n110 = coatHash3(i + vec3(1.0, 1.0, 0.0));
	vec3 n001 = coatHash3(i + vec3(0.0, 0.0, 1.0));
	vec3 n101 = coatHash3(i + vec3(1.0, 0.0, 1.0));
	vec3 n011 = coatHash3(i + vec3(0.0, 1.0, 1.0));
	vec3 n111 = coatHash3(i + vec3(1.0, 1.0, 1.0));
	vec3 r = mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
	             mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
	return r * 2.0 - 1.0;
}
// coordinates scaled by kAlong along unit direction F and by kAcross perpendicular to it
vec3 coatAniso(vec3 p, vec3 F, float kAcross, float kAlong) {
	return p * kAcross + (kAlong - kAcross) * dot(p, F) * F;
}

// --- hair flow (giraffe bind space: +Y up, +Z forward) ---
const vec3 COAT_FLOW_TRUNK = vec3(0.0, -0.3801, -0.9249); // backward, slightly down
const vec3 COAT_FLOW_DOWN = vec3(0.0, -1.0, 0.0);
float coatLegWeight(vec3 p) {
	float legs = 1.0 - smoothstep(1.62, 1.92, p.y);                                 // below the belly
	float tail = (1.0 - smoothstep(-1.18, -1.08, p.z)) * (1.0 - smoothstep(2.35, 2.50, p.y)); // tail
	return clamp(legs + tail, 0.0, 1.0);
}
vec3 coatFlow(vec3 p, float wLeg) {
	float head = smoothstep(1.98, 2.12, p.z) * smoothstep(3.55, 3.75, p.y);
	vec3 f = mix(COAT_FLOW_TRUNK, vec3(0.0, 0.548, -0.837), head); // face: muzzle -> poll
	return mix(f, COAT_FLOW_DOWN, wLeg);
}

// keep the 4 smallest distances (with activation and site position); F1 also records its id
#define COAT_INSERT(d, ac, P, ID, SUB, FINE) \\
	if (d < D.w) { \\
		if (d < D.z) { \\
			D.w = D.z; A.w = A.z; Q4 = Q3; \\
			if (d < D.y) { \\
				D.z = D.y; A.z = A.y; Q3 = Q2; \\
				if (d < D.x) { \\
					D.y = D.x; A.y = A.x; Q2 = Q1; \\
					D.x = d; A.x = ac; Q1 = P; id1 = ID; sub1 = SUB; fine1 = FINE; \\
				} else { D.y = d; A.y = ac; Q2 = P; } \\
			} else { D.z = d; A.z = ac; Q3 = P; } \\
		} else { D.w = d; A.w = ac; Q4 = P; } \\
	}

// --- nested two-level weighted Voronoi (see file header) ---
// x: warped position (m), n: unit surface normal, S: target lattice spacing (m).
// Returns (F1, F2, F3) weighted distances; act = activation (0..1) of those three points;
// opp = cosine of the angle between the directions F1->F2 and F1->F3 in the tangent plane
// (-1: the two borders are on opposite sides); gradE = |tangential gradient of (F2 - F1) / 2|.
// uCoatNormalK > 1 would stretch distances along n (metric anisotropy); measured: K = 1
// (isotropic) gives the cleanest pattern on curved skin, since the normal varies over it.
vec3 coatVoronoi(vec3 x, vec3 n, float S, out vec4 cellRnd, out vec3 act, out float opp, out float gradE) {
	vec3 nk = n * (uCoatNormalK - 1.0);
	float L = max(log2(uCoatG0 / S), 0.0);
	float nf = floor(L);
	float a = (exp2(3.0 * (L - nf)) - 1.0) / 7.0; // fraction of fine-only points switched on
	if (a < 0.002) a = 0.0;
	float sC = nf + 1.0;      // jitter salt of the coarse level (fine level = next level's coarse)
	float sF = nf + 2.0;
	float kC = nf + 41.0;     // colour salts
	float Gc = uCoatG0 * exp2(-nf);
	float Gf = 0.5 * Gc;
	float R = 1.5 * Gc;       // extra distance of a fully inactive point

	vec4 D = vec4(1e9), A = vec4(1.0);
	vec3 Q1 = vec3(0.0), Q2 = vec3(0.0), Q3 = vec3(0.0), Q4 = vec3(0.0);
	vec3 id1 = vec3(0.0), sub1 = vec3(0.0);
	bool fine1 = false;

	vec3 cf = floor(x / Gf);
	vec3 c0 = floor(0.5 * cf); // coarse cell (exactly consistent with cf)
	// coarse pass: all points; each glides (by a) to the fine-level point of its sub-cube.
	// own0..3: owned sub-cube code (4 bits per coarse cell, cell k = x + 3y + 9z of the window).
	// (nested loops + bit ops only: integer div/mod is very slow on GPUs)
	uint own0 = 0u, own1 = 0u, own2 = 0u, own3 = 0u;
	int k = 0;
	for (int iz = -1; iz <= 1; iz++)
	for (int iy = -1; iy <= 1; iy++)
	for (int ix = -1; ix <= 1; ix++) {
		vec3 Cc = c0 + vec3(float(ix), float(iy), float(iz));
		vec3 j = 0.08 + 0.84 * coatHash4(Cc, sC).xyz;
		vec3 sb = floor(2.0 * j);
		uint code = uint(sb.x + 2.0 * sb.y + 4.0 * sb.z) << uint((k & 7) << 2);
		int wi = k >> 3;
		if (wi == 0) own0 |= code; else if (wi == 1) own1 |= code; else if (wi == 2) own2 |= code; else own3 |= code;
		k++;
		vec3 P = (Cc + j) * Gc;
		vec3 sub = 2.0 * Cc + sb;
		if (a > 0.0) P = mix(P, (sub + 0.08 + 0.84 * coatHash4(sub, sF).xyz) * Gf, a);
		vec3 v = x - P;
		float d = length(v + nk * dot(v, n));
		COAT_INSERT(d, 1.0, P, Cc, sub, false)
	}
	// fine pass: points not inherited from the coarse level, faded in by rank
	if (a > 0.0) {
		const float band = 0.04;
		bool win4 = uCoatWin4 > 0.5;
		vec3 org = win4 ? cf - 1.0 - vec3(lessThan(x / Gf - cf, vec3(0.5))) : cf - 1.0;
		int nw = win4 ? 4 : 3;
		for (int iz = 0; iz < 4; iz++) { if (iz >= nw) break;
		for (int iy = 0; iy < 4; iy++) { if (iy >= nw) break;
		for (int ix = 0; ix < 4; ix++) { if (ix >= nw) break;
			vec3 c = org + vec3(float(ix), float(iy), float(iz));
			float r = band + coatHash1(c, sF) * (1.0 - 2.0 * band); // activation rank (cheap test first)
			float ac = smoothstep(r - band, r + band, a);
			if (ac <= 0.0) continue;
			vec3 Cp = floor(0.5 * c);
			vec3 rel = Cp - c0 + 1.0; // 0..2: index of the parent in the coarse window
			int kk = int(rel.x + 3.0 * rel.y + 9.0 * rel.z);
			int wi = kk >> 3;
			uint w = wi == 0 ? own0 : (wi == 1 ? own1 : (wi == 2 ? own2 : own3));
			vec3 lc = c - 2.0 * Cp;
			if (((w >> uint((kk & 7) << 2)) & 7u) == uint(lc.x + 2.0 * lc.y + 4.0 * lc.z)) continue; // coarse-owned
			float pen = (1.0 - ac) * (1.0 - ac) * R;
			vec3 P = (c + 0.08 + 0.84 * coatHash4(c, sF).xyz) * Gf;
			vec3 v = x - P;
			float d = length(v + nk * dot(v, n)) + pen;
			COAT_INSERT(d, ac, P, c, c, true)
		}}}
	}
	// per-cell randoms, continuous across the octave switch
	if (fine1) {
		cellRnd = coatHash4(id1, kC + 1.0);
	} else {
		cellRnd = coatHash4(id1, kC);
		if (a > 0.0) cellRnd = mix(cellRnd, coatHash4(sub1, kC + 1.0), a);
	}
	vec3 t2 = Q2 - Q1, t3 = Q3 - Q1, t4 = Q4 - Q1;
	t2 -= n * dot(t2, n);
	t3 -= n * dot(t3, n);
	t4 -= n * dot(t4, n);
	float o3 = dot(t2, t3) * inversesqrt(max(dot(t2, t2) * dot(t3, t3), 1e-12));
	float o4 = dot(t2, t4) * inversesqrt(max(dot(t2, t2) * dot(t4, t4), 1e-12));
	// blend symmetrically where F3 and F4 swap so F3-based outputs stay continuous
	float w34 = 0.5 - 0.5 * smoothstep(0.0, 0.12 * S, D.w - D.z);
	opp = mix(o3, o4, w34);
	act = vec3(A.x, A.y, mix(A.z, A.w, w34));
	// grad of the metric distance |M v| is M^2 v / |M v|; its tangential part is v_t / d
	vec3 v1 = x - Q1, v2 = x - Q2;
	v1 -= n * dot(v1, n);
	v2 -= n * dot(v2, n);
	gradE = 0.5 * length(v2 / max(D.y, 1e-6) - v1 / max(D.x, 1e-6));
	return D.xyz;
}
`;

  // Runs right after <color_fragment>: computes albedo, roughness offset, fur gradient.
  const FRAG_PATTERN = /* glsl */ `
	// ===== giraffe coat =====
	vec3 cP0 = vCoatPos;               // anatomical bind position
	vec3 cP = vCoatPos + uCoatOffset;  // pattern domain (seeded)
	// derivatives first (uniform control flow)
	vec3 cDx = dFdx(cP0), cDy = dFdy(cP0);
	vec3 cVx = dFdx(-vViewPosition), cVy = dFdy(-vViewPosition);
	float cFw = max(max(length(cDx), length(cDy)), 1e-6); // pixel footprint on the skin (m)

	float cS = vCoatData.x > 0.001 ? clamp(vCoatData.x, 0.03, 1.0) : 0.2;
	float cPlain = clamp(vCoatData.y, 0.0, 1.0);
	float cTint = clamp(vCoatData.z, -1.0, 1.0);
	float cTone = clamp(vCoatData.w, 0.0, 1.0);
	float cBare = clamp(-vCoatData.z - 1.0, 0.0, 1.0); // bare dark skin (eyelid margin)

	// --- fur: anisotropic noise along the hair flow ---
	vec3 cN = vCoatNrm * inversesqrt(max(dot(vCoatNrm, vCoatNrm), 1e-12)); // (never NaN)
	float cLeg = coatLegWeight(cP0);
	vec3 cF = coatFlow(cP0, cLeg);
	cF -= cN * dot(cF, cN);
	cF = dot(cF, cF) > 1e-6 ? normalize(cF) : normalize(cross(cN, vec3(0.267, 0.802, 0.535)));
	vec3 cB = cross(cN, cF); // across the hair
	// two octaves: hair clumps (~5 mm across, ~2 cm long) and hair grain (~1.8 mm / 8 mm), cycles per m
	const float cKA1 = 190.0, cKL1 = 48.0, cKA2 = 560.0, cKL2 = 125.0;
	float cVisF1 = 1.0 - smoothstep(0.16, 0.40, cFw * cKA1);
	float cVisF2 = 1.0 - smoothstep(0.16, 0.40, cFw * cKA2);
	vec3 cFn1 = vec3(0.0), cFn2 = vec3(0.0);
	if (cVisF1 > 0.0) {
		if (cLeg < 0.999) {
			float w = 1.0 - cLeg;
			cFn1 += w * coatNoise3(coatAniso(cP, COAT_FLOW_TRUNK, cKA1, cKL1), 1.0);
			if (cVisF2 > 0.0) cFn2 += w * coatNoise3(coatAniso(cP, COAT_FLOW_TRUNK, cKA2, cKL2), 2.0);
		}
		if (cLeg > 0.001) {
			cFn1 += cLeg * coatNoise3(coatAniso(cP, COAT_FLOW_DOWN, cKA1, cKL1), 3.0);
			if (cVisF2 > 0.0) cFn2 += cLeg * coatNoise3(coatAniso(cP, COAT_FLOW_DOWN, cKA2, cKL2), 4.0);
		}
		// The noise is stretched along a fixed flow axis. Where that axis points into the skin (muzzle
		// front, ear faces, chest front) the stretch is lost and the lattice reads as square blocks:
		// fade the grain there, and a little on plain pale skin (short velvety hair: muzzle, lips).
		vec3 cAx = normalize(mix(COAT_FLOW_TRUNK, COAT_FLOW_DOWN, cLeg));
		float cTan = length(cAx - cN * dot(cAx, cN));    // sin(angle between flow axis and normal)
		float cGrain = smoothstep(0.3, 0.8, cTan) * (1.0 - 0.65 * smoothstep(0.6, 0.95, cPlain));
		cFn1 *= cVisF1 * cGrain;
		cFn2 *= cVisF2 * cGrain;
	}
	// bind-space surface gradient of the fur height field (mostly across the hair)
	vec3 cGrad = uCoatFur * (1.0 - cBare) * (cB * (0.20 * cFn1.x + 0.26 * cFn2.x) + cF * (0.05 * cFn1.y + 0.07 * cFn2.y));

	// --- domain warp (octaves faded by footprint) ---
	float cVisW2 = 1.0 - smoothstep(0.15, 0.40, cFw * 9.7);
	float cVisW3 = 1.0 - smoothstep(0.15, 0.40, cFw * 29.0);
	vec3 cW1 = coatNoise3(cP * 3.1, 5.0);
	vec3 cW2 = cVisW2 > 0.0 ? cVisW2 * coatNoise3(cP * 9.7, 6.0) : vec3(0.0);
	vec3 cW3 = cVisW3 > 0.0 ? cVisW3 * coatNoise3(cP * 29.0, 7.0) : vec3(0.0);
	vec3 cX = cP + uCoatWarp * cS * (0.30 * cW1 + 0.12 * cW2 + 0.045 * cW3);
	// small cells (face, lower legs): extra fine warp so the small patches are irregular, not polygons
	float cSmall = 1.0 - smoothstep(0.05, 0.11, cS);
	cX += uCoatWarp * cS * cSmall * (0.10 * cW2 + 0.16 * cW3);

	// --- colours ---
	// low line tone (face, back of the ears): the buff lines are not an even net; along the network
	// they vary in width and in places fade almost into the patches (merging blotches)
	float cLow = (1.0 - smoothstep(0.2, 0.65, cTone)) * (1.0 - smoothstep(0.3, 0.6, cPlain));
	float cBrk = cLow * smoothstep(-0.1, 0.25, 0.7 * cW2.y + 0.3 * cW3.x);
	// line (cream) half-width, varying along the network; plainness shrinks patches to spots
	float cHW = uCoatLine * cS * (0.85 + (0.30 + 0.45 * cLow) * cW2.x) * mix(0.8, 1.0, cTone) + cPlain * cPlain * 0.42 * cS;
	vec3 cLine = mix(uCoatBase, uCoatBaseWarm, clamp(0.30 + 0.45 * cW1.x, 0.0, 1.0));
	// line tone: low tone turns the cream into a light tan (low-contrast tan-brown face, cream-tan muzzle)
	cLine = mix(mix(uCoatPatchA, cLine, 0.42), cLine, cTone);
	// a dark tint also dims the cream a little (dorsal line, ear tips, ossicone tips, eye ring)
	vec3 cDim = cTint < 0.0 ? mix(vec3(1.0), vec3(0.66, 0.57, 0.50), -cTint) * (1.0 - 0.5 * smoothstep(0.5, 1.0, -cTint)) : vec3(1.0);
	cLine *= cDim;
	// warm cream toward the patch edges: dimmed the same way, and gone under a strong dark tint
	// (otherwise a plain, dark-tinted area such as the eyelids shows pale cracks along the cells)
	float cWarmK = 0.55 * (1.0 - smoothstep(0.4, 0.8, -cTint));
	vec3 cTintDark = vec3(0.74, 0.58, 0.52);
	// measured mean of the detailed patch colour (jitter, centres, mottling included)
	vec3 cPatchMean = mix(mix(uCoatPatchA, uCoatPatchB, 0.5), uCoatPatchC, 0.15);
	float cFade = smoothstep(0.55, 1.0, cPlain);  // patches fade into the base
	vec3 cFaded = cLine * vec3(0.92, 0.86, 0.78);

	float cPatVis = smoothstep(1.8, 5.0, cS / cFw) * (1.0 - step(0.5, uCoatLod)); // cells resolvable (px)
	vec3 cAlbedo;
	float cLineCov;
	vec3 cDebug = vec3(0.0);
	{
		// far: area-weighted mean of the pattern; line area fraction fitted to measurements
		float cov = 1.0 - 0.86 * (1.0 - exp(-cHW / (0.105 * cS))) * (1.0 - 0.3 * cLow);
		vec3 pm = cPatchMean;
		pm = cTint < 0.0 ? mix(pm, pm * cTintDark, -cTint) : mix(pm, mix(pm, uCoatBase, 0.45), cTint);
		pm = mix(pm, cFaded, cFade);
		cLineCov = 1.0 - cov;
		cAlbedo = mix(cLine, pm, cov);
	}
	if (cPatVis > 0.0) {
		vec4 cr;
		float opp;
		vec3 act;
		float gradE;
		float cSp = cS * uCoatSpacing;
		vec3 f123 = coatVoronoi(cX, cN, cSp, cr, act, opp, gradE);
		float e = 0.5 * (f123.y - f123.x);                     // ~ distance to the cell border (m)
		float e3 = 0.5 * (f123.z - f123.x);                    // ... to the border with the 3rd point
		// ragged hair edge (combed along the flow); scaled down with small cells (face) so the thin
		// lines between small patches do not break up into speckles
		float fuzz = uCoatEdge * clamp(cS / 0.16, 0.3, 1.0) * (0.65 * cFn1.z + 0.35 * cFn2.z);
		float softFur = 0.0011 + 0.012 * cS * cPlain * cPlain;  // fading spots get softer
		float soft = sqrt(softFur * softFur + 0.49 * cFw * cFw); // fur softness + pixel filter
		// Line half-width is one-sided: inside a cell that is locally narrow (borders with F2 and
		// F3 facing each other: sliver or tiny / newly grown cell) the line is capped so a dark core
		// survives; the neighbour keeps its full width. Gives dark islands in a cream halo instead
		// of cream blobs, and never hairline cracks.
		float wIn = mix(cHW, min(cHW, 0.3 * (e + e3)), 1.0 - smoothstep(-0.5, 0.3, opp));
		// A border with a cell that is still growing in (fine level) starts as a faint hairline
		// crack and widens to a full cream line as the cell matures, like real patches that split.
		// (with wide plainness lines there is nothing to subdivide: plain borders only)
		float opMin = smoothstep(0.1, 0.35, cPlain);
		float m2 = max(opMin, smoothstep(0.1, 0.9, min(act.x, act.y)));
		float m3 = max(opMin, smoothstep(0.1, 0.9, min(act.x, act.z)));
		// fuzz and softness are lengths on the skin: convert to border-field units via |grad e|
		float gE = max(gradE, 0.2);
		float fz = fuzz * gE, sf = soft * gE;
		float w2 = wIn * m2, w3 = wIn * m3;
		float sh2 = 1.0 - smoothstep(w2 - sf, w2 + sf, e + fz);
		float sh3 = 1.0 - smoothstep(w3 - sf, w3 + sf, e3 + fz);
		float lineCov = max(sh2 * min(1.0, 3.0 * m2), sh3 * min(1.0, 3.0 * m3)) * (1.0 - 0.72 * cBrk);
		// patch colour: per-cell hue/value jitter, darker centre, mottling
		vec3 pc = mix(uCoatPatchA, uCoatPatchB, cr.x);
		pc *= 0.84 + 0.32 * cr.y;
		pc *= vec3(1.0 + 0.12 * (cr.z - 0.5), 1.0, 1.0 - 0.16 * (cr.z - 0.5));
		float centre = smoothstep(0.0, 0.30 * cS, e - wIn);
		pc = mix(pc, uCoatPatchC, centre * (0.15 + 0.60 * cr.w));
		pc *= 1.0 + 0.20 * (0.6 * cW2.z + 0.4 * cW3.z) + 0.10 * cW1.y;
		pc = cTint < 0.0 ? mix(pc, pc * cTintDark, -cTint) : mix(pc, mix(pc, uCoatBase, 0.45), cTint);
		pc = mix(pc, cFaded, cFade);
		// cream gets warmer towards the patch edge
		vec3 lc = mix(cLine, uCoatBaseWarm * 0.96 * cDim, cWarmK * smoothstep(0.2 * cHW, cHW, e));
		vec3 detailed = mix(pc, lc, lineCov);

		cAlbedo = mix(cAlbedo, detailed, cPatVis);
		cLineCov = mix(cLineCov, lineCov, cPatVis);
		if (uCoatDebug > 0.5) cDebug = uCoatDebug < 1.5 ? cr.xyz : vec3(e / cS * 4.0, lineCov, 0.0);
	}
	cAlbedo *= 1.0 + 0.05 * cFn1.z + 0.05 * cFn2.y; // hair brightness variation
	// dust: the pale lower legs get greyer / duskier toward the hooves (bind height)
	float cDust = 1.0 - smoothstep(0.10, 0.62, cP0.y);
	cAlbedo *= mix(vec3(1.0), vec3(0.80, 0.765, 0.72), cDust * (0.85 + 0.3 * cW2.y));
	cAlbedo = mix(cAlbedo, uCoatSkin, cBare);
	diffuseColor.rgb *= cAlbedo;
	float cRoughOfs = mix(-0.05, 0.04, cLineCov) + 0.05 * (1.0 - cVisF1) - 0.3 * cBare; // patches a bit glossier; unresolved fur rougher; bare skin moist
`;

  const FRAG_ROUGH = /* glsl */ `
	roughnessFactor = clamp(roughnessFactor + cRoughOfs, 0.05, 1.0);
`;

  // Runs after <normal_fragment_maps>: surface-gradient bump (Mikkelsen 2010) with the
  // per-pixel height derivatives taken from the analytic bind-space gradient (chain rule).
  const FRAG_NORMAL = /* glsl */ `
	{
		float dHx = dot(cGrad, cDx);
		float dHy = dot(cGrad, cDy);
		vec3 R1 = cross(cVy, normal);
		vec3 R2 = cross(normal, cVx);
		float fDet = dot(cVx, R1) * faceDirection;
		if (abs(fDet) > 1e-14) {
			vec3 vGrad = sign(fDet) * (dHx * R1 + dHy * R2);
			normal = normalize(abs(fDet) * normal - vGrad);
		}
	}
`;

  const FRAG_SHEEN = /* glsl */ `
	#ifdef USE_SHEEN
		material.sheenColor = sheenColor * clamp(sqrt(cAlbedo) * 1.15, 0.0, 1.0);
	#endif
`;

  const FRAG_DEBUG = /* glsl */ `
	if (uCoatDebug > 0.5) gl_FragColor = vec4(uCoatDebug > 3.5 ? cAlbedo : uCoatDebug > 2.5 ? normal * 0.5 + 0.5 : cDebug, 1.0);
`;

  function inject(src, anchor, code, before) {
    if (src.indexOf(anchor) < 0) throw new Error('coat.js: shader anchor not found: ' + anchor);
    return src.replace(anchor, before ? code + '\n' + anchor : anchor + '\n' + code);
  }

  /**
   * Create the coat material.
   * @param {object} [opts] { seed (int, default 1) }
   */
  G.createCoatMaterial = function (opts) {
    opts = opts || {};
    const seed = Math.abs(Math.floor(opts.seed === undefined ? 1 : opts.seed)) || 0;
    const rnd = G.util.mulberry32(seed * 7919 + 13);
    const col = G.COAT_COLORS;
    const mat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.8,
      metalness: 0.0,
      sheen: 0.6,
      sheenRoughness: 0.6,
      sheenColor: new THREE.Color(0xffe6c4),
      specularIntensity: 0.25,
      ior: 1.5,
    });
    mat.name = 'giraffeCoat';
    const uniforms = {
      // seed -> domain offset (m); kept moderate so float hashes stay precise
      uCoatOffset: { value: new THREE.Vector3(rnd() * 37 - 18, rnd() * 37 - 18, rnd() * 37 - 18) },
      // coarsest lattice spacing = 8 x 0.235 x spacing (+0.05%): the body's torso cell size (0.235)
      // sits just past an octave boundary, where no fine pass is needed (cheapest).
      uCoatG0: { value: 1.6176 },
      uCoatSpacing: { value: 0.86 }, // calibrated: measured mean patch diameter ~= cell size
      uCoatLine: { value: 0.038 },
      uCoatWarp: { value: 1.0 },
      uCoatNormalK: { value: 1.0 }, // isotropic: any stretch along the (varying) normal creates islands
      uCoatFur: { value: 1.0 },
      uCoatEdge: { value: 0.004 },
      uCoatLod: { value: 0 },
      uCoatWin4: { value: 0 },
      uCoatDebug: { value: 0 },
      uCoatBase: { value: col.base.clone() },
      uCoatBaseWarm: { value: BASE_WARM.clone() },
      uCoatPatchA: { value: col.patch.clone() },
      uCoatPatchB: { value: col.patchDark.clone() },
      uCoatPatchC: { value: PATCH_DEEP.clone() },
      uCoatSkin: { value: SKIN_BARE.clone() },
    };
    mat.userData.coatUniforms = uniforms; // live-tweakable (shared with the compiled program)
    mat.onBeforeCompile = function (shader) {
      Object.assign(shader.uniforms, uniforms);
      let vs = shader.vertexShader, fs = shader.fragmentShader;
      vs = inject(vs, 'void main() {', VERT_PARS, true);
      vs = inject(vs, '#include <begin_vertex>', VERT_MAIN, false);
      fs = inject(fs, 'void main() {', FRAG_PARS, true);
      fs = inject(fs, '#include <color_fragment>', FRAG_PATTERN, false);
      fs = inject(fs, '#include <roughnessmap_fragment>', FRAG_ROUGH, false);
      fs = inject(fs, '#include <normal_fragment_maps>', FRAG_NORMAL, false);
      fs = inject(fs, '#include <lights_physical_fragment>', FRAG_SHEEN, false);
      fs = inject(fs, '#include <dithering_fragment>', FRAG_DEBUG, false);
      shader.vertexShader = vs;
      shader.fragmentShader = fs;
    };
    mat.customProgramCacheKey = function () { return 'giraffe-coat-v4'; };
    return mat;
  };

  /* ---------------------------------------------------------------- */
  /* CPU port of the pattern (see header)                              */
  /* ---------------------------------------------------------------- */
  // The hashes amplify rounding (a 1-ulp change moves a site by up to ~1 cm), so they emulate the
  // shader's float32 arithmetic (Math.fround after every operation, left-to-right dot products).
  const f = Math.fround;
  const fract = (x) => x - Math.floor(x);
  const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const K1 = f(0.1031), K2 = f(0.1030), K3 = f(0.0973), K4 = f(0.1099), KS = f(0.1379), A33 = f(33.33), A31 = f(31.32);
  function hash4(c0, c1, c2, salt) {
    let p0 = fract(f(c0 * K1)), p1 = fract(f(c1 * K2)), p2 = fract(f(c2 * K3)), p3 = fract(f(salt * K4));
    const d = f(f(f(f(p0 * f(p3 + A33)) + f(p1 * f(p2 + A33))) + f(p2 * f(p0 + A33))) + f(p3 * f(p1 + A33)));
    p0 = f(p0 + d); p1 = f(p1 + d); p2 = f(p2 + d); p3 = f(p3 + d);
    return [fract(f(f(p0 + p1) * p2)), fract(f(f(p0 + p2) * p1)), fract(f(f(p1 + p2) * p3)), fract(f(f(p2 + p3) * p0))];
  }
  function hash1(c0, c1, c2, salt) {
    const s = f(salt * KS);
    let p0 = fract(f(f(c0 * K1) + s)), p1 = fract(f(f(c1 * K1) + s)), p2 = fract(f(f(c2 * K1) + s));
    const d = f(f(f(p0 * f(p2 + A31)) + f(p1 * f(p1 + A31))) + f(p2 * f(p0 + A31)));
    p0 = f(p0 + d); p1 = f(p1 + d); p2 = f(p2 + d);
    return fract(f(f(p0 + p1) * p2));
  }
  function hash3(c0, c1, c2) {
    let p0 = fract(f(c0 * K1)), p1 = fract(f(c1 * K2)), p2 = fract(f(c2 * K3));
    const d = f(f(f(p0 * f(p1 + A33)) + f(p1 * f(p0 + A33))) + f(p2 * f(p2 + A33)));
    p0 = f(p0 + d); p1 = f(p1 + d); p2 = f(p2 + d);
    return [fract(f(f(p0 + p1) * p2)), fract(f(f(p0 + p0) * p1)), fract(f(f(p1 + p0) * p0))];
  }
  function noise3(x, y, z, salt) {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    const fx = x - ix, fy = y - iy, fz = z - iz;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
    const bx = ix + salt * 71, by = iy + salt * 113, bz = iz + salt * 37;
    const out = [0, 0, 0];
    for (let dz = 0; dz < 2; dz++) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const w = (dx ? ux : 1 - ux) * (dy ? uy : 1 - uy) * (dz ? uz : 1 - uz);
      const h = hash3(bx + dx, by + dy, bz + dz);
      out[0] += w * h[0]; out[1] += w * h[1]; out[2] += w * h[2];
    }
    return [out[0] * 2 - 1, out[1] * 2 - 1, out[2] * 2 - 1];
  }
  /** coatVoronoi() of the shader (isotropic metric, 3x3x3 fine window). */
  function voronoi(x, n, S, G0) {
    const L = Math.max(Math.log2(G0 / S), 0), nf = Math.floor(L);
    let a = (Math.pow(2, 3 * (L - nf)) - 1) / 7;
    if (a < 0.002) a = 0;
    const sC = nf + 1, sF = nf + 2, kC = nf + 41;
    const Gc = G0 * Math.pow(2, -nf), Gf = 0.5 * Gc, R = 1.5 * Gc;
    const D = [1e9, 1e9, 1e9, 1e9], A = [1, 1, 1, 1], Q = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
    let id1 = [0, 0, 0], sub1 = [0, 0, 0], fine1 = false;
    const ins = (d, ac, P, ID, SUB, FINE) => {
      if (!(d < D[3])) return;
      let k = 3;
      while (k > 0 && d < D[k - 1]) { D[k] = D[k - 1]; A[k] = A[k - 1]; Q[k] = Q[k - 1]; k--; }
      D[k] = d; A[k] = ac; Q[k] = P;
      if (k === 0) { id1 = ID; sub1 = SUB; fine1 = FINE; }
    };
    const dist = (P) => Math.hypot(x[0] - P[0], x[1] - P[1], x[2] - P[2]);
    const cf = [Math.floor(x[0] / Gf), Math.floor(x[1] / Gf), Math.floor(x[2] / Gf)];
    const c0 = [Math.floor(0.5 * cf[0]), Math.floor(0.5 * cf[1]), Math.floor(0.5 * cf[2])];
    const own = new Array(27);
    let k = 0;
    for (let iz = -1; iz <= 1; iz++) for (let iy = -1; iy <= 1; iy++) for (let ix = -1; ix <= 1; ix++) {
      const Cc = [c0[0] + ix, c0[1] + iy, c0[2] + iz];
      const h = hash4(Cc[0], Cc[1], Cc[2], sC);
      const j = [0.08 + 0.84 * h[0], 0.08 + 0.84 * h[1], 0.08 + 0.84 * h[2]];
      const sb = [Math.floor(2 * j[0]), Math.floor(2 * j[1]), Math.floor(2 * j[2])];
      own[k++] = sb[0] + 2 * sb[1] + 4 * sb[2];
      let P = [(Cc[0] + j[0]) * Gc, (Cc[1] + j[1]) * Gc, (Cc[2] + j[2]) * Gc];
      const sub = [2 * Cc[0] + sb[0], 2 * Cc[1] + sb[1], 2 * Cc[2] + sb[2]];
      if (a > 0) {
        const h2 = hash4(sub[0], sub[1], sub[2], sF);
        P = [0, 1, 2].map((i) => P[i] + ((sub[i] + 0.08 + 0.84 * h2[i]) * Gf - P[i]) * a);
      }
      ins(dist(P), 1, P, Cc, sub, false);
    }
    if (a > 0) {
      const band = 0.04;
      for (let iz = 0; iz < 3; iz++) for (let iy = 0; iy < 3; iy++) for (let ix = 0; ix < 3; ix++) {
        const c = [cf[0] - 1 + ix, cf[1] - 1 + iy, cf[2] - 1 + iz];
        const r = band + hash1(c[0], c[1], c[2], sF) * (1 - 2 * band);
        const ac = sstep(r - band, r + band, a);
        if (ac <= 0) continue;
        const Cp = [Math.floor(0.5 * c[0]), Math.floor(0.5 * c[1]), Math.floor(0.5 * c[2])];
        const kk = (Cp[0] - c0[0] + 1) + 3 * (Cp[1] - c0[1] + 1) + 9 * (Cp[2] - c0[2] + 1);
        if (own[kk] === (c[0] - 2 * Cp[0]) + 2 * (c[1] - 2 * Cp[1]) + 4 * (c[2] - 2 * Cp[2])) continue; // coarse-owned
        const h = hash4(c[0], c[1], c[2], sF);
        const P = [(c[0] + 0.08 + 0.84 * h[0]) * Gf, (c[1] + 0.08 + 0.84 * h[1]) * Gf, (c[2] + 0.08 + 0.84 * h[2]) * Gf];
        ins(dist(P) + (1 - ac) * (1 - ac) * R, ac, P, c, c, true);
      }
    }
    let cell;
    if (fine1) cell = hash4(id1[0], id1[1], id1[2], kC + 1);
    else {
      cell = hash4(id1[0], id1[1], id1[2], kC);
      if (a > 0) { const c2 = hash4(sub1[0], sub1[1], sub1[2], kC + 1); cell = cell.map((v, i) => v + (c2[i] - v) * a); }
    }
    const tan = (P) => { const t = [P[0] - Q[0][0], P[1] - Q[0][1], P[2] - Q[0][2]]; const d = t[0] * n[0] + t[1] * n[1] + t[2] * n[2]; return [t[0] - n[0] * d, t[1] - n[1] * d, t[2] - n[2] * d]; };
    const dt = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    const t2 = tan(Q[1]), t3 = tan(Q[2]), t4 = tan(Q[3]);
    const o3 = dt(t2, t3) / Math.sqrt(Math.max(dt(t2, t2) * dt(t3, t3), 1e-12));
    const o4 = dt(t2, t4) / Math.sqrt(Math.max(dt(t2, t2) * dt(t4, t4), 1e-12));
    const w34 = 0.5 - 0.5 * sstep(0, 0.12 * S, D[3] - D[2]);
    const opp = o3 + (o4 - o3) * w34;
    const act = [A[0], A[1], A[2] + (A[3] - A[2]) * w34];
    const proj = (P, d) => { const v = [x[0] - P[0], x[1] - P[1], x[2] - P[2]]; const q = dt(v, n); return [(v[0] - n[0] * q) / d, (v[1] - n[1] * q) / d, (v[2] - n[2] * q) / d]; };
    const v1 = proj(Q[0], Math.max(D[0], 1e-6)), v2 = proj(Q[1], Math.max(D[1], 1e-6));
    const gradE = 0.5 * Math.hypot(v2[0] - v1[0], v2[1] - v1[1], v2[2] - v1[2]);
    return { F: [D[0], D[1], D[2]], cell, act, opp, gradE };
  }
  /** CPU sampler bound to a coat material's uniforms (see header). */
  G.coatSampler = function (material) {
    const U = material && material.userData && material.userData.coatUniforms;
    if (!U) return null;
    return function sample(p, n, coat, footprint) {
      const off = U.uCoatOffset.value, warp = U.uCoatWarp.value;
      const cS = coat[0] > 0.001 ? Math.min(1, Math.max(0.03, coat[0])) : 0.2;
      const plain = Math.min(1, Math.max(0, coat[1])), tone = coat.length > 3 ? Math.min(1, Math.max(0, coat[3])) : 1;
      const P = [p[0] + off.x, p[1] + off.y, p[2] + off.z];
      const W1 = noise3(P[0] * 3.1, P[1] * 3.1, P[2] * 3.1, 5);
      const fw = footprint || 0;  // pixel footprint (m): fades the fine warp octaves like the shader
      const W2 = noise3(P[0] * 9.7, P[1] * 9.7, P[2] * 9.7, 6).map((v) => v * (1 - sstep(0.15, 0.40, fw * 9.7)));
      const W3 = noise3(P[0] * 29, P[1] * 29, P[2] * 29, 7).map((v) => v * (1 - sstep(0.15, 0.40, fw * 29)));
      const small = 1 - sstep(0.05, 0.11, cS);
      const X = [0, 1, 2].map((i) => P[i] + warp * cS * (0.30 * W1[i] + 0.12 * W2[i] + 0.045 * W3[i]) + warp * cS * small * (0.10 * W2[i] + 0.16 * W3[i]));
      const low = (1 - sstep(0.2, 0.65, tone)) * (1 - sstep(0.3, 0.6, plain));
      const brk = low * sstep(-0.1, 0.25, 0.7 * W2[1] + 0.3 * W3[0]);
      const hw = U.uCoatLine.value * cS * (0.85 + (0.30 + 0.45 * low) * W2[0]) * (0.8 + 0.2 * tone) + plain * plain * 0.42 * cS;
      const V = voronoi(X, n, cS * U.uCoatSpacing.value, U.uCoatG0.value);
      const e = 0.5 * (V.F[1] - V.F[0]), e3 = 0.5 * (V.F[2] - V.F[0]);
      const softFur = 0.0011 + 0.012 * cS * plain * plain;
      const soft = Math.sqrt(softFur * softFur + 0.49 * fw * fw);
      const wIn = hw + (Math.min(hw, 0.3 * (e + e3)) - hw) * (1 - sstep(-0.5, 0.3, V.opp));
      const opMin = sstep(0.1, 0.35, plain);
      const m2 = Math.max(opMin, sstep(0.1, 0.9, Math.min(V.act[0], V.act[1])));
      const m3 = Math.max(opMin, sstep(0.1, 0.9, Math.min(V.act[0], V.act[2])));
      const sf = soft * Math.max(V.gradE, 0.2);
      const w2 = wIn * m2, w3 = wIn * m3;
      const sh2 = 1 - sstep(w2 - sf, w2 + sf, e), sh3 = 1 - sstep(w3 - sf, w3 + sf, e3);
      const line = Math.max(sh2 * Math.min(1, 3 * m2), sh3 * Math.min(1, 3 * m3)) * (1 - 0.72 * brk);
      return { line, e, cell: V.cell };
    };
  };
})();
