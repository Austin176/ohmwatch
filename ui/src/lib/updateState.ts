// SPDX-License-Identifier: AGPL-3.0-only
const invalidArchive = ['工程包损坏或不完整，请从原工程重新导出 .epro2 文件。', 'The project archive is damaged or incomplete. Export a new .epro2 file from the source project.'] as const;
const noEvidence = ['没有读到可检查的电路数据，请确认工程包含原理图或 PCB 后重新导出。', 'No usable offline circuit data. Include the schematic or PCB and export again.'] as const;
const messages = {
  manifest_missing: ['请选择含 .eprj3 清单的工程目录。', 'Select a project folder containing an .eprj3 manifest.'],
  ambiguous_project: ['请将每个工程放入单独目录。', 'Put each project in a separate folder.'],
  unsupported_project: ['请选择工程清单、工程归档或 Gerber 文件。', 'Select a project manifest, project archive or Gerber input.'],
  invalid_archive: ['归档损坏、不完整或超出大小限制，请检查大小并重新导出。', 'The archive is damaged, incomplete or too large. Check its size and export it again.'],
  invalid_gerber: ['请检查 Gerber 目录或重新导出 Gerber ZIP 文件。', 'Check the Gerber folder or export a new Gerber ZIP file.'],
  offline_no_evidence: noEvidence,
  EPRO2_ARCHIVE_SIZE_INVALID: ['工程包不完整或超过大小限制，请重新导出 .epro2 文件。', 'The archive is incomplete or too large. Export a new .epro2 file.'],
  EPRO2_ZIP_DIRECTORY_MISSING: invalidArchive,
  EPRO2_ZIP_DIRECTORY_CORRUPT: invalidArchive,
  CORRUPT_ARCHIVE: invalidArchive,
  OFFLINE_NO_EVIDENCE: noEvidence,
  up_to_date: ['已是最新版本', 'Up to date'],
  update_available: ['发现新版本', 'Update available'],
  no_matching_asset: ['新版本缺少适用的更新包或校验清单', 'No compatible package with checksums is available for the new version.'],
  invalid_release_tag: ['发布版本号无效', 'Invalid release tag.'],
  not_stable: ['未找到可用的正式版', 'No stable release found.'],
  rate_limited: ['GitHub 请求受限，请稍后重试', 'GitHub rate limit reached. Try again later.'],
  timeout: ['检查更新超时', 'Update check timed out.'],
  offline: ['当前离线，请检查网络连接', 'Offline. Check your connection.'],
  network_error: ['无法获取更新信息，请稍后重试', 'Could not retrieve update information. Try again later.'],
  verified: ['更新包已通过 SHA-256 校验', 'Package verified with SHA-256.'],
  install_ready: ['安装包已通过校验和签名验证，可以安装', 'Checksum and signature verified. Ready to install.'],
  verification_failed: ['下载的文件未通过验证，请勿安装', 'Downloaded file could not be verified. Do not install it.'],
  invalid_checksum: ['校验清单缺失或冲突', 'Missing or conflicting checksum.'],
  signature_rejected: ['签名策略拒绝了此安装包', 'Signature policy rejected this installer.'],
  install_rejected: ['安装凭据、完整性或签名复核失败，请重新下载', 'Installer authorization, integrity or signature check failed. Download again.'],
  download_failed: ['更新包下载失败，请重试', 'Download failed. Try again.'],
  install_failed: ['无法启动安装器', 'Could not start the installer.'],
  not_found: ['未找到请求的接口或资源', 'Requested endpoint or resource not found.'],
  invalid_field: ['请求字段无效，请检查输入', 'Invalid request field. Check your input.'],
  invalid_request: ['请求格式无效，请检查输入', 'Invalid request. Check your input.'],
  project_missing: ['工程路径不存在', 'Project path not found.'],
  gerber_missing: ['Gerber 路径不存在', 'Gerber path not found.'],
  invalid_policy: ['请检查自定义策略', 'Check the custom policy.'],
  stale_scan: ['扫描已更新，请重新选择当前扫描', 'Scan changed. Select the current scan again.'],
  source_changed: ['工程已变化，请重新扫描', 'Project changed. Scan again.'],
  scan_failed: ['请检查工程和扫描引擎后重试', 'Check the project and scan engine, then retry.'],
  scan_connection: ['无法连接扫描服务', 'Cannot reach the scan service.'],
} as const;

export type MessageCode = keyof typeof messages;

export function messageCode(code: unknown, fallback: MessageCode, httpStatus?: number): MessageCode {
  if (httpStatus === 404) return 'not_found';
  return typeof code === 'string' && Object.hasOwn(messages, code) ? code as MessageCode : fallback;
}

// The server may wrap an importer code in a generic request_failed error.
// Only surface known codes, never arbitrary paths or exception text.
export function scanMessageCode(code: unknown, detail: unknown, status: number): MessageCode {
  const fallback = messageCode(code, 'scan_failed', status);
  if (fallback !== 'scan_failed' || typeof detail !== 'string') return fallback;
  for (const token of detail.match(/\b[A-Z][A-Z0-9_]+\b/g) ?? []) {
    if (Object.hasOwn(messages, token)) return token as MessageCode;
  }
  return fallback;
}

export function statusMessage(locale: 'zh' | 'en', code: MessageCode) {
  return messages[code][locale === 'zh' ? 0 : 1];
}

export function downloadStatus(verified: unknown, kind: 'msi' | 'portable', installId?: string) {
  if (verified !== true || (kind === 'msi' && !installId)) return 'verification_failed';
  return kind === 'msi' ? 'install_ready' : 'verified';
}

export function createUpdateChecks() {
  let epoch = 0;
  let manualPending = false;
  return (silent: boolean, autoEnabled: boolean) => {
    if (silent && (!autoEnabled || manualPending)) return null;
    const id = ++epoch;
    manualPending = !silent;
    return {
      finish(hasUpdate: boolean) {
        if (id !== epoch) return null;
        manualPending = false;
        return { openModal: !silent && hasUpdate };
      },
    };
  };
}
