import { prepareCardImage } from './cardVision';
import { buildEnhancedViews } from './scanEnhance';
import { chooseOcrConsensus } from './scanConsensus';
import { bestOcrNameCandidate } from './scanNameRecovery';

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
  return buildEnhancedViews(source, { x, y, width, height });
}

function findName(text: string): string {
  return bestOcrNameCandidate(text);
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
async function recognizeBest(variants: Array<Blob | { blob: Blob; psm?: '6' | '7' | '11' }>, worker: OcrWorker, mode: 'name' | 'number', onProgress?: (progress: number) => void) {
  const votes: Array<{ text: string; confidence: number; value: string; view: number }> = [];
  const started = performance.now();
  await worker.setParameters?.({ tessedit_pageseg_mode: mode === 'name' ? '7' : '6', preserve_interword_spaces: '1', user_defined_dpi: '300' });
  // Complementary crops and segmentation modes; stop at the hard OCR budget.
  for (let i = 0; i < Math.min(variants.length, 8); i++) {
    if (performance.now() - started > 6200) break;
    try {
      const variant = variants[i];
      const blob = variant instanceof Blob ? variant : variant.blob;
      const psm = variant instanceof Blob ? (mode === 'name' ? '7' : '6') : (variant.psm || (mode === 'name' ? '7' : '6'));
      await worker.setParameters?.({ tessedit_pageseg_mode: psm, preserve_interword_spaces: '1', user_defined_dpi: '300' });
      const remaining = Math.max(250, 6500 - (performance.now() - started));
      let timeoutId = 0;
      const timeout = new Promise<never>((_, reject) => { timeoutId = window.setTimeout(() => reject(new Error('OCR time budget reached')), remaining); });
      const result = await Promise.race([worker.recognize(blob), timeout]).finally(() => window.clearTimeout(timeoutId));
      const text = result.data.text || '';
      const value = mode === 'name' ? findName(text) : findCollectorNumber(text);
      const confidence = Number(result.data.confidence || 0) - (text.match(/[{}<>]/g) || []).length * 3;
      votes.push({ text, confidence, value, view: i });
    } catch (error) {
      if (performance.now() - started > 6200) break;
      console.info('Een OCR-beeldvariant is overgeslagen.', error);
    }
    onProgress?.(.3 + ((i + 1) / Math.min(variants.length, 8)) * .66);
    // One high-confidence candidate is not enough: collect at least two independent views for voting.
  }
  const chosen = chooseOcrConsensus(votes);
  return { text: chosen.text, confidence: chosen.confidence, value: chosen.value };
}

export async function readCardName(image: Blob, onProgress?: (progress: number) => void): Promise<CardNameOcrResult> {
  const { result, worker } = await prepare(image, onProgress);
  try {
    // The title bar is deliberately sampled with several crop heights. Some
    // frames put descenders/second title words close to the lower edge; a tight
    // crop can silently turn "Dain Ironfoot" into only "Dain".
    const [wideTop, upsideDown] = await Promise.all([
      buildEnhancedViews(result.blob, { x: .012, y: .012, width: .965, height: .225 }),
      buildEnhancedViews(result.blob, { x: .012, y: .765, width: .965, height: .225 }, true),
    ]);
    const variants: Array<{ blob: Blob; psm: '6' | '7' | '11' }> = [
      { blob: wideTop[0], psm: '7' },
      { blob: wideTop[1], psm: '6' },
      { blob: wideTop[2], psm: '11' },
      { blob: wideTop[3], psm: '6' },
      { blob: upsideDown[0], psm: '7' },
      { blob: upsideDown[1], psm: '6' },
      { blob: upsideDown[2], psm: '11' },
      { blob: upsideDown[3], psm: '6' },
    ];
    const best = await recognizeBest(variants, worker, 'name', onProgress);
    onProgress?.(1);
    return { text: best.text, name: best.value, cardDetected: result.detected, confidence: result.confidence, sharpness: result.sharpness };
  } finally { activeProgress = undefined; }
}
export async function readCardNumber(image: Blob, onProgress?: (progress: number) => void): Promise<CardNumberOcrResult> {
  const { result, worker } = await prepare(image, onProgress);
  try {
    const [bottom, invertedTop] = await Promise.all([
      buildEnhancedViews(result.blob, { x: .015, y: .835, width: .97, height: .155 }),
      buildEnhancedViews(result.blob, { x: .015, y: .015, width: .97, height: .155 }, true),
    ]);
    const variants = [...bottom.slice(0, 3), ...invertedTop.slice(0, 3)];
    const best = await recognizeBest(variants, worker, 'number', onProgress);
    onProgress?.(1);
    return { text: best.text, collectorNumber: best.value, cardDetected: result.detected, confidence: result.confidence, sharpness: result.sharpness };
  } finally { activeProgress = undefined; }
}
