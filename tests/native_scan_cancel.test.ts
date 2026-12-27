// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

test('native scan abort drains owned CLI processes and allows a clean retry', { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-native-abort-'));
  const project = join(root, 'project');
  const stagingBaseDir = join(root, 'stages');
  const fixture = join(root, 'fake-cli.cjs');
  const sessionsPath = join(root, 'sessions.json');
  cpSync(resolve('examples/case1-555-charger'), project, { recursive: true });
  mkdirSync(stagingBaseDir);
  writeFileSync(sessionsPath, JSON.stringify(['external']));
  writeFileSync(fixture, `
    const fs = require('node:fs');
    const [state, mode, ...args] = process.argv.slice(2);
    const sessions = JSON.parse(fs.readFileSync(state, 'utf8'));
    const reply = value => console.log(JSON.stringify({ok: true, value}));
    if (args[0] === 'open') {
      fs.writeFileSync(state, JSON.stringify([...sessions, 'owned']));
      reply({sessionId:'owned'});
    } else if (args[0] === 'session' && args[1] === 'close') {
      if (!args.includes('--destroy')) process.exit(2);
      fs.writeFileSync(state, JSON.stringify(sessions.filter(id => id !== args[3])));
      reply(null);
    } else if (mode === 'hold') {
      console.log('entered');
      setInterval(() => {}, 1000);
    } else if (args[0] === 'format') {
      reply({problems: []});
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
  const held: { command: string; pid?: number; entered: Promise<unknown>; closed: boolean }[] = [];
  const runFixture = (_file: string, args: string[], options: Parameters<typeof run>[2]) => {
    const command = run(process.execPath, [fixture, sessionsPath, mode, ...args], options);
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
  const { executeScan } = await import('../src/application/scan.ts');
  const { WorkflowStore } = await import('../src/security/approval.ts');
  const { computeDirectoryHash } = await import('../src/security/integrity.ts');
  const store = new WorkflowStore(join(root, 'state'));
  const hash = computeDirectoryHash(project);
  const controller = new AbortController();
  const options = { projectPath: project, stagingBaseDir, store, enforceAllowedRoots: false, forceRescan: true };
  try {
    const pending = assert.rejects(executeScan({ ...options, signal: controller.signal }), { name: 'AbortError' });
    const deadline = Date.now() + 6000;
    while (!held.some(({ command }) => command === 'invoke') && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.ok(held.some(({ command }) => command === 'invoke'));
    assert.ok(held.some(({ command }) => command === 'format'));
    await Promise.all(held.map(({ entered }) => entered));
    controller.abort();
    await pending;
    assert.ok(held.every(({ closed }) => closed));
    for (const { pid } of held) assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
    assert.deepEqual(JSON.parse(readFileSync(sessionsPath, 'utf8')), ['external']);
    assert.deepEqual(readdirSync(stagingBaseDir), []);
    assert.deepEqual(readdirSync(store.scansDir), []);
    assert.equal(existsSync(store.auditLogPath), false);

    mode = 'complete';
    const retry = await executeScan({ ...options, signal: AbortSignal.timeout(5000) });
    assert.equal(retry.sourceHash, hash);
    assert.equal(computeDirectoryHash(project), hash);
    assert.deepEqual(JSON.parse(readFileSync(sessionsPath, 'utf8')), ['external']);
    assert.deepEqual(readdirSync(stagingBaseDir), []);
    assert.equal(readdirSync(store.scansDir).length, 1);
  } finally {
    controller.abort();
  }
});
