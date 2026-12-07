// Raw Markdown Source view sharing CodeMirror 6 packages already bundled for Tandem's Rich panel.
// Edits propagate directly to AntigravityHost so undo/redo, live 3-way merges, and saves stay unified.

import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Annotation, Compartment, EditorState, type ChangeSet } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { syntaxColors } from '../../../src/panel/theme/highlight';

const externalSync = Annotation.define<boolean>();
const readOnlyCompartment = new Compartment();

export interface SourceEditorOptions {
  parent: HTMLElement;
  readOnly: boolean;
  onEdit(changes: ChangeSet, newText: string): void;
  onUndo(): void;
  onRedo(): void;
  onSave(): void;
}

export class SourceEditor {
  readonly view: EditorView;

  constructor(private readonly options: SourceEditorOptions) {
    const state = EditorState.create({
      doc: '',
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        drawSelection(),
        EditorView.lineWrapping,
        markdown(),
        syntaxColors(),
        search({ top: true }),
        readOnlyCompartment.of(EditorState.readOnly.of(options.readOnly)),
        keymap.of([
          {
            key: 'Mod-z',
            run: () => {
              options.onUndo();
              return true;
            },
          },
          {
            key: 'Mod-y',
            mac: 'Mod-Shift-z',
            run: () => {
              options.onRedo();
              return true;
            },
          },
          {
            key: 'Mod-Shift-z',
            run: () => {
              options.onRedo();
              return true;
            },
          },
          {
            key: 'Mod-s',
            run: () => {
              options.onSave();
              return true;
            },
          },
          ...searchKeymap,
          indentWithTab,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (update.transactions.some((tr) => tr.annotation(externalSync))) return;
          this.options.onEdit(update.changes, update.state.doc.toString());
        }),
      ],
    });
    this.view = new EditorView({ state, parent: options.parent });
  }

  setReadOnly(readOnly: boolean): void {
    this.view.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(readOnly)) });
  }

  syncText(nextText: string, changes: ChangeSet | null): void {
    const current = this.view.state.doc.toString();
    if (current === nextText) return;
    if (changes && changes.length === this.view.state.doc.length) {
      const candidate = changes.apply(this.view.state.doc).toString();
      if (candidate === nextText) {
        this.view.dispatch({ changes, annotations: externalSync.of(true) });
        return;
      }
    }
    const sel = this.view.state.selection.main;
    const clampedAnchor = Math.min(sel.anchor, nextText.length);
    const clampedHead = Math.min(sel.head, nextText.length);
    this.view.dispatch({
      changes: { from: 0, to: current.length, insert: nextText },
      selection: { anchor: clampedAnchor, head: clampedHead },
      annotations: externalSync.of(true),
    });
  }

  scrollToLine(zeroBasedLine: number): void {
    const lineNum = Math.max(1, Math.min(this.view.state.doc.lines, Math.floor(zeroBasedLine) + 1));
    const line = this.view.state.doc.line(lineNum);
    this.view.dispatch({
      effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 24 }),
    });
  }

  topLine(): number {
    const block = this.view.lineBlockAtHeight(this.view.scrollDOM.scrollTop);
    return Math.max(0, this.view.state.doc.lineAt(block.from).number - 1);
  }

  selection(): { anchor: number; head: number } {
    const main = this.view.state.selection.main;
    return { anchor: main.anchor, head: main.head };
  }

  openFind(): void {
    openSearchPanel(this.view);
  }

  focus(): void {
    this.view.focus();
  }

  dispose(): void {
    this.view.destroy();
  }
}
