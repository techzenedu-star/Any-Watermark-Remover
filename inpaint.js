/*
 * inpaint.js — dependency-free, in-browser inpainting engine.
 *
 *  - inpaintRGBA():   high-quality, texture-aware fill for images
 *                     (multi-scale PatchMatch + EM voting, Wexler-style).
 *  - fastFillRGBA():  fast, temporally stable fill for video frames
 *                     (push-pull pyramid + harmonic smoothing).
 *  - planRegions():   splits a full-frame mask into small crop regions.
 *
 * Works in the main thread and inside a Web Worker (exposed as self.Inpaint).
 */
(function (root) {
  'use strict';

  /* ---------------------------------------------------------- helpers -- */

  function rgbaToFloat(data, n) {
    const out = new Float32Array(n * 3);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      out[i * 3] = data[j];
      out[i * 3 + 1] = data[j + 1];
      out[i * 3 + 2] = data[j + 2];
    }
    return out;
  }

  function writeBack(data, px, mask, n) {
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      const j = i * 4, k = i * 3;
      data[j] = px[k] < 0 ? 0 : px[k] > 255 ? 255 : px[k] + 0.5;
      data[j + 1] = px[k + 1] < 0 ? 0 : px[k + 1] > 255 ? 255 : px[k + 1] + 0.5;
      data[j + 2] = px[k + 2] < 0 ? 0 : px[k + 2] > 255 ? 255 : px[k + 2] + 0.5;
    }
  }

  // Square (Chebyshev) dilation using prefix sums — O(w*h) regardless of r.
  function dilate(mask, w, h, r) {
    if (r <= 0) return mask.slice();
    const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    const pre = new Int32Array(Math.max(w, h) + 1);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) pre[x + 1] = pre[x] + (mask[o + x] ? 1 : 0);
      for (let x = 0; x < w; x++) {
        const a = x - r < 0 ? 0 : x - r, b = x + r + 1 > w ? w : x + r + 1;
        tmp[o + x] = pre[b] - pre[a] > 0 ? 1 : 0;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) pre[y + 1] = pre[y] + tmp[y * w + x];
      for (let y = 0; y < h; y++) {
        const a = y - r < 0 ? 0 : y - r, b = y + r + 1 > h ? h : y + r + 1;
        out[y * w + x] = pre[b] - pre[a] > 0 ? 1 : 0;
      }
    }
    return out;
  }

  /* --------------------------------------------------- smooth filling -- */

  // Push-pull (pyramid) fill: fills holes with a smooth membrane from the
  // surrounding pixels. Very fast; used for video and as an initial guess.
  function pushPull(px, mask, w, h) {
    const n = w * h;
    let a = new Float32Array(n), hole = false;
    for (let i = 0; i < n; i++) { a[i] = mask[i] ? 0 : 1; if (mask[i]) hole = true; }
    if (!hole) return;
    const levels = [{ w, h, col: new Float32Array(px), a }];
    let cw = w, ch = h, col = levels[0].col;
    for (;;) {
      let full = true;
      for (let i = 0; i < cw * ch; i++) if (a[i] <= 0) { full = false; break; }
      if (full || (cw === 1 && ch === 1)) break;
      const nw = (cw + 1) >> 1, nh = (ch + 1) >> 1;
      const ncol = new Float32Array(nw * nh * 3), na = new Float32Array(nw * nh);
      for (let y = 0; y < nh; y++) {
        for (let x = 0; x < nw; x++) {
          let s0 = 0, s1 = 0, s2 = 0, sa = 0, cnt = 0;
          for (let dy = 0; dy < 2; dy++) {
            const yy = 2 * y + dy; if (yy >= ch) continue;
            for (let dx = 0; dx < 2; dx++) {
              const xx = 2 * x + dx; if (xx >= cw) continue;
              const j = yy * cw + xx, wt = a[j]; cnt++;
              if (wt > 0) { s0 += col[j * 3] * wt; s1 += col[j * 3 + 1] * wt; s2 += col[j * 3 + 2] * wt; sa += wt; }
            }
          }
          const k = y * nw + x;
          if (sa > 0) { ncol[k * 3] = s0 / sa; ncol[k * 3 + 1] = s1 / sa; ncol[k * 3 + 2] = s2 / sa; }
          na[k] = sa / cnt;
        }
      }
      cw = nw; ch = nh; col = ncol; a = na;
      levels.push({ w: cw, h: ch, col, a });
    }
    for (let l = levels.length - 2; l >= 0; l--) {
      const F = levels[l], C = levels[l + 1];
      for (let y = 0; y < F.h; y++) {
        let fy = (y + 0.5) / 2 - 0.5; if (fy < 0) fy = 0; if (fy > C.h - 1) fy = C.h - 1;
        const y0 = fy | 0, y1 = Math.min(y0 + 1, C.h - 1), ty = fy - y0;
        for (let x = 0; x < F.w; x++) {
          const i = y * F.w + x, wt = F.a[i] > 1 ? 1 : F.a[i];
          if (wt >= 1) continue;
          let fx = (x + 0.5) / 2 - 0.5; if (fx < 0) fx = 0; if (fx > C.w - 1) fx = C.w - 1;
          const x0 = fx | 0, x1 = Math.min(x0 + 1, C.w - 1), tx = fx - x0;
          const p00 = (y0 * C.w + x0) * 3, p01 = (y0 * C.w + x1) * 3, p10 = (y1 * C.w + x0) * 3, p11 = (y1 * C.w + x1) * 3;
          for (let c = 0; c < 3; c++) {
            const top = C.col[p00 + c] * (1 - tx) + C.col[p01 + c] * tx;
            const bot = C.col[p10 + c] * (1 - tx) + C.col[p11 + c] * tx;
            const up = top * (1 - ty) + bot * ty;
            F.col[i * 3 + c] = wt * F.col[i * 3 + c] + (1 - wt) * up;
          }
        }
      }
    }
    const L0 = levels[0].col;
    for (let i = 0; i < n; i++) if (mask[i]) { px[i * 3] = L0[i * 3]; px[i * 3 + 1] = L0[i * 3 + 1]; px[i * 3 + 2] = L0[i * 3 + 2]; }
  }

  // Gauss-Seidel harmonic smoothing of hole pixels (removes pyramid blockiness).
  function diffuse(px, mask, w, h, iters) {
    const idx = [];
    for (let i = 0; i < w * h; i++) if (mask[i]) idx.push(i);
    for (let it = 0; it < iters; it++) {
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k], x = i % w, y = (i / w) | 0;
        let s0 = 0, s1 = 0, s2 = 0, c = 0, j;
        if (x > 0) { j = (i - 1) * 3; s0 += px[j]; s1 += px[j + 1]; s2 += px[j + 2]; c++; }
        if (x < w - 1) { j = (i + 1) * 3; s0 += px[j]; s1 += px[j + 1]; s2 += px[j + 2]; c++; }
        if (y > 0) { j = (i - w) * 3; s0 += px[j]; s1 += px[j + 1]; s2 += px[j + 2]; c++; }
        if (y < h - 1) { j = (i + w) * 3; s0 += px[j]; s1 += px[j + 1]; s2 += px[j + 2]; c++; }
        if (c) { j = i * 3; px[j] = s0 / c; px[j + 1] = s1 / c; px[j + 2] = s2 / c; }
      }
    }
  }

  function smoothFill(px, mask, w, h, iters) {
    pushPull(px, mask, w, h);
    diffuse(px, mask, w, h, iters == null ? 24 : iters);
  }

  /* ------------------------------------------- PatchMatch inpainting -- */

  function downsample(L) {
    const w2 = Math.max(1, L.w >> 1), h2 = Math.max(1, L.h >> 1);
    const px = new Float32Array(w2 * h2 * 3), mask = new Uint8Array(w2 * h2);
    for (let y = 0; y < h2; y++) {
      for (let x = 0; x < w2; x++) {
        let s0 = 0, s1 = 0, s2 = 0, k = 0, m = 0, t0 = 0, t1 = 0, t2 = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const xx = Math.min(2 * x + dx, L.w - 1), yy = Math.min(2 * y + dy, L.h - 1);
            const j = yy * L.w + xx;
            t0 += L.px[j * 3]; t1 += L.px[j * 3 + 1]; t2 += L.px[j * 3 + 2];
            if (L.mask[j]) { m = 1; continue; }
            s0 += L.px[j * 3]; s1 += L.px[j * 3 + 1]; s2 += L.px[j * 3 + 2]; k++;
          }
        }
        const i = y * w2 + x;
        mask[i] = m;
        if (k) { px[i * 3] = s0 / k; px[i * 3 + 1] = s1 / k; px[i * 3 + 2] = s2 / k; }
        else { px[i * 3] = t0 / 4; px[i * 3 + 1] = t1 / 4; px[i * 3 + 2] = t2 / 4; }
      }
    }
    return { w: w2, h: h2, px, mask };
  }

  function holeExtent(mask, w, h) {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return x1 < 0 ? 0 : Math.max(x1 - x0 + 1, y1 - y0 + 1);
  }

  // Colour anchor: low-frequency colour of the smooth surround at each pixel.
  // Candidate sources whose local colour differs from what belongs at the
  // target are penalised, so patches can never import a foreign colour.
  const anchor = { LF: null, lam: 0 };

  function patchDist(px, w, h, r, tx, ty, sx, sy, best) {
    let d = 0;
    if (anchor.LF) {
      const t = (ty * w + tx) * 3, q = (sy * w + sx) * 3, LF = anchor.LF;
      const a = LF[t] - LF[q], b = LF[t + 1] - LF[q + 1], c = LF[t + 2] - LF[q + 2];
      d = anchor.lam * patchCount(w, h, r, tx, ty) * (a * a + b * b + c * c);
      if (d >= best) return d;
    }
    const y0 = -ty > -r ? -ty : -r, y1 = h - 1 - ty < r ? h - 1 - ty : r;
    const x0 = -tx > -r ? -tx : -r, x1 = w - 1 - tx < r ? w - 1 - tx : r;
    for (let dy = y0; dy <= y1; dy++) {
      let ti = ((ty + dy) * w + tx + x0) * 3, si = ((sy + dy) * w + sx + x0) * 3;
      for (let dx = x0; dx <= x1; dx++) {
        const a = px[ti] - px[si], b = px[ti + 1] - px[si + 1], c = px[ti + 2] - px[si + 2];
        d += a * a + b * b + c * c; ti += 3; si += 3;
      }
      if (d >= best) return d;
    }
    return d;
  }

  function patchCount(w, h, r, tx, ty) {
    const cx = Math.min(r, w - 1 - tx) - Math.max(-r, -tx) + 1;
    const cy = Math.min(r, h - 1 - ty) - Math.max(-r, -ty) + 1;
    return cx * cy;
  }

  // xorshift32 — fast deterministic RNG
  function makeRng(seed) {
    let s = seed >>> 0 || 1;
    return function () { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  }

  function setupLevel(L, r) {
    const { w, h, mask } = L, n = w * h;
    const dm = dilate(mask, w, h, r);
    const valid = new Uint8Array(n), isTarget = new Uint8Array(n);
    const vl = [], tl = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (dm[i]) { isTarget[i] = 1; tl.push(i); }
        else if (x >= r && y >= r && x < w - r && y < h - r) { valid[i] = 1; vl.push(i); }
      }
    }
    return { valid, isTarget, validList: Int32Array.from(vl), targets: Int32Array.from(tl) };
  }

  function computeDists(L, S, r, nn, nnd) {
    const { px, w, h } = L, T = S.targets;
    for (let k = 0; k < T.length; k++) {
      const t = T[k], s = nn[t];
      nnd[t] = patchDist(px, w, h, r, t % w, (t / w) | 0, s % w, (s / w) | 0, Infinity);
    }
  }

  function patchMatch(L, S, r, nn, nnd, iters, rng) {
    const { px, w, h } = L, T = S.targets, valid = S.valid, isT = S.isTarget, VL = S.validList;
    const n = T.length, maxR = Math.max(w, h);
    for (let it = 0; it < iters; it++) {
      const fwd = (it & 1) === 0, step = fwd ? 1 : -1;
      for (let k = 0; k < n; k++) {
        const t = T[fwd ? k : n - 1 - k], tx = t % w, ty = (t / w) | 0;
        let best = nn[t], bd = nnd[t], cand, cx, cy, d;
        // propagation (horizontal)
        const nx = tx - step;
        if (nx >= 0 && nx < w && isT[t - step]) {
          const ns = nn[t - step]; cx = ns % w + step; cy = (ns / w) | 0;
          if (cx >= 0 && cx < w) { cand = cy * w + cx; if (cand !== best && valid[cand]) { d = patchDist(px, w, h, r, tx, ty, cx, cy, bd); if (d < bd) { bd = d; best = cand; } } }
        }
        // propagation (vertical)
        const ny = ty - step;
        if (ny >= 0 && ny < h && isT[t - step * w]) {
          const ns = nn[t - step * w]; cx = ns % w; cy = ((ns / w) | 0) + step;
          if (cy >= 0 && cy < h) { cand = cy * w + cx; if (cand !== best && valid[cand]) { d = patchDist(px, w, h, r, tx, ty, cx, cy, bd); if (d < bd) { bd = d; best = cand; } } }
        }
        // one global random candidate
        cand = VL[(rng() * VL.length) | 0];
        if (cand !== best) { d = patchDist(px, w, h, r, tx, ty, cand % w, (cand / w) | 0, bd); if (d < bd) { bd = d; best = cand; } }
        // random search around current best
        for (let rad = maxR; rad >= 1; rad >>= 1) {
          const bx = best % w, by = (best / w) | 0;
          cx = bx + Math.round((rng() * 2 - 1) * rad); cy = by + Math.round((rng() * 2 - 1) * rad);
          if (cx < 0 || cy < 0 || cx >= w || cy >= h) continue;
          cand = cy * w + cx;
          if (cand === best || !valid[cand]) continue;
          d = patchDist(px, w, h, r, tx, ty, cx, cy, bd);
          if (d < bd) { bd = d; best = cand; }
        }
        nn[t] = best; nnd[t] = bd;
      }
    }
  }

  function vote(L, S, r, nn, nnd, uniform) {
    const { px, w, h, mask } = L, T = S.targets, n = w * h;
    const acc = new Float32Array(n * 3), ws = new Float32Array(n);
    let sig2 = 1;
    if (!uniform) {
      let sum = 0;
      for (let k = 0; k < T.length; k++) { const t = T[k]; sum += nnd[t] / patchCount(w, h, r, t % w, (t / w) | 0); }
      sig2 = Math.max(1, sum / Math.max(1, T.length));
    }
    for (let k = 0; k < T.length; k++) {
      const t = T[k], s = nn[t], tx = t % w, ty = (t / w) | 0;
      const wt = uniform ? 1 : Math.exp(-(nnd[t] / patchCount(w, h, r, tx, ty)) / (2 * sig2)) + 1e-8;
      const y0 = Math.max(-r, -ty), y1 = Math.min(r, h - 1 - ty), x0 = Math.max(-r, -tx), x1 = Math.min(r, w - 1 - tx);
      for (let dy = y0; dy <= y1; dy++) {
        for (let dx = x0; dx <= x1; dx++) {
          const j = t + dy * w + dx;
          if (!mask[j]) continue;
          const sj = (s + dy * w + dx) * 3;
          acc[j * 3] += wt * px[sj]; acc[j * 3 + 1] += wt * px[sj + 1]; acc[j * 3 + 2] += wt * px[sj + 2];
          ws[j] += wt;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      if (mask[i] && ws[i] > 0) { px[i * 3] = acc[i * 3] / ws[i]; px[i * 3 + 1] = acc[i * 3 + 1] / ws[i]; px[i * 3 + 2] = acc[i * 3 + 2] / ws[i]; }
    }
  }

  // px: Float32 RGB (modified in place), mask: Uint8 (1 = fill)
  function inpaintPatch(px, mask, w, h, opts) {
    opts = opts || {};
    const P = opts.patch || 7, r = P >> 1, rng = makeRng(opts.seed || 1234567);
    const onLevel = opts.onLevel || function () {};
    const pyr = [{ px, mask, w, h }];
    const maxLv = opts.fast ? 3 : 8;
    while (pyr.length < maxLv) {
      const L = pyr[pyr.length - 1];
      if (holeExtent(L.mask, L.w, L.h) <= P * 2 || Math.min(L.w, L.h) < P * 6) break;
      pyr.push(downsample(L));
    }
    let prev = null;
    for (let l = pyr.length - 1; l >= 0; l--) {
      const L = pyr[l], S = setupLevel(L, r), n = L.w * L.h;
      const Mc = L.px.slice(); smoothFill(Mc, L.mask, L.w, L.h, 12);
      anchor.LF = blur3(Mc, L.w, L.h, Math.max(2, r)); anchor.lam = cfg.lam;
      if (S.validList.length === 0 || S.targets.length === 0) {
        smoothFill(L.px, L.mask, L.w, L.h); prev = null; onLevel(pyr.length - l, pyr.length); continue;
      }
      const nn = new Int32Array(n), nnd = new Float32Array(n);
      if (!prev) {
        smoothFill(L.px, L.mask, L.w, L.h);
        for (let k = 0; k < S.targets.length; k++) nn[S.targets[k]] = S.validList[(rng() * S.validList.length) | 0];
      } else {
        for (let k = 0; k < S.targets.length; k++) {
          const t = S.targets[k], tx = t % L.w, ty = (t / L.w) | 0;
          const cx = Math.min(tx >> 1, prev.w - 1), cy = Math.min(ty >> 1, prev.h - 1), ci = cy * prev.w + cx;
          let s = -1;
          if (prev.isTarget[ci]) {
            const cs = prev.nn[ci];
            let sx = (cs % prev.w) * 2 + (tx & 1), sy = ((cs / prev.w) | 0) * 2 + (ty & 1);
            sx = Math.max(r, Math.min(L.w - 1 - r, sx)); sy = Math.max(r, Math.min(L.h - 1 - r, sy));
            s = sy * L.w + sx;
            if (!S.valid[s]) s = -1;
          }
          nn[t] = s >= 0 ? s : S.validList[(rng() * S.validList.length) | 0];
        }
        vote(L, S, r, nn, nnd, true);
      }
      const em = opts.fast ? 2 : (l === 0 ? 3 : (l === pyr.length - 1 ? 8 : 5));
      for (let e = 0; e < em; e++) {
        computeDists(L, S, r, nn, nnd);
        patchMatch(L, S, r, nn, nnd, opts.fast ? 1 : (l === 0 ? 2 : 3), rng);
        vote(L, S, r, nn, nnd, false);
      }
      prev = { w: L.w, h: L.h, nn, isTarget: S.isTarget };
      onLevel(pyr.length - l, pyr.length);
    }
  }

  /* --------------------------------------------------- region planning -- */

  // Connected components of the mask -> expanded crop rects (merged when overlapping).
  function planRegions(mask, W, H, marginFn) {
    const seen = new Uint8Array(W * H), boxes = [];
    const stack = new Int32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      if (!mask[i] || seen[i]) continue;
      let sp = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
      stack[sp++] = i; seen[i] = 1;
      while (sp) {
        const j = stack[--sp], x = j % W, y = (j / W) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && mask[j - 1] && !seen[j - 1]) { seen[j - 1] = 1; stack[sp++] = j - 1; }
        if (x < W - 1 && mask[j + 1] && !seen[j + 1]) { seen[j + 1] = 1; stack[sp++] = j + 1; }
        if (y > 0 && mask[j - W] && !seen[j - W]) { seen[j - W] = 1; stack[sp++] = j - W; }
        if (y < H - 1 && mask[j + W] && !seen[j + W]) { seen[j + W] = 1; stack[sp++] = j + W; }
      }
      const m = marginFn(x1 - x0 + 1, y1 - y0 + 1);
      boxes.push({ x0: Math.max(0, x0 - m), y0: Math.max(0, y0 - m), x1: Math.min(W - 1, x1 + m), y1: Math.min(H - 1, y1 + m) });
    }
    let merged = true;
    while (merged) {
      merged = false;
      for (let a = 0; a < boxes.length && !merged; a++) {
        for (let b = a + 1; b < boxes.length; b++) {
          const A = boxes[a], B = boxes[b];
          if (A.x0 <= B.x1 && B.x0 <= A.x1 && A.y0 <= B.y1 && B.y0 <= A.y1) {
            A.x0 = Math.min(A.x0, B.x0); A.y0 = Math.min(A.y0, B.y0); A.x1 = Math.max(A.x1, B.x1); A.y1 = Math.max(A.y1, B.y1);
            boxes.splice(b, 1); merged = true; break;
          }
        }
      }
    }
    return boxes.map(function (B) {
      const w = B.x1 - B.x0 + 1, h = B.y1 - B.y0 + 1, m = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) m[y * w + x] = mask[(B.y0 + y) * W + B.x0 + x];
      return { x: B.x0, y: B.y0, w, h, mask: m };
    });
  }

  // per-channel box blur of an interleaved RGB float image
  function blur3(px, w, h, r) {
    const out = new Float32Array(w * h * 3), W1 = w + 1;
    for (let c = 0; c < 3; c++) {
      const I = new Float64Array(W1 * (h + 1));
      for (let y = 0; y < h; y++) {
        let row = 0;
        for (let x = 0; x < w; x++) { row += px[(y * w + x) * 3 + c]; I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + row; }
      }
      for (let y = 0; y < h; y++) {
        const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
        for (let x = 0; x < w; x++) {
          const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
          out[(y * w + x) * 3 + c] = (I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0]) / ((x1 - x0) * (y1 - y0));
        }
      }
    }
    return out;
  }

  function lumaAt(px, k) { return 0.299 * px[k * 3] + 0.587 * px[k * 3 + 1] + 0.114 * px[k * 3 + 2]; }

  // Noise level (std of the luma high-pass) over pixels where sel[i] is set.
  function noiseLevel(px, sel, w, h) {
    const v = [];
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x; if (!sel[i]) continue;
      v.push(Math.abs(lumaAt(px, i) - (lumaAt(px, i - 1) + lumaAt(px, i + 1) + lumaAt(px, i - w) + lumaAt(px, i + w)) / 4));
    }
    if (!v.length) return 0;
    v.sort(function (p, q) { return p - q; });
    // median-based (robust to edges): median|x| = 0.6745 * std for Gaussian noise
    return v[v.length >> 1] / 0.6745 / Math.sqrt(1.25);
  }

  // Frequency-separated fill. The smooth colour layer inside the hole is grown
  // from the untouched pixels around it, so the fill always keeps the original
  // colours and can never be tinted or show a seam. Only the fine-detail layer
  // (zero-mean texture) is filled by patch matching. Finally, grain is topped
  // up to the level found around the hole so the result is not soft or hazy.
  function fillSmooth(px, mask, w, h, onLevel) {
    const n = w * h, M = px.slice();
    smoothFill(M, mask, w, h, 40);

    let minX = w, minY = h, maxX = 0, maxY = 0;
    for (let i = 0; i < n; i++) if (mask[i]) {
      const x = i % w, y = (i / w) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    const rr = Math.max(2, Math.round(Math.sqrt((maxX - minX + 1) * (maxY - minY + 1)) * cfg.rrFactor));
    const B = blur3(M, w, h, rr), R = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      if (mask[i]) continue;
      R[i * 3] = px[i * 3] - B[i * 3]; R[i * 3 + 1] = px[i * 3 + 1] - B[i * 3 + 1]; R[i * 3 + 2] = px[i * 3 + 2] - B[i * 3 + 2];
    }
    inpaintPatch(R, mask, w, h, { onLevel: onLevel });
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      px[i * 3] = B[i * 3] + R[i * 3]; px[i * 3 + 1] = B[i * 3 + 1] + R[i * 3 + 1]; px[i * 3 + 2] = B[i * 3 + 2] + R[i * 3 + 2];
    }

    const near = dilate(mask, w, h, 1), ring = dilate(mask, w, h, 6), sel = new Uint8Array(n), inner = new Uint8Array(n);
    for (let i = 0; i < n; i++) { sel[i] = ring[i] && !near[i] ? 1 : 0; inner[i] = mask[i] && !near[i] ? 1 : 0; }
    const sigma = Math.min(14, noiseLevel(px, sel, w, h)), have = noiseLevel(px, inner, w, h);
    if (sigma > 0.6 && have < sigma * 0.9) {
      const add = Math.sqrt(sigma * sigma - have * have);
      for (let i = 0; i < n; i++) {
        if (!mask[i]) continue;
        const nz = add * (grainRng() + grainRng() + grainRng() - 1.5) * 2;
        px[i * 3] += nz; px[i * 3 + 1] += nz; px[i * 3 + 2] += nz;
      }
    }
  }

  // Seam control for the textured path: measure how far the filled edge pixels
  // are from the untouched pixels just outside the hole, spread that difference
  // smoothly through the hole and subtract it. Texture is kept untouched.
  function matchBoundary(px, orig, mask, w, h) {
    const n = w * h, D = new Float32Array(n * 3), unknown = new Uint8Array(n);
    let rings = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) { unknown[i] = 1; continue; }
      let s0 = 0, s1 = 0, s2 = 0, c = 0;
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (let k = 0; k < 4; k++) {
        const j = nb[k]; if (j < 0 || mask[j]) continue;
        s0 += orig[j * 3]; s1 += orig[j * 3 + 1]; s2 += orig[j * 3 + 2]; c++;
      }
      if (!c) { unknown[i] = 1; continue; }
      D[i * 3] = px[i * 3] - s0 / c; D[i * 3 + 1] = px[i * 3 + 1] - s1 / c; D[i * 3 + 2] = px[i * 3 + 2] - s2 / c;
      rings++;
    }
    if (!rings) return;
    smoothFill(D, unknown, w, h, 40);
    for (let i = 0; i < n; i++) if (mask[i]) { px[i * 3] -= D[i * 3]; px[i * 3 + 1] -= D[i * 3 + 1]; px[i * 3 + 2] -= D[i * 3 + 2]; }
  }

  // How much real structure (not pixel noise) surrounds the hole: std of a
  // band-pass of the luma over the ring just outside it.
  function detailLevel(px, mask, w, h) {
    const n = w * h, L = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) L[i * 3] = lumaAt(px, i);
    const a = blur3(L, w, h, 1), b = blur3(L, w, h, 4);
    const near = dilate(mask, w, h, 2), ring = dilate(mask, w, h, 14);
    let s = 0, c = 0;
    for (let i = 0; i < n; i++) if (ring[i] && !near[i]) { const d = a[i * 3] - b[i * 3]; s += d * d; c++; }
    return c ? Math.sqrt(s / c) : 0;
  }

  // Textured path: real patches from the picture, keeping their own colours.
  function fillTextured(px, mask, w, h, onLevel, fast) {
    const orig = px.slice();
    inpaintPatch(px, mask, w, h, { onLevel: onLevel, fast: !!fast, patch: fast ? 5 : 7 });
    matchBoundary(px, orig, mask, w, h);
  }

  // Chooses per region: smooth/gradient surroundings -> colour-preserving
  // smooth fill with matched grain; textured surroundings -> real patches.
  const LO = 1.6, HI = 4.0;
  function fillRegion(px, mask, w, h, onLevel) {
    const s = detailLevel(px, mask, w, h), t = Math.max(0, Math.min(1, (s - LO) / (HI - LO)));
    cfg.lastDetail = s;
    if (t <= 0) { fillSmooth(px, mask, w, h, onLevel); return; }
    if (t >= 1) { fillTextured(px, mask, w, h, onLevel); return; }
    const a = px.slice(), b = px.slice();
    fillSmooth(a, mask, w, h, function () {});
    fillTextured(b, mask, w, h, onLevel);
    for (let i = 0; i < w * h; i++) if (mask[i]) for (let c = 0; c < 3; c++) px[i * 3 + c] = a[i * 3 + c] * (1 - t) + b[i * 3 + c] * t;
  }

  /* ------------------------------------------------------- public API -- */

  // Full-quality fill of an RGBA buffer (Uint8ClampedArray) in place.
  function inpaintRGBA(data, W, H, mask, onProgress) {
    onProgress = onProgress || function () {};
    const regions = planRegions(mask, W, H, function (bw, bh) { return Math.max(48, Math.round(Math.max(bw, bh) * 1.1)); });
    let total = 0, done = 0;
    regions.forEach(function (R) { total += R.w * R.h; });
    regions.forEach(function (R) {
      const n = R.w * R.h, px = new Float32Array(n * 3);
      for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) {
        const s = ((R.y + y) * W + R.x + x) * 4, d = (y * R.w + x) * 3;
        px[d] = data[s]; px[d + 1] = data[s + 1]; px[d + 2] = data[s + 2];
      }
      fillRegion(px, R.mask, R.w, R.h, function (k, of) { onProgress(Math.min(0.99, (done + n * (k / of)) / total)); });
      for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) {
        const i = y * R.w + x; if (!R.mask[i]) continue;
        const s = ((R.y + y) * W + R.x + x) * 4, k = i * 3;
        data[s] = Math.max(0, Math.min(255, px[k] + 0.5));
        data[s + 1] = Math.max(0, Math.min(255, px[k + 1] + 0.5));
        data[s + 2] = Math.max(0, Math.min(255, px[k + 2] + 0.5));
      }
      done += n;
      onProgress(Math.min(0.99, done / total));
    });
    onProgress(1);
    return data;
  }

  // Fast fill of a small RGBA crop (used per video frame).
  const grainRng = makeRng(98765);
  const cfg = { rrFactor: 0.04, lam: 0.25 };

  // A smooth fill looks "hazy" next to grainy footage. Measure the noise level
  // in a ring around the hole and add matching luma grain to the filled pixels.
  function addGrain(px, mask, w, h) {
    const near = dilate(mask, w, h, 1), ring = dilate(mask, w, h, 6), sel = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) sel[i] = ring[i] && !near[i] ? 1 : 0;
    const sigma = Math.min(10, noiseLevel(px, sel, w, h));
    if (sigma < 0.6) return;
    for (let i = 0; i < w * h; i++) {
      if (!mask[i]) continue;
      const nz = sigma * (grainRng() + grainRng() + grainRng() - 1.5) * 2;
      px[i * 3] += nz; px[i * 3 + 1] += nz; px[i * 3 + 2] += nz;
    }
  }

  function fastFillRGBA(data, w, h, mask) {
    const n = w * h, px = rgbaToFloat(data, n);
    smoothFill(px, mask, w, h, 16);
    addGrain(px, mask, w, h);
    writeBack(data, px, mask, n);
    return data;
  }

  function buildMask(W, H, boxes, pad) {
    const m = new Uint8Array(W * H);
    boxes.forEach(function (b) {
      const x0 = Math.max(0, Math.floor(b.x - pad)), y0 = Math.max(0, Math.floor(b.y - pad));
      const x1 = Math.min(W, Math.ceil(b.x + b.w + pad)), y1 = Math.min(H, Math.ceil(b.y + b.h + pad));
      for (let y = y0; y < y1; y++) m.fill(1, y * W + x0, y * W + x1);
    });
    return m;
  }

  // Per-frame video fill. mode 'smooth' = fast membrane + grain, 'texture' = fast
  // patch fill. The caller picks the mode (and can fall back if too slow).
  function videoFillRGBA(data, w, h, mask, mode) {
    const n = w * h, px = rgbaToFloat(data, n);
    if (mode === 'texture') fillTextured(px, mask, w, h, function () {}, true);
    else { smoothFill(px, mask, w, h, 16); addGrain(px, mask, w, h); }
    writeBack(data, px, mask, n);
    return data;
  }

  root.Inpaint = { cfg: cfg, videoFillRGBA,
    // amount of real texture around a hole in an RGBA crop (higher = more detail)
    detailRGBA: function (data, w, h, mask) { return detailLevel(rgbaToFloat(data, w * h), mask, w, h); }, inpaintRGBA, fastFillRGBA, planRegions, buildMask, dilate, _inpaintPatch: inpaintPatch };
})(typeof self !== 'undefined' ? self : this);
