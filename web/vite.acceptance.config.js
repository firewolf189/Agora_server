import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
export default defineConfig({
  base: '/app/',
  plugins: [react()],
  server: { host: '0.0.0.0', port: 5284, strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8789', changeOrigin: true },
      '/docs': { target: 'http://127.0.0.1:5285', changeOrigin: true },
    } },
})
