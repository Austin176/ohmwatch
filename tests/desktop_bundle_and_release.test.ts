import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

const { prepareDesktopBundle } = await import(new URL('../ui/scripts/prepare-desktop-bundle.mjs', import.meta.url).href);
const { refreshReleaseMetadata } = await import(new URL('../scripts/export-release-artifacts.mjs', import.meta.url).href);
const source = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ohmwatch-bundle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('desktop rebuild removes foreign files and reproduces every resource digest', async t => {
  const desktopDir = temp(t);
  const root = join(desktopDir, 'resources');
  mkdirSync(join(root, 'runtime'), { recursive: true });
  writeFileSync(join(root, 'runtime', process.platform === 'win32' ? 'node' : 'node.exe'), 'foreign');
  writeFileSync(join(root, 'stale'), 'junk');
  const build = async () => {
    await prepareDesktopBundle({ desktopDir });
    const raw = readFileSync(join(root, 'bundle-manifest.json'), 'utf8');
    const { files, platform, arch, node } = JSON.parse(raw);
    assert.equal(platform, process.platform);
    assert.equal(arch, process.arch);
    assert.deepEqual(node, { version: process.version, arch, source: process.execPath });
    const paths = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(f => f.isFile() && f.name !== 'bundle-manifest.json')
      .map(f => join(f.parentPath, f.name).slice(root.length + 1).replaceAll('\\', '/')).sort();
    assert.ok(!paths.includes('stale'));
    assert.deepEqual(paths.filter(p => p.startsWith('runtime/')), [platform === 'win32' ? 'runtime/node.exe' : 'runtime/node']);
    assert.ok(paths.includes('server/ohmwatch-server.mjs') && paths.includes('server/simulationWorker.mjs'));
    assert.ok(paths.includes('viewer/easyeda-viewer.html') && paths.some(p => p.endsWith('Rev2.eprj3')));
    assert.deepEqual(files, paths.map(path => ({
      path, bytes: readFileSync(join(root, path)).length, sha256: sha(join(root, path)),
    })));
    return raw;
  };
  assert.equal(await build(), await build());
});

for (const key of ['viewer', 'tutorial', 'runtime', 'target']) {
  test(`desktop rejects missing or incompatible ${key} before bundling`, async t => {
    const desktopDir = temp(t);
    const missing = join(desktopDir, key);
    if (key === 'tutorial') mkdirSync(missing);
    await assert.rejects(prepareDesktopBundle({ desktopDir, [key]: missing }),
      key === 'target' ? /Incompatible desktop target/ : /Missing or empty desktop resource/);
    assert.deepEqual(readdirSync(join(desktopDir, 'resources/server')), []);
    assert.ok(!existsSync(join(desktopDir, 'resources/bundle-manifest.json')));
  });
}

test('release metadata tracks final bytes and inspected signatures after replacement', t => {
  const dir = temp(t);
  const win = join(dir, 'windows-x64');
  mkdirSync(win);
  const names = [`OhmWatch_${JSON.parse(source('package.json')).version}_x64_en-US.msi`, 'OhmWatch-Portable.zip'];
  for (const signed of [false, true]) {
    for (const name of names) writeFileSync(join(win, name), (signed ? 'signed-' : '') + name);
    refreshReleaseMetadata(win, (path: string) => {
      const valid = readFileSync(path, 'utf8').startsWith('signed-');
      return { signed: valid, status: valid ? 'Valid' : 'NotSigned', subject: valid ? 'test' : null };
    });
    const manifest = JSON.parse(readFileSync(join(win, 'release-manifest.json'), 'utf8'));
    const notes = readFileSync(join(dir, 'RELEASE_NOTES.md'), 'utf8');
    const checklist = readFileSync(join(win, 'AV_SUBMISSION_CHECKLIST.md'), 'utf8');
    assert.equal(manifest.signed, signed);
    assert.equal(manifest.signing, signed ? 'Signed (Authenticode verified)' : 'Unsigned community build');
    assert.ok(notes.includes(manifest.signing));
    assert.equal(manifest.artifacts.length, names.length);
    const sums = names.map((file, i) => {
      const path = join(win, file);
      const hash = sha(path).toUpperCase();
      const entry = manifest.artifacts[i];
      assert.equal(entry.file, file);
      assert.equal(entry.sha256, hash);
      assert.equal(entry.bytes, readFileSync(path).length);
      assert.equal(entry.signed, signed);
      for (const doc of [notes, checklist]) {
        assert.ok(doc.split('\n').some(line => line.includes(file) && line.includes(hash) && line.includes('signed=`' + signed + '`')));
      }
      return hash + '  ' + file + '\n';
    });
    assert.equal(readFileSync(join(win, 'SHA256SUMS.txt'), 'utf8'), sums.join(''));
  }
});

test('release builds Vite once via Tauri and refreshes all metadata after SignPath', () => {
  const workflow = source('.github/workflows/release-windows.yml');
  assert.doesNotMatch(workflow, /vite build|npm.*run build\b/);
  assert.equal(JSON.parse(source('ui/src-tauri/tauri.conf.json')).build.beforeBuildCommand, 'npm run build:desktop-assets');
  assert.equal(JSON.parse(source('ui/package.json')).scripts['build:desktop-assets'], 'vite build && node scripts/prepare-desktop-bundle.mjs');
  assert.match(workflow, /steps\.signpath\.outcome == 'success'[\s\S]*Copy-Item[\s\S]*node scripts\/export-release-artifacts\.mjs --refresh-metadata\s+- name: Upload final/);
  assert.doesNotMatch(workflow, /Get-FileHash/);
  assert.match(source('.github/workflows/ci.yml'), /npm run typecheck --prefix ui/);
  assert.ok(JSON.parse(source('ui/tsconfig.json')).include.includes('scripts'));
});
