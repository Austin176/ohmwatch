// SPDX-License-Identifier: AGPL-3.0-only

import type { ComponentPin, ProjectNet } from './lcedaCollector.ts';

// One registry per board. Only qualify colliding labels, keeping unique names
// readable and reserving every explicit name before assigning generated ones.
export class BoardNets {
  private groups = new Map<string, Map<string, {pins: ComponentPin[]; endpoints: ProjectNet['pins']}>>();

  add(pin: ComponentPin, uniqueId: string, designator: string, scope: string) {
    if (!pin.net) return;
    let scopes = this.groups.get(pin.net);
    if (!scopes) this.groups.set(pin.net, scopes = new Map());
    let group = scopes.get(scope);
    if (!group) scopes.set(scope, group = {pins: [], endpoints: []});
    group.pins.push(pin);
    group.endpoints.push({uniqueId, designator, pinNumber: pin.number, pinName: pin.name});
  }

  finish(): ProjectNet[] {
    const used = new Set(this.groups.keys()), nets: ProjectNet[] = [];
    for (const [label, scopes] of this.groups) for (const [scope, group] of scopes) {
      let name = label;
      if (scopes.size > 1 && scope !== 'global') {
        name = label + '@' + scope;
        while (used.has(name)) name += '_';
        used.add(name);
        for (const pin of group.pins) pin.net = name;
      }
      nets.push({name, pins: group.endpoints});
    }
    return nets.sort((a,b) => a.name.localeCompare(b.name));
  }
}

export const SCHEMATIC_POINT_TOLERANCE = 2;
export const NON_COMPONENT_SYMBOL_DOCTYPES = new Set([18, 19, 20, 21, 22, 23]);
export const NET_MARKER_SYMBOL_DOCTYPES = new Set([18, 19]);

export interface SchematicPoint {
  x: number;
  y: number;
}

export interface SchematicSegment {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export interface SchematicWireInput {
  segments: SchematicSegment[];
  netNames: Set<string>;
  global?: boolean;
}

export interface SchematicNetMarkerInput {
  label: string;
  global?: boolean;
  points: SchematicPoint[];
}

export interface SchematicPinInput {
  designator: string;
  pinNumber: string;
  pos: SchematicPoint | null;
  missingSymbol?: boolean;
}

export interface SolvedPageNets {
  pinNets: string[];
  scopes: string[];
  // Physical fragments only. These IDs must never become global net names.
  localWires: Map<number, {page:number; wire:number; labels:string[]; count:number}>;
  uncertainPinIndices: number[];
  conflictingNetLabelCount: number;
  totalWireSegments: number;
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function pointToSegmentDistance(pt: SchematicPoint, seg: SchematicSegment): number {
  const dx = seg.endX - seg.startX;
  const dy = seg.endY - seg.startY;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(pt.x - seg.startX, pt.y - seg.startY);
  const t = Math.max(0, Math.min(1, ((pt.x - seg.startX) * dx + (pt.y - seg.startY) * dy) / len2));
  return Math.hypot(pt.x - (seg.startX + t * dx), pt.y - (seg.startY + t * dy));
}

function computeWireBBox(w: SchematicWireInput): BBox | null {
  if (w.segments.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of w.segments) {
    if (s.startX < minX) minX = s.startX;
    if (s.endX < minX) minX = s.endX;
    if (s.startX > maxX) maxX = s.startX;
    if (s.endX > maxX) maxX = s.endX;
    if (s.startY < minY) minY = s.startY;
    if (s.endY < minY) minY = s.endY;
    if (s.startY > maxY) maxY = s.startY;
    if (s.endY > maxY) maxY = s.endY;
  }
  return {
    minX: minX - SCHEMATIC_POINT_TOLERANCE,
    minY: minY - SCHEMATIC_POINT_TOLERANCE,
    maxX: maxX + SCHEMATIC_POINT_TOLERANCE,
    maxY: maxY + SCHEMATIC_POINT_TOLERANCE,
  };
}

function bboxOverlaps(a: BBox | null, b: BBox | null): boolean {
  if (!a || !b) return false;
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function pointInBBox(pt: SchematicPoint, b: BBox | null): boolean {
  if (!b) return false;
  return pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY;
}

/**
 * Shared Union-Find connectivity solver for EasyEDA Pro v1 (.esch) and v2 (.epru/.esch2) schematic pages.
 * Connects wires, pins, direct pin-to-pin contacts, and net markers, synthesizes implicit multi-pin nets,
 * and flags conflicting-label / missing-symbol pins as uncertain rather than falsely reporting them open.
 */
export function solvePageSchematicNets(
  boardPageIndex: number,
  wires: SchematicWireInput[],
  markers: SchematicNetMarkerInput[],
  pins: SchematicPinInput[],
): SolvedPageNets {
  const wireCount = wires.length;
  const wireBBoxes = wires.map(computeWireBBox);
  const totalWireSegments = wires.reduce((s, w) => s + w.segments.length, 0);

  const touchesWire = (pt: SchematicPoint, wIdx: number): boolean =>
    pointInBBox(pt, wireBBoxes[wIdx]!) &&
    wires[wIdx]!.segments.some((seg) => pointToSegmentDistance(pt, seg) <= SCHEMATIC_POINT_TOLERANCE);

  const wiresTouch = (aIdx: number, bIdx: number): boolean =>
    bboxOverlaps(wireBBoxes[aIdx]!, wireBBoxes[bIdx]!) &&
    wires[aIdx]!.segments.some(
      (s) => touchesWire({ x: s.startX, y: s.startY }, bIdx) || touchesWire({ x: s.endX, y: s.endY }, bIdx),
    );

  const parents = Array.from({ length: wireCount + pins.length }, (_, i) => i);
  const findRoot = (i: number): number => {
    let r = i;
    while (parents[r] !== r) r = parents[r]!;
    while (parents[i] !== i) {
      const n = parents[i]!;
      parents[i] = r;
      i = n;
    }
    return r;
  };
  const union = (a: number, b: number) => {
    const ra = findRoot(a), rb = findRoot(b);
    if (ra !== rb) parents[rb] = ra;
  };

  for (let i = 0; i < wireCount; i++) {
    for (let j = i + 1; j < wireCount; j++) {
      if (wiresTouch(i, j) || wiresTouch(j, i)) union(i, j);
    }
  }

  for (let p = 0; p < pins.length; p++) {
    const pos = pins[p]!.pos;
    if (!pos) continue;
    for (let w = 0; w < wireCount; w++) {
      if (touchesWire(pos, w)) union(wireCount + p, w);
    }
    for (let p2 = p + 1; p2 < pins.length; p2++) {
      const pos2 = pins[p2]!.pos;
      if (pos2 && Math.hypot(pos.x - pos2.x, pos.y - pos2.y) <= SCHEMATIC_POINT_TOLERANCE) {
        union(wireCount + p, wireCount + p2);
      }
    }
  }

  const globalRoots = new Set<number>();
  const labelsByRoot = new Map<number, Set<string>>();
  const addLabel = (root: number, label: string) => {
    const trimmed = label.trim();
    if (!trimmed) return;
    let s = labelsByRoot.get(root);
    if (!s) labelsByRoot.set(root, (s = new Set<string>()));
    s.add(trimmed);
  };

  wires.forEach((w, i) => {
    if (w.global) globalRoots.add(findRoot(i));
    for (const lbl of w.netNames) addLabel(findRoot(i), lbl);
  });

  for (const marker of markers) {
    for (const pt of marker.points) {
      for (let w = 0; w < wireCount; w++) {
        if (touchesWire(pt, w)) {
          addLabel(findRoot(w), marker.label);
          if (marker.global) globalRoots.add(findRoot(w));
        }
      }
      for (let p = 0; p < pins.length; p++) {
        const pos = pins[p]!.pos;
        if (pos && Math.hypot(pos.x - pt.x, pos.y - pt.y) <= SCHEMATIC_POINT_TOLERANCE) {
          addLabel(findRoot(wireCount + p), marker.label);
          if (marker.global) globalRoots.add(findRoot(wireCount + p));
        }
      }
    }
  }

  const conflictingRoots = new Set<number>();
  for (const [root, lbls] of labelsByRoot.entries()) {
    if (lbls.size > 1) conflictingRoots.add(root);
  }

  const pinCountByRoot = new Map<number, number>();
  for (let p = 0; p < pins.length; p++) {
    if (!pins[p]!.pos) continue;
    const root = findRoot(wireCount + p);
    pinCountByRoot.set(root, (pinCountByRoot.get(root) ?? 0) + 1);
  }

  const scopes = pins.map(() => 'P' + boardPageIndex);
  const pinNets: string[] = [];
  const uncertainPinIndices: number[] = [];
  for (let p = 0; p < pins.length; p++) {
    const pin = pins[p]!;
    if (!pin.pos) {
      pinNets.push('');
      if (pin.missingSymbol) uncertainPinIndices.push(p);
      continue;
    }
    const root = findRoot(wireCount + p);
    const labels = labelsByRoot.get(root);
    if (conflictingRoots.has(root) || pin.missingSymbol) {
      uncertainPinIndices.push(p);
      pinNets.push('');
    } else if (labels && labels.size === 1) {
      if (globalRoots.has(root)) scopes[p] = 'global';
      pinNets.push([...labels][0]!);
    } else if ((!labels || labels.size === 0) && (pinCountByRoot.get(root) ?? 0) >= 2) {
      scopes[p] = 'anonymous' + boardPageIndex;
      pinNets.push(`$N_P${boardPageIndex}_${root}`);
    } else {
      pinNets.push('');
    }
  }

  const localWires: SolvedPageNets['localWires'] = new Map();
  const roots = new Map<number,number[]>();
  for (let i=0;i<wireCount;i++){
    const key=findRoot(i), entries=roots.get(key)??[];
    entries.push(i);
    roots.set(key,entries);
  }
  for (let i=0;i<pins.length;i++){
    if(pinNets[i] || pins[i]!.missingSymbol || !pins[i]!.pos)continue;
    const root=findRoot(wireCount+i), ids=roots.get(root);
    if(ids?.length!==1)continue;
    const wire=ids[0]!, segs=wires[wire]!.segments;
    if(!segs.length||segs.length>64)continue;
    const labels=[...(labelsByRoot.get(root)??[])], count=pinCountByRoot.get(root)!;
    if(!((count===1&&!labels.length&&segs.length===1)||(count===2&&labels.length===2&&(wires[wire]!.netNames.size===2||wires[wire]!.netNames.size===0))))continue;
    // Require actual coincident endpoints, not proximity or a shared WIRE id.
    const vertices=segs.map(s=>[[s.startX,s.startY],[s.endX,s.endY]] as const);
    const pos=pins[i]!.pos!;
    const points:Array<[number,number]>=[[pos.x,pos.y]];
    const unseen=new Set(vertices);
    for(const [x,y] of points) for(const line of unseen){
      if(line.some(([a,b])=>Math.hypot(a-x,b-y)<1e-6)){
        unseen.delete(line);
        for(const [a,b] of line)points.push([a,b]);
      }
    }
    if(!unseen.size&&points.some(([a,b])=>Math.hypot(a-pos.x,b-pos.y)>1e-6))
      localWires.set(i,{page:boardPageIndex,wire,labels,count});
  }

  return {
    localWires,
    pinNets, scopes,
    uncertainPinIndices,
    conflictingNetLabelCount: conflictingRoots.size,
    totalWireSegments,
  };
}
