import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

const HOST = '127.0.0.1';
const PORT = 5183;
const ENGINE = process.env.AGENTDESK_ENGINE_URL ?? 'http://127.0.0.1:8021';

/**
 * The engine is proxied under `/api` so the UI only ever uses relative URLs.
 * That keeps the same code working in `vite dev`, in `vite preview`, and inside
 * the Tauri webview — the UI never learns the engine's port.
 */
const proxy: Record<string, ProxyOptions> = {
  '/api': {
    target: ENGINE,
    changeOrigin: true,
    configure: (proxyServer) => {
      proxyServer.on('proxyReq', (req) => {
        // SSE must stream, not get buffered/compressed
        if (req.path?.includes('/stream') || req.path?.includes('/events')) {
          req.setHeader('Accept-Encoding', 'identity');
        }
      });
    },
  },
};

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    alias: { '@': path.resolve(rootDir, 'src') },
  },
  server: {
    host: HOST,
    port: PORT,
    strictPort: true,
    proxy,
  },
  preview: {
    host: HOST,
    port: PORT,
    strictPort: true,
    proxy,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    target: 'chrome110',
  },
});
