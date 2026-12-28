import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isBusy = (error: unknown) =>
  ['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '');

function retryBusy(action: () => void): void {
  for (let i = 0; ; i++) {
    try { return action(); } catch (error) {
      if (i >= 6 || !isBusy(error)) throw error;
      pause(4 << i);
    }
  }
}

function abandoned(path: string): boolean {
  try {
    const pid = Number(readFileSync(path, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    }
    return Date.now() - statSync(path).mtimeMs > 30_000;
  } catch { return false; }
}

export function withFileLock<T>(path: string, action: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 45_000;
  // Windows can deny exclusive creation briefly while a previous lock is pending deletion.
  const maxBusyRetries = 12;
  let lockBusy = 0, guardBusy = 0;
  for (let delay = 5; ; delay = Math.min(100, delay * 2)) {
    let fd: number;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (error) {
      if (Date.now() >= deadline) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        if (process.platform !== 'win32' || !isBusy(error) || ++lockBusy > maxBusyRetries) throw error;
        pause(delay);
        continue;
      }
      lockBusy = 0;
      if (abandoned(path)) {
        // Serialize competing reclaimers and recheck ownership before removing.
        const guard = path + '.reap';
        let owner: number | undefined;
        try {
          owner = openSync(guard, 'wx', 0o600);
          guardBusy = 0;
          if (abandoned(path)) retryBusy(() => unlinkSync(path));
        } catch (e) {
          if (owner !== undefined) throw e;
          if ((e as NodeJS.ErrnoException).code === 'EEXIST') guardBusy = 0;
          else if (process.platform !== 'win32' || !isBusy(e) || ++guardBusy > maxBusyRetries) throw e;
        } finally {
          if (owner !== undefined) { closeSync(owner); retryBusy(() => unlinkSync(guard)); }
        }
      }
      pause(delay);
      continue;
    }
    try {
      writeFileSync(fd, String(process.pid));
      return action();
    } finally {
      closeSync(fd);
      retryBusy(() => unlinkSync(path));
    }
  }
}

export function atomicWriteJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    retryBusy(() => renameSync(tmp, path));
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* preserve original failure */ }
    throw error;
  }
}
