// SPDX-License-Identifier: AGPL-3.0-only
import { basename, dirname, resolve, win32 } from 'node:path';
import { invokeCode, listSessions, toPosixPath } from './lceda.ts';

export interface LocateScope {
  boardId?: string;
  boardName?: string;
  pageId?: string;
  pageName?: string;
  primitiveId?: string;
}

export interface LocateComponentParams extends LocateScope {
  sessionId?: string;
  projectPath?: string;
  designator?: string;
  net?: string;
  listSessionsFn?: typeof listSessions;
  invokeCodeFn?: typeof invokeCode;
}

export interface LocateComponentResult extends LocateScope {
  selected?: boolean;
  zoomed?: boolean;
  zoomReason?: string;
  ambiguous?: boolean;
  candidates?: Array<LocateScope & { sessionId?: string; path?: string | null; title?: string }>;
  copyOnly?: boolean;
  located: boolean;
  level?: string;
  designator?: string;
  sessionId?: string;
  reason?: string;
  hint?: string;
  message?: string;
}

function canonical(raw: string) {
  const path = raw.trim();
  if (process.platform === 'win32' || win32.isAbsolute(path) && !path.startsWith('/')) {
    return toPosixPath(win32.resolve(path)).toLowerCase();
  }
  return resolve(path);
}

function equivalent(a: string, b: string) {
  return a === b || (/\.eprj3$/i.test(a) && dirname(a) === b) ||
    (/\.eprj3$/i.test(b) && dirname(b) === a);
}

function stem(raw: string) {
  return basename(toPosixPath(raw.trim())).toLowerCase().replace(/\.(epro2|epro|eprj3|zip)$/i, '');
}

export async function locateComponentInLceda(
  params: LocateComponentParams,
): Promise<LocateComponentResult> {
  const designator = params.designator?.trim();
  const failed = { located: false, selected: false, zoomed: false };
  if (!designator) return params.net?.trim()
    ? { ...failed, reason: 'net_copy_only', copyOnly: true }
    : { ...failed, reason: 'missing_target' };

  let sessions: Awaited<ReturnType<typeof listSessions>>;
  try {
    sessions = (await (params.listSessionsFn ?? listSessions)(true))
      .filter(s => s.status === 'alive' && !s.headless);
  } catch {
    return { ...failed, reason: 'lceda_unavailable' };
  }
  const target = params.projectPath?.trim() && canonical(params.projectPath);
  const matches = sessions.filter(s => params.sessionId ? s.sessionId === params.sessionId
    : !target || (s.path && equivalent(canonical(s.path), target)));
  if (matches.length !== 1) {
    const candidates = matches.length ? matches : sessions.filter(s => target &&
      [s.path, s.title].some(value => value && stem(value) === stem(target)));
    return {
      ...failed, reason: candidates.length > 1 ? 'ambiguous_session' : 'no_matching_session',
      ambiguous: candidates.length > 1,
      candidates: candidates.map(({ sessionId, path, title }) => ({ sessionId, path, title })),
      hint: 'Open the exact project in EasyEDA Pro or confirm a sessionId.',
    };
  }
  const { sessionId } = matches[0]!;
  const { boardId, boardName, pageId, pageName, primitiveId } = params;
  const script = `
    const target = ${JSON.stringify({ designator, boardId, boardName, pageId, pageName, primitiveId })};
    const fail = reason => ({ located: false, selected: false, zoomed: false, reason });
    const editor = eda.dmt_EditorControl;
    const active = async (page, tab) => {
      const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
      return doc?.uuid === page.pageId && doc.tabId === tab;
    };
    const open = async page => {
      try {
        const tab = await editor.openDocument(page.pageId);
        if (!tab || !await editor.activateDocument(tab) || !await editor.waitForDocumentReady(tab)
            || !await active(page, tab)) return null;
        return tab;
      } catch { return null; }
    };
    const hits = [];
    let boards = [];
    for (let attempt = 0; attempt < 15 && !boards.length; attempt++) {
      boards = await eda.dmt_Board.getAllBoardsInfo();
      if (!boards.length) await new Promise(r => setTimeout(r, 350));
    }
    if (!boards.length) return fail('boards_unavailable');
    for (const board of boards) {
      // Live scans use PCB UUID, falling back to schematic UUID.
      const ids = [board.pcb?.uuid, board.schematic?.uuid, board.uuid, board.id, board.boardId];
      if (target.boardId && !ids.includes(target.boardId)) continue;
      if (target.boardName && target.boardName !== board.name) continue;
      if (!board.schematic?.uuid) continue;
      const info = await eda.dmt_Schematic.getSchematicInfo(board.schematic.uuid);
      if (!Array.isArray(info?.page)) return fail('pages_unavailable');
      for (const pg of info.page) {
        if (target.pageId && pg.uuid !== target.pageId) continue;
        if (target.pageName && pg.name !== target.pageName) continue;
        if (!pg.uuid) return fail('page_not_ready');
        const page = { boardId: target.boardId || ids.find(Boolean), boardName: board.name,
          pageId: pg.uuid, pageName: pg.name || pg.uuid };
        const tab = await open(page);
        if (!tab) return fail('page_not_ready');
        const components = await eda.sch_PrimitiveComponent.getAll();
        for (const c of components) {
          if (String(c.getState_Designator() || '').trim() !== target.designator) continue;
          const primitiveId = c.getState_PrimitiveId();
          if (!primitiveId) return fail('primitive_unavailable');
          if (!target.primitiveId || primitiveId === target.primitiveId) hits.push({ ...page, primitiveId });
        }
      }
    }
    if (!hits.length) return fail('component_not_found');
    if (hits.length > 1) return { ...fail('ambiguous'), ambiguous: true, candidates: hits };
    const hit = hits[0];
    const tab = await open(hit);
    if (!tab) return fail('page_not_ready');
    const current = await eda.sch_PrimitiveComponent.getAll();
    if (!current.some(c => c.getState_PrimitiveId() === hit.primitiveId &&
        String(c.getState_Designator() || '').trim() === target.designator)) return fail('component_changed');
    if (!await active(hit, tab)) return fail('page_not_ready');
    if (!await eda.sch_SelectControl.clearSelected()) return fail('selection_failed');
    if (!await active(hit, tab)) return fail('page_not_ready');
    if (!await eda.sch_SelectControl.doSelectPrimitives([hit.primitiveId])) return fail('selection_failed');
    const result = { ...hit, designator: target.designator, level: 'component', located: true, selected: true };
    try {
      if (await active(hit, tab) && await editor.zoomToSelectedPrimitives(tab)) return { ...result, zoomed: true };
      return { ...result, zoomed: false, zoomReason: 'zoom_failed' };
    } catch (err) {
      return { ...result, zoomed: false, zoomReason: String(err) };
    }
  `;
  try {
    const result = await (params.invokeCodeFn ?? invokeCode)<LocateComponentResult>(sessionId, script, 20_000);
    return { ...result, sessionId };
  } catch (err) {
    return { ...failed, reason: 'invoke_error', message: err instanceof Error ? err.message : String(err) };
  }
}
