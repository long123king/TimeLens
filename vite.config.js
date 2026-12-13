import { defineConfig, loadEnv } from 'vite';

// Default matches the maintainer's WinDbg dev box; override per-machine via
// VITE_DK_SERVER_URL in a .env.local file (see .env.example).
const DEFAULT_DK_SERVER_URL = 'http://172.16.40.132:8080';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const dkServerUrl = env.VITE_DK_SERVER_URL || DEFAULT_DK_SERVER_URL;

  return {
    server: {
      port: 5173,
      open: true,
      proxy: {
        // Proxy API requests to WinDbg plugin HTTP server
        '/api': {
          target: dkServerUrl,
          changeOrigin: true,
        }
      }
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/pixi.js')) {
              return 'pixi';
            }
            return undefined;
          }
        }
      }
    },
    optimizeDeps: {
      include: ['pixi.js', 'd3-hierarchy']
    }
  };
});
