// Bundle the sample desk as an offline file, separate from the live storefront.
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
const built = await build({
  entryPoints: ['src/production/admin/billing-preview/index.tsx'],
  bundle: true,
  write: false,
  format: 'iife',
  jsx: 'automatic',
  minify: true,
  legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: {
    '.png': 'dataurl',
    '.jpg': 'dataurl',
    '.webp': 'dataurl',
    '.woff2': 'dataurl',
    '.woff': 'dataurl',
  },
  outdir: 'artifacts',
});
const asset = (ext) => built.outputFiles.find((file) => file.path.endsWith(ext)).text;
await mkdir('artifacts', { recursive: true });
await writeFile(
  'artifacts/Tiny-Kars-Billing-Preview.html',
  `<!doctype html>
<html lang="en-IN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Tiny Kars · Billing preview</title><style>${asset('.css')}</style></head>
<body><div id="root"></div><script>${asset('.js').replaceAll('</script', '<\\/script')}</script></body></html>`,
);
