import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withFileLock } from '../src/security/stateFiles.ts';

test('exclusive lock creation tolerates Windows delete-pending errors but bounds access failures', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'state-lock-'));
  const path = join(dir, 'state.lock');
  const open = fs.openSync;
  const errors = ['EPERM', 'EBUSY', 'EACCES'];
  let denied = false, attempts = 0, guardAttempts = 0;
  const mock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    const [file, flags] = args;
    if (flags === 'wx' && (file === path || file === path + '.reap')) {
      const code = file === path ? errors[attempts++] : errors[guardAttempts++];
      if (denied || code) throw Object.assign(new Error('busy'), { code: code ?? 'EACCES' });
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  if (process.platform === 'win32') {
    fs.writeFileSync(path, '');
    fs.utimesSync(path, 0, 0);
    assert.equal(withFileLock(path, () => 'acquired'), 'acquired');
    assert.equal(guardAttempts, 4);
    assert.equal(fs.existsSync(path + '.reap'), false);
  }
  attempts = 0;
  denied = true;
  assert.throws(() => withFileLock(path, () => assert.fail('entered without a lock')),
    { code: process.platform === 'win32' ? 'EACCES' : 'EPERM' });
  assert.equal(attempts, process.platform === 'win32' ? 13 : 1);
});
