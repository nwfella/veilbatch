import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' → the same dist works on Vercel, GH Pages project sites and any subpath.
export default defineConfig({
  base: process.env.VITE_BASE ?? './',
  plugins: [react()],
  // The FHEVM SDK loads its WASM chunks via dynamic import relative to its own module URL.
  // Serving it as raw ESM (excluded from dep pre-bundling) keeps those imports intact in dev.
  optimizeDeps: {
    exclude: ['@fhevm/sdk', '@fhevm/sdk/viem', '@fhevm/sdk/chains'],
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
  },
});
