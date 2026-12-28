import type { ScanRecord } from '../types/workbench.ts';

export async function requestReport(url: string, payload: object, format: 'markdown' | 'html') {
  const body = JSON.stringify(payload);
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
  if (!response.ok) throw new Error(`报告导出失败（HTTP ${response.status}），请重新扫描后再导出。`);
  const data = await response.json();
  if (typeof data[format] !== 'string' || !data[format].trim()) throw new Error('报告内容无效，请重新扫描。');
  return { text: data[format] as string, filename: typeof data.filename === 'string' ? data.filename.trim() : '' };
}

export async function requestHtmlReport(
  url: string,
  payload: object,
  scan: ScanRecord,
  presetName: string,
  loadRenderer = () => import('./localHtmlReport.ts'),
) {
  const report = await requestReport(url, payload, 'html');
  if (report) return report;

  const renderer = await loadRenderer().catch((cause: unknown) => {
    throw new Error('无法加载本地 HTML 报告模块，请重新打开应用后重试。 Failed to load the local HTML report module. Reopen the app and retry.', { cause });
  });
  return { text: renderer.buildInteractiveHtmlReport(scan, presetName), filename: '' };
}
