import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const TARGET_API = env.VITE_PROXY_TARGET || process.env.VITE_PROXY_TARGET || 'http://localhost:5000';
  const BASE_PATH = env.VITE_BASE_PATH || process.env.VITE_BASE_PATH || '/admin/';

  return {
    plugins: [react()],
    base: BASE_PATH,
    server: {
      port: 5174,
      strictPort: true,
      proxy: {
        '/api': {
          target: TARGET_API,
          changeOrigin: true,
          secure: false,
        },
        '/socket.io': {
          target: TARGET_API,
          changeOrigin: true,
          ws: true,
          secure: false,
        }
      }
    },
    preview: {
      port: 5174,
      strictPort: true,
      proxy: {
        '/api': {
          target: TARGET_API,
          changeOrigin: true,
          secure: false,
        },
        '/socket.io': {
          target: TARGET_API,
          changeOrigin: true,
          ws: true,
          secure: false,
        }
      }
    }
  };
})
