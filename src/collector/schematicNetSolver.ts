// SPDX-License-Identifier: AGPL-3.0-only

import type { ComponentPin, ProjectNet } from './lcedaCollector.ts';

// One registry per board. Only qualify colliding labels, keeping unique names
// readable and reserving every explicit name before assigning generated ones.
export class BoardNets {
  private groups = new Map<string, Map<string, {pins: ComponentPin[]; endpoints: ProjectNet['pins']}>>();

  // These hints only qualify a suspected PCB merge. Never union electrical nets.
  readonly mergeHints = new Map<string, Set<string>>();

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
      // Preserve electrical evidence without deriving it from arbitrary user @ suffixes.
      const peers = scopes.size === 1 ? [...(this.mergeHints.get(label) ?? [])]
        .filter(other => !other || this.groups.get(other)?.size === 1) : [];
      nets.push({name, pins: group.endpoints, ...(peers.length ? { mergePeers: peers } : {}), ...(name !== label ? { sourceLabel: label } : {})});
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

function pointToSegmentDistance(pt: SchematicPoint, seg: SchematicSegment): number {
  const dx = seg.endX - seg.startX;
  const dy = seg.endY - seg.startY;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(pt.x - seg.startX, pt.y - seg.startY);
  const t = Math.max(0, Math.min(1, ((pt.x - seg.startX) * dx + (pt.y - seg.startY) * dy) / len2));
  return Math.hypot(pt.x - (seg.startX + t * dx), pt.y - (seg.startY + t * dy));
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
  review?: { bridges: SchematicPoint[][]; hints: Map<string, Set<string>> },
): SolvedPageNets {
  const wireCount = wires.length;
  const totalWireSegments = wires.reduce((s, w) => s + w.segments.length, 0);
  let budget = 4_000_000;
  function spend(n = 1) {
    budget -= n;
    if (budget < 0) throw new Error('SCHEMATIC_PAGE_WORK_LIMIT');
  }
  spend(wireCount + pins.length + totalWireSegments + markers.length);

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

  // Index padded segments and contacts. Query only endpoints, never interior
  // intersections, so a crossing without a junction remains disconnected.
  type Contact = { id: number; segment?: SchematicSegment; pin?: SchematicPoint };
  const grid = new Map<string, Contact[]>();
  const cell = (x: number) => {
    const n = Math.floor(x / 32);
    if (!Number.isSafeInteger(n)) throw new Error('SCHEMATIC_COORDINATE_INVALID');
    return n;
  };
  function index(contact: Contact, x: number, y: number, u = x, v = y) {
    const t = SCHEMATIC_POINT_TOLERANCE;
    const x0 = cell(Math.min(x,u)-t), x1 = cell(Math.max(x,u)+t);
    const y0 = cell(Math.min(y,v)-t), y1 = cell(Math.max(y,v)+t);
    spend((x1-x0+1)*(y1-y0+1));
    for (let i = x0; i <= x1; i++) for (let j = y0; j <= y1; j++) {
      const key = i + ',' + j;
      let bucket = grid.get(key);
      if (!bucket) grid.set(key, bucket = []);
      bucket.push(contact);
    }
  }
  function visit(pt: SchematicPoint, hit: (id: number) => void) {
    const bucket = grid.get(cell(pt.x) + ',' + cell(pt.y)) ?? [];
    spend(1 + bucket.length);
    for (const c of bucket) {
      const distance = c.segment ? pointToSegmentDistance(pt, c.segment)
        : Math.hypot(pt.x - c.pin!.x, pt.y - c.pin!.y);
      if (distance <= SCHEMATIC_POINT_TOLERANCE) hit(c.id);
    }
  }
  wires.forEach((wire, id) => {
    for (const segment of wire.segments)
      index({id, segment}, segment.startX, segment.startY, segment.endX, segment.endY);
  });
  wires.forEach((wire, id) => {
    for (const seg of wire.segments) {
      visit({x: seg.startX, y: seg.startY}, other => union(id, other));
      visit({x: seg.endX, y: seg.endY}, other => union(id, other));
    }
  });
  pins.forEach(({pos}, p) => {
    if (!pos) return;
    const id = wireCount + p;
    visit(pos, other => union(id, other));
    index({id, pin: pos}, pos.x, pos.y);
  });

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
      visit(pt, id => {
        const root = findRoot(id);
        addLabel(root, marker.label);
        if (marker.global) globalRoots.add(root);
      });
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

  if (review) {
    const hint = (a: string, b: string) => {
      if (!a || a === b) return;
      let peers = review.hints.get(a);
      if (!peers) review.hints.set(a, peers = new Set());
      peers.add(b);
    };
    const at = (pt: SchematicPoint, anonymousOnly = false) => {
      const roots = new Set<number>();
      visit(pt, id => roots.add(findRoot(id)));
      if (roots.size !== 1) return '';
      const root = [...roots][0]!;
      const names = labelsByRoot.get(root);
      if (names) return !anonymousOnly && names.size === 1 ? [...names][0]! : '';
      return (pinCountByRoot.get(root) ?? 0) >= 2 ? `$N_P${boardPageIndex}_${root}` : '';
    };
    for (const root of conflictingRoots) {
      const names = labelsByRoot.get(root)!;
      if (names.size !== 2) continue;
      const [a, b] = [...names];
      hint(a!, b!);
      hint(b!, a!);
    }
    for (const points of review.bridges) {
      const [a, b] = points.map(point => at(point));
      if (a && b) { hint(a, b); hint(b, a); }
    }
    // A nameless power marker leaves a generated fragment without a reliable label.
    for (const marker of markers) if (!marker.label) for (const point of marker.points) {
      hint(at(point, true), '');
    }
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
    const names = labelsByRoot.get(root);
    if (names && names.size > 2) continue;
    const labels=[...(names??[])], count=pinCountByRoot.get(root)!;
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
