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
  for (const [dir, role, title, zhTitle] of [
    [join(tutorial, 'rev1'), 'tutorial-buggy', 'STM32F103 MiniDev · Rev1 with faults', 'STM32F103 MiniDev · Rev1 故障教学版'],
    [join(tutorial, 'rev2'), 'tutorial-fixed', 'STM32F103 MiniDev · Rev2 fixed reference', 'STM32F103 MiniDev · Rev2 修复对照版'],
    ['examples/case1-555-charger', 'benchmark', 'Case 1 · 555 + TP4056 charger', 'Case 1 · 555 + TP4056 充电器'],
    ['examples/case2-mcu-board', 'benchmark', 'Case 2 · STM32 MCU board', 'Case 2 · STM32 MCU 板'],
    ['examples/case3-buck-power', 'benchmark', 'Case 3 · Buck/LDO power', 'Case 3 · Buck/LDO 电源'],
  ]) {
    const item = items.find(ex => ex.path === resolve(dir));
    assert.ok(item);
    assert.equal(item.role, role);
    assert.equal(exampleTitle(item, (_, en) => en), title);
    assert.equal(exampleTitle(item, zh => zh), zhTitle);
    assert.equal(exampleCategory(item, zh => zh), role === 'benchmark' ? '仅回归测试夹具 · 极简电路' : '教学示范样板');
  }
});

test('development and bundled tutorials prefer v2 PNGs with per-revision fallback', t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-examples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, tutorial);
  const bundle = join(root, 'resources');
  for (const dir of ['rev1', 'rev2', 'images', 'images_v2']) mkdirSync(join(base, dir), { recursive: true });
  for (const file of ['images/01_rev1_schematic.png', 'images/05_rev2_schematic.png',
    'images_v2/01_rev1_v2_schematic.png', 'images_v2/private.txt']) writeFileSync(join(base, file), file);
  copyTutorial(base, join(bundle, tutorial));
  for (const dir of [root, bundle]) {
    assert.deepEqual(listProjectExamples(dir).map(ex => ex.schematicPath), [
      join(dir, tutorial, 'images_v2/01_rev1_v2_schematic.png'),
      join(dir, tutorial, 'images/05_rev2_schematic.png'),
    ]);
  }
  assert.ok(!existsSync(join(bundle, tutorial, 'images_v2/private.txt')));
  for (const dir of ['rev1_v2', 'rev2_v2']) mkdirSync(join(base, dir));
  writeFileSync(join(base, 'images_v2/05_rev2_v2_schematic.png'), 'fixed');
  copyTutorial(base, join(bundle, tutorial));
  for (const dir of [root, bundle]) {
    const items = listProjectExamples(dir);
    assert.deepEqual(items.map(ex => basename(ex.path)), ['rev1', 'rev2', 'rev1_v2', 'rev2_v2']);
    assert.equal(items[2].pairedFixedPath, items[3].path);
    assert.equal(items[3].pairedBuggyPath, items[2].path);
    assert.deepEqual(items.map(ex => basename(ex.schematicPath!)), [
      '01_rev1_schematic.png', '05_rev2_schematic.png', '01_rev1_v2_schematic.png', '05_rev2_v2_schematic.png',
    ]);
  }
});
