// SPDX-License-Identifier: AGPL-3.0-only
import { parseRecordLine } from './edaRecords.ts';

export interface ProjectProfile {
  boards?: Record<string, {title?: string}>;
  schematics?: Record<string, {board?: string}>;
}
export interface BoardSource { name: string; text: string }
interface Scope { id: string; name: string; sources: BoardSource[]; uncertain?: boolean }
const str = (v: unknown) => typeof v === 'string' ? v.trim() : '';

// Metadata can follow geometry, and a deleted document still has a DOCHEAD.
function documents(source: BoardSource) {
  const docs: Array<{type: string; id: string; meta: Record<string, unknown>; lines: string[]; deleted: boolean}> = [];
  for (const line of source.text.split(/\r?\n/)) {
    const record = /"(DOCHEAD|META|DELETE_DOC)"/.test(line) ? parseRecordLine(line) : null;
    if (record?.type === 'DOCHEAD') {
      docs.push({type: str(record.body.docType).toUpperCase(), id: str(record.body.uuid), meta: {}, lines: [], deleted:false});
    }
    const doc = docs.at(-1);
    if (!doc) continue;
    if (record?.type === 'META') doc.meta = record.body;
    if (record?.type === 'DELETE_DOC' && record.body.isDelete === true) doc.deleted = true;
    doc.lines.push(line);
  }
  return docs;
}

export function partitionBoardSources(sources: BoardSource[], profile?: ProjectProfile): Scope[] {
  const titles = new Map(Object.entries(profile?.boards ?? {}).map(([id, b]) => [id, str(b?.title)]));
  const parents = new Map(Object.entries(profile?.schematics ?? {}).map(([id, s]) => [id, str(s?.board)]));
  const files = sources.map(source => ({ source, docs: documents(source) }));
  const docs = files.flatMap(f => f.docs).filter(d => !d.deleted);
  const pcbs = docs.filter(d => d.type === 'PCB');
  for (const d of docs) {
    if (d.type === 'BOARD' && d.id) titles.set(d.id, str(d.meta.title));
    if (d.type === 'SCH' && d.id && d.meta.board) parents.set(d.id, str(d.meta.board));
  }
  const scopes = new Map<string, Scope>();
  const owners = new Set([...titles.keys(), ...parents.values(), ...docs.map(d => str(d.meta.board))].filter(Boolean));
  const sheets = new Set(docs.filter(d => d.type === 'SCH_PAGE').map(d => str(d.meta.schematic)).filter(Boolean));
  const multi = owners.size > 1 || pcbs.length > 1 || (sheets.size > 1 && [...sheets].some(id => !parents.get(id)));
  if (!multi && !files.some(f => f.docs.some(d => d.deleted))) return [{id: 'single', name: '', sources}];
  const pcbIds = new Map<string, string>();
  for (const {source, docs: parts} of files) {
    const ownership = new Map<typeof parts[number], string>();
    for (const d of parts) {
      if (d.deleted || !['PCB', 'SCH_PAGE'].includes(d.type)) continue;
      const sch = str(d.meta.schematic);
      const board = str(d.meta.board) || (sch && parents.get(sch));
      const id = multi ? board || 'unassigned:' + (sch || d.id) : 'single';
      if (d.type === 'PCB') {
        if (pcbIds.has(id)) throw new Error('BOARD_SCOPE_AMBIGUOUS: multiple PCBs under ' + id);
        pcbIds.set(id, d.id);
      }
      ownership.set(d, id);
      if (!scopes.has(id)) scopes.set(id, {
        id, name: titles.get(id) || str(d.meta.title) || id, sources: [], uncertain: multi && !board,
      });
    }
    // Share library definitions, never pages or PCB coordinates from another board.
    for (const id of new Set(ownership.values())) {
      const text = parts.filter(d => !d.deleted && (!ownership.has(d) || ownership.get(d) === id))
        .map(d => d.lines.join('\n')).join('\n');
      scopes.get(id)!.sources.push({name: source.name, text});
    }
  }
  if (!scopes.size) {
    if (files.some(f => f.docs.some(d => d.deleted))) throw new Error('NO_ACTIVE_BOARD_DOCUMENTS');
    return [{id: 'single', name: '', sources}];
  }
  // The native API identifies a board by its PCB UUID, even across an archive import.
  for (const scope of scopes.values()) scope.id = pcbIds.get(scope.id) || scope.id;
  return [...scopes.values()];
}

export function partitionLegacySources(sources: BoardSource[]): Scope[] {
  const project = sources.find(e => /(^|\/)project\.json$/i.test(e.name));
  const single = [{id: 'single', name: '', sources}];
  if (!project && sources.filter(e => /\.epcb$/i.test(e.name)).length <= 1) return single;
  let boards: Record<string, {schematic?: string; pcb?: string}> = {};
  try { if (project) boards = JSON.parse(project.text)?.boards ?? {}; }
  catch { /* parseEpro1Archive reports the source and blocks coverage */ }
  const entries = Object.entries(boards).filter(([,b]) => b && typeof b === 'object');
  if (entries.length <= 1 && sources.filter(e => /\.epcb$/i.test(e.name)).length <= 1) return single;
  const groups = entries.map(([name,b]) => ({id: b.pcb || b.schematic || name, name, sources: [] as BoardSource[]}));
  for (const source of sources) {
    const match = /(?:^|\/)SHEET\/([^/]+)\/[^/]+\.esch$/i.exec(source.name);
    const pcb = /(?:^|\/)([^/]+)\.epcb$/i.exec(source.name);
    if (!/\.(esch|epcb)$/i.test(source.name)) {
      for (const group of groups) group.sources.push(source);
      continue;
    }
    const owners = groups.filter((_,i) => match ? entries[i][1].schematic === match[1] : pcb && entries[i][1].pcb === pcb[1]);
    if (owners.length !== 1) throw new Error('BOARD_SCOPE_AMBIGUOUS: ' + source.name);
    owners[0].sources.push(source);
  }
  return groups;
}
