import test from 'node:test';
import assert from 'node:assert/strict';
import { runDeterministicAudit } from '../src/analyzer/rules.ts';

test('detects unconnected Type-C CC pins and capacitor derating hazard', () => {
  const findings = runDeterministicAudit({
    projectName: 'Case1_555_Breathing_LED',
    components: [
      {
        designator: 'USBC1',
        name: 'TYPE-C-31-M-12',
        pins: [
          { number: 'A5', name: 'CC1', net: '' },
          { number: 'B5', name: 'CC2', net: '' },
        ],
      },
      {
        designator: 'C1',
        name: '10uF 6.3V 0603',
        pins: [{ number: '1', name: '1', net: 'VBUS_5V' }],
      },
    ],
    nets: [{ name: 'VBUS_5V', pins: ['C1.1'] }],
  });

  const ids = findings.map((f) => f.ruleId);
  assert.ok(ids.includes('PROTO-USBC-CC-PULLDOWN'));
  assert.ok(ids.includes('DERATE-CAP-VOLTAGE'));
});
