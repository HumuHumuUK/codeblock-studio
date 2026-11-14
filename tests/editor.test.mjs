import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const runtime = await build({ stdin: { contents: `
  import * as state from '@codemirror/state';
  import * as view from '@codemirror/view';
  import * as commands from '@codemirror/commands';
  import * as search from '@codemirror/search';
  const libraries = { '@codemirror/state': state, '@codemirror/view': view, '@codemirror/search': search };
  window.cm = { ...state, ...view, ...commands, ...search, require: name => libraries[name] };
`, resolveDir: process.cwd() }, bundle: true, platform: 'browser', write: false, format: 'iife' });
const editorScript = await readFile('dist/editor.js', 'utf8');
const pluginScript = await readFile('dist/index.js', 'utf8');
const body = '# A note\n\n```js title="example.js"\nconst value={a:1,b:2};\n```\n\nBetween\n\n```text\n<script>window.executed = true</script>\n  hello\tworld 🌍\n```\n\nAfter\n';

test('Markdown editor cards use the packaged extension and native CodeMirror editing', async t => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  const pages = [];
  async function setup({ text = body, enabled = true, readOnly = false, width = 1000, caret = 0, preferences = {} } = {}) {
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    pages.push(page);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const host = { settings: { renderInEditor: enabled, ...preferences }, commands: {}, handlers: {}, noteId: 'test-note', choice: 'cancel', copied: '', html: '', toasts: [] };
    let start, settingsChanged;
    const joplin = {
      plugins: { register: plugin => start = plugin.onStart, installationDir: async () => process.cwd() + '/dist' },
      require: () => fs,
      settings: {
        registerSection() {}, registerSettings: settings => {
          for (const [key, setting] of Object.entries(settings)) if (!(key in host.settings)) host.settings[key] = setting.value;
        },
        values: async keys => Object.fromEntries(keys.map(key => [key, host.settings[key]])),
        value: async key => host.settings[key], onChange: callback => settingsChanged = callback,
        setValue: async (key, value) => { host.settings[key] = value; await settingsChanged({ keys: [key] }); },
      },
      views: {
        dialogs: { create: () => 'formatDialog', setFitToContent() {}, addScript() {}, setButtons() {},
          setHtml: (_, html) => host.html = html, open: async () => host.preview ? host.preview() : ({ id: host.choice }), showToast: toast => host.toasts.push(toast) },
        toolbarButtons: { create() {} }, menuItems: { create() {} },
      },
      contentScripts: { register() {}, onMessage: (id, callback) => host.handlers[id] = callback },
      commands: { register: command => host.commands[command.name] = command,
        execute: (_, command) => page.evaluate(({ name, args = [] }) => window.editorCommands[name](...args), command) },
      workspace: { selectedNote: async () => ({ id: host.noteId }) },
      clipboard: { writeText: async text => host.copied = text },
    };
    vm.runInNewContext(pluginScript, { joplin, require, console, TextEncoder, TextDecoder, Buffer, URL, process, performance, crypto: globalThis.crypto, setTimeout, clearTimeout });
    await start();
    await page.exposeFunction('pluginMessage', message => host.handlers.codeStudioEditor(message));
    await page.setContent('<style>body{margin:16px}.cm-editor{height:710px;border:1px solid #ccc}.cm-scroller{overflow:auto}</style><div id="editor"></div>');
    await page.addScriptTag({ content: runtime.outputFiles[0].text });
    // Joplin's loader supplies its own CodeMirror modules through this require function.
    await page.addScriptTag({ content: `(() => { const module = { exports: {} }; const exports = module.exports; const require = window.cm.require;
      ${editorScript}\nwindow.codeStudioEditor = module.exports.default; })();` });
    await page.evaluate(({ text, readOnly, caret }) => {
      const cm = window.cm;
      window.noteIdEffect = cm.StateEffect.define();
      const noteIdField = cm.StateField.define({ create: () => 'test-note', update(value, transaction) {
        for (const effect of transaction.effects) if (effect.is(window.noteIdEffect)) value = effect.value;
        return value;
      } });
      const noteIdFacet = cm.Facet.define({ combine: values => values[0] });
      window.mountEditor = (doc = window.editor?.state.doc.toString() ?? text, anchor = window.editor?.state.selection.main.head ?? caret) => {
        if (window.editor instanceof cm.EditorView) window.editor.destroy();
        window.editor = new cm.EditorView({ parent: document.querySelector('#editor'), state: cm.EditorState.create({ doc, selection: { anchor },
          extensions: [noteIdField, noteIdFacet.from(noteIdField), cm.history(), cm.search(), cm.keymap.of([...cm.defaultKeymap, ...cm.historyKeymap, ...cm.searchKeymap]),
            cm.EditorState.allowMultipleSelections.of(true), cm.EditorState.readOnly.of(readOnly), cm.EditorView.editable.of(!readOnly)] }) });
        window.editorCommands = {};
        window.messages = [];
        const wrapper = { cm6: true, editor: window.editor,
          // Joplin 3.7.22 uses these CM5-compatible methods for its line-based scroll hand-off.
          lineAtHeight: height => window.editor.state.doc.lineAt(window.editor.lineBlockAtHeight(height).to).number - 1,
          heightAtLine: (number, mode) => {
            const doc = window.editor.state.doc;
            const block = window.editor.lineBlockAt(doc.line(Math.min(number + 1, doc.lines)).from);
            const height = number >= doc.lines ? block.bottom : block.top;
            return height - (mode === 'local' ? window.editor.lineBlockAt(0).top : 0);
          },
          joplinExtensions: { noteIdFacet },
          addExtension: extension => window.editor.dispatch({ effects: cm.StateEffect.appendConfig.of(extension) }),
          registerCommand: (name, callback) => window.editorCommands[name] = callback };
        const plugin = window.codeStudioEditor({ contentScriptId: 'codeStudioEditor', postMessage: message => { window.messages.push(message); return window.pluginMessage(message); } });
        plugin.plugin(wrapper);
        window.editorControl = wrapper;
        return plugin;
      };
      const plugin = window.mountEditor(text, caret);
      for (const asset of plugin.assets()) {
        const style = document.createElement('style');
        style.innerText = asset.text;
        document.body.appendChild(style);
      }
    }, { text, readOnly, caret });
    await page.waitForFunction(() => !!window.messages.find(message => message.action === 'editorSettings'));
    if (enabled) await page.waitForFunction(() => !!document.querySelector('.cs-editor-card'));
    host.configure = async values => { Object.assign(host.settings, values); await settingsChanged({ keys: Object.keys(values) }); };
    host.toggle = () => host.commands.codeStudioToggleSource.execute();
    host.format = () => host.commands.codeStudioFormatCurrent.execute();
    host.remount = () => page.evaluate(() => { window.mountEditor(); });
    const source = () => page.evaluate(() => window.editor.state.doc.toString());
    const history = () => page.evaluate(() => window.cm.undoDepth(window.editor.state));
    return { page, host, errors, source, history };
  }
  try {
    await t.test('opt-in, live settings and source toggle preserve the document and Undo history', async () => {
      const { page, host, source, history, errors } = await setup({ enabled: false });
      assert.equal(await page.locator('.cs-card').count(), 0);
      await host.toggle();
      assert.equal(host.toasts.length, 1);
      await host.configure({ renderInEditor: true });
      assert.equal(await page.locator('.cs-card').count(), 2);
      assert.equal(await page.evaluate(() => window.executed), undefined);
      assert.equal(await page.locator('.cs-card').nth(1).locator('.joplin-source').textContent(), '<script>window.executed = true</script>\n  hello\tworld 🌍\n');
      await host.toggle();
      assert.equal(await page.locator('.cs-card').count(), 0);
      await page.evaluate(position => window.editor.dispatch({ changes: { from: position, to: position + 1, insert: '42' }, userEvent: 'input.type' }), body.indexOf('a:1') + 2);
      await host.toggle();
      assert.equal(await page.locator('.cs-card').count(), 2);
      assert.ok((await page.locator('.cs-code').first().textContent()).includes('a:42'));
      await page.evaluate(() => window.cm.undo(window.editor));
      await host.configure({ fontSize: 18, lineNumbers: false, wrapLines: true });
      assert.equal(await page.locator('.cs-code code').first().evaluate(node => getComputedStyle(node).fontSize), '18px');
      assert.equal(await page.locator('.cs-card.cs-no-numbers.cs-wrap').count(), 2);
      await host.configure({ renderInEditor: false });
      assert.equal(await page.locator('.cs-card').count(), 0);
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      assert.deepEqual(errors, []);
    });

    await t.test('source reveal, ordinary typing, selections and search retain native editing', async () => {
      const { page, source, errors } = await setup();
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      assert.equal(await page.locator('.cs-card').count(), 1);
      await page.keyboard.type('// comment\n');
      assert.ok((await source()).includes('// comment\nconst value='));
      await page.keyboard.press('Control+z');
      await page.keyboard.press('Control+z');
      assert.equal(await source(), body);
      await page.evaluate(() => window.editor.dispatch({ selection: { anchor: 0 } }));
      assert.equal(await page.locator('.cs-card').count(), 2);
      await page.evaluate(position => { window.editor.dispatch({ selection: { anchor: position } }); window.editor.focus(); }, body.indexOf('```js') - 1);
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.locator('.cs-card').count(), 1);
      await page.evaluate(() => window.editor.dispatch({ selection: { anchor: 0, head: window.editor.state.doc.length } }));
      assert.equal(await page.locator('.cs-card').count(), 0);
      await page.keyboard.press('Control+c');
      await page.evaluate(() => { window.editor.dispatch({ selection: { anchor: 0 } }); window.cm.openSearchPanel(window.editor); });
      assert.equal(await page.locator('.cs-card').count(), 0);
      await page.evaluate(() => {
        window.editor.dispatch({ effects: window.cm.setSearchQuery.of(new window.cm.SearchQuery({ search: 'hello' })) });
        window.cm.findNext(window.editor); window.cm.closeSearchPanel(window.editor);
      });
      assert.equal(await page.locator('.cs-card').count(), 1);
      assert.equal(await page.evaluate(() => window.editor.state.sliceDoc(window.editor.state.selection.main.from, window.editor.state.selection.main.to)), 'hello');
      await page.evaluate(({ first, second }) => window.editor.dispatch({ selection: window.cm.EditorSelection.create([
        window.cm.EditorSelection.cursor(first), window.cm.EditorSelection.cursor(second),
      ]) }), { first: body.indexOf('const'), second: body.indexOf('hello') });
      assert.equal(await page.locator('.cs-card').count(), 0);
      assert.equal(await source(), body);
      assert.deepEqual(errors, []);
    });

    await t.test('keyboard shortcuts keep working from card controls and deleting at a boundary uses native Undo', async () => {
      const { page, source, errors } = await setup();
      await page.getByRole('button', { name: 'Copy code' }).first().focus();
      await page.keyboard.press('Control+f');
      assert.equal(await page.locator('.cs-card').count(), 0);
      await page.evaluate(() => window.cm.closeSearchPanel(window.editor));
      await page.evaluate(position => { window.editor.dispatch({ selection: { anchor: position } }); window.editor.focus(); }, body.indexOf('```\n\nBetween') + 4);
      await page.keyboard.press('Backspace');
      assert.notEqual(await source(), body);
      await page.keyboard.press('Control+z');
      assert.equal(await source(), body);
      assert.deepEqual(errors, []);
    });

    await t.test('the final code block can return to its card without adding text or moving the caret', async () => {
      const text = '# BBC Mode 7\n\n```bbc-basic retro retro-mode=7 title="bbc-mode-7.bas"\n10 MODE 7\n20 PRINT "HELLO"\n```';
      const { page, host, source, history, errors } = await setup({ text });
      await page.locator('.cs-editor-card .cs-code').dblclick();
      assert.equal(await page.locator('.cs-editor-card').count(), 0);
      const caret = await page.evaluate(() => window.editor.state.selection.main.head);
      await page.getByRole('button', { name: 'View code card', exact: true }).click();
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), caret);
      await page.keyboard.type('REM ');
      assert.equal(await source(), text.slice(0, caret) + 'REM ' + text.slice(caret));
      await page.keyboard.press('Control+z');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      await page.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', 'REM ');
        window.editor.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      });
      assert.equal(await source(), text.slice(0, caret) + 'REM ' + text.slice(caret));
      await page.keyboard.press('Control+z');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Edit source', exact: true }).click();
      await page.getByRole('button', { name: 'View code card', exact: true }).focus();
      await page.keyboard.press('Space');
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      await page.getByRole('button', { name: 'Edit source', exact: true }).click();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      await page.getByRole('button', { name: 'Edit source', exact: true }).click();
      await page.locator('.cm-scroller').click({ position: { x: 100, y: 650 } });
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      await page.getByRole('button', { name: 'Edit source', exact: true }).click();
      await host.toggle();
      assert.equal(await page.locator('.cs-editor-card').count(), 0);
      await host.toggle();
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      assert.equal(await source(), text);
      assert.equal(await history(), 0);
      assert.deepEqual(errors, []);
    });

    await t.test('clicking away restores cards while search retains its normal Escape behaviour', async () => {
      const { page, source, history, errors } = await setup();
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      await page.getByRole('button', { name: 'Copy code' }).click();
      assert.equal(await page.locator('.cs-editor-card').count(), 2);
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      await page.evaluate(() => { const button = document.createElement('button'); button.textContent = 'Outside editor'; document.body.appendChild(button); });
      await page.getByRole('button', { name: 'Outside editor', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.cs-editor-card').length === 2);
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      await page.keyboard.press('Control+f');
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => window.cm.searchPanelOpen(window.editor.state)), false);
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.cs-editor-card').count(), 2);
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      assert.deepEqual(errors, []);
    });

    await t.test('editing shows both code fences even when Joplin hides inactive Markdown punctuation', async () => {
      const { page, source, errors } = await setup();
      await page.evaluate(() => {
        const cm = window.cm;
        const marks = cm.StateField.define({
          create(state) {
            const ranges = [cm.Decoration.mark({ class: 'cm-hidden' }).range(0, 1)];
            for (const match of state.doc.toString().matchAll(/^`{3}/gm)) ranges.push(cm.Decoration.mark({ class: 'cm-hidden' }).range(match.index, match.index + 3));
            return cm.Decoration.set(ranges, true);
          },
          update: (value, transaction) => value.map(transaction.changes),
          provide: field => cm.EditorView.decorations.from(field),
        });
        window.editor.dispatch({ effects: cm.StateEffect.appendConfig.of([marks, cm.EditorView.theme({ '& .cm-hidden': {
          width: '1px', height: '1em', marginRight: '-0.9px', opacity: '0', display: 'inline-block', whiteSpace: 'nowrap', overflow: 'hidden', transform: 'scale(0.1, 1)',
        } })]) });
      });
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      const markers = await page.locator('.cs-source-line .cm-hidden').evaluateAll(nodes => nodes.map(node => {
        const style = getComputedStyle(node);
        return { text: node.textContent, opacity: style.opacity, transform: style.transform, width: node.getBoundingClientRect().width };
      }));
      assert.equal(markers.length, 2);
      assert.ok(markers.every(marker => marker.text === '```' && marker.opacity === '1' && marker.transform === 'none' && marker.width > 10));
      assert.equal(await page.locator('.cm-line').first().locator('.cm-hidden').evaluate(node => getComputedStyle(node).opacity), '0');
      assert.equal(await source(), body);
      assert.deepEqual(errors, []);
    });

    await t.test('Copy, Wrap and the actual formatting preview share the existing workflow and native Undo', async () => {
      const { page, host, source, history, errors } = await setup();
      await page.getByRole('button', { name: 'Copy code' }).first().click();
      await page.waitForFunction(() => document.querySelector('.cs-status').textContent === 'Copied.');
      assert.equal(host.copied, 'const value={a:1,b:2};\n');
      await page.getByRole('button', { name: 'Wrap long lines' }).first().click();
      assert.equal(await page.locator('.cs-card.cs-wrap').count(), 1);
      const format = page.getByRole('button', { name: 'Format code' }).first();
      await format.click();
      await page.waitForFunction(() => !document.querySelector('.cs-format-button').disabled);
      assert.match(host.html, /Original/);
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      host.choice = 'ok';
      await format.click();
      await page.waitForFunction(() => window.editor.state.doc.toString().includes('const value = { a: 1, b: 2 };'));
      assert.equal(await history(), 1);
      await page.evaluate(() => window.cm.undo(window.editor));
      assert.equal(await source(), body);
      await page.evaluate(() => window.cm.redo(window.editor));
      assert.ok((await source()).includes('const value = { a: 1, b: 2 };'));
      assert.deepEqual(errors, []);
    });

    await t.test('source Format retains its preview, Copy, Cancel, caret and single-step Undo', async () => {
      const { page, host, source, history, errors } = await setup();
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      const caret = body.indexOf('value') + 3;
      await page.evaluate(anchor => window.editor.dispatch({ selection: { anchor } }), caret);
      const format = page.locator('.cs-source-toolbar').getByRole('button', { name: 'Format code' });
      for (const choice of ['cancel', 'copyOriginal', 'copyFormatted']) {
        host.choice = choice;
        await format.click();
        await page.waitForFunction(() => !document.querySelector('.cs-source-toolbar button[aria-label="Format code"]').disabled);
        assert.equal(await source(), body);
        assert.equal(await history(), 0);
        assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), caret);
        assert.equal(await page.locator('.cs-source-toolbar').count(), 1);
        if (choice === 'copyOriginal') assert.equal(host.copied, 'const value={a:1,b:2};\n');
        if (choice === 'copyFormatted') assert.equal(host.copied, 'const value = { a: 1, b: 2 };\n');
      }
      host.choice = 'ok';
      await format.click();
      await page.waitForFunction(() => window.editor.state.doc.toString().includes('const value = { a: 1, b: 2 };'));
      assert.equal(await source(), body.replace('const value={a:1,b:2};', 'const value = { a: 1, b: 2 };'));
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), caret);
      assert.equal(await page.locator('.cs-source-toolbar').count(), 1);
      assert.equal(await history(), 1);
      await format.click();
      await page.waitForFunction(() => document.querySelector('.cs-source-toolbar .cs-status').textContent === 'Already formatted.');
      await page.keyboard.press('Control+z');
      assert.equal(await source(), body);
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), caret);
      assert.deepEqual(errors, []);
    });

    await t.test('source stays open while the formatting dialog takes focus, and errors retain the source', async () => {
      const { page, host, source, history, errors } = await setup();
      let close;
      host.preview = () => new Promise(resolve => close = resolve);
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      await page.locator('.cs-source-toolbar').getByRole('button', { name: 'Format code' }).click();
      await page.evaluate(() => { const button = document.createElement('button'); button.textContent = 'Preview dialog'; document.body.appendChild(button); });
      await page.getByRole('button', { name: 'Preview dialog', exact: true }).click();
      assert.equal(await page.locator('.cs-source-toolbar').count(), 1);
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      assert.equal(typeof close, 'function');
      close({ id: 'cancel' });
      await page.waitForFunction(() => document.activeElement === window.editor.contentDOM);
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      await page.evaluate(() => window.editor.dispatch({ changes: { from: window.editor.state.doc.toString().indexOf('const value'), insert: 'function {' } }));
      await page.locator('.cs-source-toolbar').getByRole('button', { name: 'Format code' }).click();
      await page.waitForFunction(() => document.querySelector('.cs-source-toolbar .cs-status').textContent.length > 0);
      assert.equal(await page.locator('.cs-source-toolbar').count(), 1);
      assert.deepEqual(errors, []);
    });

    await t.test('the current-block command formats plain source, rejects unsafe targets and uses native Undo', async () => {
      const { page, host, source, history, errors } = await setup({ enabled: false });
      assert.equal(host.commands.codeStudioFormatCurrent.label, 'Code Block Studio: Format current code block');
      await host.format();
      assert.match(host.toasts.at(-1).message, /inside one complete code block/);
      await page.evaluate(anchor => window.editor.dispatch({ selection: { anchor } }), body.indexOf('hello'));
      await host.format();
      assert.match(host.toasts.at(-1).message, /not available/);
      await page.evaluate(({ anchor, head }) => window.editor.dispatch({ selection: { anchor, head } }), { anchor: body.indexOf('const'), head: body.indexOf('hello') });
      await host.format();
      assert.match(host.toasts.at(-1).message, /inside one complete code block/);
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      const caret = body.indexOf('value') + 2;
      await page.evaluate(anchor => window.editor.dispatch({ selection: { anchor } }), caret);
      host.choice = 'ok';
      await host.format();
      assert.equal(await source(), body.replace('const value={a:1,b:2};', 'const value = { a: 1, b: 2 };'));
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), caret);
      await host.format();
      assert.equal(host.toasts.at(-1).message, 'Already formatted.');
      await page.evaluate(() => window.cm.undo(window.editor));
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      await host.configure({ renderInEditor: true });
      await host.toggle();
      await host.format();
      assert.equal(await page.locator('.cs-editor-card').count(), 0);
      assert.ok((await source()).includes('const value ='));
      const locked = await setup({ readOnly: true });
      await locked.host.format();
      assert.match(locked.host.toasts.at(-1).message, /read-only/);
      await locked.page.getByRole('button', { name: 'Edit source' }).first().click();
      assert.equal(await locked.page.locator('.cs-source-toolbar').getByRole('button', { name: 'Format code' }).isDisabled(), true);
      assert.equal(await locked.source(), body);
      const unfinished = await setup({ text: 'Before\n```js\nconst a={x:1};', enabled: false });
      await unfinished.page.evaluate(() => window.editor.dispatch({ selection: { anchor: window.editor.state.doc.length } }));
      await unfinished.host.format();
      assert.match(unfinished.host.toasts.at(-1).message, /inside one complete code block/);
      assert.deepEqual([...errors, ...locked.errors, ...unfinished.errors], []);
    });

    await t.test('double-click opens the clicked line and each block remembers its caret after earlier edits', async () => {
      const text = 'Before\n\n> ```js\n>\n> const first={x:1};\n> const second={y:2};\n> const third={z:3};\n> ```\n\n```js\nconst other={a:1};\n```';
      const { page, host, source, history, errors } = await setup({ text });
      await page.locator('.cs-editor-card').first().locator('.cs-line[data-line="4"]').dblclick();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), text.indexOf('const third'));
      const saved = text.indexOf('third') + 2;
      await page.evaluate(anchor => window.editor.dispatch({ selection: { anchor } }), saved);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Edit source' }).nth(1).click();
      const other = text.indexOf('other') + 1;
      await page.evaluate(anchor => window.editor.dispatch({ selection: { anchor } }), other);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), saved);
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.editor.dispatch({ changes: { from: 0, insert: 'Inserted above\n\n' }, selection: { anchor: 0 } }));
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), saved + 'Inserted above\n\n'.length);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Edit source' }).nth(1).click();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), other + 'Inserted above\n\n'.length);
      await host.toggle();
      await host.toggle();
      await page.getByRole('button', { name: 'Edit source' }).nth(1).click();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), other + 'Inserted above\n\n'.length);
      assert.equal(await source(), 'Inserted above\n\n' + text);
      assert.equal(await history(), 1);
      assert.deepEqual(errors, []);
    });

    await t.test('wrapping and horizontal scroll survive source/card switches and reset for a new note', async () => {
      const text = 'Before\n\n```js\nconst long = "' + 'abcdefghij'.repeat(70) + '";\nconst last={a:1};\n```';
      const { page, source, history, errors } = await setup({ text, width: 400 });
      await page.getByRole('button', { name: 'Wrap long lines' }).click();
      await page.getByRole('button', { name: 'Edit source' }).click();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.cs-card.cs-wrap').count(), 1);
      await page.getByRole('button', { name: 'Wrap long lines' }).click();
      await page.locator('.cs-code').evaluate(node => node.scrollLeft = 120);
      await page.waitForTimeout(30);
      assert.equal(await page.locator('.cs-code').evaluate(node => node.scrollLeft), 120, 'initial card horizontal position');
      await page.getByRole('button', { name: 'Edit source' }).click();
      await page.waitForTimeout(80);
      await page.evaluate(() => window.editor.scrollDOM.scrollLeft = 100);
      await page.waitForTimeout(30);
      assert.equal(await page.evaluate(() => window.editor.scrollDOM.scrollLeft), 100, 'initial source horizontal position');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      assert.equal(await page.locator('.cs-code').evaluate(node => node.scrollLeft), 120, 'card horizontal position');
      await page.getByRole('button', { name: 'Edit source' }).click();
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => window.editor.scrollDOM.scrollLeft), 100, 'source horizontal position');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Wrap long lines' }).click();
      await page.evaluate(() => window.editor.dispatch({ effects: window.noteIdEffect.of('different-note'), selection: { anchor: 0 } }));
      assert.equal(await page.locator('.cs-card.cs-wrap').count(), 0);
      assert.equal(await page.locator('.cs-code').evaluate(node => node.scrollLeft), 0);
      await page.getByRole('button', { name: 'Edit source' }).click();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), text.indexOf('const long'));
      assert.equal(await source(), text);
      assert.equal(await history(), 0);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Wrap long lines' }).click();
      await page.evaluate(({ from, text }) => window.editor.dispatch({ changes: { from, to: window.editor.state.doc.length, insert: text }, selection: { anchor: 0 } }),
        { from: text.indexOf('```'), text: '```js\nconst replacement=1;\n```' });
      assert.equal(await page.locator('.cs-card.cs-wrap').count(), 0, 'replacing a block discards its old view memory');
      assert.deepEqual(errors, []);
    });

    await t.test('formatting clamps a remembered caret when lines are removed and keeps the block wrap choice', async () => {
      const text = 'Before\n\n```js\nconst a =\n1 +\n2;\n```';
      const { page, host, source, errors } = await setup({ text });
      await page.getByRole('button', { name: 'Wrap long lines' }).click();
      await page.getByRole('button', { name: 'Edit source' }).click();
      await page.evaluate(anchor => window.editor.dispatch({ selection: { anchor } }), text.indexOf('2;') + 1);
      host.choice = 'ok';
      await page.locator('.cs-source-toolbar').getByRole('button', { name: 'Format code' }).click();
      await page.waitForFunction(() => window.editor.state.doc.toString().includes('const a = 1 + 2;'));
      const caret = await page.evaluate(() => window.editor.state.selection.main.head);
      assert.equal(caret, (await source()).indexOf('const a') + 1);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.cs-card.cs-wrap').count(), 1);
      await page.getByRole('button', { name: 'Edit source' }).click();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), caret);
      assert.deepEqual(errors, []);
    });

    await t.test('diagram delegation, nested fences, repeated blocks and unfinished fences retain correct targets', async () => {
      const text = 'Before\n\n```mermaid\ngraph TD; A-->B;\n```\n\n> ```js\n> const a={x:1};\n> ```\n\n- Item\n\n  ~~~js\n  const a={x:1};\n  ~~~\n\n```text\n```\n\n```js\nconst unfinished = 1;\n';
      const { page, host, source, errors } = await setup({ text });
      assert.equal(await page.locator('.cs-card').count(), 3);
      assert.deepEqual(await page.locator('.cs-card').evaluateAll(nodes => nodes.map(node => node.dataset.csFenceIndex)), ['1', '2', '3']);
      host.choice = 'ok';
      await page.getByRole('button', { name: 'Format code' }).nth(1).click();
      await page.waitForFunction(() => window.editor.state.doc.toString().includes('  const a = { x: 1 };'));
      assert.ok((await source()).includes('> const a={x:1};'));
      await page.evaluate(() => window.cm.undo(window.editor));
      assert.equal(await source(), text);
      await page.getByRole('button', { name: 'Edit source', exact: true }).nth(2).click();
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), text.indexOf('```text') + 7);
      assert.equal(await source(), text);
      assert.deepEqual(errors, []);
    });

    await t.test('retro controls, local fonts and read-only notes work at narrow widths', async () => {
      const text = 'Before\n\n```bbc-basic retro retro-mode=6-red\n10 PRINT "HELLO"\n20 GOTO 10\n```\n\nAfter\n';
      const { page, source, errors } = await setup({ text, width: 360 });
      const select = page.getByRole('combobox', { name: 'BBC display mode' });
      await select.selectOption('7');
      await page.waitForFunction(() => window.editor.state.doc.toString().includes('retro-mode=7'));
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.evaluate(() => document.fonts.check('14px "CS BBC Mode 7"')), true);
      assert.equal(await page.locator('.cs-toolbar').evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await page.evaluate(() => window.cm.undo(window.editor));
      assert.equal(await source(), text);
      const locked = await setup({ text, readOnly: true });
      assert.equal(await locked.page.getByRole('button', { name: 'Format code' }).isDisabled(), true);
      assert.equal(await locked.page.getByRole('checkbox', { name: 'Retro display' }).isDisabled(), true);
      assert.equal(await locked.page.getByRole('combobox').isDisabled(), true);
      assert.deepEqual(errors, []);
      assert.deepEqual(locked.errors, []);
    });

    await t.test('opening the editor with a restored caret inside code starts with cards and preserves Undo', async () => {
      const { page, source, history, errors } = await setup({ caret: body.indexOf('value') });
      assert.equal(await page.locator('.cs-editor-card').count(), 2);
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), body.indexOf('value'));
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      assert.equal(await page.locator('.cs-source-toolbar').count(), 1);
      await page.keyboard.type('new');
      await page.keyboard.press('Control+z');
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      assert.deepEqual(errors, []);
    });

    await t.test('long cards report the actual visible source row to Joplin and source controls stay within reach', async () => {
      const text = 'Before\n\n```js\n' + Array.from({ length: 1200 }, (_, index) => `const line${index} = ${index};\n`).join('') + '```\n\nAfter\n';
      const { page, source, history, errors } = await setup({ text });
      const mapping = await page.locator('.cs-line[data-line="700"]').evaluate(row => {
        const view = window.editor, control = window.editorControl;
        const y = row.getBoundingClientRect().top - view.documentTop;
        const line = control.lineAtHeight(y + 2, 'local');
        return { line, height: control.heightAtLine(line, 'local'), expected: y - view.lineBlockAt(0).top,
          next: control.heightAtLine(line + 1, 'local') };
      });
      assert.equal(mapping.line, 702);
      assert.ok(Math.abs(mapping.height - mapping.expected) < 1, JSON.stringify(mapping));
      assert.ok(mapping.next > mapping.height);
      await page.locator('.cs-line[data-line="700"]').dblclick();
      await page.locator('.cm-scroller').evaluate(node => node.scrollTop += 2500);
      await page.waitForTimeout(100);
      const button = page.getByRole('button', { name: 'View code card', exact: true });
      assert.equal(await button.isVisible(), true);
      const bounds = await button.boundingBox();
      assert.ok(bounds.y >= 0 && bounds.y < 120, JSON.stringify(bounds));
      const readingLine = await page.evaluate(() => window.editorControl.lineAtHeight(window.editor.scrollDOM.scrollTop, 'local'));
      await button.click();
      await page.waitForTimeout(100);
      assert.equal(await page.locator('.cs-editor-card').count(), 1);
      const returnedLine = await page.evaluate(() => window.editorControl.lineAtHeight(window.editor.scrollDOM.scrollTop, 'local'));
      assert.ok(Math.abs(readingLine - returnedLine) <= 1, JSON.stringify({ readingLine, returnedLine }));
      assert.equal(await source(), text);
      assert.equal(await history(), 0);
      assert.deepEqual(errors, []);
    });

    await t.test('reading hand-off remembers the visible code row, validates messages and ignores other notes or changed blocks', async () => {
      const text = 'Before\n\n```js\n' + Array.from({ length: 1200 }, (_, index) => `const line${index} = ${index};\n`).join('') + '```\n\nAfter\n';
      const { page, host, source, history, errors } = await setup({ text });
      await page.waitForTimeout(100);
      await page.locator('.cs-line[data-line="500"]').evaluate(node => {
        node.scrollIntoView({ block: 'start' });
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 1 }));
      });
      await page.waitForFunction(() => window.messages.some(message => message.action === 'saveReadingPosition'));
      const read = () => host.handlers.codeStudioRenderer({ action: 'readReadingPosition', editor: 'rich' });
      const remembered = await read();
      assert.equal(remembered.noteId, 'test-note');
      assert.ok(remembered.position.line >= 500 && remembered.position.line <= 504);
      const roundTrip = await host.handlers.codeStudioEditor({ action: 'readReadingPosition', editor: 'markdown', noteId: 'test-note' });
      assert.equal(roundTrip.position?.line, remembered.position.line, 'returning without new Rich Text movement still restores the last position');
      const saves = await page.evaluate(() => window.messages.filter(message => message.action === 'saveReadingPosition').length);
      await page.locator('.cs-line[data-line="600"]').evaluate(node => {
        window.editor.focus();
        node.scrollIntoView({ block: 'start' });
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 1 }));
        const outside = document.createElement('button'); document.body.append(outside); outside.focus();
      });
      await page.waitForFunction(count => window.messages.filter(message => message.action === 'saveReadingPosition').length > count, saves);
      const flushed = await read();
      assert.ok(flushed.position.line >= 600 && flushed.position.line <= 604, 'focus loss flushes pending movement before an editor switch');
      const position = { ...remembered.position, line: 800, fraction: 0.25 };
      const save = value => host.handlers.codeStudioRenderer({ action: 'saveReadingPosition', editor: 'rich', noteId: 'test-note', position: value });
      assert.equal((await save({ ...position, fraction: Infinity })).ok, false);
      assert.equal((await save({ ...position, line: 99999 })).ok, false);
      assert.equal((await host.handlers.codeStudioRenderer({ action: 'saveReadingPosition', editor: 'rich', position })).ok, false);
      assert.equal((await save(position)).ok, true);
      host.noteId = 'another-note';
      assert.equal((await save(position)).enabled, false);
      assert.equal((await read()).position, null);
      host.noteId = 'test-note';
      await host.remount();
      await page.waitForTimeout(180);
      const restored = await page.locator('.cs-line[data-line="800"]').evaluate(node => ({ top: node.getBoundingClientRect().top,
        target: window.editor.scrollDOM.getBoundingClientRect().top + document.querySelector('.cs-toolbar').getBoundingClientRect().height + 4,
        height: node.getBoundingClientRect().height }));
      assert.ok(Math.abs(restored.top + restored.height * 0.25 - restored.target) < 2, JSON.stringify(restored));
      const scroll = await page.evaluate(() => window.editor.scrollDOM.scrollTop);
      await save({ ...position, text: 'different code\n', line: 1 });
      // A settings update must not reapply a stale anchor.
      await host.configure({ renderInEditor: true });
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => window.editor.scrollDOM.scrollTop), scroll);
      await host.configure({ renderInEditor: false });
      assert.equal((await read()).enabled, false);
      assert.equal(await source(), text);
      assert.equal(await history(), 0);
      assert.deepEqual(errors, []);
    });

    await t.test('source editing mode and caret survive a Rich Text round trip without changing the note', async () => {
      const { page, host, source, history, errors } = await setup();
      await page.getByRole('button', { name: 'Edit source' }).first().click();
      const anchor = body.indexOf('value') + 3;
      await page.evaluate(anchor => { window.editor.dispatch({ selection: { anchor } });
        window.editor.contentDOM.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }));
        window.editor.contentDOM.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 1 }));
      }, anchor);
      await page.waitForTimeout(150);
      const reply = await host.handlers.codeStudioRenderer({ action: 'readReadingPosition', editor: 'rich' });
      assert.equal(reply.viewState?.mode, 'source');
      assert.equal(reply.viewState.source.offset, anchor - body.indexOf('```js'));
      await host.handlers.codeStudioRenderer({ action: 'saveReadingPosition', editor: 'rich', noteId: 'test-note', position: reply.position });
      const returned = await host.handlers.codeStudioEditor({ action: 'readReadingPosition', editor: 'markdown', noteId: 'test-note' });
      assert.equal(returned.viewState?.mode, 'source');
      for (const state of [{ mode: 'unknown' }, { mode: 'source', source: { ...returned.viewState.source, offset: -1 } }]) {
        assert.equal((await host.handlers.codeStudioEditor({ action: 'saveReadingPosition', editor: 'markdown', noteId: 'test-note', position: reply.position, viewState: state })).ok, false);
      }
      await page.evaluate(() => { const outside = document.createElement('button'); document.body.append(outside); outside.focus(); });
      await page.waitForTimeout(50);
      await page.evaluate(() => window.editor.dispatch({ selection: { anchor: 0 } }));
      // Simulate a newly attached editor requesting its stored state.
      await host.remount();
      await page.waitForTimeout(180);
      assert.equal(await page.locator('.cs-source-toolbar').count(), 1);
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), anchor);
      await host.toggle();
      await page.evaluate(() => window.editor.contentDOM.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 1 })));
      await page.waitForTimeout(150);
      assert.equal((await host.handlers.codeStudioRenderer({ action: 'readReadingPosition', editor: 'rich' })).viewState.mode, 'allSource');
      await host.remount();
      await page.waitForTimeout(180);
      assert.equal(await page.locator('.cs-editor-card').count(), 0);
      assert.equal(await page.locator('.cs-source-toolbar').count(), 0);
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      assert.deepEqual(errors, []);
    });

    await t.test('source line numbers are block-relative, optional and saved by the toolbar and settings', async () => {
      const { page, host, source, history, errors } = await setup({ width: 400 });
      await page.getByRole('button', { name: 'Edit source' }).last().click();
      const toggle = page.getByRole('checkbox', { name: 'Show source line numbers', exact: true });
      assert.equal(await toggle.isChecked(), false);
      await toggle.check();
      await page.waitForFunction(() => window.editor.dom.classList.contains('cs-source-numbers'));
      assert.equal(host.settings.sourceLineNumbers, true);
      assert.deepEqual(await page.locator('.cs-source-gutter .cm-gutterElement').allTextContents(), ['9', '1', '2']);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.cs-source-gutter').isVisible(), false);
      await page.getByRole('button', { name: 'Edit source' }).last().click();
      assert.equal(await toggle.isChecked(), true);
      await host.configure({ sourceLineNumbers: false });
      assert.equal(await toggle.isChecked(), false);
      assert.equal(await page.locator('.cs-source-gutter').isVisible(), false);
      await host.configure({ sourceLineNumbers: true, renderInEditor: false });
      assert.equal(await page.locator('.cs-source-gutter').isVisible(), true);
      const reopened = await setup({ preferences: { sourceLineNumbers: true } });
      await reopened.page.getByRole('button', { name: 'Edit source' }).last().click();
      assert.equal(await reopened.page.getByRole('checkbox', { name: 'Show source line numbers' }).isChecked(), true);
      assert.equal(await source(), body);
      assert.equal(await history(), 0);
      assert.deepEqual([...errors, ...reopened.errors], []);
    });

    await t.test('long cards scroll with their controls and leave surrounding text editable', async () => {
      const text = 'Before\n\n```js\n' + Array.from({ length: 200 }, (_, index) => `const line${index} = ${index};\n`).join('') + '```\n\nAfter\n';
      const { page, source, errors } = await setup({ text });
      await page.evaluate(() => document.querySelector('.cm-scroller').scrollTop = 1800);
      await page.waitForTimeout(100);
      assert.equal(await page.getByRole('button', { name: 'Copy code' }).isVisible(), true);
      const layout = await page.locator('.cs-toolbar').evaluate(node => ({ top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom }));
      assert.ok(layout.top >= 0 && layout.bottom < 760, JSON.stringify(layout));
      await page.getByRole('button', { name: 'Copy code' }).click();
      await page.locator('.cs-line[data-line="110"]').dblclick();
      const position = await page.evaluate(() => {
        const view = window.editor;
        const line = view.state.doc.toString().indexOf('const line109') + 5;
        view.dispatch({ selection: { anchor: line }, effects: window.cm.EditorView.scrollIntoView(line, { y: 'start', yMargin: 150 }) });
        return line;
      });
      await page.waitForTimeout(100);
      const top = await page.evaluate(position => window.editor.coordsAtPos(position).top, position);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Edit source' }).click();
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => window.editor.state.selection.main.head), position);
      const restored = await page.evaluate(position => window.editor.coordsAtPos(position).top, position);
      assert.ok(Math.abs(restored - top) <= 3, JSON.stringify({ top, restored }));
      await page.keyboard.press('Escape');
      assert.equal(await source(), text);
      await mkdir('work/editor-checks', { recursive: true });
      await page.screenshot({ path: 'work/editor-checks/markdown-editor-long-block.png' });
      assert.deepEqual(errors, []);
    });
  } finally {
    for (const page of pages) await page.close();
    await browser.close();
  }
});
