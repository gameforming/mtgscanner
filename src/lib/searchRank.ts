/** Local ranking helpers: accent-insensitive partial matching and typo tolerance. */
export function normalizeSearchText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = next;
  }
  return prev[b.length];
}

export function rankCardName(name: string, input: string): number {
  const n = normalizeSearchText(name);
  const q = normalizeSearchText(input);
  if (!q) return 0;
  if (n === q) return 1000;
  if (n.startsWith(q)) return 900 - Math.min(80, n.length - q.length);
  if (n.includes(q)) return 800 - n.indexOf(q);
  const words = n.split(' ');
  const queryWords = q.split(' ');
  const allWordsMatch = queryWords.every((queryWord) => words.some((word) => word.startsWith(queryWord) || word.includes(queryWord)));
  if (allWordsMatch) return 700;
  const best = words.reduce((score, word) => Math.max(score, 1 - levenshtein(word, q) / Math.max(word.length, q.length, 1)), 0);
  const whole = 1 - levenshtein(n, q) / Math.max(n.length, q.length, 1);
  const score = Math.max(best, whole);
  return score >= 0.55 ? Math.round(score * 600) : -1;
}
