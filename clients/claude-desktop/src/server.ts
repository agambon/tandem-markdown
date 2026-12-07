// Local stdio MCP Apps server for Claude Desktop (.mcpb Desktop Extension).
// Implements SEP-1865 (io.modelcontextprotocol/ui) with strict allowed-folder path confinement.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  listMarkdownFiles,
  openOrCreateMarkdown,
  readMarkdownFile,
  readRelativeImage,
  resolveRelativeMarkdown,
  writeMarkdownFile,
} from './fileStore';
import { parseReadOnlyFlag, resolveAllowedRoots, systemDirsFromEnv } from './pathGuard';

declare const __TANDEM_VERSION__: string | undefined;
const RESOURCE_URI = 'ui://tandem-markdown/viewer.html';
const RESOURCE_MIME = 'text/html;profile=mcp-app';
const SERVER_VERSION = typeof __TANDEM_VERSION__ === 'string' ? __TANDEM_VERSION__ : '0.1.0';
const HTML_PATH = process.env.TANDEM_MARKDOWN_HTML || path.join(__dirname, 'viewer.html');

const envDirs = process.env.TANDEM_ALLOWED_DIRS
  ? process.env.TANDEM_ALLOWED_DIRS.split(path.delimiter).filter(Boolean)
  : [];
const allowedRoots = resolveAllowedRoots([...process.argv.slice(2), ...envDirs], systemDirsFromEnv(process.env));
const readOnlyMode = parseReadOnlyFlag(process.env.TANDEM_READ_ONLY);

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    description: 'Interactive WYSIWYG Markdown editor with live 3-way external edit merging.',
    mimeType: RESOURCE_MIME,
    _meta: {
      ui: {
        prefersBorder: true,
      },
    },
  },
  (uri) => {
    const html = readFileSync(HTML_PATH, 'utf8');
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: RESOURCE_MIME,
          text: html,
          _meta: {
            ui: {
              prefersBorder: true,
            },
          },
        },
      ],
    };
  },
);

// Model-callable tool: opens a Markdown file inside the interactive MCP App view.
server.registerTool(
  'open_markdown',
  {
    title: 'Open Markdown in Tandem',
    description:
      'Open a local Markdown file (.md, .markdown, .txt) inside an interactive WYSIWYG editor right in the conversation. Concurrent edits on disk merge automatically.',
    inputSchema: {
      path: z.string().min(1).describe('Path to the Markdown file inside your configured allowed folders.'),
      create: z
        .boolean()
        .optional()
        .describe('When true, creates the file if it does not exist yet (ignored in Read-Only Mode).'),
      initialContent: z.string().optional().describe('Optional initial UTF-8 text when creating a new file.'),
    },
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
      },
    },
  },
  async (args) => {
    try {
      const opened = await openOrCreateMarkdown(args.path, allowedRoots, {
        create: args.create === true,
        readOnly: readOnlyMode,
        ...(args.initialContent !== undefined ? { initialContent: args.initialContent } : {}),
      });
      const verb = opened.created ? 'Created and opened' : 'Opened';
      const modeNote = opened.readOnly ? ' (read-only)' : '';
      return {
        content: [
          {
            type: 'text',
            text: `${verb} ${opened.fileName}${modeNote} in Tandem Markdown (${opened.path}).`,
          },
        ],
        structuredContent: opened,
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: toErrorMessage(error) }],
      };
    }
  },
);

// Model-callable + app-callable helper: discover Markdown files inside allowed folders.
server.registerTool(
  'list_markdown_files',
  {
    title: 'List Markdown Files',
    description: 'List local Markdown files (.md, .markdown, .txt) inside your configured allowed folders.',
    inputSchema: {
      query: z.string().optional().describe('Optional case-insensitive path substring filter.'),
      directory: z.string().optional().describe('Optional subfolder inside your allowed folders.'),
      limit: z.number().int().min(1).max(300).optional().describe('Maximum files to return (default 100).'),
    },
  },
  async (args) => {
    try {
      const result = await listMarkdownFiles(allowedRoots, {
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(args.directory !== undefined ? { directory: args.directory } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      const lines = result.files.map((f) => f.path);
      const summary =
        lines.length === 0
          ? 'No matching Markdown files found in the configured allowed folders.'
          : `${lines.length} Markdown file(s)${result.truncated ? ' (truncated)' : ''}:\n${lines.join('\n')}`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...result,
          allowedRoots,
          readOnly: readOnlyMode,
        },
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: toErrorMessage(error) }],
      };
    }
  },
);

// App-only tools (hidden from the model prompt so only the sandboxed editor UI calls them).
server.registerTool(
  'tandem_read_file',
  {
    title: 'Read Markdown File Bytes',
    description: 'Reads raw bytes (base64) and SHA-256 hash of an allowed Markdown file for the Tandem editor.',
    inputSchema: {
      path: z.string().min(1),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    try {
      const data = await readMarkdownFile(args.path, allowedRoots);
      return {
        content: [{ type: 'text', text: `Read ${data.fileName} (${data.byteLength} bytes).` }],
        structuredContent: { ...data, readOnly: readOnlyMode },
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: toErrorMessage(error) }],
      };
    }
  },
);

server.registerTool(
  'tandem_write_file',
  {
    title: 'Write Markdown File Bytes',
    description: 'Atomically writes raw bytes (base64) to an allowed Markdown file with optional hash guard.',
    inputSchema: {
      path: z.string().min(1),
      base64: z.string(),
      expectedHash: z.string().optional(),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    try {
      const result = await writeMarkdownFile(args.path, args.base64, allowedRoots, {
        readOnly: readOnlyMode,
        ...(args.expectedHash !== undefined ? { expectedHash: args.expectedHash } : {}),
      });
      return {
        content: [
          {
            type: 'text',
            text: result.ok
              ? `Saved ${result.path} (${result.byteLength} bytes).`
              : 'Write paused: file changed on disk.',
          },
        ],
        structuredContent: result,
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: toErrorMessage(error) }],
      };
    }
  },
);

server.registerTool(
  'tandem_read_image',
  {
    title: 'Read Local Relative Image',
    description: 'Reads a local image referenced relative to an allowed Markdown note as a data URI.',
    inputSchema: {
      notePath: z.string().min(1),
      src: z.string().min(1),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    try {
      const result = await readRelativeImage(args.notePath, args.src, allowedRoots);
      return {
        content: [{ type: 'text', text: `Loaded image (${result.byteLength} bytes).` }],
        structuredContent: result,
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: toErrorMessage(error) }],
      };
    }
  },
);

server.registerTool(
  'tandem_resolve_relative_note',
  {
    title: 'Resolve Relative Markdown Link',
    description: 'Resolves a relative Markdown link from the open note within allowed folders.',
    inputSchema: {
      notePath: z.string().min(1),
      href: z.string().min(1),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    try {
      const result = await resolveRelativeMarkdown(args.notePath, args.href, allowedRoots);
      return {
        content: [{ type: 'text', text: `Resolved ${result.fileName}.` }],
        structuredContent: result,
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: toErrorMessage(error) }],
      };
    }
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`[tandem-markdown] Server failed to start: ${detail}\n`);
  process.exit(1);
});
