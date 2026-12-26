// SPDX-License-Identifier: AGPL-3.0-only
// Offline deterministic fault-tree reverse lookup for failed bring-up checks.
// Zero `node:*` dependencies and zero AI/network calls.

import type {
  BoardBringupPlan,
  BringupCheckItem,
  BringupFaultFindingRef,
  BringupFaultMode,
  BringupFaultStep,
  BringupFaultTreeResult,
  BringupFindingLike,
  BringupMeasurement,
  BringupRailSummary,
} from './types.ts';

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

function makeFindingKey(f: BringupFindingLike, idx: number): string {
  return f.findingKey || `${f.ruleId}|${f.boardId ?? ''}|${idx}`;
}

function collectUpstreamChain(
  boardPlan: BoardBringupPlan,
  startRail: string,
): { upstreamRails: Set<string>; upstreamComponents: Set<string> } {
  const upstreamRails = new Set<string>();
  const upstreamComponents = new Set<string>();
  const railMap = new Map<string, BringupRailSummary>();
  for (const r of boardPlan.rails) railMap.set(r.net, r);

  const queue: string[] = [startRail];
  const visited = new Set<string>([startRail]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const info = railMap.get(cur);
    if (!info) continue;
    for (const c of info.upstreamComponents) upstreamComponents.add(c.toUpperCase());
    for (const b of info.bridgeComponents) upstreamComponents.add(b.toUpperCase());
    for (const up of info.upstreamRails) {
      upstreamRails.add(up);
      if (!visited.has(up)) {
        visited.add(up);
        queue.push(up);
      }
    }
  }
  return { upstreamRails, upstreamComponents };
}

function inferFaultModeFromMeasurement(
  item: BringupCheckItem,
  measurement?: BringupMeasurement | null,
): BringupFaultMode {
  if (item.kind === 'visual_check') return 'visual_fault';
  if (item.kind === 'rail_short_check') return 'short_to_gnd';
  if (item.kind === 'clock_check') return 'clock_fault';
  if (item.kind === 'reset_boot_check') return 'reset_fault';
  if (
    item.kind === 'i2c_check' ||
    item.kind === 'usb_check' ||
    item.kind === 'uart_check' ||
    item.kind === 'spi_check' ||
    item.kind === 'can_rs485_check'
  ) {
    return 'bus_fault';
  }
  if (item.kind === 'rail_voltage_check') {
    const v = measurement?.measuredValue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      if (v <= 0.1) return 'rail_zero_volt';
      if (typeof item.thresholds.max === 'number' && v > item.thresholds.max) return 'rail_overvoltage';
      if (typeof item.thresholds.min === 'number' && v < item.thresholds.min) return 'rail_undervoltage';
    }
    return 'rail_zero_volt';
  }
  return 'unknown_fault';
}

function matchRelatedFindings(
  boardPlan: BoardBringupPlan,
  item: BringupCheckItem,
  upstreamRails: Set<string>,
  upstreamComponents: Set<string>,
): BringupFaultFindingRef[] {
  const itemNet = item.net?.trim();
  const itemDesSet = new Set(item.designators.map((d) => d.toUpperCase()));
  const refs: BringupFaultFindingRef[] = [];
  const seen = new Set<string>();

  boardPlan.findings.forEach((f, idx) => {
    const fKey = makeFindingKey(f, idx);
    if (seen.has(fKey)) return;
    let relation: BringupFaultFindingRef['relation'] | null = null;

    if (itemNet && f.nets.some((n) => n.trim() === itemNet)) {
      relation = 'direct_net';
    } else if (f.designators.some((d) => itemDesSet.has(d.toUpperCase()))) {
      relation = 'direct_component';
    } else if (
      item.relatedFindingKeys.includes(fKey) ||
      f.nets.some((n) => upstreamRails.has(n.trim())) ||
      f.designators.some((d) => upstreamComponents.has(d.toUpperCase()))
    ) {
      relation = 'upstream_power';
    }

    if (!relation) return;
    seen.add(fKey);
    refs.push({
      findingKey: fKey,
      ruleId: f.ruleId,
      severity: f.severity,
      title: f.title,
      evidence: f.evidence ?? '',
      suggestion: f.suggestion ?? '',
      designators: [...f.designators],
      nets: [...f.nets],
      relation,
    });
  });

  refs.sort((a, b) => {
    const relRank = (r: BringupFaultFindingRef['relation']) =>
      r === 'direct_net' ? 0 : r === 'direct_component' ? 1 : 2;
    const rr = relRank(a.relation) - relRank(b.relation);
    if (rr !== 0) return rr;
    const sa = SEVERITY_RANK[a.severity.toLowerCase()] ?? 9;
    const sb = SEVERITY_RANK[b.severity.toLowerCase()] ?? 9;
    if (sa !== sb) return sa - sb;
    return a.ruleId.localeCompare(b.ruleId);
  });

  return refs;
}

function buildSteps(
  item: BringupCheckItem,
  faultMode: BringupFaultMode,
  railInfo: BringupRailSummary | undefined,
  relatedFindings: BringupFaultFindingRef[],
): { headline: string; steps: BringupFaultStep[] } {
  const net = item.net ?? '';
  const refGnd = item.referenceNet ?? railInfo?.returnGroundNet;
  const steps: BringupFaultStep[] = [];
  let seq = 1;

  const pushStep = (title: string, action: string, involvedDesignators: string[] = [], involvedNets: string[] = []) => {
    steps.push({
      step: seq++,
      title,
      action,
      involvedDesignators: Array.from(new Set(involvedDesignators.filter(Boolean))),
      involvedNets: Array.from(new Set(involvedNets.filter(Boolean))),
    });
  };

  if (!refGnd) {
    pushStep('核实电源域', '保持断电，确认电源与回流端属于同一隔离域。');
    pushStep('核实地焊盘', '对照原理图和 PCB 确认唯一参考焊盘，再更新工单。');
    return { headline: '参考地待确认', steps };
  }
  if (relatedFindings.length > 0) {
    const top = relatedFindings.slice(0, 3);
    pushStep(
      `优先复核已命中的 ${relatedFindings.length} 条静态审查告警`,
      `该测点已直接关联规则 ${top.map((f) => `${f.ruleId}（${f.title}）`).join('；')}，请先按原告警定位并消除已知硬件缺陷后再复测。`,
      top.flatMap((f) => f.designators),
      top.flatMap((f) => f.nets),
    );
  }

  if (faultMode === 'short_to_gnd') {
    const capNote = railInfo && railInfo.decouplingCapCount > 0 ? `该轨挂载约 ${railInfo.decouplingCapCount} 颗去耦/滤波电容，` : '';
    if (item.isLowResistanceCoreRail) {
      pushStep(
        '确认是否为低阻核轨正常冷态阻值（防蜂鸣档误判）',
        `${net} 属于 <=1.2V 低压大电流核心轨，万用表蜂鸣档（<30~50Ω）常误报短路；请切至电阻档读取精确欧姆值，并与芯片手册或同批次良板对比，仅当接近 0Ω 死短路时才继续拆件排查。`,
        item.designators.slice(0, 4),
        [net, refGnd],
      );
    }
    pushStep(
      '断电检查电源入口、二极管/钽电容极性与焊锡连桥',
      `严禁直接通电！先目检 ${net} 关联的 TVS/防反接二极管、电解/钽电容极性，以及密脚 IC（QFN/LQFP）相邻电源与 ${refGnd} 引脚是否存在连锡。`,
      railInfo ? [...railInfo.bridgeComponents, ...railInfo.upstreamComponents] : item.designators.slice(0, 6),
      [net, refGnd],
    );
    pushStep(
      '断开串联隔离元件二分定位短路在供电侧还是负载侧',
      railInfo && railInfo.bridgeComponents.length > 0
        ? `优先拆开串联磁珠/电感/保险丝/0Ω 电阻（${railInfo.bridgeComponents.join(', ')}），分别测前后两段对 ${refGnd} 阻值，缩小故障域。`
        : `若板上存在串联电感、磁珠或 0Ω 隔离电阻，先挑开后分段测对 ${refGnd} 阻值；${capNote}重点排查大封装 MLCC 与主供电 IC。`,
      railInfo?.bridgeComponents ?? [],
      [net, refGnd],
    );
    pushStep(
      '低压限流烧机法（热成像/松香定位发热源）',
      `如仍无法定位，可使用可调电源设 0.8V~1.0V、限流 0.5A~1A 注入 ${net}，配合热成像或松香烟雾观察率先升温器件（注意切勿超过该轨耐压）。`,
      railInfo?.connectedDesignators.slice(0, 6) ?? item.designators.slice(0, 6),
      [net, refGnd],
    );
    return { headline: `${net || item.title} 对 ${refGnd} 短路/阻值异常排查树`, steps };
  }

  if (faultMode === 'rail_zero_volt') {
    if (railInfo?.vbusCcWarning) {
      pushStep(
        '核对 USB-C CC 下拉电阻与供电口协议',
        railInfo.vbusCcWarning,
        item.designators.slice(0, 4),
        [net],
      );
    }
    if (railInfo && railInfo.upstreamRails.length > 0) {
      pushStep(
        '先查上游输入电源轨是否已建立正常电压',
        `${net} 依赖上游轨 ${railInfo.upstreamRails.join(', ')}（经 ${railInfo.upstreamComponents.join(', ') || '稳压/桥接器件'}），请先确认上游输入端电压正常。`,
        railInfo.upstreamComponents,
        railInfo.upstreamRails,
      );
    }
    pushStep(
      '检查稳压器 EN 使能引脚、串联保险丝/防反接二极管及输入通路',
      `测量 ${railInfo?.upstreamComponents.join(', ') || '对应稳压器'} 的 VIN 与 EN 引脚电平（确认未被拉低或悬空），同时检查串联路径元件（${railInfo?.bridgeComponents.join(', ') || '保险丝/二极管/电感'}）两端是否存在压降异常或开路。`,
      [...(railInfo?.upstreamComponents ?? []), ...(railInfo?.bridgeComponents ?? [])],
      [net, ...(railInfo?.upstreamRails ?? [])],
    );
    pushStep(
      '观察限流电源是否触发 CC 恒流保护',
      `若实验室电源电压被拉低且电流顶格，说明 ${net} 上电后发生过流/门闩或瞬态短路，立即断电并退回 Stage 0 复查该轨对地阻值与极性器件。`,
      item.designators.slice(0, 6),
      [net],
    );
    return { headline: `${net || item.title} 0V 无输出排查树`, steps };
  }

  if (faultMode === 'rail_undervoltage') {
    pushStep(
      '确认限流电源未限流且上游 VIN 满足压差要求',
      `检查外部电源是否进入 CC 限流状态；核对上游输入轨（${railInfo?.upstreamRails.join(', ') || 'VIN'}）是否高于稳压器最低压差（Dropout）要求。`,
      railInfo?.upstreamComponents ?? [],
      [net, ...(railInfo?.upstreamRails ?? [])],
    );
    pushStep(
      '复核 FB 反馈分压电阻阻值、焊接质量与负载过流',
      `断电测量稳压器 FB 上/下分压电阻实际阻值是否错料或虚焊；核查下游负载是否存在发热芯片拉低 ${net} 电压。`,
      [...(railInfo?.upstreamComponents ?? []), ...item.designators.slice(0, 4)],
      [net],
    );
    return { headline: `${net || item.title} 欠压异常排查树`, steps };
  }

  if (faultMode === 'rail_overvoltage') {
    pushStep(
      '立即断电，防止烧毁下游器件！',
      `${net} 实测高于允许上限，请立刻切断电源并隔离下游核心负载（MCU/传感器），严禁继续带载通电。`,
      item.designators.slice(0, 6),
      [net],
    );
    pushStep(
      '排查 FB 下分压电阻虚焊/开路、LDO 击穿或串压',
      `DC-DC 下拉反馈电阻开路或错料会直接导致输出冲顶；LDO 若输入输出直通或跨压域经保护二极管倒灌也会抬高 ${net}，请断电逐项核查。`,
      railInfo?.upstreamComponents ?? item.designators.slice(0, 6),
      [net, ...(railInfo?.upstreamRails ?? [])],
    );
    return { headline: `${net || item.title} 过压危险排查树`, steps };
  }

  if (faultMode === 'clock_fault') {
    pushStep(
      '使用 10x 示波器探头测量起振引脚（切忌 1x 档压停晶振）',
      `请切换示波器探头至 10x 档位优先测 XTAL_OUT 端，避免探头寄生电容导致无源晶振停振；同时核对晶振供电域电压已稳定。`,
      item.designators,
      item.net ? [item.net] : [],
    );
    pushStep(
      '检查晶振焊盘方向、负载电容值及 MCU 时钟配置',
      `核查 4 脚无源晶振封装引脚定义是否旋转 90° 错焊、对地负载电容是否缺贴/虚焊或容值过大，并确认固件已使能外部晶振。`,
      item.designators,
      item.net ? [item.net] : [],
    );
    return { headline: `${item.title} 时钟/晶振异常排查树`, steps };
  }

  if (faultMode === 'reset_fault') {
    pushStep(
      '测量复位/启动引脚静态电平与 RC 复位网络',
      `确认复位按键未卡死或封装旋转 90° 导致常通，检查复位上拉电阻与对地延迟电容是否虚焊/错料，核对 BOOT0/EN 启动电平符合预期。`,
      item.designators,
      item.net ? [item.net] : [],
    );
    pushStep(
      '排查看门狗/复位监控芯片或下载器占用',
      `若复位脚周期性被拉低，排查外部复位 IC、调试器 NRST 引脚占用或供电轨跌落触发 BOR 复位。`,
      item.designators,
      item.net ? [item.net] : [],
    );
    return { headline: `${item.title} 复位/启动链路排查树`, steps };
  }

  if (faultMode === 'bus_fault') {
    pushStep(
      '核对总线静态空闲电平、上拉/端接电阻与供电域',
      item.kind === 'i2c_check'
        ? `测量 SDA/SCL 静态高电平是否等于上拉电源轨；确认上拉电阻已贴装且无从设备将总线死锁拉低（Clock Stretching / SDA 卡死）。`
        : item.kind === 'usb_check'
          ? `检查 USB-C CC1/CC2 5.1kΩ 独立下拉电阻、D+/D- 串联阻容与 ESD 器件方向，确认 D+/D- 未接反或对地短路。`
          : `核对总线供电、终端电阻（如 CAN/RS-485 120Ω）、TX/RX 收发交叉关系以及跨压域电平兼容性。`,
      item.designators,
      item.net ? [item.net] : [],
    );
    return { headline: `${item.title} 通信接口异常排查树`, steps };
  }

  pushStep(
    '按断电目检与原理图核对异常项',
    `确认该项对应的元件极性、焊接质量、贴装状态（DNP/错料）与静态审查告警已全部处理后再进入下一阶段。`,
    item.designators,
    item.net ? [item.net] : [],
  );
  return { headline: `${item.title} 异常排查步骤`, steps };
}

export function lookupBringupFaultTree(
  boardPlan: BoardBringupPlan,
  itemIdOrItem: string | BringupCheckItem,
  measurement?: BringupMeasurement | null,
): BringupFaultTreeResult {
  const item =
    typeof itemIdOrItem === 'string'
      ? boardPlan.items.find((x) => x.id === itemIdOrItem)
      : itemIdOrItem;

  if (!item) {
    return {
      itemId: typeof itemIdOrItem === 'string' ? itemIdOrItem : '',
      boardId: boardPlan.boardId,
      faultMode: 'unknown_fault',
      headline: '未找到对应的点测项',
      relatedFindings: [],
      steps: [],
      locateDesignators: [],
      locateNets: [],
    };
  }

  const railInfo = item.net ? boardPlan.rails.find((r) => r.net === item.net) : undefined;
  const { upstreamRails, upstreamComponents } = item.net
    ? collectUpstreamChain(boardPlan, item.net)
    : { upstreamRails: new Set<string>(), upstreamComponents: new Set<string>() };

  const faultMode = inferFaultModeFromMeasurement(item, measurement);
  const relatedFindings = matchRelatedFindings(boardPlan, item, upstreamRails, upstreamComponents);
  const { headline, steps } = buildSteps(item, faultMode, railInfo, relatedFindings);

  const locateDesignators = Array.from(
    new Set([
      ...(item.bestPad ? [item.bestPad.designator] : []),
      ...item.designators,
      ...relatedFindings.flatMap((f) => f.designators),
      ...(railInfo?.upstreamComponents ?? []),
      ...(railInfo?.bridgeComponents ?? []),
    ]),
  ).slice(0, 16);

  const locateNets = Array.from(
    new Set([
      ...(item.net ? [item.net] : []),
      ...(railInfo?.upstreamRails ?? []),
      ...relatedFindings.flatMap((f) => f.nets),
    ]),
  ).slice(0, 12);

  return {
    itemId: item.id,
    boardId: boardPlan.boardId,
    faultMode,
    headline,
    relatedFindings,
    steps,
    locateDesignators,
    locateNets,
  };
}
