import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/postcss';
import { resolve } from 'node:path';
import { pageScript } from './inline-page';

const PAGE_LIMIT_BYTES = 2_000_000;
const PAYMENT_MODULE = /\/(billing|checkout)[/.-]|\/node_modules\/(@stripe|stripe|razorpay)/iu;

export default defineConfig({
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [
    react(),
    {
      name: 'mcp-inline-resource',
      enforce: 'post',
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          const chunks = Object.values(bundle).flatMap((entry) =>
            entry.type === 'chunk' ? [{ ...entry, moduleIds: Object.keys(entry.modules) }] : [],
          );
          const styles = Object.values(bundle).flatMap((entry) =>
            entry.type === 'asset' && entry.fileName.endsWith('.css') ? [entry.source] : [],
          );
          const payment = chunks.flatMap((chunk) =>
            chunk.moduleIds.filter((id) => PAYMENT_MODULE.test(id)),
          );
          if (payment.length)
            this.error(`The MCP page must not bundle payment code: ${payment.join(', ')}`);
          const escapedCode = pageScript(chunks).replaceAll('</script', String.raw`<\/script`);
          const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CiteLadder analytics</title><style>${styles.join('\n')}</style></head><body><div id="root"></div><script type="module">${escapedCode}</script></body></html>`;
          const bytes = Buffer.byteLength(html);
          if (bytes > PAGE_LIMIT_BYTES)
            this.error(`The MCP page is ${bytes} bytes; hosts accept at most ${PAGE_LIMIT_BYTES}.`);
          for (const key of Object.keys(bundle)) delete bundle[key];
          this.emitFile({ type: 'asset', fileName: 'analytics.html', source: html });
        },
      },
    },
  ],
  resolve: { alias: { '@': resolve(import.meta.dirname, '../..') } },
  css: { postcss: { plugins: [tailwind()] } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    lib: { entry: 'src/main.tsx', formats: ['es'], fileName: 'analytics' },
    rollupOptions: {
      output: {
        minify: 'dce-only',
        comments: { annotation: false },
        codeSplitting: { groups: [{ name: 'libraries', test: /node_modules/u }] },
      },
    },
  },
});
