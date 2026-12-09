export interface OcrResult {
  text: string;
  name: string;
  collectorNumber: string;
}

async function cropImage(blob: Blob, top: number, height: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = Math.max(1, Math.round(bitmap.height * height));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Afbeelding kon niet worden verwerkt.');
    context.drawImage(bitmap, 0, Math.round(bitmap.height * top), bitmap.width, canvas.height, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Afbeelding uitsnijden is mislukt.')), 'image/jpeg', 0.95));
  } finally {
    bitmap.close();
  }
}

function cleanName(value: string) {
  return value
    .replace(/[|]/g, 'I')
    .replace(/[^\p{L}\p{N}',:’&. -]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function findName(text: string) {
  const lines = text.split('\n').map((line) => cleanName(line)).filter(Boolean);
  return lines.find((line) => /[a-z\p{L}]{3,}/iu.test(line)
    && !/^(creature|instant|sorcery|artifact|enchantment|legendary|planeswalker|battle|land)\b/i.test(line)
    && line.length <= 48) || '';
}

function findCollectorNumber(text: string) {
  const normalized = text.replace(/[|]/g, 'I').replace(/[oO]/g, '0');
  const fraction = normalized.match(/\b(\d{1,4}[a-z]?)\s*\/\s*\d{1,4}\b/i);
  if (fraction) return fraction[1].toLowerCase();

  // Some older cards print only the collector number, without a denominator.
  const candidates = normalized.match(/\b\d{1,4}[a-z]?\b/gi) || [];
  return (candidates[0] || '').toLowerCase();
}

export async function readCard(image: Blob, onProgress?: (progress: number) => void): Promise<OcrResult> {
  const { createWorker } = await import('tesseract.js');
  let progressBase = 0;
  let progressSpan = 0.45;
  const worker = await createWorker('eng', 1, {
    logger: (message) => {
      if (message.status === 'recognizing text' && typeof message.progress === 'number') {
        onProgress?.(Math.min(0.99, progressBase + message.progress * progressSpan));
      }
    },
  });

  try {
    // The title and collector number are in different parts of a Magic card.
    // Reading targeted crops makes the footer number much easier to recognize.
    const titleCrop = await cropImage(image, 0.045, 0.19);
    onProgress?.(0.02);
    const titleResult = await worker.recognize(titleCrop);
    const name = findName(titleResult.data.text);
    progressBase = 0.46;
    progressSpan = 0.34;

    const footerCrop = await cropImage(image, 0.86, 0.14);
    const footerResult = await worker.recognize(footerCrop);
    let collectorNumber = findCollectorNumber(footerResult.data.text);
    let fullText = `${titleResult.data.text}\n--- FOOTER ---\n${footerResult.data.text}`;

    // Fallback for uploads where the card is not tightly framed or the number is not in the expected footer crop.
    if (!name || !collectorNumber) {
      progressBase = 0.81;
      progressSpan = 0.18;
      onProgress?.(0.81);
      const fullResult = await worker.recognize(image);
      fullText += `\n--- FULL IMAGE ---\n${fullResult.data.text}`;
      if (!name) {
        const lines = fullResult.data.text.split('\n').map(cleanName).filter(Boolean);
        const fallback = lines.find((line) => /[a-z\p{L}]{3,}/iu.test(line)
          && !/^(creature|instant|sorcery|artifact|enchantment|legendary|planeswalker|battle|land)\b/i.test(line));
        if (fallback) {
          onProgress?.(1);
          return { text: fullText, name: fallback, collectorNumber: collectorNumber || findCollectorNumber(fullResult.data.text) };
        }
      }
      if (!collectorNumber) collectorNumber = findCollectorNumber(fullResult.data.text);
    }

    onProgress?.(1);
    return { text: fullText, name, collectorNumber };
  } finally {
    await worker.terminate();
  }
}
