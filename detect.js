/*
 * detect.js — automatic watermark locator (runs in the browser).
 *
 * Logo watermarks are overlays that sit in a corner, have crisp edges, and (in
 * video) stay in the same place while the picture behind them changes.
 * For each corner we build a "stands out from its surroundings" map per frame,
 * keep only pixels that are present in most sampled frames, merge nearby
 * pixels into one blob and return its bounding box.
 *
 * Detection is a heuristic: the UI always shows the result so it can be
 * adjusted by hand.
 */
(function (root) {
  'use strict';

  function lumaOf(d, n) {
    const L = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) L[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    return L;
  }

  // box blur via integral image
  function boxBlur(L, w, h, r) {
    const W1 = w + 1, I = new Float64Array(W1 * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) { row += L[y * w + x]; I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + row; }
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        const s = I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0];
        out[y * w + x] = s / ((x1 - x0) * (y1 - y0));
      }
    }
    return out;
  }

  // 1 where a pixel clearly differs from its neighbourhood
  function standOut(rgba, w, h) {
    const L = lumaOf(rgba, w * h), B = boxBlur(L, w, h, Math.max(5, Math.round(Math.min(w, h) * 0.03)));
    const diff = new Float32Array(w * h);
    let mean = 0;
    for (let i = 0; i < diff.length; i++) { diff[i] = Math.abs(L[i] - B[i]); mean += diff[i]; }
    mean /= diff.length;
    const T = Math.max(18, mean * 3.2), out = new Uint8Array(w * h);
    for (let i = 0; i < diff.length; i++) out[i] = diff[i] > T ? 1 : 0;
    return out;
  }

  // frames: array of RGBA Uint8ClampedArray, all w x h
  // returns [{x,y,w,h,score}] in the coordinates of w x h (best first), or []
  function detect(frames, w, h) {
    const n = w * h, count = new Uint16Array(n);
    frames.forEach(function (f) {
      const m = standOut(f, w, h);
      for (let i = 0; i < n; i++) count[i] += m[i];
    });
    const need = frames.length > 1 ? Math.ceil(frames.length * 0.75) : 1;
    const stable = new Uint8Array(n);
    for (let i = 0; i < n; i++) stable[i] = count[i] >= need ? 1 : 0;

    const cw = Math.round(w * 0.36), ch = Math.round(h * 0.28);
    const corners = [[0, 0], [w - cw, 0], [0, h - ch], [w - cw, h - ch]];
    const grow = Math.max(3, Math.round(w * 0.025));
    const found = [];

    corners.forEach(function (c) {
      const cm = new Uint8Array(n);
      let any = 0;
      for (let y = c[1]; y < c[1] + ch; y++) for (let x = c[0]; x < c[0] + cw; x++) {
        const i = y * w + x; if (stable[i]) { cm[i] = 1; any++; }
      }
      if (any < 12) return;
      const joined = root.Inpaint.dilate(cm, w, h, grow);
      const regs = root.Inpaint.planRegions(joined, w, h, function () { return 0; });
      let best = null;
      regs.forEach(function (R) {
        let real = 0;
        for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) if (cm[(R.y + y) * w + R.x + x]) real++;
        if (!best || real > best.real) best = { R: R, real: real };
      });
      if (!best) return;
      const R = best.R, density = best.real / (R.w * R.h);
      // reject tiny specks and huge diffuse textures
      if (best.real < 20 || R.w < w * 0.04 || R.h < h * 0.015) return;
      if (R.w > cw * 0.98 && R.h > ch * 0.98) return;
      // tight box around the real overlay pixels (not the dilated blob)
      let bx0 = w, by0 = h, bx1 = -1, by1 = -1;
      for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) {
        if (!cm[(R.y + y) * w + R.x + x]) continue;
        const X = R.x + x, Y = R.y + y;
        if (X < bx0) bx0 = X; if (X > bx1) bx1 = X; if (Y < by0) by0 = Y; if (Y > by1) by1 = Y;
      }
      found.push({ x: bx0, y: by0, w: bx1 - bx0 + 1, h: by1 - by0 + 1, score: best.real * Math.min(1, density * 6) });
    });
    found.sort(function (a, b) { return b.score - a.score; });
    return found;
  }

  root.WMDetect = { detect: detect };
})(typeof self !== 'undefined' ? self : this);
