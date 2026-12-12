import { PaddleOCR } from '@paddleocr/paddleocr-js';

export type PaddleOcrState = 'idle' | 'downloading' | 'initializing' | 'ready' | 'fallback' | 'error';
export type PaddleOcrStatus = {
  state: PaddleOcrState;
  progress: number;
  message: string;
};

export type PaddleOcrLine = {
  text: string;
  score: number;
  poly?: number[][];
};

export type PaddleOcrImageResult = {
  items: PaddleOcrLine[];
  metrics?: { detMs?: number; recMs?: number; totalMs?: number; detectedBoxes?: number; recognizedCount?: number };
  runtime?: unknown;
};

type PaddleEngine = Awaited<ReturnType<typeof PaddleOCR.create>>;

const MODELS = [
  {
    name: 'PP-OCRv6_small_det',
    url: '/models/PP-OCRv6_small_det.tar',
    minBytes: 1_000_000,
    progressStart: 5,
    progressSpan: 36,
  },
  {
    name: 'PP-OCRv6_small_rec',
    url: '/models/PP-OCRv6_small_rec.tar',
    minBytes: 3_000_000,
    progressStart: 42,
    progressSpan: 36,
  },
] as const;

const CACHE_NAME = 'mtgscanner-paddle-ocr-v1';
const PREDICT_OPTIONS = {
  textDetBoxThresh: 0.4,
  textRecScoreThresh: 0.12,
  textDetMaxSideLimit: 2400,
};

let status: PaddleOcrStatus = {
  state: 'idle',
  progress: 0,
  message: 'PP-OCRv6 wordt geladen zodra je de scanner opent.',
};
let enginePromise: Promise<PaddleEngine> | null = null;
let activeEngine: PaddleEngine | null = null;
let activeRuntime: 'worker' | 'main' = 'worker';
type PredictionRequest = {
  images: Blob[];
  results: (PaddleOcrImageResult | undefined)[];
  remaining: number;
  settled: boolean;
  resolve: (value: PaddleOcrImageResult[]) => void;
  reject: (reason?: unknown) => void;
};

type PredictionItem = { request: PredictionRequest; index: number; image: Blob };

// One local ONNX worker is shared by up to five scan jobs. Requests arriving
// within a short window are combined into a single predict() batch instead of
// spawning five copies of the model (which would multiply RAM usage).
const pendingPredictions: PredictionRequest[] = [];
const PREDICTION_BATCH_WINDOW_MS = 18;
const PREDICTION_BATCH_MAX_IMAGES = 12;
const ENGINE_INIT_TIMEOUT_MS = 120_000;
const PREDICTION_TIMEOUT_MS = 90_000;
const ENGINE_DISPOSE_TIMEOUT_MS = 5_000;
let engineGeneration = 0;
let predictionFlushTimer: number | null = null;
let predictionFlushRunning = false;
const listeners = new Set<(next: PaddleOcrStatus) => void>();

function publish(next: Partial<PaddleOcrStatus>) {
  status = { ...status, ...next };
  for (const listener of listeners) listener(status);
}

export function getCardOcrStatus(): PaddleOcrStatus {
  return status;
}

export function subscribeCardOcrStatus(listener: (next: PaddleOcrStatus) => void): () => void {
  listeners.add(listener);
  listener(status);
  return () => listeners.delete(listener);
}

class OcrTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new OcrTimeoutError(message)), timeoutMs);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error); },
    );
  });
}

async function disposeEngine(engine: PaddleEngine | null): Promise<void> {
  if (!engine) return;
  try {
    await withTimeout(Promise.resolve(engine.dispose()), ENGINE_DISPOSE_TIMEOUT_MS, 'OCR-worker afsluiten duurde te lang.');
  } catch (error) {
    console.warn('OCR-worker kon niet netjes worden afgesloten.', error);
  }
}

function tarString(bytes: Uint8Array, start: number, length: number): string {
  return new TextDecoder().decode(bytes.subarray(start, start + length)).split('\0')[0].trim();
}

async function validateModelTar(blob: Blob, expectedModelName: string): Promise<void> {
  if (blob.size < 512_000) {
    throw new Error(`${expectedModelName}: modelbestand is te klein (${blob.size} bytes). Controleer de GitHub-upload.`);
  }

  // Validate the uncompressed USTAR archive ourselves. This catches HTML 404
  // pages, ZIP/GZIP files, missing entries, and wrong model names before ONNX.
  const buffer = await blob.arrayBuffer();
  {
    const bytes = new Uint8Array(buffer);
    let hasOnnx = false;
    let yaml = '';
    let offset = 0;
    let entries = 0;

    while (offset + 512 <= bytes.length) {
      const header = bytes.subarray(offset, offset + 512);
      if (header.every((value) => value === 0)) break;

      const filename = tarString(header, 0, 100);
      const rawSize = tarString(header, 124, 12).replace(/\0/g, '').trim();
      const size = Number.parseInt(rawSize || '0', 8);
      if (!filename || !Number.isFinite(size) || size < 0) {
        throw new Error(`${expectedModelName}: ongeldig TAR-archief. Maak het archief opnieuw als USTAR.`);
      }

      entries++;
      const dataStart = offset + 512;
      const dataEnd = dataStart + size;
      if (dataEnd > bytes.length) throw new Error(`${expectedModelName}: TAR-archief is afgebroken.`);
      const base = filename.split('/').pop();
      if (base === 'inference.onnx') hasOnnx = true;
      if (base === 'inference.yml') yaml = new TextDecoder().decode(bytes.subarray(dataStart, dataEnd));
      offset = dataStart + Math.ceil(size / 512) * 512;
    }

    const nameMatch = yaml.match(/^\s*model_name\s*:\s*["']?([^\s"'#]+)["']?\s*$/m);
    if (!entries || !hasOnnx || !yaml) {
      throw new Error(`${expectedModelName}: TAR moet inference.onnx en inference.yml bevatten.`);
    }
    if (nameMatch?.[1] !== expectedModelName) {
      throw new Error(`${expectedModelName}: model_name in inference.yml is '${nameMatch?.[1] || 'niet gevonden'}'. De modelnaam moet exact overeenkomen.`);
    }
  }
}

async function cacheStorage(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  try { return await caches.open(CACHE_NAME); } catch { return null; }
}

async function blobFromResponse(response: Response, progressStart: number, progressSpan: number, label: string): Promise<Blob> {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (!response.body) {
    const blob = await response.blob();
    publish({ progress: progressStart + progressSpan, message: `${label} gedownload (${(blob.size / 1024 / 1024).toFixed(1)} MB).` });
    return blob;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    received += value.byteLength;
    if (contentLength > 0) {
      const part = Math.min(1, received / contentLength);
      publish({
        progress: Math.round(progressStart + progressSpan * part),
        message: `${label} downloaden: ${(received / 1024 / 1024).toFixed(1)} / ${(contentLength / 1024 / 1024).toFixed(1)} MB`,
      });
    } else {
      publish({ progress: Math.min(progressStart + progressSpan - 1, progressStart + Math.floor(received / 500_000)), message: `${label} downloaden: ${(received / 1024 / 1024).toFixed(1)} MB` });
    }
  }
  const joined = new Uint8Array(received);
  let position = 0;
  for (const chunk of chunks) {
    joined.set(chunk, position);
    position += chunk.byteLength;
  }
  return new Blob([joined.buffer], { type: 'application/x-tar' });
}

async function getModelBlob(model: typeof MODELS[number], cache: Cache | null): Promise<Blob> {
  const absoluteUrl = new URL(model.url, window.location.origin).toString();
  if (cache) {
    try {
      const cachedResponse = await cache.match(absoluteUrl);
      if (cachedResponse) {
        const cachedBlob = await cachedResponse.blob();
        try {
          await validateModelTar(cachedBlob, model.name);
          publish({ progress: model.progressStart + model.progressSpan, message: `${model.name}: uit lokale browsercache geladen.` });
          return cachedBlob;
        } catch {
          await cache.delete(absoluteUrl);
        }
      }
    } catch { /* Cache Storage may be disabled or full; network path remains available. */ }
  }

  publish({ state: 'downloading', progress: model.progressStart, message: `${model.name}: downloaden vanaf je eigen Render-site…` });
  const controller = new AbortController();
  const downloadTimer = window.setTimeout(() => controller.abort(), 90_000);
  try {
    const response = await fetch(absoluteUrl, { credentials: 'same-origin', cache: 'no-cache', signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Modelbestand niet gevonden: ${model.url} (HTTP ${response.status}). Upload ${model.name}.tar naar public/models op GitHub.`);
    }
    const blob = await blobFromResponse(response, model.progressStart, model.progressSpan, model.name);
    if (blob.size < model.minBytes) {
      throw new Error(`${model.name}: download is slechts ${(blob.size / 1024).toFixed(0)} KB. Waarschijnlijk is niet het echte TAR-modelbestand geleverd.`);
    }
    await validateModelTar(blob, model.name);

    if (cache) {
      try { await cache.put(absoluteUrl, new Response(blob, { headers: { 'Content-Type': 'application/x-tar' } })); } catch { /* Cache quota is optional. */ }
    }
    return blob;
  } catch (error) {
    if (controller.signal.aborted) throw new OcrTimeoutError(`${model.name}: downloaden duurde langer dan 90 seconden. Controleer je internetverbinding en probeer opnieuw.`);
    throw error;
  } finally {
    window.clearTimeout(downloadTimer);
  }
}

async function createEngine(worker: boolean, modelUrls: { det: string; rec: string }): Promise<PaddleEngine> {
  const threads = typeof navigator !== 'undefined' && (navigator.hardwareConcurrency || 2) >= 8 ? 2 : 1;
  return PaddleOCR.create({
    textDetectionModelName: 'PP-OCRv6_small_det',
    textDetectionModelAsset: { url: modelUrls.det },
    textRecognitionModelName: 'PP-OCRv6_small_rec',
    textRecognitionModelAsset: { url: modelUrls.rec },
    textDetectionBatchSize: 1,
    textRecognitionBatchSize: 8,
    worker,
    ortOptions: {
      backend: 'auto',
      wasmPaths: `${window.location.origin}/onnxruntime-web/`,
      numThreads: threads,
      simd: true,
    },
  });
}

async function initializeEngine(generation: number): Promise<PaddleEngine> {
  if (activeEngine) return activeEngine;
  publish({ state: 'downloading', progress: 2, message: 'Lokale OCR-modellen controleren…' });

  const cache = await cacheStorage();
  const detBlob = await getModelBlob(MODELS[0], cache);
  const recBlob = await getModelBlob(MODELS[1], cache);
  const detUrl = URL.createObjectURL(detBlob);
  const recUrl = URL.createObjectURL(recBlob);
  publish({ state: 'initializing', progress: 80, message: 'PP-OCRv6 en ONNX Runtime initialiseren…' });

  try {
    let candidate: PaddleEngine;
    const supportsModuleWorker = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
    try {
      if (!supportsModuleWorker) throw new Error('Deze browser mist Worker of OffscreenCanvas.');
      candidate = await createEngine(true, { det: detUrl, rec: recUrl });
      activeRuntime = 'worker';
    } catch (workerError) {
      console.warn('PaddleOCR Worker kon niet starten; hoofdthread wordt als compatibiliteitsmodus geprobeerd.', workerError);
      publish({ state: 'fallback', progress: 82, message: 'Deze browser ondersteunt de OCR-worker niet volledig. Compatibiliteitsmodus wordt gestart…' });
      candidate = await createEngine(false, { det: detUrl, rec: recUrl });
      activeRuntime = 'main';
    }
    // PaddleOCR.create() initializes the pipeline before it resolves. Do not
    // call initialize() a second time: ONNX sessions may otherwise be recreated.
    if (generation !== engineGeneration) {
      await disposeEngine(candidate);
      throw new Error('Deze OCR-initialisatie is vervangen door een nieuwe poging.');
    }
    activeEngine = candidate;
    URL.revokeObjectURL(detUrl);
    URL.revokeObjectURL(recUrl);
    publish({
      state: activeRuntime === 'worker' ? 'ready' : 'fallback',
      progress: 100,
      message: activeRuntime === 'worker'
        ? 'PP-OCRv6 Small actief in een lokale achtergrond-worker. Afbeeldingen verlaten je apparaat niet.'
        : 'PP-OCRv6 Small actief in compatibiliteitsmodus. OCR kan de interface tijdelijk meer belasten.',
    });
    return candidate;
  } catch (error) {
    URL.revokeObjectURL(detUrl);
    URL.revokeObjectURL(recUrl);
    throw error;
  }
}

export function warmupCardOcr(): Promise<void> {
  return ensureEngine().then(() => undefined).catch((error) => {
    publish({ state: 'error', progress: 0, message: error instanceof Error ? error.message : 'PP-OCRv6 kon niet worden gestart.' });
    throw error;
  });
}

function ensureEngine(): Promise<PaddleEngine> {
  if (activeEngine) return Promise.resolve(activeEngine);
  if (!enginePromise) {
    const generation = engineGeneration;
    const pending = withTimeout(
      initializeEngine(generation),
      ENGINE_INIT_TIMEOUT_MS,
      'PP-OCRv6 initialiseren duurde langer dan 120 seconden. Controleer de modelbestanden en probeer opnieuw.',
    ).catch((error) => {
      if (engineGeneration === generation) engineGeneration += 1;
      if (enginePromise === pending) enginePromise = null;
      publish({ state: 'error', progress: 0, message: error instanceof Error ? error.message : 'PP-OCRv6 kon niet worden gestart.' });
      throw error;
    });
    enginePromise = pending;
  }
  return enginePromise;
}

async function resetEngineAfterTimeout(message: string): Promise<void> {
  const previous = activeEngine;
  activeEngine = null;
  enginePromise = null;
  engineGeneration += 1;
  publish({ state: 'error', progress: 0, message });
  await disposeEngine(previous);
}

function schedulePredictionFlush() {
  if (predictionFlushRunning || predictionFlushTimer !== null || !pendingPredictions.length) return;
  predictionFlushTimer = window.setTimeout(() => {
    predictionFlushTimer = null;
    void flushPredictionRequests();
  }, PREDICTION_BATCH_WINDOW_MS);
}

async function flushPredictionRequests() {
  if (predictionFlushRunning || !pendingPredictions.length) return;
  predictionFlushRunning = true;
  const requests = pendingPredictions.splice(0, pendingPredictions.length);
  try {
    const engine = await ensureEngine();
    const items: PredictionItem[] = requests.flatMap((request) =>
      request.images.map((image, index) => ({ request, index, image })),
    );

    for (let cursor = 0; cursor < items.length; cursor += PREDICTION_BATCH_MAX_IMAGES) {
      const chunk = items.slice(cursor, cursor + PREDICTION_BATCH_MAX_IMAGES);
      let output: PaddleOcrImageResult[];
      try {
        output = await withTimeout(
          engine.predict(chunk.map((item) => item.image), PREDICT_OPTIONS) as Promise<unknown> as Promise<PaddleOcrImageResult[]>,
          PREDICTION_TIMEOUT_MS,
          'PP-OCRv6 reageerde 90 seconden niet. De OCR-worker wordt opnieuw gestart; probeer deze foto daarna opnieuw.',
        );
      } catch (error) {
        if (error instanceof OcrTimeoutError) {
          await resetEngineAfterTimeout(error.message);
        }
        throw error;
      }
      if (output.length !== chunk.length) {
        throw new Error(`OCR-batch gaf ${output.length} resultaten terug voor ${chunk.length} afbeeldingen.`);
      }
      const completedCounts = new Map<PredictionRequest, number>();
      chunk.forEach((item, index) => {
        item.request.results[item.index] = output[index];
        completedCounts.set(item.request, (completedCounts.get(item.request) || 0) + 1);
      });
      completedCounts.forEach((count, request) => {
        request.remaining -= count;
        if (request.remaining === 0 && !request.settled) {
          request.settled = true;
          request.resolve(request.results as PaddleOcrImageResult[]);
        }
      });
    }
  } catch (error) {
    requests.forEach((request) => {
      if (!request.settled) {
        request.settled = true;
        request.reject(error);
      }
    });
  } finally {
    predictionFlushRunning = false;
    if (pendingPredictions.length) schedulePredictionFlush();
  }
}

export function runPaddleOcr(images: Blob[]): Promise<PaddleOcrImageResult[]> {
  if (!images.length) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    pendingPredictions.push({
      images,
      results: new Array<PaddleOcrImageResult | undefined>(images.length),
      remaining: images.length,
      settled: false,
      resolve,
      reject,
    });
    schedulePredictionFlush();
  });
}
