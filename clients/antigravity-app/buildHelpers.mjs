// Shared build helpers for single-file MCP App clients (Antigravity App and Claude Desktop).
// Keeps font inlining, diagram-frame stubbing, script/style escaping checks, and metafile-driven
// THIRD_PARTY_NOTICES.md generation in one place.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

export const MAX_HTML_BYTES = 10 * 1024 * 1024;

export function makeEmojiNamesOnlyPlugin() {
  return {
    name: 'emoji-names-only',
    setup(build) {
      build.onLoad({ filter: /[\\/]node_modules[\\/]gemoji[\\/]index\.js$/ }, async (args) => {
        const { nameToEmoji } = await import(pathToFileURL(args.path).href);
        return { contents: `export const nameToEmoji = ${JSON.stringify(nameToEmoji)};\n`, loader: 'js' };
      });
    },
  };
}

/**
 * Aliases src/panel/assets.ts (for already-inlined KaTeX CSS) and src/panel/render/diagramFrame.ts
 * (omitting Mermaid's nested iframe srcdoc template and its literal <script tag).
 */
export function makeSingleFileShimsPlugin(repoRoot, antigravityRoot) {
  const assetsTarget = path.join(repoRoot, 'src', 'panel', 'assets.ts');
  const assetsShim = path.join(antigravityRoot, 'src', 'assetsShim.ts');
  const frameTarget = path.join(repoRoot, 'src', 'panel', 'render', 'diagramFrame.ts');
  const frameStub = path.join(antigravityRoot, 'src', 'diagramFrameStub.ts');
  return {
    name: 'panel-single-file-shims',
    setup(build) {
      build.onResolve({ filter: /(?:assets|diagramFrame)(?:\.ts|\.js)?$/ }, (args) => {
        if (!args.importer) return null;
        const resolved = path.resolve(path.dirname(args.importer), args.path);
        if (resolved === assetsTarget || `${resolved}.ts` === assetsTarget) return { path: assetsShim };
        if (resolved === frameTarget || `${resolved}.ts` === frameTarget) return { path: frameStub };
        return null;
      });
    },
  };
}

async function loadKatexCssInline(repoRoot) {
  const katexDist = path.join(repoRoot, 'node_modules', 'katex', 'dist');
  const raw = await readFile(path.join(katexDist, 'katex.min.css'), 'utf8');
  const woff2Only = raw
    .replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("[^"]+"\)/g, '')
    .replace(/url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("[^"]+"\),/g, '');
  const parts = [];
  let cursor = 0;
  let replaced = 0;
  for (const match of woff2Only.matchAll(/url\((fonts\/[^)]+\.woff2)\)/g)) {
    const idx = match.index;
    const rel = match[1];
    parts.push(woff2Only.slice(cursor, idx));
    const fontBytes = await readFile(path.join(katexDist, rel));
    parts.push(`url(data:font/woff2;base64,${fontBytes.toString('base64')})`);
    cursor = idx + match[0].length;
    replaced++;
  }
  parts.push(woff2Only.slice(cursor));
  const out = parts.join('');
  if (replaced === 0 || /url\(["']?fonts\//i.test(out)) {
    throw new Error(`KaTeX CSS font inlining check failed (replaced=${replaced}, leftover relative fonts/ URL found).`);
  }
  return out;
}

async function loadCodiconCssInline(repoRoot) {
  const codiconDist = path.join(repoRoot, 'node_modules', '@vscode', 'codicons', 'dist');
  const raw = await readFile(path.join(codiconDist, 'codicon.css'), 'utf8');
  const ttfBytes = await readFile(path.join(codiconDist, 'codicon.ttf'));
  const dataUri = `data:font/ttf;base64,${ttfBytes.toString('base64')}`;
  const out = raw.replace(/url\(["']?\.\/codicon\.ttf[^"')]*["']?\)/g, `url("${dataUri}")`);
  if (/codicon\.ttf/i.test(out)) {
    throw new Error('Codicon CSS font inlining check failed: relative codicon.ttf URL remained.');
  }
  return out;
}

export async function bundleInlineCss({ repoRoot, antigravityRoot, production }) {
  const [codiconCss, katexCss, panelCss, themeCss] = await Promise.all([
    loadCodiconCssInline(repoRoot),
    loadKatexCssInline(repoRoot),
    readFile(path.join(repoRoot, 'src', 'panel', 'theme', 'panel.css'), 'utf8'),
    readFile(path.join(antigravityRoot, 'src', 'theme.css'), 'utf8'),
  ]);
  const combined = `${codiconCss}\n${katexCss}\n${panelCss}\n${themeCss}`;
  const result = await esbuild.transform(combined, {
    loader: 'css',
    minify: production,
    target: 'chrome120',
  });
  const escaped = result.code.replace(/<\/style/gi, '<\\/style');
  if (/<\/style/i.test(escaped)) {
    throw new Error('Inlined CSS contains an unescaped </style tag.');
  }
  return escaped;
}

/**
 * Bundles the browser UI into one IIFE string, neutralises HTML script-escape hazards,
 * checks that no literal <!-- / <script / </script tokens remain, and parses JS syntax.
 */
export async function bundleInlineJs({ entryPoint, clientRoot, repoRoot, antigravityRoot, version, production }) {
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    minify: production,
    metafile: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false,
    logLevel: 'warning',
    loader: { '.svg': 'dataurl' },
    define: {
      __TANDEM_VERSION__: JSON.stringify(version),
    },
    plugins: [makeEmojiNamesOnlyPlugin(), makeSingleFileShimsPlugin(repoRoot, antigravityRoot)],
    nodePaths: [path.join(clientRoot, 'node_modules'), path.join(repoRoot, 'node_modules')],
  });

  // Neutralise script closing tags and HTML comment-open / <script double-escape sequences.
  const raw = result.outputFiles[0].text;
  const safe = raw
    .replace(/<\/script/gi, '\\x3C/script')
    .replace(/<script(?=[\s/>])/gi, '\\x3Cscript')
    .replace(/<!--/g, '\\x3C!--');

  if (/<!--|<\/?script(?=[\s/>])/i.test(safe)) {
    throw new Error('Inlined JS still contains an unsafe HTML <script> or <!-- token.');
  }
  // Confirm every replacement stayed valid JavaScript syntax (never broke a non-literal expression).
  new Function(safe);

  return { js: safe, metafile: result.metafile };
}

export function wrapSingleFileHtml({ title, css, js }) {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${css}</style>
</head>
<body>
<script>${js}</script>
</body>
</html>
`;
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes >= MAX_HTML_BYTES) {
    throw new Error(`viewer.html is ${(bytes / (1024 * 1024)).toFixed(2)} MiB, exceeding the 10 MiB MCP App limit.`);
  }
  return { html, bytes };
}

/** Extracts the nearest enclosing node_modules package directory for an esbuild input path. */
function packageDirFromInput(absInput) {
  const normalized = absInput.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/node_modules/');
  if (idx < 0) return null;
  const rest = normalized.slice(idx + '/node_modules/'.length);
  const parts = rest.split('/');
  if (!parts[0]) return null;
  const pkgName = parts[0].startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0];
  return {
    name: pkgName,
    dir: path.resolve(normalized.slice(0, idx), 'node_modules', ...pkgName.split('/')),
  };
}

/**
 * Generates THIRD_PARTY_NOTICES.md from esbuild metafiles so every transitive npm package
 * contributing bytes to either viewer.html or server.cjs has its full license text included.
 * Fails the build if a newly bundled package lacks a license file.
 */
export async function buildMetafileNotices({ repoRoot, clientRoot, sectionTitle, metafiles }) {
  const rootNotices = await readFile(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const existingPkgVersions = new Set();
  for (const match of rootNotices.matchAll(/^\|\s*([^|\s]+)\s*\|\s*([^|\s]+)\s*\|/gm)) {
    if (match[1] && match[2] && match[1] !== 'Package' && !match[1].startsWith('-')) {
      existingPkgVersions.add(`${match[1]}@${match[2]}`);
    }
  }

  const discovered = new Map();
  for (const mf of metafiles) {
    for (const inputKey of Object.keys(mf.inputs ?? {})) {
      if (inputKey.startsWith('node:') || (!path.isAbsolute(inputKey) && inputKey.includes(':'))) continue;
      const abs = path.isAbsolute(inputKey) ? inputKey : path.resolve(clientRoot, inputKey);
      const info = packageDirFromInput(abs);
      if (!info) continue;
      const manifestPath = path.join(info.dir, 'package.json');
      let manifest;
      try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      } catch {
        continue;
      }
      const key = `${manifest.name}@${manifest.version}`;
      if (existingPkgVersions.has(key)) continue;
      if (!discovered.has(key)) {
        discovered.set(key, {
          name: manifest.name,
          version: manifest.version,
          license: manifest.license,
          dir: info.dir,
        });
      }
    }
  }

  const entries = [...discovered.values()].sort((a, b) => a.name.localeCompare(b.name));
  const sections = [`\n---\n\n## ${sectionTitle}\n`];
  const missing = [];

  for (const pkg of entries) {
    let licenseText = '';
    let dirEntries = [];
    try {
      dirEntries = await readdir(pkg.dir, { withFileTypes: true });
    } catch {
      dirEntries = [];
    }
    const candidates = dirEntries
      .filter((e) => e.isFile() && /^(?:licen[cs]e|copying)(?:$|[._-])/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.length - b.length || a.localeCompare(b));
    for (const candidate of candidates) {
      try {
        licenseText = await readFile(path.join(pkg.dir, candidate), 'utf8');
        if (licenseText.trim()) break;
      } catch {
        // try next filename
      }
    }
    if (!licenseText.trim()) {
      missing.push(`${pkg.name}@${pkg.version}`);
      continue;
    }
    const label = typeof pkg.license === 'string' ? pkg.license : 'see license';
    sections.push(`### ${pkg.name} ${pkg.version} (${label})\n`);
    sections.push(`\`\`\`text\n${licenseText.trim()}\n\`\`\`\n`);
  }

  if (missing.length > 0) {
    throw new Error(`Missing LICENSE text for bundled package(s): ${missing.join(', ')}`);
  }

  return `${rootNotices.trimEnd()}\n${sections.join('\n')}`;
}
