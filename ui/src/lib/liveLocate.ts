// SPDX-License-Identifier: AGPL-3.0-only
import type { LocateComponentResult, LocateScope } from '../../../src/cli/locate.ts';
import type { ScanRecord } from '../types/workbench.ts';

type ResponseData = Partial<LocateComponentResult> & { code?: string };

export async function liveLocate(
  url: string, locale: string, projectPath: string, token: string, kind: 'designator' | 'net',
  scan?: Pick<ScanRecord, 'scanId' | 'sourceHash'> | null, scope: LocateScope = {},
  copy = (text: string) => navigator.clipboard.writeText(text),
  request = fetch,
): Promise<string> {
  const t = (zh: string, en: string) => locale === 'en' ? en : zh;
  let copied = false;
  try {
    await copy(token);
    copied = true;
  } catch { /* Selection remains useful without clipboard permission. */ }

  let result: ResponseData = {};
  if (kind === 'designator' && projectPath.trim()) {
    const { boardId, boardName, pageId, pageName, primitiveId } = scope;
    try {
      const response = await request(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath, designator: token, scanId: scan?.scanId,
          sourceHash: scan?.sourceHash, boardId, boardName, pageId, pageName, primitiveId }),
      });
      const data = await response.json() as ResponseData;
      result = response.ok ? data : { code: data.code };
    } catch { /* Report the clipboard outcome even when EDA is unavailable. */ }
  }
  const clipboard = copied ? t('已复制', 'Copied') : t('复制失败，剪贴板不可用', 'Copy failed, clipboard unavailable');
  let action = kind === 'net' || !projectPath.trim() ? '' : t('未在 EDA 中定位', 'Not located in EDA');
  if (result.selected) {
    action = result.zoomed ? t('已选中并缩放', 'Selected and zoomed')
      : t('已选中，但缩放失败', 'Selected, zoom failed');
    if (result.pageName) action += ' · ' + result.pageName;
  } else if (result.code === 'stale_scan') {
    action = t('扫描已过期，请重新扫描', 'Stale scan, rescan the project');
  } else if (result.reason === 'no_matching_session' || result.reason === 'ambiguous_session') {
    action = t('工程会话不匹配或不唯一，请确认会话', 'No unique matching project session, confirm the session');
  } else if (result.ambiguous) {
    const labels = result.candidates?.map(c => [c.boardName || c.boardId, c.pageName || c.pageId, c.primitiveId]
      .filter(Boolean).join('/')).join(', ');
    action = t('多处匹配，请手动确认板和图页', 'Multiple matches, confirm board and page manually');
    if (labels) action += ' · ' + labels;
  } else if (result.reason === 'page_not_ready') {
    action = t('图页未就绪', 'Page not ready');
  }
  const hint = copied && !result.selected && !action ? t('在 EDA 中按 Ctrl+F 查找', 'Use Ctrl+F in EDA') : '';
  return [token, action, clipboard, hint].filter(Boolean).join(' · ');
}
