import { prepareCardImage } from './cardVision';

export interface ScanQuality { cardDetected: boolean; confidence: number; sharpness: number; }
export interface CardNameOcrResult extends ScanQuality { text: string; name: string; }
export interface CardNumberOcrResult extends ScanQuality { text: string; collectorNumber: string; }

type OcrWorker = { recognize: (image: Blob) => Promise<{ data: { text: string; confidence?: number } }>; setParameters?: (params: Record<string, string>) => Promise<void> };
let workerPromise: Promise<OcrWorker> | null = null;
let activeProgress: ((progress: number) => void) | undefined;

function getOcrWorker(): Promise<OcrWorker> {
  if (!workerPromise) {
    workerPromise = import('tesseract.js').then(async ({ createWorker }) => await createWorker('eng', 1, {
      logger: (message: { status?: string; progress?: number }) => {
        if (message.status === 'recognizing text' && typeof message.progress === 'number') activeProgress?.(message.progress);
      },
    }) as unknown as OcrWorker).catch((error) => { workerPromise = null; throw error; });
  }
  return workerPromise;
}
export function warmupCardOcr(): Promise<void> { return getOcrWorker().then(() => undefined); }

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Afbeelding kon niet worden verwerkt.')), 'image/png'));
}

/** Produce several title/footer variants. Local illumination normalization removes shadows;
 * adaptive thresholding helps with glare, dark sleeves and uneven classroom lighting. */
async function makeOcrVariants(source: Blob, x: number, y: number, width: number, height: number): Promise<Blob[]> {
  const bitmap = await createImageBitmap(source);
  try {
    const sx = Math.max(0, Math.round(bitmap.width * x));
    const sy = Math.max(0, Math.round(bitmap.height * y));
    const sw = Math.min(bitmap.width - sx, Math.max(1, Math.round(bitmap.width * width)));
    const sh = Math.min(bitmap.height - sy, Math.max(1, Math.round(bitmap.height * height)));
    const scale = Math.max(4, Math.min(7, 1500 / Math.max(sw, sh)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(sw * scale); canvas.height = Math.round(sh * scale);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Afbeelding kon niet worden verwerkt.');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const { data, width: w, height: h } = image;
    const gray = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) gray[p] = Math.round(.299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2]);

    // Variant 1: shadow-compensated grayscale using a coarse local illumination map.
    const small = document.createElement('canvas'); small.width = Math.max(8, Math.round(w / 28)); small.height = Math.max(8, Math.round(h / 28));
    const sm = small.getContext('2d', { willReadFrequently: true });
    if (!sm) throw new Error('Schaduwcorrectie niet beschikbaar.');
    sm.drawImage(canvas, 0, 0, small.width, small.height);
    const illumination = sm.getImageData(0, 0, small.width, small.height).data;
    const corrected = ctx.createImageData(w, h);
    for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
      const p = yy * w + xx;
      const bx = Math.min(small.width - 1, Math.floor(xx / 28));
      const by = Math.min(small.height - 1, Math.floor(yy / 28));
      const bi = (by * small.width + bx) * 4;
      const light = Math.max(35, .299 * illumination[bi] + .587 * illumination[bi + 1] + .114 * illumination[bi + 2]);
      const value = Math.max(0, Math.min(255, (gray[p] / light) * 150));
      const i = p * 4; corrected.data[i] = corrected.data[i + 1] = corrected.data[i + 2] = value; corrected.data[i + 3] = 255;
    }
    ctx.putImageData(corrected, 0, 0);
    const shadowCorrected = await canvasBlob(canvas);

    // Variant 2: adaptive local threshold; ignores large lighting gradients.
    const integral = new Float64Array((w + 1) * (h + 1));
    for (let yy = 1; yy <= h; yy++) {
      let row = 0;
      for (let xx = 1; xx <= w; xx++) { row += gray[(yy - 1) * w + xx - 1]; integral[yy * (w + 1) + xx] = integral[(yy - 1) * (w + 1) + xx] + row; }
    }
    const threshold = ctx.createImageData(w, h);
    const radius = Math.max(12, Math.round(Math.min(w, h) * .055));
    for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
      const x1 = Math.max(0, xx - radius), y1 = Math.max(0, yy - radius), x2 = Math.min(w - 1, xx + radius), y2 = Math.min(h - 1, yy + radius);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      const sum = integral[(y2 + 1) * (w + 1) + x2 + 1] - integral[y1 * (w + 1) + x2 + 1] - integral[(y2 + 1) * (w + 1) + x1] + integral[y1 * (w + 1) + x1];
      const value = gray[yy * w + xx] > sum / area - 8 ? 255 : 0;
      const i = (yy * w + xx) * 4; threshold.data[i] = threshold.data[i + 1] = threshold.data[i + 2] = value; threshold.data[i + 3] = 255;
    }
    ctx.putImageData(threshold, 0, 0);
    const binary = await canvasBlob(canvas);

    // Variant 3: normal high-resolution grayscale with mild contrast; robust fallback.
    ctx.filter = 'grayscale(1) contrast(1.35) brightness(1.06)';
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    ctx.filter = 'none';
    const normal = await canvasBlob(canvas);
    return [shadowCorrected, normal, binary];
  } finally { bitmap.close(); }
}

function cleanName(value: string): string {
  return value.normalize('NFKC').replace(/[|]/g, 'I').replace(/[{}<>()[\]_*~`^=+\\/]/g, ' ')
    .replace(/[^\p{L}\p{N}',:’&. -]/gu, ' ').replace(/\s{2,}/g, ' ').trim()
    .replace(/^[\s.,:;\-]+|[\s.,:;\-]+$/g, '');
}
function findName(text: string): string {
  const blacklist = /^(creature|instant|sorcery|artifact|enchantment|legendary|planeswalker|battle|land|illustrated by|artist|copyright|magic the gathering|token|{)/i;
  const candidates = text.split('\n').map(cleanName).filter(line => /[a-z\p{L}]{2,}/iu.test(line) && line.length >= 3 && line.length <= 56 && !blacklist.test(line));
  const score = (s: string) => {
    const letters = (s.match(/[\p{L}]/gu) || []).length;
    const words = s.split(/\s+/).length;
    const garbage = (s.match(/[^\p{L}\p{N}'& -]/gu) || []).length;
    return letters * 2 + Math.min(words, 5) * 3 - garbage * 5 - (/[0-9]{2,}/.test(s) ? 15 : 0);
  };
  return candidates.sort((a, b) => score(b) - score(a))[0] || '';
}
function findCollectorNumber(text: string): string {
  const normalized = text.replace(/[|]/g, 'I').replace(/[ＯО]/g, '0');
  const fraction = normalized.match(/\b((?:[a-z]{0,2}-)?\d{1,4}[a-z]?)\s*\/\s*\d{1,4}\b/i);
  if (fraction) return fraction[1].toLowerCase();
  const labeled = normalized.match(/(?:collector|number|no\.?|#)\s*[:#]?\s*((?:[a-z]{0,2}-)?\d{1,4}[a-z]?)/i);
  if (labeled) return labeled[1].toLowerCase();
  return (normalized.match(/\b(?:[a-z]{1,2}-)?\d{1,4}[a-z]?\b/gi) || []).map(v => v.toLowerCase()).find(v => !/^19\d{2}$/.test(v) && !/^20[0-3]\d$/.test(v)) || '';
}

async function prepare(blob: Blob, onProgress?: (progress: number) => void) {
  onProgress?.(.06);
  const result = await prepareCardImage(blob);
  onProgress?.(.22);
  const worker = await getOcrWorker();
  activeProgress = progress => onProgress?.(.22 + progress * .72);
  return { result, worker };
}
async function recognizeBest(variants: Blob[], worker: OcrWorker, mode: 'name' | 'number', onProgress?: (progress: number) => void) {
  const results: Array<{ text: string; confidence: number; value: string }> = [];
  await worker.setParameters?.({ tessedit_pageseg_mode: mode === 'name' ? '7' : '6', preserve_interword_spaces: '1', user_defined_dpi: '300' });
  for (let i = 0; i < variants.length; i++) {
    const r = await worker.recognize(variants[i]);
    const text = r.data.text || '';
    const value = mode === 'name' ? findName(text) : findCollectorNumber(text);
    const confidence = Number(r.data.confidence || 0);
    const quality = value.length * 2 + confidence * .08 - (text.match(/[{}<>]/g) || []).length * 2;
    results.push({ text, confidence: quality, value });
    onProgress?.(.3 + ((i + 1) / variants.length) * .66);
    if (mode === 'name' && value.length >= 4 && confidence >= 75 && !/[{}<>]/.test(value)) break;
  }
  results.sort((a, b) => b.confidence - a.confidence);
  return results[0] || { text: '', confidence: 0, value: '' };
}

export async function readCardName(image: Blob, onProgress?: (progress: number) => void): Promise<CardNameOcrResult> {
  const { result, worker } = await prepare(image, onProgress);
  try {
    const variants = await makeOcrVariants(result.blob, .025, .025, .91, .155);
    const best = await recognizeBest(variants, worker, 'name', onProgress);
    onProgress?.(1);
    return { text: best.text, name: best.value, cardDetected: result.detected, confidence: result.confidence, sharpness: result.sharpness };
  } finally { activeProgress = undefined; }
}
export async function readCardNumber(image: Blob, onProgress?: (progress: number) => void): Promise<CardNumberOcrResult> {
  const { result, worker } = await prepare(image, onProgress);
  try {
    const variants = await makeOcrVariants(result.blob, .015, .835, .97, .155);
    const best = await recognizeBest(variants, worker, 'number', onProgress);
    onProgress?.(1);
    return { text: best.text, collectorNumber: best.value, cardDetected: result.detected, confidence: result.confidence, sharpness: result.sharpness };
  } finally { activeProgress = undefined; }
}
