import { showPanel } from './LazyChunkBoundary.tsx';
import { useI18n } from '../lib/i18n.tsx';
import { downloadStatus, messageCode, statusMessage, type MessageCode } from '../lib/updateState.ts';
import { useLayoutEffect, useRef, useState } from 'react';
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
  status?: string;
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
  trigger,
  info,
  onClose,
  onDismissVersion,
  onOpenPath,
  onNotify,
}: {
  open: boolean;
  trigger?: HTMLElement | null;
  info: UpdateCheckInfo | null;
  onClose: () => void;
  onDismissVersion: (version: string) => void;
  onOpenPath: (path: string) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}) {
  const [downloading, setDownloading] = useState<'msi' | 'portable' | null>(null);
  const [installing, setInstalling] = useState(false);
  const { locale, t } = useI18n();
  const [errorCode, setErrorCode] = useState<MessageCode | null>(null);
  const [lastDownload, setDownloaded] = useState<{
    kind: 'msi' | 'portable';
    savedPath: string;
    tag?: string;
    installId?: string;
  } | null>(null);

  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!open || !info?.hasUpdate || !node) return;
    const restore = trigger ?? document.activeElement;
    showPanel(node);
    return () => {
      node.close();
      if (restore instanceof HTMLElement && restore.isConnected) restore.focus({ preventScroll: true });
    };
  }, [open, info?.hasUpdate, trigger]);

  if (!open || !info || !info.hasUpdate) return null;

  const downloaded = lastDownload?.tag === info.latestTag ? lastDownload : null;
  const isPortable = info.runtimeMode === 'portable';
  const msiAsset = info.assets?.msi ?? null;
  const portableAsset = info.assets?.portable ?? null;
  const sumsUrl = info.assets?.sha256Sums?.url ?? null;

  const handleDownload = async (kind: 'msi' | 'portable') => {
    const asset = kind === 'msi' ? msiAsset : portableAsset;
    if (!asset || !sumsUrl) {
      setErrorCode('no_matching_asset');
      return;
    }
    setErrorCode(null);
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
      if (!resp.ok || !data.ok || typeof data.savedPath !== 'string' || !data.savedPath) {
        setErrorCode(messageCode(data.errorCode, 'download_failed', resp.status));
        return;
      }
      const installId = typeof data.installId === 'string' ? data.installId : undefined;
      const status = downloadStatus(data.verified, kind, installId);
      if (status === 'verification_failed') {
        setErrorCode(status);
        return;
      }
      setDownloaded({ kind, savedPath: data.savedPath, tag: info.latestTag, installId });
      onNotify(statusMessage(locale, status), 'ok');
    } catch {
      setErrorCode('download_failed');
    } finally {
      setDownloading(null);
    }
  };

  const handleInstallMsi = async () => {
    if (!downloaded || downloaded.kind !== 'msi' || !downloaded.installId) return;
    setInstalling(true);
    setErrorCode(null);
    try {
      const resp = await fetch(apiUrl('/api/update/install-msi'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msiPath: downloaded.savedPath, installId: downloaded.installId }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        setErrorCode(messageCode(data.errorCode, 'install_failed', resp.status));
        setDownloaded(null);
        setInstalling(false);
        return;
      }
      if (isTauriEnv()) {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().close();
      } else {
        onNotify(t('已启动 MSI 安装器，请关闭当前窗口后完成覆盖升级', 'Installer started. Close this window to finish updating.'), 'ok');
      }
    } catch {
      setErrorCode('install_failed');
      setInstalling(false);
    }
  };

  const handleOpenReleasePage = () => {
    if (!info.releaseUrl) return;
    void openExternalUrl(info.releaseUrl).then((res) => {
      if (!res.ok && res.error) onNotify(t('无法打开发行页', 'Could not open the release page.'), 'error');
    });
  };

  return (
    <dialog ref={dialog} aria-label={t('发现新版本', 'Update available')}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      className="m-auto w-full max-w-xl rounded-3xl bg-transparent p-0 backdrop:bg-black/40 backdrop:backdrop-blur-md">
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
              <h2 tabIndex={-1} className="panel-focus-title text-sm font-semibold text-[var(--text-primary)]">
                {t('发现新版本', 'Update available')} v{info.latestVersion}
              </h2>
              <div className="font-mono text-[10px] text-[var(--text-tertiary)]">
                {t('当前版本', 'Current version')} v{info.currentVersion} ·{' '}
                {isPortable ? t('便携版模式', 'Portable') : info.runtimeMode === 'installed' ? t('安装版模式', 'Installed') : t('开发模式', 'Development')}
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label={t('关闭更新窗口', 'Close update dialog')}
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
              {t('所有用户数据（芯片手册库、策略、修复历史）均独立存储在本地数据目录中，覆盖升级或替换便携版都不会丢失任何数据。', 'Datasheets, policies and repair history are stored separately in the local data folder.')}
            </span>
          </div>

          {info.releaseNotes && (
            <div className="space-y-1">
              <div className="font-semibold text-[var(--text-primary)]">{t('更新内容', 'Release notes')}</div>
              <pre className="max-h-44 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 font-sans text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
                {info.releaseNotes}
              </pre>
            </div>
          )}

          {errorCode && (
            <div className="flex items-center gap-2 rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-[var(--danger)]">
              <AlertOctagon className="h-4 w-4 shrink-0" />
              <div>{statusMessage(locale, errorCode)}
                <details><summary>{t('诊断信息', 'Diagnostics')}</summary>{errorCode}</details>
              </div>
            </div>
          )}

          {downloaded && (
            <div className="space-y-2 rounded-xl border border-[var(--ok-border)] bg-[var(--ok-soft)] p-3 text-[var(--ok)]">
              <div className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4" />
                <span>
                  {statusMessage(locale, downloaded.kind === 'msi' ? 'install_ready' : 'verified')}
                </span>
              </div>
              <div className="break-all font-mono text-[10px] opacity-90">
                {downloaded.savedPath}
              </div>
              {downloaded.kind === 'portable' && (
                <div className="text-[11px]">
                  {t('请先关闭 OhmWatch，再将下载的 ZIP 解压覆盖当前便携版目录即可完成升级。', 'Close OhmWatch, then extract the ZIP over the current portable folder.')}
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
                    {t('关闭程序并启动 MSI 覆盖升级', 'Close and run MSI installer')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenPath(downloaded.savedPath)}
                  className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--ok-border)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:brightness-105"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  {t('在文件夹中查看', 'Show in folder')}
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
              {t('忽略此版本', 'Skip this version')}
            </button>
            {info.releaseUrl && (
              <button
                type="button"
                onClick={handleOpenReleasePage}
                className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent)]"
              >
                <ExternalLink className="h-3 w-3" />
                {t('Release 页面', 'Release page')}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {msiAsset && sumsUrl && (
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
                {t('下载 MSI 安装包', 'Download MSI')}
              </button>
            )}
            {portableAsset && sumsUrl && isTauriEnv() && (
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
                {t('下载便携版 ZIP', 'Download portable ZIP')}
              </button>
            )}
          </div>
        </div>
      </div>
    </dialog>
  );
}
