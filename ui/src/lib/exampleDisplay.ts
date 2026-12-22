import type { ExampleItem } from '../types/workbench.ts';

type Translate = (zh: string, en: string) => string;

export function exampleCategory(ex: ExampleItem, t: Translate) {
  return ex.group === 'tutorial'
    ? t('教学示范样板', 'Tutorial board')
    : t('仅回归测试夹具 · 极简电路', 'Regression only · Minimal circuit fixture');
}

export function exampleTitle(ex: ExampleItem, t: Translate) {
  if (ex.role === 'tutorial-buggy' || ex.role === 'tutorial-fixed') {
    const version = ex.label.endsWith('_v2') ? ' v2' : '';
    const revision = ex.role === 'tutorial-buggy'
      ? t('Rev1 故障教学版', 'Rev1 with faults')
      : t('Rev2 修复对照版', 'Rev2 fixed reference');
    return 'STM32F103 MiniDev · ' + revision + version;
  }
  switch (ex.label) {
    case 'examples/case1-555-charger': return t('Case 1 · 555 + TP4056 充电器', 'Case 1 · 555 + TP4056 charger');
    case 'examples/case2-mcu-board': return t('Case 2 · STM32 MCU 板', 'Case 2 · STM32 MCU board');
    case 'examples/case3-buck-power': return t('Case 3 · Buck/LDO 电源', 'Case 3 · Buck/LDO power');
    default: return ex.title ?? ex.label;
  }
}
