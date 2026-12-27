import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { plainFinding, plainStatus, plainTerm, readPlainMode, savePlainMode } from '../ui/src/lib/plainLanguage.ts';

for (const locale of ['zh', 'en'] as const) {
  test('status guidance preserves uncertainty in ' + locale, () => {
    for (const status of ['PASS', 'FAIL', 'RISK', 'UNKNOWN', 'INCOMPLETE'] as const) {
      const { why, next } = plainStatus(status, locale);
      assert.ok(why && next);
      if (status === 'UNKNOWN' || status === 'INCOMPLETE') {
        assert.doesNotMatch(why + next, /已通过|安全|无问题|没问题|通过检查|\b(pass(ed)?|safe)\b|no (issues|problems)/i);
        assert.match(why, /不足|不完整|too little|only part/i);
      }
    }
    assert.match(plainStatus('PASS', locale).why, /覆盖|checks/);
  });

  test('offline advice is specific and actionable in ' + locale, () => {
    for (const [ruleId, pattern] of [
      ['GBR-NET-OPEN', /过孔|via/i],
      ['ELEC-LED-CURRENT-LIMIT', /电阻|resistor/i],
      ['DS-LDO-THERMAL-DISSIPATION', /功率|multiply/i],
      ['DS-LDO-DROPOUT', /压差|dropout/i],
      ['ELEC-IC-DECOUPLING-MISSING', /电容|capacit/i],
      ['PROTO-I2C-MISSING-PULLUP', /上拉|pull-up/i],
      ['ELEC-POWER-VOLTAGE-RANGE', /供电|supply/i],
      ['SYNC-PCB-GBR-DRILLS', /钻孔|drill/i],
      ['GBR-COPPER-CLEARANCE', /间距|spacing/i],
    ] as const) {
      const advice = plainFinding({ ruleId, title: '' }, 'RISK', locale);
      assert.ok(advice.why);
      assert.match(advice.next, pattern);
    }
    const via = plainFinding({ ruleId: 'GBR-NET-OPEN', title: '网络开路', evidence: '换层断点缺少金属化孔' }, 'FAIL', locale);
    assert.match(via.next, /补过孔|add a via/i);
    const rail = plainFinding({ ruleId: 'ELEC-POWER-VOLTAGE-RANGE', title: 'U1 的供电电压未知', nets: ['VCC'] }, 'UNKNOWN', locale);
    assert.match(rail.why, /3\.3V.*5V/);
    assert.match(rail.next, /\+5V.*\+3V3/);
    assert.deepEqual(plainFinding({ ruleId: 'OTHER', title: 'VCC' }, 'UNKNOWN', locale), plainStatus('UNKNOWN', locale));
    assert.deepEqual(plainFinding({ ruleId: 'GBR-NET-OPEN', title: '' }, 'PASS', locale), plainStatus('PASS', locale));
  });

  test('glossary covers the workflow in ' + locale, () => {
    for (const key of ['SCH','PCB','CAM','Gerber','PDN','SPICE','preflight','poweron','Via','Net','Designator','Decoupling'] as const) {
      assert.match(plainTerm(key, locale), locale === 'zh' ? /[\u4e00-\u9fff]/ : /[a-z]/);
    }
  });
}

test('mode defaults on, persists and tolerates blocked storage', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (key: string) => store.get(key),
      setItem: (key: string, value: string) => store.set(key, value),
    } });
    assert.equal(readPlainMode(), true);
    savePlainMode(false);
    assert.equal(readPlainMode(), false);
    savePlainMode(true);
    assert.equal(readPlainMode(), true);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('blocked'); } });
    assert.equal(readPlainMode(), true);
    assert.doesNotThrow(() => savePlainMode(false));
  } finally {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('accessible mode, empty-state sample, evidence and scan binding remain connected', () => {
  const source = (name: string) => readFileSync('ui/src/' + name + '.tsx', 'utf8');
  const app = source('App');
  const dashboard = source('components/workspace/DashboardView');
  assert.match(app, /<button\s+type="button"\s+aria-label=\{t\('通俗说明', 'Plain language'\)\}\s+aria-pressed=\{plain\}/);
  assert.match(app, /<DashboardView\s+onTryDemo=\{handleTryDemo\}/);
  assert.match(app, /const handleTryDemo[\s\S]*?runScan\(preferred\.path\)/);
  assert.match(dashboard, /if \(!scan\)[\s\S]*?plain && !scanning[\s\S]*?onClick=\{onTryDemo\}[\s\S]*?一键试玩内置样板/);
  assert.match(app, /liveLocate\([^\n]*'designator', scan, finding\)/);
  assert.match(app, /navigator\.clipboard\?\.writeText\(text\)/);
  assert.match(app, /resolveBoundPreflight\(\{ scan, projectPath, scannedPath, scanError \}\)/);
  assert.match(source('components/FindingsView'), /<PlainAdvice finding=\{f\}/);
  assert.match(source('components/workspace/FindingEvidenceDrawer'), /<PlainAdvice finding=\{finding\}/);
});
