// SPDX-License-Identifier: AGPL-3.0-only
export interface Rect { minX: number; minY: number; maxX: number; maxY: number }
export type PinSide = 'left' | 'right' | 'top' | 'bottom' | 'unknown';
export interface PinGeom { pinNumber: string; pinName: string; x: number; y: number; side: PinSide; length?: number }
export interface WirePlan { line: Array<[number, number]>; net?: string }
export interface NetFlagPlan { type: 'Power' | 'Ground'; net: string; x: number; y: number; rotation: number }
export interface NetLabelPlan { net: string; x: number; y: number; rotation: number }
export interface SafeZoneCursor {
  originX: number; originY: number; slotIndex: number; slotSpacingX: number; maxColumns: number; rowSpacingY: number;
}
export interface PinPassivePlacementDecision {
  mode: 'direct' | 'safe_zone';
  passiveAnchor: { x: number; y: number; rotation: number };
  pinStubWires: WirePlan[];
  pinStubLabels: NetLabelPlan[];
  signalNet: string;
}

export function rectsIntersect(a: Rect, b: Rect, margin = 0): boolean {
  return !(a.maxX + margin < b.minX || a.minX - margin > b.maxX || a.maxY + margin < b.minY || a.minY - margin > b.maxY);
}

export function isRegionClear(candidate: Rect, obstacles: readonly Rect[], margin = 5): boolean {
  return obstacles.every((obs) => !rectsIntersect(candidate, obs, margin));
}

export function outwardVector(side: PinSide): { dx: number; dy: number } {
  return side === 'left' ? { dx: -1, dy: 0 }
    : side === 'top' ? { dx: 0, dy: 1 }
    : side === 'bottom' ? { dx: 0, dy: -1 }
    : { dx: 1, dy: 0 };
}

export function computeOverallBounds(obstacles: readonly Rect[]): Rect {
  if (!obstacles.length) return { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of obstacles) {
    if (r.minX < minX) minX = r.minX;
    if (r.minY < minY) minY = r.minY;
    if (r.maxX > maxX) maxX = r.maxX;
    if (r.maxY > maxY) maxY = r.maxY;
  }
  return { minX, minY, maxX, maxY };
}

export function createSafeZoneCursor(obstacles: readonly Rect[]): SafeZoneCursor {
  const b = computeOverallBounds(obstacles);
  const snap10 = (v: number) => Math.ceil(v / 10) * 10;
  return { originX: snap10(b.maxX + 140), originY: snap10(b.maxY - 80), slotIndex: 0, slotSpacingX: 150, maxColumns: 4, rowSpacingY: 160 };
}

export function nextSafeZoneAnchor(cursor: SafeZoneCursor): { x: number; y: number } {
  const col = cursor.slotIndex % cursor.maxColumns;
  const row = Math.floor(cursor.slotIndex / cursor.maxColumns);
  cursor.slotIndex++;
  return { x: cursor.originX + col * cursor.slotSpacingX, y: cursor.originY - row * cursor.rowSpacingY };
}

export function planExposedPadGround(
  pin: PinGeom, obstacles: readonly Rect[],
): { wires: WirePlan[]; flags: NetFlagPlan[]; mode: 'direct' | 'extended' } {
  const mkRes = (mode: 'direct' | 'extended', line: Array<[number, number]>, fx: number, fy: number) => ({
    mode, wires: [{ line, net: 'GND' }], flags: [{ type: 'Ground' as const, net: 'GND', x: fx, y: fy, rotation: 0 }],
  });

  if (pin.side === 'bottom') {
    const endY = pin.y - 25;
    if (isRegionClear({ minX: pin.x - 15, maxX: pin.x + 15, minY: endY - 25, maxY: pin.y - 4 }, obstacles, 3)) {
      return mkRes('direct', [[pin.x, pin.y], [pin.x, endY]], pin.x, endY);
    }
    return mkRes('extended', [[pin.x, pin.y], [pin.x, pin.y - 50]], pin.x, pin.y - 50);
  }
  if (pin.side === 'left' || pin.side === 'right') {
    const { dx } = outwardVector(pin.side);
    for (const stub of [25, 45, 70]) {
      const turnX = pin.x + dx * stub, endY = pin.y - 25;
      const box = { minX: Math.min(pin.x + dx * 5, turnX - 14), maxX: Math.max(pin.x + dx * 5, turnX + 14), minY: endY - 22, maxY: pin.y + 8 };
      if (isRegionClear(box, obstacles, 3)) {
        return mkRes(stub === 25 ? 'direct' : 'extended', [[pin.x, pin.y], [turnX, pin.y], [turnX, endY]], turnX, endY);
      }
    }
    const fx = pin.x + dx * 30, fy = pin.y - 25;
    return mkRes('extended', [[pin.x, pin.y], [fx, pin.y], [fx, fy]], fx, fy);
  }
  const upY = pin.y + 20, rightX = pin.x + 25, endY = upY - 20;
  return mkRes('direct', [[pin.x, pin.y], [pin.x, upY], [rightX, upY], [rightX, endY]], rightX, endY);
}

export function planPinPassivePlacement(params: {
  pin: PinGeom; existingNet?: string; fallbackNetName: string; obstacles: readonly Rect[]; safeZoneCursor: SafeZoneCursor;
}): PinPassivePlacementDecision {
  const { pin, existingNet, fallbackNetName, obstacles, safeZoneCursor } = params;
  if (existingNet) {
    const a = nextSafeZoneAnchor(safeZoneCursor);
    return { mode: 'safe_zone', passiveAnchor: { ...a, rotation: 90 }, pinStubWires: [], pinStubLabels: [], signalNet: existingNet };
  }
  if (pin.side === 'left' || pin.side === 'right') {
    const { dx } = outwardVector(pin.side);
    const passiveX = pin.x + dx * 55, passiveY = pin.y - 25;
    const box = { minX: Math.min(pin.x + dx * 10, passiveX - 25), maxX: Math.max(pin.x + dx * 10, passiveX + 25), minY: passiveY - 60, maxY: pin.y + 20 };
    if (isRegionClear(box, obstacles, 8)) {
      return { mode: 'direct', passiveAnchor: { x: passiveX, y: passiveY, rotation: 90 }, pinStubWires: [], pinStubLabels: [], signalNet: fallbackNetName };
    }
  }
  const anchor = nextSafeZoneAnchor(safeZoneCursor);
  const pinStubWires: WirePlan[] = [], pinStubLabels: NetLabelPlan[] = [];
  if (pin.side === 'left' || pin.side === 'right') {
    const { dx } = outwardVector(pin.side);
    const est = Math.ceil(Math.max(45, fallbackNetName.length * 6 + 15) / 10) * 10;
    const endX = pin.x + dx * (dx < 0 ? est : Math.max(50, est));
    pinStubWires.push({ line: [[pin.x, pin.y], [endX, pin.y]] });
    pinStubLabels.push({ net: fallbackNetName, x: dx > 0 ? pin.x + 10 : endX + 2, y: pin.y, rotation: 0 });
  } else {
    const turnY = pin.y + outwardVector(pin.side).dy * 20;
    const endX = pin.x + Math.max(55, fallbackNetName.length * 6 + 15);
    pinStubWires.push({ line: [[pin.x, pin.y], [pin.x, turnY], [endX, turnY]] });
    pinStubLabels.push({ net: fallbackNetName, x: pin.x + 10, y: turnY, rotation: 0 });
  }
  return { mode: 'safe_zone', passiveAnchor: { ...anchor, rotation: 90 }, pinStubWires, pinStubLabels, signalNet: fallbackNetName };
}

export function buildPassiveConnections(params: {
  pins: readonly PinGeom[]; connectionKind: 'pull_down' | 'pull_up'; signalNet: string; railNet: string; directSourcePin?: PinGeom;
}): { wires: WirePlan[]; flags: NetFlagPlan[]; labels: NetLabelPlan[] } {
  if (params.pins.length < 2) throw new Error(`Expected 2-pin passive component, got ${params.pins.length} pins.`);
  const [topPin, botPin] = [...params.pins].sort((a, b) => b.y - a.y);
  const wires: WirePlan[] = [], flags: NetFlagPlan[] = [], labels: NetLabelPlan[] = [];

  if (params.connectionKind === 'pull_down') {
    if (params.directSourcePin) {
      const sp = params.directSourcePin;
      wires.push({ line: [[sp.x, sp.y], [topPin!.x, sp.y], [topPin!.x, topPin!.y]] });
    } else {
      const turnY = topPin!.y + 15;
      wires.push({ line: [[topPin!.x, topPin!.y], [topPin!.x, turnY], [topPin!.x + 55, turnY]] });
      labels.push({ net: params.signalNet, x: topPin!.x + 12, y: turnY, rotation: 0 });
    }
    const gndY = botPin!.y - 20;
    wires.push({ line: [[botPin!.x, botPin!.y], [botPin!.x, gndY]] });
    flags.push({ type: 'Ground', net: params.railNet, x: botPin!.x, y: gndY, rotation: 0 });
  } else {
    const pwrY = topPin!.y + 20;
    wires.push({ line: [[topPin!.x, topPin!.y], [topPin!.x, pwrY]] });
    flags.push({ type: 'Power', net: params.railNet, x: topPin!.x, y: pwrY, rotation: 0 });
    const turnY = botPin!.y - 15;
    wires.push({ line: [[botPin!.x, botPin!.y], [botPin!.x, turnY], [botPin!.x + 55, turnY]] });
    labels.push({ net: params.signalNet, x: botPin!.x + 12, y: turnY, rotation: 0 });
  }
  return { wires, flags, labels };
}
