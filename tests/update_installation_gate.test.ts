import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const repo = resolve(root, '..');
const runDir = process.platform === 'win32' ? mkdtempSync(join(tmpdir(), 'ohmwatch-update-')) : '';
const localData = join(runDir, 'local');
const updates = join(localData, 'OhmWatch', 'updates');
const fixturePath = join(runDir, 'fixture.json');
const eventsPath = join(runDir, 'events.jsonl');
const token = 'desktop-update-p1-offline-test';
const artifact = 'OhmWatch_1.3.1_x64_en-US.msi';
const portable = 'OhmWatch-Portable.zip';
const target = join(updates, artifact);
const releaseTag = 'v1.3.1';
const base = 'https://github.com/Austin176/ohmwatch/releases/download/';
const assetUrl = base + releaseTag + '/' + artifact;
const portableUrl = base + releaseTag + '/' + portable;
const sumsUrl = base + releaseTag + '/SHA256SUMS.txt';
const previousSums = base + 'v1.3.0/SHA256SUMS.txt';
const metadataUrl = 'https://api.github.com/repos/Austin176/ohmwatch/releases/latest';
const current = 'offline synthetic payload, never a real installer';
const prior = 'existing known-good bytes';
const bad = 'offline synthetic corrupted payload';
const signer = 'a'.repeat(64);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const entry = (value: string, name = artifact) => hash(value) + '  ' + name;
const asset = (name: string, url: string, size: number) => ({ name, browser_download_url: url, size });
const release = (includeSums: boolean) => ({
  tag_name: releaseTag,
  draft: false,
  prerelease: false,
  assets: [
    asset(artifact, assetUrl, Buffer.byteLength(current)),
    asset(portable, portableUrl, Buffer.byteLength(current)),
    ...(includeSums ? [asset('SHA256SUMS.txt', sumsUrl, 256)] : []),
  ],
});

let child: ChildProcess | undefined;
let baseUrl: string;


function configure(sums: string | undefined, options: { payload?: string; signer?: string | null } = {}) {
  writeFileSync(fixturePath, JSON.stringify({
    signer: options.signer === undefined ? signer : options.signer,
    responses: {
      [metadataUrl]: JSON.stringify(release(sums !== undefined)),
      ['https://api.github.com/repos/Austin176/ohmwatch/releases/tags/' + releaseTag]:
        JSON.stringify(release(sums !== undefined)),
      [assetUrl]: options.payload ?? current,
      [portableUrl]: options.payload ?? current,
      ...(sums !== undefined ? { [sumsUrl]: sums } : {}),
      [previousSums]: entry(current),
    },
  }));
}

interface Reply { status: number; data: { savedPath?: string; installId?: string; verified?: boolean } }
async function call(path: string, body?: Record<string, unknown>): Promise<Reply> {
  const response = await fetch(baseUrl + '/api/update/' + path, {
    headers: { 'X-OhmWatch-Token': token, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, data: await response.json() };
}

async function download(options: Record<string, unknown> = {}) {
  await call('check');
  return call('download', {
    kind: 'msi', tag: releaseTag, latestTag: releaseTag,
    downloadUrl: assetUrl, fileName: artifact, sha256Url: sumsUrl, ...options,
  });
}

function installationCount() {
  return readFileSync(eventsPath, 'utf8').split('\n').filter((line) => {
    return line && JSON.parse(line).type === 'installer';
  }).length;
}

function assertRejected(result: Reply) {
  assert.ok(result.status >= 400, 'Expected rejection, got ' + JSON.stringify(result));
}

describe('Desktop release update gate (offline fixtures)', { skip: process.platform !== 'win32' }, () => {
  before(async () => {
    mkdirSync(updates, { recursive: true });
    writeFileSync(eventsPath, '');
    child = spawn(process.execPath, ['--import', pathToFileURL(join(root, 'support', 'update-fixture.mjs')).href, 'ui/server/index.ts'], {
      cwd: repo,
      env: {
        ...process.env, LOCALAPPDATA: localData,
        OHMWATCH_STATE_DIR: join(runDir, 'state'), OHMWATCH_UI_PORT: '0',
        OHMWATCH_TAURI_MODE: '1', OHMWATCH_SESSION_TOKEN: token,
        OHMWATCH_UPDATE_FIXTURE: fixturePath, OHMWATCH_UPDATE_EVENTS: eventsPath,
        OHMWATCH_UPDATE_SIGNER_SHA256: signer,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr!.pipe(process.stderr);
    const output = createInterface({ input: child.stdout! });
    const [line] = await once(output, 'line', { signal: AbortSignal.timeout(15000) });
    assert.match(line, /^OHMWATCH_UI_PORT=\d+$/);
    baseUrl = 'http://127.0.0.1:' + line.split('=')[1];
  });

  after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    rmSync(runDir, { recursive: true, force: true });
  });

  it('rejects a release without a checksum asset before writing the MSI', async () => {
    configure(undefined);
    const result = await download({ sha256Url: null });
    assert.equal(existsSync(target), false, JSON.stringify(result));
    assertRejected(result);
  });

  it('rejects a checksum file missing the portable asset entry and does not create a ZIP', async () => {
    configure(entry(current));
    const zipTarget = join(runDir, portable);
    const result = await download({
      kind: 'portable', fileName: portable, downloadUrl: portableUrl, destPath: zipTarget,
    });
    assert.equal(existsSync(zipTarget), false, JSON.stringify(result));
    assertRejected(result);
  });

  it('rejects conflicting checksum entries even when the last one matches', async () => {
    configure([entry(bad), entry(current)].join('\n'));
    const result = await download();
    assertRejected(result);
  });

  it('rejects a checksum URL naming a different tag', async () => {
    configure(entry(current));
    const result = await download({ sha256Url: previousSums });
    assertRejected(result);
  });

  it('preserves prior valid bytes on digest mismatch and leaves no staging files', async () => {
    writeFileSync(target, prior);
    configure(entry(current), { payload: bad });
    const result = await download();
    assertRejected(result);
    assert.ok(existsSync(target), 'failed update removed the previous installer');
    assert.equal(readFileSync(target, 'utf8'), prior);
    assert.deepEqual(readdirSync(updates), [artifact]);
  });

  it('rejects unsigned packages and preserves the existing installer', async () => {
    configure(entry(current), { signer: null });
    const launches = installationCount();
    assertRejected(await download());
    assert.equal(installationCount(), launches);
    assert.equal(readFileSync(target, 'utf8'), prior);
    assert.deepEqual(readdirSync(updates), [artifact]);
  });

  it('rejects a signed package from an unlisted publisher', async () => {
    configure(entry(current), { signer: 'b'.repeat(64) });
    assertRejected(await download());
    assert.equal(readFileSync(target, 'utf8'), prior);
  });

  it('rejects a recorded file changed after download', async () => {
    configure(entry(current));
    const result = await download();
    assert.equal(result.status, 200, JSON.stringify(result));
    const { savedPath, installId } = result.data;
    assert.ok(savedPath && installId);
    const launches = installationCount();
    writeFileSync(savedPath, 'X' + current.slice(1));
    assertRejected(await call('install-msi', { msiPath: savedPath, installId }));
    assert.equal(installationCount(), launches);
  });

  it('rejects an existing ordinary MSI with no server-side download record', async () => {
    const unregistered = join(updates, 'not-in-fixture.msi');
    writeFileSync(unregistered, current);
    const launches = installationCount();
    assertRejected(await call('install-msi', { msiPath: unregistered, installId: 'unknown' }));
    assert.equal(installationCount(), launches);
  });

  it('rejects an install if the signature check fails after download', async () => {
    configure(entry(current));
    const { status, data } = await download();
    assert.equal(status, 200);
    assert.ok(data.installId);
    configure(entry(current), { signer: null });
    const launches = installationCount();
    assertRejected(await call('install-msi', { msiPath: data.savedPath, installId: data.installId }));
    assert.equal(installationCount(), launches);
  });

  it('atomically replaces an existing file and launches once for the verified download', async () => {
    writeFileSync(target, prior);
    configure(entry(current));
    const superseded = await download();
    assert.ok(superseded.data.installId);
    const { status, data } = await download();
    assert.equal(status, 200);
    assert.equal(data.verified, true);
    assert.ok(data.installId);
    assert.equal(readFileSync(target, 'utf8'), current);
    assert.equal(readdirSync(updates).some(name => name.startsWith('.ohmwatch-update-')), false);
    const launches = installationCount();
    assertRejected(await call('install-msi', { msiPath: data.savedPath, installId: superseded.data.installId }));
    const install = await call('install-msi', { msiPath: data.savedPath, installId: data.installId });
    assert.equal(install.status, 200, JSON.stringify(install));
    assert.equal(installationCount(), launches + 1);
    assertRejected(await call('install-msi', { msiPath: data.savedPath, installId: data.installId }));
    assert.equal(installationCount(), launches + 1);
  });
});
