import type { ExampleItem } from '../types/workbench.ts';

type Translate = (zh: string, en: string) => string;

export function exampleCategory(ex: ExampleItem, t: Translate) {
  return ex.group === 'tutorial'
    ? t('教学示范样板', 'Tutorial board')
    : t('仅回归测试夹具 · 极简电路', 'Regression only · Minimal circuit fixture');
}

export function exampleTitle(ex: ExampleItem, t: Translate) {
  if (ex.role === 'tutorial-buggy' || ex.role === 'tutorial-fixed') {
    const revision = ex.role === 'tutorial-buggy'
      ? t('Rev1 故障教学版', 'Rev1 with faults')
      : t('Rev2 修复对照版', 'Rev2 fixed reference');
    return 'STM32F103 MiniDev · ' + revision;
  }
  return ex.title ?? ex.label;
}
