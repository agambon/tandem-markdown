# Tandem Markdown for Antigravity App

Live WYSIWYG Markdown editor in the Antigravity App side panel (`v2.34.0+`), powered by the shared `src/core` merge engine and `src/panel` CodeMirror 6 editor from [Tandem Markdown](https://github.com/agambon/tandem-markdown).

## Install

Install the prebuilt plugin directly with the Antigravity CLI:

```bash
agy plugin install https://github.com/agambon/tandem-markdown-antigravity
```

Or clone or download the [prebuilt plugin repository](https://github.com/agambon/tandem-markdown-antigravity) into `~/.gemini/config/plugins/tandem-markdown/` and reload Antigravity App.

## Features

- **Three views in one tab:** Rich Editor (WYSIWYG), Rich View (read-only formatted reading), and Raw Source (syntax-highlighted Markdown).
- **Live agent-edit merging:** Polls the open file via `resources/read` and re-checks before every save. Non-overlapping agent edits merge straight into your open buffer using Tandem's 3-way merge (`safeMerge`) and highlight briefly without dropping your cursor or typing.
- **Safe conflict handling:** If you and an agent change the exact same words, auto-save pauses immediately so neither copy is silently overwritten. Pick **Keep mine**, **Use disk version**, or **Insert conflict markers** (which renders Tandem's inline keep-either/both buttons).
- **Eager auto-save:** Because Antigravity does not send a tab-close notification, edits auto-save shortly after you stop typing (toggleable in the status bar), alongside `Ctrl+S` / `Cmd+S` and an explicit **Save** button.
- **Encoding and line-ending preservation:** Preserves `CRLF` vs `LF` (normalizing mixed endings or lone `CR` to the majority ending, matching VS Code), UTF-8 BOM, and UTF-16 LE/BE BOMs. Files that cannot be decoded strictly (including UTF-32 BOMs or lossy host-decoded text containing replacement characters) open read-only.
- **Send comments to chat:** Select lines and click **Comment** (`Ctrl+Alt+M`) to attach anchored excerpts and notes via `updateModelContext` (they remain attached until cleared).

## Known limits of the Antigravity file viewer surface

Antigravity gives custom `file` entrypoint viewers an opaque `antigravity-file://` URI without the real filesystem path (capped at `10 MiB`), inside a strict default-deny iframe sandbox:

- Workspace-wide features (`[[wikilinks]]`, `![[note embeds]]`, note hover previews, local relative image files, and git change gutters) are unavailable in this surface.
- Mermaid diagrams stay as editable fenced code blocks in v1 because Mermaid's sandboxed iframe is blocked by the default MCP App CSP and exceeds comfortable single-file bundle size.
- Remote images are disabled by default to avoid unintended network fetches (`data:image/` URIs still render inline).

## Local build and install

From the repository root:

```bash
npm ci
npm --prefix clients/antigravity-app ci
npm --prefix clients/antigravity-app run build:production
```

This writes a self-contained plugin folder to `dist/antigravity-app/`. Install it locally with:

```bash
agy plugin install ./dist/antigravity-app
```

Or copy `dist/antigravity-app/` to `~/.gemini/config/plugins/tandem-markdown/`.
