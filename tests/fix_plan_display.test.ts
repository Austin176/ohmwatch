// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeFixOperation, summarizeVerifyResult } from '../ui/src/lib/fixPlanDisplay.ts';

describe('fixPlanDisplay', () => {
  it('accurately formats all 4 Tier-1 FixOperation kinds', () => {
    const assign = describeFixOperation({
      id: 'op_1',
      kind: 'assign_designator',
      componentId: 'gge99',
      expectedBefore: '?',
      after: 'C2',
    });
    assert.equal(assign.targetBadge, 'C2');
    assert.match(assign.summary, /gge99/);
    assert.match(assign.summary, /C2/);

    const ep = describeFixOperation({
      id: 'op_2',
      kind: 'ground_exposed_pad',
      componentId: 'gge2',
      designator: 'U2',
      pinNumber: '9',
      pinName: 'EP',
      targetNet: 'GND',
    });
    assert.equal(ep.targetBadge, 'U2');
    assert.equal(ep.netBadge, 'GND');
    assert.match(ep.summary, /U2\.EP\(#9\)/);

    const passive = describeFixOperation({
      id: 'op_3',
      kind: 'attach_pin_passive',
      componentId: 'gge1',
      designator: 'U1',
      pinNumber: '44',
      pinName: 'BOOT0',
      targetRailNet: 'GND',
      newDesignator: 'R5',
      part: { value: '10kΩ', package: '0603', lcscId: 'C25804', ratedVoltage: '50V' },
      rationale: 'STM32 BOOT0 下拉',
    });
    assert.equal(passive.targetBadge, 'U1');
    assert.equal(passive.netBadge, 'GND');
    assert.match(passive.summary, /R5/);
    assert.match(passive.summary, /10kΩ/);
    assert.match(passive.summary, /C25804/);
    assert.match(passive.summary, /BOOT0/);

    const i2c = describeFixOperation({
      id: 'op_4',
      kind: 'add_i2c_pullup',
      targetNet: 'I2C_SCL',
      pullupRailNet: '3V3',
      newDesignator: 'R7',
      part: { value: '4.7kΩ', package: '0603', lcscId: 'C23162' },
      rationale: 'I2C 上拉',
    });
    assert.equal(i2c.targetBadge, 'R7');
    assert.equal(i2c.netBadge, '3V3');
    assert.match(i2c.summary, /I2C_SCL/);
    assert.match(i2c.summary, /4\.7kΩ/);
    assert.match(i2c.summary, /3V3/);
  });

  it('summarizes real backend VerifyResult arrays accurately', () => {
    const res = summarizeVerifyResult({
      status: 'PASS',
      resolved: ['fnd_1', 'fnd_2', 'fnd_3'],
      newFindings: [],
      regressions: [],
      limitations: ['note 1'],
      pcbSyncNote: '请同步更新 PCB',
    });
    assert.equal(res.passed, true);
    assert.equal(res.status, 'PASS');
    assert.equal(res.resolvedCount, 3);
    assert.equal(res.newCount, 0);
    assert.equal(res.regressionCount, 0);
    assert.deepEqual(res.regressions, []);
    assert.deepEqual(res.newFindings, []);
    assert.deepEqual(res.limitations, ['note 1']);
    assert.equal(res.pcbSyncNote, '请同步更新 PCB');

    const failRes = summarizeVerifyResult({
      status: 'FAIL',
      resolved: ['fnd_1'],
      newFindings: ['NEW-1'],
      regressions: ['REG-1'],
      limitations: [],
    });
    assert.equal(failRes.passed, false);
    assert.equal(failRes.status, 'FAIL');
    assert.deepEqual(failRes.regressions, ['REG-1']);
    assert.deepEqual(failRes.newFindings, ['NEW-1']);
  });
});
