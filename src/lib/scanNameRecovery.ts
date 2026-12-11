/**
 * Magic-card title recovery helpers.
 * OCR frequently splits a title into separate lines (e.g. "Dain" + "Ironfoot").
 * Keep adjacent title fragments together and rank complete-looking names higher.
 */
const BLACKLIST = /^(creature|instant|sorcery|artifact|enchantment|legendary|planeswalker|battle|land|illustrated by|artist|copyright|magic the gathering|token|{)/i;

export function normalizeOcrName(value: string): string {
  return value.normalize('NFKC')
    .replace(/[|]/g, 'I')
    .replace(/[{}<>()[\]_*~`^=+\\/]/g, ' ')
    .replace(/[^\p{L}\p{N}',:’&. -]/gu, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s.,:;\-]+|[\s.,:;\-]+$/g, '')
    .trim();
}

function plausibleLine(value: string): boolean {
  const letters = (value.match(/[\p{L}]/gu) || []).length;
  return letters >= 2 && value.length >= 2 && value.length <= 56 && !BLACKLIST.test(value);
}

export function extractOcrNameCandidates(text: string): string[] {
  const lines = text.split(/\r?\n/).map(normalizeOcrName).filter(Boolean);
  const candidates = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const current = lines[i];
    if (plausibleLine(current)) candidates.add(current);
    // OCR's line segmentation often breaks a long MTG title at a space.
    // Join adjacent fragments, but never combine type-line/artist/footer labels.
    if (i + 1 < lines.length && plausibleLine(current) && plausibleLine(lines[i + 1])) {
      const joined = `${current} ${lines[i + 1]}`.replace(/\s+/g, ' ').trim();
      if (joined.length <= 56 && joined.split(/\s+/).length <= 7) candidates.add(joined);
    }
    if (i + 2 < lines.length && plausibleLine(current) && plausibleLine(lines[i + 1]) && plausibleLine(lines[i + 2])) {
      const joined = `${current} ${lines[i + 1]} ${lines[i + 2]}`.replace(/\s+/g, ' ').trim();
      if (joined.length <= 56 && joined.split(/\s+/).length <= 7) candidates.add(joined);
    }
  }
  return [...candidates];
}

export function scoreOcrNameCandidate(value: string): number {
  const letters = (value.match(/[\p{L}]/gu) || []).length;
  const words = value.split(/\s+/).filter(Boolean);
  const garbage = (value.match(/[^\p{L}\p{N}'& -]/gu) || []).length;
  const isolatedShortWords = words.filter(word => word.length === 1).length;
  // Prefer a complete multiword title over a plausible first word such as "Dain".
  return letters * 2.4 + Math.min(words.length, 5) * 5 - garbage * 8 - isolatedShortWords * 4
    - (/[0-9]{2,}/.test(value) ? 18 : 0);
}

export function bestOcrNameCandidate(text: string): string {
  return extractOcrNameCandidates(text)
    .sort((a, b) => scoreOcrNameCandidate(b) - scoreOcrNameCandidate(a))[0] || '';
}
