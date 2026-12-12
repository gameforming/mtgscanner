import { prepareCardImage } from './cardVision';
import { buildEnhancedViews } from './scanEnhance';
import { chooseOcrConsensus } from './scanConsensus';
import { bestOcrNameCandidate } from './scanNameRecovery';

export interface ScanQuality { cardDetected: boolean; confidence: number; sharpness: number; }
export interface CardNameOcrResult extends ScanQuality { text: string; name: string; }
export interface CardNumberOcrResult extends ScanQuality { text: string; collectorNumber: string; }

type OcrWorker = {
  recognize: (image: Blob) => Promise<{ data: { text: string; confidence?: number } }>;
  setParameters?: (params: Record<string, string>) => Promise<void>;
};
type WorkerEntry = {
  busy: boolean;
  worker: OcrWorker | null;
  promise: Promise<OcrWorker>;
  onProgress?: (progress: number) => void;
};

// A small worker pool lets two captured cards be analysed in the background
// while the camera remains free to capture the next card. Lower-core devices
// use one worker to avoid exhausting RAM.
const workerPool: WorkerEntry[] = [];
const workerWaiters: Array<(entry: WorkerEntry) => void> = [];
function workerLimit() {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  return cores >= 4 ? 2 : 1;
}

function createWorkerEntry(): WorkerEntry {
  const entry: WorkerEntry = { busy: true, worker: null, promise: Promise.resolve(null as unknown as OcrWorker) };
  entry.promise = import('tesseract.js').then(async ({ createWorker }) => await createWorker('eng', 1, {
    logger: (message: { status?: string; progress?: number }) => {
      if (message.status === 'recognizing text' && typeof message.progress === 'number') entry.onProgress?.(message.progress);
    },
  }) as unknown as OcrWorker).then((worker) => {
    entry.worker = worker;
    return worker;
  }).catch((error) => {
    const index = workerPool.indexOf(entry);
    if (index >= 0) workerPool.splice(index, 1);
    throw error;
  });
  workerPool.push(entry);
  return entry;
}

async function acquireWorker(onProgress?: (progress: number) => void): Promise<{ entry: WorkerEntry; worker: OcrWorker }> {
  let entry = workerPool.find((candidate) => !candidate.busy);
  if (entry) {
    entry.busy = true;
  } else if (workerPool.length < workerLimit()) {
    entry = createWorkerEntry();
  } else {
    entry = await new Promise<WorkerEntry>((resolve) => workerWaiters.push(resolve));
    entry.busy = true;
  }
  entry.onProgress = onProgress;
  try {
    const worker = await entry.promise;
    return { entry, worker };
  } catch (error) {
    releaseWorker(entry);
    throw error;
  }
}

function releaseWorker(entry: WorkerEntry) {
  entry.onProgress = undefined;
  if (!workerPool.includes(entry)) {
    const waiting = workerWaiters.shift();
    if (waiting) waiting(createWorkerEntry());
    return;
  }
  const next = workerWaiters.shift();
  if (next) {
    entry.busy = true;
    next(entry);
  } else {
    entry.busy = false;
  }
}

export async function warmupCardOcr(): Promise<void> {
  const { entry } = await acquireWorker();
  releaseWorker(entry);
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
  onProgress?.(.04);
  const result = await prepareCardImage(blob);
  onProgress?.(.20);
  const lease = await acquireWorker((progress) => onProgress?.(.20 + progress * .74));
  return { result, ...lease };
}

async function recognizeBest(
  variants: Array<Blob | { blob: Blob; psm?: '6' | '7' | '11' }>,
  worker: OcrWorker,
  mode: 'name' | 'number',
  onProgress?: (progress: number) => void,
) {
  const votes: Array<{ text: string; confidence: number; value: string; view: number }> = [];
  const started = performance.now();
  const total = Math.min(variants.length, 8);
  for (let i = 0; i < total; i++) {
    if (performance.now() - started > 6800) break;
    try {
      const variant = variants[i];
      const blob = variant instanceof Blob ? variant : variant.blob;
      const psm = variant instanceof Blob ? (mode === 'name' ? '7' : '6') : (variant.psm || (mode === 'name' ? '7' : '6'));
      await worker.setParameters?.({ tessedit_pageseg_mode: psm, preserve_interword_spaces: '1', user_defined_dpi: '300' });
      const remaining = Math.max(250, 7000 - (performance.now() - started));
      let timeoutId = 0;
      const timeout = new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(() => reject(new Error('OCR time budget reached')), remaining);
      });
      const result = await Promise.race([worker.recognize(blob), timeout]).finally(() => window.clearTimeout(timeoutId));
      const text = result.data.text || '';
      const value = mode === 'name' ? findName(text) : findCollectorNumber(text);
      const confidence = Number(result.data.confidence || 0) - (text.match(/[{}<>]/g) || []).length * 3;
      votes.push({ text, confidence, value, view: i });
    } catch (error) {
      if (performance.now() - started > 6800) break;
      console.info('Een OCR-beeldvariant is overgeslagen.', error);
    }
    onProgress?.(.24 + ((i + 1) / total) * .72);
  }
  return chooseOcrConsensus(votes);
}

export async function readCardName(image: Blob, onProgress?: (progress: number) => void): Promise<CardNameOcrResult> {
  const { result, worker, entry } = await prepare(image, onProgress);
  try {
    const [wideTop, upsideDown] = await Promise.all([
      buildEnhancedViews(result.blob, { x: .012, y: .012, width: .965, height: .225 }),
      buildEnhancedViews(result.blob, { x: .012, y: .765, width: .965, height: .225 }, true),
    ]);
    const variants: Array<{ blob: Blob; psm: '6' | '7' | '11' }> = [
      { blob: wideTop[0], psm: '7' }, { blob: wideTop[1], psm: '6' },
      { blob: wideTop[2], psm: '11' }, { blob: wideTop[3], psm: '6' },
      { blob: upsideDown[0], psm: '7' }, { blob: upsideDown[1], psm: '6' },
      { blob: upsideDown[2], psm: '11' }, { blob: upsideDown[3], psm: '6' },
    ];
    const best = await recognizeBest(variants, worker, 'name', onProgress);
    onProgress?.(1);
    return { text: best.text, name: best.value, cardDetected: result.detected, confidence: result.confidence, sharpness: result.sharpness };
  } finally { releaseWorker(entry); }
}

export async function readCardNumber(image: Blob, onProgress?: (progress: number) => void): Promise<CardNumberOcrResult> {
  const { result, worker, entry } = await prepare(image, onProgress);
  try {
    const [bottom, invertedTop] = await Promise.all([
      buildEnhancedViews(result.blob, { x: .015, y: .835, width: .97, height: .155 }),
      buildEnhancedViews(result.blob, { x: .015, y: .015, width: .97, height: .155 }, true),
    ]);
    const variants = [...bottom.slice(0, 3), ...invertedTop.slice(0, 3)];
    const best = await recognizeBest(variants, worker, 'number', onProgress);
    onProgress?.(1);
    return { text: best.text, collectorNumber: best.value, cardDetected: result.detected, confidence: result.confidence, sharpness: result.sharpness };
  } finally { releaseWorker(entry); }
}
