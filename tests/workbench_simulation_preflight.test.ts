// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { renderSimulationPreflight, SIM_PREFLIGHT_BOUNDARY_NOTE } from '../src/report/markdown.ts';
import type { SimulationPreflight } from '../src/application/simulationPreflight.ts';
import { buildInteractiveHtmlReport, buildMarkdownReport } from '../ui/src/lib/workbenchStorage.ts';
import {
  classifyPreflightJobBadge,
  EMPTY_PAD_GROUP_ORDER,
  formatPreflightRatio,
  REGULATOR_STEP_ORDER,
  resolveBoundPreflight,
  SIM_PREFLIGHT_SCOPE,
  summarizePreflight,
} from '../ui/src/lib/simulationPreflightDisplay.ts';
import type { ScanRecord as UiScanRecord } from '../ui/src/types/workbench.ts';

function samplePreflight(): SimulationPreflight {
  return {
    scope: SIM_PREFLIGHT_SCOPE,
    status: 'UNKNOWN',
    reason: '仅验证所列工况，功能未核实',
    boards: [
      {
        boardId: 'Main<Board>_1',
        reason: '部分工况已收敛',
        coverage: {
          classified: { n: 5, d: 6 },
          connectedPins: { n: 14, d: 16 },
          solvedParts: { n: 3, d: 6 },
          converged: { n: 1, d: 2 },
        },
        counts: {
          planned: 3,
          attempted: 2,
          succeeded: 1,
          errors: 1,
          unattempted: 0,
          outOfScope: 1,
          skipped: 1,
          rejected: 1,
        },
        jobs: [
          {
            moduleId: 'ldo_U1',
            refs: ['U1'],
            mode: 'dc',
            probe: 'v(3V3_<RAW>)',
            assumption: '理想输入源 5V',
            diagnostic: false,
            state: 'succeeded',
            result: { samples: 11, value: 3.3, unit: 'V', end: 5 },
          },
          {
            moduleId: 'led_D1',
            refs: ['D1', 'R1'],
            mode: 'op',
            probe: 'i(V_D1)',
            assumption: '标称限流电阻',
            diagnostic: false,
            state: 'error',
            reason: '求解超时 <script>alert(1)</script>',
          },
          {
            moduleId: 'rc_F1',
            refs: ['R2', 'C1'],
            mode: 'ac',
            probe: 'v(out)',
            assumption: '小信号扫描',
            diagnostic: true,
            state: 'outOfScope',
            reason: '仅支持 op/dc',
          },
        ],
        skipped: [
          { moduleId: 'mcu_U2', reason: '缺少数字行为模型 *unmodeled*' },
        ],
        rejected: [
          {
            moduleId: 'led_D2',
            kind: 'rejected',
            code: 'LED_LOAD_LIMIT',
            reason: '支路电流超额定 <img src=x onerror=alert(1)>',
          },
        ],
        regulatorTraces: [
          {
            moduleId: 'buck_U3',
            refs: ['U3', 'L1'],
            steps: {
              sw: { result: 'MATCHED', reason: '找到 SW 节点', candidates: [{ ref: 'U3', pin: '2', net: 'SW_<1>', node: 'n_sw' }] },
              inductor: { result: 'MATCHED', reason: '匹配 10uH 电感', candidates: [{ ref: 'L1', pin: '1', net: 'SW_<1>', node: 'n_sw' }] },
              feedback: { result: 'OPEN', reason: '未检测到 FB 分压网络', candidates: [] },
              inputCap: { result: 'MATCHED', reason: 'VIN 去耦电容就位', candidates: [{ ref: 'C10', pin: '1', net: 'VIN_12V', node: 'n_vin' }] },
              outputCap: { result: 'UNKNOWN', reason: '无法确认容值', candidates: [] },
              output: { result: 'SHORT_TO_GROUND', reason: '输出对地短路风险', candidates: [{ ref: 'L1', pin: '2', net: 'GND', node: '0' }] },
            },
          },
        ],
        emptyPads: {
          available: true,
          counts: { SCHEMATIC_NC: 1, PCB_EMPTY: 1, MAPPING_MISSING_OR_AMBIGUOUS: 1 },
          items: [
            { padIndex: 0, designator: 'U2', pinNumber: '1', net: '', layer: 1, xMil: 0, yMil: 0, reason: 'SCHEMATIC_NC', schematicPin: 'NC', schematicNet: '', noConnect: true },
            { padIndex: 1, designator: 'U2', pinNumber: '2', net: '', layer: 1, xMil: 0, yMil: 0, reason: 'PCB_EMPTY', schematicPin: 'PA0', schematicNet: 'NET_<TX>', noConnect: undefined },
            { padIndex: 2, designator: 'U2', pinNumber: '99', net: '', layer: 1, xMil: 0, yMil: 0, reason: 'MAPPING_MISSING_OR_AMBIGUOUS', schematicPin: undefined, schematicNet: undefined, noConnect: undefined },
          ],
        },
      },
    ],
  };
}

function makeScanRecord(preflight?: SimulationPreflight): UiScanRecord {
  return {
    scanId: 'scan_001',
    projectId: 'demo-board',
    projectPath: '/tmp/demo-board.epro2',
    sourceHash: 'deadbeef01234567',
    createdAt: '2026-12-24T00:00:00.000Z',
    findings: [],
    reviewStatus: {
      state: 'NO_KNOWN_FINDINGS',
      collectionIssues: [],
      evidenceGaps: [],
      findingsCount: 0,
      waivedCount: 0,
    },
    ...(preflight ? { simulationPreflight: preflight } : {}),
  };
}

test('resolveBoundPreflight enforces scanId/sourceHash/boardId binding and clears stale preflight on switch or error', () => {
  const pf = samplePreflight();
  const scanWithPf = makeScanRecord(pf);

  // Valid bound state
  const ready = resolveBoundPreflight({
    scan: scanWithPf,
    projectPath: '/tmp/demo-board.epro2',
    scannedPath: '/tmp/demo-board.epro2',
    scanError: '',
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.boards.length, 1);

  // Legacy scan without simulationPreflight stays not_run without zero-filling
  const legacy = resolveBoundPreflight({
    scan: makeScanRecord(),
    projectPath: '/tmp/demo-board.epro2',
    scannedPath: '/tmp/demo-board.epro2',
    scanError: '',
  });
  assert.equal(legacy.status, 'not_run');
  assert.equal(legacy.preflight, null);

  // Scan failure clears stale preflight display
  const failed = resolveBoundPreflight({
    scan: scanWithPf,
    projectPath: '/tmp/demo-board.epro2',
    scannedPath: '/tmp/demo-board.epro2',
    scanError: '解析失败',
  });
  assert.equal(failed.status, 'cleared');
  assert.equal(failed.preflight, null);

  // Switching to another board clears stale preflight display
  const switched = resolveBoundPreflight({
    scan: scanWithPf,
    projectPath: '/tmp/other-board.epro2',
    scannedPath: '/tmp/demo-board.epro2',
    scanError: '',
  });
  assert.equal(switched.status, 'cleared');
  assert.equal(switched.preflight, null);

  // Multi-board boardId mismatch clears stale preflight display
  const mismatchedBoard = resolveBoundPreflight({
    scan: {
      ...scanWithPf,
      snapshot: {
        boards: [{ boardId: 'DifferentBoard' }],
      },
    },
    projectPath: '/tmp/demo-board.epro2',
    scannedPath: '/tmp/demo-board.epro2',
    scanError: '',
  });
  assert.equal(mismatchedBoard.status, 'cleared');
  assert.equal(mismatchedBoard.preflight, null);
});

test('summarizePreflight, zero-denominator formatting, and honest job badges never upgrade local solve to PASS', () => {
  const pf = samplePreflight();
  const sum = summarizePreflight(pf);
  assert.equal(formatPreflightRatio(sum.coverage.converged), '1/2');
  assert.equal(formatPreflightRatio({ n: 0, d: 0 }), 'UNKNOWN');
  assert.equal(sum.counts.rejected, 1);
  assert.equal(sum.counts.skipped, 1);
  assert.equal(sum.counts.errors, 1);
  assert.equal(sum.counts.outOfScope, 1);

  const solvedBadge = classifyPreflightJobBadge(pf.boards[0].jobs[0]);
  assert.notEqual(solvedBadge.state, 'PASS');
  assert.equal(solvedBadge.state, 'RISK');

  const timeoutBadge = classifyPreflightJobBadge(pf.boards[0].jobs[1]);
  assert.equal(timeoutBadge.state, 'UNKNOWN');

  const outOfScopeBadge = classifyPreflightJobBadge(pf.boards[0].jobs[2]);
  assert.equal(outOfScopeBadge.state, 'NOT_APPLICABLE');

  assert.deepEqual([...REGULATOR_STEP_ORDER], ['sw', 'inductor', 'feedback', 'inputCap', 'outputCap', 'output']);
  assert.deepEqual([...EMPTY_PAD_GROUP_ORDER], ['SCHEMATIC_NC', 'PCB_EMPTY', 'MAPPING_MISSING_OR_AMBIGUOUS']);
});

test('offline Markdown and HTML exports include honest boundary, 6-step trace, 3 pad groups, and escape XSS payloads', () => {
  const pf = samplePreflight();
  const scanWithPf = makeScanRecord(pf);

  const md = buildMarkdownReport(scanWithPf, 'auto');
  const expectedSection = renderSimulationPreflight(pf);
  assert.ok(md.includes(expectedSection));
  assert.ok(md.includes(SIM_PREFLIGHT_SCOPE));
  assert.ok(md.includes(SIM_PREFLIGHT_BOUNDARY_NOTE));
  assert.ok(!md.includes('<script>'));
  assert.ok(!md.includes('<img '));
  assert.match(md, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(md, /LED\\_LOAD\\_LIMIT/);

  const html = buildInteractiveHtmlReport(scanWithPf, 'auto');
  assert.ok(html.includes(SIM_PREFLIGHT_SCOPE));
  assert.ok(html.includes(SIM_PREFLIGHT_BOUNDARY_NOTE));
  assert.ok(html.includes('电路仿真'));
  assert.ok(html.includes('开关稳压器六步追踪'));
  assert.ok(html.includes('显式 NC'));
  assert.ok(html.includes('仅 PCB 空网'));
  assert.ok(html.includes('映射缺失'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /SW_&lt;1&gt;/);
  assert.match(html, /NET_&lt;TX&gt;/);

  // Legacy scan without simulationPreflight stays backward-compatible
  const legacyScan = makeScanRecord();
  assert.ok(!buildMarkdownReport(legacyScan, 'auto').includes(SIM_PREFLIGHT_SCOPE));
  assert.ok(!buildInteractiveHtmlReport(legacyScan, 'auto').includes(SIM_PREFLIGHT_SCOPE));

  // Uncollected PCB pads remain explicitly UNKNOWN
  const noPadsPf: SimulationPreflight = {
    ...pf,
    boards: [{
      ...pf.boards[0],
      emptyPads: {
        available: false,
        counts: { SCHEMATIC_NC: 0, PCB_EMPTY: 0, MAPPING_MISSING_OR_AMBIGUOUS: 0 },
        items: [],
      },
    }],
  };
  const noPadsHtml = buildInteractiveHtmlReport(makeScanRecord(noPadsPf), 'auto');
  assert.match(noPadsHtml, /UNKNOWN · 未采集 PCB 焊盘/);
});

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      probe.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function startTestUiServer(stateDir: string, token: string) {
  const chosenPort = await findFreePort();
  const child = spawn(process.execPath, ['ui/server/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      OHMWATCH_UI_PORT: String(chosenPort),
      OHMWATCH_SESSION_TOKEN: token,
      OHMWATCH_STATE_DIR: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    const timer = setTimeout(() => rejectPort(new Error('UI server startup timed out: ' + stderr)), 15_000);
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePort(Number(m[1]));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`UI server exited early (${code}): ${stderr}`));
    });
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    headers: {
      'Content-Type': 'application/json',
      'X-OhmWatch-Token': token,
      Origin: `http://127.0.0.1:${port}`,
    },
    stop: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((res) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            res();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(t);
            res();
          });
        });
      }
    },
  };
}

test('desktop /api/scan and /api/report honor default-off toggle, match offline fallback, and block stale scanId or changed source', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ohm-stage2-proj-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'ohm-stage2-state-'));
  const srv = await startTestUiServer(stateDir, 'test-stage2-token');
  t.after(async () => {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const rev2 = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  const rev1 = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2');
  const copyBoard = join(dir, 'mutable-copy.epro2');
  copyFileSync(rev2, copyBoard);

  // 1. Default OFF: no simulationPreflight attached
  const offResp = await fetch(`${srv.baseUrl}/api/scan`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, engine: 'offline' }),
  });
  assert.equal(offResp.status, 200);
  const offData = (await offResp.json()) as { scan: UiScanRecord };
  assert.equal(offData.scan.simulationPreflight, undefined);

  const offRepResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, scanId: offData.scan.scanId, sourceHash: offData.scan.sourceHash }),
  });
  assert.equal(offRepResp.status, 200);
  const offRep = (await offRepResp.json()) as { markdown: string };
  assert.ok(!offRep.markdown.includes(SIM_PREFLIGHT_SCOPE));

  // 2. Explicit ON: preflight runs, server /api/report matches offline buildMarkdownReport preflight section
  const onResp = await fetch(`${srv.baseUrl}/api/scan`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, engine: 'offline', simPreflight: true }),
  });
  assert.equal(onResp.status, 200);
  const onData = (await onResp.json()) as { scan: UiScanRecord };
  assert.ok(onData.scan.simulationPreflight);
  assert.equal(onData.scan.simulationPreflight.scope, SIM_PREFLIGHT_SCOPE);
  assert.equal(onData.scan.simulationPreflight.status, 'UNKNOWN');
  assert.ok(onData.scan.simulationPreflight.boards[0].counts.succeeded > 0);

  const onRepResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, scanId: onData.scan.scanId, sourceHash: onData.scan.sourceHash }),
  });
  assert.equal(onRepResp.status, 200);
  const onRep = (await onRepResp.json()) as { markdown: string };
  const expectedPfSection = renderSimulationPreflight(onData.scan.simulationPreflight);
  assert.ok(onRep.markdown.includes(expectedPfSection));
  assert.ok(buildMarkdownReport(onData.scan, 'auto').includes(expectedPfSection));

  // 3. Stale scanId rejected with 409 (prevents cross-scan report contamination)
  const staleIdResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, scanId: offData.scan.scanId }),
  });
  assert.equal(staleIdResp.status, 409);

  // 4. Switching to another board (with default off) does not inherit previous board's preflight
  const switchResp = await fetch(`${srv.baseUrl}/api/scan`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: rev1, engine: 'offline' }),
  });
  assert.equal(switchResp.status, 200);
  const switchData = (await switchResp.json()) as { scan: UiScanRecord };
  assert.equal(switchData.scan.simulationPreflight, undefined);

  // 5. Rescanning copyBoard with simPreflight: false clears cached preflight
  const clearResp = await fetch(`${srv.baseUrl}/api/scan`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, engine: 'offline', simPreflight: false }),
  });
  assert.equal(clearResp.status, 200);
  const clearData = (await clearResp.json()) as { scan: UiScanRecord };
  assert.equal(clearData.scan.simulationPreflight, undefined);
  const clearRepResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, scanId: clearData.scan.scanId }),
  });
  assert.equal(clearRepResp.status, 200);
  const clearRep = (await clearRepResp.json()) as { markdown: string };
  assert.ok(!clearRep.markdown.includes(SIM_PREFLIGHT_SCOPE));

  // 6. Modifying source file on disk invalidates /api/report with 409
  const onAgainResp = await fetch(`${srv.baseUrl}/api/scan`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, engine: 'offline', simPreflight: true }),
  });
  assert.equal(onAgainResp.status, 200);
  const onAgainData = (await onAgainResp.json()) as { scan: UiScanRecord };
  const locate = (fields: Record<string, unknown>) => fetch(`${srv.baseUrl}/api/locate`, {
    method: 'POST', headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, net: 'GND', ...fields }),
  });
  for (const key of ['projectPath', 'net', 'designator', 'boardId', 'boardName', 'pageId', 'pageName',
    'primitiveId', 'sessionId', 'scanId', 'sourceHash']) {
    assert.equal((await locate({ [key]: {} })).status, 400, key);
  }
  const { scanId, sourceHash } = onAgainData.scan;
  for (const fields of [{ scanId: 'old' }, { sourceHash: 'old' }]) {
    const stale = await locate(fields);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'stale_scan');
  }
  const network = await locate({ scanId, sourceHash });
  assert.equal(network.status, 200);
  assert.equal((await network.json()).copyOnly, true);
  appendFileSync(copyBoard, 'modified-after-scan');
  const dirtyLocate = await locate({ scanId, sourceHash });
  assert.equal(dirtyLocate.status, 409);
  assert.equal((await dirtyLocate.json()).code, 'stale_scan');
  const dirtyRepResp = await fetch(`${srv.baseUrl}/api/report`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectPath: copyBoard, scanId: onAgainData.scan.scanId }),
  });
  assert.equal(dirtyRepResp.status, 409);
});
