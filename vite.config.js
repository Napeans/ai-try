const { defineConfig } = require('vite');
const react = require('@vitejs/plugin-react');

module.exports = defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        configure(proxy) {
          proxy.on('error', (_error, _request, response) => {
            if (response.headersSent || response.destroyed) return;
            response.writeHead(503, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ error: 'The API server is restarting or unavailable. Please retry.' }));
          });
        }
      }
    }
  },
  build: { outDir: 'dist' }
});
