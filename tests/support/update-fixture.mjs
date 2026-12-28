import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';

const fixtureFile = process.env.OHMWATCH_UPDATE_FIXTURE;
const record = (event) => appendFileSync(process.env.OHMWATCH_UPDATE_EVENTS, JSON.stringify(event) + '\n');
const realFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const href = new URL(typeof input === 'string' ? input : input.url ?? input.href);
  if (href.hostname === '127.0.0.1') return realFetch(input, options);
  const fixture = JSON.parse(readFileSync(fixtureFile, 'utf8'));
  record({ type: 'fetch', url: href.href });
  const response = fixture.responses[href.href];
  if (response === undefined) {
    return Promise.resolve(new Response('No offline fixture for this URL', { status: 404 }));
  }
  return Promise.resolve(new Response(response));
};

const realSpawn = childProcess.spawn;
childProcess.spawn = function (file, args, options) {
  if (/^(?:.*[\\/])?msiexec(?:\.exe)?$/i.test(file)) {
    record({ type: 'installer', args });
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  }
  return realSpawn.call(this, file, args, options);
};
const realExecFile = childProcess.execFile;
function execFile(file, ...args) {
  return realExecFile(file, ...args);
}
execFile[promisify.custom] = async (file, args, options) => {
  const path = options?.env?.OHMWATCH_VERIFY_MSI_PATH;
  if (!path || !/[\\/]powershell\.exe$/i.test(file)) return realExecFile[promisify.custom](file, args, options);
  record({ type: 'signature', path });
  const { signer } = JSON.parse(readFileSync(fixtureFile, 'utf8'));
  if (!signer) throw new Error('Synthetic Authenticode verification failure');
  return { stdout: signer + '\n', stderr: '' };
};
childProcess.execFile = execFile;
syncBuiltinESMExports();
