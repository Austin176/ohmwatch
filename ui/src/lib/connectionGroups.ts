// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphNet, GraphModule, GraphPart } from './universalGraph.ts';

const rail = /^(?:[+-]?\d+(?:[._]\d+)?V\d*|V(?:CC|DD|BAT|BUS|IN|OUT|SYS|REF|USB|DDA|CCA|IO)\d*|[AD]VDD\d*|PWR)(?:[_-].*)?$/i;
const oscillator = [/(?:^|-)OSC(?:IN|1)(?:$|\()|^(?:HSE|LSE)IN$/, /(?:^|-)OSC(?:OUT|2)(?:$|\()|^(?:HSE|LSE)OUT$/] as const;
const pairs = [
  ['Crystal oscillator', ...oscillator],
  ['RS485', /^A$/, /^B$/],
  ['I²C', /^(?:I2C\d*)?SDA(\d*)$/, /^(?:I2C\d*)?SCL(\d*)$/],
  ['USB D±', /^(?:USB\d*)?D(?:P|\+)$/, /^(?:USB\d*)?D(?:M|-)$/],
  ['UART', /^(?:USART|UART)?\d*TXD?\d*$/, /^(?:USART|UART)?\d*RXD?\d*$/],
] as const;
const passive = new Set(['R', 'C', 'L']);

function installed(p: GraphPart) {
  return p.units.every(u => u.addIntoBom !== false && u.fitted !== false &&
    !/\b(DNP|DNI|DNL|NO FIT)\b|不装|不贴/i.test([u.value,u.description,u.displayName].join(' ')));
}

export function connectionGroups(graph: UniversalGraph, uncertain: string[] = [], pins: string[] = []) {
  const blocked = new Set(uncertain.map(s => s.toUpperCase()));
  const ambiguous = new Set(pins.map(s => s.toUpperCase()));
  const unambiguous = (p: GraphPart) => !blocked.has(p.designator.toUpperCase()) &&
    !p.units.some(u => u.addIntoBom === false) &&
    !p.endpoints.some(e => ambiguous.has((p.designator + '.' + e.number).toUpperCase()));
  const parts = new Map(graph.parts.filter(p => p.fitted && !p.issues.length && unambiguous(p)).map(p => [p.id, p]));
  // Only recover directly corroborated ports, never a new fitted component
  // for simulation. Repeated identities and non-local issues remain blocked.
  const partial = new Set<string>();
  const excluded = new Set<string>();
  const counts = new Map<string, number>();
  for (const p of graph.parts) {
    const ref = p.designator.toUpperCase();
    counts.set(ref, (counts.get(ref) ?? 0) + 1);
  }
  for (const p of graph.parts) {
    const ref = p.designator.toUpperCase();
    if (parts.has(p.id) || counts.get(ref) !== 1 || p.units.length !== 1 ||
        p.endpoints.length < 3 || passive.has(p.kind) || !installed(p) ||
        p.issues.some(i => !i.startsWith('UNKNOWN 焊盘网络冲突 '))) continue;
    const suspect = (number:string) => ambiguous.has(ref + '.' + number.toUpperCase());
    const local = p.endpoints.some(e => suspect(e.number));
    if ((!local && !p.issues.length) || (blocked.has(ref) && !(local && p.uncertainPinsOnly))) continue;
    const endpoints = p.endpoints.filter(e => {
      const key = p.id + '.' + e.number;
      if (e.node && !e.noConnect && e.role !== 'NC' && !suspect(e.number) && graph.pcbEvidence?.[key]) return true;
      excluded.add(key);
      return false;
    });
    partial.add(p.id);
    if (endpoints.length) parts.set(p.id, {...p, endpoints, nodes:endpoints.map(e=>e.node)});
  }
  const nets = new Map(graph.nets.map(n => [n.id, excluded.size ?
    {...n, pins:n.pins.filter(e=>!excluded.has(e.ref + '.' + e.number))} : n]));
  const inferredRails = new Set<string>();
  for (const n of nets.values()) {
    if (n.ground || rail.test(n.name.trim())) continue;
    // A bare +VO may be an analogue output. Require a matching return.
    if (n.pins.some(pin => {
      const part = parts.get(pin.ref);
      return part && (/^\+?\d+V\d+$/.test(pin.role) || (pin.role === '+VO' &&
        part.endpoints.some(e => e.role === '-VO' && e.node !== n.id && nets.get(e.node)?.ground)));
    })) inferredRails.add(n.id);
  }
  const boundary = (n: GraphNet) => n.ground || inferredRails.has(n.id) || rail.test(n.name.trim()) ||
    n.pins.some(p => parts.has(p.ref) && /^(VIN|VDD|VCC|VBUS|VBAT|AVDD|DVDD|VSS|GND)$/.test(p.role));
  // Extra candidate evidence stays local. Never walk a return or promote
  // an uncertain device into the simulation graph.
  type Pin = GraphPart['endpoints'][number];
  const verified = (e: Pin) => !!e.node && !e.noConnect && e.role !== 'NC' && parts.has(e.ref) &&
    !partial.has(e.ref) && !!graph.pcbEvidence?.[e.ref + '.' + e.number];
  function localButton(p: GraphPart) {
    const label = p.displayName ?? '';
    if (p.kind !== 'Unknown' || (p.connectionHint !== 'pushbutton' &&
        !/(?:^|[_ -])SW_Push(?:2|4)?$/i.test(label))) return false;
    const pins = p.endpoints;
    if (/LED|DIP|slide|illuminated/i.test(label) || ![2,4].includes(pins.length) || !pins.every(verified)) return false;
    const returns = pins.filter(e => nets.get(e.node)?.ground);
    const inputs = pins.filter(e => !boundary(nets.get(e.node)!));
    return returns.length === pins.length / 2 && inputs.length === returns.length &&
      new Set(returns.map(e => e.node)).size === 1 && new Set(inputs.map(e => e.node)).size === 1;
  }
  // A rail-like name alone is insufficient. Require the named status pin,
  // a distinct enable input and a single grounded bias, allowing only single-pad probes.
  const status = new Set<string>();
  for (const n of graph.nets) {
    if (n.ground || !rail.test(n.name) || !/[_-](?:OK|GOOD)$/i.test(n.name) ||
        !n.pins.every(verified) || new Set(n.pins.map(e=>e.ref)).size !== n.pins.length) continue;
    const role = n.name.toUpperCase().replace(/[_-]/g,'');
    const bias = n.pins.find(e => parts.get(e.ref)?.kind === 'R');
    if (!bias) continue;
    const resistor = parts.get(bias.ref)!;
    const devices = n.pins.filter(e => {
      const p = parts.get(e.ref)!;
      return e.ref !== bias.ref && !(p.kind === 'Test point' && p.endpoints.length === 1 && /^\d+$/.test(e.role));
    });
    if (devices.length !== 2) continue;
    if (resistor.endpoints.length === 2 && resistor.endpoints.every(verified) &&
        resistor.endpoints.some(e => nets.get(e.node)?.ground) &&
        devices.some(e => e.role === role) && devices.some(e => /^(EN|ENABLE)$/.test(e.role)))
      status.add(n.id);
  }
  const edges = new Map<string, string[]>();
  const groups: Group[] = [];
  const covered = new Set<string>();
  const byRef = new Map<string, Set<GraphModule>>();
  for (const m of graph.modules) {
    if (m.type === 'Boundary' || m.refs.length < 2 || m.refs.some(id => partial.has(id))) continue;
    for (const id of m.refs) {
      if (!byRef.has(id)) byRef.set(id, new Set());
      byRef.get(id)!.add(m);
    }
  }
  for (const n of nets.values()) {
    if (boundary(n) && !status.has(n.id)) continue;
    const refs = [...new Set(n.pins.filter(p => !p.noConnect && parts.has(p.ref)).map(p => p.ref))];
    if (refs.length >= 2) edges.set(n.id, refs);
  }
  // First trace each lane through its series components. Pair lanes only
  // after reaching their endpoints, never by a common rail or IC alone.
  const paths = new Map<string, { nodes: Set<string>; refs: Set<string> }>();
  const visited = new Set<string>();
  for (const start of edges.keys()) {
    if (visited.has(start)) continue;
    const nodes = new Set([start]), refs = new Set<string>();
    for (const node of nodes) {
      visited.add(node);
      for (const ref of edges.get(node)!) {
        refs.add(ref);
        const part = parts.get(ref)!;
        if (passive.has(part.kind) && part.nodes.length === 2)
          for (const next of part.nodes) if (edges.has(next)) nodes.add(next);
      }
    }
    paths.set(start, { nodes, refs });
  }
  const partners = new Map<string, { other: string; type: string }>();
  // TXD/RXD also name the logic pins of CAN transceivers. Only infer
  // that role on the device exposing both bus pins, never on an entire MCU.
  const canPorts = new Set<string>(), rs485Ports = new Set<string>();
  for (const part of parts.values()) {
    const roles = new Set(part.endpoints.filter(pin => !pin.noConnect).map(pin => pin.role));
    if (part.kind === 'RS485' || ['A', 'B', 'DI', 'RO', 'DE'].every(r => roles.has(r))) rs485Ports.add(part.id);
    if (roles.has('CANH') && roles.has('CANL')) canPorts.add(part.id);
  }
  const canSignals = new Set<string>();
  const channels = new Map<string, { type: string; a: string[]; b: string[] }>();
  function addLane(id: string, type: string, ends: string[], left: boolean, index = '') {
    const key = JSON.stringify([type, ends, index]);
    const channel = channels.get(key) ?? { type, a: [] as string[], b: [] as string[] };
    channel[left ? 'a' : 'b'].push(id);
    channels.set(key, channel);
  }
  for (const [id, { nodes, refs }] of paths) {
    const ends = [...refs].filter(r => !passive.has(parts.get(r)!.kind)).sort();
    if (ends.length < 2) continue;
    const lanes = [...nodes].map(n => nets.get(n)!);
    const names = lanes.map(n => n.name.toUpperCase().replace(/_/g, ''));
    const pins = lanes.flatMap(n => n.pins.filter(p => ends.includes(p.ref) && !p.noConnect));
    const roles = pins.map(p => p.role);
    const allLabels = [...names, ...roles];
    const canDirections = new Set<string>(), canIndices = new Set<string>();
    for (const label of allLabels) {
      const m = /^(?:(?:FD)?CAN(?:FD)?(\d*)(TX|RX)D?|(TX|RX)D?CAN(\d*))$/.exec(label);
      if (!m) continue;
      canDirections.add(m[2] || m[3]);
      if (m[1] || m[4]) canIndices.add(m[1] || m[4]);
    }
    for (const pin of pins)
      if (canPorts.has(pin.ref) && /^(TX|RX)D?$/.test(pin.role)) canDirections.add(pin.role.slice(0,2));
    if (canDirections.size) {
      for (const node of nodes) canSignals.add(node);
      if (canDirections.size === 1 && canIndices.size <= 1 && !allLabels.some(l => /^(USART|UART)/.test(l)))
        addLane(id, 'CAN logic', ends, canDirections.has('TX'), [...canIndices][0]);
      continue;
    }
    const busPins = pins.filter(pin => rs485Ports.has(pin.ref));
    for (const [type, a, b] of pairs) {
      if (type === 'Crystal oscillator' && !ends.some(r => parts.get(r)!.kind === 'Crystal device')) continue;
      if (type === 'RS485' && !busPins.length) continue;
      const labeled = lanes.filter((_, i) => a.test(names[i]) || b.test(names[i]));
      const labels = type === 'RS485' ? busPins.map(pin => pin.role) : labeled.length ? names : roles;
      const left = labels.some(l => a.test(l)), right = labels.some(l => b.test(l));
      if (type === 'UART' && !labeled.length && ends.length === 2) {
        // Anonymous nets between two serial ports need complementary
        // directions. Match channel numbers separately at each device.
        const rolesByEnd = ends.map(ref => pins.filter(p => p.ref === ref && (a.test(p.role) || b.test(p.role))));
        if (rolesByEnd.every(ps => ps.length === 1)) {
          const [first, second] = rolesByEnd.map(ps => ps[0].role);
          if (a.test(first) !== a.test(second))
            addLane(id, type, ends, a.test(first), [first, second].map(r => r.match(/\d+/)?.[0] ?? '').join('/'));
          break;
        }
      }
      if (left === right) continue;
      // A named UART net can also feed a transistor through a resistor.
      // Keep the tap as evidence without treating it as the serial peer.
      const direct = type === 'UART' && labeled.length === 1
        ? ends.filter(r => edges.get(labeled[0].id)!.includes(r)) : [];
      const index = type === 'UART' && labeled.length === 1 ? labeled[0].name.match(/\d+/)?.[0] : '';
      // Separate single-pin probes can expose one UART. Require matching
      // indexed net and pin roles on the same controller for both directions.
      if (type === 'UART' && direct.length === 2 && ends.length === 2 && nodes.size === 1 && index) {
        const probes = direct.filter(r => parts.get(r)!.kind === 'Test point' && parts.get(r)!.endpoints.length === 1);
        const host = pins.filter(pin => !probes.includes(pin.ref));
        const role = host.length === 1 && /(?:^|\/)(TX|RX)D?(\d+)$/.exec(host[0].role);
        if (probes.length === 1 && role && role[1] === (left ? 'TX' : 'RX') && role[2] === index) {
          addLane(id, type, [host[0].ref], left, index);
          break;
        }
      }
      addLane(id, type, direct.length >= 2 ? direct : ends, left, index);
      break;
    }
  }
  for (const { type, a, b } of channels.values()) {
    if (a.length !== 1 || b.length !== 1) continue;
    partners.set(a[0], { other: b[0], type });
    partners.set(b[0], { other: a[0], type });
  }
  const paired = new Set<string>();
  for (const [start, path] of paths) {
    if (paired.has(start)) continue;
    const queue = new Set(path.nodes), refs = new Set(path.refs);
    const pair = partners.get(start);
    if (pair) {
      paired.add(pair.other);
      const other = paths.get(pair.other)!;
      for (const n of other.nodes) queue.add(n);
      for (const r of other.refs) refs.add(r);
    }
    const evidence = new Map<string, string[]>();
    const hints = new Set<string>();
    const kinds = new Set<string>();
    let seriesR = false, pullUp = false, reset = false;
    const shunts = new Set<string>(), pullDowns = new Set<string>(), switches = new Set<string>();
    const hasCan = [...queue].some(n => canSignals.has(n));
    for (const id of refs) {
      covered.add(id);
      const part = parts.get(id)!;
      kinds.add(part.kind);
      const isButton = part.kind === 'Button' || localButton(part);
      for (const m of byRef.get(id) ?? []) {
        if (m.type === 'UART' && hasCan) continue;
        if (m.refs.every(r => refs.has(r)) && m.nets.some(n => queue.has(n))) hints.add(m.type);
      }
      if (part.kind === 'R' && part.nodes.length === 2 && new Set(part.nodes).size === 2 && part.nodes.every(n => queue.has(n))) seriesR = true;
      if (pair?.type === 'CAN logic' && canPorts.has(id))
        hints.add(id + ' CANH/CANL');
      for (const pin of part.endpoints) {
        const n = nets.get(pin.node);
        if (!n || pin.noConnect) continue;
        if (queue.has(n.id) && pin.role === 'RESET') reset = true;
        const buttonGround = isButton && n.ground;
        if (!queue.has(n.id) && !buttonGround && !(passive.has(part.kind) && boundary(n))) continue;
        if (!queue.has(n.id)) {
          if (part.kind === 'C' && n.ground) shunts.add(n.id);
          if (part.kind === 'R' && n.ground) pullDowns.add(n.id);
          if (part.kind === 'R' && !n.ground) pullUp = true;
          if (buttonGround) switches.add(n.id);
        }
        if (!evidence.has(n.id)) evidence.set(n.id, []);
        evidence.get(n.id)!.push(id + '.' + (pin.number || '?'));
      }
    }
    const singleTap = queue.size === 1 && pullUp;
    const resetRC = singleTap && reset && [...switches].some(n => shunts.has(n));
    const divider = singleTap && [...pullDowns].some(n => shunts.has(n));
    // A parallel bias resistor can put both oscillator nets in one path.
    // Confirm that the crystal and both roles span the very same two nets.
    const crystal = queue.size === 2 && [...refs].some(ref => {
      const p = parts.get(ref)!;
      return p.kind === 'Crystal device' && [...queue].every(n => p.nodes.includes(n));
    }) && [...refs].some(ref => {
      const pins = parts.get(ref)!.endpoints.filter(pin => queue.has(pin.node));
      return pins.some(a => oscillator[0].test(a.role) &&
        pins.some(b => a.node !== b.node && oscillator[1].test(b.role)));
    });
    if (hasCan && !pair) hints.add('CAN? · UNKNOWN');
    const type = status.has(start) ? 'Status' : pair?.type ?? (crystal ? 'Crystal oscillator' : resetRC ? 'RC reset' : divider ? 'Filtered divider' :
      seriesR && shunts.size ? 'RC' : pullUp || pullDowns.size ? 'Pull' : shunts.size ? 'Shunt C' :
      kinds.has('Connector') ? 'Interface' : queue.size > 1 ? 'Series' : 'Signal');
    groups.push({ type, refs: [...refs], hints: [...hints], nets: [...evidence].map(([id, terminals]) => ({
      id, name: nets.get(id)!.name, terminals, boundary: !queue.has(id),
    })) });
  }
  // Keep each power branch separate: rail membership alone cannot tell
  // which IC a capacitor serves or whether a load is correctly rated.
  for (const p of parts.values()) {
    if (covered.has(p.id) || partial.has(p.id)) continue;
    const connected = [...new Set(p.nodes.filter(Boolean))].map(id => nets.get(id)!);
    const ground = connected.filter(n => n.ground);
    const rails = connected.filter(n => !n.ground && boundary(n));
    if (ground.length !== 1 || connected.length !== rails.length + 1) continue;
    let type = '';
    if (rails.length === 1 && p.nodes.length === 2) {
      if (p.kind === 'C') type = 'Supply C';
      if (p.kind === 'R') type = 'Supply R';
      if (p.kind === 'Polarized port') type = 'Polarized port';
    }
    if (rails.length === 2 && p.kind === 'LDO') {
      const input = p.endpoints.find(e => e.role === 'VIN')?.node;
      const output = p.endpoints.find(e => e.role === 'OUT')?.node;
      if (input && output && input !== output && [input, output].every(id => rails.some(n => n.id === id))) type = 'LDO';
    }
    if (!type) continue;
    covered.add(p.id);
    groups.push({ type, refs: [p.id], hints: [] as string[], nets: connected.map(n => ({
      id: n.id, name: n.name, boundary: true,
      terminals: n.pins.filter(pin => pin.ref === p.id).map(pin => p.id + '.' + (pin.number || '?')),
    })) });
  }
  const branches = schematicBranches(graph.parts.filter(p => !partial.has(p.id)), parts, nets, boundary, unambiguous);
  for (const g of branches) for (const ref of g.refs) if (parts.has(ref)) covered.add(ref);
  const candidates = [...branches, ...functionalPaths(groups, parts, nets)];
  const originalNets = new Map(graph.nets.map(n => [n.id,n]));
  // Enrich already-separated candidates only. Ground and holder contacts
  // must never participate in the traversal or channel pairing above.
  for (const candidate of candidates) {
    if (candidate.type !== 'Series' || candidate.refs.length !== 3 || candidate.nets.length !== 2) continue;
    const devices = candidate.refs.map(id => parts.get(id)!);
    const lamp = devices.find(p => p.endpoints.length === 2 && p.endpoints.every(verified) &&
      (lightEmitter(p) || (p.kind === 'Diode' && p.connectionHint === 'indicator')) &&
      !/TVS|ESD|driver|controller|protector|保护|驱动器/i.test([p.partNumber,p.displayName,p.description].join(' ')));
    const resistor = devices.find(p => p.kind === 'R' && p.endpoints.length === 2 && p.endpoints.every(verified));
    if (!lamp || !resistor) continue;
    const a = lamp.endpoints.find(e => e.role === 'A');
    const k = lamp.endpoints.find(e => e.role === 'K');
    if (!a || !k || !nets.get(k.node)?.ground || !resistor.nodes.includes(a.node)) continue;
    const input = resistor.nodes.find(n => n !== a.node);
    const signal = input && originalNets.get(input);
    const anode = originalNets.get(a.node)!;
    if (!signal || boundary(signal) || boundary(anode) || anode.pins.length !== 2 ||
        signal.pins.length !== 2 || !signal.pins.every(verified) ||
        !signal.pins.some(e => e.ref !== resistor.id && /^(?:P[A-Z]?|IO|GPIO|OUT|LED)\d*$/.test(e.role))) continue;
    candidate.type = 'Ground LED';
    candidate.nets.push({ id:k.node, name:nets.get(k.node)!.name, boundary:true, terminals:[lamp.id + '.' + k.number] });
  }
  const holder = (p:GraphPart) => /保险丝座|熔断器座|\bfuse[ -]?holder(s)?\b/i.test(
    [p.displayName,p.partNumber,p.description].join(' '));
  for (const socket of parts.values()) {
    if (!holder(socket) || socket.endpoints.length !== 2 || !socket.endpoints.every(verified)) continue;
    const sides = socket.endpoints.map(e => originalNets.get(e.node)!);
    if (sides[0].id === sides[1].id || sides.some(n => boundary(n) || n.pins.length < 2 ||
        !n.pins.every(verified) || n.pins.some(e => e.ref !== socket.id && holder(parts.get(e.ref)!)))) continue;
    const refs = [...new Set(sides.flatMap(n => n.pins.map(e => e.ref)))];
    candidates.push({ type:'Fuse holder', refs, hints:[], nets:sides.map(n => ({
      id:n.id, name:n.name, boundary:false, terminals:n.pins.map(e => e.ref + '.' + e.number),
    })) });
  }
  // Display a conversion boundary after lane pairing. No conductive edge
  // or simulation model follows from matching the four terminal assignments.
  for (const p of parts.values()) {
    if (partial.has(p.id) || !installed(p) || p.units.length !== 1 || p.endpoints.length !== 4 ||
        counts.get(p.designator.toUpperCase()) !== 1 || new Set(p.nodes).size !== 4 ||
        !/\bDC[-/ ]?DC\b/i.test(p.description ?? '')) continue;
    const ordered = [/^VIN$/, /^GND$/, /^VOUT$|^VO$/, /^0V$/].map(role =>
      p.endpoints.find(e => role.test(e.name?.trim().toUpperCase() ?? '')));
    const sides: Group['nets'] = [];
    for (const [i, pin] of ordered.entries()) {
      if (!pin || !pin.node || pin.noConnect) break;
      const net = nets.get(pin.node);
      const key = p.id + '.' + pin.number;
      if (!net || net.ground !== (i % 2 === 1) || graph.pcbEvidence?.[key]?.net !== net.name) break;
      sides.push({ id:net.id, name:net.name, boundary:true, terminals:[key] });
    }
    if (sides.length !== 4) continue;
    candidates.push({ type:'Isolated supply', refs:[p.id], hints:[], nets:sides });
    covered.add(p.id);
  }
  // Show the supply itself without feeding its edges back into lane pairing.
  for (const id of inferredRails) {
    const n = nets.get(id)!;
    const pins = n.pins.filter(e => parts.has(e.ref) && !e.noConnect);
    const refs = [...new Set(pins.map(e => e.ref))];
    if (refs.length < 2) continue;
    for (const ref of refs) covered.add(ref);
    candidates.push({ type:'Supply net', refs, hints:[], nets:[{
      id, name:n.name, boundary:true, terminals:pins.map(e => e.ref + '.' + e.number),
    }] });
  }
  for (const g of candidates) {
    const terminals = [...new Set(g.nets.flatMap(n => n.terminals))];
    const limited = g.refs.filter(id => partial.has(id));
    if (limited.length) g.hints.push('Partial: ' + limited.join(', '));
    const matched = terminals.filter(id => graph.pcbEvidence?.[id]).length;
    g.pcb = { matched, total: terminals.length };
    if (matched < terminals.length) g.hints.push('PCB UNKNOWN');
  }
  return { groups: candidates,
    unknown: graph.parts.filter(p => !covered.has(p.id)).map(p => p.id) };
}


type Group = {
  pcb?: { matched: number; total: number };
  type: string;
  refs: string[];
  hints: string[];
  nets: { id: string; name: string; terminals: string[]; boundary: boolean }[];
};

function lightEmitter(p: GraphPart) {
  const label = [p.displayName, p.description, p.partClass, p.value].join(' ');
  if (/\b(?:TVS|ESD|driver|controller|protector)\b|保护|驱动器/i.test(label)) return false;
  return p.kind === 'LED limiter' || p.kind === 'LED' ||
    ((p.kind === 'Diode' || p.kind === 'Unknown') && /\bLED\b|发光二极管|[红绿白蓝黄橙紫]灯|指示灯/i.test(label));
}

// A PCB mismatch can suppress a fitted part without invalidating its schematic
// pins. Keep that evidence local to these candidates, never in the fitted graph.
function schematicBranches(all: GraphPart[], fitted: Map<string, GraphPart>, nets: Map<string, GraphNet>,
  boundary: (n: GraphNet) => boolean, unambiguous: (p: GraphPart) => boolean) {
  const schematic = new Map(fitted);
  for (const p of all) {
    if (p.issues.length && p.issues.every(i => i.startsWith('UNKNOWN 焊盘网络冲突 ')) &&
        unambiguous(p) && installed(p))
      schematic.set(p.id, p);
  }
  type Pin = GraphPart['endpoints'][number];
  const out: Group[] = [];
  function emit(type: string, pins: Pin[]) {
    const evidence = new Map<string, Group['nets'][number]>();
    for (const pin of pins) {
      const n = nets.get(pin.node)!;
      if (!evidence.has(n.id)) evidence.set(n.id, { id:n.id, name:n.name, terminals:[], boundary:n.ground });
      evidence.get(n.id)!.terminals.push(pin.ref + '.' + pin.number);
    }
    out.push({ type, refs:[...new Set(pins.map(p => p.ref))], nets:[...evidence.values()],
      hints:type === 'LED' ? ['Antiparallel LEDs'] : [] });
  }
  const connected = (e: Pin) => !!e.number && !!e.node && !e.noConnect && e.role !== 'NC' && nets.has(e.node);
  const control = (pin: Pin) => {
    const p = schematic.get(pin.ref);
    return p && !passive.has(p.kind) && p.kind !== 'Button' && !lightEmitter(p) &&
      connected(pin) && /^(?:KEY|BUTTON|BTN|SW|GPIO|IO|P[A-Z]?|LED|HLED|IND|OUT|IN)\d*$/.test(pin.role);
  };
  const drivers = new Map<string, Pin[]>();
  function controls(node: string) {
    if (!drivers.has(node)) drivers.set(node, nets.get(node)!.pins.filter(control));
    return drivers.get(node)!;
  }
  for (const r of schematic.values()) {
    if (r.kind !== 'R' || r.endpoints.length !== 2 || !r.endpoints.every(connected) ||
        r.endpoints[0].node === r.endpoints[1].node || r.endpoints.some(e => boundary(nets.get(e.node)!))) continue;
    for (const end of r.endpoints) {
      const source = r.endpoints.find(e => e !== end)!;
      const sources = controls(source.node);
      if (sources.length !== 1) continue;
      const host = sources[0];
      const taps = nets.get(end.node)!.pins.filter(e => e.ref !== r.id);
      if (taps.length === 1) {
        const button = schematic.get(taps[0].ref);
        if (button?.kind !== 'Button' || button.endpoints.length < 2 || !button.endpoints.every(connected)) continue;
        const returns = button.endpoints.filter(e => e.node !== end.node);
        if (new Set(returns.map(e => e.node)).size !== 1 || !returns.every(e => nets.get(e.node)!.ground)) continue;
        emit('Key', [host, source, end, ...button.endpoints]);
      } else if (taps.length === 2 && taps[0].ref !== taps[1].ref) {
        // Exactly two emitters with opposite polarities. The other driver
        // pin may serve other channels, so include only this pair's terminals.
        const [a,b] = taps;
        if (![a,b].every(e => {
          const p = schematic.get(e.ref);
          return p && lightEmitter(p) && p.endpoints.length === 2 && p.endpoints.every(connected) &&
            p.endpoints.some(x => x.role === 'A') && p.endpoints.some(x => x.role === 'K');
        }) || a.role === b.role) continue;
        const [x,y] = taps.map(e => schematic.get(e.ref)!.endpoints.find(p => p.node !== end.node));
        if (!x || !y || x.node !== y.node || x.node === source.node || boundary(nets.get(x.node)!)) continue;
        const peers = controls(x.node);
        if (peers.length === 1 && peers[0].ref === host.ref)
          emit('LED', [host, source, end, a, b, x, y, peers[0]]);
      }
    }
  }
  return out;
}

// A functional path can span several signal groups on opposite sides of
// one component. Only follow explicit pin roles, never a shared supply.
function functionalPaths(groups: Group[], parts: Map<string, GraphPart>, nets: Map<string, GraphNet>) {
  const signals = new Map<string, Group>();
  for (const group of groups)
    for (const n of group.nets) if (!n.boundary) signals.set(n.id, group);

  function port(part: GraphPart, role: RegExp) {
    const nodes = new Set(part.endpoints.filter(e => e.node && !e.noConnect && role.test(e.role)).map(e => e.node));
    return nodes.size === 1 ? signals.get([...nodes][0]) : undefined;
  }
  function commonPeer(owner: GraphPart, lanes: Group[]) {
    return lanes[0].refs.some(ref => ref !== owner.id && !passive.has(parts.get(ref)!.kind) &&
      lanes.every(g => g.refs.includes(ref)));
  }

  function devices(g: Group) {
    return g.refs.map(id => parts.get(id)!);
  }
  function opposite(p: GraphPart, node: string) {
    const ends = new Set(p.nodes);
    if (ends.size !== 2 || !ends.delete(node)) return undefined;
    return [...ends][0] || undefined;
  }

  const proposals = new Map<string, { type: string; lanes: Group[] }>();
  function propose(type: string, lanes: Group[]) {
    if (new Set(lanes).size !== lanes.length) return;
    const ids = lanes.flatMap(g => g.nets.filter(n => !n.boundary).map(n => n.id)).sort();
    proposals.set(JSON.stringify([type, ids]), { type, lanes });
  }

  function buck(part: GraphPart) {
    const phase = port(part, /^SW$/), feedback = port(part, /^(FB|VSENSE)$/);
    if (!phase || !feedback) return;
    const sw = part.endpoints.find(e => e.role === 'SW')!.node;
    const fb = part.endpoints.find(e => /^(FB|VSENSE)$/.test(e.role))!.node;
    const outputs = devices(phase).filter(p => p.kind === 'L').map(p => opposite(p, sw)).filter(Boolean);
    if (outputs.length !== 1 || !outputs[0] || nets.get(outputs[0])?.ground) return;
    const output = outputs[0];
    const ground = part.nodes.filter(n => nets.get(n)?.ground);
    const branches = devices(feedback);
    if (!branches.some(p => p.kind === 'R' && ground.includes(opposite(p, fb) ?? ''))) return;
    for (const p of branches) {
      const remote = opposite(p, fb);
      if (!remote) continue;
      if (p.kind === 'R' && remote === output) propose('Buck', [phase, feedback]);
      // A trimmer with its wiper strapped to one end acts as a two-terminal
      // element. Require the other end to reach the same output via a resistor.
      const upper = signals.get(remote);
      if (p.kind === 'Trimmer' && p.nodes.length === 3 && upper &&
          devices(upper).some(r => r.kind === 'R' && opposite(r, remote) === output))
        propose('Buck', [phase, feedback, upper]);
    }
  }

  const used = new Set<Group>(), joined: Group[] = [];
  function join(type: string, lanes: Group[]) {
    const evidence = new Map<string, Group['nets'][number]>();
    for (const g of lanes) {
      used.add(g);
      for (const n of g.nets) {
        const prior = evidence.get(n.id);
        if (!prior) evidence.set(n.id, { ...n });
        else prior.terminals = [...new Set([...prior.terminals, ...n.terminals])];
      }
    }
    joined.push({ type, refs: [...new Set(lanes.flatMap(g => g.refs))],
      hints: [...new Set(lanes.flatMap(g => g.hints))], nets: [...evidence.values()] });
  }

  for (const part of parts.values()) {
    const clock = port(part, /^(SCK|SCLK)$/);
    if (clock) {
      const input = port(part, /^(SDI|MOSI)$/), output = port(part, /^(SDO|MISO)$/);
      const select = port(part, /^(N?CS#?|NSS|CSN)$/);
      if (input && output && select && commonPeer(part, [clock,input,output,select]))
        propose('SPI', [clock, input, output, select]);
      // A write-only display exposes command/data instead of a return lane.
      const command = port(part, /^(DC|D\/C)$/);
      if (input && !output && select && command && commonPeer(part,[clock,input,select,command]))
        propose('SCK/SDI/CS/DC', [clock,input,select,command]);
    }
    if (part.kind === 'Buck') buck(part);
    if (part.kind === 'Gate driver') {
      for (const pin of part.endpoints) {
        const match = /^([HL])IN(\d*)$/.exec(pin.role);
        if (!match) continue;
        const input = port(part, new RegExp('^' + pin.role + '$'));
        const output = port(part, new RegExp('^' + match[1] + 'O' + match[2] + '$'));
        if (!input || !output) continue;
        const gates = devices(output).filter(p => /^(MOS|NMOS|PMOS)$/.test(p.kind) && port(p, /^G$/) === output);
        if (gates.length === 1) propose('Gate', [input, output]);
      }
    }
    if (part.kind === 'Load switch') {
      const output = port(part, /^OUT$/), enable = port(part, /^EN(?:\/UVLO)?$/);
      if (!output || !enable) continue;
      const sockets = devices(output).filter(p => p.kind === 'Connector' && port(p, /^(?:\d+V|VIN)$/) === output);
      if (sockets.length !== 1) continue;
      const tach = port(sockets[0], /^(FG|TACH)$/), pwm = port(sockets[0], /^PWM$/);
      if (tach && pwm && commonPeer(sockets[0], [enable, tach, pwm]))
        propose('Fan', [enable, output, tach, pwm]);
    }
    if (lightEmitter(part) || (part.kind === 'Diode' && /^LED\d/i.test(part.designator))) {
      const anode = port(part, /^A$/), cathode = port(part, /^K$/);
      if (!anode || !cathode) continue;
      const series = [anode, cathode].some(g => g.refs.length === 2 &&
        devices(g).some(p => p.kind === 'R' && p.nodes.every(Boolean)));
      if (series) propose('LED', [anode, cathode]);
    }
  }

  // A shared signal may support multiple explanations. Do not collapse
  // competing paths based on iteration order.
  const claims = new Map<Group, number>();
  for (const { lanes } of proposals.values())
    for (const g of lanes) claims.set(g, (claims.get(g) ?? 0) + 1);
  for (const { type, lanes } of proposals.values())
    if (lanes.every(g => claims.get(g) === 1)) join(type, lanes);
  return [...joined, ...groups.filter(g => !used.has(g))];
}
