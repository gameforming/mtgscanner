/** Local scan quality gates. All measurements are bounded and run in-browser. */
export type ImageQuality = { sharpness: number; exposure: number; contrast: number; glareRatio: number; usable: boolean; score: number };
export function measureImageQuality(canvas: HTMLCanvasElement): ImageQuality {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || !canvas.width || !canvas.height) return { sharpness: 0, exposure: 0, contrast: 0, glareRatio: 1, usable: false, score: 0 };
  const w = Math.min(220, canvas.width), h = Math.max(1, Math.round(canvas.height * w / canvas.width));
  const sample = document.createElement('canvas'); sample.width = w; sample.height = h;
  const sc = sample.getContext('2d', { willReadFrequently: true });
  if (!sc) return { sharpness: 0, exposure: 0, contrast: 0, glareRatio: 1, usable: false, score: 0 };
  sc.drawImage(canvas, 0, 0, w, h);
  const { data } = sc.getImageData(0, 0, w, h);
  const gray = new Float32Array(w * h); let sum = 0, sum2 = 0, glare = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const v = .299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2]; gray[p] = v; sum += v; sum2 += v * v;
    if (v > 248 && Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) < 9) glare++;
  }
  let lap = 0, lap2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const p = y * w + x; const v = 4 * gray[p] - gray[p - 1] - gray[p + 1] - gray[p - w] - gray[p + w]; lap += v; lap2 += v * v; n++; }
  const sharpness = Math.max(0, lap2 / Math.max(1, n) - (lap / Math.max(1, n)) ** 2);
  const exposure = sum / Math.max(1, w * h), contrast = Math.sqrt(Math.max(0, sum2 / Math.max(1, w * h) - exposure ** 2)), glareRatio = glare / Math.max(1, w * h);
  const score = Math.min(1, sharpness / 500) * .48 + Math.max(0, 1 - Math.abs(exposure - 128) / 160) * .2 + Math.min(1, contrast / 65) * .2 + (1 - Math.min(1, glareRatio * 8)) * .12;
  return { sharpness, exposure, contrast, glareRatio, usable: sharpness > 12 && exposure > 18 && exposure < 242 && glareRatio < .32, score };
}
