import { replaceFence } from './replaceFence';
import type { FormatTarget } from './formatLanguages';
import { addEditorCards, EditorContext } from './editorCards';

declare const codeStudioEditorStyles: string;

export default function codeStudioEditor(context?: EditorContext) {
  return {
    // The wrapper is a Joplin CodeMirror 6 wrapper, or the legacy CodeMirror constructor.
    plugin: (wrapper: any) => {
      if (wrapper.cm6) {
        wrapper.registerCommand('codeStudioFormatApply', (target: FormatTarget, formatted: string, info = target.info) => {
          const view = wrapper.editor;
          if (view.state.readOnly) throw new Error('This note is read-only.');
          const change = replaceFence(view.state.doc.toString(), target, formatted, info);
          let selection;
          const current = view.state.selection.main;
          if (formatted !== target.text && view.state.selection.ranges.length === 1 && current.empty && current.head >= change.from && current.head <= change.to) {
            const line = view.state.doc.lineAt(current.head);
            const transaction = view.state.update({ changes: change });
            const first = transaction.newDoc.lineAt(change.from).number;
            const last = transaction.newDoc.lineAt(Math.max(change.from, transaction.changes.mapPos(change.to, 1) - 1)).number;
            const next = transaction.newDoc.line(Math.min(line.number, Math.max(first + 1, last - 1)));
            selection = { anchor: next.from + Math.min(current.head - line.from, next.length) };
          }
          view.dispatch({ changes: change, ...(selection ? { selection } : {}), userEvent: 'input.codeStudioFormat', scrollIntoView: false });
          return { ok: true };
        });
        if (context) addEditorCards(wrapper, context);
      } else if (wrapper.defineExtension) {
        wrapper.defineExtension('codeStudioFormatApply', function(this: any, target: FormatTarget, formatted: string, info = target.info) {
          if (this.getOption('readOnly')) throw new Error('This note is read-only.');
          const change = replaceFence(this.getValue(), target, formatted, info);
          this.replaceRange(change.insert, this.posFromIndex(change.from), this.posFromIndex(change.to), '+codeStudioFormat');
          return { ok: true };
        });
      }
    },
    assets: () => [{ inline: true, mime: 'text/css', text: codeStudioEditorStyles }],
  };
}
