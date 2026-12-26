// SPDX-License-Identifier: AGPL-3.0-only
export const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const textValue = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');

export function parseRecordLine(line: string): { type: string; id: string; body: Record<string, unknown> } | null {
  const sep = line.indexOf('||');
  if (sep < 0) return null;
  let left: Record<string, unknown> | null = null, right: Record<string, unknown> | null = null;
  try { left = asRecord(JSON.parse(line.slice(0, sep).trim())); } catch { return null; }
  const rightText = line.slice(sep + 2).trim().replace(/\|+$/, '').trim();
  if (rightText) { try { right = asRecord(JSON.parse(rightText)); } catch { return null; } }
  const header = typeof left?.type === 'string' ? left : typeof right?.type === 'string' ? right : null;
  if (!header || !left || !textValue(header.type)) return null;
  // Ticketed deletions have an empty payload (|||), never a JSON null body.
  if (!rightText && line.trimEnd().endsWith('|||') && header.type !== 'DOCHEAD' &&
      textValue(header.id) && typeof header.ticket === 'number')
    return {type: 'TOMBSTONE', id: textValue(header.id), body: {}};
  const body = header === left ? right : left;
  if (!body || (header.type === 'DOCHEAD' && (typeof body.docType !== 'string' || !body.docType.trim()))) return null;
  return { type: textValue(header.type), id: textValue(header.id), body };
}
