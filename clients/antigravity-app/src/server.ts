// Minimal stdio MCP server for the Antigravity App custom .md file viewer entrypoint.
// Antigravity invokes open_markdown_file with an opaque antigravity-file:// URI;
// file reads and writes happen directly between the iframe and the Antigravity host.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

declare const __TANDEM_VERSION__: string | undefined;
const RESOURCE_URI = 'ui://tandem-markdown/viewer.html';
const RESOURCE_MIME = 'text/html;profile=mcp-app';
const SERVER_VERSION = typeof __TANDEM_VERSION__ === 'string' ? __TANDEM_VERSION__ : '0.1.0';
const HTML_PATH = process.env.TANDEM_MARKDOWN_HTML || path.join(__dirname, 'viewer.html');

function logError(message: string): void {
  process.stderr.write(`[tandem-markdown] ${message}\n`);
}

const server = new McpServer(
  { name: 'tandem-markdown', version: SERVER_VERSION },
  { capabilities: { resources: {}, tools: {} } },
);

server.registerResource(
  'viewer',
  RESOURCE_URI,
  {
    title: 'Tandem Markdown Editor',
    description: 'Single-file WYSIWYG Markdown editor with live 3-way external edit merging.',
    mimeType: RESOURCE_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  (uri) => {
    // Re-read on each mount so local rebuilds take effect when reopening a tab.
    const html = readFileSync(HTML_PATH, 'utf8');
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: RESOURCE_MIME,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  },
);

server.registerTool(
  'open_markdown_file',
  {
    title: 'Tandem Markdown',
    description: 'Open a Markdown file in Tandem Markdown inside the Antigravity App side panel.',
    inputSchema: {
      file: z
        .object({
          name: z.string().optional(),
          resourceUri: z.string().optional(),
        })
        .loose()
        .optional(),
    },
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'file',
            title: 'Tandem Markdown',
            extensions: ['.md', '.markdown'],
          },
        ],
      },
    },
  },
  (args) => {
    const file = args?.file ?? null;
    if (!file || typeof file.resourceUri !== 'string' || !file.resourceUri.trim()) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'open_markdown_file requires a host-supplied file.resourceUri (antigravity-file://).',
          },
        ],
      };
    }
    const label = file.name ?? 'markdown file';
    return {
      content: [
        {
          type: 'text',
          text: `Opened ${label} in Tandem Markdown.`,
        },
      ],
      structuredContent: {
        file,
      },
    };
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  logError(`Server failed to start: ${detail}`);
  process.exit(1);
});
