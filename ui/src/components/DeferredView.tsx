import { Component, Suspense, useEffect, useState, type ReactNode } from 'react';

function Loading({ message }: { message: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 150);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div role="status" className="flex h-full items-center justify-center text-xs text-[var(--text-tertiary)]">
      {visible && message}
    </div>
  );
}

export class DeferredView extends Component<{ zh: boolean; name: string; children: ReactNode }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { zh, name, children } = this.props;
    if (this.state.failed) {
      return (
        <div role="alert" className="flex h-full items-center justify-center text-sm">
          {zh ? `无法打开${name}，请重新打开应用后重试。` : `Could not open ${name}. Reopen the app and retry.`}
        </div>
      );
    }
    return (
      <Suspense fallback={<Loading message={zh ? `正在加载${name}…` : `Loading ${name}…`} />}>
        {children}
      </Suspense>
    );
  }
}
