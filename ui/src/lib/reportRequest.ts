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
