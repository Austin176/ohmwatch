import type { ClassifiedGerberFile } from '../../../src/gerber/gerberImporter.ts';

export function camLayers(files: ClassifiedGerberFile[]) {
  return files.filter(f => f.gerber?.bbox || f.excellon?.bbox);
}

export function camBounds(files: ClassifiedGerberFile[]) {
  // Drill drawings can include a large tool legend far outside the actual board.
  const profiles = files.filter(f => f.role === 'profile' && f.gerber?.bbox);
  const physical = files.filter(f => f.role !== 'other');
  const source = profiles.length ? profiles : physical.length ? physical : files;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const f of source) {
    const b = f.gerber?.bbox ?? f.excellon?.bbox;
    if (!b) continue;
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  return maxX >= minX && maxY >= minY ? { minX, minY, maxX, maxY, unit: 'mm' } : null;
}

export function drawCamLayer(ctx: CanvasRenderingContext2D, file: ClassifiedGerberFile,
  x: (mm: number) => number, y: (mm: number) => number, scale: number) {
  const g = file.gerber;
  const polygon = (points: Array<{ xMm: number; yMm: number }>, dx = 0, dy = 0) => {
    if (points.length < 3) return;
    ctx.beginPath();
    for (const p of points) ctx.lineTo(x(p.xMm + dx), y(p.yMm + dy));
    ctx.closePath();
    ctx.fill('evenodd');
  };
  ctx.lineCap = 'round';
  const line = (s: { x1Mm: number; y1Mm: number; x2Mm: number; y2Mm: number; widthMm: number }) => {
    ctx.lineWidth = Math.max(0.8, s.widthMm * scale);
    ctx.beginPath();
    ctx.moveTo(x(s.x1Mm), y(s.y1Mm));
    ctx.lineTo(x(s.x2Mm), y(s.y2Mm));
    ctx.stroke();
  };
  for (const r of g?.regions ?? []) if (r.polarity === 'dark') polygon(r.points);
  for (const s of g?.segments ?? []) if (s.polarity === 'dark') line(s);
  for (const f of g?.flashes ?? []) {
    if (f.polarity !== 'dark') continue;
    if (f.outlineMm) {
      polygon(f.outlineMm, f.xMm, f.yMm);
      continue;
    }
    const w = Math.max(1, f.widthMm * scale);
    const h = Math.max(1, f.heightMm * scale);
    const radius = f.shape === 'circle' || f.shape === 'obround'
      ? Math.min(w, h) / 2 : (f.cornerRadiusMm ?? 0) * scale;
    ctx.beginPath();
    ctx.roundRect(x(f.xMm) - w / 2, y(f.yMm) - h / 2, w, h, radius);
    ctx.fill();
  }
  for (const slot of file.excellon?.slots ?? []) line(slot);
  for (const hit of file.excellon?.hits ?? []) {
    ctx.beginPath();
    ctx.arc(x(hit.xMm), y(hit.yMm), Math.max(1, hit.diameterMm * scale / 2), 0, Math.PI * 2);
    ctx.fill();
  }
}
