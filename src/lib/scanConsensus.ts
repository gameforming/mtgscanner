/**
 * Consensus across differently cropped/enhanced OCR views.
 * A frequent failure is a correct first token repeated in several views while
 * one or two wider crops recover the complete title. In that case the longer
 * Scryfall-style title should win rather than the truncated prefix.
 */
export type OcrVote = { text: string; value: string; confidence: number; view: number };
const keyOf = (value: string) => value.toLocaleLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function chooseOcrConsensus(votes: OcrVote[]): OcrVote {
  const valid = votes.filter(v => v.value.trim().length > 0);
  if (!valid.length) return votes[0] || { text: '', value: '', confidence: 0, view: -1 };

  const groups = new Map<string, OcrVote[]>();
  for (const vote of valid) {
    const key = keyOf(vote.value);
    const list = groups.get(key) || [];
    list.push(vote);
    groups.set(key, list);
  }

  // Re-attribute votes for a shorter prefix to a longer candidate only when
  // the longer title was independently read by at least one OCR variant.
  // Example: "Dain" + "Dain Ironfoot" => the complete title gets both votes.
  for (const [shortKey, shortVotes] of [...groups.entries()]) {
    const extensions = [...groups.keys()].filter(longKey => longKey.startsWith(`${shortKey} `));
    if (extensions.length === 1) {
      const target = groups.get(extensions[0])!;
      target.push(...shortVotes.map(vote => ({ ...vote, value: valid.find(v => keyOf(v.value) === extensions[0])?.value || vote.value })));
      groups.delete(shortKey);
    }
  }

  let best: OcrVote | null = null;
  let bestScore = -Infinity;
  for (const group of groups.values()) {
    const representative = group.slice().sort((a, b) => b.confidence - a.confidence || b.value.length - a.value.length)[0];
    const average = group.reduce((sum, vote) => sum + vote.confidence, 0) / group.length;
    const agreement = Math.min(1, group.length / 3);
    const words = representative.value.trim().split(/\s+/).filter(Boolean).length;
    const garbage = (representative.value.match(/[^\p{L}\p{N}'& -]/gu) || []).length;
    const score = average + agreement * 20 + Math.min(16, representative.value.length) + Math.min(3, words - 1) * 7 - garbage * 8;
    if (score > bestScore) {
      bestScore = score;
      best = { ...representative, confidence: score };
    }
  }
  return best || valid[0];
}
