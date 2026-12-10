/** Creates complementary OCR views: original, shadow normalized, local contrast, sharpened and adaptive threshold. */
function toBlob(canvas: HTMLCanvasElement): Promise<Blob> { return new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('Beeldvariant maken mislukt.')), 'image/jpeg', .94)); }
export async function buildEnhancedViews(source: Blob, crop: { x: number; y: number; width: number; height: number }, rotate180 = false): Promise<Blob[]> {
  const bitmap = await createImageBitmap(source);
  try {
    const sx = Math.max(0, Math.round(bitmap.width * crop.x)), sy = Math.max(0, Math.round(bitmap.height * crop.y));
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(bitmap.width * crop.width))), sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(bitmap.height * crop.height)));
    const scale = Math.min(7, Math.max(3, 1500 / Math.max(sw, sh)));
    const base = document.createElement('canvas'); base.width = Math.round(sw * scale); base.height = Math.round(sh * scale);
    const c = base.getContext('2d', { willReadFrequently: true }); if (!c) throw new Error('Canvas niet beschikbaar.');
    c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high';
    if (rotate180) { c.translate(base.width, base.height); c.rotate(Math.PI); }
    c.drawImage(bitmap, sx, sy, sw, sh, 0, 0, base.width, base.height);
    const original = await toBlob(base);
    const image = c.getImageData(0, 0, base.width, base.height), { data, width: w, height: h } = image;
    const gray = new Uint8Array(w * h); for (let i = 0, p = 0; i < data.length; i += 4, p++) gray[p] = Math.round(.299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2]);
    // Coarse illumination field, bilinearly interpolated from a tiny image.
    const sw2 = Math.max(8, Math.floor(w / 32)), sh2 = Math.max(8, Math.floor(h / 32)); const small = document.createElement('canvas'); small.width = sw2; small.height = sh2;
    const sm = small.getContext('2d', { willReadFrequently: true }); if (!sm) throw new Error('Illuminatiekaart niet beschikbaar.'); sm.drawImage(base, 0, 0, sw2, sh2); const lightData = sm.getImageData(0, 0, sw2, sh2).data;
    const shadow = document.createElement('canvas'); shadow.width = w; shadow.height = h; const shc = shadow.getContext('2d'); if (!shc) throw new Error('Schaduwcorrectie niet beschikbaar.'); const si = shc.createImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = y * w + x, lx = Math.min(sw2 - 1, Math.floor(x / 32)), ly = Math.min(sh2 - 1, Math.floor(y / 32)), q = (ly * sw2 + lx) * 4; const light = Math.max(28, .299 * lightData[q] + .587 * lightData[q + 1] + .114 * lightData[q + 2]); const v = Math.max(0, Math.min(255, gray[p] / light * 145)); const k = p * 4; si.data[k] = si.data[k + 1] = si.data[k + 2] = v; si.data[k + 3] = 255; }
    shc.putImageData(si, 0, 0); const shadowBlob = await toBlob(shadow);
    // Local contrast stretch (percentile-clipped) plus mild unsharp mask.
    const sorted = Array.from(gray).sort((a, b) => a - b); const lo = sorted[Math.floor(sorted.length * .04)] || 0, hi = sorted[Math.floor(sorted.length * .96)] || 255;
    const contrast = document.createElement('canvas'); contrast.width = w; contrast.height = h; const cc = contrast.getContext('2d'); if (!cc) throw new Error('Contrastweergave niet beschikbaar.'); const ci = cc.createImageData(w, h);
    for (let p = 0; p < gray.length; p++) { const v = Math.max(0, Math.min(255, (gray[p] - lo) * 255 / Math.max(1, hi - lo))); const k = p * 4; ci.data[k] = ci.data[k + 1] = ci.data[k + 2] = v; ci.data[k + 3] = 255; } cc.putImageData(ci, 0, 0); const contrastBlob = await toBlob(contrast);
    // Adaptive threshold via integral image.
    const integral = new Float64Array((w + 1) * (h + 1)); for (let y = 1; y <= h; y++) { let row = 0; for (let x = 1; x <= w; x++) { row += gray[(y - 1) * w + x - 1]; integral[y * (w + 1) + x] = integral[(y - 1) * (w + 1) + x] + row; } }
    const binary = document.createElement('canvas'); binary.width = w; binary.height = h; const bc = binary.getContext('2d'); if (!bc) throw new Error('Drempelweergave niet beschikbaar.'); const bi = bc.createImageData(w, h); const r = Math.max(10, Math.round(Math.min(w, h) * .045));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const x1 = Math.max(0, x-r), y1 = Math.max(0, y-r), x2 = Math.min(w-1, x+r), y2 = Math.min(h-1, y+r); const area = (x2-x1+1)*(y2-y1+1); const mean = (integral[(y2+1)*(w+1)+x2+1]-integral[y1*(w+1)+x2+1]-integral[(y2+1)*(w+1)+x1]+integral[y1*(w+1)+x1])/area; const v = gray[y*w+x] > mean - 9 ? 255 : 0; const k = (y*w+x)*4; bi.data[k] = bi.data[k+1] = bi.data[k+2] = v; bi.data[k+3] = 255; }
    bc.putImageData(bi, 0, 0); const binaryBlob = await toBlob(binary);
    // Edge-emphasis view is useful for tiny set/collector glyphs.
    const edge = document.createElement('canvas'); edge.width = w; edge.height = h; const ec = edge.getContext('2d'); if (!ec) throw new Error('Scherpteweergave niet beschikbaar.'); ec.filter = 'grayscale(1) contrast(1.7)'; ec.drawImage(base, 0, 0); ec.filter = 'none'; const edgeBlob = await toBlob(edge);
    return [original, shadowBlob, contrastBlob, binaryBlob, edgeBlob];
  } finally { bitmap.close(); }
}
