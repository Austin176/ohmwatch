import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const devSessionToken = process.env.OHMWATCH_SESSION_TOKEN?.trim() || '';

function injectDevSessionTokenPlugin(): Plugin {
  return {
    name: 'ohmwatch-dev-session-token',
    transformIndexHtml(html) {
      if (!devSessionToken) return html;
      const meta = `<meta name="ohmwatch-session-token" content="${devSessionToken}" />`;
      return html.includes('</head>') ? html.replace('</head>', `  ${meta}\n  </head>`) : `${meta}\n${html}`;
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), injectDevSessionTokenPlugin()],
  base: './',
  worker: { format: 'es' },
  build: {
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks: {
          'icons-vendor': ['lucide-react'],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4317',
        changeOrigin: true,
        ...(devSessionToken ? { headers: { 'X-OhmWatch-Token': devSessionToken } } : {}),
      },
      '/viewer': {
        target: 'http://127.0.0.1:4317',
        changeOrigin: true,
      },
    },
  },
});
