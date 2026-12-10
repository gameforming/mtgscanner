import { prepareCardImage } from './cardVision';

export interface ScanQuality {
  cardDetected: boolean;
  confidence: number;
  sharpness: number;
}

export interface CardNameOcrResult extends ScanQuality {
  text: string;
  name: string;
}

export interface CardNumberOcrResult extends ScanQuality {
  text: string;
  collectorNumber: string;
}

let workerPromise: Promise<any> | null = null;
let activeProgress: ((progress: number) => void) | undefined;

function getOcrWorker() {
  if (!workerPromise) {
    workerPromise = import('tesseract.js').then(({ createWorker }) => createWorker('eng', 1, {
      logger: (message: { status?: string; progress?: number }) => {
        if (message.status === 'recognizing text' && typeof message.progress === 'number') activeProgress?.(message.progress);
      },
    })).catch((error) => { workerPromise = null; throw error; });
  }
  return workerPromise;
}

/** Prepare OCR in the background after camera startup; never blocks camera preview. */
export function warmupCardOcr(): Promise<void> {
  return getOcrWorker().then(() => undefined);
}

async function cropRegion(blob: Blob, x: number, y: number, width: number, height: number, scale = 3): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const sourceX = Math.max(0, Math.round(bitmap.width * x));
    const sourceY = Math.max(0, Math.round(bitmap.height * y));
    const sourceWidth = Math.min(bitmap.width - sourceX, Math.max(1, Math.round(bitmap.width * width)));
    const sourceHeight = Math.min(bitmap.height - sourceY, Math.max(1, Math.round(bitmap.height * height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sourceWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Afbeelding kon niet worden verwerkt.');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.filter = 'grayscale(1) contrast(1.45) brightness(1.08)';
    context.drawImage(bitmap, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, canvas.width, canvas.height);
    context.filter = 'none';
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('Afbeelding uitsnijden is mislukt.')), 'image/jpeg', .98));
  } finally { bitmap.close(); }
}

function cleanName(value: string) {
  return value.replace(/[|]/g, 'I').replace(/[^\p{L}\p{N}',:’&. -]/gu, '').replace(/\s{2,}/g, ' ').trim();
}

function findName(text: string) {
  const lines = text.split('\n').map(cleanName).filter(Boolean);
  const blacklist = /^(creature|instant|sorcery|artifact|enchantment|legendary|planeswalker|battle|land|illustrated by|artist|copyright|magic the gathering|{)/i;
  const candidates = lines.filter(line => /[a-z\p{L}]{3,}/iu.test(line) && line.length <= 56 && !blacklist.test(line));
  const score = (value: string) =>
    (value.match(/[\p{L}]/gu) || []).length + Math.min(value.split(/\s+/).length, 4) * 2 - (/[0-9]{2,}/.test(value) ? 10 : 0);
  return candidates.sort((a, b) => score(b) - score(a))[0] || '';
}

function findCollectorNumber(text: string) {
  const normalized = text.replace(/[|]/g, 'I').replace(/[ＯО]/g, '0');
  const fraction = normalized.match(/\b((?:[a-z]{0,2}-)?\d{1,4}[a-z]?)\s*\/\s*\d{1,4}\b/i);
  if (fraction) return fraction[1].toLowerCase();

  const labeled = normalized.match(/(?:collector|number|no\.?|#)\s*[:#]?\s*((?:[a-z]{0,2}-)?\d{1,4}[a-z]?)/i);
  if (labeled) return labeled[1].toLowerCase();

  const candidates = (normalized.match(/\b(?:[a-z]{1,2}-)?\d{1,4}[a-z]?\b/gi) || [])
    .map(value => value.toLowerCase())
    .filter(value => !/^19\d{2}$/.test(value) && !/^20[0-3]\d$/.test(value));
  return candidates[0] || '';
}

async function prepare(blob: Blob, onProgress?: (progress: number) => void) {
  onProgress?.(.08);
  const result = await prepareCardImage(blob);
  onProgress?.(.32);
  const worker = await getOcrWorker();
  activeProgress = progress => onProgress?.(.32 + progress * .66);
  return { result, worker };
}

/** First pass: read only the title band. The mana value is retrieved from Scryfall after the name match. */
export async function readCardName(image: Blob, onProgress?: (progress: number) => void): Promise<CardNameOcrResult> {
  const { result, worker } = await prepare(image, onProgress);
  try {
    const titleCrop = await cropRegion(result.blob, .025, .025, .91, .155, 3.5);
    await worker.setParameters?.({ tessedit_pageseg_mode: '7', preserve_interword_spaces: '1' });
    const titleResult = await worker.recognize(titleCrop);
    onProgress?.(1);
    return {
      text: titleResult.data.text,
      name: findName(titleResult.data.text),
      cardDetected: result.detected,
      confidence: result.confidence,
      sharpness: result.sharpness,
    };
  } finally { activeProgress = undefined; }
}

/** Second pass: read only the card footer, where the collector number is printed. */
export async function readCardNumber(image: Blob, onProgress?: (progress: number) => void): Promise<CardNumberOcrResult> {
  const { result, worker } = await prepare(image, onProgress);
  try {
    const footerCrop = await cropRegion(result.blob, .015, .835, .97, .155, 3.5);
    await worker.setParameters?.({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
    const footerResult = await worker.recognize(footerCrop);
    onProgress?.(1);
    return {
      text: footerResult.data.text,
      collectorNumber: findCollectorNumber(footerResult.data.text),
      cardDetected: result.detected,
      confidence: result.confidence,
      sharpness: result.sharpness,
    };
  } finally { activeProgress = undefined; }
}
