export type Point = { x: number; y: number };
export type CardQuad = { points: [Point, Point, Point, Point]; confidence: number };
export type PreparedCardImage = { blob: Blob; detected: boolean; confidence: number; sharpness: number };
type Cv = Record<string, any>;
declare global { interface Window { cv?: Cv } }

let cvPromise: Promise<Cv> | null = null;
let cvUnavailable: Error | null = null;

/** Load the computer-vision engine only when the camera scanner is opened. */
export function loadOpenCv(): Promise<Cv> {
  if (window.cv?.Mat) return Promise.resolve(window.cv);
  if (cvUnavailable) return Promise.reject(cvUnavailable);
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((resolve, reject) => {
    let settled = false;
    let timeout = 0;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      if (error) { cvUnavailable = error; cvPromise = null; reject(error); }
      else if (window.cv?.Mat) { cvUnavailable = null; resolve(window.cv); }
      else { cvPromise = null; reject(new Error('OpenCV kon niet worden gestart.')); }
    };
    const attach = () => {
      if (settled) return;
      const cv = window.cv;
      if (!cv) { window.setTimeout(attach, 100); return; }
      if (cv.Mat) { finish(); return; }
      const previous = cv.onRuntimeInitialized;
      cv.onRuntimeInitialized = () => { try { previous?.(); } catch { /* optional callback */ } finish(); };
      window.setTimeout(() => { if (cv.Mat) finish(); }, 500);
    };
    timeout = window.setTimeout(() => finish(new Error('OpenCV laden duurde te lang. Controleer je internetverbinding en herlaad de scanner.')), 12000);
    let script = document.getElementById('manavault-opencv-js') as HTMLScriptElement | null;
    if (!script) {
      script = document.createElement('script');
      script.id = 'manavault-opencv-js'; script.async = true;
      script.src = 'https://docs.opencv.org/4.x/opencv.js';
      script.onload = attach;
      script.onerror = () => finish(new Error('OpenCV kon niet worden gedownload.'));
      document.head.appendChild(script);
    } else {
      script.addEventListener('load', attach, { once: true });
      attach();
    }
  });
  return cvPromise;
}

function orderCorners(points: Point[]): [Point, Point, Point, Point] {
  const sums = points.map(p => p.x + p.y), diffs = points.map(p => p.x - p.y);
  let out: [Point, Point, Point, Point] = [
    points[sums.indexOf(Math.min(...sums))], points[diffs.indexOf(Math.max(...diffs))],
    points[sums.indexOf(Math.max(...sums))], points[diffs.indexOf(Math.min(...diffs))],
  ];
  const d = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const w = (d(out[0], out[1]) + d(out[3], out[2])) / 2;
  const h = (d(out[0], out[3]) + d(out[1], out[2])) / 2;
  if (w > h) out = [out[1], out[2], out[3], out[0]];
  return out;
}

function findCardQuad(cv: Cv, canvas: HTMLCanvasElement): CardQuad | null {
  const src = cv.imread(canvas), gray = new cv.Mat(), blur = new cv.Mat(), edges = new cv.Mat();
  const contours = new cv.MatVector(), hierarchy = new cv.Mat(), kernel = cv.Mat.ones(3, 3, cv.CV_8U);
  let best: CardQuad | null = null, bestScore = 0;
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    cv.Canny(blur, edges, 45, 135);
    cv.dilate(edges, edges, kernel);
    cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    const imageArea = canvas.width * canvas.height;
    for (let i = 0; i < contours.size(); i++) {
      const contour = contours.get(i), poly = new cv.Mat();
      try {
        const roughArea = Math.abs(cv.contourArea(contour));
        if (roughArea < imageArea * 0.035 || roughArea > imageArea * 0.97) continue;
        const perimeter = cv.arcLength(contour, true);
        cv.approxPolyDP(contour, poly, Math.max(2, perimeter * 0.018), true);
        if (poly.rows !== 4 || !cv.isContourConvex(poly)) continue;
        const area = Math.abs(cv.contourArea(poly));
        if (area < imageArea * 0.04 || area > imageArea * 0.97) continue;
        const rect = cv.boundingRect(poly);
        const rectangularity = area / Math.max(1, rect.width * rect.height);
        if (rectangularity < 0.56) continue;
        const raw = poly.data32S;
        const points = orderCorners([
          { x: raw[0], y: raw[1] }, { x: raw[2], y: raw[3] },
          { x: raw[4], y: raw[5] }, { x: raw[6], y: raw[7] },
        ]);
        const d = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
        const width = (d(points[0], points[1]) + d(points[3], points[2])) / 2;
        const height = (d(points[0], points[3]) + d(points[1], points[2])) / 2;
        const ratio = Math.min(width, height) / Math.max(width, height);
        if (ratio < 0.48 || ratio > 0.91) continue;
        const ratioScore = 1 - Math.min(1, Math.abs(ratio - 0.716) / 0.35);
        const areaScore = Math.min(1, area / (imageArea * 0.42));
        const confidence = Math.max(0, Math.min(0.99, ratioScore * 0.42 + rectangularity * 0.34 + areaScore * 0.24));
        const score = area * (0.5 + confidence);
        if (score > bestScore) { bestScore = score; best = { points, confidence }; }
      } finally { poly.delete(); contour.delete(); }
    }
  } finally { src.delete(); gray.delete(); blur.delete(); edges.delete(); contours.delete(); hierarchy.delete(); kernel.delete(); }
  return best;
}

function makeCanvas(source: CanvasImageSource, width: number, height: number, maxWidth: number) {
  const scale = Math.min(1, maxWidth / width), canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Afbeelding kon niet worden verwerkt.');
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return { canvas, scale };
}

export async function detectCardInVideo(video: HTMLVideoElement): Promise<CardQuad | null> {
  if (!video.videoWidth || !video.videoHeight) return null;
  const cv = await loadOpenCv();
  const { canvas, scale } = makeCanvas(video, video.videoWidth, video.videoHeight, 560);
  const found = findCardQuad(cv, canvas);
  if (!found) return null;
  return { ...found, points: found.points.map(p => ({ x: p.x / scale, y: p.y / scale })) as CardQuad['points'] };
}

function sharpnessScore(canvas: HTMLCanvasElement): number {
  const width = 240, height = Math.max(1, Math.round(canvas.height * width / canvas.width));
  const sample = document.createElement('canvas'); sample.width = width; sample.height = height;
  const context = sample.getContext('2d', { willReadFrequently: true });
  if (!context) return 0;
  context.drawImage(canvas, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  const gray = new Float32Array(width * height);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) gray[p] = .299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2];
  let sum = 0, squares = 0, count = 0;
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const i = y * width + x;
    const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width];
    sum += lap; squares += lap * lap; count++;
  }
  const mean = sum / Math.max(1, count);
  return Math.max(0, squares / Math.max(1, count) - mean * mean);
}


function centerCardCrop(source: HTMLCanvasElement): HTMLCanvasElement {
  const targetRatio = 63 / 88;
  let sx = 0, sy = 0, sw = source.width, sh = source.height;
  if (source.width / source.height > targetRatio) {
    sw = source.height * targetRatio;
    sx = (source.width - sw) / 2;
  } else {
    sh = source.width / targetRatio;
    sy = (source.height - sh) / 2;
  }
  const output = document.createElement('canvas'); output.width = 744; output.height = 1040;
  const context = output.getContext('2d');
  if (context) context.drawImage(source, sx, sy, sw, sh, 0, 0, output.width, output.height);
  return output;
}

export async function prepareCardImage(input: Blob): Promise<PreparedCardImage> {
  const bitmap = await createImageBitmap(input);
  const base = document.createElement('canvas'); base.width = bitmap.width; base.height = bitmap.height;
  const baseContext = base.getContext('2d', { willReadFrequently: true });
  if (!baseContext) { bitmap.close(); throw new Error('Afbeelding kon niet worden verwerkt.'); }
  baseContext.drawImage(bitmap, 0, 0); bitmap.close();
  let working = centerCardCrop(base), detected = false, confidence = 0;
  try {
    const cv = await loadOpenCv();
    const { canvas, scale } = makeCanvas(base, base.width, base.height, 900);
    const quad = findCardQuad(cv, canvas);
    if (quad) {
      const points = quad.points.map(p => ({ x: p.x / scale, y: p.y / scale }));
      const source = cv.imread(base);
      const from = cv.matFromArray(4, 1, cv.CV_32FC2, points.flatMap(p => [p.x, p.y]));
      const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 743, 0, 743, 1039, 0, 1039]);
      const matrix = cv.getPerspectiveTransform(from, to), warped = new cv.Mat();
      const output = document.createElement('canvas'); output.width = 744; output.height = 1040;
      try {
        cv.warpPerspective(source, warped, matrix, new cv.Size(744, 1040), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
        cv.imshow(output, warped);
        working = output; detected = true; confidence = quad.confidence;
      } finally { source.delete(); from.delete(); to.delete(); matrix.delete(); warped.delete(); }
    }
  } catch (error) {
    console.warn('Kaartvormdetectie niet beschikbaar; gewone OCR wordt gebruikt.', error);
  }
  const sharpness = sharpnessScore(working);
  const blob = await new Promise<Blob>((resolve, reject) => working.toBlob(value => value ? resolve(value) : reject(new Error('Kaartfoto kon niet worden klaargemaakt.')), 'image/jpeg', .97));
  return { blob, detected, confidence, sharpness };
}

export async function focusCameraTrack(track: MediaStreamTrack): Promise<{ autofocus: boolean; torch: boolean }> {
  let autofocus = false, torch = false;
  try {
    const capable = track as MediaStreamTrack & { getCapabilities?: () => Record<string, any> };
    const caps = (capable.getCapabilities?.() || {}) as Record<string, any>;
    const advanced: Record<string, unknown>[] = [];
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) { advanced.push({ focusMode: 'continuous' }); autofocus = true; }
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) advanced.push({ exposureMode: 'continuous' });
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) advanced.push({ whiteBalanceMode: 'continuous' });
    torch = caps.torch === true || (Array.isArray(caps.torch) && caps.torch.includes(true));
    if (advanced.length) await track.applyConstraints({ ...track.getConstraints(), advanced } as MediaTrackConstraints);
  } catch (error) { console.info('Geen instelbare camera-controls; standaardcamera-instellingen blijven actief.', error); }
  return { autofocus, torch };
}

export async function setCameraTorch(track: MediaStreamTrack, enabled: boolean) {
  try {
    await track.applyConstraints({ ...track.getConstraints(), advanced: [{ torch: enabled } as MediaTrackConstraintSet] });
    return true;
  } catch { return false; }
}
