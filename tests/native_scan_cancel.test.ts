// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

test('native scan abort drains owned CLI processes and allows a clean retry', { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-native-abort-'));
  const project = join(root, 'project');
  const stagingBaseDir = join(root, 'stages');
  const fixture = join(root, 'fake-cli.cjs');
  const sessionsPath = join(root, 'sessions.json');
  const sources = [join('sch', 'Schematic1', 'p1.esch2'), join('pcb', 'pcb1.epcb2')];
  cpSync(resolve('examples/case1-555-charger'), project, { recursive: true });
  mkdirSync(stagingBaseDir);
  writeFileSync(sessionsPath, JSON.stringify(['external']));
  writeFileSync(fixture, `
    const fs = require('node:fs');
    const [state, mode, ...args] = process.argv.slice(2);
    const sessions = () => JSON.parse(fs.readFileSync(state, 'utf8'));
    const reply = value => console.log(JSON.stringify({ok: true, value}));
    if (mode === 'isolation' && ['open', 'format'].includes(args[0])) {
      const path = require('node:path');
      const opening = args[0] === 'open';
      const input = path.resolve(args[opening ? 2 : 3]);
      const files = opening ? ${JSON.stringify(sources)}.map(name => path.join(path.dirname(input), name)) : [input];
      if (opening) fs.readFileSync(input);
      const reads = files.map(file => [file, fs.readFileSync(file, 'base64')]);
      fs.writeFileSync(state + path.extname(input), JSON.stringify({input, reads}));
    }
    if (args[0] === 'open') {
      fs.writeFileSync(state, JSON.stringify([...sessions(), 'owned']));
      reply({sessionId:'owned', renderId:7, headless:true, path:args[2] ?? null});
    } else if (args[1] === 'list') {
      reply(sessions().map(sessionId => ({sessionId, status:'alive', headless:true, renderId:7, path:mode})));
    } else if (args[0] === 'session' && args[1] === 'close') {
      if (!args.includes('--destroy')) process.exit(2);
      fs.writeFileSync(state, JSON.stringify(sessions().filter(id => id !== args[3])));
      reply(null);
    } else if (args[0] === 'invoke' && mode === 'broken') {
      console.log(JSON.stringify({ok:false,error:{code:'SCAN_FIXTURE_FAILURE'}}));
    } else if (mode === 'hold') {
      console.log('entered');
      setInterval(() => {}, 1000);
    } else if (args[0] === 'format') {
      reply({problems: mode === 'isolation' ? [{severity:'warning'}] : []});
    } else {
      reply({
        projectName:'fixture', capturedAt:new Date().toISOString(), components:[], nets:[],
        schDocumentState:'available', schDrcPassed:true, schDrcStrictPassed:true,
        schDrcItems:[], pcbDrcState:'clean', pcbDrcItems:[]
      });
    }
  `);
  const cp: typeof import('node:child_process') = createRequire(import.meta.url)('node:child_process');
  const originalExecFile = cp.execFile;
  const run = promisify(originalExecFile);
  let mode = 'hold';
  let projectPath = '';
  let failure = '';
  let sourceChanged = false;
  const targets: string[] = [];
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));
  const held: { command: string; pid?: number; entered: Promise<unknown>; closed: boolean }[] = [];
  const runFixture = (_file: string, args: string[], options: Parameters<typeof run>[2]) => {
    // The copy and integrity checks have finished, but neither child has started.
    if (mode === 'isolation' && !sourceChanged && ['format', 'open'].includes(args[0]!)) {
      for (const name of sources) writeFileSync(join(project, name), 'changed after staging');
      sourceChanged = true;
    }
    if (args[0] === 'open') projectPath = args[2] ?? '';
    if (args[1] === 'close') {
      targets.push(args[3]!);
      if (failure === 'busy' && targets.length === 1) return Promise.resolve({ stdout: '{"ok":false,"error":{"code":"SESSION_BUSY"}}' });
      if (failure === 'denied') return Promise.resolve({ stdout: '{"ok":false,"error":{"code":"ACCESS_DENIED"}}' });
      if (failure === 'timeout') return Promise.reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }
    if (args[1] === 'list' && failure === 'gone') writeFileSync(sessionsPath, JSON.stringify(['external']));
    if (args[1] === 'list' && failure === 'reused') return Promise.resolve({
      stdout: JSON.stringify({ ok: true, value: [{ sessionId: 'owned', renderId: 8, status: 'alive', headless: true, path: projectPath }] }),
    });
    const command = run(process.execPath, [fixture, sessionsPath, args[1] === 'list' ? projectPath : mode, ...args], options);
    if (mode === 'hold' && ['invoke', 'format'].includes(args[0]!)) {
      const entry = {
        command: args[0]!, pid: command.child.pid, closed: false,
        entered: once(command.child.stdout!, 'data'),
      };
      command.child.once('close', () => { entry.closed = true; });
      held.push(entry);
    }
    return command;
  };
  // The production caller uses only the promisified overload.
  cp.execFile = Object.assign(() => {
    throw new Error('Expected a promisified CLI call');
  }, { [promisify.custom]: runFixture }) as unknown as typeof originalExecFile;
  const originalBin = process.env.LCEDA_PRO_BIN;
  process.env.LCEDA_PRO_BIN = process.execPath;
  syncBuiltinESMExports();
  t.after(() => {
    cp.execFile = originalExecFile;
    syncBuiltinESMExports();
    if (originalBin === undefined) delete process.env.LCEDA_PRO_BIN;
    else process.env.LCEDA_PRO_BIN = originalBin;
    rmSync(root, { recursive: true, force: true });
  });
  const { closeHeadlessSessions } = await import('../src/cli/lceda.ts');
  const { executeScan } = await import('../src/application/scan.ts');
  const { WorkflowStore } = await import('../src/security/approval.ts');
  const { computeDirectoryHash } = await import('../src/security/integrity.ts');
  const store = new WorkflowStore(join(root, 'state'));
  const hash = computeDirectoryHash(project);
  const controller = new AbortController();
  const options = { projectPath: project, stagingBaseDir, store, enforceAllowedRoots: false, forceRescan: true };
  try {
    const pending = executeScan({ ...options, signal: controller.signal }).then(
      () => { throw new Error('Expected scan cancellation'); },
      error => error,
    );
    const deadline = Date.now() + 6000;
    while (!held.some(({ command }) => command === 'invoke') && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.ok(held.some(({ command }) => command === 'invoke'));
    assert.ok(held.some(({ command }) => command === 'format'));
    await Promise.all(held.map(({ entered }) => entered));
    failure = 'busy';
    controller.abort();
    const [cancelled] = await Promise.all([pending, closeHeadlessSessions()]);
    assert.equal(cancelled.name, 'AbortError');
    assert.deepEqual(targets, ['owned', 'owned']);
    assert.equal(warnings.length, 0);
    assert.ok(held.every(({ closed }) => closed));
    for (const { pid } of held) assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
    assert.deepEqual(JSON.parse(readFileSync(sessionsPath, 'utf8')), ['external']);
    assert.deepEqual(readdirSync(stagingBaseDir), []);
    assert.deepEqual(readdirSync(store.scansDir), []);
    assert.equal(existsSync(store.auditLogPath), false);

    mode = 'complete';
    failure = '';
    const retry = await executeScan({ ...options, signal: AbortSignal.timeout(5000) });
    assert.equal(retry.sourceHash, hash);
    assert.equal(computeDirectoryHash(project), hash);
    assert.deepEqual(JSON.parse(readFileSync(sessionsPath, 'utf8')), ['external']);
    assert.deepEqual(readdirSync(stagingBaseDir), []);
    assert.equal(readdirSync(store.scansDir).length, 1);

    for (const [kind, attempts] of [['gone', 0], ['reused', 0], ['denied', 1], ['timeout', 2]] as const) {
      failure = kind;
      targets.length = warnings.length = 0;
      mode = 'broken';
      await assert.rejects(executeScan(options), /SCAN_FIXTURE_FAILURE/);
      await closeHeadlessSessions();
      assert.deepEqual(targets, Array(attempts).fill('owned'), kind);
      assert.deepEqual(JSON.parse(readFileSync(sessionsPath, 'utf8')), kind === 'gone' ? ['external'] : ['external', 'owned']);
      assert.equal(warnings.length, kind === 'gone' ? 0 : 1);
      if (kind !== 'gone') assert.match(warnings[0]!, /owned.*lceda-pro session list/);
      writeFileSync(sessionsPath, JSON.stringify(['external']));
    }

    await t.test('format and open read the same staged bytes after source edits', async () => {
      mode = 'isolation';
      failure = '';
      const { collectSnapshotFromEprj3 } = await import('../src/collector/eprj3Loader.ts');
      const original = sources.map(name => readFileSync(join(project, name), 'base64'));
      const { manifest } = await collectSnapshotFromEprj3(project, options);
      assert.ok(sourceChanged);
      const evidence = (ext: string) => JSON.parse(readFileSync(sessionsPath + ext, 'utf8'));
      const opened = evidence('.eprj3');
      const stagedRoot = dirname(opened.input);
      assert.equal(dirname(dirname(stagedRoot)), stagingBaseDir);
      const expected = sources.map((name, i) => [join(stagedRoot, name), original[i]]);
      assert.deepEqual(opened.reads, expected);
      for (const [i, ext] of ['.esch2', '.epcb2'].entries()) {
        const checked = evidence(ext);
        assert.equal(checked.input, expected[i]![0]);
        assert.deepEqual(checked.reads, [expected[i]]);
      }
      assert.deepEqual(manifest.formatChecks.map(c => c.file), sources.map(name => join(project, name)));
      assert.deepEqual(manifest.formatChecks.map(c => c.warningCount), [1, 1]);
      assert.deepEqual(readdirSync(stagingBaseDir), []);
      assert.deepEqual(JSON.parse(readFileSync(sessionsPath, 'utf8')), ['external']);
    });
  } finally {
    controller.abort();
  }
});
