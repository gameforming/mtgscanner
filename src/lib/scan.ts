import { prepareCardImage } from './cardVision';
import { buildEnhancedViews } from './scanEnhance';
import { chooseOcrConsensus } from './scanConsensus';
import { bestOcrNameCandidate } from './scanNameRecovery';
import {
  getCardOcrStatus,
  runPaddleOcr,
  subscribeCardOcrStatus,
  warmupCardOcr,
} from './paddleOcrEngine';
import type { PaddleOcrImageResult } from './paddleOcrEngine';

export { getCardOcrStatus, subscribeCardOcrStatus, warmupCardOcr };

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

export interface CardFieldsOcrResult {
  nameResult: CardNameOcrResult;
  numberResult: CardNumberOcrResult;
}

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
  return (normalized.match(/\b(?:[a-z]{1,2}-)?\d{1,4}[a-z]?\b/gi) || [])
    .map((value) => value.toLowerCase())
    .find((value) => !/^19\d{2}$/.test(value) && !/^20[0-3]\d$/.test(value)) || '';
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

function consensusFor(
  results: PaddleOcrImageResult[],
  mode: 'name' | 'number',
): { text: string; value: string; confidence: number } {
  const votes: OcrVote[] = results.map((result, index) => {
    const parsed = orderedText(result);
    return {
      text: parsed.text,
      confidence: parsed.confidence,
      value: mode === 'name' ? findName(parsed.text) : findCollectorNumber(parsed.text),
      view: index,
    };
  });

  const best = chooseOcrConsensus(votes);
  const evidence = [...votes]
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 4)
    .map((vote) => vote.text)
    .filter(Boolean)
    .join('\n');
  const combinedValue = mode === 'name' ? findName(evidence) : findCollectorNumber(evidence);
  return {
    text: evidence || best.text,
    value: combinedValue || best.value,
    confidence: best.confidence,
  };
}

/**
 * Read title and collector number from one prepared card and one batched
 * PaddleOCR request. The old flow prepared the image twice and issued two
 * sequential predictions; this version crops all title/footer variants once
 * and submits them together to the shared OCR worker.
 */
export async function readCardFields(
  image: Blob,
  onProgress?: (progress: number, stage: string) => void,
): Promise<CardFieldsOcrResult> {
  onProgress?.(0.03, 'Kaartfoto voorbereiden');
  const prepared = await prepareCardImage(image);
  onProgress?.(0.12, 'Titel en collectorregel uitsnijden');

  // Build title views first, then footer views. This keeps fewer canvases
  // alive at once on school laptops while still making one combined OCR batch.
  const [uprightTitle, invertedTitle] = await Promise.all([
    buildEnhancedViews(prepared.blob, { x: 0.012, y: 0.012, width: 0.965, height: 0.225 }),
    buildEnhancedViews(prepared.blob, { x: 0.012, y: 0.765, width: 0.965, height: 0.225 }, true),
  ]);
  const [footer, invertedFooter] = await Promise.all([
    buildEnhancedViews(prepared.blob, { x: 0.015, y: 0.835, width: 0.97, height: 0.155 }),
    buildEnhancedViews(prepared.blob, { x: 0.015, y: 0.015, width: 0.97, height: 0.155 }, true),
  ]);

  const titleViews = [uprightTitle[0], uprightTitle[1], uprightTitle[2], invertedTitle[0], invertedTitle[1]];
  const numberViews = [footer[0], footer[1], footer[2], invertedFooter[0]];
  const allViews = [...titleViews, ...numberViews];
  onProgress?.(0.20, 'PP-OCRv6 leest kaartnaam en collector number in één batch');

  const allResults = await runPaddleOcr(allViews);
  if (allResults.length !== allViews.length) {
    throw new Error(`OCR gaf ${allResults.length} resultaten terug voor ${allViews.length} beeldvarianten.`);
  }

  const nameResultRaw = consensusFor(allResults.slice(0, titleViews.length), 'name');
  const numberResultRaw = consensusFor(allResults.slice(titleViews.length), 'number');
  onProgress?.(0.90, 'OCR-uitkomsten vergelijken en samenvoegen');

  const common = {
    cardDetected: prepared.detected,
    sharpness: prepared.sharpness,
  };
  onProgress?.(1, 'Kaartnaam en collector number uitgelezen');

  return {
    nameResult: {
      ...common,
      text: nameResultRaw.text,
      name: nameResultRaw.value,
      confidence: Math.max(0, Math.min(100, nameResultRaw.confidence)),
    },
    numberResult: {
      ...common,
      text: numberResultRaw.text,
      collectorNumber: numberResultRaw.value,
      confidence: Math.max(0, Math.min(100, numberResultRaw.confidence)),
    },
  };
}

// Compatibility exports for any older component that still reads one field.
export async function readCardName(image: Blob, onProgress?: (progress: number) => void): Promise<CardNameOcrResult> {
  const result = await readCardFields(image, (progress) => onProgress?.(progress));
  return result.nameResult;
}

export async function readCardNumber(image: Blob, onProgress?: (progress: number) => void): Promise<CardNumberOcrResult> {
  const result = await readCardFields(image, (progress) => onProgress?.(progress));
  return result.numberResult;
}
