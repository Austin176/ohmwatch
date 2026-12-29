import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { ErrorBoundary } from './components/LazyChunkBoundary.tsx';
import { App } from './App.tsx';
import { initApiSession } from './lib/api.ts';
import { I18nProvider } from './lib/i18n.tsx';

void initApiSession().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </I18nProvider>
    </StrictMode>,
  );
});
