import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const api = process.env['API_URL'] ?? 'http://localhost:7310';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 7311,
    proxy: { '/api': api, '/healthz': api },
  },
  build: { target: 'es2022', sourcemap: true },
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
