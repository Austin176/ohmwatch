// SPDX-License-Identifier: AGPL-3.0-only
import { basename, resolve } from 'node:path';
import { invokeCode, listSessions, selectInteractiveSession, toPosixPath } from './lceda.ts';

export interface LocateComponentParams {
  projectPath?: string;
  designator?: string;
  net?: string;
  listSessionsFn?: typeof listSessions;
  invokeCodeFn?: typeof invokeCode;
}

export interface LocateComponentResult {
  located: boolean;
  level?: string;
  designator?: string;
  pageName?: string;
  sessionId?: string;
  reason?: string;
  hint?: string;
  message?: string;
}

function normalizeProjectStem(raw: string): string {
  return basename(raw.trim()).toLowerCase().replace(/\.(epro2|epro|eprj3|zip)$/i, '');
}

export async function locateComponentInLceda(
  params: LocateComponentParams,
): Promise<LocateComponentResult> {
  const designator = params.designator?.trim();
  const net = params.net?.trim();
  if (!designator && !net) {
    return { located: false, reason: 'missing_target' };
  }

  const listFn = params.listSessionsFn ?? listSessions;
  const invokeFn = params.invokeCodeFn ?? invokeCode;

  let sessions: Awaited<ReturnType<typeof listSessions>> = [];
  try {
    sessions = await listFn(true);
  } catch {
    return { located: false, reason: 'lceda_unavailable' };
  }

  const targetNorm = params.projectPath?.trim()
    ? toPosixPath(resolve(params.projectPath.trim())).toLowerCase()
    : '';

  const targetStem = params.projectPath?.trim() ? normalizeProjectStem(params.projectPath) : '';
  let matched = targetNorm
    ? sessions.find((s) => {
        if (!s.path) return false;
        const sNorm = toPosixPath(resolve(s.path)).toLowerCase();
        return (
          sNorm === targetNorm ||
          sNorm.startsWith(targetNorm + '/') ||
          targetNorm.startsWith(sNorm + '/')
        );
      })
    : selectInteractiveSession(sessions);

  if (!matched && targetStem) {
    const stemHits = sessions.filter((s) => {
      const pathStem = s.path ? normalizeProjectStem(s.path) : '';
      const titleStem = (s.title ?? '').trim().toLowerCase().replace(/\.(epro2|epro|eprj3|zip)$/i, '');
      return pathStem === targetStem || titleStem === targetStem;
    });
    if (stemHits.length === 1) matched = stemHits[0];
  }

  if (!matched) {
    return {
      located: false,
      reason: 'no_matching_session',
      hint: 'Open the matching project in EasyEDA Pro (嘉立创EDA专业版) to enable live component highlight/zoom.',
    };
  }

  if (!designator) {
    return { located: false, reason: 'net_copy_only' };
  }

  const script = `
    const targetDes = ${JSON.stringify(designator)};
    let boards = [];
    for (let attempt = 0; attempt < 15; attempt++) {
      boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];
      if (boards.length > 0) break;
      await new Promise((r) => setTimeout(r, 350));
    }
    const pages = [];
    for (const b of boards) {
      if (!b?.schematic?.uuid) continue;
      const info = await eda.dmt_Schematic.getSchematicInfo(b.schematic.uuid).catch(() => null);
      for (const pg of info?.page || []) {
        if (pg?.uuid && !pages.some((p) => p.uuid === pg.uuid)) pages.push(pg);
      }
    }
    const locateOnActivePage = async (pageName, tabId) => {
      const comps = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
      const hit = comps.find((c) => String(c.getState_Designator?.() || '').trim() === targetDes);
      if (!hit) return null;
      const pid = hit.getState_PrimitiveId?.();
      if (!pid) return null;
      try { eda.sch_SelectControl.clearSelected(); } catch {}
      const selected = await eda.sch_SelectControl.doSelectPrimitives([pid]).catch(() => false);
      if (selected && tabId) {
        await eda.dmt_EditorControl.zoomToSelectedPrimitives(tabId).catch(() => false);
      }
      return { located: Boolean(selected), level: 'component', designator: targetDes, pageName };
    };
    if (pages.length > 0) {
      for (const pg of pages) {
        const tabId = await eda.dmt_EditorControl.openDocument(pg.uuid).catch(() => null);
        if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
          await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => false);
        }
        const res = await locateOnActivePage(pg.name || pg.uuid, tabId);
        if (res) return res;
      }
    } else {
      const res = await locateOnActivePage('active', undefined);
      if (res) return res;
    }
    return { located: false, reason: 'component_not_found' };
  `;

  try {
    const result = await invokeFn<{
      located: boolean;
      level?: string;
      designator?: string;
      pageName?: string;
      reason?: string;
    }>(matched.sessionId, script, 20_000);
    return { ...result, sessionId: matched.sessionId };
  } catch (err) {
    return {
      located: false,
      reason: 'invoke_error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
