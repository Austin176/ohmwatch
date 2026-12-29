import { Component, lazy, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';
import { useI18n } from '../lib/i18n.tsx';

// A closed native dialog cannot accept focus. Keep showModal's return target intact.
export function showPanel(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  focusPanelTitle(dialog.querySelector<HTMLElement>('.panel-focus-title'));
}

// Stable callback ref also used directly on custom overlay headings.
export function focusPanelTitle(title: HTMLElement | null) {
  title?.focus({ preventScroll: true });
}

function focusWorkbench() {
  // A menu item may already be gone, or a background panel may lack a trigger.
  const header = document.querySelector('.app-header');
  const target = header?.querySelector<HTMLButtonElement>('.stage-nav button[aria-pressed="true"][title]')
    ?? header?.querySelector<HTMLButtonElement>('button[aria-expanded]');
  target?.focus({ preventScroll: true });
}

export function dismissOnEscape(event: KeyboardEvent, close: () => void) {
  if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  event.stopPropagation();
  close();
}

function restoreOpener(trigger?: Element | null) {
  queueMicrotask(() => {
    if (document.activeElement !== document.body) return;
    if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    if (document.activeElement === document.body) focusWorkbench();
  });
}

export function focusPreview(panel: HTMLElement | null) {
  if (!panel) return;
  const opener = document.activeElement;
  panel.querySelector<HTMLButtonElement>('button:last-of-type')?.focus();
  return () => restoreOpener(opener);
}

function RecoveryCard({ retry, close, root, remember }: { remember: (trigger: Element | null) => HTMLElement | undefined; retry: () => void; close?: () => void; root: boolean }) {
  const { t } = useI18n();
  // The persistent toolbar action has no parent dialog to dismiss.
  const [collapsed, setCollapsed] = useState(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = retryButton.current;
    if (!button) return;
    const trigger = remember(document.activeElement);
    const card = button.closest('[role="alert"]') ?? button;
    button.focus();
    return () => {
      // Restore before showModal() records its return target. Leave intentional
      // navigation outside the recovery card alone.
      if (!card.contains(document.activeElement) && document.activeElement !== document.body) return;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      if (document.activeElement === document.body || card.contains(document.activeElement)) {
        focusWorkbench();
      }
    };
  }, [collapsed, remember]);
  if (collapsed) return <button ref={retryButton} className="dock-action chunk-retry" onClick={retry}>{t('重试投板放行', 'Retry Fab Gate')}</button>;
  return (
    <div role="alert" className={close || root
      ? 'fixed left-1/2 top-1/2 z-[200] flex max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-wrap items-center gap-3 rounded-lg border border-slate-400 bg-slate-950 p-4 text-sm text-white shadow-xl'
      : 'flex items-center gap-2 rounded bg-slate-950 p-1 text-xs text-white'}>
      {root ? t('工作台遇到错误', 'The workbench encountered an error')
        : t('面板加载失败', 'Panel failed to load')}
      <button ref={retryButton} type="button" className="chunk-retry rounded bg-white px-3 py-1 font-bold text-slate-950" onClick={retry}>
        {t('重试', 'Retry')}
      </button>
      {!root && <button type="button" className="rounded border border-white px-3 py-1 text-white" onClick={close ?? (() => setCollapsed(true))}>
        {t('关闭', 'Close')}
      </button>}
    </div>
  );
}

type BoundaryProps = { customOverlay?: boolean; chunkTrigger?: HTMLElement | null; children: ReactNode; resetChunk?: () => void; close?: () => void };

class LazyChunkBoundary extends Component<BoundaryProps> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    // Reset after commit so a failed first mount cannot loop during Suspense replay.
    this.props.resetChunk?.();
  }

  // Capture during construction, before child heading refs run during commit.
  private opener = this.props.customOverlay ? this.props.chunkTrigger ?? document.activeElement : undefined;

  // Suspense can hide the boundary during retry and skip componentDidUpdate.
  // Save the opener before moving focus into the failed panel.
  private remember = (target: Element | null) => {
    const opener = target === document.body ? this.props.chunkTrigger : target;
    this.opener ??= opener;
    return this.opener instanceof HTMLElement && this.opener !== document.body ? this.opener : undefined;
  };

  componentDidUpdate(_: BoundaryProps, previous: { failed: boolean }) {
    // A root retry replaces the entire workbench, including the old trigger.
    if (!previous.failed || this.state.failed) return;
    if (document.activeElement === document.body) focusWorkbench();
  }

  componentWillUnmount() {
    if (this.props.customOverlay || this.opener) restoreOpener(this.opener);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <RecoveryCard remember={this.remember} root={!this.props.resetChunk} close={this.props.close}
      retry={() => this.setState({ failed: false })} />;
  }
}

export function ErrorBoundary({ children }: { children: ReactNode }) {
  return <LazyChunkBoundary>{children}</LazyChunkBoundary>;
}

export function retryableLazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  type P = ComponentProps<T>;
  // Keep a stable type across suspended renders. Retry and close/reopen both
  // mount the replacement type instead of React.lazy's cached rejection.
  let Panel = lazy(load);
  function Content(props: P) {
    const View = Panel as ComponentType<P>;
    return <View {...props} />;
  }
  return function RecoverablePanel({ onChunkClose, customOverlay, chunkTrigger, ...props }: P & { customOverlay?: boolean; chunkTrigger?: HTMLElement | null; onChunkClose?: () => void }) {
    return (
      <LazyChunkBoundary customOverlay={customOverlay} chunkTrigger={chunkTrigger} close={onChunkClose} resetChunk={() => { Panel = lazy(load); }}>
        <Content {...props as P} />
      </LazyChunkBoundary>
    );
  };
}
