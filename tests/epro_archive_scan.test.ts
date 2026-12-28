// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  collectSnapshotFromProject,
  importEproArchiveToIsolatedEprj3,
  isEproArchivePath,
  resolveEproArchiveTarget,
} from '../src/collector/eproImporter.ts';
import { resolveEprj3Target } from '../src/collector/eprj3Loader.ts';
import { executeScan } from '../src/application/scan.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { computeFileHash } from '../src/security/integrity.ts';

function makeMinimalSnapshot(): ProjectSnapshot {
  return {
    projectName: 'Archive_Test_Board',
    capturedAt: '2026-12-08T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: 'CL05A105KA5NQNC',
        displayName: '1uF 16V',
        value: '1uF',
        ratedVoltage: '16V',
        pins: [
          { number: '1', name: '1', net: 'GND' },
          { number: '2', name: '2', net: '' },
        ],
      },
    ],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

test('EPRO-01: isEproArchivePath and resolveEproArchiveTarget enforce extension, non-empty, and PathGuard boundaries', () => {
  assert.equal(isEproArchivePath('board.epro'), true);
  assert.equal(isEproArchivePath('board.EPRO2'), true);
  assert.equal(isEproArchivePath('board.eprj3'), false);
  assert.equal(isEproArchivePath('board.zip'), false);

  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-epro-guard-'));
  const outside = mkdtempSync(join(tmpdir(), 'ohmwatch-epro-out-'));
  try {
    const validFile = join(root, 'demo.epro2');
    writeFileSync(validFile, 'PK\x03\x04dummy-epro2-bytes', 'utf-8');
    const resolved = resolveEproArchiveTarget(validFile, { allowedRoots: [root] });
    assert.equal(resolved.archiveFile.toLowerCase(), validFile.toLowerCase());
    assert.ok(resolved.byteLength > 0);

    // resolveEprj3Target must STILL reject .epro2 so mutating plan/apply flows stay .eprj3-only
    assert.throws(
      () => resolveEprj3Target(validFile, { allowedRoots: [root] }),
      /Expected a \.eprj3/i,
    );

    // Empty archive rejected
    const emptyFile = join(root, 'empty.epro');
    writeFileSync(emptyFile, '', 'utf-8');
    assert.throws(
      () => resolveEproArchiveTarget(emptyFile, { allowedRoots: [root] }),
      /empty/i,
    );

    // Out-of-root archive rejected by PathGuard
    const outFile = join(outside, 'secret.epro2');
    writeFileSync(outFile, 'PK\x03\x04outside', 'utf-8');
    assert.throws(
      () => resolveEproArchiveTarget(outFile, { allowedRoots: [root] }),
      /PATH_OUTSIDE_ALLOWED_ROOT/i,
    );

    // UNC path rejected
    assert.throws(
      () => resolveEproArchiveTarget('\\\\evil-host\\share\\board.epro2', { allowedRoots: [root] }),
      /UNC_PATH_REJECTED/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('EPRO-02: importEproArchiveToIsolatedEprj3 & collectSnapshotFromProject preserve source hash, clean up temp containers on success/failure, and detect mid-import tampering', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-epro-proj-'));
  const tmpBase = mkdtempSync(join(tmpdir(), 'ohmwatch-epro-tmp-'));
  try {
    const archivePath = join(root, 'sample_board.epro2');
    writeFileSync(archivePath, 'PK\x03\x04sample-epro2-content', 'utf-8');
    const hashBefore = computeFileHash(archivePath);

    // 1. Successful isolated import + collection -> cleans up temp container completely
    const collected = await collectSnapshotFromProject(archivePath, {
      allowedRoots: [root],
      stagingBaseDir: tmpBase,
      archiveImporter: async ({ outDir }) => {
        const projDir = join(outDir, 'SampleBoard');
        mkdirSync(join(projDir, 'sch'), { recursive: true });
        writeFileSync(join(projDir, 'SampleBoard.eprj3'), JSON.stringify({ name: 'SampleBoard' }), 'utf-8');
        writeFileSync(join(projDir, 'sch', 'p1.esch2'), '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE"}\n', 'utf-8');
      },
      eprj3Collector: async (importedDir) => ({
        snapshot: makeMinimalSnapshot(),
        manifest: {
          rootDir: importedDir,
          eprj3File: join(importedDir, 'SampleBoard.eprj3'),
          projectName: 'SampleBoard',
          schematicFiles: [join(importedDir, 'sch', 'p1.esch2')],
          pcbFiles: [],
          formatChecks: [],
          unannotatedParts: [],
          unannotatedComponents: [],
          schParseMalformedLines: 0,
        },
      }),
    });

    assert.equal(collected.sourceKind, 'epro_archive');
    assert.equal(collected.sourceHash, hashBefore);
    assert.equal(computeFileHash(archivePath), hashBefore);
    assert.equal(readdirSync(tmpBase).length, 0, 'temp container must be cleaned up after collectSnapshotFromProject');

    // 2. Failure during collector still guarantees temp container cleanup
    await assert.rejects(
      () =>
        collectSnapshotFromProject(archivePath, {
          allowedRoots: [root],
          stagingBaseDir: tmpBase,
          archiveImporter: async ({ outDir }) => {
            const projDir = join(outDir, 'FailBoard');
            mkdirSync(projDir, { recursive: true });
            writeFileSync(join(projDir, 'FailBoard.eprj3'), '{"name":"FailBoard"}', 'utf-8');
          },
          eprj3Collector: async () => {
            throw new Error('simulated collector failure');
          },
        }),
      /simulated collector failure/,
    );
    assert.equal(readdirSync(tmpBase).length, 0, 'temp container must be cleaned up even on failure');

    // 3. Tampering with source archive during import triggers SOURCE_MODIFIED_DURING_IMPORT & cleans up
    await assert.rejects(
      () =>
        importEproArchiveToIsolatedEprj3(archivePath, {
          allowedRoots: [root],
          baseTmpDir: tmpBase,
          archiveImporter: async ({ outDir }) => {
            const projDir = join(outDir, 'Tampered');
            mkdirSync(projDir, { recursive: true });
            writeFileSync(join(projDir, 'Tampered.eprj3'), '{"name":"Tampered"}', 'utf-8');
            writeFileSync(archivePath, 'MODIFIED-BYTES', 'utf-8');
          },
        }),
      /SOURCE_MODIFIED_DURING_IMPORT/i,
    );
    assert.equal(readdirSync(tmpBase).length, 0, 'temp container must be cleaned up on tamper error');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('EPRO-03: executeScan accepts .epro2 archive with snapshotProvider, computes file SHA-256, and evaluates deterministic rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-epro-scan-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'ohmwatch-epro-state-'));
  try {
    const archivePath = join(root, 'flight_ctrl.epro2');
    writeFileSync(archivePath, 'PK\x03\x04flight-ctrl-epro2', 'utf-8');
    const expectedHash = computeFileHash(archivePath);
    const store = new WorkflowStore(stateDir);

    const record = await executeScan({
      projectPath: archivePath,
      store,
      allowedRoots: [root],
      snapshotProvider: async (passedPath) => {
        assert.equal(passedPath.toLowerCase(), archivePath.toLowerCase());
        return makeMinimalSnapshot();
      },
    });

    assert.equal(record.projectId, 'flight_ctrl.epro2');
    assert.equal(record.sourceHash, expectedHash);
    assert.ok(record.findings.some((f) => f.ruleId === 'ELEC-PASSIVE-SINGLE-ENDED-OPEN'));
    assert.equal(existsSync(archivePath), true);
    assert.equal(computeFileHash(archivePath), expectedHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('native archive collection rejects changed EPRO and ZIP sources before dispatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ohmwatch-archive-digest-'));
  try {
    const archive = join(root, 'board.epro2');
    writeFileSync(archive, 'original');
    const expectedSourceHash = computeFileHash(archive);
    writeFileSync(archive, 'changed');
    const options = { enforceAllowedRoots: false, expectedSourceHash };
    await assert.rejects(collectSnapshotFromProject(archive, {
      ...options,
      archiveImporter: async () => assert.fail('Changed archive reached the importer'),
    }), /SOURCE_CHANGED_DURING_SCAN/);
    const zip = resolve('showcase/stm32f103-minidev/gerber/STM32F103_MiniDev_Rev2_Gerber.zip');
    await assert.rejects(collectSnapshotFromProject(zip, options), /SOURCE_CHANGED_DURING_SCAN/);
    await assert.rejects(collectSnapshotFromProject(zip, {
      ...options, expectedSourceHash: computeFileHash(zip),
    }), /ZIP/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
