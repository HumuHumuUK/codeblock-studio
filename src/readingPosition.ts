export interface ReadingPosition {
  fenceIndex: number;
  text: string;
  info: string;
  line: number;
  fraction: number;
}
export interface MarkdownViewState {
  mode: 'cards' | 'source' | 'allSource';
  source?: { target: ReadingPosition; offset: number };
}
export function validReadingPosition(value: unknown): value is ReadingPosition {
  const p = value as ReadingPosition | null;
  return !!p && Number.isInteger(p.fenceIndex) && p.fenceIndex >= 0 && typeof p.text === 'string' && p.text.length <= 500000
    && typeof p.info === 'string' && Number.isInteger(p.line) && p.line >= 1 && p.line <= p.text.split('\n').length
    && Number.isFinite(p.fraction) && p.fraction >= 0 && p.fraction <= 1;
}
export function validMarkdownViewState(value: unknown): value is MarkdownViewState {
  const s = value as MarkdownViewState | null;
  return !!s && (s.mode === 'cards' || s.mode === 'allSource' || s.mode === 'source' && !!s.source
    && validReadingPosition(s.source.target) && Number.isSafeInteger(s.source.offset) && s.source.offset >= 0);
}

export function readCardPosition(root: ParentNode, top: number): ReadingPosition | undefined {
  for (const card of root.querySelectorAll<HTMLElement>('.cs-card')) {
    const point = top + (card.querySelector('.cs-toolbar')?.getBoundingClientRect().height || 0) + 4;
    const bounds = card.getBoundingClientRect();
    if (bounds.top > point || bounds.bottom <= point) continue;
    const row = [...card.querySelectorAll<HTMLElement>('.cs-line')].find(row => row.getBoundingClientRect().bottom > point);
    const source = card.querySelector('.joplin-source');
    if (!row || !source) return;
    const rect = row.getBoundingClientRect();
    return { fenceIndex: Number(card.dataset.csFenceIndex), text: source.textContent || '', info: card.dataset.csInfo || '',
      line: Number(row.dataset.line), fraction: Math.max(0, Math.min(1, (point - rect.top) / rect.height)) };
  }
}

export function cardPositionOffset(root: ParentNode, top: number, position: ReadingPosition): number | undefined {
  const card = root.querySelector<HTMLElement>(`.cs-card[data-cs-fence-index="${position.fenceIndex}"]`);
  if (!card || card.dataset.csInfo !== position.info || card.querySelector('.joplin-source')?.textContent !== position.text) return;
  const row = card.querySelector<HTMLElement>(`.cs-line[data-line="${position.line}"]`);
  if (!row) return;
  const rect = row.getBoundingClientRect();
  return rect.top + rect.height * position.fraction - top - (card.querySelector('.cs-toolbar')?.getBoundingClientRect().height || 0) - 4;
}

// Only deliberate reading/editing movement is shared; Joplin resets outgoing editors during a switch.
export function trackReadingPosition(options: {
  document: Document;
  target: HTMLElement | Document;
  editor: 'markdown' | 'rich';
  noteId?: () => string;
  postMessage: (message: unknown) => Promise<any>;
  read: () => ReadingPosition | undefined;
  viewState?: () => MarkdownViewState;
  restore: (position: ReadingPosition | undefined, viewState?: MarkdownViewState) => void | Promise<void>;
}) {
  const win = options.document.defaultView!;
  let noteId = '', ready = false, loading = false, interacted = false, armed = false, destroyed = false, revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    if (destroyed) return;
    if (!ready) { if (!loading && interacted) void refresh(true); return; }
    if (options.noteId && options.noteId() !== noteId) return;
    void options.postMessage({ action: 'saveReadingPosition', noteId, editor: options.editor, position: options.read() || null,
      ...(options.viewState ? { viewState: options.viewState() } : {}) }).catch(() => {});
  };
  const movement = () => {
    interacted = true;
    armed = true;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; save(); }, 80);
  };
  const scroll = () => { if (armed) movement(); };
  const flush = () => {
    armed = false;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; queueMicrotask(save); }
  };
  const refresh = async (fromMovement = false) => {
    const current = ++revision;
    ready = false;
    loading = true;
    if (!fromMovement) { interacted = false; armed = false; }
    try {
      const reply = await options.postMessage({ action: 'readReadingPosition', editor: options.editor, noteId: options.noteId?.() });
      if (destroyed || current !== revision || !reply?.enabled) return;
      noteId = reply.noteId;
      if (options.noteId && options.noteId() !== noteId) return;
      await options.document.fonts?.ready;
      await new Promise<void>(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve())));
      if (destroyed || current !== revision) return;
      const state = options.editor === 'markdown' ? reply.viewState : undefined;
      if (!interacted && (reply.position || state)) await options.restore(reply.position || undefined, state);
      ready = true;
      if (interacted) save();
    } catch { /* Position memory must never interfere with native editing. */ }
    finally { if (current === revision) loading = false; }
  };
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'pointerup', 'keydown']) options.target.addEventListener(type, movement, true);
  options.target.addEventListener('scroll', scroll, true);
  options.target.addEventListener('focusout', flush, true);
  win.addEventListener('blur', flush);
  return { refresh, input: movement, destroy() {
    destroyed = true;
    clearTimeout(timer);
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'pointerup', 'keydown']) options.target.removeEventListener(type, movement, true);
    options.target.removeEventListener('scroll', scroll, true);
    options.target.removeEventListener('focusout', flush, true);
    win.removeEventListener('blur', flush);
  } };
}
