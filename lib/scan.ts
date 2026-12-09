import { prepareCardImage } from './cardVision';

export interface OcrResult {
  text: string;
  name: string;
  collectorNumber: string;
  cardDetected: boolean;
  confidence: number;
  sharpness: number;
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

async function cropImage(blob: Blob, top: number, height: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    const sourceHeight = Math.max(1, Math.round(bitmap.height * height));
    canvas.width = Math.max(1, Math.round(bitmap.width * 2));
    canvas.height = Math.max(1, Math.round(sourceHeight * 2));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Afbeelding kon niet worden verwerkt.');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.filter = 'grayscale(1) contrast(1.3) brightness(1.05)';
    context.drawImage(bitmap, 0, Math.round(bitmap.height * top), bitmap.width, sourceHeight, 0, 0, canvas.width, canvas.height);
    context.filter = 'none';
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('Afbeelding uitsnijden is mislukt.')), 'image/jpeg', .97));
  } finally { bitmap.close(); }
}

function cleanName(value: string) {
  return value.replace(/[|]/g, 'I').replace(/[^\p{L}\p{N}',:’&. -]/gu, '').replace(/\s{2,}/g, ' ').trim();
}

function findName(text: string) {
  const lines = text.split('\n').map(cleanName).filter(Boolean);
  const blacklist = /^(creature|instant|sorcery|artifact|enchantment|legendary|planeswalker|battle|land|illustrated by|artist|copyright|magic the gathering)\b/i;
  const candidates = lines.filter(line => /[a-z\p{L}]{3,}/iu.test(line) && line.length <= 56 && !blacklist.test(line));
  const score = (value: string) => (value.match(/[\p{L}]/gu) || []).length + Math.min(value.split(/\s+/).length, 4) * 2 - (/[0-9]{2,}/.test(value) ? 10 : 0);
  return candidates.sort((a, b) => score(b) - score(a))[0] || '';
}

function findCollectorNumber(text: string) {
  const normalized = text.replace(/[|]/g, 'I');
  const fraction = normalized.match(/\b(\d{1,4}[a-z]?)\s*\/\s*\d{1,4}\b/i);
  if (fraction) return fraction[1].toLowerCase();
  const candidates = (normalized.match(/\b\d{1,4}[a-z]?\b/gi) || []).map(value => value.toLowerCase())
    .filter(value => !/^19\d{2}$/.test(value) && !/^20[0-3]\d$/.test(value));
  return candidates[0] || '';
}

export async function readCard(image: Blob, onProgress?: (progress: number) => void): Promise<OcrResult> {
  onProgress?.(.01);
  const prepared = await prepareCardImage(image);
  const worker = await getOcrWorker();
  let progressBase = .08;
  let progressSpan = .42;
  activeProgress = progress => onProgress?.(progressBase + progress * progressSpan);
  try {
    const titleCrop = await cropImage(prepared.blob, .035, .205);
    const titleResult = await worker.recognize(titleCrop);
    const name = findName(titleResult.data.text);
    progressBase = .5;
    progressSpan = .25;
    activeProgress?.(1);
    const footerCrop = await cropImage(prepared.blob, .875, .125);
    const footerResult = await worker.recognize(footerCrop);
    let collectorNumber = findCollectorNumber(footerResult.data.text);
    progressBase = .76;
    progressSpan = .22;
    let fullText = `--- CARD TITLE ---\n${titleResult.data.text}\n--- CARD FOOTER ---\n${footerResult.data.text}`;
    let finalName = name;
    if (!finalName || !collectorNumber) {
      const fullResult = await worker.recognize(prepared.blob);
      fullText += `\n--- FULL CARD ---\n${fullResult.data.text}`;
      if (!finalName) finalName = findName(fullResult.data.text);
      if (!collectorNumber) collectorNumber = findCollectorNumber(fullResult.data.text);
    }
    onProgress?.(1);
    return {
      text: fullText, name: finalName, collectorNumber,
      cardDetected: prepared.detected, confidence: prepared.confidence, sharpness: prepared.sharpness,
    };
  } finally { activeProgress = undefined; }
}
