// SPDX-License-Identifier: AGPL-3.0-only
// Run node ui/check-frontend-bundle.mjs <dist> after a production build.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

assert.ok(process.argv[2], 'Pass the production dist directory');
const dist = resolve(process.argv[2]);
const root = fileURLToPath(new URL('.', import.meta.url));
// Recreate Rollup metadata in memory and verify it describes the actual files.
const { output } = await build({ root, logLevel: 'error', build: { write: false, outDir: dist } });
const files = new Map(output.map((file) => [file.fileName, file]));
const html = readFileSync(resolve(dist, 'index.html'), 'utf8');
assert.equal(html, files.get('index.html').source);
const direct = [];
for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
  if (tag.startsWith('<link') && !/rel=["'](?:stylesheet|modulepreload)["']/.test(tag)) continue;
  const url = tag.match(/(?:src|href)=["']([^"']+)["']/)?.[1];
  if (!url) continue;
  assert.match(url, /^\/?assets\//);
  direct.push(url.replace(/^\//, ''));
}
assert.ok(direct.some((name) => name.endsWith('.js')));
assert.ok(direct.some((name) => name.endsWith('.css')));

const initial = new Set();
function visit(name) {
  if (initial.has(name)) return;
  initial.add(name);
  const file = files.get(name);
  assert.ok(file, name);
  if (file.type === 'chunk') {
    file.imports.forEach(visit);
    file.viteMetadata.importedCss.forEach(visit);
  }
}
direct.forEach(visit);

const deferred = new Map([
  ['AI SDK', /\/node_modules\/(?:ai|@ai-sdk|@assistant-ui)\//],
  ['AssistantPanel', /\/AssistantPanel\.tsx$/],
  ['HTML renderer', /\/report\/interactiveHtml\.ts$/],
  ['local HTML adapter', /\/localHtmlReport\.ts$/],
  ['PowerOnLabView', /\/PowerOnLabView\.tsx$/],
  ['FindingsView', /\/FindingsView\.tsx$/],
]);
const found = new Set();
let bytes = 0;
let gzip = 0;
for (const file of output) {
  const name = file.fileName;
  if (file.type === 'chunk') {
    for (const target of [...file.imports, ...file.dynamicImports]) {
      assert.ok(files.has(target) && target.startsWith('assets/'), name + ' references ' + target);
    }
    for (const [label, pattern] of deferred) {
      if (file.moduleIds.some((id) => pattern.test(id))) {
        assert.ok(!initial.has(name), label + ' in ' + name);
        found.add(label);
      }
    }
  }
  if (file.type !== 'chunk' && !initial.has(name)) continue;
  const data = readFileSync(resolve(dist, name));
  assert.ok(data.equals(Buffer.from(file.type === 'chunk' ? file.code : file.source)), 'Stale build: ' + name);
  if (initial.has(name)) {
    bytes += data.length;
    gzip += gzipSync(data).length;
  }
}
assert.deepEqual(found, new Set(deferred.keys()));
console.log(JSON.stringify({ direct, initial: [...initial], deferred: [...found], bytes, gzip }, null, 2));
assert.ok(bytes <= 1_350_000 && gzip <= 460_000, 'Initial JS/CSS budget exceeded');
