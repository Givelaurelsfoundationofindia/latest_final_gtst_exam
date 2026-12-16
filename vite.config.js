import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    watch: {
      ignored: ['**/mobile-app/**', '**/backend/**', '**/admin-frontend/**', '**/test/**', '**/docs/**', '**/.gtst-recording-staging/**'],
    },
    proxy: {
      '/admin': {
        target: 'http://localhost:5174',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
})
