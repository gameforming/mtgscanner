import { measureImageQuality } from './scanQuality';
/**
 * Lightweight, dependency-free card vision for mobile browsers.
 *
 * The previous implementation downloaded the multi-megabyte OpenCV runtime
 * as soon as the scanner opened. That made camera startup depend on a third
 * party CDN and could leave the scanner waiting for minutes. This module uses
 * a small Canvas edge sampler instead: no wasm, no external script, no model
 * download. Camera preview is independent from detection and OCR.
 */
export type Point = { x: number; y: number };
export type CardQuad = { points: [Point, Point, Point, Point]; confidence: number };
export type PreparedCardImage = { blob: Blob; detected: boolean; confidence: number; sharpness: number };

type Bounds = { x: number; y: number; width: number; height: number; confidence: number };

const CARD_RATIO = 63 / 88;
const PREVIEW_SAMPLE_MAX = 280;
const PREPARE_SAMPLE_MAX = 480;

function makeSample(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, maxDimension: number) {
  const scale = Math.min(1, maxDimension / Math.max(sourceWidth, sourceHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sourceWidth * scale));
  canvas.height = Math.max(1, Math.round(sourceHeight * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Afbeelding kon niet worden verwerkt.');
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return { canvas, scale };
}

function grayscale(canvas: HTMLCanvasElement): Uint8Array {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Afbeelding kon niet worden gelezen.');
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  const gray = new Uint8Array(canvas.width * canvas.height);
  for (let source = 0, target = 0; source < data.length; source += 4, target++) {
    gray[target] = Math.round(data[source] * 0.299 + data[source + 1] * 0.587 + data[source + 2] * 0.114);
  }
  return gray;
}

/**
 * Search for the four high-contrast sides of a card near the centre guide.
 * It evaluates a small number of card-shaped rectangles on a tiny image.
 * The work is bounded and normally completes in a few milliseconds.
 */
function findCardBounds(canvas: HTMLCanvasElement): Bounds | null {
  const width = canvas.width;
  const height = canvas.height;
  if (width < 80 || height < 80) return null;

  const gray = grayscale(canvas);
  const maxHeight = Math.min(height * 0.94, (width * 0.92) / CARD_RATIO);
  const minHeight = maxHeight * 0.54;
  const heightSteps = 8;
  const centerOffsets = [-0.16, -0.08, 0, 0.08, 0.16];
  const samplesPerSide = 28;
  let best: Bounds | null = null;
  let bestScore = 0;

  const pixel = (x: number, y: number) => gray[Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))];
  const edgeScore = (x1: number, y1: number, x2: number, y2: number, horizontal: boolean) => {
    let total = 0;
    let strong = 0;
    for (let index = 0; index < samplesPerSide; index++) {
      const t = 0.08 + (index / (samplesPerSide - 1)) * 0.84;
      const x = Math.round(x1 + (x2 - x1) * t);
      const y = Math.round(y1 + (y2 - y1) * t);
      const delta = horizontal ? Math.abs(pixel(x, y + 1) - pixel(x, y - 1)) : Math.abs(pixel(x + 1, y) - pixel(x - 1, y));
      total += delta;
      if (delta > 13) strong++;
    }
    return { mean: total / samplesPerSide, continuity: strong / samplesPerSide };
  };

  for (let sizeIndex = 0; sizeIndex < heightSteps; sizeIndex++) {
    const fraction = sizeIndex / (heightSteps - 1);
    const rectHeight = minHeight + (maxHeight - minHeight) * fraction;
    const rectWidth = rectHeight * CARD_RATIO;
    for (const xOffset of centerOffsets) {
      const centerX = width * (0.5 + xOffset);
      const x = Math.round(centerX - rectWidth / 2);
      if (x < 2 || x + rectWidth > width - 2) continue;
      for (const yOffset of centerOffsets) {
        const centerY = height * (0.5 + yOffset);
        const y = Math.round(centerY - rectHeight / 2);
        if (y < 2 || y + rectHeight > height - 2) continue;

        const right = Math.round(x + rectWidth);
        const bottom = Math.round(y + rectHeight);
        const sides = [
          edgeScore(x, y, right, y, true),
          edgeScore(x, bottom, right, bottom, true),
          edgeScore(x, y, x, bottom, false),
          edgeScore(right, y, right, bottom, false),
        ];
        const meanEdge = sides.reduce((sum, side) => sum + side.mean, 0) / 4;
        const continuity = sides.reduce((sum, side) => sum + side.continuity, 0) / 4;
        const weakestSide = Math.min(...sides.map((side) => side.continuity));
        const centerPenalty = Math.hypot(xOffset, yOffset) * 0.48;
        const score = (meanEdge / 58) * 0.54 + continuity * 0.34 + weakestSide * 0.12 - centerPenalty;
        if (score > bestScore && meanEdge >= 10 && continuity >= 0.25 && weakestSide >= 0.10) {
          bestScore = score;
          best = {
            x,
            y,
            width: right - x,
            height: bottom - y,
            confidence: Math.max(0.12, Math.min(0.96, score)),
          };
        }
      }
    }
  }

  return best;
}

function rotateCanvas90(source: HTMLCanvasElement): HTMLCanvasElement {
  const rotated = document.createElement('canvas');
  rotated.width = source.height;
  rotated.height = source.width;
  const context = rotated.getContext('2d');
  if (!context) throw new Error('Afbeelding kon niet worden gedraaid.');
  context.translate(rotated.width, 0);
  context.rotate(Math.PI / 2);
  context.drawImage(source, 0, 0);
  return rotated;
}

/** Try portrait and quarter-turned views so a sideways card can still be found. */
function findCardBoundsAnyRotation(canvas: HTMLCanvasElement): { bounds: Bounds; rotated: boolean } | null {
  const portrait = findCardBounds(canvas);
  let turned: Bounds | null = null;
  try { turned = findCardBounds(rotateCanvas90(canvas)); } catch { /* portrait pass remains usable */ }
  if (!portrait && !turned) return null;
  if (turned && (!portrait || turned.confidence > portrait.confidence + 0.035)) return { bounds: turned, rotated: true };
  return portrait ? { bounds: portrait, rotated: false } : null;
}

/**
 * Tiny normalized visual signature used to notice when a new card replaces
 * the previous card without an empty frame between them. It samples only a
 * 12x17 thumbnail-sized grid, so it is cheap enough for the capture loop.
 */
export function sampleCardFingerprint(video: HTMLVideoElement, quad: CardQuad): Uint8Array | null {
  if (!video.videoWidth || !video.videoHeight) return null;
  const xs = quad.points.map((point) => point.x);
  const ys = quad.points.map((point) => point.y);
  const left = Math.max(0, Math.min(...xs));
  const top = Math.max(0, Math.min(...ys));
  const right = Math.min(video.videoWidth, Math.max(...xs));
  const bottom = Math.min(video.videoHeight, Math.max(...ys));
  const width = right - left;
  const height = bottom - top;
  if (width < 24 || height < 24) return null;
  const sample = document.createElement('canvas');
  sample.width = 12;
  sample.height = 17;
  const context = sample.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  try {
    context.drawImage(video, left, top, width, height, 0, 0, sample.width, sample.height);
    const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
    const fingerprint = new Uint8Array(sample.width * sample.height);
    for (let source = 0, target = 0; source < pixels.length; source += 4, target++) {
      fingerprint[target] = Math.round(pixels[source] * .299 + pixels[source + 1] * .587 + pixels[source + 2] * .114);
    }
    return fingerprint;
  } catch {
    return null;
  }
}

export function cardFingerprintDifference(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== right.length || !left.length) return 1;
  let total = 0;
  for (let index = 0; index < left.length; index++) total += Math.abs(left[index] - right[index]);
  return total / left.length / 255;
}

export async function detectCardInVideo(video: HTMLVideoElement): Promise<CardQuad | null> {
  if (!video.videoWidth || !video.videoHeight || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null;
  try {
    const { canvas, scale } = makeSample(video, video.videoWidth, video.videoHeight, PREVIEW_SAMPLE_MAX);
    const found = findCardBoundsAnyRotation(canvas);
    if (!found) return null;
    const bounds = found.bounds;
    let left: number, top: number, right: number, bottom: number;
    if (found.rotated) {
      // Inverse mapping from the clockwise-rotated preview back to video pixels.
      left = bounds.y / scale;
      top = (canvas.height - bounds.x - bounds.width) / scale;
      right = (bounds.y + bounds.height) / scale;
      bottom = (canvas.height - bounds.x) / scale;
    } else {
      left = bounds.x / scale;
      top = bounds.y / scale;
      right = (bounds.x + bounds.width) / scale;
      bottom = (bounds.y + bounds.height) / scale;
    }
    return {
      points: [
        { x: left, y: top },
        { x: right, y: top },
        { x: right, y: bottom },
        { x: left, y: bottom },
      ],
      confidence: bounds.confidence,
    };
  } catch (error) {
    console.info('Snelle kaartdetectie tijdelijk niet beschikbaar.', error);
    return null;
  }
}

function sharpnessScore(canvas: HTMLCanvasElement): number {
  const sampleWidth = 240;
  const sampleHeight = Math.max(1, Math.round(canvas.height * sampleWidth / canvas.width));
  const sample = document.createElement('canvas');
  sample.width = sampleWidth;
  sample.height = sampleHeight;
  const context = sample.getContext('2d', { willReadFrequently: true });
  if (!context) return 0;
  context.drawImage(canvas, 0, 0, sampleWidth, sampleHeight);
  const { data } = context.getImageData(0, 0, sampleWidth, sampleHeight);
  const gray = new Float32Array(sampleWidth * sampleHeight);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  let sum = 0;
  let squares = 0;
  let count = 0;
  for (let y = 1; y < sampleHeight - 1; y++) {
    for (let x = 1; x < sampleWidth - 1; x++) {
      const i = y * sampleWidth + x;
      const laplacian = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - sampleWidth] - gray[i + sampleWidth];
      sum += laplacian;
      squares += laplacian * laplacian;
      count++;
    }
  }
  const mean = sum / Math.max(1, count);
  return Math.max(0, squares / Math.max(1, count) - mean * mean);
}

export async function captureSharpestVideoFrame(video: HTMLVideoElement, frameCount = 5): Promise<Blob> {
  if (!video.videoWidth || !video.videoHeight) throw new Error('De camera is nog niet klaar.');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Camera-afbeelding kon niet worden verwerkt.');

  let bestBlob: Blob | null = null;
  let bestScore = -1;
  const count = Math.max(1, Math.min(5, frameCount));
  for (let frame = 0; frame < count; frame++) {
    if (frame > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, 65));
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const quality = measureImageQuality(canvas);
    const score = sharpnessScore(canvas) * 0.72 + quality.score * 180 * 0.28 - quality.glareRatio * 80;
    const candidate = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.96));
    if (candidate && score > bestScore) {
      bestBlob = candidate;
      bestScore = score;
    }
  }
  if (!bestBlob) throw new Error('Er kon geen camerafoto worden gemaakt.');
  return bestBlob;
}

function centerCardCrop(source: HTMLCanvasElement): HTMLCanvasElement {
  let sx = 0;
  let sy = 0;
  let sw = source.width;
  let sh = source.height;
  if (source.width / source.height > CARD_RATIO) {
    sw = source.height * CARD_RATIO;
    sx = (source.width - sw) / 2;
  } else {
    sh = source.width / CARD_RATIO;
    sy = (source.height - sh) / 2;
  }
  const output = document.createElement('canvas');
  output.width = 744;
  output.height = 1040;
  const context = output.getContext('2d');
  if (context) context.drawImage(source, sx, sy, sw, sh, 0, 0, output.width, output.height);
  return output;
}

export async function prepareCardImage(input: Blob): Promise<PreparedCardImage> {
  const bitmap = await createImageBitmap(input);
  try {
    const source = document.createElement('canvas');
    source.width = bitmap.width;
    source.height = bitmap.height;
    const sourceContext = source.getContext('2d', { willReadFrequently: true });
    if (!sourceContext) throw new Error('Afbeelding kon niet worden verwerkt.');
    sourceContext.drawImage(bitmap, 0, 0);

    const { canvas: sample, scale } = makeSample(source, source.width, source.height, PREPARE_SAMPLE_MAX);
    const found = findCardBoundsAnyRotation(sample);
    const bounds = found?.bounds || null;
    // Work on a quarter-turned source when that produced the stronger card match.
    const orientedSource = found?.rotated ? rotateCanvas90(source) : source;
    const orientedScale = scale;
    let working: HTMLCanvasElement;
    let detected = false;
    let confidence = 0;

    if (bounds && bounds.confidence >= 0.20) {
      const marginX = bounds.width * 0.012;
      const marginY = bounds.height * 0.009;
      const sx = Math.max(0, (bounds.x - marginX) / orientedScale);
      const sy = Math.max(0, (bounds.y - marginY) / orientedScale);
      const sw = Math.min(orientedSource.width - sx, (bounds.width + marginX * 2) / orientedScale);
      const sh = Math.min(orientedSource.height - sy, (bounds.height + marginY * 2) / orientedScale);
      const output = document.createElement('canvas');
      output.width = 744;
      output.height = 1040;
      const outputContext = output.getContext('2d');
      if (!outputContext) throw new Error('Kaartuitsnede kon niet worden aangemaakt.');
      outputContext.imageSmoothingEnabled = true;
      outputContext.imageSmoothingQuality = 'high';
      outputContext.drawImage(orientedSource, sx, sy, sw, sh, 0, 0, output.width, output.height);
      working = output;
      detected = true;
      confidence = bounds.confidence;
    } else {
      working = centerCardCrop(orientedSource);
    }

    const sharpness = sharpnessScore(working);
    const blob = await new Promise<Blob>((resolve, reject) => {
      working.toBlob((value) => value ? resolve(value) : reject(new Error('Kaartfoto kon niet worden klaargemaakt.')), 'image/jpeg', 0.94);
    });
    return { blob, detected, confidence, sharpness };
  } finally {
    bitmap.close();
  }
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(fallback), milliseconds);
    promise.then((value) => {
      window.clearTimeout(timer);
      resolve(value);
    }).catch(() => {
      window.clearTimeout(timer);
      resolve(fallback);
    });
  });
}

export async function focusCameraTrack(track: MediaStreamTrack): Promise<{ autofocus: boolean; torch: boolean }> {
  let autofocus = false;
  let torch = false;
  try {
    const capable = track as MediaStreamTrack & { getCapabilities?: () => Record<string, unknown> };
    const caps = (capable.getCapabilities?.() || {}) as Record<string, unknown>;
    const advanced: Record<string, unknown>[] = [];
    const focusModes = caps.focusMode;
    if (Array.isArray(focusModes) && focusModes.includes('continuous')) {
      advanced.push({ focusMode: 'continuous' });
      autofocus = true;
    }
    const exposureModes = caps.exposureMode;
    if (Array.isArray(exposureModes) && exposureModes.includes('continuous')) advanced.push({ exposureMode: 'continuous' });
    const whiteBalanceModes = caps.whiteBalanceMode;
    if (Array.isArray(whiteBalanceModes) && whiteBalanceModes.includes('continuous')) advanced.push({ whiteBalanceMode: 'continuous' });
    const torchCapability = caps.torch;
    torch = torchCapability === true || (Array.isArray(torchCapability) && torchCapability.includes(true));

    // Never hold the camera UI hostage if a mobile browser's camera driver stalls.
    if (advanced.length) {
      const apply = track.applyConstraints({ ...track.getConstraints(), advanced } as MediaTrackConstraints);
      await withTimeout(apply, 1100, undefined);
    }
  } catch (error) {
    console.info('Camera uses its built-in autofocus defaults.', error);
  }
  return { autofocus, torch };
}

/**
 * Re-triggers focus immediately before each capture where the camera exposes
 * single-shot autofocus. It always restores continuous autofocus afterwards.
 * Cameras without manual focus controls keep using their own built-in AF.
 */
export async function refocusCameraTrack(track: MediaStreamTrack): Promise<'single-shot' | 'continuous' | 'device-default'> {
  try {
    const capable = track as MediaStreamTrack & { getCapabilities?: () => Record<string, unknown> };
    const caps = (capable.getCapabilities?.() || {}) as Record<string, unknown>;
    const modes = Array.isArray(caps.focusMode) ? caps.focusMode as string[] : [];
    if (modes.includes('single-shot')) {
      const singleShot = track.applyConstraints({
        ...track.getConstraints(),
        advanced: [{ focusMode: 'single-shot' } as MediaTrackConstraintSet],
      });
      await withTimeout(singleShot, 650, undefined);
      await new Promise<void>((resolve) => window.setTimeout(resolve, 180));
      if (modes.includes('continuous')) {
        const continuous = track.applyConstraints({
          ...track.getConstraints(),
          advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
        });
        await withTimeout(continuous, 650, undefined);
      }
      return 'single-shot';
    }
    if (modes.includes('continuous')) {
      const continuous = track.applyConstraints({
        ...track.getConstraints(),
        advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
      });
      await withTimeout(continuous, 650, undefined);
      return 'continuous';
    }
  } catch (error) {
    console.info('Camera autofocus uses its built-in mode.', error);
  }
  return 'device-default';
}

export async function setCameraTorch(track: MediaStreamTrack, enabled: boolean): Promise<boolean> {
  try {
    const apply = track.applyConstraints({ ...track.getConstraints(), advanced: [{ torch: enabled } as MediaTrackConstraintSet] });
    return await withTimeout(apply.then(() => true), 900, false);
  } catch {
    return false;
  }
}
