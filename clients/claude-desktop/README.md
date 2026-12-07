# Tandem Markdown for Claude Desktop (`.mcpb`)

Interactive WYSIWYG Markdown editor inside **Claude Desktop** conversations via the open **MCP Apps** specification (`SEP-1865`, `io.modelcontextprotocol/ui`). Packaged as a single `.mcpb` Desktop Extension bundle, so Claude Desktop runs the local Node helper automatically with no manual server hosting.

## Install in Claude Desktop

1. Download `tandem-markdown-claude-desktop-0.1.0.mcpb` from the [GitHub Release](https://github.com/agambon/tandem-markdown/releases/tag/claude-desktop-v0.1.0) (or build from source below).
2. Open **Claude Desktop > Settings > Desktop app**, click **Manage** next to **Extensions**, open **Advanced settings**, and click **Install Extension...** to pick the `.mcpb` file *(on older builds, go directly to **Settings > Extensions** and drag and drop the file)*.
3. Keep the default **Documents** folder or choose your own **Allowed Folders** (plus optional **Read-Only Mode**).
4. Ask Claude to open a note, for example: *"Open `notes/roadmap.md` in Tandem Markdown."*

*(Manual `claude_desktop_config.json` setup also works by pointing `command: "node"` at `server/index.cjs` and passing allowed folder paths as `args` or in `TANDEM_ALLOWED_DIRS`.)*

## Features

- **Three views in one frame:** Rich Editor (WYSIWYG), Rich View, and Raw Source, plus a **Fullscreen** toggle when Claude Desktop advertises fullscreen display mode.
- **Live 3-way merge of concurrent edits:** Polls the file on disk and enforces server-side SHA-256 hash guards on every atomic write. Non-overlapping edits merge automatically with green highlight marks; overlapping edits pause auto-save and offer **Insert conflict markers**, **Use disk version**, or **Keep mine**.
- **Local relative images and Markdown links:** Because the local helper runs strictly inside your chosen **Allowed Folders**, relative images (`.png`, `.jpg`, `.gif`, `.webp`, `.avif`, `.svg`, up to `4 MiB`) and relative `.md` links work directly inside the editor.
- **Strict filesystem confinement:** Every read, write, listing, and image path is resolved via `realpath` so symlinks or junctions pointing outside your allowed folders are rejected.
- **Inline comments to chat:** Select lines and click **Comment** (`Ctrl+Alt+M`) to attach anchored excerpts via `updateModelContext` when the host supports it (they remain attached until cleared).
- **Encoding and line endings:** Preserves `CRLF` vs `LF` (normalizing mixed endings or lone `CR` to the majority ending, matching VS Code), UTF-8 BOM, and UTF-16 LE/BE BOMs. Files that cannot be decoded strictly open read-only.

## Known limits

- Claude Desktop opens MCP Apps when a tool is invoked (such as `open_markdown`), not by clicking arbitrary files in a side tree.
- Works in Claude Desktop's **Chat** tab. The **Code** tab does not load `.mcpb` extensions, and even when added manually as a stdio server its embedded iframe currently omits the `tools/call` IPC bridge (`IPC not available for MCP tool call`).
- Mermaid diagrams remain editable fenced code blocks in v1 to stay compact and compatible with strict default-deny iframe CSP.
- Remote images (`http:` / `https:`) are disabled by default to avoid unintended network fetches; local relative images inside Allowed Folders and `data:image/` URIs render inline.

## Local build and validate

From the repository root:

```bash
npm ci
npm --prefix clients/claude-desktop ci
npm --prefix clients/claude-desktop run check
```

Outputs:
- Unpacked bundle: `dist/claude-desktop/`
- Installable Desktop Extension: `dist/tandem-markdown-claude-desktop-0.1.0.mcpb`
