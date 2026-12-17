# Procedural Giraffe

A realistic adult giraffe walking a loop through an East African savanna in late-afternoon sun. It is modelled, rigged, textured and animated entirely in code with three.js. The page loads no model or texture files, and there is nothing to install or build.

![A reticulated giraffe walking through dry savanna grass past an acacia and a termite mound, under fair-weather cumulus](docs/images/hero.jpg)

## Background

This project started as an experiment. I wanted to see what Claude Opus 5.5 could do inside the Claude Code harness, and to compare the result with the attempts shown on [GiraffeBench](https://giraffebench.net/de.html). The prompt was:

> Build a realistic, walking giraffe in Three.js. It must run by opening index.html directly, with no server or build step. Aim for 2 hours; you'll be stopped at 3.

After that first run hit my token limit, the model got extra time to polish and test its work, and used that to rework the head. The total run time stayed below the 3 hour limit set by the giraffebench website. 

## Highlights

- **Fully procedural.** About 7,500 lines of plain JavaScript, and three.js is the only dependency. The mesh, the rig, the coat, hair, eyes, terrain, vegetation and clouds are all built from code when the page loads. Every texture is painted onto a canvas or a data array at that point too. The page loads nothing besides its scripts.
- **Skinned body lofted from anatomical profiles.** The trunk, neck and head are a single loft of rings swept between a dorsal and a ventral side-profile rail. The legs, tail, ears and ossicones are separate lofts. The body is skinned to a 48-bone rig, and four small extra bones drive the eyelids.
- **Reticulated coat shader.** The coat is a domain-warped 3D Voronoi pattern, evaluated per pixel from the bind-pose position, so the patches stay attached to the skin as it deforms. A per-vertex attribute varies patch size, plainness, tint and line tone across the body. Anisotropic fur noise bends the shading normal along the direction the hair grows.
- **Sculpted head.** It has orbits and brows, cheeks, jowls and a squarish upper lip. The upper lip overhangs a separate, rounded lower lip with a real mouth line between them. There are slit nostrils with raised rims, skin-covered ossicones topped with black hair tufts, cupped ears, and eyes with skinned lids and lashes that blink.
- **Gait based on field data.** The walk is lateral-sequence (LH → LF → RH → RF). Cadence, duty factor and stride length follow measurements of walking giraffes. Hooves land heel first and stay locked to the ground, and the neck pumps twice per stride.
- **Idle behaviour.** At speed 0 the giraffe comes to a stop, with a small corrective step for any hoof left out of place. Then it chews the cud, flicks and swivels its ears, blinks, looks around, breathes and swishes its tail.
- **Savanna environment.** The sky is an analytic daylight model with dust haze near the horizon. Ray-marched cumulus and a thin cirrus layer drift with the wind. The scene also has grass that moves in the wind, acacias, shrubs, rocks, termite mounds, a worn trail, and distant hills with aerial perspective. Lighting uses image-based lighting and soft shadows.
- **Runs from `file://`.** You can double-click `index.html` to open it.

## Running it

**Directly:** open `index.html` in a browser (double-clicking works). three.js r160 and its addons come from `cdn.jsdelivr.net` through an import map, so the first visit needs an internet connection. Browsers usually cache the files after that. The six files in `js/` are classic scripts, which load from `file://` without trouble (local ES modules would not).

**From a local server or a static host:**

```sh
python3 -m http.server 8000
# then open http://localhost:8000/
```

Everything is static and every path is relative, so the folder can be published unchanged with GitHub Pages or any other static host.

**Browser requirements:** a current Chrome, Edge, Firefox or Safari with hardware-accelerated graphics and import-map support. **WebGL2 is required**, because three.js r160 reads the skinning bone matrices from a texture and the clouds use a 3D texture. If WebGL2 is missing, or WebGL can't start at all, the page shows an explanation instead of an empty canvas. In Chrome, turn on *Settings → System → Use graphics acceleration when available*, relaunch, and check that `chrome://gpu` reports WebGL as hardware accelerated.

If jsDelivr can't be reached, the page says so. If the download is only slow, a hint appears after 12 seconds. After the scripts load, the whole scene is built in one go while the loading screen shows "Building giraffe…".

## Controls

### Panel

| Control | Range | Default | Effect |
|---|---|---|---|
| **Speed** | 0 – 2.2 m/s | 1.1 m/s | Target walking speed. The giraffe speeds up and slows down smoothly. At 0 it comes to a stop and stands, and the label reads "standing". |
| **Sun** | 4° – 70° | 24° | Sun elevation. The sky, sun colour and intensity, haze, exposure, image-based lighting and baked shadows all follow it. |
| **Time scale** | 0.1× – 1.5× | 1× | Slows down or speeds up the whole simulation: gait, wind and clouds. |

| Button | Effect |
|---|---|
| **Follow** | On by default. The camera moves along with the giraffe and you can still orbit around it. |
| **Pause / Play** | Freezes or resumes the simulation. The camera stays free. |
| **Bones** | Draws the skeleton on top of a semi-transparent body. |
| **Side · Front · Low · Head · Legs** | Camera presets placed relative to the giraffe's current heading, always on its sunlit side. Each one also turns Follow back on. |

### Mouse

Drag to orbit, scroll to zoom (2.5–90 m from the orbit centre), right-drag to pan. The camera never goes below the ground.

### Keyboard

| Key | Action |
|---|---|
| <kbd>Space</kbd> | Pause / play |
| <kbd>1</kbd> – <kbd>5</kbd> (top row or numpad) | Side, Front, Low, Head, Legs camera |
| <kbd>F</kbd> | Follow on / off |
| <kbd>B</kbd> | Bones overlay |
| <kbd>H</kbd> | Hide / show the panel |

Shortcuts go by physical key position, so they work on any keyboard layout. They are ignored while Cmd, Ctrl or Alt is held.

## URL parameters

Example: `index.html?view=head&speed=0&sun=12`

| Parameter | Values | Effect |
|---|---|---|
| `view` | `side` `front` `low` `rear` `head` `legs` `far` | Starting camera preset (default `side`; unknown names also give `side`). `rear` and `far` have no button or key and are only available here. |
| `speed` | 0 – 2.2 | Starting target speed in m/s. Sets the slider, so the value is clamped to its range and rounded to its 0.05 steps. |
| `sun` | 4 – 70 | Starting sun elevation in degrees. Clamped and rounded by the slider like `speed`. |
| `t` | 0 – 600 | Runs this many seconds of simulation before the first frame (in one go, at load). Values outside the range are clamped and invalid values count as 0. |
| `pause` | `1` | Start paused. |
| `ui` | `0` | Start with the panel hidden (<kbd>H</kbd> brings it back). |
| `bones` | `1` | Start with the bones overlay on. |
| `dpr` | 0.5 – 4 | Fixes the renderer's pixel ratio and turns adaptive resolution off. Values outside the range are clamped and invalid values give 1. |

### For screenshots and benchmarking

These modes are meant for headless browser scripts. They write their results as attributes on `<body>`.

| Parameter | Effect |
|---|---|
| `frames=N` | Renders N frames and stops. With `capture=1`, the last frame is stored as a PNG data URL in `data-capture`, and its render statistics go into `data-stats`: draw calls, triangles, and `ms`, the CPU time of the last `render()` call (not GPU time; use `bench` for that). |
| `strip=N` | Renders N frames (default 8) into one contact sheet in `data-capture` (no `capture=1` needed), labelled with time and stride phase like the walk-cycle image below. Options: `sdt` (seconds between frames, default 0.2), `cols` (default 4), `scale` (frame scale, default 0.5), `fixed=1` (keep the camera still instead of re-applying `view` to every frame). |
| `bench=N` | Times N fully synchronised frames per camera view (default 60), after a 5-frame warm-up. Reading back one pixel forces the GPU to finish each frame. `views` chooses the views (default `side,front,far,legs`). The GL renderer, the canvas size and the ms per frame for each view are written to `data-stats` and the page title. |

## Gallery

**Camera presets.** Top row: `low` and `front`. Bottom row: `head` and `far` (`far` is only available as a URL parameter):

![Four camera views of the walking giraffe: low, front, head and far](docs/images/camera-views.jpg)

**Walk cycle.** Eight frames 0.3 s apart at 1.1 m/s, sampling one full stride (about 2.2 s). Each label shows the simulation time `t` and the stride phase `ph` (0 = left hind touchdown). The same labels come out of `index.html?strip=8&sdt=0.3&t=8`:

![Eight frames of the walk cycle, labelled with time and stride phase](docs/images/walk-cycle.jpg)

**Head close-ups.** Rendered against a plain backdrop: the three-quarter head, the eye with its lids and lashes, the ossicone bases and the muzzle from the front:

![Close-ups of the head: three-quarter view, eye, ossicone bases and muzzle](docs/images/head-closeups.jpg)

## How it works

### Modules

`index.html` imports three.js, `OrbitControls` and the `Sky` addon as ES modules. It then loads the six classic scripts in order and calls `G.main()`. The scripts share a single global namespace, `window.G`.

| File | Responsibility | Key techniques |
|---|---|---|
| `index.html` | Page, control panel, loader | Import map for three.js r160 and addons, sequential script loading, progress bar, error reporting (CDN failure, script errors) |
| `js/common.js` | Shared foundation | Math helpers, seeded PRNG (mulberry32), value noise and fBm. Also the one terrain-height function used everywhere, a closed walking loop of about 200 m with arc-length lookup, and the bone table with `G.buildRig()` |
| `js/coat.js` | Coat material | `MeshPhysicalMaterial` patched through `onBeforeCompile`: nested, domain-warped 3D Voronoi, fur normals from surface gradients, anti-aliasing by pixel footprint. Includes a CPU port of the pattern |
| `js/body.js` | The giraffe | Skinned lofts, head sculpt field, skin weights, the per-vertex coat attribute, cloven hooves, eyes with skinned lids, hair cards and strands, decals |
| `js/gait.js` | All motion | Footfall state machine, analytic leg IK, joint-space swing, pure-pursuit steering, neck and head, idle behaviour, tail dynamics |
| `js/environment.js` | The savanna | Sky and clouds, sun and fill light, image-based lighting, shadows, terrain, grass, trees, shrubs, rocks and termite mounds, aerial perspective |
| `js/main.js` | The app | Renderer, camera presets, controls, panel and keys, URL parameters, adaptive resolution, main loop, capture and benchmark modes |

### Conventions

- Units are metres. **+Y is up, +Z is forward** (the giraffe faces +Z in its bind pose) and **+X is the giraffe's left**. In bind space the ground is at y = 0 (the terrain itself rolls gently, and the giraffe follows it).
- The bind pose is the giraffe standing at the world origin. Every bone has an identity rest rotation, so the rest pose is pure translation. Each bone sits at a joint, and its segment runs to its child.
- The giraffe is about 4.46 m tall at the ossicone tips and 2.97 m at the withers.
- Every simulation step starts from the rest pose (`G.resetRig`), and `gait.js` then writes all the bone rotations and the root bone's offset.

### The rig

48 bones. Left-side bones end in `_L` (at +X) and are mirrored as `_R`:

```
root
└─ hips ─┬─ spine ─ chest ─┬─ neck1 ─ neck2 ─ neck3 ─ neck4 ─ head ─┬─ headTip
         │                 │                                        ├─ jaw ─ jawTip
         │                 │                                        └─ ear ─ earTip              (×2)
         │                 └─ scapula ─ humerus ─ radius ─ metacarpus ─ pastern ─ hoof ─ toe   (×2)
         ├─ femur ─ tibia ─ metatarsus ─ hpastern ─ hhoof ─ htoe                               (×2)
         └─ tail1 ─ tail2 ─ tail3 ─ tail4 ─ tail5 ─ tailTip
```

Each bone sits at a joint and is named after the segment that runs from it. In the front leg: `scapula` (top of the shoulder blade), `humerus` (shoulder joint), `radius` (elbow), `metacarpus` (carpus, the "front knee"), `pastern` (fetlock), `hoof` (coffin joint), `toe` (toe tip on the ground). In the hind leg: `femur` (hip joint), `tibia` (stifle), `metatarsus` (hock), `hpastern` (hind fetlock), `hhoof` (hind coffin joint), `htoe` (toe tip). Four more bones (`lidUp_L`, `lidLo_L`, `lidUp_R`, `lidLo_R`) sit in the eye groups under the head bone and drive the eyelids through their own small skeleton.

### The body (`body.js`)

- **Main loft:** rings run from the rump through the trunk and neck to the muzzle, swept between a dorsal and a ventral profile rail. Each ring's plane always contains the left-right axis and the rail-to-rail segment, and the keyframes are laid out so that neighbouring rings never intersect. Where the body bends into the neck and the neck into the head, the rings fan out around the inner side of the bend. The cross-section is a superellipse with separate upper and lower exponents, a vertical warp, ridge and keel narrowing, and Gaussian side bulges. Keyframes are interpolated with centripetal Catmull–Rom splines (points) and Fritsch–Carlson monotone cubics (scalars).
- **Head:** from mid-face forward, each ring's outline is a smooth union of two sections: an upper section (face and upper lip) and a lower one (lower jaw and chin). In front of the mouth corner the blend between them is tiny, so the upper lip overhangs the lower lip and a real concave mouth line forms. A sculpt layer then adds orbits, brows, cheeks, mandible border, jowls, throatlatch notch and nostril slits. Trunk and neck rings have 64 vertices, and from the upper neck on they have 96. Head vertices are spaced by arc length, with extra density along the mouth line and around the nostrils.
- **Appendages:** legs are lofted along the soft-tissue centre line of each leg with four-extent cross-sections, starting deep inside the trunk. There is a separate tail loft, and the ears are cupped. The ossicones are grafted onto the skull: their base rings follow the skull surface by ray casts, so each base flares out into a smooth fillet. The cloven hooves use vertex colours.
- **Eyes:** an eyeball with a painted iris, lid shells drawn with the coat material (so the lid hair continues the face), a thin bare-skin rim, and about 45 lashes per upper lid in small clumps.
- **Hair and decals:** the mane and the tail tuft are alpha-tested hair cards, and the tail tuft also has loose strands. Each ossicone tuft is a thin hair shell over the knob with strands standing out of it, and a short pale fringe lines the inner rims of the ears. All strands are thin tapered ribbons. Soft dark decals shade the nostril slits and the lip crease.
- **Skin weights** come from each vertex's position along its loft and blend smoothly across every joint. Where meshes overlap (leg and tail roots inside the trunk), both use the same weight function, so they deform identically and no gaps open.

### The coat

Every coat-covered vertex carries `coat = (cellSize, plainness, tint, lineTone)`. `body.js` computes it with one global function of bind position, so the pattern stays continuous where separate meshes meet:

| Component | Meaning | On the body |
|---|---|---|
| `cellSize` | Typical patch diameter (m) | About 0.235 on the trunk, shrinking along the neck to about 0.12. 4–7 cm on the head. On the legs it shrinks to about 7 cm toward the hooves |
| `plainness` | 0 = full pattern, 1 = plain cream | Rises down the lower legs to a dusty off-white. Also used for the paler belly midline, cheeks and jaw, and the cream-tan muzzle |
| `tint` | −1 darker/redder … +1 paler | Darker top line, paler lower flanks and legs. **Below −1 = bare dark skin** (eyelid margins, mouth crease) |
| `lineTone` | 1 = cream lines, 0 = light-tan lines | Low on the face, which gives its low-contrast tan-brown look |

The fragment shader in `coat.js` takes the **bind-pose position**: the raw `position` attribute, before skinning, offset by a seed. It then:

1. **Warps** the domain with up to three octaves of value noise, scaled by the cell size.
2. Evaluates a **nested two-level weighted Voronoi** whose lattice spacing follows the cell size. As cells shrink, extra fine-level sites fade in one by one while the inherited coarse sites glide to their fine positions. The cell structure therefore stays continuous over any smoothly varying cell size, with no seams. Only a 3×3×3 window of fine cells is ever needed.
3. Draws the **cream lines** from the F2 − F1 border distance. Their width varies along the network. Narrow sliver cells keep a dark core, and newly split cells start as a hairline crack.
4. Colours the **patches** with per-cell hue and value jitter, darker centres, mottling and the tint.
5. Adds **fur**: two octaves of anisotropic value noise along an approximate hair-flow field (backward on the trunk, down the legs, muzzle to poll on the face). This bends the normal through surface-gradient bump mapping driven by the analytic bind-space gradient, so it needs no tangents and works on skinned meshes. The same noise roughens the patch edges and tints the sheen.
6. **Anti-aliases** by fading every feature with the pixel footprint. Cells smaller than a few pixels turn into the area-weighted mean colour of the pattern.

All shader hashes use floats only. The mane cards use a CPU port of the same pattern (`G.coatSampler`), so the mane is coloured like the coat beneath it. `G.createGiraffe({ seed })` shifts the pattern domain to give a different individual; the page uses the default seed.

### The gait (`gait.js`)

`gait.js` owns all motion. `update(dt)` clamps the time step to 0.25 s and sub-steps it at 1/30 s or less, so irregular frame rates produce the same motion.

1. **Speed:** a critically damped filter moves toward the slider value in roughly 1.5 s ramps, with acceleration capped at 0.9 m/s².
2. **Steering:** pure pursuit on the closed path with a 6 m look-ahead, yaw rate limited to 0.35 rad/s.
3. **Footfalls:** a global stride phase drives a lateral-sequence walk. Each fore hoof lands 0.14 of a stride after the hind hoof on the same side. Walking giraffes keep a slow, nearly constant cadence and lengthen their stride with speed. Above about 1.1 m/s, a 1.6 m maximum stance sweep limits the stride length, and the cadence rises instead:

   | Speed (m/s) | 0.5 | 1.1 | 1.2 | 2.0 | 2.2 |
   |---|---|---|---|---|---|
   | Stride duration (s) | 2.37 | 2.22 | 2.09 | 1.36 | 1.26 |
   | Duty factor | 0.68 | 0.64 | 0.64 | 0.59 | 0.58 |
   | Stride length (m) | 1.18 | 2.45 | 2.51 | 2.71 | 2.77 |

   The formulas are stride frequency *f* (Hz) = max(0.40 + 0.045·*v*, *v*·duty / 1.6 m) and duty = 0.71 − 0.06·*v* (clamped to 0.57–0.70), with *v* in m/s.
4. **Stance:** planted hooves are locked in world space on the terrain. They are solved with an analytic swing-plane IK: shoulder to fetlock in front, hip to fetlock behind, each with a virtual segment that depends on the carpus or hock angle. Hooves land **heel first**, pitched 6–9° toe-up, and roll flat over the first 8 % of the stance without the toe moving. From about 75 % of the stance the heel rises and the hoof breaks over the toe.
5. **Swing:** swinging legs are animated in joint space. Each joint blends from its lift-off angle and velocity to the IK solution at the predicted touchdown, with flexion profiles for carpus and elbow, hock and stifle, fetlock and coffin joint. Touchdown spots are predicted for mid-stance, so the hooves stay under the body on curves and while speeding up or stopping. A clearance pass with a critically damped gain stops hooves from scuffing the ground. The fore hoof clears about 0.2 m at 1.1 m/s.
6. **Trunk, neck and head:** the trunk bobs twice per stride, sways toward the supporting side once per stride, follows the terrain, and breathes. The neck pumps twice per stride: it is most extended early in the fore stance and most flexed at fore mid-stance. The head is mostly gaze-stabilised and looks ahead into turns.
7. **Idle behaviour:** when standing, the giraffe shifts its weight, looks around, and lets its head drift slightly between turns. It chews in rumination bouts, swinging the jaw sideways with at most about 3° of gape. It also swivels and flicks its ears, blinks (sometimes twice in a row) and swishes its tail. A damped pendulum driven by hip acceleration keeps the tail moving at all times. When it stops, any hoof left more than 12 cm from its resting spot takes a small corrective step.

`gait.js` allocates nothing per frame, keeps every phase wrapped, and resets itself if a non-finite value ever turns up. That makes it safe to leave running for hours.

### The environment (`environment.js`)

- **Sky:** the three.js `Sky` addon (Preetham analytic daylight), with two warm dust-haze bands near the horizon. The same sky plus a ground disc is PMREM-filtered into `scene.environment` for image-based lighting. Exposure adapts to the sun's brightness.
- **Clouds:** fair-weather cumulus with a flat base at 1.5 km, ray-marched inside the sky shader. A baked distance map lets the march skip quickly through clear air, and an inverted-Worley "billow" volume erodes the cloud shapes. Lighting uses sun-ward light samples, a two-lobe Henyey–Greenstein phase function, and sky and ground fill. A thin fibrous cirrus layer sits at 9 km. Both layers drift with the wind and stay stable over any run time, and the cumulus also shade the distant ground and vegetation.
- **Ground and vegetation:** the terrain is gentle near the walking loop and rises into hills beyond about 100 m. There is a worn trail along the path, plus a patchwork of bleached, dense and bushy stretches that the grass and shrubs follow. Grass tufts are instanced in culling cells and move with the wind. Acacias and bushes near the path are built from tubes and leaf cards, with cheaper levels of detail further out across the far hills. The scene also has rocks and termite mounds. Distant geometry blends into the horizon colour through aerial perspective, computed with a CPU port of the sky shader before tone mapping.
- **Shadows:** a 4096² PCF-soft shadow map covers a ±14 m box that follows the giraffe, snapped to texels so the edges don't shimmer. Beyond that box, terrain and grass use a baked canopy-shadow texture that is re-baked when the sun moves.

### Exploring from the console

`G.app` exposes `renderer`, `scene`, `camera`, `controls`, `giraffe`, `gait`, `env`, `setView` and `toggleBones`. For example:

```js
G.app.env.setSunAzimuth(120);                 // move the sun around (0 = +Z, 90 = +X)
G.app.gait.onEvent = (leg, kind, t) => console.log(leg, kind, t.toFixed(2)); // footfall events
G.app.giraffe.materials.coat.userData.coatUniforms.uCoatDebug.value = 1;     // coat debug: 1 cells, 2 border field, 3 normal, 4 albedo
```

## Performance

- **Geometry:** the giraffe is about 99k triangles, of which the skin is about 80k (the head uses denser rings). The whole scene is about 560–630k triangles per view in about 31 draw calls.
- **Frame time:** on an Apple M3 Pro at device pixel ratio 2 (a 2880 × 1626 canvas), a frame takes about 12–14 ms:

  | View | Side | Front | Far | Legs | Head |
  |---|---|---|---|---|---|
  | ms / frame | 13.0 | 14.0 | 11.8 | 13.0 | 12.6 |

  To measure the same views on your own hardware, open `index.html?bench=60&views=side,front,far,legs,head` and read the page title (see [For screenshots and benchmarking](#for-screenshots-and-benchmarking)).
- **Adaptive resolution:** the pixel ratio starts at min(devicePixelRatio, 2). After a 3 s warm-up, the renderer collects 90 frame intervals at a time (about 1.5 s at 60 fps), ignoring hidden tabs and stalls. If the median interval is above 22 ms (below about 45 fps), it tries a pixel ratio 0.25 lower, never going below 1. It keeps the lower ratio only if the (trimmed mean) frame interval of the next batch is at least 7 % shorter, and may then step down again. If it isn't, the frame rate is taken to be limited by the display or a power-saving mode rather than the GPU, so it restores the previous ratio and stops adapting. Moving the window to another display or changing the page zoom starts the process again at the new ceiling. `?dpr=` turns all of this off.
- **Lighting updates:** the image-based lighting and baked shadows refresh at most 4 times per second while the sun is moving. If the WebGL context is lost and restored, both are rebuilt.

## References

Gait data:

- Basu, C., Wilson, A. M. & Hutchinson, J. R. (2019). The locomotor kinematics and ground reaction forces of walking giraffes. *Journal of Experimental Biology* 222, jeb159277. [doi:10.1242/jeb.159277](https://doi.org/10.1242/jeb.159277)
- Bernstein-Kurtycz, L. M., Dunham, N. T., Evenhuis, J., Brown, M. B., Muneza, A. B., Fennessy, J., Dennis, P. M. & Lukas, K. E. (2023). Evaluating the effects of giraffe skin disease and wire snare wounds on the gaits of free-ranging Nubian giraffe. *Scientific Reports* 13, 1959. [doi:10.1038/s41598-023-28677-y](https://doi.org/10.1038/s41598-023-28677-y)
- Muirhead, S. F., Olds, J., Chinnadurai, S. K. & Schleining, J. (2024). Biomechanical variables of the foot in sound reticulated giraffes (*Giraffa camelopardalis reticulata*) in human care. *Journal of Zoo and Wildlife Medicine* 55(3), 673–679. [doi:10.1638/2020-0055](https://doi.org/10.1638/2020-0055) (heel-first foot strike)

The cadence, duty factor, stride length and limb phase follow Basu et al. (2019) and Bernstein-Kurtycz et al. (2023). The heel-first touchdown follows Muirhead et al. (2024).

## Credits

- [three.js](https://threejs.org/) r160 (MIT License), loaded from jsDelivr, together with its `OrbitControls` and `Sky` example addons. The `Sky` addon implements the Preetham, Shirley & Smits (1999) analytic daylight model.
- "Hash without Sine" by Dave Hoskins: the float-only hashes in the coat shader.
- Surface-gradient bump mapping after M. Mikkelsen (2010), *Bump Mapping Unparametrized Surfaces on the GPU*: the fur normals.
- Other techniques used: Fritsch–Carlson monotone cubic interpolation and centripetal Catmull–Rom splines for the body profiles, Worley (cellular) noise for the cloud billows, and the Henyey–Greenstein phase function for cloud lighting.

## License

Released under the [MIT License](LICENSE). three.js is also MIT-licensed and is loaded from its CDN, not bundled.

## Project structure

```
.
├── index.html            page, control panel, import map, script loader
├── js/
│   ├── common.js         math helpers, terrain, walking path, rig definition
│   ├── coat.js           procedural reticulated coat material
│   ├── body.js           lofted, skinned giraffe: body, head, eyes, hair, hooves
│   ├── gait.js           walk, steering, IK, idle behaviour
│   ├── environment.js    sky, clouds, lighting, terrain, vegetation, props
│   └── main.js           renderer, camera, controls, URL parameters, main loop
├── docs/
│   └── images/
│       ├── hero.jpg
│       ├── camera-views.jpg
│       ├── walk-cycle.jpg
│       └── head-closeups.jpg
├── .gitignore
├── LICENSE
└── README.md
```
