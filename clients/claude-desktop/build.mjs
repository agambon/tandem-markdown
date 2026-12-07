// Builds the Claude Desktop MCPB Desktop Extension into ../../dist/claude-desktop/
// and packs ../../dist/tandem-markdown-claude-desktop-<version>.mcpb using @anthropic-ai/mcpb.

import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as esbuild from 'esbuild';
import {
  buildMetafileNotices,
  bundleInlineCss,
  bundleInlineJs,
  wrapSingleFileHtml,
} from '../antigravity-app/buildHelpers.mjs';

const clientRoot = import.meta.dirname;
const repoRoot = path.resolve(clientRoot, '..', '..');
const antigravityRoot = path.resolve(clientRoot, '..', 'antigravity-app');
const outDir = path.join(repoRoot, 'dist', 'claude-desktop');
const outServer = path.join(outDir, 'server');
const production = process.argv.includes('--production');

const manifest = JSON.parse(await readFile(path.join(clientRoot, 'manifest.json'), 'utf8'));
const version = String(manifest.version ?? '0.1.0');
const bundlePath = path.join(repoRoot, 'dist', `tandem-markdown-claude-desktop-${version}.mcpb`);

await rm(outDir, { recursive: true, force: true });
await rm(bundlePath, { force: true });
await mkdir(outServer, { recursive: true });

const [css, clientBuild, serverBuild] = await Promise.all([
  bundleInlineCss({ repoRoot, antigravityRoot, production }),
  bundleInlineJs({
    entryPoint: path.join(clientRoot, 'src', 'viewer.ts'),
    clientRoot,
    repoRoot,
    antigravityRoot,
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
    outfile: path.join(outServer, 'index.cjs'),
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
  sectionTitle: 'Claude Desktop adapter packages',
  metafiles: [clientBuild.metafile, serverBuild.metafile],
});

const runtimePkg = {
  name: manifest.name,
  version,
  private: true,
  license: 'MIT',
  main: 'server/index.cjs',
};

await Promise.all([
  writeFile(path.join(outServer, 'viewer.html'), html, 'utf8'),
  cp(path.join(clientRoot, 'manifest.json'), path.join(outDir, 'manifest.json')),
  cp(path.join(clientRoot, 'README.md'), path.join(outDir, 'README.md')),
  cp(path.join(repoRoot, 'LICENSE'), path.join(outDir, 'LICENSE')),
  cp(path.join(repoRoot, 'icon.png'), path.join(outDir, 'icon.png')),
  writeFile(path.join(outDir, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`, 'utf8'),
  writeFile(path.join(outDir, 'THIRD_PARTY_NOTICES.md'), notices, 'utf8'),
]);

const mcpbPkgJson = JSON.parse(
  await readFile(path.join(clientRoot, 'node_modules', '@anthropic-ai', 'mcpb', 'package.json'), 'utf8'),
);
const mcpbBinRel = typeof mcpbPkgJson.bin === 'string' ? mcpbPkgJson.bin : mcpbPkgJson.bin.mcpb;
const mcpbCli = path.join(clientRoot, 'node_modules', '@anthropic-ai', 'mcpb', mcpbBinRel);

execFileSync(process.execPath, [mcpbCli, 'pack', outDir, bundlePath], {
  cwd: clientRoot,
  stdio: 'inherit',
});

const packedStat = await stat(bundlePath);
const totalMiB = (htmlBytes / (1024 * 1024)).toFixed(2);
const mcpbMiB = (packedStat.size / (1024 * 1024)).toFixed(2);
process.stdout.write(
  `Built dist/claude-desktop (${production ? 'production' : 'dev'}): viewer.html ${totalMiB} MiB, packed ${path.basename(bundlePath)} ${mcpbMiB} MiB\n`,
);
