import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // MapLibre GL v6 loads its ESM Web Worker relative to import.meta.url
    exclude: ['maplibre-gl'],
  },
});
