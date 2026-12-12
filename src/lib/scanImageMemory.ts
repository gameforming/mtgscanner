/**
 * Normalize captured photos before they enter the background queue.
 * This keeps oversized phone uploads from filling browser memory while
 * retaining enough detail for card-title and collector-number OCR.
 */
export async function normalizeScanImage(source: Blob): Promise<Blob> {
  if (typeof createImageBitmap !== 'function') return source;
  const bitmap = await createImageBitmap(source, { imageOrientation: 'from-image' });
  try {
    const maxDimension = 1800;
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    // Keep already-small JPEG captures unchanged to avoid needless recompression.
    if (scale === 1 && source.type === 'image/jpeg' && source.size <= 2_500_000) return source;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return source;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob
        ? resolve(blob)
        : reject(new Error('De scanfoto kon niet worden geoptimaliseerd.')), 'image/jpeg', .9);
    });
  } finally {
    bitmap.close();
  }
}
