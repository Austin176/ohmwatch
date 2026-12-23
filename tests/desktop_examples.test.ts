import { camBounds, camLayers, drawCamLayer } from '../ui/src/lib/gerberCanvas.ts';
import { createStandaloneGerberSnapshot, importGerberPackage } from '../src/gerber/gerberImporter.ts';
import { runGerberRules } from '../src/analyzer/gerberRules.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test } from 'node:test';
import { copyTutorial } from '../ui/scripts/copyTutorial.ts';
import { listProjectExamples } from '../ui/server/examples.ts';
import { exampleCategory, exampleTitle } from '../ui/src/lib/exampleDisplay.ts';

const tutorial = join('showcase', 'stm32f103-minidev');

test('board titles follow project identity and role even in reverse order', () => {
  const items = listProjectExamples(resolve('.')).reverse();
  assert.equal(items.length, 2);
  for (const [dir, role, title, zhTitle] of [
    [join(tutorial, 'rev1'), 'tutorial-buggy', 'STM32F103 MiniDev · Rev1 with faults', 'STM32F103 MiniDev · Rev1 故障教学版'],
    [join(tutorial, 'rev2'), 'tutorial-fixed', 'STM32F103 MiniDev · Rev2 fixed reference', 'STM32F103 MiniDev · Rev2 修复对照版'],
  ]) {
    const item = items.find(ex => ex.path === resolve(dir));
    assert.ok(item);
    assert.equal(item.role, role);
    assert.equal(exampleTitle(item, (_, en) => en), title);
    assert.equal(exampleTitle(item, zh => zh), zhTitle);
    assert.equal(exampleCategory(item, zh => zh), '教学示范样板');
  }
});

test('development and bundled tutorials expose only the canonical pair and recommend Rev1', t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-examples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, tutorial);
  const bundle = join(root, 'resources');
  for (const dir of ['rev1', 'rev2', 'images', 'rev1_v2', 'rev2_v2', 'images_v2']) mkdirSync(join(base, dir), { recursive: true });
  for (const file of ['images/01_rev1_schematic.png', 'images/05_rev2_schematic.png',
    'images_v2/01_rev1_v2_schematic.png', 'images/private.txt']) writeFileSync(join(base, file), file);
  copyTutorial(base, join(bundle, tutorial));
  for (const dir of [root, bundle]) {
    const items = listProjectExamples(dir);
    assert.deepEqual(items.map(ex => basename(ex.path)), ['rev1', 'rev2']);
    assert.deepEqual(items.filter(ex => ex.recommended).map(ex => ex.path), [items[0].path]);
    assert.equal(items[0].pairedFixedPath, items[1].path);
    assert.equal(items[1].pairedBuggyPath, items[0].path);
    assert.deepEqual(items.map(ex => ex.schematicPath), [
      join(dir, tutorial, 'images/01_rev1_schematic.png'),
      join(dir, tutorial, 'images/05_rev2_schematic.png'),
    ]);
  }
  for (const path of ['images/private.txt', 'images_v2', 'rev1_v2', 'rev2_v2']) {
    assert.ok(!existsSync(join(bundle, tutorial, path)));
  }
});

test('both packaged CAM archives fit the profile and draw finite mm geometry including drills', () => {
  for (const item of listProjectExamples(resolve('.'))) {
    assert.ok(item.gerberPath);
    const pkg = importGerberPackage(item.gerberPath);
    const layers = camLayers(pkg.files);
    const bounds = camBounds(layers);
    assert.ok(bounds && bounds.maxX - bounds.minX < 56 && bounds.maxX - bounds.minX > 54);
    assert.ok(layers.every(file => file.gerber || file.excellon));
    const drills = layers.filter(file => file.excellon);
    assert.ok(camBounds(drills));
    const calls = new Set<string>();
    const ctx = new Proxy({}, {
      get: (_, method) => (...args: unknown[]) => {
        calls.add(String(method));
        for (const arg of args) if (typeof arg === 'number') assert.ok(Number.isFinite(arg));
      },
    }) as CanvasRenderingContext2D;
    for (const layer of layers) drawCamLayer(ctx, layer, x => x * 10, y => 400 - y * 10, 10);
    for (const op of ['closePath', 'lineTo', 'stroke', 'roundRect', 'arc']) assert.ok(calls.has(op), op);
    const { snapshot } = createStandaloneGerberSnapshot(item.gerberPath, { fabProfileId: 'jlcpcb-fr4' });
    const gbr = runGerberRules(snapshot, { fabProfileId: 'jlcpcb-fr4' });
    assert.ok(gbr.findings.length > 0);
    for (const f of gbr.findings) {
      assert.ok(f.gerberLayers && f.gerberLayers.length > 0, `missing gerberLayers on ${f.ruleId}: ${f.title}`);
      assert.ok(f.pcbRegion && typeof f.pcbRegion === 'object' && Number.isFinite(f.pcbRegion.x) && Number.isFinite(f.pcbRegion.y),
        `missing pcbRegion coord on ${f.ruleId}: ${f.title}`);
    }
  }
});
