/* app.js — UI logic for Watermark Remover (runs 100% in the browser) */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const el = {
    uploadCard: $('#uploadCard'), dropzone: $('#dropzone'), fileInput: $('#fileInput'),
    editorCard: $('#editorCard'), view: $('#view'), overlay: $('#overlay'),
    busy: $('#busy'), busyText: $('#busyText'), barFill: $('#barFill'), busyPct: $('#busyPct'), cancelBtn: $('#cancelBtn'),
    scrubRow: $('#scrubRow'), scrub: $('#scrub'), videoNote: $('#videoNote'),
    removeBtn: $('#removeBtn'), undoBtn: $('#undoBtn'), clearBtn: $('#clearBtn'), changeFile: $('#changeFile'),
    resultCard: $('#resultCard'), resultHint: $('#resultHint'), compare: $('#compare'),
    beforeImg: $('#beforeImg'), afterImg: $('#afterImg'), divider: $('#divider'), compareRange: $('#compareRange'),
    resultVideo: $('#resultVideo'), downloadBtn: $('#downloadBtn'), refineBtn: $('#refineBtn'), newBtn: $('#newBtn'),
    toast: $('#toast'), autoBtn: $('#autoBtn'),
  };
  const vctx = el.view.getContext('2d');
  const octx = el.overlay.getContext('2d');

  const PAD = 4; // extra pixels around each box so soft watermark edges are covered

  const state = {
    file: null, kind: null, url: null, W: 0, H: 0,
    img: null, video: null, boxes: [], drag: null,
    busy: false, cancel: false, resultUrl: null,
  };

  /* ------------------------------------------------------------ utils */
  let toastTimer;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 3600);
  }
  const once = (target, ev) => new Promise((res) => target.addEventListener(ev, res, { once: true }));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextPaint = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  function baseName() {
    return (state.file?.name || 'file').replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '_');
  }

  function show(section) {
    [el.uploadCard, el.editorCard, el.resultCard].forEach((s) => s.classList.toggle('hidden', s !== section));
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function setBusy(on, text) {
    state.busy = on;
    el.busy.classList.toggle('hidden', !on);
    el.removeBtn.disabled = on;
    document.querySelectorAll('.toolbar .btn, #changeFile').forEach((b) => (b.disabled = on));
    if (on) { el.busyText.textContent = text || 'Removing watermark…'; setProgress(0); }
    else updateButtons();
  }
  function setProgress(p) {
    const pct = Math.max(0, Math.min(100, Math.round(p * 100)));
    el.barFill.style.width = pct + '%';
    el.busyPct.textContent = pct + '%';
  }

  /* ------------------------------------------------------------ upload */
  el.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.fileInput.click(); }
  });
  el.fileInput.addEventListener('change', () => { loadFile(el.fileInput.files[0]); el.fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => el.dropzone.addEventListener(ev, (e) => { e.preventDefault(); el.dropzone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => el.dropzone.addEventListener(ev, (e) => { e.preventDefault(); el.dropzone.classList.remove('drag'); }));
  el.dropzone.addEventListener('drop', (e) => loadFile(e.dataTransfer.files[0]));
  // Allow dropping anywhere on the page
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); if (!state.busy && e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });
  // Paste an image from the clipboard
  window.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])][0];
    if (f && !state.busy) loadFile(f);
  });

  function resetAll() {
    if (state.url) URL.revokeObjectURL(state.url);
    if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
    if (state.video) { state.video.pause(); state.video.removeAttribute('src'); state.video.load(); }
    Object.assign(state, { cands: null, candIdx: -1, file: null, kind: null, url: null, img: null, video: null, boxes: [], drag: null, resultUrl: null });
    el.resultVideo.removeAttribute('src');
  }

  function loadFile(file) {
    if (!file || state.busy) return;
    const type = file.type || '';
    const isImg = type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(file.name);
    const isVid = type.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)$/i.test(file.name);
    if (!isImg && !isVid) { toast('Please choose an image or a video file.'); return; }

    resetAll();
    state.file = file;
    state.url = URL.createObjectURL(file);

    if (isImg) {
      const img = new Image();
      img.onload = () => {
        state.kind = 'image'; state.img = img;
        setupStage(img.naturalWidth, img.naturalHeight);
        vctx.drawImage(img, 0, 0);
      };
      img.onerror = () => toast('Sorry, this image could not be opened.');
      img.src = state.url;
    } else {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.addEventListener('loadeddata', () => {
        state.kind = 'video'; state.video = v;
        setupStage(v.videoWidth, v.videoHeight);
        v.currentTime = Math.min(0.1, (v.duration || 1) / 2);
      }, { once: true });
      v.addEventListener('seeked', () => { if (state.video === v) vctx.drawImage(v, 0, 0, state.W, state.H); });
      v.addEventListener('error', () => toast('Sorry, your browser cannot play this video format. Try MP4 or WEBM.'), { once: true });
      v.src = state.url;
    }
  }

  function setupStage(W, H) {
    if (!W || !H) { toast('This file has no readable dimensions.'); return; }
    state.W = W; state.H = H;
    el.view.width = el.overlay.width = W;
    el.view.height = el.overlay.height = H;
    el.scrubRow.classList.toggle('hidden', state.kind !== 'video');
    el.videoNote.classList.toggle('hidden', state.kind !== 'video');
    el.scrub.value = 0;
    renderOverlay();
    updateButtons();
    show(el.editorCard);
    autoDetect(true);
  }

  /* ------------------------------------------------------------ auto-detect */
  async function sampleFrames() {
    const { W, H } = state, scale = Math.min(1, 640 / Math.max(W, H));
    const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const cx = c.getContext('2d', { willReadFrequently: true });
    const frames = [];
    if (state.kind === 'image') {
      cx.drawImage(state.img, 0, 0, w, h);
      frames.push(cx.getImageData(0, 0, w, h).data);
    } else {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = state.url;
      await once(v, 'loadeddata');
      const dur = v.duration || 1;
      for (let k = 0; k < 8; k++) {
        v.currentTime = dur * (0.05 + 0.85 * (k / 7));
        await once(v, 'seeked');
        cx.drawImage(v, 0, 0, w, h);
        frames.push(cx.getImageData(0, 0, w, h).data);
      }
      v.removeAttribute('src'); v.load();
    }
    return { frames, w, h, scale };
  }

  async function autoDetect(silent) {
    if (!state.kind || state.busy) return false;
    const token = state.file;
    setBusy(true, 'Looking for the watermark…');
    el.barFill.style.width = '100%'; el.busyPct.textContent = '';
    let ok = false;
    try {
      await nextPaint();
      if (!state.cands) {
        const s = await sampleFrames();
        if (state.file !== token) return false;
        const m = 2 / s.scale;
        state.cands = window.WMDetect.detect(s.frames, s.w, s.h).map((b) => {
          const x = Math.max(0, Math.floor(b.x / s.scale - m)), y = Math.max(0, Math.floor(b.y / s.scale - m));
          const x1 = Math.min(state.W, Math.ceil((b.x + b.w) / s.scale + m)), y1 = Math.min(state.H, Math.ceil((b.y + b.h) / s.scale + m));
          return { x, y, w: x1 - x, h: y1 - y };
        });
        state.candIdx = -1;
      }
      const res = state.cands;
      if (res.length) {
        state.candIdx = (state.candIdx + 1) % res.length;
        state.boxes = [res[state.candIdx]];
        ok = true;
        toast(res.length > 1
          ? `Found ${res.length} possible spots (showing ${state.candIdx + 1}). Tap Auto-detect to try the next one.`
          : 'Watermark found. Adjust the box if needed, then press Remove Watermark.');
      } else if (!silent) {
        toast('Could not find it automatically. Drag a box over the watermark.');
      } else {
        toast('Drag a box over the watermark, or tap Auto-detect.');
      }
    } catch (err) {
      console.error(err);
      if (!silent) toast('Auto-detect failed. Please draw the box manually.');
    } finally {
      setBusy(false);
      renderOverlay(); updateButtons();
    }
    return ok;
  }
  el.autoBtn.addEventListener('click', () => autoDetect(false));

  el.scrub.addEventListener('input', () => {
    const v = state.video;
    if (v && isFinite(v.duration)) v.currentTime = (el.scrub.value / 1000) * v.duration;
  });

  /* ------------------------------------------------------------ boxes */
  function toImage(e) {
    const r = el.overlay.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(state.W, ((e.clientX - r.left) / r.width) * state.W)),
      y: Math.max(0, Math.min(state.H, ((e.clientY - r.top) / r.height) * state.H)),
    };
  }
  el.overlay.addEventListener('pointerdown', (e) => {
    if (state.busy) return;
    el.overlay.setPointerCapture(e.pointerId);
    const p = toImage(e);
    state.drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  });
  el.overlay.addEventListener('pointermove', (e) => {
    if (!state.drag) return;
    const p = toImage(e);
    state.drag.x1 = p.x; state.drag.y1 = p.y;
    renderOverlay();
  });
  const endDrag = () => {
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    const b = normBox(d);
    const minSide = Math.max(4, Math.min(state.W, state.H) * 0.008);
    if (b.w >= minSide && b.h >= minSide) state.boxes.push(b);
    renderOverlay(); updateButtons();
  };
  el.overlay.addEventListener('pointerup', endDrag);
  el.overlay.addEventListener('pointercancel', endDrag);

  function normBox(d) {
    const x = Math.round(Math.min(d.x0, d.x1)), y = Math.round(Math.min(d.y0, d.y1));
    return { x, y, w: Math.round(Math.max(d.x0, d.x1)) - x, h: Math.round(Math.max(d.y0, d.y1)) - y };
  }

  function renderOverlay() {
    const { W, H } = state;
    octx.clearRect(0, 0, W, H);
    const lw = Math.max(2, Math.round(Math.max(W, H) / 400));
    const all = state.boxes.slice();
    if (state.drag) all.push(normBox(state.drag));
    if (all.length) {
      // dim everything outside the boxes slightly
      octx.fillStyle = 'rgba(0,0,0,0.25)';
      octx.fillRect(0, 0, W, H);
    }
    all.forEach((b) => {
      octx.clearRect(b.x, b.y, b.w, b.h);
      octx.fillStyle = 'rgba(236,72,153,0.28)';
      octx.fillRect(b.x, b.y, b.w, b.h);
      octx.setLineDash([lw * 4, lw * 3]);
      octx.lineWidth = lw;
      octx.strokeStyle = '#ffffff';
      octx.strokeRect(b.x + lw / 2, b.y + lw / 2, b.w - lw, b.h - lw);
    });
    octx.setLineDash([]);
  }

  function updateButtons() {
    el.undoBtn.disabled = !state.boxes.length || state.busy;
    el.clearBtn.disabled = !state.boxes.length || state.busy;
  }

  document.querySelectorAll('[data-preset]').forEach((btn) => btn.addEventListener('click', () => {
    const { W, H } = state;
    const bw = Math.round(W * 0.2), bh = Math.round(Math.max(H * 0.075, W * 0.05));
    const mx = Math.round(W * 0.012), my = Math.round(H * 0.015);
    const pos = btn.dataset.preset;
    const x = pos.includes('r') ? W - bw - mx : mx;
    const y = pos.includes('b') ? H - bh - my : my;
    state.boxes.push({ x, y, w: bw, h: bh });
    renderOverlay(); updateButtons();
    toast('Box added. Drag your own box if the watermark is elsewhere.');
  }));
  el.undoBtn.addEventListener('click', () => { state.boxes.pop(); renderOverlay(); updateButtons(); });
  el.clearBtn.addEventListener('click', () => { state.boxes = []; renderOverlay(); updateButtons(); });
  el.changeFile.addEventListener('click', () => { if (!state.busy) { resetAll(); show(el.uploadCard); } });

  /* ------------------------------------------------------------ worker */
  let worker = null, workerBroken = false, jobId = 0;
  function getWorker() {
    if (workerBroken) return null;
    if (!worker) {
      try { worker = new Worker('worker.js'); }
      catch (_) { workerBroken = true; return null; }
    }
    return worker;
  }

  function inpaintInWorker(imageData, mask, onProgress) {
    const w = getWorker();
    if (!w) return Promise.reject(new Error('no-worker'));
    const id = ++jobId;
    return new Promise((resolve, reject) => {
      const onMsg = (e) => {
        const m = e.data; if (m.id !== id) return;
        if (m.type === 'progress') onProgress(m.value);
        else { cleanup(); m.type === 'done' ? resolve(new Uint8ClampedArray(m.buffer)) : reject(new Error(m.message)); }
      };
      const onErr = (e) => { e.preventDefault?.(); cleanup(); workerBroken = true; worker = null; reject(new Error('no-worker')); };
      const cleanup = () => { w.removeEventListener('message', onMsg); w.removeEventListener('error', onErr); };
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      const copy = new Uint8ClampedArray(imageData.data);
      w.postMessage({ id, width: imageData.width, height: imageData.height, buffer: copy.buffer, mask: mask.buffer.slice(0) }, [copy.buffer]);
    });
  }

  async function inpaint(imageData, mask, onProgress) {
    try {
      return await inpaintInWorker(imageData, mask, onProgress);
    } catch (err) {
      if (err.message !== 'no-worker') throw err;
      // Fallback (e.g. opened via file://): run on the main thread
      await nextPaint();
      const data = new Uint8ClampedArray(imageData.data);
      window.Inpaint.inpaintRGBA(data, imageData.width, imageData.height, mask, () => {});
      return data;
    }
  }

  /* ------------------------------------------------------------ process */
  el.removeBtn.addEventListener('click', async () => {
    if (state.busy || !state.kind) return;
    if (!state.boxes.length) await autoDetect(true);
    if (!state.boxes.length) {
      toast('Could not find the watermark automatically. Drag a box over it, then try again.');
      document.querySelectorAll('[data-preset]').forEach((b) => { b.classList.remove('pulse'); void b.offsetWidth; b.classList.add('pulse'); });
      return;
    }
    try {
      if (state.kind === 'image') await processImage();
      else await processVideo();
    } catch (err) {
      console.error(err);
      setBusy(false);
      if (err && err.message === 'cancelled') toast('Processing cancelled.');
      else toast('Something went wrong: ' + (err && err.message ? err.message : 'unknown error'));
    }
  });

  async function processImage() {
    const { W, H } = state;
    setBusy(true, 'Removing watermark…');
    await nextPaint();
    const started = performance.now();

    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(state.img, 0, 0);
    const imageData = cx.getImageData(0, 0, W, H);
    const mask = window.Inpaint.buildMask(W, H, state.boxes, PAD);

    const out = await inpaint(imageData, mask, setProgress);
    imageData.data.set(out);
    cx.putImageData(imageData, 0, 0);
    setProgress(1);

    // keep the animation on screen briefly so the change feels deliberate
    const elapsed = performance.now() - started;
    if (elapsed < 900) await sleep(900 - elapsed);

    const inType = state.file.type;
    const mime = /jpe?g/.test(inType) ? 'image/jpeg' : /webp/.test(inType) ? 'image/webp' : 'image/png';
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
    const blob = await new Promise((r) => c.toBlob(r, mime, 0.95));
    if (!blob) throw new Error('could not encode the image');

    setBusy(false);
    showImageResult(blob, ext);
  }

  function pickRecorderMime() {
    const list = [
      'video/mp4;codecs=avc1.640028,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    if (!window.MediaRecorder) return null;
    return list.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  }

  async function processVideo() {
    const { W, H } = state;
    const mime = pickRecorderMime();
    const canvasProto = HTMLCanvasElement.prototype;
    if (mime === null || !canvasProto.captureStream) {
      toast('Your browser does not support video export. Please use the latest Chrome, Edge, Firefox or Safari.');
      return;
    }

    setBusy(true, 'Preparing video…');
    state.cancel = false;
    el.cancelBtn.classList.remove('hidden');
    await nextPaint();

    // Plan small crop regions around each box (processed every frame)
    const mask = window.Inpaint.buildMask(W, H, state.boxes, PAD);
    const regions = window.Inpaint.planRegions(mask, W, H, () => 10);

    // Fresh, unmuted element; its audio is routed only into the recording (silent to the user)
    const v = document.createElement('video');
    v.playsInline = true; v.preload = 'auto'; v.src = state.url;
    await once(v, 'loadeddata');

    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    // Choose the fill per region: texture-aware when the surroundings have real
    // detail AND this device can keep up with playback; otherwise the fast fill.
    const modes = regions.map(() => 'smooth');
    if (state.kind === 'video') {
      v.currentTime = Math.min(0.2, (v.duration || 1) / 2);
      await once(v, 'seeked');
      ctx.drawImage(v, 0, 0, W, H);
      let cost = 0;
      regions.forEach((R, i) => {
        const d = ctx.getImageData(R.x, R.y, R.w, R.h);
        if (window.Inpaint.detailRGBA(d.data, R.w, R.h, R.mask) > 2.2) {
          const t0 = performance.now();
          for (let k = 0; k < 2; k++) window.Inpaint.videoFillRGBA(new Uint8ClampedArray(d.data), R.w, R.h, R.mask, 'texture');
          const ms = (performance.now() - t0) / 2;
          if (cost + ms <= 24) { cost += ms; modes[i] = 'texture'; }
        }
      });
    }

    const drawFrame = () => {
      ctx.drawImage(v, 0, 0, W, H);
      regions.forEach((R, i) => {
        const d = ctx.getImageData(R.x, R.y, R.w, R.h);
        window.Inpaint.videoFillRGBA(d.data, R.w, R.h, R.mask, modes[i]);
        ctx.putImageData(d, R.x, R.y);
      });
    };

    const stream = canvas.captureStream(30);
    let ac = null;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      ac = new AC();
      const src = ac.createMediaElementSource(v);
      const dest = ac.createMediaStreamDestination();
      src.connect(dest);
      dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
      await ac.resume();
    } catch (_) { /* no audio track — that's fine */ }

    const bitrate = Math.max(2e6, Math.min(16e6, Math.round(W * H * 30 * 0.15)));
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: bitrate } : { videoBitsPerSecond: bitrate });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };

    v.currentTime = 0;
    await once(v, 'seeked');
    drawFrame();

    el.busyText.textContent = 'Removing watermark from every frame…';
    let running = true;
    const tick = () => {
      if (!running) return;
      if (state.cancel) { v.pause(); running = false; v.dispatchEvent(new Event('ended')); return; }
      drawFrame();
      if (isFinite(v.duration) && v.duration > 0) setProgress(v.currentTime / v.duration);
      if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(tick);
      else requestAnimationFrame(tick);
    };

    rec.start(500);
    await v.play();
    if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(tick); else requestAnimationFrame(tick);

    await once(v, 'ended');
    running = false;
    drawFrame();
    await sleep(120);
    const stopped = once(rec, 'stop');
    rec.stop();
    await stopped;
    stream.getTracks().forEach((t) => t.stop());
    if (ac) ac.close().catch(() => {});
    v.removeAttribute('src'); v.load();
    el.cancelBtn.classList.add('hidden');

    if (state.cancel) throw new Error('cancelled');

    const outType = (rec.mimeType || mime || 'video/webm').split(';')[0];
    const blob = new Blob(chunks, { type: outType });
    if (!blob.size) throw new Error('the video could not be encoded');
    setProgress(1);
    setBusy(false);
    showVideoResult(blob, outType.includes('mp4') ? 'mp4' : 'webm');
  }

  el.cancelBtn.addEventListener('click', () => { state.cancel = true; });

  /* ------------------------------------------------------------ results */
  function setDownload(blob, ext) {
    if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
    state.resultUrl = URL.createObjectURL(blob);
    el.downloadBtn.href = state.resultUrl;
    el.downloadBtn.download = `${baseName()}-no-watermark.${ext}`;
  }

  function showImageResult(blob, ext) {
    setDownload(blob, ext);
    el.resultVideo.classList.add('hidden');
    el.compare.classList.remove('hidden');
    el.beforeImg.src = state.url;
    el.afterImg.src = state.resultUrl;
    el.compareRange.value = 50; applyCompare();
    el.resultHint.textContent = 'Drag the slider to compare before and after.';
    show(el.resultCard);
  }

  function showVideoResult(blob, ext) {
    setDownload(blob, ext);
    el.compare.classList.add('hidden');
    el.resultVideo.classList.remove('hidden');
    el.resultVideo.src = state.resultUrl;
    el.resultHint.textContent = `Preview your clean video below, then download it (${ext.toUpperCase()}).`;
    show(el.resultCard);
  }

  function applyCompare() {
    const v = el.compareRange.value;
    el.beforeImg.style.clipPath = `inset(0 ${100 - v}% 0 0)`;
    el.divider.style.left = v + '%';
  }
  el.compareRange.addEventListener('input', applyCompare);

  el.refineBtn.addEventListener('click', () => {
    show(el.editorCard);
    if (state.kind === 'image') vctx.drawImage(state.img, 0, 0);
    renderOverlay();
  });
  el.newBtn.addEventListener('click', () => { resetAll(); show(el.uploadCard); });
})();
