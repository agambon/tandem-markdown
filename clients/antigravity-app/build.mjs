// Builds the self-contained Antigravity App plugin into ../../dist/antigravity-app/.
// Everything needed at runtime (single-file viewer.html under MAX_HTML_BYTES, standalone server.cjs,
// plugin.json, mcp_config.json, logo, README, LICENSE, THIRD_PARTY_NOTICES.md) lands there.

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { buildMetafileNotices, bundleInlineCss, bundleInlineJs, wrapSingleFileHtml } from './buildHelpers.mjs';

const clientRoot = import.meta.dirname;
const repoRoot = path.resolve(clientRoot, '..', '..');
const outDir = path.join(repoRoot, 'dist', 'antigravity-app');
const outDist = path.join(outDir, 'dist');
const outAssets = path.join(outDir, 'assets');
const production = process.argv.includes('--production');

const pluginManifest = JSON.parse(await readFile(path.join(clientRoot, 'plugin.json'), 'utf8'));
const version = String(pluginManifest.version ?? '0.1.0');

await rm(outDir, { recursive: true, force: true });
await mkdir(outDist, { recursive: true });
await mkdir(outAssets, { recursive: true });

const [css, clientBuild, serverBuild] = await Promise.all([
  bundleInlineCss({ repoRoot, antigravityRoot: clientRoot, production }),
  bundleInlineJs({
    entryPoint: path.join(clientRoot, 'src', 'viewer.ts'),
    clientRoot,
    repoRoot,
    antigravityRoot: clientRoot,
    version,
    production,
  }),
  esbuild.build({
    entryPoints: [path.join(clientRoot, 'src', 'server.ts')],
    bundle: true,
    minify: production,
    metafile: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    logLevel: 'warning',
    outfile: path.join(outDist, 'server.cjs'),
    define: {
      __TANDEM_VERSION__: JSON.stringify(version),
    },
    nodePaths: [path.join(clientRoot, 'node_modules'), path.join(repoRoot, 'node_modules')],
  }),
]);

const { html, bytes: htmlBytes } = wrapSingleFileHtml({
  title: 'Tandem Markdown',
  css,
  js: clientBuild.js,
});

const notices = await buildMetafileNotices({
  repoRoot,
  clientRoot,
  sectionTitle: 'Antigravity App adapter packages',
  metafiles: [clientBuild.metafile, serverBuild.metafile],
});

await Promise.all([
  writeFile(path.join(outDist, 'viewer.html'), html, 'utf8'),
  cp(path.join(clientRoot, 'plugin.json'), path.join(outDir, 'plugin.json')),
  cp(path.join(clientRoot, 'mcp_config.json'), path.join(outDir, 'mcp_config.json')),
  cp(path.join(clientRoot, 'README.md'), path.join(outDir, 'README.md')),
  cp(path.join(repoRoot, 'LICENSE'), path.join(outDir, 'LICENSE')),
  cp(path.join(repoRoot, 'icon.svg'), path.join(outAssets, 'logo.svg')),
  writeFile(path.join(outDir, 'THIRD_PARTY_NOTICES.md'), notices, 'utf8'),
]);

const jsMiB = (Buffer.byteLength(clientBuild.js, 'utf8') / (1024 * 1024)).toFixed(2);
const cssMiB = (Buffer.byteLength(css, 'utf8') / (1024 * 1024)).toFixed(2);
const totalMiB = (htmlBytes / (1024 * 1024)).toFixed(2);
process.stdout.write(
  `Built dist/antigravity-app (${production ? 'production' : 'dev'}): viewer.html ${totalMiB} MiB (js ${jsMiB} MiB, css ${cssMiB} MiB)\n`,
);
