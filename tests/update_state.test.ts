// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareSemver, parseSemver } from '../ui/server/requestGuard.ts';
import { checkOfficialUpdate } from '../ui/server/releaseUpdate.ts';
import { createUpdateChecks, downloadStatus, messageCode, statusMessage } from '../ui/src/lib/updateState.ts';

test('strict SemVer rejects malformed identifiers and compares prereleases without rounding', () => {
  for (const bad of ['', 'v', 'v1.2', '1.3.0oops', '1.a.0', '-1.2.3', '01.2.3', '1.2.3-01', '1.2.3-rc..2', '1.2.3+', ' 1.2.3']) {
    assert.equal(parseSemver(bad), null);
    assert.throws(() => compareSemver(bad, '1.3.0'));
  }
  const ordered = ['1.3.0-1', '1.3.0-alpha', '1.3.0-beta', '1.3.0-beta.2', '1.3.0-beta.10', '1.3.0-rc.1', 'v1.3.0'];
  for (let i = 1; i < ordered.length; i++) assert.ok(compareSemver(ordered[i - 1], ordered[i]) < 0);
  assert.equal(compareSemver('v1.3.0+build.001', '1.3.0'), 0);
  assert.ok(compareSemver('9007199254740993.0.0', '9007199254740992.0.0') > 0);
});

test('stable feed distinguishes invalid, preview, missing package and RC to GA', async t => {
  const tag = 'v1.3.0';
  const release = (names: string[]) => ({ tag_name: tag, draft: false, prerelease: false,
    assets: names.map(name => ({ name, browser_download_url:
      'https://github.com/Austin176/ohmwatch/releases/download/' + tag + '/' + name })) });
  const sums = 'SHA256SUMS.txt';
  let data: unknown;
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  const check = async (value: unknown, version = '1.3.0-rc.1') => {
    data = value;
    return (await checkOfficialUpdate(version)).status;
  };
  for (const tag_name of [null, '', '1.3.0bad', 'v1.3.00', 42]) {
    assert.equal(await check({ ...release([]), tag_name }), 'invalid_release_tag');
  }
  assert.equal(await check({ ...release([]), prerelease: true }), 'not_stable');
  assert.equal(await check({ ...release([]), tag_name: 'v2.0.0-beta.2' }), 'not_stable');
  assert.equal(await check(release([]), '1.3.0'), 'up_to_date');
  assert.equal(await check(release([]), '1.3.1'), 'up_to_date');
  for (const names of [[], [sums], [sums, 'app_arm64.msi', 'app-linux-portable.zip'], ['app_x64.msi']]) {
    assert.equal(await check(release(names)), 'no_matching_asset');
  }
  for (const name of ['app_x64.msi', 'app-portable.zip']) {
    assert.equal(await check(release([sums, name])), process.platform === 'win32' && process.arch === 'x64'
      ? 'update_available' : 'no_matching_asset');
  }
});

test('GitHub rate limits, timeouts, offline and network failures stay distinct', async t => {
  let failure: unknown;
  t.mock.method(globalThis, 'fetch', async () => {
    if (typeof failure === 'number') return new Response('', { status: failure });
    throw failure;
  });
  for (const [input, code] of [[403, 'rate_limited'], [429, 'rate_limited'], [503, 'network_error'],
    [new DOMException('', 'TimeoutError'), 'timeout'], [new Error('fetch', { cause: { code: 'ENETUNREACH' } }), 'offline'],
    [new Error('private data'), 'network_error']] as const) {
    failure = input;
    const result = await checkOfficialUpdate('1.3.0');
    assert.equal(result.status, code);
    assert.equal(result.hasUpdate, false);
    assert.ok('errorCode' in result && result.errorCode === code);
    assert.doesNotMatch(JSON.stringify(result), /private data/);
  }
});

test('only the newest check can finish and silent requests never open a modal', () => {
  const begin = createUpdateChecks();
  assert.equal(begin(true, false), null);
  assert.deepEqual(begin(true, true)?.finish(true), { openModal: false });
  const silent = begin(true, true)!;
  const manual = begin(false, false)!;
  assert.equal(begin(true, true), null);
  assert.deepEqual(manual.finish(true), { openModal: true });
  assert.equal(silent.finish(false), null);
  const older = begin(false, true)!;
  const newer = begin(false, true)!;
  assert.equal(older.finish(true), null);
  assert.deepEqual(newer.finish(false), { openModal: false });
});

test('localized messages cover check, verification, install and scan outcomes', () => {
  for (const code of ['up_to_date', 'update_available', 'no_matching_asset', 'invalid_release_tag', 'not_stable',
    'rate_limited', 'offline', 'timeout', 'network_error', 'verified', 'install_ready', 'verification_failed',
    'signature_rejected', 'install_rejected', 'not_found', 'invalid_field', 'invalid_request', 'scan_failed'] as const) {
    assert.match(statusMessage('zh', code), /[一-鿿]/);
    assert.doesNotMatch(statusMessage('en', code), /[一-鿿]/);
    assert.match(statusMessage('en', code), /[a-z]/);
  }
  assert.equal(downloadStatus(false, 'portable'), 'verification_failed');
  assert.equal(downloadStatus('true', 'msi', 'id'), 'verification_failed');
  assert.equal(downloadStatus(true, 'msi'), 'verification_failed');
  assert.equal(downloadStatus(true, 'msi', 'id'), 'install_ready');
  assert.equal(downloadStatus(true, 'portable'), 'verified');
  assert.equal(messageCode('raw exception', 'scan_failed'), 'scan_failed');
  assert.equal(messageCode(undefined, 'scan_failed', 404), 'not_found');
});
