/* worker.js — runs the inpainting engine off the main thread */
importScripts('inpaint.js');

self.onmessage = function (e) {
  const { id, width, height, buffer, mask } = e.data;
  try {
    const data = new Uint8ClampedArray(buffer);
    self.Inpaint.inpaintRGBA(data, width, height, new Uint8Array(mask), function (p) {
      self.postMessage({ id, type: 'progress', value: p });
    });
    self.postMessage({ id, type: 'done', buffer: data.buffer }, [data.buffer]);
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String(err && err.message || err) });
  }
};
