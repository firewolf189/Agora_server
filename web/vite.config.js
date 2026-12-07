import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  // B 机布局：首页占 /，控制台挂 /app/（nginx 去前缀反代 5174，serve.mjs 无感知）。
  base: '/app/',
  plugins: [react()],
  test: {
    environment: 'jsdom',
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
})
