// SPDX-License-Identifier: AGPL-3.0-only
import { cpSync, lstatSync, mkdtempSync, renameSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { validateSourceFile, type listSessions } from '../cli/lceda.ts';
import { computeDirectoryHash, computeFileHash } from '../security/integrity.ts';
import { collectRegularFilesNoSymlinks } from '../security/pathGuard.ts';
import type { IsolatedProjectCopy } from '../security/workspace.ts';

export async function assertEditorIdle(probe: typeof listSessions): Promise<void> {
  let sessions;
  try { sessions = await probe(true); }
  catch { throw new Error('[SESSION_UNKNOWN] 无法确认编辑器状态，请启动嘉立创专业版并运行 lceda-pro session list 后重试。'); }
  // Unsaved and cloud documents may have no reliable path. Do not infer safety from a path mismatch.
  if (sessions.length) throw new Error('[EDITOR_ACTIVE] 存在活跃会话，可能含未保存修改。请保存工程、关闭所有编辑会话并重新扫描。');
}

function assertDigest(dir: string, expected: string): void {
  if (computeDirectoryHash(dir) !== expected)
    throw new Error('[SOURCE_CHANGED] 工程目录 SHA-256 指纹已变化，请停止外部写入，重新扫描并审批。');
}

function manifest(dir: string) {
  return new Map(collectRegularFilesNoSymlinks(dir).map(file => [relative(dir, file), computeFileHash(file)]));
}

// Detect replace-and-restore edits even when the bytes match again by the time we read them.
function fileIdentity(dir: string) {
  return [dir, ...collectRegularFilesNoSymlinks(dir).sort()].map(file => {
    const st = lstatSync(file, { bigint: true });
    return [relative(dir, file), st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('\0');
  }).join('\0');
}

// The aligned isolated project stays pristine. Only a private sibling transaction is writable.
// Rollback detaches that entire transaction in one same-volume rename, without a restore gap.
export function prepareGuardedWrite(copy: IsolatedProjectCopy, sourceDir: string) {
  const sourceIdentity = fileIdentity(sourceDir);
  const backupHash = computeDirectoryHash(copy.rootDir);
  const baseline = manifest(copy.rootDir);
  const transaction = mkdtempSync(join(copy.containerDir, 'pending-'));
  const rootDir = join(transaction, basename(copy.rootDir));
  cpSync(copy.rootDir, rootDir, { recursive: true, verbatimSymlinks: true });
  const eprj3File = join(rootDir, basename(copy.eprj3File));
  const candidateIdentity = fileIdentity(rootDir);
  const checkOriginals = () => {
    assertDigest(copy.rootDir, backupHash);
    assertDigest(sourceDir, copy.sourceHash);
    if (fileIdentity(sourceDir) !== sourceIdentity)
      throw new Error('[SOURCE_CHANGED] 源工程文件身份或时间戳已变化，请保存并关闭编辑器后重新扫描。');
  };
  return {
    rootDir, eprj3File, backupHash,
    assertReady() {
      assertDigest(rootDir, backupHash);
      if (fileIdentity(rootDir) !== candidateIdentity)
        throw new Error('[SOURCE_CHANGED] 隔离工程在写前被外部修改，请关闭编辑器并重新审批。');
      checkOriginals();
    },
    async reconcile(validate = validateSourceFile) {
      const digest = computeDirectoryHash(rootDir);
      const current = manifest(rootDir);
      for (const [path, hash] of baseline) {
        if (current.get(path) === hash) continue;
        // Current approvals are schematic-only. Even a sub-resolution PCB edit is out of scope.
        if (!current.has(path) || !/\.esch2$/i.test(path))
          throw new Error(`[WRITE_SCOPE] 越界修改或删除 ${path}，请检查审批范围。`);
        const result = await validate(join(rootDir, path));
        if (!result.ok || result.problemCount !== 0)
          throw new Error(`[FORMAT_INVALID] ${path} 格式校验失败，请在编辑器检查文件后重试。`);
      }
      if (current.size !== baseline.size) throw new Error('[WRITE_SCOPE] 工程中存在未经批准的新增文件，请核对写入范围。');
      assertDigest(rootDir, digest);
      checkOriginals();
      return digest;
    },
    assertPublishable(digest: string) {
      assertDigest(rootDir, digest);
      checkOriginals();
    },
    rollback() {
      renameSync(transaction, join(copy.containerDir, 'rejected'));
      assertDigest(copy.rootDir, backupHash);
      return backupHash;
    },
  };
}
