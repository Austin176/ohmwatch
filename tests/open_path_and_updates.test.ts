// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import test from 'node:test';
import {
  buildDefaultAppOpenCommand,
  buildFileManagerOpenCommand,
  compareSemver,
  isSafeLocalWritePath,
  parseSha256Sums,
  safePublicHttpsOpenCommand,
} from '../ui/server/requestGuard.ts';

test('buildFileManagerOpenCommand handles Windows spaces, Chinese names, and verbatim prefixes', () => {
  const fileCmd = buildFileManagerOpenCommand(
    '\\\\?\\C:\\Users\\张三\\My Exports\\rev1_fixed.epro2',
    true,
    'win32',
  );
  assert.ok(fileCmd);
  assert.equal(fileCmd.executable, 'explorer.exe');
  assert.equal(fileCmd.windowsVerbatimArguments, true);
  assert.deepEqual(fileCmd.args, [`/select,"${win32.resolve('C:\\Users\\张三\\My Exports\\rev1_fixed.epro2')}"`]);

  const dirCmd = buildFileManagerOpenCommand('C:\\Users\\张三\\My Exports', false, 'win32');
  assert.ok(dirCmd);
  assert.deepEqual(dirCmd.args, [`"${win32.resolve('C:\\Users\\张三\\My Exports')}"`]);
  assert.equal(dirCmd.windowsVerbatimArguments, true);

  assert.deepEqual(buildFileManagerOpenCommand('/tmp/a b/file.epro2', true, 'darwin'), {
    executable: 'open',
    args: ['-R', resolve('/tmp/a b/file.epro2')],
  });
  assert.deepEqual(buildFileManagerOpenCommand('/tmp/a b/file.epro2', true, 'linux'), {
    executable: 'xdg-open',
    args: [resolve('/tmp/a b')],
  });
});

test('buildFileManagerOpenCommand and buildDefaultAppOpenCommand reject unsafe inputs', () => {
  for (const bad of ['', '   ', '\\\\server\\share\\file.epro2', 'C:\\a\0b.epro2', 'C:\\a"b.epro2', 'C:\\a\nb.epro2']) {
    assert.equal(buildFileManagerOpenCommand(bad, true, 'win32'), null, `should reject ${JSON.stringify(bad)}`);
    assert.equal(buildDefaultAppOpenCommand(bad, 'win32'), null, `should reject ${JSON.stringify(bad)}`);
  }
});

test('safePublicHttpsOpenCommand allows public https and blocks local/private/unsafe URLs', () => {
  assert.deepEqual(safePublicHttpsOpenCommand('https://github.com/Austin176/ohmwatch', 'win32'), {
    executable: 'explorer.exe',
    args: ['https://github.com/Austin176/ohmwatch'],
  });
  assert.deepEqual(safePublicHttpsOpenCommand('https://datasheet.lcsc.com/lcsc/abc.pdf', 'win32'), {
    executable: 'explorer.exe',
    args: ['https://datasheet.lcsc.com/lcsc/abc.pdf'],
  });
  for (const bad of [
    'http://example.com/a.pdf',
    'file:///C:/Windows/System32/cmd.exe',
    'javascript:alert(1)',
    'https://localhost/a',
    'https://sub.localhost/a',
    'https://127.0.0.1/a',
    'https://10.0.0.1/a',
    'https://192.168.1.1/a',
    'https://172.16.5.4/a',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/a',
    'https://user:pass@example.com/a',
    'https://example.com:8443/a',
  ]) {
    assert.equal(safePublicHttpsOpenCommand(bad, 'win32'), null, `should reject ${bad}`);
  }
});

test('isSafeLocalWritePath enforces absolute path, allowed extension, and existing parent dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-write-check-'));
  try {
    const okPath = join(dir, 'fixed-board.epro2');
    const res = isSafeLocalWritePath(okPath, ['.epro2']);
    assert.equal(res.ok, true);

    assert.equal(isSafeLocalWritePath('relative/out.epro2', ['.epro2']).ok, false);
    assert.equal(isSafeLocalWritePath(join(dir, 'bad.exe'), ['.epro2']).ok, false);
    assert.equal(isSafeLocalWritePath(join(dir, 'missing-dir', 'out.epro2'), ['.epro2']).ok, false);

    writeFileSync(okPath, 'existing');
    assert.equal(isSafeLocalWritePath(okPath, ['.epro2']).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compareSemver and parseSha256Sums behave accurately', () => {
  assert.ok(compareSemver('v1.0.1', '1.0.0') > 0);
  assert.ok(compareSemver('1.10.0', '1.2.9') > 0);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.ok(compareSemver('0.9.9', '1.0.0') < 0);

  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const map = parseSha256Sums(`${hashA}  OhmWatch_1.0.1_x64_en-US.msi\n${hashB} *OhmWatch-Portable.zip\n# comment\ninvalid`);
  assert.equal(map.get('ohmwatch_1.0.1_x64_en-us.msi'), hashA);
  assert.equal(map.get('ohmwatch-portable.zip'), 'b'.repeat(64));
  assert.equal(map.size, 2);
});

import { mkdirSync } from 'node:fs';
import { executeVerify } from '../src/application/verify.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { computePlanHash, WorkflowStore, type FixPlan, type ScanRecord } from '../src/security/approval.ts';
import { computeDirectoryHash } from '../src/security/integrity.ts';

function makeCrossEngineSnapshot(opts: {
  netlistSource: ProjectSnapshot['netlistSource'];
  headerPart: string;
  pcbDrcState: ProjectSnapshot['pcbDrcState'];
  withAddedRes: boolean;
}): ProjectSnapshot {
  const components: ProjectSnapshot['components'] = [
    {
      uniqueId: 'gge1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      footprint: 'LQFP-48',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '44', name: 'BOOT0', net: opts.withAddedRes ? 'FIX_U1_BOOT0' : '' },
      ],
    },
    {
      uniqueId: 'gge2',
      designator: 'J1',
      partNumber: opts.headerPart,
      displayName: opts.headerPart,
      footprint: '插件',
      pins: [
        { number: '1', name: '1', net: '3V3' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ];
  if (opts.withAddedRes) {
    components.push({
      uniqueId: 'gge3',
      designator: 'R1',
      partNumber: '0603WAF1002T5E',
      displayName: '10kΩ',
      footprint: 'R0603',
      pins: [
        { number: '1', name: '1', net: 'FIX_U1_BOOT0' },
        { number: '2', name: '2', net: 'GND' },
      ],
    });
  }
  return {
    projectName: 'cross-engine-test',
    capturedAt: new Date().toISOString(),
    netlistSource: opts.netlistSource,
    schDocumentState: 'available',
    components,
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcDegraded: false,
    schDrcItems: [],
    pcbDrcState: opts.pcbDrcState,
    pcbDrcItems: [],
    pcbComponents: [
      { designator: 'U1', footprint: 'LQFP-48', xMil: 0, yMil: 0, rotationDeg: 0, layer: 1, mirrored: false },
      { designator: 'J1', footprint: '插件', xMil: 100, yMil: 0, rotationDeg: 0, layer: 1, mirrored: false },
    ],
    coverage: { boardsTotal: 1, boardsScanned: 1, pagesTotal: 1, pagesScanned: 1 },
  };
}

test('executeVerify allows cross-engine part alias + unchanged epcb2 + approved new sync notice, while same-engine mutation still fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-verify-cross-'));
  try {
    const srcDir = join(root, 'src');
    const repDir = join(root, 'rep');
    const stateDir = join(root, 'state');
    for (const d of [srcDir, repDir]) {
      mkdirSync(join(d, 'pcb'), { recursive: true });
      writeFileSync(join(d, 'demo.eprj3'), '{"name":"demo"}');
      writeFileSync(join(d, 'pcb', 'pcb1.epcb2'), 'UNCHANGED_PCB_BYTES');
    }
    const sourceHash = computeDirectoryHash(srcDir);
    const store = new WorkflowStore(stateDir);
    const beforeOffline: ScanRecord = {
      scanId: 'scan_before_offline',
      projectId: 'src',
      projectPath: srcDir,
      sourceHash,
      createdAt: new Date().toISOString(),
      edaExecuted: true,
      snapshot: makeCrossEngineSnapshot({
        netlistSource: 'epro2_schema',
        headerPart: 'PZ254V-11-04P',
        pcbDrcState: 'skipped',
        withAddedRes: false,
      }),
      findings: [],
    };
    const planBody = {
      schemaVersion: 1 as const,
      planId: 'plan_cross',
      projectId: 'src',
      projectPath: srcDir,
      sourceHash,
      baselineScanId: beforeOffline.scanId,
      operations: [
        {
          id: 'op_1',
          kind: 'attach_pin_passive' as const,
          componentId: 'gge1',
          designator: 'U1',
          pinNumber: '44',
          pinName: 'BOOT0',
          fallbackNetName: 'FIX_U1_BOOT0',
          targetRailNet: 'GND',
          passiveRole: 'res_10k' as const,
          newDesignator: 'R1',
          part: {
            role: 'res_10k' as const,
            value: '10kΩ',
            package: '0603' as const,
            lcscId: 'C25804',
            partNumber: '0603WAF1002T5E',
            ratedVoltage: '50V',
            specSummary: '10kΩ ±1% 0603',
            designatorPrefix: 'R' as const,
          },
          placementMode: 'hybrid' as const,
          findingId: 'fnd_boot0',
          rationale: 'test',
        },
      ],
      manualSuggestions: [],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      policyVersion: 'v0.7.0-tier1-schematic-safe',
    };
    const plan: FixPlan = { ...planBody, planHash: computePlanHash(planBody) };
    store.saveScan(beforeOffline);
    store.savePlan(plan);

    const crossRes = await executeVerify({
      plan,
      beforeScan: beforeOffline,
      repairedProjectDir: repDir,
      store,
      snapshotProvider: async () =>
        makeCrossEngineSnapshot({
          netlistSource: 'jlceda_netlist_v2',
          headerPart: 'HDR-M_2.54_1x4P',
          pcbDrcState: 'failed',
          withAddedRes: true,
        }),
    });
    assert.equal(crossRes.status, 'PASS', `expected PASS, got regressions=${JSON.stringify(crossRes.regressions)} new=${JSON.stringify(crossRes.newFindings)}`);
    assert.ok(crossRes.limitations.some((l) => l.includes('R1') || l.includes('SYNC') || l.includes('sync')));

    const sameEngineBefore: ScanRecord = {
      ...beforeOffline,
      scanId: 'scan_before_cli',
      snapshot: makeCrossEngineSnapshot({
        netlistSource: 'jlceda_netlist_v2',
        headerPart: 'PZ254V-11-04P',
        pcbDrcState: 'failed',
        withAddedRes: false,
      }),
    };
    const sameEngineRes = await executeVerify({
      plan: { ...plan, baselineScanId: sameEngineBefore.scanId },
      beforeScan: sameEngineBefore,
      repairedProjectDir: repDir,
      store,
      snapshotProvider: async () =>
        makeCrossEngineSnapshot({
          netlistSource: 'jlceda_netlist_v2',
          headerPart: 'HDR-M_2.54_1x4P',
          pcbDrcState: 'failed',
          withAddedRes: true,
        }),
    });
    assert.equal(sameEngineRes.status, 'FAIL');
    assert.ok(sameEngineRes.regressions.some((r) => r.includes('J1')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
