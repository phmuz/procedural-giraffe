/* main.js — renderer, camera, controls, UI and the main loop. */
(function () {
  'use strict';
  const G = window.G;

  G.main = function () {
    const THREE = window.THREE;
    const U = G.util;
    const $ = (id) => document.getElementById(id);

    /* ---------------- renderer / scene / camera ---------------- */
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch (err) {
      G.fatal('This browser could not start WebGL, so the 3D scene cannot be drawn.\n\n' +
        'In Chrome: Settings → System → turn on "Use graphics acceleration when available", relaunch, ' +
        'and check chrome://gpu shows WebGL as "Hardware accelerated".\nSafari and Firefox also work.');
      return;
    }
    if (!renderer.capabilities.isWebGL2) {
      // three r160's skinning needs WebGL2 (bone texture via texelFetch); without it the giraffe is invisible.
      renderer.dispose();
      G.fatal('This page needs WebGL2, which this browser did not provide.\n\n' +
        'Use a current Chrome, Edge, Firefox or Safari (16.4+) with graphics acceleration turned on.');
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.55; // environment.js may override for its sky
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    document.body.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, window.innerWidth / window.innerHeight, 0.1, 5000);

    const env = G.createEnvironment(scene, renderer);
    const giraffe = G.createGiraffe();
    scene.add(giraffe.group);
    const gait = G.createGait(giraffe);

    const speedEl = $('speed'), sunEl = $('sun'), tsEl = $('timescale');
    gait.targetSpeed = parseFloat(speedEl.value);
    gait.update(1 / 60, 0); // place the giraffe on the path
    giraffe.group.updateMatrixWorld(true);

    /* ---------------- camera rig ---------------- */
    const controls = new G.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 2.5;
    controls.maxDistance = 90;
    controls.maxPolarAngle = Math.PI * 0.53;
    controls.zoomSpeed = 0.8;

    const focus = new THREE.Vector3();
    const prevFocus = new THREE.Vector3();
    const fwd = new THREE.Vector3();
    const side = new THREE.Vector3();
    const tmp = new THREE.Vector3();

    function computeFocus(out) {
      // Track the trunk, not a bobbing bone, so the camera stays calm.
      out.copy(giraffe.group.position);
      out.y += 2.35;
      return out;
    }
    function headingVectors() {
      fwd.set(0, 0, 1).applyQuaternion(giraffe.group.quaternion);
      fwd.y = 0;
      fwd.normalize();
      side.set(fwd.z, 0, -fwd.x); // giraffe's left
      // Prefer the side the sun shines on, so we see the lit flank.
      if (env && env.sun) {
        tmp.copy(env.sun.position).sub(env.sun.target.position);
        if (tmp.x * side.x + tmp.z * side.z < 0) side.multiplyScalar(-1);
      }
    }
    // Camera presets: offset = side*a + fwd*b + up*c from the focus; target offset likewise.
    const VIEWS = {
      side: { off: [11.5, 3.0, 0.4], tgt: [0, 0, 0] },
      front: { off: [4.5, 8.5, 0.6], tgt: [0, 0, 0] },
      low: { off: [5.0, 4.5, -1.55], tgt: [0, 0, 0.6] },
      rear: { off: [4.0, -8.5, 0.8], tgt: [0, 0, 0] },
      head: { off: [2.9, 3.3, 1.85], tgt: [0, 1.7, 1.8] },
      legs: { off: [5.2, 0.6, -1.3], tgt: [0, 0.1, -1.4] },
      far: { off: [26, 10, 4], tgt: [0, 0, 0] },
    };
    function setView(kind) {
      const v = Object.prototype.hasOwnProperty.call(VIEWS, kind) ? VIEWS[kind] : VIEWS.side;
      computeFocus(focus);
      headingVectors();
      controls.target.copy(focus).addScaledVector(side, v.tgt[0]).addScaledVector(fwd, v.tgt[1]);
      controls.target.y += v.tgt[2];
      camera.position.copy(focus).addScaledVector(side, v.off[0]).addScaledVector(fwd, v.off[1]);
      camera.position.y += v.off[2];
      prevFocus.copy(focus);
      controls.update();
    }

    // URL parameters (handy for screenshots): ?view=side|front|low|rear|head|legs|far
    // &speed=1.2 &sun=24 &t=12 (pre-simulate seconds) &pause=1 &ui=0
    const params = new URLSearchParams(window.location.search);
    if (params.has('speed')) { speedEl.value = params.get('speed'); gait.targetSpeed = parseFloat(speedEl.value); }
    if (params.has('sun')) sunEl.value = params.get('sun');
    // ?t= is clamped to 0..600 s (pre-simulation runs synchronously at load); junk values mean 0.
    const tParam = parseFloat(params.get('t'));
    const t0 = Number.isFinite(tParam) ? U.clamp(tParam, 0, 600) : 0;
    {
      const steps = Math.round(t0 * 60);
      for (let i = 1; i <= steps; i++) gait.update(1 / 60, i / 60);
    }
    setView(params.get('view') || 'side');

    /* ---------------- helpers ---------------- */
    let skeletonHelper = null;
    function toggleBones() {
      if (!skeletonHelper) {
        skeletonHelper = new THREE.SkeletonHelper(giraffe.group);
        skeletonHelper.material.depthTest = false;
        skeletonHelper.material.transparent = true;
        skeletonHelper.material.opacity = 0.9;
        skeletonHelper.renderOrder = 999;
        skeletonHelper.visible = false;
        scene.add(skeletonHelper);
      }
      skeletonHelper.visible = !skeletonHelper.visible;
      // Ghost the body while the bones show; restore each material's own settings afterwards
      // (decals, lashes and hair cards are transparent / no-depth-write by design).
      const seen = new Set();
      giraffe.group.traverse((o) => {
        if (!o.material) return;
        for (const mat of Array.isArray(o.material) ? o.material : [o.material]) {
          if (seen.has(mat)) continue;
          seen.add(mat);
          if (!mat.userData.ghostSaved) mat.userData.ghostSaved = { transparent: mat.transparent, opacity: mat.opacity, depthWrite: mat.depthWrite };
          const o0 = mat.userData.ghostSaved;
          mat.transparent = skeletonHelper.visible ? true : o0.transparent;
          mat.opacity = skeletonHelper.visible ? 0.35 * o0.opacity : o0.opacity;
          mat.depthWrite = skeletonHelper.visible ? false : o0.depthWrite;
          mat.needsUpdate = true;
        }
      });
      $('bones').classList.toggle('on', skeletonHelper.visible);
    }

    /* ---------------- UI ---------------- */
    let follow = true, paused = false, timeScale = parseFloat(tsEl.value);
    const fmt = {
      speed: (v) => (v < 0.02 ? 'standing' : v.toFixed(2) + ' m/s'),
      sun: (v) => v + '°',
      ts: (v) => v.toFixed(2) + '×',
    };
    function syncLabels() {
      $('speedVal').textContent = fmt.speed(parseFloat(speedEl.value));
      $('sunVal').textContent = fmt.sun(parseFloat(sunEl.value));
      $('tsVal').textContent = fmt.ts(parseFloat(tsEl.value));
    }
    speedEl.addEventListener('input', () => { gait.targetSpeed = parseFloat(speedEl.value); syncLabels(); });
    sunEl.addEventListener('input', () => { if (env.setSunElevation) env.setSunElevation(parseFloat(sunEl.value)); syncLabels(); });
    tsEl.addEventListener('input', () => { timeScale = parseFloat(tsEl.value); syncLabels(); });
    const setFollow = (v) => { follow = v; $('follow').classList.toggle('on', follow); if (follow) prevFocus.copy(computeFocus(focus)); };
    const setPaused = (v) => { paused = v; $('pause').classList.toggle('on', paused); $('pause').textContent = paused ? 'Play' : 'Pause'; };
    $('follow').onclick = () => setFollow(!follow);
    $('pause').onclick = () => setPaused(!paused);
    $('bones').onclick = toggleBones;
    $('camSide').onclick = () => { setFollow(true); setView('side'); };
    $('camFront').onclick = () => { setFollow(true); setView('front'); };
    $('camLow').onclick = () => { setFollow(true); setView('low'); };
    $('camHead').onclick = () => { setFollow(true); setView('head'); };
    $('camLegs').onclick = () => { setFollow(true); setView('legs'); };
    // Buttons give focus back to the page, so Space never "clicks" the last pressed button as well.
    for (const b of document.querySelectorAll('#panel button')) b.addEventListener('click', () => b.blur());
    // Shortcuts use physical keys (e.code, layout-independent) and ignore browser shortcuts and auto-repeat.
    const CAM_KEYS = { Digit1: 'side', Digit2: 'front', Digit3: 'low', Digit4: 'head', Digit5: 'legs',
      Numpad1: 'side', Numpad2: 'front', Numpad3: 'low', Numpad4: 'head', Numpad5: 'legs' };
    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = e.target && e.target.tagName;
      if ((tag === 'INPUT' && e.target.type !== 'range') || tag === 'TEXTAREA') return;
      if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) setPaused(!paused); return; }
      if (e.repeat) return;
      if (e.code === 'KeyF') setFollow(!follow);
      else if (e.code === 'KeyB') toggleBones();
      else if (e.code === 'KeyH') { const p = $('panel'); p.style.display = p.style.display === 'none' ? '' : 'none'; }
      else if (CAM_KEYS[e.code]) { setFollow(true); setView(CAM_KEYS[e.code]); }
    });
    if (env.setSunElevation) env.setSunElevation(parseFloat(sunEl.value));
    syncLabels();
    if (params.get('pause') === '1') setPaused(true);
    if (params.get('bones') === '1') toggleBones();

    // After a GPU reset the PMREM environment and baked textures come back empty: rebuild them.
    // ({ lost: true }: the old GPU objects belong to the dead context, so drop them instead of disposing them.)
    renderer.domElement.addEventListener('webglcontextrestored', () => { if (env.refresh) env.refresh({ lost: true }); });

    /* ---------------- loop ---------------- */
    const clock = new THREE.Clock();
    // ?frames=N renders N frames and stops (for headless screenshots with software GL).
    const maxFrames = params.has('frames') ? parseInt(params.get('frames'), 10) : Infinity;
    let frameCount = 0;
    // Resolution: pixel ratio = min(devicePixelRatio, 2), re-read when the window moves to another display
    // or the page is zoomed. Adaptive step-down: if frames are consistently slow (median interval over a
    // ~1.5 s window above 22 ms, i.e. below ~45 fps), try a pixel ratio 0.25 lower (never below 1) and keep
    // it only if the frame interval actually improves; if it does not (the rate is capped by the display,
    // Energy Saver or Low Power Mode rather than by the GPU), restore the previous ratio and stop adapting.
    // ?dpr=X forces a pixel ratio and turns all of this off.
    const fixedDpr = params.has('dpr');
    const ceilingDpr = () => Math.min(window.devicePixelRatio || 1, 2);
    let pixelRatio = fixedDpr ? Math.min(4, Math.max(0.5, parseFloat(params.get('dpr')) || 1)) : ceilingDpr();
    let adaptOn = !fixedDpr, trialFrom = 0, trialMean = 0, lastDpr = window.devicePixelRatio || 1;
    const intervals = [];
    let lastStamp = 0, settleUntil = performance.now() + 3000;
    function applySize() {
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(window.innerWidth, window.innerHeight);
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
    }
    applySize();
    window.addEventListener('resize', () => {
      const d = window.devicePixelRatio || 1;
      if (!fixedDpr && d !== lastDpr) { // other display / zoom: start over at the new ceiling
        lastDpr = d; pixelRatio = ceilingDpr(); adaptOn = true; trialFrom = 0;
        intervals.length = 0; settleUntil = performance.now() + 2000;
      }
      applySize();
    });
    function adaptResolution(now) {
      const iv = lastStamp ? now - lastStamp : 0;
      lastStamp = now;
      if (!adaptOn || now < settleUntil || document.hidden || iv <= 0 || iv > 250) return; // warm-up, hidden tab, stalls
      intervals.push(iv);
      if (intervals.length < 90) return;
      intervals.sort((x, y) => x - y);
      const med = intervals[45];
      let sum = 0;
      for (let i = 9; i < 81; i++) sum += intervals[i]; // trimmed mean (middle 80 %)
      const mean = sum / 72;
      intervals.length = 0;
      if (trialFrom) { // judge the last step-down
        if (mean > trialMean * 0.93) { pixelRatio = trialFrom; applySize(); adaptOn = false; } // no gain: capped, undo
        trialFrom = 0;
        if (!adaptOn) return;
      }
      if (med > 22 && pixelRatio > 1) {
        trialFrom = pixelRatio; trialMean = mean;
        pixelRatio = Math.max(1, pixelRatio - 0.25);
        applySize();
        settleUntil = now + 1000;
      }
    }
    let time = t0;
    function frame(now) {
      adaptResolution(now || performance.now());
      const rawDt = Math.min(clock.getDelta(), 1 / 20);
      const dt = paused ? 0 : rawDt * timeScale;
      time += dt;
      if (dt > 0) gait.update(dt, time);

      computeFocus(focus);
      if (follow) {
        tmp.copy(focus).sub(prevFocus);
        camera.position.add(tmp);
        controls.target.add(tmp);
      }
      prevFocus.copy(focus);
      controls.update();
      // Keep the camera above the ground.
      const gy = G.terrainHeight(camera.position.x, camera.position.z) + 0.35;
      if (camera.position.y < gy) camera.position.y = gy;

      env.update(dt, time, giraffe.group.position);
      const tRender = performance.now();
      renderer.render(scene, camera);
      if (++frameCount < maxFrames) requestAnimationFrame(frame);
      else if (params.get('capture') === '1') {
        // Read the frame back right after rendering (drawing buffer still valid) for headless checks.
        const info = renderer.info.render;
        document.body.setAttribute('data-stats', JSON.stringify({ calls: info.calls, triangles: info.triangles, ms: +(performance.now() - tRender).toFixed(1) }));
        document.body.setAttribute('data-capture', renderer.domElement.toDataURL('image/png'));
      }
    }

    G.app = { renderer, scene, camera, controls, giraffe, gait, env, setView, toggleBones };

    // ?strip=N&sdt=0.2&cols=4&scale=0.5[&fixed=1]: render N frames sdt seconds apart into one
    // contact sheet (for checking the walk headlessly). fixed=1 keeps the camera still.
    if (params.has('strip')) {
      const n = parseInt(params.get('strip'), 10) || 8;
      const sdt = parseFloat(params.get('sdt') || '0.2');
      const cols = Math.min(n, parseInt(params.get('cols') || '4', 10));
      const rows = Math.ceil(n / cols);
      const sc = parseFloat(params.get('scale') || '0.5');
      const W = renderer.domElement.width, H = renderer.domElement.height;
      const w = Math.round(W * sc), h = Math.round(H * sc);
      const comp = document.createElement('canvas');
      comp.width = w * cols;
      comp.height = h * rows;
      const ctx = comp.getContext('2d');
      const fixed = params.get('fixed') === '1';
      const view = params.get('view') || 'side';
      let tt = time;
      for (let i = 0; i < n; i++) {
        if (i > 0) {
          const steps = Math.max(1, Math.round(sdt * 60));
          for (let k = 0; k < steps; k++) { tt += 1 / 60; gait.update(1 / 60, tt); }
        }
        if (!fixed) setView(view);
        env.update(1 / 60, tt, giraffe.group.position);
        renderer.render(scene, camera);
        const x = (i % cols) * w, y = Math.floor(i / cols) * h;
        ctx.drawImage(renderer.domElement, x, y, w, h);
        ctx.fillStyle = 'rgba(0,0,0,.55)';
        ctx.fillRect(x, y, 150, 26);
        ctx.fillStyle = '#fff';
        ctx.font = '16px monospace';
        ctx.fillText('t=' + tt.toFixed(2) + ' ph=' + (gait.phase !== undefined ? (+gait.phase).toFixed(2) : '?'), x + 6, y + 18);
      }
      document.body.setAttribute('data-stats', JSON.stringify({ strip: n, speed: gait.speed }));
      document.body.setAttribute('data-capture', comp.toDataURL('image/png'));
      $('loading').style.display = 'none';
      return;
    }
    // ?bench=N: time N synced frames per view (readPixels forces the GPU to finish) and report
    // the GL renderer + ms/frame in data-stats. For checking real-GPU cost headlessly.
    if (params.has('bench')) {
      const n = parseInt(params.get('bench'), 10) || 60;
      const gl = renderer.getContext();
      const px = new Uint8Array(4);
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const out = { gl: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        w: renderer.domElement.width, h: renderer.domElement.height, views: {} };
      let tt = time;
      for (const view of (params.get('views') || 'side,front,far,legs').split(',')) {
        setView(view);
        const run = (count) => {
          const t0 = performance.now();
          for (let i = 0; i < count; i++) {
            tt += 1 / 60;
            gait.update(1 / 60, tt);
            env.update(1 / 60, tt, giraffe.group.position);
            renderer.render(scene, camera);
            gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          }
          return (performance.now() - t0) / count;
        };
        run(5); // warm-up (shader compiles, uploads)
        out.views[view] = +run(n).toFixed(2);
      }
      document.body.setAttribute('data-stats', JSON.stringify(out));
      document.title = 'BENCH ' + JSON.stringify(out);
      $('loading').style.display = 'none';
      return;
    }
    if (params.get('ui') !== '0') $('panel').style.display = '';
    const loading = $('loading');
    loading.style.opacity = '0';
    setTimeout(() => (loading.style.display = 'none'), 650);
    requestAnimationFrame(frame);
  };
})();
