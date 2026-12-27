// SPDX-License-Identifier: AGPL-3.0-only
import type { ReviewStage } from '../../../src/analyzer/ruleContract.ts';

export interface ScanRequest {
  projectPath?: string;
  gerberPath?: string;
  fabProfileId?: string;
  policyMode?: 'auto' | 'custom';
  presetName?: string;
  customPolicy?: unknown;
  stages?: ReviewStage[];
  reuseSnapshot?: boolean;
  forceFullRescan?: boolean;
  engine?: 'offline' | 'lceda';
  simPreflight?: boolean;
}
