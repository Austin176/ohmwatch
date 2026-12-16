import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = dirname(fileURLToPath(import.meta.url));
const sessionToken = process.env.OHMWATCH_SESSION_TOKEN?.trim() || randomBytes(32).toString('hex');
const sharedEnv = { ...process.env, OHMWATCH_SESSION_TOKEN: sessionToken };
const children = [];
let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill();
}
function launch(args) {
  const child = spawn(process.execPath, args, { cwd, env: sharedEnv, stdio: 'inherit' });
  children.push(child);
  child.once('error', error => { console.error(error.message); shutdown(1); });
  child.once('exit', code => shutdown(code ?? 1));
}
launch(['server/index.ts']);
launch(['node_modules/vite/bin/vite.js']);
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
