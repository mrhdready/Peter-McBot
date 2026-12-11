import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import preact from '@preact/preset-vite'
import tailwindcss from '@tailwindcss/vite'

const root = fileURLToPath(new URL('.', import.meta.url))
// Bot whose API the dev server forwards to (`pnpm dev:ui`).
const target = process.env.BOT_URL ?? 'http://127.0.0.1:3000'

export default defineConfig({
  root,
  base: '/neu/',
  plugins: [preact(), tailwindcss()],
  define: { __VERSION__: JSON.stringify(readFileSync(new URL('../src/ui/version.txt', import.meta.url), 'utf8').trim()) },
  build: { outDir: '../dist/ui-neu', emptyOutDir: true },
  server: {
    proxy: {
      // The bot rejects POSTs whose Origin is not its own host, so the proxy presents the bot's origin.
      '/api': { target, changeOrigin: true, ws: true, configure: proxy => proxy.on('proxyReq', request => request.setHeader('origin', target)) },
      '/viewer': { target, changeOrigin: true }
    }
  },
  test: { environment: 'happy-dom' }
})
