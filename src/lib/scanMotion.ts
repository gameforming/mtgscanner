import type { CardQuad } from './cardVision';
/** Combines centre drift, corner drift, apparent size change and detector confidence. */
export function measureCardMotion(previous: CardQuad, current: CardQuad, width: number, height: number): { score: number; stable: boolean } {
  const diagonal = Math.max(1, Math.hypot(width, height));
  const centre = (q: CardQuad) => ({ x: q.points.reduce((s,p) => s+p.x, 0)/4, y: q.points.reduce((s,p) => s+p.y, 0)/4 });
  const a = centre(previous), b = centre(current);
  const centreDrift = Math.hypot(a.x-b.x, a.y-b.y) / diagonal;
  let cornerDrift = 0;
  for (let i=0;i<4;i++) cornerDrift += Math.hypot(previous.points[i].x-current.points[i].x, previous.points[i].y-current.points[i].y) / diagonal;
  cornerDrift /= 4;
  const area = (q: CardQuad) => { const p=q.points; let sum=0; for(let i=0;i<4;i++) sum += p[i].x*p[(i+1)%4].y-p[(i+1)%4].x*p[i].y; return Math.abs(sum/2); };
  const areaA=Math.max(1,area(previous)), areaB=Math.max(1,area(current));
  const sizeChange=Math.abs(areaA-areaB)/Math.max(areaA,areaB);
  const confidenceChange=Math.abs(previous.confidence-current.confidence);
  const score=centreDrift*.3+cornerDrift*.48+sizeChange*.17+confidenceChange*.05;
  return { score, stable: score < .014 && confidenceChange < .18 };
}
