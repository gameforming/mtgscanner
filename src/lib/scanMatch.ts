/** Ranking helpers for noisy OCR against Scryfall's canonical card names. */
export function normalizeCardName(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = previous[j];
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = old;
    }
  }
  return previous[b.length];
}

function tokenOverlap(a: string, b: string): number {
  const left = new Set(a.split(' ').filter(Boolean));
  const right = new Set(b.split(' ').filter(Boolean));
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const token of left) if (right.has(token)) common++;
  return (2 * common) / (left.size + right.size);
}

export function scoreCardName(ocr: string, candidate: string): number {
  const a = normalizeCardName(ocr);
  const b = normalizeCardName(candidate);
  if (!a || !b) return 0;
  if (a === b) return a.split(' ').length > 1 ? 1 : .86;
  // In OCR a one-word prefix often means the remaining title was clipped.
  // Prefer a complete canonical title such as 'Dain Ironfoot' over the bare
  // fragment 'Dain' while still keeping close typo matches near the top.
  if (b.startsWith(`${a} `)) return Math.min(.99, .9 + Math.min(.09, a.length / b.length * .09));
  const edit = 1 - editDistance(a, b) / Math.max(a.length, b.length);
  const token = tokenOverlap(a, b);
  const prefix = b.startsWith(a) ? Math.min(.25, a.length / b.length * .25) : 0;
  const contains = b.includes(a) ? .12 : 0;
  const wordStart = b.split(' ').some((word) => word.startsWith(a)) ? .07 : 0;
  return Math.min(1, edit * .58 + token * .26 + prefix + contains + wordStart);
}

export function rankCardNames(ocr: string, candidates: string[]): string[] {
  return [...new Set(candidates.filter(Boolean))]
    .map((name) => ({ name, score: scoreCardName(ocr, name) }))
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
    .map(({ name }) => name);
}
