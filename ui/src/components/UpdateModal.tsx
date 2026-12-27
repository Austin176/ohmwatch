import { useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { apiUrl, isTauriEnv } from '../lib/api.ts';
import { openExternalUrl } from '../lib/desktopActions.ts';

export interface UpdateReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface UpdateCheckInfo {
  ok: boolean;
  offline?: boolean;
  currentVersion: string;
  runtimeMode?: 'installed' | 'portable' | 'dev';
  hasUpdate?: boolean;
  latestVersion?: string;
  latestTag?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  publishedAt?: string | null;
  assets?: {
    msi: UpdateReleaseAsset | null;
    portable: UpdateReleaseAsset | null;
    sha256Sums: UpdateReleaseAsset | null;
  };
  error?: string;
}

export function UpdateModal({
  open,
  info,
  onClose,
  onDismissVersion,
  onOpenPath,
  onNotify,
}: {
  open: boolean;
  info: UpdateCheckInfo | null;
  onClose: () => void;
  onDismissVersion: (version: string) => void;
  onOpenPath: (path: string) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}) {
  const [downloading, setDownloading] = useState<'msi' | 'portable' | null>(null);
  const [installing, setInstalling] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [lastDownload, setDownloaded] = useState<{
    kind: 'msi' | 'portable';
    savedPath: string;
    tag?: string;
    verified: boolean;
    installId?: string;
  } | null>(null);

  if (!open || !info || !info.hasUpdate) return null;

  const downloaded = lastDownload?.tag === info.latestTag ? lastDownload : null;
  const isPortable = info.runtimeMode === 'portable';
  const msiAsset = info.assets?.msi ?? null;
  const portableAsset = info.assets?.portable ?? null;
  const sumsUrl = info.assets?.sha256Sums?.url ?? null;

  const handleDownload = async (kind: 'msi' | 'portable') => {
    const asset = kind === 'msi' ? msiAsset : portableAsset;
    if (!asset) {
      setErrorMsg(`当前 Release 未附带 ${kind === 'msi' ? 'MSI 安装包' : '便携版 ZIP'}`);
      return;
    }
    setErrorMsg('');
    setDownloading(kind);
    setDownloaded(null);
    try {
      let destPath: string | undefined;
      if (kind === 'portable' && isTauriEnv()) {
        const { save } = await import('@tauri-apps/plugin-dialog');
        const chosen = await save({
          defaultPath: asset.name || `OhmWatch-${info.latestVersion}-Portable.zip`,
          filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
        });
        if (!chosen) {
          setDownloading(null);
          return;
        }
        destPath = chosen;
      }
      const resp = await fetch(apiUrl('/api/update/download'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          tag: info.latestTag,
          downloadUrl: asset.url,
          sha256Url: sumsUrl,
          fileName: asset.name,
          ...(destPath ? { destPath } : {}),
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        setErrorMsg((data as { error?: string }).error || `下载失败（HTTP ${resp.status}）`);
        return;
      }
      const savedPath = String((data as { savedPath?: string }).savedPath || '');
      const verified = Boolean((data as { verified?: boolean }).verified);
      const installId = typeof data.installId === 'string' ? data.installId : undefined;
      setDownloaded({ kind, savedPath, tag: info.latestTag, verified, installId });
      onNotify(
        verified ? '更新包已下载并通过 SHA-256 完整性校验' : '更新包已下载完成',
        'ok',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '下载更新失败');
    } finally {
      setDownloading(null);
    }
  };

  const handleInstallMsi = async () => {
    if (!downloaded || downloaded.kind !== 'msi' || !downloaded.installId) return;
    setInstalling(true);
    setErrorMsg('');
    try {
      const resp = await fetch(apiUrl('/api/update/install-msi'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msiPath: downloaded.savedPath, installId: downloaded.installId }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        setErrorMsg((data as { error?: string }).error || '启动 MSI 安装器失败');
        setInstalling(false);
        return;
      }
      if (isTauriEnv()) {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().close();
      } else {
        onNotify('已启动 MSI 安装器，请关闭当前窗口后完成覆盖升级', 'ok');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '启动 MSI 安装器失败');
      setInstalling(false);
    }
  };

  const handleOpenReleasePage = () => {
    if (!info.releaseUrl) return;
    void openExternalUrl(info.releaseUrl).then((res) => {
      if (!res.ok && res.error) onNotify(res.error, 'error');
    });
  };

  return (
    <div className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-md">
      <div
        className="liquid-glass-floating animate-modal-enter flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                发现新版本 v{info.latestVersion}
              </div>
              <div className="font-mono text-[10px] text-[var(--text-tertiary)]">
                当前版本 v{info.currentVersion} ·{' '}
                {isPortable ? '便携版模式' : info.runtimeMode === 'installed' ? '安装版模式' : '开发模式'}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="fluent-press rounded-lg p-1.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-5 text-xs">
          <div className="flex items-start gap-2 rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] p-3 text-[11px] text-[var(--ok)]">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              所有用户数据（芯片手册库、策略、修复历史）均独立存储在本地数据目录中，覆盖升级或替换便携版都不会丢失任何数据。
            </span>
          </div>

          {info.releaseNotes && (
            <div className="space-y-1">
              <div className="font-semibold text-[var(--text-primary)]">更新内容</div>
              <pre className="max-h-44 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 font-sans text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
                {info.releaseNotes}
              </pre>
            </div>
          )}

          {errorMsg && (
            <div className="flex items-center gap-2 rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-[var(--danger)]">
              <AlertOctagon className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {downloaded && (
            <div className="space-y-2 rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] p-3 text-[var(--ok)]">
              <div className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4" />
                <span>
                  {downloaded.verified ? '下载完成且 SHA-256 校验通过' : '下载完成'}
                </span>
              </div>
              <div className="break-all font-mono text-[10px] opacity-90">
                {downloaded.savedPath}
              </div>
              {downloaded.kind === 'portable' && (
                <div className="text-[11px]">
                  请先关闭 OhmWatch，再将下载的 ZIP 解压覆盖当前便携版目录即可完成升级。
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {downloaded.kind === 'msi' && downloaded.installId && (
                  <button
                    type="button"
                    disabled={installing}
                    onClick={() => void handleInstallMsi()}
                    className="fluent-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--ok)] px-3.5 py-1.5 text-xs font-semibold text-white hover:brightness-110 disabled:opacity-50"
                  >
                    {installing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                    关闭程序并启动 MSI 覆盖升级
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenPath(downloaded.savedPath)}
                  className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--ok-border)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:brightness-105"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  在文件夹中查看
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (info.latestVersion) onDismissVersion(info.latestVersion);
                onClose();
              }}
              className="fluent-press rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              忽略此版本
            </button>
            {info.releaseUrl && (
              <button
                type="button"
                onClick={handleOpenReleasePage}
                className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent)]"
              >
                <ExternalLink className="h-3 w-3" />
                Release 页面
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {msiAsset && (
              <button
                type="button"
                disabled={Boolean(downloading)}
                onClick={() => void handleDownload('msi')}
                className={`fluent-press inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                  !isPortable
                    ? 'bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)]'
                    : 'border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] text-[var(--text-primary)] hover:border-[var(--accent-border)]'
                }`}
              >
                {downloading === 'msi' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                下载 MSI 安装包
              </button>
            )}
            {portableAsset && (
              <button
                type="button"
                disabled={Boolean(downloading)}
                onClick={() => void handleDownload('portable')}
                className={`fluent-press inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                  isPortable
                    ? 'bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)]'
                    : 'border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] text-[var(--text-primary)] hover:border-[var(--accent-border)]'
                }`}
              >
                {downloading === 'portable' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                下载便携版 ZIP
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
