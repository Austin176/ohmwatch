import { apiMediaUrl, apiUrl, isTauriEnv } from './api.ts';
import { safeExternalLink } from './workbenchStorage.ts';

export async function openPathInFolder(targetPath: string): Promise<{ ok: boolean; error?: string }> {
  const clean = targetPath.trim();
  if (!clean) return { ok: false, error: '目标路径为空' };
  try {
    const resp = await fetch(apiUrl('/api/open-path'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: clean }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, error: (data as { error?: string }).error || `打开文件夹失败（HTTP ${resp.status}）` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '无法连接本地引擎' };
  }
}

export async function openExternalUrl(rawUrl: string): Promise<{ ok: boolean; error?: string }> {
  const safe = safeExternalLink(rawUrl);
  if (!safe) return { ok: false, error: '已阻止不安全的外部链接' };
  if (isTauriEnv()) {
    try {
      const resp = await fetch(apiUrl('/api/open-external'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: safe }),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok) return { ok: true };
      return { ok: false, error: (data as { error?: string }).error || `打开浏览器失败（HTTP ${resp.status}）` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '打开系统浏览器失败' };
    }
  }
  window.open(safe, '_blank', 'noopener,noreferrer');
  return { ok: true };
}

export async function fetchPdfBlobUrl(sha256: string): Promise<string> {
  const clean = sha256.trim().toLowerCase();
  const resp = await fetch(apiUrl(`/api/datasheet/pdf/${encodeURIComponent(clean)}`));
  if (!resp.ok) throw new Error(`PDF 加载失败（HTTP ${resp.status}）`);
  const blob = await resp.blob();
  return URL.createObjectURL(blob);
}

export async function openDatasheetPdfExternal(sha256: string): Promise<{ ok: boolean; error?: string }> {
  const clean = sha256.trim().toLowerCase();
  if (!isTauriEnv()) {
    window.open(apiMediaUrl(`/api/datasheet/pdf/${encodeURIComponent(clean)}`), '_blank', 'noopener,noreferrer');
    return { ok: true };
  }
  try {
    const resp = await fetch(apiUrl('/api/open-datasheet-pdf'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256: clean }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, error: (data as { error?: string }).error || `调用系统 PDF 阅读器失败（HTTP ${resp.status}）` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '调用系统 PDF 阅读器失败' };
  }
}

export async function saveExportedEpro2(
  sourcePath: string,
  suggestedName?: string,
): Promise<{ ok: boolean; cancelled?: boolean; savedPath?: string; error?: string }> {
  const fallbackName =
    suggestedName ||
    sourcePath.split(/[/\\]/).filter(Boolean).pop() ||
    'ohmwatch-fixed.epro2';

  if (isTauriEnv()) {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const destPath = await save({
        defaultPath: fallbackName,
        filters: [{ name: 'EasyEDA Pro Project', extensions: ['epro2'] }],
      });
      if (!destPath) return { ok: false, cancelled: true };
      const resp = await fetch(apiUrl('/api/save-export-copy'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath, destPath }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return { ok: false, error: (data as { error?: string }).error || `保存失败（HTTP ${resp.status}）` };
      }
      return { ok: true, savedPath: (data as { savedPath?: string }).savedPath || destPath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '保存 .epro2 失败' };
    }
  }

  try {
    const resp = await fetch(apiUrl(`/api/download-export?path=${encodeURIComponent(sourcePath)}`));
    if (!resp.ok) {
      return { ok: false, error: resp.status === 404 ? '导出的 .epro2 文件已不存在' : `下载失败（HTTP ${resp.status}）` };
    }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackName;
    a.click();
    URL.revokeObjectURL(url);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '下载 .epro2 失败' };
  }
}

export async function saveTextDocument(
  content: string,
  suggestedName: string,
  ext: 'md' | 'html' | 'json',
  mimeType: string,
): Promise<{ ok: boolean; cancelled?: boolean; savedPath?: string; error?: string }> {
  if (isTauriEnv()) {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const filterNames: Record<typeof ext, string> = {
        md: 'Markdown Report',
        html: 'HTML Report',
        json: 'JSON File',
      };
      const destPath = await save({
        defaultPath: suggestedName,
        filters: [{ name: filterNames[ext], extensions: [ext] }],
      });
      if (!destPath) return { ok: false, cancelled: true };
      const resp = await fetch(apiUrl('/api/save-text-file'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destPath, content }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return { ok: false, error: (data as { error?: string }).error || `保存失败（HTTP ${resp.status}）` };
      }
      return { ok: true, savedPath: (data as { savedPath?: string }).savedPath || destPath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '保存文件失败' };
    }
  }

  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedName;
  a.click();
  URL.revokeObjectURL(url);
  return { ok: true };
}
