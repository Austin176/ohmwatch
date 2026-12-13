// SPDX-License-Identifier: AGPL-3.0-only
import type { CircuitContext } from '../analyzer/circuitContext.ts';
import { extractJsonObject } from '../analyzer/semanticAudit.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { classifyDeviceCapabilities } from '../datasheet/deviceModels.ts';
import type { ControlledLLMGateway } from '../llm/controlledGateway.ts';
import type { OperatingStateProvenance } from './reviewTypes.ts';

export type FunctionalModuleKind =
  | 'power_input' | 'power_conversion' | 'mcu_controller' | 'communication_interface'
  | 'analog_signal_chain' | 'battery_management' | 'motor_power_drive' | 'sensor'
  | 'memory' | 'connector' | 'protection_isolation' | 'clock_boot_reset' | 'other';

export type IntentFactProvenance = 'eda_direct' | 'deterministic_topology' | 'ai_inferred' | 'user_corrected';

export interface BoardFunctionalModule {
  name: string; kind: FunctionalModuleKind; designators: string[]; nets: string[]; role: string; provenance: IntentFactProvenance;
}
export interface ModuleDependency {
  from: string; to: string; kind: 'power' | 'signal' | 'control'; detail: string; provenance: IntentFactProvenance;
}
export interface BoardOperatingState {
  state: string; provenance: OperatingStateProvenance; detail: string;
}
export interface UserIntentOverride {
  boardPurpose?: string;
  moduleOverrides?: Array<{ name: string; kind: FunctionalModuleKind; designators: string[]; role: string }>;
  declaredOperatingStates?: Array<{ state: string; detail: string }>;
}
export interface BoardFunctionalUnderstanding {
  projectName: string;
  boardPurpose: string;
  boardPurposeProvenance: IntentFactProvenance;
  powerRails: Array<{ net: string; voltageV: number; provenance: 'eda_direct' | 'deterministic_topology' }>;
  modules: BoardFunctionalModule[];
  dependencies: ModuleDependency[];
  operatingStates: BoardOperatingState[];
  aiEnriched: boolean;
  aiTokensUsed: number;
  warnings: string[];
}

const MODULE_LABELS: Record<FunctionalModuleKind, string> = {
  power_input: 'Power Input / Supply Entry',
  power_conversion: 'Power Conversion (LDO / DC-DC / Switch)',
  mcu_controller: 'MCU / Main Controller',
  communication_interface: 'Communication Interface (USB / UART / CAN / RS485)',
  analog_signal_chain: 'Analog Signal Chain (OpAmp / ADC / DAC)',
  battery_management: 'Battery Management & Charging',
  motor_power_drive: 'Motor / Relay / Power Switching Drive',
  sensor: 'Sensor Subsystem',
  memory: 'Non-Volatile / Volatile Memory',
  connector: 'External Connectors & Headers',
  protection_isolation: 'ESD / Overcurrent Protection & Isolation',
  clock_boot_reset: 'Clock, Crystal, Boot & Reset',
  other: 'Other Components',
};

const GND_RE = /^(gnd|vss|agnd|dgnd|pgnd|0v)$/i;

export function buildDeterministicBoardUnderstanding(
  snapshot: ProjectSnapshot,
  circuitContext: CircuitContext,
  userOverride?: UserIntentOverride,
): BoardFunctionalUnderstanding {
  const groups = new Map<FunctionalModuleKind, { designators: Set<string>; nets: Set<string> }>();
  const add = (kind: FunctionalModuleKind, des: string, nets: string[]): void => {
    let g = groups.get(kind);
    if (!g) { g = { designators: new Set(), nets: new Set() }; groups.set(kind, g); }
    g.designators.add(des);
    for (const n of nets) if (n && !GND_RE.test(n)) g.nets.add(n);
  };

  for (const comp of snapshot.components) {
    if (comp.addIntoBom === false) continue;
    const des = comp.designator.trim();
    const nets = comp.pins.map((p) => p.net?.trim() || '').filter(Boolean);
    const caps = classifyDeviceCapabilities(comp).capabilities;
    const text = `${comp.partNumber} ${comp.displayName} ${comp.description ?? ''}`;

    if (/^(x|y|xtal|osc)\d*/i.test(des) || /\b(crystal|xtal|oscillator|晶振)\b/i.test(text)) add('clock_boot_reset', des, nets);
    else if (/\b(tvs|esd|fuse|ptc|varistor|optocoupler|isolator|usblc|smaj|smbj|pesd)\b/i.test(text) || /^F\d+/i.test(des)) add('protection_isolation', des, nets);
    else if (/\b(relay|solenoid|motor|继电器|电磁阀)\b/i.test(text) || /^(K|RLY|MOT)\d*/i.test(des)) add('motor_power_drive', des, nets);
    else if (caps.includes('MCU')) add('mcu_controller', des, nets);
    else if (caps.includes('BatteryCharger')) add('battery_management', des, nets);
    else if (caps.some((c) => c === 'LDO' || c === 'Buck' || c === 'Boost' || c === 'BuckBoost' || c === 'PowerSwitch')) add('power_conversion', des, nets);
    else if (caps.includes('Transceiver')) add('communication_interface', des, nets);
    else if (caps.some((c) => c === 'OpAmp' || c === 'Comparator' || c === 'ADC' || c === 'DAC')) add('analog_signal_chain', des, nets);
    else if (caps.includes('MotorDriver') || caps.includes('MOSFET')) add('motor_power_drive', des, nets);
    else if (caps.includes('Sensor')) add('sensor', des, nets);
    else if (caps.includes('Memory')) add('memory', des, nets);
    else if (caps.includes('Connector')) {
      add(/\b(usb|type[- ]?c|dc[- ]?jack|barrel|vin|vbus|power|bat)\b/i.test(`${text} ${nets.join(' ')}`) ? 'power_input' : 'connector', des, nets);
    }
  }

  const modules: BoardFunctionalModule[] = [
    ...Array.from(groups.entries()).map(([kind, g]) => ({
      name: MODULE_LABELS[kind], kind, designators: Array.from(g.designators).sort(),
      nets: Array.from(g.nets).sort().slice(0, 20), role: MODULE_LABELS[kind], provenance: 'deterministic_topology' as const,
    })),
    ...(userOverride?.moduleOverrides ?? []).map((ov) => ({ ...ov, nets: [], provenance: 'user_corrected' as const })),
  ];

  const powerRails: BoardFunctionalUnderstanding['powerRails'] = [];
  for (const net of snapshot.nets) {
    const v = circuitContext.resolveNetVoltage(net.name);
    if (v !== null) powerRails.push({ net: net.name, voltageV: v, provenance: 'eda_direct' });
  }

  const dependencies: ModuleDependency[] = [];
  for (let i = 0; i < modules.length; i++) {
    for (let j = i + 1; j < modules.length; j++) {
      const bNets = new Set(modules[j].nets);
      const shared = modules[i].nets.filter((n) => bNets.has(n));
      if (shared.length > 0) {
        dependencies.push({
          from: modules[i].name, to: modules[j].name,
          kind: shared.some((n) => circuitContext.resolveNetVoltage(n) !== null) ? 'power' : 'signal',
          detail: `Shared net(s): ${shared.slice(0, 5).join(', ')}`, provenance: 'deterministic_topology',
        });
      }
    }
  }

  const operatingStates: BoardOperatingState[] = [
    { state: 'normal_operation', provenance: 'topology_provable', detail: 'Nominal powered operation on resolved rails.' },
    { state: 'power_up_and_down', provenance: 'topology_provable', detail: 'Supply ramp-up / power-down transient.' },
    ...(powerRails.length >= 2 ? [{
      state: 'partial_power_down', provenance: 'topology_provable' as const,
      detail: `Multiple power rails detected (${powerRails.map((r) => `${r.net}=${r.voltageV}V`).slice(0, 6).join(', ')}); check sequencing and back-powering.`,
    }] : []),
    ...(userOverride?.declaredOperatingStates ?? []).map((st) => ({ state: st.state, provenance: 'user_declared' as const, detail: st.detail })),
  ];

  return {
    projectName: snapshot.projectName,
    boardPurpose: userOverride?.boardPurpose ?? `Hardware board "${snapshot.projectName}" with ${modules.map((m) => m.kind).join(', ') || 'general circuitry'}.`,
    boardPurposeProvenance: userOverride?.boardPurpose ? 'user_corrected' : 'deterministic_topology',
    powerRails, modules, dependencies, operatingStates, aiEnriched: false, aiTokensUsed: 0, warnings: [],
  };
}

export async function analyzeBoardIntentWithAi(params: {
  snapshot: ProjectSnapshot;
  circuitContext: CircuitContext;
  gateway?: ControlledLLMGateway;
  runId: string;
  userOverride?: UserIntentOverride;
}): Promise<BoardFunctionalUnderstanding> {
  const base = buildDeterministicBoardUnderstanding(params.snapshot, params.circuitContext, params.userOverride);
  if (!params.gateway?.isEnabled()) return base;

  try {
    const res = await params.gateway.invoke({
      runId: params.runId,
      taskLabel: 'BOARD_INTENT_UNDERSTANDING',
      untrustedData: {
        projectName: params.snapshot.projectName,
        verifiedPowerRails: base.powerRails,
        deterministicModules: base.modules.map((m) => ({ name: m.name, kind: m.kind, designators: m.designators, nets: m.nets.slice(0, 8) })),
        components: params.snapshot.components.slice(0, 50).map((c) => ({
          designator: c.designator, partNumber: c.partNumber, pins: c.pins.map((p) => `${p.name}->${p.net || 'OPEN'}`),
        })),
      },
      maxOutputTokens: 1200,
    });
    if (!res.executed || !res.output) return base;

    const tokensUsed = (res.output.usage?.inputTokens ?? 0) + (res.output.usage?.outputTokens ?? 0);
    const parsed = extractJsonObject(res.output.payload.content) as Record<string, unknown> | null;
    if (!parsed) return { ...base, aiTokensUsed: tokensUsed, warnings: ['AI board intent output was not valid JSON; kept deterministic summary.'] };

    const validDes = new Set(params.snapshot.components.map((c) => c.designator.trim().toUpperCase()));
    const aiModules: BoardFunctionalModule[] = [];
    for (const m of Array.isArray(parsed.modules) ? parsed.modules : []) {
      if (!m || typeof m !== 'object') continue;
      const obj = m as Record<string, unknown>;
      const desList = Array.isArray(obj.designators) ? obj.designators.map((d) => String(d).trim()).filter((d) => validDes.has(d.toUpperCase())) : [];
      if (desList.length > 0) {
        aiModules.push({ name: String(obj.name ?? 'AI Inferred Block').slice(0, 80), kind: 'other', designators: desList, nets: [], role: String(obj.role ?? '').slice(0, 160), provenance: 'ai_inferred' });
      }
    }
    const aiStates: BoardOperatingState[] = [];
    for (const s of Array.isArray(parsed.operatingStates) ? parsed.operatingStates : []) {
      if (!s || typeof s !== 'object') continue;
      const obj = s as Record<string, unknown>;
      if (typeof obj.state === 'string' && obj.state.trim()) {
        aiStates.push({ state: obj.state.trim(), provenance: 'ai_hypothesized', detail: String(obj.detail ?? '').slice(0, 180) });
      }
    }
    return {
      ...base,
      boardPurpose: params.userOverride?.boardPurpose ? base.boardPurpose : (typeof parsed.boardPurpose === 'string' && parsed.boardPurpose.trim() ? parsed.boardPurpose.trim().slice(0, 240) : base.boardPurpose),
      boardPurposeProvenance: params.userOverride?.boardPurpose ? 'user_corrected' : 'ai_inferred',
      modules: [...base.modules, ...aiModules],
      operatingStates: [...base.operatingStates, ...aiStates],
      aiEnriched: true,
      aiTokensUsed: tokensUsed,
    };
  } catch (err) {
    return { ...base, warnings: [`AI board intent analysis failed safely (${err instanceof Error ? err.message : String(err)}); deterministic summary preserved.`] };
  }
}
