// Single-file MCP App replacement for src/panel/assets.ts.
// KaTeX's stylesheet and WOFF2 fonts are inlined into the HTML document by build.mjs;
// dynamic script modules such as Mermaid's diagram frame are unavailable under default CSP.

const INLINED_STYLESHEETS = new Set(['katex/katex.min.css']);

export function loadAsset(assetPath: string): Promise<unknown> {
  return Promise.reject(new Error(`Asset "${assetPath}" is not bundled in the single-file Antigravity view.`));
}

export function addStylesheet(assetPath: string): Promise<void> {
  if (INLINED_STYLESHEETS.has(assetPath)) return Promise.resolve();
  return Promise.reject(new Error(`Stylesheet "${assetPath}" is not bundled in the single-file Antigravity view.`));
}
