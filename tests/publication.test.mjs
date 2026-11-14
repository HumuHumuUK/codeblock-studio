import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

test('catalogue metadata matches the installer and the package contains only intended public files', async () => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const manifest = JSON.parse(await readFile('src/manifest.json', 'utf8'));
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  const info = JSON.parse(await readFile(`publish/${manifest.id}.json`, 'utf8'));
  const installer = `publish/${manifest.id}.jpl`;
  const hash = createHash('sha256').update(await readFile(installer)).digest('hex');
  assert.deepEqual(await readFile('publish/code-block-studio-examples.md'), await readFile('examples/code-block-studio.md'));
  assert.equal(info._publish_hash, `sha256:${hash}`);
  assert.equal(info.author, 'Leonard Powers');
  assert.equal(info.version, pkg.version);
  const { _publish_hash, _publish_commit, ...metadata } = info;
  assert.deepEqual(metadata, manifest);
  assert.deepEqual(JSON.parse(execFileSync('tar', ['-xOf', installer, 'manifest.json'], { encoding: 'utf8' })), manifest);
  const credits = execFileSync('tar', ['-xOf', installer, 'CREDITS.md'], { encoding: 'utf8' });
  assert.match(credits, /Concept and design: Leonard Powers/);
  assert.match(credits, /Coding and implementation: Ada \(OpenAI Codex\)/);
  assert.match(execFileSync('tar', ['-xOf', installer, 'LICENSE'], { encoding: 'utf8' }), /Copyright \(c\) 2026 Leonard Powers/);
  const installerFiles = execFileSync('tar', ['-tf', installer], { encoding: 'utf8' }).split('\n');
  for (const name of ['lua_fmt_bg.wasm', 'dart_fmt.wasm', 'rust_fmt.wasm', 'dockerfile.wasm', 'terraform.wasm',
    'vendor-licenses/SOURCE-NOTICES.txt', 'vendor-licenses/STYLUA-MPL-2.0.txt', 'vendor-licenses/rust/NOTICE.md',
    'vendor-licenses/FOLDHASH-LICENSE.txt', 'vendor-licenses/UNICODE-IDENT-LICENSE-UNICODE.txt']) assert.ok(installerFiles.includes(name), name);
  const notices = execFileSync('tar', ['-xOf', installer, 'BUNDLED-DEPENDENCY-LICENSES.txt'], { encoding: 'utf8' });
  for (const name of ['@dprint/terraform', '@dprint/dockerfile', '@wasm-fmt/lua_fmt', '@wasm-fmt/dart_fmt', '@scalar/rust-fmt', 'prettier-plugin-powershell']) assert.ok(notices.includes(name), name);
  const packed = Object.values(JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })))[0];
  const files = packed.files.map(file => file.path);
  const editorAsset = createRequire(import.meta.url)('../dist/editor.js').default().assets()[0];
  assert.equal(editorAsset.inline, true);
  assert.equal(editorAsset.mime, 'text/css');
  const editorCss = editorAsset.text;
  assert.doesNotMatch(editorCss, /url\((?!["']?data:)/);
  assert.ok(editorCss.includes('Code Block Studio Mono'));
  const editorScript = execFileSync('tar', ['-xOf', installer, 'editor.js'], { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });
  assert.equal(editorScript, await readFile('dist/editor.js', 'utf8'));
  assert.match(editorScript, /require\("@codemirror\/view"\)/);
  assert.ok(pkg.name.startsWith('joplin-plugin-'));
  assert.ok(pkg.keywords.includes('joplin-plugin'));
  for (const name of [`publish/${manifest.id}.jpl`, `publish/${manifest.id}.json`, 'publish/code-block-studio-examples.md', 'docs/MARKDOWN-EDITOR.md', 'docs/RELEASE-NOTES-1.8.4.md', 'CREDITS.md', 'LICENSE', 'README.md']) assert.ok(files.includes(name), name);
  assert.equal(files.some(name => /^(src|api|node_modules|archive|work|releases|\.git)\//.test(name)), false);
  for (const screenshot of manifest.screenshots) {
    assert.ok(files.includes(screenshot.src), screenshot.src);
    const png = await readFile(screenshot.src);
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.ok(png.readUInt32BE(16) >= 900);
    assert.ok(screenshot.label.length > 20);
  }
  for (const [size, filename] of Object.entries(manifest.icons)) {
    assert.ok(files.includes(filename), filename);
    const png = await readFile(filename);
    assert.equal(png.readUInt32BE(16), Number(size));
    assert.equal(png.readUInt32BE(20), Number(size));
  }
  const readme = await readFile('README.md', 'utf8');
  assert.doesNotMatch(readme, /192\.168\.\d+\.\d+|\/home\/[^/]+\/|ssh:\/\//);
});
