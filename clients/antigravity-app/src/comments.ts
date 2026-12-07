// Queued inline comments and quoted excerpts sent to the host chat via updateModelContext.

export interface SelectionExcerpt {
  startLine: number;
  endLine: number;
  quote: string;
}

export interface QueuedComment {
  id: number;
  startLine: number;
  endLine: number;
  quote: string;
  note: string;
}

const MAX_QUOTE_CHARS = 800;

export function lineRangeForOffsets(text: string, from: number, to: number): SelectionExcerpt {
  const lo = Math.max(0, Math.min(from, to, text.length));
  const hi = Math.max(lo, Math.min(Math.max(from, to), text.length));

  let startLine = 1;
  for (let i = 0; i < lo; i++) {
    if (text.charCodeAt(i) === 10) startLine++;
  }
  // A selection ending right at column 0 of the next line belongs to the preceding line.
  const endScan = hi > lo && text.charCodeAt(hi - 1) === 10 ? hi - 1 : hi;
  let endLine = startLine;
  for (let i = lo; i < endScan; i++) {
    if (text.charCodeAt(i) === 10) endLine++;
  }

  let quote: string;
  if (hi > lo) {
    quote = text.slice(lo, hi);
  } else {
    const lineStart = text.lastIndexOf('\n', Math.max(0, lo - 1)) + 1;
    const nextNl = text.indexOf('\n', lo);
    quote = text.slice(lineStart, nextNl === -1 ? text.length : nextNl);
  }
  quote = quote.trim();
  if (quote.length > MAX_QUOTE_CHARS) {
    quote = `${quote.slice(0, MAX_QUOTE_CHARS)}...`;
  }
  return { startLine, endLine, quote };
}

export function formatLineLabel(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

export function formatCommentsForModel(fileName: string, items: readonly QueuedComment[]): string {
  const label = fileName || 'document.md';
  const blocks = items.map((item, idx) => {
    const lines = formatLineLabel(item.startLine, item.endLine);
    const header =
      items.length === 1 ? `Comment on ${label} (${lines}):` : `Comment ${idx + 1} on ${label} (${lines}):`;
    const quoted = item.quote
      ? item.quote
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')
      : '';
    const parts = [header];
    if (quoted) parts.push(quoted);
    if (item.note.trim()) parts.push(item.note.trim());
    return parts.join('\n');
  });
  return blocks.join('\n\n');
}

export class CommentQueue {
  private items: QueuedComment[] = [];
  private nextId = 1;

  get all(): readonly QueuedComment[] {
    return this.items;
  }

  get count(): number {
    return this.items.length;
  }

  add(excerpt: SelectionExcerpt, note: string): QueuedComment {
    const entry: QueuedComment = {
      id: this.nextId++,
      startLine: excerpt.startLine,
      endLine: excerpt.endLine,
      quote: excerpt.quote,
      note: note.trim(),
    };
    this.items = [...this.items, entry];
    return entry;
  }

  remove(id: number): void {
    this.items = this.items.filter((item) => item.id !== id);
  }

  clear(): void {
    this.items = [];
  }

  format(fileName: string): string {
    return formatCommentsForModel(fileName, this.items);
  }
}
