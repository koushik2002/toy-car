import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
export default defineConfig({
  base: '/',
  plugins: [react(), tailwindcss()],
  // Keep the first PDF download/import from reloading an open stock form in development.
  optimizeDeps: { include: ['pdf-lib', 'pdfjs-dist'] },
  server: { proxy: { '/api': process.env.VITE_API_PROXY || 'http://localhost:3001' } },
  build: {
    rollupOptions: {
      output: { manualChunks: { react: ['react', 'react-dom', 'react-router-dom'] } },
    },
  },
});
