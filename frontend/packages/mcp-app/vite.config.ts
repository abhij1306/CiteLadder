import { defineConfig } from 'vite-plus';
import tailwind from '@tailwindcss/postcss';
import { resolve } from 'node:path';
import { refusedText, unstyledClasses } from './page-guard';

const PAGE_LIMIT_BYTES = 2_000_000;
const READABLE_LINE_CHARS = 1_000;
const THIRD_PARTY = /\/node_modules\//u;
const PAYMENT_MODULE = /\/(billing|checkout)[/.-]/iu;
const OTHER_CONTRACT = /\/packages\/contracts\/src\/(?!mcp-app\.ts$)/u;

export default defineConfig({
  plugins: [
    {
      name: 'mcp-inline-resource',
      enforce: 'post',
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          const chunks = Object.values(bundle).flatMap((entry) =>
            entry.type === 'chunk' ? [entry] : [],
          );
          const styles = Object.values(bundle).flatMap((entry) =>
            entry.type === 'asset' && entry.fileName.endsWith('.css') ? [entry.source] : [],
          );
          const [script] = chunks;
          if (!script || chunks.length !== 1 || script.imports.length)
            this.error('The MCP page is one script with no imports.');
          const modules = Object.keys(script.modules);
          const foreign = modules.filter((id) =>
            [THIRD_PARTY, PAYMENT_MODULE, OTHER_CONTRACT].some((rule) => rule.test(id)),
          );
          if (foreign.length)
            this.error(
              `The MCP page ships only our own code, with no library, payment or other contracts module: ${foreign.join(', ')}`,
            );
          const unstyled = unstyledClasses({ code: script.code, styles: styles.join('\n') });
          if (unstyled.length)
            this.error(
              `The MCP page sets classes its stylesheet does not define: ${unstyled.join(', ')}`,
            );
          const code = script.code.replaceAll('</script', String.raw`<\/script`);
          const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>CiteLadder analytics</title>
<style>
${styles.join('\n')}
</style>
</head>
<body>
<div id="root"></div>
<script type="module">
${code}
</script>
</body>
</html>
`;
          const bytes = Buffer.byteLength(html);
          if (bytes > PAGE_LIMIT_BYTES)
            this.error(`The MCP page is ${bytes} bytes; hosts accept at most ${PAGE_LIMIT_BYTES}.`);
          const longest = Math.max(...html.split('\n').map((line) => line.length));
          if (longest > READABLE_LINE_CHARS)
            this.error(
              `The MCP page ships readable: a line of ${longest} characters is minified code.`,
            );
          const refused = refusedText(html);
          if (refused.length)
            this.error(
              `The MCP page carries no payment, credential, form, network, storage or dynamic-code text: ${refused.join('; ')}`,
            );
          for (const key of Object.keys(bundle)) delete bundle[key];
          this.emitFile({ type: 'asset', fileName: 'analytics.html', source: html });
        },
      },
    },
  ],
  resolve: { alias: { '@': resolve(import.meta.dirname, '../..') } },
  css: { postcss: { plugins: [tailwind({ optimize: { minify: false } })] } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    cssMinify: false,
    lib: { entry: 'src/main.ts', formats: ['es'], fileName: 'analytics' },
    rollupOptions: {
      treeshake: {
        propertyReadSideEffects: false,
        manualPureFunctions: ['Intl.NumberFormat', 'Map'],
      },
      output: { minify: 'dce-only', comments: { annotation: false } },
    },
  },
});
