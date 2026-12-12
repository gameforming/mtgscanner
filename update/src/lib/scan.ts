import { prepareCardImage } from './cardVision';
import { buildEnhancedViews } from './scanEnhance';
import { chooseOcrConsensus } from './scanConsensus';
import { bestOcrNameCandidate } from './scanNameRecovery';
import { getCardOcrStatus, runPaddleOcr, subscribeCardOcrStatus, warmupCardOcr } from './paddleOcrEngine';
import type { PaddleOcrImageResult } from './paddleOcrEngine';

export { getCardOcrStatus, subscribeCardOcrStatus, warmupCardOcr };

export interface ScanQuality { cardDetected: boolean; confidence: number; sharpness: number; }
export interface CardNameOcrResult extends ScanQuality { text: string; name: string; }
export interface CardNumberOcrResult extends ScanQuality { text: string; collectorNumber: string; }

type OcrVote = { text: string; confidence: number; value: string; view: number };

function findName(text: string): string {
  return bestOcrNameCandidate(text);
}

function findCollectorNumber(text: string): string {
  const normalized = text.replace(/[|]/g, 'I').replace(/[ＯО]/g, '0');
  const fraction = normalized.match(/\b((?:[a-z]{0,2}-)?\d{1,4}[a-z]?)\s*\/\s*\d{1,4}\b/i);
  if (fraction) return fraction[1].toLowerCase();
  const labeled = normalized.match(/(?:collector|number|no\.?|#)\s*[:#]?\s*((?:[a-z]{0,2}-)?\d{1,4}[a-z]?)/i);
  if (labeled) return labeled[1].toLowerCase();
  return (normalized.match(/\b(?:[a-z]{1,2}-)?\d{1,4}[a-z]?\b/gi) || []).map((value) => value.toLowerCase()).find((value) => !/^19\d{2}$/.test(value) && !/^20[0-3]\d$/.test(value)) || '';
}

function orderedText(result: PaddleOcrImageResult): { text: string; confidence: number } {
  const items = [...(result.items || [])].filter((item) => item.text?.trim());
  items.sort((a, b) => {
    const ay = a.poly?.length ? a.poly.reduce((sum, point) => sum + (point[1] || 0), 0) / a.poly.length : 0;
    const by = b.poly?.length ? b.poly.reduce((sum, point) => sum + (point[1] || 0), 0) / b.poly.length : 0;
    if (Math.abs(ay - by) > 10) return ay - by;
    const ax = a.poly?.length ? a.poly.reduce((sum, point) => sum + (point[0] || 0), 0) / a.poly.length : 0;
    const bx = b.poly?.length ? b.poly.reduce((sum, point) => sum + (point[0] || 0), 0) / b.poly.length : 0;
    return ax - bx;
  });
  const text = items.map((item) => item.text.trim()).join('\n');
  const confidence = items.length
    ? items.reduce((sum, item) => sum + Math.max(0, Math.min(1, Number(item.score) || 0)), 0) / items.length * 100
    : 0;
  return { text, confidence };
}

async function recognizeVariants(
  variants: Blob[],
  mode: 'name' | 'number',
  onProgress?: (progress: number) => void,
): Promise<{ text: string; value: string; confidence: number }> {
  if (!variants.length) return { text: '', value: '', confidence: 0 };
  const results = await runPaddleOcr(variants);
  const votes: OcrVote[] = results.map((result, index) => {
    const parsed = orderedText(result);
    return {
      text: parsed.text,
      confidence: parsed.confidence,
      value: mode === 'name' ? findName(parsed.text) : findCollectorNumber(parsed.text),
      view: index,
    };
  });
  onProgress?.(1);
  const best = chooseOcrConsensus(votes);
  const evidence = votes
    .slice()
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 4)
    .map((vote) => vote.text)
    .filter(Boolean)
    .join('\n');
  const combinedValue = mode === 'name' ? findName(evidence) : findCollectorNumber(evidence);
  return { text: evidence || best.text, value: combinedValue || best.value, confidence: best.confidence };
}

export async function readCardName(image: Blob, onProgress?: (progress: number) => void): Promise<CardNameOcrResult> {
  onProgress?.(.04);
  const prepared = await prepareCardImage(image);
  onProgress?.(.18);
  const [upright, upsideDown] = await Promise.all([
    buildEnhancedViews(prepared.blob, { x: .012, y: .012, width: .965, height: .225 }),
    buildEnhancedViews(prepared.blob, { x: .012, y: .765, width: .965, height: .225 }, true),
  ]);
  // Five complementary views: original/shadow/contrast for the top title,
  // plus original/shadow for cards presented upside down.
  const variants = [upright[0], upright[1], upright[2], upsideDown[0], upsideDown[1]];
  const best = await recognizeVariants(variants, 'name', (progress) => onProgress?.(.2 + progress * .76));
  return {
    text: best.text,
    name: best.value,
    cardDetected: prepared.detected,
    confidence: Math.max(0, Math.min(100, best.confidence)),
    sharpness: prepared.sharpness,
  };
}

export async function readCardNumber(image: Blob, onProgress?: (progress: number) => void): Promise<CardNumberOcrResult> {
  onProgress?.(.04);
  const prepared = await prepareCardImage(image);
  onProgress?.(.18);
  const [bottom, invertedTop] = await Promise.all([
    buildEnhancedViews(prepared.blob, { x: .015, y: .835, width: .97, height: .155 }),
    buildEnhancedViews(prepared.blob, { x: .015, y: .015, width: .97, height: .155 }, true),
  ]);
  // Three focused footer views keep number reading lighter than full-card OCR.
  const variants = [bottom[0], bottom[1], bottom[2], invertedTop[0]];
  const best = await recognizeVariants(variants, 'number', (progress) => onProgress?.(.2 + progress * .76));
  return {
    text: best.text,
    collectorNumber: best.value,
    cardDetected: prepared.detected,
    confidence: Math.max(0, Math.min(100, best.confidence)),
    sharpness: prepared.sharpness,
  };
}
