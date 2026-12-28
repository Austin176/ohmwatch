import { useCallback, useMemo, useState } from 'react';
import { Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import type {
  PowerOnComponentNode,
  PowerOnEdge,
  PowerOnPhaseIndex,
  PowerOnRailNode,
  PowerOnSimulationModel,
} from '../../types/workbench.ts';
import { tempToIronbowHex } from './powerOnThermalMath.ts';
import { useSvgPanZoom } from './useSvgPanZoom.ts';

export function powerEdgeLabel(edge: PowerOnEdge, locale: 'zh' | 'en') {
  if (locale === 'en') {
    if (edge.kind === 'fault_backpower_esd') {
      return edge.label.replace('跨压 ESD 倒灌', 'Cross-domain ESD backfeed').replace('ESD 倒灌', 'ESD backfeed');
    }
    if (edge.kind === 'fault_overvoltage') return edge.label.replace(/ 越界$/, ' out of range');
  }
  return edge.label;
}

export type PowerOnSelection =
  | { kind: 'node'; id: string }
  | { kind: 'rail'; id: string }
  | { kind: 'edge'; id: string }
  | { kind: 'event'; id: string }
  | null;

interface Props {
  model: PowerOnSimulationModel;
  activePhase: PowerOnPhaseIndex;
  blueprintMode: boolean;
  locale: 'zh' | 'en';
  selection: PowerOnSelection;
  onSelect: (sel: PowerOnSelection) => void;
}

interface BoxPos {
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

type TreeItem =
  | { kind: 'node'; id: string; data: PowerOnComponentNode }
  | { kind: 'rail'; id: string; data: PowerOnRailNode };

const GAP_X = 18;
const ROW_GAP = 42;
const SUB_ROW_GAP = 16;
const MAX_ROW_WIDTH = 1060;
const CANVAS_PAD_X = 36;
const CANVAS_PAD_Y = 36;

function severityStroke(sev: string, blueprint: boolean): string {
  if (sev === 'critical') return '#FF4D4F';
  if (sev === 'high') return '#FA8C16';
  if (sev === 'medium') return '#EAB308';
  return blueprint ? '#CBD5E1' : '#2A3548';
}

function itemWidth(item: TreeItem): number {
  if (item.kind === 'rail') return item.data.healthyPassiveGroup ? 196 : 168;
  const n = item.data;
  if (n.category === 'header') return 112;
  if (n.category === 'bridge') return 148;
  if (n.category === 'source') return 172;
  if (n.category === 'regulator') return 184;
  return 162;
}

function itemHeight(item: TreeItem, expandedRailIds: Set<string>): number {
  if (item.kind === 'rail') {
    if (!item.data.healthyPassiveGroup) return 52;
    return expandedRailIds.has(item.id) ? 94 : 70;
  }
  const n = item.data;
  if (n.category === 'header') return 46;
  if (n.category === 'bridge') return 50;
  if (n.thermal && n.thermal.tjC !== null) return 82;
  return 60;
}

export function PowerTreeCanvas({
  model,
  activePhase,
  blueprintMode,
  locale,
  selection,
  onSelect,
}: Props) {
  const t = (zh: string, en: string) => (locale === 'zh' ? zh : en);
  const [expandedRailIds, setExpandedRailIds] = useState<Set<string>>(() => new Set());

  const toggleRailExpand = useCallback((railId: string) => {
    setExpandedRailIds((prev) => {
      const next = new Set(prev);
      if (next.has(railId)) next.delete(railId);
      else next.add(railId);
      return next;
    });
  }, []);

  // Compute strict top-down topological depth from power_flow edges
  const layout = useMemo(() => {
    const allItems = new Map<string, TreeItem>();
    for (const n of model.nodes) allItems.set(n.id, { kind: 'node', id: n.id, data: n });
    for (const r of model.rails) allItems.set(r.id, { kind: 'rail', id: r.id, data: r });

    const adj = new Map<string, string[]>();
    const inDeg = new Map<string, number>();
    for (const id of allItems.keys()) {
      adj.set(id, []);
      inDeg.set(id, 0);
    }

    for (const e of model.edges) {
      if (e.kind !== 'power_flow') continue;
      if (!allItems.has(e.fromId) || !allItems.has(e.toId)) continue;
      adj.get(e.fromId)!.push(e.toId);
      inDeg.set(e.toId, (inDeg.get(e.toId) ?? 0) + 1);
    }

    const depth = new Map<string, number>();
    const queue: string[] = [];
    for (const [id, deg] of inDeg.entries()) {
      if (deg === 0) {
        const it = allItems.get(id)!;
        const baseD = it.kind === 'node' && it.data.category === 'source' ? 0 : 1;
        depth.set(id, baseD);
        queue.push(id);
      }
    }

    // BFS with cycle cap
    let guard = 0;
    while (queue.length > 0 && guard < 2000) {
      guard++;
      const cur = queue.shift()!;
      const curD = depth.get(cur) ?? 0;
      for (const nxt of adj.get(cur) ?? []) {
        const nextD = curD + 1;
        if (nextD > (depth.get(nxt) ?? -1) && nextD <= 8) {
          depth.set(nxt, nextD);
          queue.push(nxt);
        }
      }
    }

    // Ensure every item has a sensible row
    for (const [id, it] of allItems.entries()) {
      if (depth.has(id)) continue;
      if (it.kind === 'node' && it.data.category === 'source') depth.set(id, 0);
      else if (it.kind === 'rail') depth.set(id, 1);
      else depth.set(id, 2);
    }

    // Group into rows, keeping sources alone on top, and grouping headers at the very bottom
    const maxNonHeaderDepth = Math.max(
      0,
      ...Array.from(allItems.entries())
        .filter(([, it]) => !(it.kind === 'node' && it.data.category === 'header'))
        .map(([id]) => depth.get(id) ?? 0),
    );
    const hasHeaders = Array.from(allItems.values()).some((it) => it.kind === 'node' && it.data.category === 'header');

    const rowMap = new Map<number, TreeItem[]>();
    for (const [id, it] of allItems.entries()) {
      let rIdx = depth.get(id) ?? 0;
      if (it.kind === 'node' && it.data.category === 'header' && hasHeaders) {
        rIdx = maxNonHeaderDepth + 1;
      }
      const arr = rowMap.get(rIdx) ?? [];
      arr.push(it);
      rowMap.set(rIdx, arr);
    }

    const rowIndices = Array.from(rowMap.keys()).sort((a, b) => a - b);
    const sortRank = (it: TreeItem) => {
      if (it.kind === 'node') {
        const c = it.data.category;
        if (c === 'source') return 0;
        if (c === 'bridge') return 1;
        if (c === 'regulator') return 2;
        if (c === 'ic') return 3;
        if (c === 'led' || c === 'diode') return 4;
        if (c === 'header') return 6;
        return 5;
      }
      return 2;
    };

    // Wrap wide tiers into compact sub-rows so large boards stay readable instead of collapsing into a 1-line strip
    const subRows: Array<{ items: TreeItem[]; width: number; gapAfter: number }> = [];
    for (const ri of rowIndices) {
      const items = rowMap.get(ri)!.sort((a, b) => sortRank(a) - sortRank(b) || a.id.localeCompare(b.id));
      rowMap.set(ri, items);
      const chunks: Array<{ items: TreeItem[]; width: number }> = [];
      let curItems: TreeItem[] = [];
      let curW = 0;
      for (const it of items) {
        const w = itemWidth(it);
        const nextW = curItems.length === 0 ? w : curW + GAP_X + w;
        if (curItems.length > 0 && nextW > MAX_ROW_WIDTH) {
          chunks.push({ items: curItems, width: curW });
          curItems = [it];
          curW = w;
        } else {
          curItems.push(it);
          curW = nextW;
        }
      }
      if (curItems.length > 0) chunks.push({ items: curItems, width: curW });
      for (let ci = 0; ci < chunks.length; ci++) {
        subRows.push({
          ...chunks[ci]!,
          gapAfter: ci < chunks.length - 1 ? SUB_ROW_GAP : ROW_GAP,
        });
      }
    }

    const contentW = Math.max(460, ...subRows.map((sr) => sr.width));
    const totalW = contentW + CANVAS_PAD_X * 2;
    const pos = new Map<string, BoxPos>();
    let curY = CANVAS_PAD_Y;

    for (const sr of subRows) {
      const maxH = Math.max(...sr.items.map((it) => itemHeight(it, expandedRailIds)));
      let x = (totalW - sr.width) / 2;
      for (const it of sr.items) {
        const w = itemWidth(it);
        const h = itemHeight(it, expandedRailIds);
        const y = curY + (maxH - h) / 2;
        pos.set(it.id, { x, y, w, h, cx: x + w / 2, cy: y + h / 2 });
        x += w + GAP_X;
      }
      curY += maxH + sr.gapAfter;
    }

    const lastGap = subRows.length > 0 ? subRows[subRows.length - 1]!.gapAfter : ROW_GAP;
    const totalH = Math.max(300, curY - lastGap + CANVAS_PAD_Y);
    return { width: totalW, height: totalH, pos };
  }, [model, expandedRailIds]);

  const hasFaultEdges = model.edges.some((e) => e.kind !== 'power_flow' && e.phase <= activePhase);
  const panZoom = useSvgPanZoom({
    baseX: 0,
    baseY: 0,
    baseW: layout.width + (hasFaultEdges ? 92 : 0),
    baseH: layout.height,
    minZoom: 0.25,
    maxZoom: 12,
    interactiveSelector: '[data-node-interactive="true"]',
  });

  const bgColor = blueprintMode ? '#F8FAFC' : '#0B0F18';
  const gridColor = blueprintMode ? 'rgba(15, 23, 42, 0.055)' : 'rgba(148, 163, 184, 0.065)';
  const cardBg = blueprintMode ? '#FFFFFF' : '#121926';
  const textMain = blueprintMode ? '#0F172A' : '#EEF2F9';
  const textMuted = blueprintMode ? '#64748B' : '#8B98AE';

  const selectedNodeIds = useMemo(() => {
    if (!selection) return new Set<string>();
    if (selection.kind === 'node' || selection.kind === 'rail') return new Set([selection.id]);
    if (selection.kind === 'event') {
      const ev = model.events.find((e) => e.id === selection.id);
      return new Set(ev?.affectedNodeIds ?? []);
    }
    if (selection.kind === 'edge') {
      const ed = model.edges.find((e) => e.id === selection.id);
      return new Set(ed ? [ed.fromId, ed.toId] : []);
    }
    return new Set<string>();
  }, [selection, model]);

  const renderPowerFlowEdge = (edge: PowerOnEdge) => {
    const a = layout.pos.get(edge.fromId);
    const b = layout.pos.get(edge.toId);
    if (!a || !b) return null;

    const visible = edge.phase <= activePhase;
    const isSelected = selection?.kind === 'edge' && selection.id === edge.id;
    const downward = a.cy <= b.cy;
    const sx = a.cx;
    const sy = downward ? a.y + a.h : a.y;
    const tx = b.cx;
    const ty = downward ? b.y : b.y + b.h;
    const midY = (sy + ty) / 2;
    const d = `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`;

    const strokeColor = visible
      ? blueprintMode
        ? '#0D9488'
        : '#2DD4BF'
      : blueprintMode
        ? '#CBD5E1'
        : '#233044';

    return (
      <g
        key={edge.id}
        data-node-interactive="true"
        className="cursor-pointer"
        onClick={(e) => {
          e.stopPropagation();
          onSelect({ kind: 'edge', id: edge.id });
        }}
      >
        <path d={d} fill="none" stroke="transparent" strokeWidth={12} />
        <path
          d={d}
          fill="none"
          stroke={strokeColor}
          strokeWidth={isSelected ? 3 : visible ? 1.8 : 1.3}
          strokeOpacity={visible ? 0.8 : 0.35}
          strokeDasharray={visible ? '6 5' : '3 4'}
          className={visible ? 'ohm-flow-dash' : undefined}
          markerEnd={visible ? 'url(#pt-arrow-ok)' : undefined}
        />
      </g>
    );
  };

  const renderFaultEdge = (edge: PowerOnEdge, idx: number) => {
    const a = layout.pos.get(edge.fromId);
    const b = layout.pos.get(edge.toId);
    if (!a || !b) return null;

    const visible = edge.phase <= activePhase;
    if (!visible) return null;
    const isSelected = selection?.kind === 'edge' && selection.id === edge.id;
    const strokeColor = edge.severity === 'critical' ? '#FF4D4F' : '#FA8C16';

    // Route cross-domain / fault arcs cleanly outside the entire node grid so they never cross rails
    const sideX = layout.width - 12 + (idx % 2) * 18;
    const d = `M ${a.x + a.w} ${a.cy} C ${sideX} ${a.cy}, ${sideX} ${b.cy}, ${b.x + b.w} ${b.cy}`;
    const lx = sideX - 58;
    const ly = (a.cy + b.cy) / 2;

    return (
      <g
        key={edge.id}
        data-node-interactive="true"
        className="cursor-pointer"
        onClick={(e) => {
          e.stopPropagation();
          onSelect({ kind: 'edge', id: edge.id });
        }}
      >
        <path d={d} fill="none" stroke="transparent" strokeWidth={14} />
        <path
          d={d}
          fill="none"
          stroke={strokeColor}
          strokeWidth={isSelected ? 3.2 : 2.3}
          strokeDasharray="6 4"
          className="ohm-fault-pulse"
          markerEnd="url(#pt-arrow-fault)"
        />
        {edge.label && (
          <g transform={`translate(${Math.min(layout.width - 66, lx)}, ${ly})`}>
            <rect
              x={-54}
              y={-10}
              width={108}
              height={20}
              rx={10}
              fill={blueprintMode ? '#FEF2F2' : '#2E0F14'}
              stroke={strokeColor}
              strokeWidth={1.2}
            />
            <text
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={9.5}
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              fontWeight={700}
              fill={blueprintMode ? '#B91C1C' : '#FFD6D6'}
            >
              {powerEdgeLabel(edge, locale)}
            </text>
          </g>
        )}
      </g>
    );
  };

  const renderCompNode = (node: PowerOnComponentNode) => {
    const pos = layout.pos.get(node.id);
    if (!pos) return null;
    const isSelected = selectedNodeIds.has(node.id);
    const hasThermal = activePhase === 3 && node.thermal && node.thermal.tjC !== null;
    const stroke = isSelected ? '#5B8CFF' : severityStroke(node.severity, blueprintMode);
    const stripeColor =
      node.severity === 'critical'
        ? '#FF4D4F'
        : node.severity === 'high'
          ? '#FA8C16'
          : node.severity === 'medium'
            ? '#EAB308'
            : node.category === 'source'
              ? '#38BDF8'
              : node.category === 'bridge'
                ? '#A78BFA'
                : node.category === 'regulator'
                  ? '#2DD4BF'
                  : 'transparent';

    if (node.category === 'header') {
      return (
        <g
          key={node.id}
          data-node-interactive="true"
          transform={`translate(${pos.x}, ${pos.y})`}
          className="cursor-pointer"
          onClick={(e) => {
            e.stopPropagation();
            onSelect({ kind: 'node', id: node.id });
          }}
        >
          <rect
            width={pos.w}
            height={pos.h}
            rx={6}
            fill={blueprintMode ? '#F1F5F9' : '#111824'}
            stroke={stroke}
            strokeWidth={isSelected ? 2 : 1}
          />
          <text
            x={pos.w / 2}
            y={18}
            textAnchor="middle"
            fontSize={11.5}
            fontWeight={700}
            fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            fill={textMain}
          >
            {node.designator}
          </text>
          <text x={pos.w / 2} y={34} textAnchor="middle" fontSize={9.5} fill={textMuted}>
            {t('扩展排针', 'Header')}
          </text>
        </g>
      );
    }

    if (node.category === 'bridge') {
      return (
        <g
          key={node.id}
          data-node-interactive="true"
          transform={`translate(${pos.x}, ${pos.y})`}
          className="cursor-pointer"
          onClick={(e) => {
            e.stopPropagation();
            onSelect({ kind: 'node', id: node.id });
          }}
        >
          <rect
            width={pos.w}
            height={pos.h}
            rx={8}
            fill={blueprintMode ? '#F5F3FF' : '#17152B'}
            stroke={isSelected ? '#5B8CFF' : node.severity !== 'ok' ? stroke : '#8B5CF6'}
            strokeWidth={isSelected ? 2.2 : 1.4}
          />
          <text
            x={pos.w / 2}
            y={19}
            textAnchor="middle"
            fontSize={11.5}
            fontWeight={700}
            fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            fill={textMain}
          >
            {node.designator}
          </text>
          <text x={pos.w / 2} y={35} textAnchor="middle" fontSize={9.5} fill={blueprintMode ? '#6D28D9' : '#C4B5FD'}>
            {node.partNumber.length > 16 ? `${node.partNumber.slice(0, 15)}…` : node.partNumber}
          </text>
        </g>
      );
    }

    return (
      <g
        key={node.id}
        data-node-interactive="true"
        transform={`translate(${pos.x}, ${pos.y})`}
        className="cursor-pointer"
        onClick={(e) => {
          e.stopPropagation();
          onSelect({ kind: 'node', id: node.id });
        }}
      >
        <rect
          width={pos.w}
          height={pos.h}
          rx={8}
          fill={cardBg}
          stroke={stroke}
          strokeWidth={isSelected ? 2.2 : node.severity !== 'ok' ? 1.8 : 1.1}
        />
        {stripeColor !== 'transparent' && (
          <rect x={0} y={8} width={3.5} height={pos.h - 16} rx={2} fill={stripeColor} />
        )}
        <text
          x={12}
          y={20}
          fontSize={12.5}
          fontWeight={700}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fill={textMain}
        >
          {node.designator}
        </text>
        <text
          x={pos.w - 10}
          y={19}
          textAnchor="end"
          fontSize={8.5}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fill={textMuted}
        >
          {node.category.toUpperCase()}
        </text>
        <text x={12} y={36} fontSize={10} fill={textMuted}>
          {node.partNumber.length > 20 ? `${node.partNumber.slice(0, 19)}…` : node.partNumber}
        </text>
        <text
          x={12}
          y={51}
          fontSize={9.5}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fill={node.absMaxV !== undefined && node.supplyV !== null && node.supplyV > node.absMaxV ? '#FF4D4F' : textMuted}
        >
          {node.supplyV !== null ? `${node.supplyV}V` : node.primaryRail ?? '—'}
          {node.absMaxV !== undefined ? ` · Max ${node.absMaxV}V` : ''}
        </text>
        {hasThermal && node.thermal?.tjC !== null && (
          <g transform="translate(10, 56)">
            <rect
              width={pos.w - 20}
              height={16}
              rx={4}
              fill={tempToIronbowHex(Math.max(55, node.thermal!.tjC!))}
            />
            <text
              x={(pos.w - 20) / 2}
              y={8}
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={9.5}
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              fontWeight={700}
              fill={node.thermal!.tjC! >= 100 ? '#0F172A' : '#FFFFFF'}
            >
              {`Tj ${node.thermal!.tjC!.toFixed(1)}°C · ${node.thermal!.powerW?.toFixed(2) ?? '?'}W`}
            </text>
          </g>
        )}
      </g>
    );
  };

  const renderRailNode = (rail: PowerOnRailNode) => {
    const pos = layout.pos.get(rail.id);
    if (!pos) return null;
    const isSelected = selectedNodeIds.has(rail.id);
    const expanded = expandedRailIds.has(rail.id);
    const stroke = isSelected
      ? '#5B8CFF'
      : rail.status === 'shorted'
        ? '#FF4D4F'
        : rail.status === 'overstressed'
          ? '#FA8C16'
          : rail.status === 'unpowered_cc'
            ? '#EAB308'
            : rail.status === 'unknown'
              ? '#64748B'
              : blueprintMode
                ? '#0D9488'
                : '#2DD4BF';

    return (
      <g
        key={rail.id}
        data-node-interactive="true"
        transform={`translate(${pos.x}, ${pos.y})`}
        className="cursor-pointer"
        onClick={(e) => {
          e.stopPropagation();
          onSelect({ kind: 'rail', id: rail.id });
        }}
      >
        <rect
          width={pos.w}
          height={pos.h}
          rx={10}
          fill={blueprintMode ? '#ECFDF5' : '#0E1E24'}
          stroke={stroke}
          strokeWidth={isSelected ? 2.4 : 1.6}
          strokeDasharray={rail.status === 'unknown' || rail.status === 'unpowered_cc' ? '5 3' : undefined}
        />
        <text
          x={12}
          y={20}
          fontSize={12}
          fontWeight={700}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fill={textMain}
        >
          {rail.net}
        </text>
        <text
          x={pos.w - 10}
          y={20}
          textAnchor="end"
          fontSize={11.5}
          fontWeight={700}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fill={stroke}
        >
          {rail.voltageV !== null ? `${rail.voltageV}V` : 'UNKNOWN'}
        </text>
        <text x={12} y={36} fontSize={9.5} fill={textMuted}>
          {rail.vbusBlocked
            ? t('CC 缺失 · 未握手', 'CC missing · unpowered')
            : rail.source === 'user_override'
              ? t('手动注入测试电压', 'Manual test override')
              : rail.role === 'regulated'
                ? t('受控稳压母线', 'Regulated rail')
                : t('输入电源母线', 'Input rail')}
        </text>
        {rail.healthyPassiveGroup && (
          <g
            transform="translate(10, 44)"
            onClick={(e) => {
              e.stopPropagation();
              toggleRailExpand(rail.id);
            }}
          >
            <rect
              width={pos.w - 20}
              height={expanded ? 42 : 19}
              rx={5}
              fill={blueprintMode ? '#FFFFFF' : '#152733'}
              stroke={blueprintMode ? '#CBD5E1' : '#284256'}
              strokeWidth={1}
            />
            <text
              x={7}
              y={9.5}
              dominantBaseline="central"
              fontSize={9}
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              fill={textMuted}
            >
              {expanded ? '▾ ' : '▸ '}
              {t(
                `${rail.healthyPassiveGroup.count} 个健康无源件${rail.healthyHeaderGroup ? ` · ${rail.healthyHeaderGroup.count} 排针` : ''}`,
                `${rail.healthyPassiveGroup.count} passives${rail.healthyHeaderGroup ? ` · ${rail.healthyHeaderGroup.count} hdr` : ''}`,
              )}
            </text>
            {expanded && (
              <text x={7} y={29} fontSize={8.5} fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace" fill={textMain}>
                {(() => {
                  const list = rail.healthyPassiveGroup!.designators.slice(0, 6).join(', ');
                  const more = rail.healthyPassiveGroup!.count > 6 ? ` +${rail.healthyPassiveGroup!.count - 6}` : '';
                  return `${list}${more}`;
                })()}
              </text>
            )}
          </g>
        )}
      </g>
    );
  };

  return (
    <div
      className="relative h-full w-full overflow-hidden select-none"
      style={{
        backgroundColor: bgColor,
        backgroundImage: `radial-gradient(${gridColor} 1px, transparent 1px)`,
        backgroundSize: '20px 20px',
      }}
      {...panZoom.handlers}
      onClick={() => onSelect(null)}
    >
      {/* Subtle corner title watermark */}
      <div
        className="pointer-events-none absolute top-2.5 left-3 z-10 font-mono text-[10px] font-semibold tracking-wider uppercase"
        style={{ color: textMuted, opacity: 0.8 }}
      >
        {t('电源树拓扑', 'POWER TREE')}
      </div>

      {/* Compact bottom-left zoom controls */}
      <div
        data-node-interactive="true"
        className="absolute bottom-3 left-3 z-10 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-0.5 rounded-md border p-0.5"
        style={{
          background: blueprintMode ? 'rgba(255,255,255,0.92)' : 'rgba(18,25,38,0.88)',
          borderColor: blueprintMode ? '#CBD5E1' : '#263349',
        }}
      >
        <button
          type="button"
          aria-label={t('电源树缩小', 'Power tree zoom out')}
          onClick={panZoom.zoomOut}
          className="flex h-6 w-6 items-center justify-center rounded hover:bg-white/10"
          style={{ color: textMain }}
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-[34px] text-center font-mono text-[9.5px]" style={{ color: textMuted }}>
          {Math.round(panZoom.zoom * 100)}%
        </span>
        <button
          type="button"
          aria-label={t('电源树放大', 'Power tree zoom in')}
          onClick={panZoom.zoomIn}
          className="flex h-6 w-6 items-center justify-center rounded hover:bg-white/10"
          style={{ color: textMain }}
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label={t('电源树复位', 'Power tree reset view')}
          onClick={panZoom.resetView}
          className="flex h-6 w-6 items-center justify-center rounded hover:bg-white/10"
          style={{ color: textMain }}
        >
          {panZoom.isDefault ? <Maximize2 className="h-3 w-3" /> : <RotateCcw className="h-3 w-3" />}
        </button>
      </div>

      {/* Main SVG Top-Down Power Tree */}
      <svg
        ref={panZoom.svgRef}
        viewBox={panZoom.viewBox}
        className="h-full w-full cursor-grab active:cursor-grabbing"
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          <marker id="pt-arrow-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill={blueprintMode ? '#0D9488' : '#2DD4BF'} />
          </marker>
          <marker id="pt-arrow-fault" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#FF4D4F" />
          </marker>
        </defs>

        <g>
          {model.edges.filter((e) => e.kind === 'power_flow').map(renderPowerFlowEdge)}
          {model.edges.filter((e) => e.kind !== 'power_flow').map((e, i) => renderFaultEdge(e, i))}
          {model.rails.map(renderRailNode)}
          {model.nodes.map(renderCompNode)}
        </g>
      </svg>
    </div>
  );
}
