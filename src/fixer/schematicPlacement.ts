// SPDX-License-Identifier: AGPL-3.0-only
export interface Rect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type PinSide = 'left' | 'right' | 'top' | 'bottom' | 'unknown';

export interface PinGeom {
  pinNumber: string;
  pinName: string;
  x: number;
  y: number;
  side: PinSide;
  length?: number;
}

export interface WirePlan {
  line: Array<[number, number]>;
  net?: string;
}

export interface NetFlagPlan {
  type: 'Power' | 'Ground';
  net: string;
  x: number;
  y: number;
  rotation: number;
}

export interface NetLabelPlan {
  net: string;
  x: number;
  y: number;
  rotation: number;
}

export interface SafeZoneCursor {
  originX: number;
  originY: number;
  slotIndex: number;
  slotSpacingX: number;
  maxColumns: number;
  rowSpacingY: number;
}

export function rectsIntersect(a: Rect, b: Rect, margin = 0): boolean {
  return !(
    a.maxX + margin < b.minX ||
    a.minX - margin > b.maxX ||
    a.maxY + margin < b.minY ||
    a.minY - margin > b.maxY
  );
}

export function isRegionClear(candidate: Rect, obstacles: readonly Rect[], margin = 5): boolean {
  for (const obs of obstacles) {
    if (rectsIntersect(candidate, obs, margin)) return false;
  }
  return true;
}

export function outwardVector(side: PinSide): { dx: number; dy: number } {
  switch (side) {
    case 'left':
      return { dx: -1, dy: 0 };
    case 'right':
      return { dx: 1, dy: 0 };
    case 'top':
      return { dx: 0, dy: 1 };
    case 'bottom':
      return { dx: 0, dy: -1 };
    default:
      return { dx: 1, dy: 0 };
  }
}

export function computeOverallBounds(obstacles: readonly Rect[]): Rect {
  if (obstacles.length === 0) {
    return { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of obstacles) {
    if (r.minX < minX) minX = r.minX;
    if (r.minY < minY) minY = r.minY;
    if (r.maxX > maxX) maxX = r.maxX;
    if (r.maxY > maxY) maxY = r.maxY;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Allocates a guaranteed obstacle-free "OhmWatch Safe Fix Zone" to the right of existing
 * schematic content, aligned on a clean 10-unit grid.
 */
export function createSafeZoneCursor(obstacles: readonly Rect[]): SafeZoneCursor {
  const bounds = computeOverallBounds(obstacles);
  const snap10 = (v: number) => Math.ceil(v / 10) * 10;
  return {
    originX: snap10(bounds.maxX + 140),
    originY: snap10(bounds.maxY - 80),
    slotIndex: 0,
    slotSpacingX: 150,
    maxColumns: 4,
    rowSpacingY: 160,
  };
}

export function nextSafeZoneAnchor(cursor: SafeZoneCursor): { x: number; y: number } {
  const col = cursor.slotIndex % cursor.maxColumns;
  const row = Math.floor(cursor.slotIndex / cursor.maxColumns);
  cursor.slotIndex++;
  return {
    x: cursor.originX + col * cursor.slotSpacingX,
    y: cursor.originY - row * cursor.rowSpacingY,
  };
}

/**
 * Plans wiring and Ground flag for `ground_exposed_pad`, strictly following EasyEDA Pro
 * `Ground` convention (`rotation = 0`: pin at top, body extending downward `-Y`).
 */
export function planExposedPadGround(
  pin: PinGeom,
  obstacles: readonly Rect[],
): { wires: WirePlan[]; flags: NetFlagPlan[]; mode: 'direct' | 'extended' } {
  const { dx, dy } = outwardVector(pin.side);

  // Bottom pin: go straight down and hang Ground(0) directly
  if (pin.side === 'bottom') {
    const endY = pin.y - 25;
    const directRect: Rect = { minX: pin.x - 15, maxX: pin.x + 15, minY: endY - 25, maxY: pin.y - 4 };
    if (isRegionClear(directRect, obstacles, 3)) {
      return {
        mode: 'direct',
        wires: [{ line: [[pin.x, pin.y], [pin.x, endY]], net: 'GND' }],
        flags: [{ type: 'Ground', net: 'GND', x: pin.x, y: endY, rotation: 0 }],
      };
    }
    const extY = pin.y - 50;
    return {
      mode: 'extended',
      wires: [{ line: [[pin.x, pin.y], [pin.x, extY]], net: 'GND' }],
      flags: [{ type: 'Ground', net: 'GND', x: pin.x, y: extY, rotation: 0 }],
    };
  }

  // Horizontal pins (left / right): extend outward then bend downward so Ground(0) hangs cleanly
  if (pin.side === 'left' || pin.side === 'right') {
    const tryStubs = [25, 45, 70];
    for (const stub of tryStubs) {
      const turnX = pin.x + dx * stub;
      const endY = pin.y - 25;
      const box: Rect = {
        minX: Math.min(pin.x + dx * 5, turnX - 14),
        maxX: Math.max(pin.x + dx * 5, turnX + 14),
        minY: endY - 22,
        maxY: pin.y + 8,
      };
      if (isRegionClear(box, obstacles, 3)) {
        return {
          mode: stub === 25 ? 'direct' : 'extended',
          wires: [
            {
              line: [
                [pin.x, pin.y],
                [turnX, pin.y],
                [turnX, endY],
              ],
              net: 'GND',
            },
          ],
          flags: [{ type: 'Ground', net: 'GND', x: turnX, y: endY, rotation: 0 }],
        };
      }
    }
    const fallbackX = pin.x + dx * 30;
    const fallbackY = pin.y - 25;
    return {
      mode: 'extended',
      wires: [
        {
          line: [
            [pin.x, pin.y],
            [fallbackX, pin.y],
            [fallbackX, fallbackY],
          ],
          net: 'GND',
        },
      ],
      flags: [{ type: 'Ground', net: 'GND', x: fallbackX, y: fallbackY, rotation: 0 }],
    };
  }

  // Top pin: extend upward, bend right, then hang Ground(0) downward (or upward rotated 180 if tight)
  const upY = pin.y + 20;
  const rightX = pin.x + 25;
  const endY = upY - 20;
  return {
    mode: 'direct',
    wires: [
      {
        line: [
          [pin.x, pin.y],
          [pin.x, upY],
          [rightX, upY],
          [rightX, endY],
        ],
        net: 'GND',
      },
    ],
    flags: [{ type: 'Ground', net: 'GND', x: rightX, y: endY, rotation: 0 }],
  };
}

export interface PinPassivePlacementDecision {
  mode: 'direct' | 'safe_zone';
  passiveAnchor: { x: number; y: number; rotation: number };
  /** Only emitted in safe_zone mode when the source pin is currently floating (no existing net). */
  pinStubWires: WirePlan[];
  pinStubLabels: NetLabelPlan[];
  signalNet: string;
}

/**
 * Hybrid avoidance planner for `attach_pin_passive`:
 * - If the pin already belongs to a net, place the passive cleanly in the Safe Fix Zone.
 * - If the pin is floating, check if an obstacle-free corridor exists outside the pin for direct
 *   local attachment; otherwise emit a short outward stub + horizontal NetLabel at the pin and
 *   place the passive cleanly in the Safe Fix Zone.
 */
export function planPinPassivePlacement(params: {
  pin: PinGeom;
  existingNet?: string;
  fallbackNetName: string;
  obstacles: readonly Rect[];
  safeZoneCursor: SafeZoneCursor;
}): PinPassivePlacementDecision {
  const { pin, existingNet, fallbackNetName, obstacles, safeZoneCursor } = params;

  if (existingNet) {
    const anchor = nextSafeZoneAnchor(safeZoneCursor);
    return {
      mode: 'safe_zone',
      passiveAnchor: { x: anchor.x, y: anchor.y, rotation: 90 },
      pinStubWires: [],
      pinStubLabels: [],
      signalNet: existingNet,
    };
  }

  // Check if local direct placement beside a horizontal pin has plenty of obstacle-free room
  if (pin.side === 'left' || pin.side === 'right') {
    const { dx } = outwardVector(pin.side);
    const passiveX = pin.x + dx * 55;
    const passiveY = pin.y - 25;
    const localBox: Rect = {
      minX: Math.min(pin.x + dx * 10, passiveX - 25),
      maxX: Math.max(pin.x + dx * 10, passiveX + 25),
      minY: passiveY - 60,
      maxY: pin.y + 20,
    };
    if (isRegionClear(localBox, obstacles, 8)) {
      return {
        mode: 'direct',
        passiveAnchor: { x: passiveX, y: passiveY, rotation: 90 },
        pinStubWires: [],
        pinStubLabels: [],
        signalNet: fallbackNetName,
      };
    }
  }

  // Cramped pin neighborhood (typical on dense QFP/QFN MCUs): short outward stub + horizontal NetLabel
  const anchor = nextSafeZoneAnchor(safeZoneCursor);
  const stubWires: WirePlan[] = [];
  const stubLabels: NetLabelPlan[] = [];

  if (pin.side === 'left' || pin.side === 'right') {
    const { dx } = outwardVector(pin.side);
    const estimatedTextWidth = Math.max(45, fallbackNetName.length * 6 + 15);
    const stubLen = dx < 0 ? Math.ceil(estimatedTextWidth / 10) * 10 : Math.max(50, Math.ceil(estimatedTextWidth / 10) * 10);
    const endX = pin.x + dx * stubLen;
    stubWires.push({ line: [[pin.x, pin.y], [endX, pin.y]] });
    // EasyEDA NetLabel is left-anchored (text grows +X): on left pins anchor at far-left tip so text ends before pin.x
    const labelX = dx > 0 ? pin.x + 10 : endX + 2;
    stubLabels.push({ net: fallbackNetName, x: labelX, y: pin.y, rotation: 0 });
  } else {
    const { dy } = outwardVector(pin.side);
    const turnY = pin.y + dy * 20;
    const endX = pin.x + Math.max(55, fallbackNetName.length * 6 + 15);
    stubWires.push({
      line: [
        [pin.x, pin.y],
        [pin.x, turnY],
        [endX, turnY],
      ],
    });
    stubLabels.push({ net: fallbackNetName, x: pin.x + 10, y: turnY, rotation: 0 });
  }

  return {
    mode: 'safe_zone',
    passiveAnchor: { x: anchor.x, y: anchor.y, rotation: 90 },
    pinStubWires: stubWires,
    pinStubLabels: stubLabels,
    signalNet: fallbackNetName,
  };
}

/**
 * Given the exact verified pin coordinates of a newly placed 2-pin vertical passive component
 * (obtained from `SCH_SourcePin.getGeometry`), generates exact zero-rounding wires, power/ground
 * flag, and horizontal net label (or direct wire to source pin).
 */
export function buildPassiveConnections(params: {
  pins: readonly PinGeom[];
  connectionKind: 'pull_down' | 'pull_up';
  signalNet: string;
  railNet: string;
  directSourcePin?: PinGeom;
}): { wires: WirePlan[]; flags: NetFlagPlan[]; labels: NetLabelPlan[] } {
  if (params.pins.length < 2) {
    throw new Error(`Expected 2-pin passive component, got ${params.pins.length} pins.`);
  }
  // Order by Y: topPin has larger Y (+Y is UP in EasyEDA Pro schematic coordinates)
  const sorted = [...params.pins].sort((a, b) => b.y - a.y);
  const topPin = sorted[0];
  const botPin = sorted[1];

  const wires: WirePlan[] = [];
  const flags: NetFlagPlan[] = [];
  const labels: NetLabelPlan[] = [];

  if (params.connectionKind === 'pull_down') {
    // Top pin -> signal (either direct wire to source pin or outward horizontal stub + NetLabel)
    if (params.directSourcePin) {
      const sp = params.directSourcePin;
      wires.push({
        line: [
          [sp.x, sp.y],
          [topPin.x, sp.y],
          [topPin.x, topPin.y],
        ],
      });
    } else {
      const turnY = topPin.y + 15;
      const endX = topPin.x + 55;
      wires.push({
        line: [
          [topPin.x, topPin.y],
          [topPin.x, turnY],
          [endX, turnY],
        ],
      });
      labels.push({ net: params.signalNet, x: topPin.x + 12, y: turnY, rotation: 0 });
    }
    // Bottom pin -> wire straight down -> Ground(0) (flag itself names the net; omit redundant wire label)
    const gndY = botPin.y - 20;
    wires.push({ line: [[botPin.x, botPin.y], [botPin.x, gndY]] });
    flags.push({ type: 'Ground', net: params.railNet, x: botPin.x, y: gndY, rotation: 0 });
  } else {
    // pull_up: Top pin -> wire straight up -> Power(0) (flag itself names the net)
    const pwrY = topPin.y + 20;
    wires.push({ line: [[topPin.x, topPin.y], [topPin.x, pwrY]] });
    flags.push({ type: 'Power', net: params.railNet, x: topPin.x, y: pwrY, rotation: 0 });

    // Bottom pin -> wire down -> horizontal right stub -> horizontal NetLabel(0)
    const turnY = botPin.y - 15;
    const endX = botPin.x + 55;
    wires.push({
      line: [
        [botPin.x, botPin.y],
        [botPin.x, turnY],
        [endX, turnY],
      ],
    });
    labels.push({ net: params.signalNet, x: botPin.x + 12, y: turnY, rotation: 0 });
  }

  return { wires, flags, labels };
}
