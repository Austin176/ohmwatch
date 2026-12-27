// SPDX-License-Identifier: AGPL-3.0-only
import type { ScanRecord } from '../types/workbench.ts';
import { statusMessage } from './updateState.ts';

export function scanRequest(projectPath: string, scan: Pick<ScanRecord, 'scanId' | 'sourceHash'> | null) {
  return { projectPath, scanId: scan?.scanId, sourceHash: scan?.sourceHash };
}

export function scanConflict(locale: 'zh' | 'en', status: number, code: unknown) {
  if (status === 409) return statusMessage(locale, code === 'source_changed' ? 'source_changed' : 'stale_scan');
}
