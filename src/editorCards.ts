import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import type { EditorSelection, EditorState } from '@codemirror/state';
import type { DecorationSet, EditorView } from '@codemirror/view';
import renderer, { specialLanguages } from './renderer';
import { formatParser, FormatTarget } from './formatLanguages';
import { bbcMode, hasRetro } from './retro';
import { cardPositionOffset, readCardPosition, trackReadingPosition } from './readingPosition';

export interface EditorContext {
  contentScriptId: string;
  postMessage(message: unknown): Promise<any>;
}
interface Settings {
  renderInEditor: boolean;
  sourceLineNumbers: boolean;
  lineNumbers: boolean;
  wrapLines: boolean;
  fontSize: number;
  autoDetect: boolean;
}
interface Fence {
  from: number;
  to: number;
  sourceAt: number;
  token: Token;
  target: FormatTarget;
}
interface Cards {
  settings: Settings;
  sourceMode: boolean;
  fences: Fence[];
  decorations: DecorationSet;
  revealed?: number;
  previewSelection?: EditorSelection;
}
interface BlockView {
  line?: number;
  column?: number;
  wrap?: boolean;
  cardLeft?: number;
  sourceLeft?: number;
  margin?: number;
}
const defaults: Settings = { renderInEditor: false, sourceLineNumbers: false, lineNumbers: true, wrapLines: false, fontSize: 14, autoDetect: true };
const md = new MarkdownIt();

function fencesIn(state: EditorState): Fence[] {
  let fenceIndex = 0;
  return md.parse(state.doc.toString(), {}).flatMap(token => {
    if (token.type !== 'fence' || !token.map) return [];
    const target = { text: token.content, info: token.info, language: token.info.trim().split(/\s+/)[0].toLowerCase(), fenceIndex: fenceIndex++ };
    if (specialLanguages.has(target.language)) return [];
    // shortcut: very large blocks remain source, revisit with incremental highlighting if needed.
    if (target.text.length > 500000) return [];
    const [start, end] = token.map;
    const first = state.doc.line(start + 1);
    const last = state.doc.line(Math.min(end, state.doc.lines));
    // Unfinished fences stay editable until a matching closing line exists.
    if (end - start < 2 || !new RegExp(`^[\\s>]*(?:${token.markup[0]}){${token.markup.length},}[ \\t]*$`).test(last.text)) return [];
    const sourceLine = state.doc.line(start + 2);
    const content = token.content.split('\n', 1)[0];
    const sourceAt = token.content
      ? sourceLine.from + (sourceLine.text.endsWith(content) ? sourceLine.text.length - content.length : 0)
      : first.to;
    return [{ from: first.from, to: last.to, sourceAt, token, target }];
  });
}

export function addEditorCards(wrapper: any, context: EditorContext): void {
  // Load these only in CM6, using the editor's own require function.
  const { MapMode, Prec, StateEffect, StateField } = require('@codemirror/state') as typeof import('@codemirror/state');
  const { Decoration, EditorView, gutter, GutterMarker, keymap, runScopeHandlers, showPanel, ViewPlugin, WidgetType } = require('@codemirror/view') as typeof import('@codemirror/view');
  const { searchPanelOpen } = require('@codemirror/search') as typeof import('@codemirror/search');
  const configure = StateEffect.define<Settings>();
  const toggleSource = StateEffect.define();
  const reveal = StateEffect.define<number>();
  const preview = StateEffect.define();
  let destroyed = false;
  let sourceFormatPending = false;
  let sourceEditing = false;
  let refreshReadingPosition = () => {};
  let blockViews = new Map<number, BlockView>();
  const noteId = (state: EditorState) => state.facet(wrapper.joplinExtensions.noteIdFacet);
  const cardRenderer = new MarkdownIt();
  let renderSettings = defaults;
  renderer({ contentScriptId: context.contentScriptId }).plugin(cardRenderer, { settingValue: key => renderSettings[key as keyof Settings] });

  class SourceToolbar {
    constructor(readonly fence: Fence, readonly readOnly: boolean, readonly numbers: boolean) {}
    eq(other: SourceToolbar): boolean { return this.fence === other.fence && this.readOnly === other.readOnly && this.numbers === other.numbers; }
    toDOM(view: EditorView): HTMLElement {
      const toolbar = view.dom.ownerDocument.createElement('div');
      toolbar.className = 'cs-source-toolbar';
      toolbar.contentEditable = 'false';
      toolbar.addEventListener('keydown', event => {
        if (event.key === 'Escape' && finishSource(view)) { event.preventDefault(); view.focus(); }
        else if ((event.ctrlKey || event.metaKey) && runScopeHandlers(view, event, 'editor')) event.preventDefault();
      });
      const label = view.dom.ownerDocument.createElement('span');
      label.textContent = 'Markdown source';
      const button = view.dom.ownerDocument.createElement('button');
      button.type = 'button';
      button.textContent = 'View code card';
      button.title = 'Return to the rendered code card (Escape)';
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => { finishSource(view); view.focus(); });
      toolbar.append(label, button);
      const numbersLabel = view.dom.ownerDocument.createElement('label');
      const numbers = view.dom.ownerDocument.createElement('input');
      numbers.type = 'checkbox';
      numbers.checked = this.numbers;
      numbers.setAttribute('aria-label', 'Show source line numbers');
      numbers.addEventListener('mousedown', event => event.preventDefault());
      numbers.addEventListener('change', async () => {
        numbers.disabled = true;
        try {
          const reply = await context.postMessage({ action: 'sourceLineNumbers', enabled: numbers.checked });
          if (!reply?.ok) throw new Error('The line-number preference could not be saved.');
        } catch (error) {
          numbers.checked = this.numbers;
          toolbar.querySelector('.cs-status')!.textContent = error instanceof Error ? error.message : 'The line-number preference could not be saved.';
        } finally { numbers.disabled = false; if (!destroyed) view.focus(); }
      });
      numbersLabel.append(numbers, 'Line numbers');
      toolbar.insertBefore(numbersLabel, button);
      if (formatParser(this.fence.target.language)) {
        const format = view.dom.ownerDocument.createElement('button');
        format.type = 'button';
        format.textContent = 'Format';
        format.setAttribute('aria-label', 'Format code');
        format.title = 'Preview formatting for this code block';
        format.disabled = this.readOnly;
        format.addEventListener('mousedown', event => event.preventDefault());
        format.addEventListener('click', () => void runAction(view, this.fence, toolbar, format, 'format'));
        toolbar.insertBefore(format, button);
      }
      const status = view.dom.ownerDocument.createElement('span');
      status.className = 'cs-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      toolbar.append(status);
      return toolbar;
    }
  }

  class CodeCard extends WidgetType {
    constructor(readonly fence: Fence, readonly settings: Settings, readonly readOnly: boolean, readonly note: unknown) { super(); }
    eq(other: CodeCard): boolean {
      return this.fence.from === other.fence.from && this.fence.to === other.fence.to
        && this.fence.sourceAt === other.fence.sourceAt
        && this.fence.target.text === other.fence.target.text && this.fence.target.info === other.fence.target.info
        && this.fence.target.fenceIndex === other.fence.target.fenceIndex
        && this.readOnly === other.readOnly && this.settings === other.settings && this.note === other.note;
    }
    toDOM(view: EditorView): HTMLElement {
      renderSettings = this.settings;
      const container = view.dom.ownerDocument.createElement('div');
      container.innerHTML = cardRenderer.renderer.rules.fence!([this.fence.token], 0, cardRenderer.options, {}, cardRenderer.renderer);
      const card = container.firstElementChild as HTMLElement;
      card.classList.remove('joplin-editable');
      card.classList.add('cs-editor-card');
      card.contentEditable = 'false';
      card.dataset.csFenceIndex = String(this.fence.target.fenceIndex);
      const remembered = blockViews.get(this.fence.from);
      if (remembered?.wrap !== undefined) {
        card.classList.toggle('cs-wrap', remembered.wrap);
        card.querySelector('.cs-wrap-button')?.setAttribute('aria-pressed', String(remembered.wrap));
      }
      const code = card.querySelector<HTMLElement>('.cs-code')!;
      code.addEventListener('scroll', () => {
        if (card.isConnected) blockViews.set(this.fence.from, { ...blockViews.get(this.fence.from), cardLeft: code.scrollLeft });
      });
      queueMicrotask(() => { if (card.isConnected) code.scrollLeft = remembered?.cardLeft || 0; });
      const actions = card.querySelector('.cs-actions')!;
      const edit = view.dom.ownerDocument.createElement('button');
      edit.type = 'button';
      edit.className = 'cs-button';
      edit.textContent = 'Edit source';
      edit.addEventListener('click', () => this.edit(view));
      actions.prepend(edit);
      code.addEventListener('dblclick', event => {
        event.preventDefault();
        const row = (event.target as Element).closest<HTMLElement>('.cs-line');
        this.edit(view, row ? Number(row.dataset.line) : undefined);
      });
      card.addEventListener('mousedown', event => {
        rememberSourceView(view);
        if ((event.target as Element).closest('button')) event.preventDefault();
      });
      card.addEventListener('click', event => {
        if (edit.contains(event.target as Node)) return;
        const button = (event.target as Element).closest<HTMLButtonElement>('[data-cs-action]');
        if (button) {
          event.preventDefault();
          if (button.dataset.csAction === 'wrap') {
            const wrap = card.classList.toggle('cs-wrap');
            blockViews.set(this.fence.from, { ...blockViews.get(this.fence.from), wrap });
            button.setAttribute('aria-pressed', String(wrap));
            view.requestMeasure();
          } else {
            void runAction(view, this.fence, card, button, button.dataset.csAction!);
          }
        }
        if (view.state.selection.ranges.every(range => range.empty)) finishSource(view);
      });
      card.querySelector<HTMLSelectElement>('.cs-retro-mode')?.addEventListener('change', event => {
        const select = event.target as HTMLSelectElement;
        void runAction(view, this.fence, card, select, 'retro', select.value);
      });
      if (this.readOnly) card.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('.cs-format-button, .cs-retro-button, .cs-retro-mode').forEach(control => control.disabled = true);
      return card;
    }
    edit(view: EditorView, clickedLine?: number): void {
      sourceEditing = true;
      const saved = blockViews.get(this.fence.from);
      const first = view.state.doc.lineAt(this.fence.from).number;
      const last = view.state.doc.lineAt(this.fence.to).number;
      const row = clickedLine ?? saved?.line;
      const line = row === undefined ? undefined : view.state.doc.line(Math.min(last, first + row));
      const content = clickedLine === undefined ? undefined : this.fence.target.text.split('\n')[clickedLine - 1];
      const column = content !== undefined && line?.text.endsWith(content) ? line.length - content.length : saved?.column || 0;
      const anchor = line ? line.from + Math.min(column, line.length) : this.fence.sourceAt;
      const margin = saved?.margin;
      view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor,
        margin !== undefined && clickedLine === undefined ? { y: 'start', yMargin: margin } : {}) });
      view.focus();
      if (saved?.sourceLeft !== undefined && clickedLine === undefined) {
        const selection = view.state.selection;
        view.dom.ownerDocument.defaultView!.requestAnimationFrame(() => {
          if (!destroyed && view.state.selection === selection) view.scrollDOM.scrollLeft = saved.sourceLeft!;
        });
      }
    }
    ignoreEvent(event: Event): boolean {
      const key = event as KeyboardEvent;
      return event.type !== 'keydown' || !(key.ctrlKey || key.metaKey);
    }
  }

  async function runAction(view: EditorView, fence: Fence, card: HTMLElement, control: HTMLButtonElement | HTMLSelectElement, action: string, mode?: string): Promise<void> {
    if (control.disabled) return;
    const status = card.querySelector<HTMLElement>('.cs-status')!;
    status.textContent = '';
    status.classList.remove('cs-visible-status');
    control.disabled = true;
    try {
      const reply = action === 'format' && card.classList.contains('cs-source-toolbar')
        ? await formatSource(view, fence)
        : await context.postMessage({ ...fence.target, action, editor: 'markdown',
          ...(action === 'retro' ? { enabled: mode === undefined ? !hasRetro(fence.target.info) : hasRetro(fence.target.info), mode } : {}) });
      if (!reply?.ok) throw new Error(reply?.error || 'The code block action failed.');
      status.textContent = action === 'copy' ? 'Copied.' : reply.action === 'unchanged' ? 'Already formatted.' : '';
    } catch (error) {
      if (control instanceof HTMLSelectElement) control.value = bbcMode(fence.target.info);
      status.textContent = error instanceof Error ? error.message : 'The code block action failed.';
    } finally {
      if (status.textContent) status.classList.add('cs-visible-status');
      control.disabled = false;
      if (card.isConnected && !destroyed) view.requestMeasure();
    }
  }

  async function formatSource(view: EditorView, fence: Fence): Promise<any> {
    if (sourceFormatPending) return { ok: false, error: 'A formatting preview is already open.' };
    const note = noteId(view.state);
    revealPreview(view);
    rememberSourceView(view, [fence]);
    sourceFormatPending = true;
    try { return await context.postMessage({ ...fence.target, action: 'format', editor: 'markdown' }); }
    finally {
      sourceFormatPending = false;
      if (!destroyed && noteId(view.state) === note) view.focus();
    }
  }

  function decorations(state: EditorState, cards: Cards): DecorationSet {
    if (!cards.settings.renderInEditor || cards.sourceMode || searchPanelOpen(state)) return Decoration.none;
    return Decoration.set(cards.fences.flatMap(fence => {
      if (cards.revealed === fence.from) return [];
      if (cards.previewSelection !== state.selection
        && state.selection.ranges.some(range => range.from <= fence.to && range.to >= fence.from)) {
        const line = Decoration.line({ class: 'cs-source-line' });
        return [
          line.range(fence.from), line.range(state.doc.lineAt(fence.to).from),
        ];
      }
      return [Decoration.replace({ widget: new CodeCard(fence, cards.settings, state.readOnly, noteId(state)), block: true }).range(fence.from, fence.to)];
    }), true);
  }

  const cardsField = StateField.define<Cards>({
    create: () => ({ settings: defaults, sourceMode: false, fences: [], decorations: Decoration.none }),
    update: (previous, transaction) => {
      const cards = { ...previous };
      const noteChanged = noteId(transaction.state) !== noteId(transaction.startState);
      if (noteChanged || transaction.docChanged || transaction.selection) { cards.revealed = undefined; cards.previewSelection = undefined; }
      let changed = noteChanged || transaction.docChanged || !!transaction.selection || transaction.reconfigured
        || searchPanelOpen(transaction.startState) !== searchPanelOpen(transaction.state);
      for (const effect of transaction.effects) {
        if (effect.is(configure)) {
          cards.settings = effect.value;
          if (effect.value.renderInEditor && !previous.settings.renderInEditor) cards.previewSelection = transaction.state.selection;
          changed = true;
        }
        if (effect.is(toggleSource)) {
          cards.sourceMode = !cards.sourceMode;
          if (!cards.sourceMode) cards.previewSelection = transaction.state.selection;
          changed = true;
        }
        if (effect.is(reveal)) { cards.revealed = effect.value; changed = true; }
        if (effect.is(preview)) { cards.previewSelection = transaction.state.selection; cards.revealed = undefined; changed = true; }
      }
      if (!changed) return previous;
      if (!cards.settings.renderInEditor) cards.sourceMode = false;
      if (!cards.settings.sourceLineNumbers && (!cards.settings.renderInEditor || cards.sourceMode)) cards.fences = [];
      else if (noteChanged || transaction.docChanged || !previous.fences.length || previous.sourceMode
        || cards.settings.sourceLineNumbers !== previous.settings.sourceLineNumbers) cards.fences = fencesIn(transaction.state);
      cards.decorations = decorations(transaction.state, cards);
      return cards;
    },
    provide: field => EditorView.decorations.from(field, cards => cards.decorations),
  });
  function sourceFence(state: EditorState): Fence | undefined {
    const cards = state.field(cardsField);
    if (!cards.settings.renderInEditor || cards.sourceMode || searchPanelOpen(state) || cards.previewSelection === state.selection) return;
    const head = state.selection.main.head;
    return cards.fences.find(fence => head >= fence.from && head <= fence.to && cards.revealed !== fence.from);
  }
  function sourcePanel(view: EditorView) {
    let toolbar = new SourceToolbar(sourceFence(view.state)!, view.state.readOnly, view.state.field(cardsField).settings.sourceLineNumbers);
    const dom = view.dom.ownerDocument.createElement('div');
    dom.append(toolbar.toDOM(view));
    return { dom, top: true, update() {
      const fence = sourceFence(view.state);
      if (!fence) return;
      const next = new SourceToolbar(fence, view.state.readOnly, view.state.field(cardsField).settings.sourceLineNumbers);
      if (!toolbar.eq(next)) { dom.replaceChildren(next.toDOM(view)); toolbar = next; }
    } };
  }

  class SourceNumber extends GutterMarker {
    constructor(readonly number: string) { super(); }
    eq(other: SourceNumber): boolean { return this.number === other.number; }
    toDOM(view: EditorView): Node { return view.dom.ownerDocument.createTextNode(this.number); }
  }
  const numberSpacer = (view: EditorView) => new SourceNumber('9'.repeat(String(view.state.field(cardsField).fences
    .reduce((max, fence) => Math.max(max, fence.token.map![1] - fence.token.map![0] - 2), 1)).length));
  const sourceNumbers = gutter({ class: 'cs-source-gutter', initialSpacer: numberSpacer, updateSpacer: (_spacer, update) => numberSpacer(update.view),
    lineMarkerChange: update => update.startState.field(cardsField) !== update.state.field(cardsField),
    lineMarker: (view, block) => {
      const cards = view.state.field(cardsField);
      if (!cards.settings.sourceLineNumbers) return null;
      const fence = cards.fences.find(fence => block.from > fence.from && block.to < fence.to);
      if (!fence || view.state.doc.lineAt(block.from).from === view.state.doc.lineAt(fence.to).from) return null;
      return new SourceNumber(String(view.state.doc.lineAt(block.from).number - view.state.doc.lineAt(fence.from).number));
    } });

  // Joplin's scroll hand-off needs source rows, rather than the end of a replacement widget.
  const originalHeightAtLine = wrapper.heightAtLine;
  const originalLineAtHeight = wrapper.lineAtHeight;
  const cardRows = (view: EditorView, block: { from: number; to: number; top: number; height: number }) => {
    const fence = view.state.field(cardsField, false)?.fences.find(fence => fence.from === block.from && fence.to === block.to);
    if (!fence) return;
    const first = view.state.doc.lineAt(fence.from).number - 1;
    const count = view.state.doc.lineAt(fence.to).number - first;
    const card = view.dom.querySelector(`[data-cs-fence-index="${fence.target.fenceIndex}"]`);
    const rows = card?.querySelectorAll<HTMLElement>('.cs-line');
    const height = (index: number) => {
      if (!index) return block.top;
      const row = rows?.[Math.min(index - 1, rows.length - 1)];
      return row ? row.getBoundingClientRect()[index > rows!.length ? 'bottom' : 'top'] - view.documentTop : block.top + block.height * index / count;
    };
    return { first, count, height };
  };
  if (originalHeightAtLine && originalLineAtHeight) {
    wrapper.heightAtLine = (line: number, mode?: string) => {
      const view = wrapper.editor as EditorView;
      const doc = view.state.doc;
      const rows = line < doc.lines && cardRows(view, view.lineBlockAt(doc.line(Math.max(1, line + 1)).from));
      return rows ? rows.height(line - rows.first) - (mode === 'local' ? view.lineBlockAt(0).top : 0)
        : originalHeightAtLine.call(wrapper, line, mode);
    };
    wrapper.lineAtHeight = (height: number, mode?: string) => {
      const view = wrapper.editor as EditorView;
      const rows = cardRows(view, view.lineBlockAtHeight(height));
      if (!rows) return originalLineAtHeight.call(wrapper, height, mode);
      let low = 0, high = rows.count;
      while (low + 1 < high) {
        const middle = (low + high) >> 1;
        if (rows.height(middle) <= height) low = middle;
        else high = middle;
      }
      return rows.first + low;
    };
  }
  function preserveViewport(view: EditorView): () => void {
    if (!originalHeightAtLine || !originalLineAtHeight) return () => {};
    const line = wrapper.lineAtHeight(view.scrollDOM.scrollTop, 'local');
    const offset = view.scrollDOM.scrollTop - wrapper.heightAtLine(line, 'local');
    return () => view.dom.ownerDocument.defaultView!.requestAnimationFrame(() => {
      if (!destroyed) view.requestMeasure({ read: () => wrapper.heightAtLine(line, 'local') + offset,
        write: top => queueMicrotask(() => { if (!destroyed) view.scrollDOM.scrollTop = top; }) });
    });
  }
  function rememberSourceView(view: EditorView, fences = view.state.field(cardsField).fences): void {
    if (view.state.field(cardsField).previewSelection === view.state.selection) return;
    const head = view.state.selection.main.head;
    const fence = fences.find(fence => head >= fence.from && head <= fence.to);
    if (!fence) return;
    const top = view.coordsAtPos(head)?.top;
    const margin = top === undefined ? undefined : Math.max(0, Math.min(view.scrollDOM.clientHeight / 2, top - view.scrollDOM.getBoundingClientRect().top));
    const line = view.state.doc.lineAt(head);
    blockViews.set(fence.from, { ...blockViews.get(fence.from), margin, sourceLeft: view.scrollDOM.scrollLeft,
      line: line.number - view.state.doc.lineAt(fence.from).number, column: head - line.from });
  }
  function finishSource(view: EditorView, explicit = true): boolean {
    const { state } = view;
    const cards = state.field(cardsField);
    if (!cards.settings.renderInEditor || cards.sourceMode || searchPanelOpen(state) || cards.previewSelection === state.selection) return false;
    if (!cards.fences.some(fence => state.selection.ranges.some(range => range.from <= fence.to && range.to >= fence.from))) return false;
    rememberSourceView(view);
    if (explicit) sourceEditing = false;
    const restore = preserveViewport(view);
    view.dispatch({ effects: preview.of(null) });
    restore();
    return true;
  }
  function revealPreview(view: EditorView): false {
    sourceEditing = true;
    if (view.state.field(cardsField).previewSelection === view.state.selection) view.dispatch({ selection: view.state.selection });
    return false;
  }
  function measureWidth(view: EditorView): void {
    view.requestMeasure({ key: measureWidth, read: () => {
      const scroller = view.scrollDOM;
      const content = view.contentDOM;
      const style = view.dom.ownerDocument.defaultView!.getComputedStyle(content);
      return Math.max(0, scroller.clientWidth - (content.getBoundingClientRect().left - scroller.getBoundingClientRect().left + scroller.scrollLeft)
        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    }, write: width => view.dom.style.setProperty('--cs-editor-card-width', `${width}px`) });
  }
  wrapper.addExtension([cardsField, sourceNumbers, EditorView.editorAttributes.compute([cardsField], state => {
    const cards = state.field(cardsField);
    return { class: cards.settings.sourceLineNumbers && (!cards.settings.renderInEditor || cards.sourceMode || searchPanelOpen(state) || sourceFence(state)) ? 'cs-source-numbers' : '' };
  }), showPanel.compute([cardsField], state => sourceFence(state) ? sourcePanel : null), Prec.high(EditorView.domEventHandlers({ keydown: (event, view) => {
    if (!event.ctrlKey && !event.metaKey && !event.altKey
      && (event.key.length === 1 || ['Enter', 'Backspace', 'Delete', 'Tab'].includes(event.key))) revealPreview(view);
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) || event.ctrlKey || event.metaKey || event.altKey) return false;
    rememberSourceView(view);
    const down = event.key === 'ArrowDown';
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head).number + (down ? 1 : -1);
    if (line < 1 || line > view.state.doc.lines) return false;
    const next = view.state.doc.line(line);
    const cards = view.state.field(cardsField);
    const fence = cards.fences.find(fence => down ? fence.from === next.from : fence.to === next.to);
    if (!fence) return false;
    const moved = view.moveVertically(view.state.selection.main, down).head;
    if (down ? moved < fence.to : moved > fence.from) return false;
    let rendered = false;
    cards.decorations.between(fence.from, fence.to, (from, to) => { if (from === fence.from && to === fence.to) rendered = true; });
    // Reveal before the normal arrow binding runs, so it enters source instead of skipping the widget.
    if (rendered) view.dispatch({ effects: reveal.of(fence.from) });
    return false;
  }, mousedown: (_event, view) => { rememberSourceView(view); return false; },
    beforeinput: (_event, view) => revealPreview(view), paste: (_event, view) => revealPreview(view),
    compositionstart: (_event, view) => revealPreview(view) })), Prec.low(keymap.of([{ key: 'Escape', run: view => {
    if (!finishSource(view)) return false;
    view.focus();
    return true;
  } }])), EditorView.domEventHandlers({ click: (event, view) => {
    const target = event.target as Element;
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
      && !target.closest('.cm-line, .cs-source-toolbar, .cm-gutters') && view.state.selection.ranges.every(range => range.empty)) finishSource(view);
    return false;
  } }), ViewPlugin.define(view => {
    measureWidth(view);
    const reading = trackReadingPosition({ document: view.dom.ownerDocument, target: view.dom, editor: 'markdown',
      noteId: () => noteId(view.state) as string, postMessage: message => context.postMessage(message),
      viewState: () => {
        const cards = view.state.field(cardsField);
        if (cards.sourceMode) return { mode: 'allSource' };
        const head = view.state.selection.main.head;
        const fence = cards.fences.find(fence => head >= fence.from && head <= fence.to);
        return sourceEditing && fence ? { mode: 'source', source: { target: { ...fence.target, line: 1, fraction: 0 }, offset: head - fence.from } } : { mode: 'cards' };
      },
      read: () => {
        const position = readCardPosition(view.dom, view.scrollDOM.getBoundingClientRect().top);
        if (position) return position;
        const line = view.state.doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop).from);
        const cards = view.state.field(cardsField);
        const fence = (cards.sourceMode ? fencesIn(view.state) : cards.fences).find(fence => line.from >= fence.from && line.to <= fence.to);
        return fence ? { ...fence.target, line: Math.max(1, line.number - view.state.doc.lineAt(fence.from).number), fraction: 0 } : undefined;
      },
      restore: (position, saved) => new Promise<void>(resolve => {
        const cards = view.state.field(cardsField);
        const allSource = saved?.mode === 'allSource';
        if (allSource !== cards.sourceMode) view.dispatch({ effects: toggleSource.of(null) });
        const fences = fencesIn(view.state);
        const matches = (fence: Fence, target: { fenceIndex: number; text: string; info: string }) => fence.target.fenceIndex === target.fenceIndex
          && fence.target.text === target.text && fence.target.info === target.info;
        const source = saved?.mode === 'source' && saved.source && fences.find(fence => matches(fence, saved.source!.target));
        sourceEditing = !!source;
        if (source) view.dispatch({ selection: { anchor: Math.min(source.to, source.from + saved!.source!.offset) } });
        else if (!allSource) view.dispatch({ effects: preview.of(null) });
        const fence = position && fences.find(fence => matches(fence, position));
        if (!fence || !position) { resolve(); return; }
        if (allSource || source) {
          const row = view.state.doc.line(Math.min(view.state.doc.lineAt(fence.to).number,
            view.state.doc.lineAt(fence.from).number + position.line));
          view.dispatch({ effects: EditorView.scrollIntoView(row.from, { y: 'start', yMargin: 0 }) });
          view.requestMeasure({ read: () => view.lineBlockAt(row.from), write: block => {
            queueMicrotask(() => { if (!destroyed) view.scrollDOM.scrollTop = block.top + block.height * position.fraction; resolve(); });
          } });
          return;
        }
        view.requestMeasure({ read: () => view.lineBlockAt(fence.from).top, write: top => {
          view.scrollDOM.scrollTop = top;
          view.dom.ownerDocument.defaultView!.requestAnimationFrame(() => {
            if (!destroyed) {
              const offset = cardPositionOffset(view.dom, view.scrollDOM.getBoundingClientRect().top, position);
              if (offset !== undefined) view.scrollDOM.scrollTop += offset;
            }
            resolve();
          });
        } });
      }) });
    refreshReadingPosition = () => void reading.refresh();
    return {
      update(update) {
        if (update.geometryChanged) measureWidth(view);
        if (noteId(update.startState) !== noteId(update.state)) { blockViews.clear(); sourceEditing = false; void reading.refresh(); }
        else if (update.docChanged) {
          const formatted = update.transactions.some(transaction => transaction.isUserEvent('input.codeStudioFormat'));
          const mapped = new Map<number, BlockView>();
          for (const [from, saved] of blockViews) {
            const pos = update.changes.mapPos(from, formatted ? -1 : 1, formatted ? MapMode.Simple : MapMode.TrackAfter);
            if (pos !== null) mapped.set(update.state.doc.lineAt(pos).from, saved);
          }
          blockViews = mapped;
        }
        const head = update.state.selection.main.head;
        if (update.selectionSet) sourceEditing = !!sourceFence(update.state);
        const fence = update.state.field(cardsField).fences.find(fence => head >= fence.from && head <= fence.to);
        if (fence) {
          const line = update.state.doc.lineAt(head);
          blockViews.set(fence.from, { ...blockViews.get(fence.from), line: line.number - update.state.doc.lineAt(fence.from).number, column: head - line.from });
        }
      },
      destroy() {
        destroyed = true;
        reading.destroy();
        view.dom.style.removeProperty('--cs-editor-card-width');
        if (originalHeightAtLine) wrapper.heightAtLine = originalHeightAtLine;
        if (originalLineAtHeight) wrapper.lineAtHeight = originalLineAtHeight;
      },
    };
  }, { eventHandlers: { blur: (_event, view) => {
    view.dom.ownerDocument.defaultView!.requestAnimationFrame(() => {
      if (!destroyed && !sourceFormatPending && !view.dom.contains(view.dom.ownerDocument.activeElement)
        && view.state.selection.ranges.every(range => range.empty)) finishSource(view, false);
    });
  } } })]);
  let settingsRevision = 0;
  const applySettings = (values: Partial<Settings>) => {
    const initial = !settingsRevision++;
    const settings = { ...defaults, ...values };
    const previous = wrapper.editor.state.field(cardsField).settings;
    const restore = preserveViewport(wrapper.editor);
    wrapper.editor.dispatch({ effects: configure.of(settings) });
    restore();
    if (initial || settings.renderInEditor && !previous.renderInEditor) refreshReadingPosition();
  };
  wrapper.registerCommand('codeStudioEditorSettings', applySettings);
  wrapper.registerCommand('codeStudioFormatCurrent', async () => {
    const view = wrapper.editor as EditorView;
    if (view.state.readOnly) return { ok: false, error: 'This note is read-only.' };
    const selection = view.state.selection;
    const fence = selection.ranges.length === 1 && fencesIn(view.state).find(fence => selection.main.from >= fence.from && selection.main.to <= fence.to);
    if (!fence) return { ok: false, error: 'Place the cursor inside one complete code block.' };
    if (!formatParser(fence.target.language)) return { ok: false, error: 'Formatting is not available for this code block.' };
    return formatSource(view, fence);
  });
  wrapper.registerCommand('codeStudioToggleSource', () => {
    const view = wrapper.editor as EditorView;
    if (!view.state.field(cardsField).settings.renderInEditor) return { ok: false };
    sourceEditing = false;
    rememberSourceView(view, view.state.field(cardsField).sourceMode ? fencesIn(view.state) : view.state.field(cardsField).fences);
    view.dispatch({ effects: toggleSource.of(null) });
    view.focus();
    return { ok: true };
  });
  void context.postMessage({ action: 'editorSettings' }).then(values => {
    if (!settingsRevision && !destroyed) applySettings(values);
  }).catch(error => console.error('Code Block Studio could not load editor settings', error));
}
