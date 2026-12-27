import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import test from 'node:test';
import { transformSync } from 'esbuild';

// Render the same TSX and locale provider used by the UI without a browser or network.
const ui = createRequire(new URL('../ui/package.json', import.meta.url));
const { createElement } = ui('react');
const { renderToStaticMarkup } = ui('react-dom/server');
const hooks = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const { code } = transformSync(readFileSync(new URL(url)), { loader: 'tsx', jsx: 'automatic', format: 'esm' });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
const { I18nProvider, localizeFindingDisplay } = ui('./src/lib/i18n.tsx');
const { TutorialFlowBanner } = ui('./src/components/workspace/TutorialFlowBanner.tsx');
const { DashboardView } = ui('./src/components/workspace/DashboardView.tsx');
hooks.deregister();

function render(locale: string, child: unknown): string {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { search: '?lang=' + locale } } });
  try {
    return renderToStaticMarkup(createElement(I18nProvider, null, child)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

test('tutorial renders both languages and switches comparison labels with locale', () => {
  const props = { activeExample: { role: 'tutorial-buggy' }, currentFindings: [], pairedFixedExample: {} };
  const banner = createElement(TutorialFlowBanner, props);
  assert.match(render('zh', banner), /教学样板.*查错与定位.*自动修复.*Rev2/);
  assert.match(render('en', banner), /Walkthrough.*Locate findings.*Auto-fix.*Compare with Rev2/);
  const comparison = { mode: 'reference', baselineLabel: '故障版 Rev1', targetLabel: 'Rev2 完整人工修订对照版', baselineFindings: [] };
  assert.doesNotMatch(render('en', createElement(TutorialFlowBanner, { ...props, comparison })), /[一-鿿]/);
});

test('dashboard renders localized issues and counts N/A separately from UNKNOWN and PASS', () => {
  const findings = ['PASS', 'RISK', 'FAIL', 'UNKNOWN', 'NOT_APPLICABLE', 'N/A'].map((conclusion, i) => ({
    conclusion, title: '样板问题', ruleId: i ? 'ELEC-LED-CURRENT-LIMIT' : 'DS-LDO-INPUT-CAP-INSUFFICIENT',
    severity: 'high', designators: [], nets: [],
  }));
  const view = createElement(DashboardView, {
    scan: { findings, sourceHash: 'demo', createdAt: 0 }, projectPath: 'demo', recentProjects: [], examples: [], runs: [],
  });
  const en = render('en', view);
  assert.match(en, /PASS Verified pass .*? 1 RISK Review risk .*? 1 FAIL Confirmed fail .*? 1 UNKNOWN Unverified \/ gap .*? 1 N\/A Excluded from passes 2/);
  assert.match(en, /Insufficient LDO input capacitance/);
  assert.match(en, /current-limiting resistor/);
  assert.doesNotMatch(en, /[一-鿿]/);
  assert.match(render('zh', view), /不适用.*样板问题/);
});

test('unknown rules retain their original evidence and title', () => {
  const finding = { ruleId: 'CUSTOM', title: 'Custom check', evidence: 'A1', suggestion: 'Review A1' };
  const { ruleId, ...display } = finding;
  assert.deepEqual(localizeFindingDisplay({ ...display, ruleId }, 'en'), display);
});
