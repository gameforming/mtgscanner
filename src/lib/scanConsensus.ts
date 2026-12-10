/** Stable voting for repeated OCR reads; penalizes noisy punctuation and implausible strings. */
export type OcrVote = { text: string; value: string; confidence: number; view: number };
export function chooseOcrConsensus(votes: OcrVote[]): OcrVote {
  const valid = votes.filter(v => v.value.trim().length > 0);
  if (!valid.length) return votes[0] || { text: '', value: '', confidence: 0, view: -1 };
  const groups = new Map<string, OcrVote[]>();
  for (const vote of valid) { const key = vote.value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); const list = groups.get(key) || []; list.push(vote); groups.set(key, list); }
  let best: OcrVote | null = null, bestScore = -Infinity;
  for (const group of groups.values()) { const average = group.reduce((s, v) => s + v.confidence, 0) / group.length; const agreement = Math.min(1, group.length / 3); const score = average + agreement * 22 + Math.min(12, group[0].value.length) - (group[0].value.match(/[^\p{L}\p{N}'& -]/gu) || []).length * 7; if (score > bestScore) { bestScore = score; best = { ...group.sort((a,b) => b.confidence-a.confidence)[0], confidence: score }; } }
  return best || valid[0];
}
