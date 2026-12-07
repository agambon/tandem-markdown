// Stub replacing src/panel/render/diagramFrame.ts in single-file MCP App builds.
// Keeps the Mermaid iframe srcdoc template (including its literal <script tag) out of the bundle.

import type { DiagramPicture } from '../../../src/panel/render/diagramProtocol';

export const diagramCode = (): Promise<string> =>
  Promise.reject(new Error('Mermaid diagram rendering is disabled in the single-file MCP App view.'));

export function onFrameViolation(_listener: (directive: string) => void): void {
  // No nested iframe runs in single-file MCP App builds.
}

export function drawDiagram(_text: string, _dark: boolean): Promise<DiagramPicture> {
  return Promise.reject(new Error('Mermaid diagram rendering is disabled in the single-file MCP App view.'));
}
