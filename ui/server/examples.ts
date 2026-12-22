import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExampleItem } from '../src/types/workbench.ts';
import { existingPathWithin } from './requestGuard.ts';

export function listProjectExamples(root: string): ExampleItem[] {
  const items: ExampleItem[] = [];
  const base = join(root, 'showcase', 'stm32f103-minidev');
  const directory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  if (directory(base) && existingPathWithin(base, root)) {
    for (const suffix of ['', '_v2']) {
      for (const rev of [1, 2]) {
        const path = join(base, `rev${rev}${suffix}`);
        if (!directory(path)) continue;
        const buggy = rev === 1;
        const pair = join(base, `rev${buggy ? 2 : 1}${suffix}`);
        const gerber = join(base, 'gerber', `STM32F103_MiniDev_Rev${rev}_Gerber.zip`);
        // Keep the original drawing selectable when both project generations exist.
        const versions = !suffix && directory(path + '_v2') ? ['', '_v2'] : ['_v2', ''];
        const schematicPath = versions.map(version =>
          join(base, 'images' + version, `${buggy ? '01' : '05'}_rev${rev}${version}_schematic.png`)
        ).find(file => directory(dirname(file)) && existingPathWithin(file, base) && lstatSync(file).isFile());
        items.push({
          label: `tutorial/STM32F103-MiniDev-Rev${rev}${suffix}`,
          path, group: 'tutorial', schematicPath,
          title: `STM32F103 MiniDev · 教学样板（${buggy ? '故障版 Rev1' : '修复成品 Rev2'}）${suffix ? ' v2' : ''}`,
          description: buggy
            ? '含 SCH + PCB + Gerber 全流程，预置真实电气/规格书/PCB 缺陷，支持定位、查看改法、隔离自动修复与切换 Rev2 对照'
            : '按 OhmWatch 报告逐条完成修复后的完整 2 层板，含 SCH + PCB + Gerber，用于前后对照验收',
          role: buggy ? 'tutorial-buggy' : 'tutorial-fixed',
          pairId: 'stm32f103-minidev' + suffix,
          ...(directory(pair) ? (buggy ? { pairedFixedPath: pair } : { pairedBuggyPath: pair }) : {}),
          ...(existsSync(gerber) ? { gerberPath: gerber } : {}),
          ...(buggy && !suffix ? { recommended: true } : {}),
        });
      }
    }
  }

  // 2. Compact deterministic benchmark fixtures (kept untouched for automated regression tests)
  const examplesDir = join(root, 'examples');
  if (existsSync(examplesDir)) {
    for (const entry of readdirSync(examplesDir)) {
      const full = join(examplesDir, entry);
      if (lstatSync(full).isDirectory()) {
        items.push({
          label: `examples/${entry}`,
          path: full,
          group: 'examples',
          role: 'benchmark',
        });
      }
    }
  }
  return items;
}
