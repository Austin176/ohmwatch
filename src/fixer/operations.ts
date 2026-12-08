// SPDX-License-Identifier: AGPL-3.0-only
import {
  isSupportedPassivePackage,
  type PassivePartSpec,
  type PassiveRole,
} from './passiveCatalog.ts';

export type FixOperationKind =
  | 'assign_designator'
  | 'ground_exposed_pad'
  | 'attach_pin_passive'
  | 'add_i2c_pullup';

export const ALL_FIX_OPERATION_KINDS: readonly FixOperationKind[] = [
  'assign_designator',
  'ground_exposed_pad',
  'attach_pin_passive',
  'add_i2c_pullup',
] as const;

export interface AssignDesignatorOperation {
  id: string;
  kind: 'assign_designator';
  componentId: string;
  expectedBefore: string;
  after: string;
  findingId: string;
}

export interface GroundExposedPadOperation {
  id: string;
  kind: 'ground_exposed_pad';
  componentId: string;
  designator: string;
  pinNumber: string;
  pinName: string;
  targetNet: 'GND';
  findingId: string;
}

export interface AttachPinPassiveOperation {
  id: string;
  kind: 'attach_pin_passive';
  componentId: string;
  designator: string;
  pinNumber: string;
  pinName: string;
  existingNet?: string;
  fallbackNetName: string;
  targetRailNet: string;
  passiveRole: PassiveRole;
  newDesignator: string;
  part: PassivePartSpec;
  placementMode?: 'hybrid' | 'safe-zone-only';
  findingId: string;
  rationale: string;
}

export interface AddI2cPullupOperation {
  id: string;
  kind: 'add_i2c_pullup';
  targetNet: string;
  pullupRailNet: string;
  passiveRole: 'res_4k7' | 'res_2k2';
  newDesignator: string;
  part: PassivePartSpec;
  findingId: string;
  rationale: string;
}

export type FixOperation =
  | AssignDesignatorOperation
  | GroundExposedPadOperation
  | AttachPinPassiveOperation
  | AddI2cPullupOperation;

export function isFixOperationKind(value: string): value is FixOperationKind {
  return (ALL_FIX_OPERATION_KINDS as readonly string[]).includes(value);
}

const VALID_DESIGNATOR_RE = /^[A-Za-z]+\d+$/;
const VALID_LCSC_RE = /^C\d{3,10}$/;
const VALID_NET_RE = /^[A-Za-z0-9_+./#-]{1,64}$/;
const VALID_ROLES = new Set<PassiveRole>(['res_10k', 'res_4k7', 'res_2k2', 'res_5k1', 'cap_100n']);

function assertValidPassivePart(part: unknown, context: string): void {
  const p = part as Partial<PassivePartSpec> | undefined;
  if (
    !p ||
    typeof p !== 'object' ||
    !VALID_ROLES.has(p.role as PassiveRole) ||
    !isSupportedPassivePackage(String(p.package ?? '')) ||
    !VALID_LCSC_RE.test(String(p.lcscId ?? '')) ||
    !p.partNumber ||
    !p.value ||
    !p.ratedVoltage ||
    (p.designatorPrefix !== 'R' && p.designatorPrefix !== 'C')
  ) {
    throw new Error(`Security error [INVALID_OPERATION]: invalid passive part spec in ${context}.`);
  }
}

/**
 * Fail-closed validator invoked by `assertValidPlanIntegrity()` before approval or apply.
 * Rejects unknown operation kinds, invalid designators, malformed LCSC IDs, or unsafe net names.
 */
export function validateFixOperation(rawOp: unknown): void {
  if (!rawOp || typeof rawOp !== 'object') {
    throw new Error('Security error [INVALID_OPERATION]: operation must be an object.');
  }
  const op = rawOp as Partial<FixOperation>;
  if (!op.id || typeof op.id !== 'string' || !op.findingId || typeof op.findingId !== 'string') {
    throw new Error('Security error [INVALID_OPERATION]: operation missing id or findingId.');
  }

  switch (op.kind) {
    case 'assign_designator': {
      if (!op.componentId || !op.after || !VALID_DESIGNATOR_RE.test(op.after)) {
        throw new Error(
          `Security error [INVALID_OPERATION]: invalid designator assignment "${String(op.after ?? '')}".`,
        );
      }
      return;
    }
    case 'ground_exposed_pad': {
      if (!op.componentId || !op.designator || !op.pinNumber || op.targetNet !== 'GND') {
        throw new Error(
          `Security error [INVALID_OPERATION]: invalid ground_exposed_pad operation "${op.id}".`,
        );
      }
      return;
    }
    case 'attach_pin_passive': {
      if (
        !op.componentId ||
        !op.designator ||
        !op.pinNumber ||
        !op.newDesignator ||
        !VALID_DESIGNATOR_RE.test(op.newDesignator) ||
        !op.fallbackNetName ||
        !VALID_NET_RE.test(op.fallbackNetName) ||
        !op.targetRailNet ||
        !VALID_NET_RE.test(op.targetRailNet) ||
        !VALID_ROLES.has(op.passiveRole as PassiveRole)
      ) {
        throw new Error(
          `Security error [INVALID_OPERATION]: invalid attach_pin_passive operation "${op.id}".`,
        );
      }
      assertValidPassivePart(op.part, op.id);
      return;
    }
    case 'add_i2c_pullup': {
      if (
        !op.targetNet ||
        !VALID_NET_RE.test(op.targetNet) ||
        !op.pullupRailNet ||
        !VALID_NET_RE.test(op.pullupRailNet) ||
        (op.passiveRole !== 'res_4k7' && op.passiveRole !== 'res_2k2') ||
        !op.newDesignator ||
        !VALID_DESIGNATOR_RE.test(op.newDesignator)
      ) {
        throw new Error(
          `Security error [INVALID_OPERATION]: invalid add_i2c_pullup operation "${op.id}".`,
        );
      }
      assertValidPassivePart(op.part, op.id);
      return;
    }
    default:
      throw new Error(
        `Security error [UNSUPPORTED_OPERATION]: operation kind "${String((rawOp as { kind?: unknown }).kind)}" is prohibited.`,
      );
  }
}

export function isSchematicAdditivePlan(operations: readonly FixOperation[]): boolean {
  return operations.some((op) => op.kind !== 'assign_designator');
}

export function formatOperationSummary(op: FixOperation): string {
  switch (op.kind) {
    case 'assign_designator':
      return `[${op.kind}] ${op.id}: ${op.componentId} (${op.expectedBefore} -> ${op.after})`;
    case 'ground_exposed_pad':
      return `[${op.kind}] ${op.id}: ${op.designator}.${op.pinName || 'EP'}(#${op.pinNumber}) -> GND (顺引脚方向外挂 GND 标识)`;
    case 'attach_pin_passive': {
      const connMode = op.existingNet
        ? `安全区 NetPort(${op.existingNet})`
        : `引脚外侧空位直连 / 拥挤时退避至安全区 NetPort(${op.fallbackNetName})`;
      return (
        `[${op.kind}] ${op.id}: ${op.designator}.${op.pinName}(#${op.pinNumber}) -> ` +
        `新增 ${op.newDesignator} ${op.part.value} (${op.part.package} / ${op.part.lcscId} / 耐压 ${op.part.ratedVoltage}) -> ${op.targetRailNet} | 落点: ${connMode}`
      );
    }
    case 'add_i2c_pullup':
      return (
        `[${op.kind}] ${op.id}: I2C 网络 ${op.targetNet} -> ` +
        `新增 ${op.newDesignator} ${op.part.value} (${op.part.package} / ${op.part.lcscId} / 耐压 ${op.part.ratedVoltage}) 上拉至 ${op.pullupRailNet} | 落点: 空白安全区 NetPort(${op.targetNet})`
      );
  }
}
