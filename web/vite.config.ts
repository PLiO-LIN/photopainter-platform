import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * The SPA always talks to relative `/api/v1/...` URLs so the production build can
 * be served by Nginx from the same origin as the API.
 *
 * For local development / QA, Vite proxies `/api` to the backend. Set
 * `VITE_API_PROXY` (e.g. http://127.0.0.1:8140) to point at a running backend;
 * never commit a real host or credentials here.
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const target = env.VITE_API_PROXY || 'http://127.0.0.1:8140'
  // QA / preview may point at an HTTPS deployment with a self-signed certificate.
  // `secure: false` only affects the local dev/preview proxy hop — browsers never see it.
  const secure = env.VITE_API_PROXY_INSECURE === 'false' ? true : false
  const proxy = {
    '/api': { target, changeOrigin: true, secure },
    '/healthz': { target, changeOrigin: true, secure },
  }

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      strictPort: true,
      proxy,
    },
    preview: {
      port: 4173,
      strictPort: true,
      proxy,
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      chunkSizeWarningLimit: 1400,
    },
  }
})
