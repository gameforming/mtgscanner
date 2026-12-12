import { getCardSuggestions, resolvePrint, searchCards } from './api';
import { readCardName, readCardNumber } from './scan';
import { normalizeCardName, rankCardNames, scoreCardName } from './scanMatch';
import type { CardRecord } from '../types';

export type ScanNameOption = { name: string; preview: CardRecord | null; printings: CardRecord[]; score: number };
export type ScanPipelineResult = {
  nameText: string;
  numberText: string;
  recognizedName: string;
  collectorNumber: string;
  nameConfidence: number;
  numberConfidence: number;
  sharpness: number;
  cardDetected: boolean;
  detectionConfidence: number;
  options: ScanNameOption[];
  printings: CardRecord[];
  elapsedMs: number;
  notices: string[];
};

function exactNameRows(rows: CardRecord[], name: string): CardRecord[] {
  const target = normalizeCardName(name);
  return rows.filter((card) => normalizeCardName(card.name) === target);
}

function uniqueById(rows: CardRecord[]): CardRecord[] {
  const seen = new Set<string>();
  return rows.filter((card) => !seen.has(card.id) && Boolean(seen.add(card.id)));
}

/**
 * Background scan pipeline. The camera only captures an immutable Blob; this
 * function runs OCR, typo recovery, Scryfall name ranking and printing lookup
 * away from the capture loop. It stops early when the candidates converge.
 */
export async function processScanImage(
  image: Blob,
  onProgress?: (progress: number, stage: string) => void,
): Promise<ScanPipelineResult> {
  const started = performance.now();
  const notices: string[] = [];
  onProgress?.(.03, 'Foto voorbereiden en kaartkader corrigeren');
  const nameResult = await readCardName(image, (progress) => onProgress?.(.06 + progress * .34, 'PP-OCRv6 leest meerdere titeluitsneden en schaduwvarianten'));
  onProgress?.(.42, 'Set- en collectorregel uitlezen');
  const numberResult = await readCardNumber(image, (progress) => onProgress?.(.42 + progress * .25, 'PP-OCRv6 leest collector number uit meerdere voettekstvarianten'));

  const ocrName = nameResult.name.trim();
  const collectorNumber = numberResult.collectorNumber.trim();
  if (!ocrName) notices.push('De OCR kon nog geen betrouwbare naam vaststellen. Controleer of typ de volledige naam.');
  if (Math.min(nameResult.sharpness, numberResult.sharpness) < 24) notices.push('De opname lijkt onscherp; controleer de kaartnaam en het nummer extra zorgvuldig.');
  if (!collectorNumber) notices.push('Het collector number kon niet betrouwbaar worden gelezen; vul het in stap 2 handmatig in.');
  onProgress?.(.69, 'Kaartnaam vergelijken met Scryfall autocomplete en fuzzy recovery');

  let suggestionNames: string[] = [];
  if (ocrName.length >= 2) {
    suggestionNames = await getCardSuggestions(ocrName).catch(() => []);
  }
  const candidateNames = rankCardNames(ocrName, [ocrName, ...suggestionNames]).slice(0, 10);
  if (!candidateNames.length) {
    onProgress?.(1, 'OCR voltooid — handmatige naamcontrole nodig');
    return {
      nameText: nameResult.text, numberText: numberResult.text, recognizedName: ocrName,
      collectorNumber, nameConfidence: 0, numberConfidence: 0, sharpness: Math.min(nameResult.sharpness, numberResult.sharpness),
      cardDetected: nameResult.cardDetected || numberResult.cardDetected,
      detectionConfidence: Math.max(nameResult.confidence, numberResult.confidence), options: [], printings: [],
      elapsedMs: performance.now() - started, notices,
    };
  }

  onProgress?.(.73, `Tot ${candidateNames.length} volledige kaartnamen bij Scryfall vergelijken`);
  const lookups = await Promise.all(candidateNames.map(async (name) => {
    try {
      const result = await searchCards(`!"${name.replaceAll('"', '')}"`);
      return { name, cards: exactNameRows(result.data, name) };
    } catch {
      return { name, cards: [] as CardRecord[] };
    }
  }));
  let options: ScanNameOption[] = lookups
    .filter((entry) => entry.cards.length > 0)
    .map((entry) => ({
      name: entry.name,
      preview: entry.cards[0] || null,
      printings: uniqueById(entry.cards).sort((a, b) => (b.released_at || '').localeCompare(a.released_at || '')),
      score: scoreCardName(ocrName, entry.name),
    }))
    .sort((a, b) => b.score - a.score || (b.preview?.released_at || '').localeCompare(a.preview?.released_at || ''));

  // One last fragment recovery: Scryfall autocomplete may suggest only the
  // shortest match first. Keep longer names such as "Dain Ironfoot" ranked.
  if (!options.length && ocrName.length >= 2) {
    const fragmentSearch = await searchCards(`name:${ocrName.replace(/[(){}]/g, ' ')}`).catch(() => ({ data: [] as CardRecord[] }));
    const discovered = [...new Set(fragmentSearch.data.map((card) => card.name))];
    const ranked = rankCardNames(ocrName, discovered).slice(0, 5);
    options = ranked.map((name) => {
      const cards = exactNameRows(fragmentSearch.data, name);
      return { name, preview: cards[0] || null, printings: uniqueById(cards), score: scoreCardName(ocrName, name) };
    }).filter((option) => option.preview);
  }

  let printings: CardRecord[] = options[0]?.printings || [];
  if (collectorNumber && options[0]?.name) {
    onProgress?.(.88, 'Collector number en naam combineren voor exacte printing');
    try {
      const exact = await resolvePrint({ name: options[0].name, collector_number: collectorNumber.split('/')[0].trim() });
      if (exact.data.length) printings = uniqueById(exact.data);
    } catch {
      notices.push('De exacte printing-zoekopdracht kon niet worden afgerond; alle gevonden uitgaven blijven beschikbaar.');
    }
  }
  if (options.length && printings.length) options[0] = { ...options[0], printings };
  if (!options.length) notices.push(`Geen directe Scryfall-match voor “${ocrName}”. Pas de naam aan en zoek opnieuw.`);
  onProgress?.(1, options.length ? 'Analyse klaar — controleer naam en printing' : 'Analyse klaar — handmatige naamcontrole nodig');

  return {
    nameText: nameResult.text,
    numberText: numberResult.text,
    recognizedName: options[0]?.name || ocrName,
    collectorNumber,
    nameConfidence: options[0]?.score ?? 0,
    numberConfidence: numberResult.confidence,
    sharpness: Math.min(nameResult.sharpness, numberResult.sharpness),
    cardDetected: nameResult.cardDetected || numberResult.cardDetected,
    detectionConfidence: Math.max(nameResult.confidence, numberResult.confidence),
    options,
    printings,
    elapsedMs: performance.now() - started,
    notices,
  };
}
