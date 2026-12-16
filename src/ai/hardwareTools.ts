// SPDX-License-Identifier: AGPL-3.0-only
import type { CircuitContext } from '../analyzer/circuitContext.ts';
import { computeI2cPullupBounds, computeLedSeriesResistor, parseCapacitanceUf, parseResistanceOhms } from '../analyzer/netParsers.ts';
import { runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { resolveOpenDeviceIdentity } from '../datasheet/deviceIdentity.ts';
import { classifyDeviceCapabilities } from '../datasheet/deviceModels.ts';
import { lookupDynamicKnowledgeEntry } from '../datasheet/dynamicCache.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import { LcedaCliSourceAdapter, type DeviceKnowledgeSourceAdapter, type SourceFetchOptions } from '../datasheet/sourceAdapters.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import type { AiToolCallRecord } from './reviewTypes.ts';

export type ReadOnlyHardwareToolName =
  | 'query_component' | 'query_device_identity' | 'lookup_lcsc_device' | 'query_pin_and_net'
  | 'query_power_tree' | 'query_local_subcircuit' | 'query_verified_facts' | 'query_operating_conditions'
  | 'compute_electrical_math' | 'run_deterministic_check' | 'query_pcb_geometry'
  | 'query_gerber_manufacturing' | 'build_minimal_repro_circuit';

export const READ_ONLY_HARDWARE_TOOL_CATALOG: ReadonlyArray<{
  name: ReadOnlyHardwareToolName; argsHint: string; description: string; readOnly: true; allowedInRound1?: boolean;
}> = [
  { name: 'query_component', argsHint: '{ "designator": "U1" }', description: 'Query exact component attributes, pins, nets, multi-instance matches, and capability models by designator.', readOnly: true, allowedInRound1: true },
  { name: 'query_device_identity', argsHint: '{ "designator": "U1" }', description: 'Resolve manufacturer, full MPN, ordering suffix, package, and LCSC C-code.', readOnly: true, allowedInRound1: true },
  { name: 'lookup_lcsc_device', argsHint: '{ "partNumber"?: "MCP2562FD", "lcscId"?: "C12345" }', description: 'Query official LCSC / EasyEDA Pro CLI catalog for exact part identity and datasheet URL (respects offline mode).', readOnly: true, allowedInRound1: true },
  { name: 'query_pin_and_net', argsHint: '{ "net": "VCC" } or { "designator": "U4", "pin": "VDD" }', description: 'Inspect all pins connected to a net (or resolved from designator+pin) and upstream/downstream peers across series passives.', readOnly: true, allowedInRound1: true },
  { name: 'query_power_tree', argsHint: '{}', description: 'Return CircuitContextEngine resolved rail voltages and derived power rails.', readOnly: true, allowedInRound1: true },
  { name: 'query_local_subcircuit', argsHint: '{ "designator"?: "U4", "net"?: "VCC", "hops"?: 1 }', description: 'Extract a bounded N-hop local functional subcircuit around a designator or net.', readOnly: true, allowedInRound1: true },
  { name: 'query_verified_facts', argsHint: '{ "designator": "U4" }', description: 'Query matched builtin or locally cached verified datasheet facts for a component.', readOnly: true, allowedInRound1: true },
  { name: 'query_operating_conditions', argsHint: '{}', description: 'Read current BoardPolicy and user-declared operating conditions.', readOnly: true, allowedInRound1: true },
  { name: 'compute_electrical_math', argsHint: '{ "formula": "voltage_divider|buck_fb_vout|ldo_thermal|mosfet_conduction|i2c_pullup|led_resistor", ... }', description: 'Run deterministic electrical formulas (Ohm law, voltage divider, LDO thermal Tj, MOSFET I^2*RDS(on), I2C pull-up, LED resistor).', readOnly: true, allowedInRound1: true },
  { name: 'run_deterministic_check', argsHint: '{}', description: 'Execute OhmWatch deterministic audit engine on current snapshot (blocked in Round 1 independent review).', readOnly: true, allowedInRound1: false },
  { name: 'query_pcb_geometry', argsHint: '{ "designator"?: "U1", "net"?: "USBFS_DP" }', description: 'Inspect bounded PCB stackup, routing, pads, vias, copper areas, and ratline geometry from the current snapshot.', readOnly: true, allowedInRound1: true },
  { name: 'query_gerber_manufacturing', argsHint: '{}', description: 'Inspect bounded Gerber/CAM layer functions, outline, drills, slots, polarity flags, and fab process constraints from the current snapshot.', readOnly: true, allowedInRound1: true },
  { name: 'build_minimal_repro_circuit', argsHint: '{ "designators": ["U1", "C1"] }', description: 'Extract a minimal self-contained ProjectSnapshot containing specified designators and their connecting nets.', readOnly: true, allowedInRound1: true },
];

export interface HardwareToolsetOptions {
  snapshot: ProjectSnapshot;
  circuitContext: CircuitContext;
  trustedProfiles: DatasheetConstraintProfile[];
  policy?: BoardPolicy;
  dynamicCacheDir?: string;
  maxToolCalls?: number;
  offlineOnly?: boolean;
  cliAdapter?: DeviceKnowledgeSourceAdapter;
  sourceOptions?: SourceFetchOptions;
}

const FORBIDDEN_ARG_KEYS = new Set(['projectpath', 'filepath', 'path', 'dir', 'directory', 'otherproject', 'url']);
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)|^[a-zA-Z]:[\\/]|^\\\\|^\/(?:etc|home|users|var|tmp|proc)\b/i;
const GND_NET_RE = /^(gnd|vss|agnd|dgnd|pgnd|0v)$/i;

export class HardwareAnalysisToolset {
  private readonly snapshot: ProjectSnapshot;
  private readonly circuitContext: CircuitContext;
  private readonly trustedProfiles: DatasheetConstraintProfile[];
  private readonly policy?: BoardPolicy;
  private readonly dynamicCacheDir?: string;
  private readonly maxToolCalls: number;
  private readonly offlineOnly: boolean;
  private readonly cliAdapter: DeviceKnowledgeSourceAdapter;
  private readonly sourceOptions?: SourceFetchOptions;
  private readonly callRecords: AiToolCallRecord[] = [];
  private readonly dedupeCache = new Map<string, unknown>();
  private allowDeterministicCheck = true;

  constructor(options: HardwareToolsetOptions) {
    this.snapshot = options.snapshot;
    this.circuitContext = options.circuitContext;
    this.trustedProfiles = options.trustedProfiles;
    this.policy = options.policy;
    this.dynamicCacheDir = options.dynamicCacheDir;
    this.maxToolCalls = Math.max(1, Math.min(options.maxToolCalls ?? 16, 40));
    this.offlineOnly = options.offlineOnly ?? false;
    this.cliAdapter = options.cliAdapter ?? new LcedaCliSourceAdapter();
    this.sourceOptions = options.sourceOptions;
  }

  setAllowDeterministicCheck(allowed: boolean): void { this.allowDeterministicCheck = allowed; }
  getCallRecords(): readonly AiToolCallRecord[] { return this.callRecords; }
  getRemainingBudget(): number { return Math.max(0, this.maxToolCalls - this.callRecords.length); }

  private findComp(designator: string): ProjectComponent | undefined {
    const target = designator.trim().toUpperCase();
    return this.snapshot.components.find((c) => c.designator.trim().toUpperCase() === target);
  }

  private assertProjectScopedArgs(args: Record<string, unknown>): void {
    for (const [key, val] of Object.entries(args)) {
      if (FORBIDDEN_ARG_KEYS.has(key.toLowerCase())) throw new Error(`CROSS_PROJECT_SCOPE_VIOLATION: forbidden external scope argument "${key}".`);
      if (typeof val === 'string' && PATH_TRAVERSAL_RE.test(val.trim())) throw new Error(`CROSS_PROJECT_SCOPE_VIOLATION: external or traversal path rejected in argument "${key}".`);
    }
  }

  async invoke(tool: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; data?: unknown; error?: string; cached: boolean }> {
    const t0 = Date.now();
    const record = (ok: boolean, cached: boolean, summary: string) =>
      this.callRecords.push({ tool, args, ok, cached, latencyMs: Date.now() - t0, summary });

    const dedupeKey = `${tool}:${JSON.stringify(args)}`;
    if (this.dedupeCache.has(dedupeKey)) {
      record(true, true, 'cache_hit');
      return { ok: true, data: this.dedupeCache.get(dedupeKey), cached: true };
    }
    if (this.callRecords.length >= this.maxToolCalls) {
      const err = `TOOL_BUDGET_EXCEEDED: max ${this.maxToolCalls} tool calls reached`;
      record(false, false, err);
      return { ok: false, error: err, cached: false };
    }

    try {
      this.assertProjectScopedArgs(args);
      const data = await this.executeTool(tool as ReadOnlyHardwareToolName, args);
      this.dedupeCache.set(dedupeKey, data);
      record(true, false, 'ok');
      return { ok: true, data, cached: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record(false, false, msg);
      return { ok: false, error: msg, cached: false };
    }
  }

  private async executeTool(tool: ReadOnlyHardwareToolName, args: Record<string, unknown>): Promise<unknown> {
    const requireComp = (errSuffix = '') => {
      const des = String(args.designator ?? '').trim();
      const comp = this.findComp(des);
      if (!comp) throw new Error(`Component "${des}" not found${errSuffix}`);
      return comp;
    };

    switch (tool) {
      case 'query_component': {
        const des = String(args.designator ?? '').trim().toUpperCase();
        const matches = this.snapshot.components.filter((c) => c.designator.trim().toUpperCase() === des);
        const comp = matches[0];
        if (!comp) throw new Error(`Component "${String(args.designator ?? '').trim()}" not found in snapshot`);
        return {
          designator: comp.designator, partNumber: comp.partNumber, manufacturer: comp.manufacturer,
          lcscId: comp.lcscId, footprint: comp.footprint, value: comp.value,
          supplyVoltage: comp.supplyVoltage, ratedVoltage: comp.ratedVoltage,
          parsedResistanceOhms: parseResistanceOhms(comp), parsedCapacitanceUf: parseCapacitanceUf(comp),
          capabilities: classifyDeviceCapabilities(comp).capabilities,
          pins: comp.pins.map((p) => ({ number: p.number, name: p.name, net: p.net || 'OPEN' })),
          ...(matches.length > 1
            ? {
                instanceCount: matches.length,
                allInstances: matches.map((m) => ({
                  uniqueId: m.uniqueId, partNumber: m.partNumber, description: m.description,
                  supplyVoltage: m.supplyVoltage, pins: m.pins.map((p) => ({ number: p.number, name: p.name, net: p.net || 'OPEN' })),
                })),
              }
            : {}),
        };
      }
      case 'query_device_identity':
        return resolveOpenDeviceIdentity({ comp: requireComp() });
      case 'lookup_lcsc_device': {
        const res = await this.cliAdapter.lookup(
          { partNumber: args.partNumber ? String(args.partNumber).trim() : undefined, lcscId: args.lcscId ? String(args.lcscId).trim() : undefined },
          { ...this.sourceOptions, offlineOnly: this.offlineOnly || this.sourceOptions?.offlineOnly },
        );
        return { status: res.status, candidates: res.candidates.slice(0, 5), warnings: res.warnings };
      }
      case 'query_pin_and_net': {
        let netName = String(args.net ?? args.netName ?? '').trim();
        if (!netName && args.designator !== undefined) {
          const des = String(args.designator ?? '').trim().toUpperCase();
          const pinQuery = String(args.pin ?? '').trim().toUpperCase();
          const comps = this.snapshot.components.filter((c) => c.designator.trim().toUpperCase() === des);
          if (comps.length === 0) throw new Error(`Component "${String(args.designator ?? '').trim()}" not found`);
          const matchedPin = comps.flatMap((c) => c.pins).find((p) =>
            !pinQuery || p.name.trim().toUpperCase() === pinQuery || p.number.trim().toUpperCase() === pinQuery);
          if (!matchedPin) throw new Error(`Pin "${String(args.pin ?? '').trim()}" not found on ${des}`);
          if (!matchedPin.net?.trim()) {
            return { designator: comps[0].designator, pin: `${matchedPin.name}(#${matchedPin.number})`, net: 'OPEN', connected: false, pins: [], seriesPeers: [] };
          }
          netName = matchedPin.net.trim();
        }
        const net = this.snapshot.nets.find((n) => n.name.trim().toUpperCase() === netName.toUpperCase());
        if (!net) throw new Error(`Net "${netName}" not found`);
        const peers = this.circuitContext.findConnectedPeersThroughSeries(net.name, 10_000);
        return {
          net: net.name, resolvedVoltageV: this.circuitContext.resolveNetVoltage(net.name),
          pins: net.pins.map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})`),
          seriesPeers: peers.slice(0, 12).map((p) => ({ designator: p.comp.designator, partNumber: p.comp.partNumber, viaNet: p.viaNet, viaSeriesOhms: p.viaSeriesOhms })),
        };
      }
      case 'query_power_tree': {
        const resolvedRails = this.snapshot.nets
          .map((n) => ({ net: n.name, voltageV: this.circuitContext.resolveNetVoltage(n.name) }))
          .filter((r): r is { net: string; voltageV: number } => r.voltageV !== null);
        return { resolvedRails: resolvedRails.slice(0, 40), derivedRails: this.circuitContext.getDerivedRailTelemetry() };
      }
      case 'query_local_subcircuit': {
        const centerDes = args.designator ? String(args.designator).trim() : '';
        const centerNet = args.net ? String(args.net).trim() : '';
        const hops = Math.min(Math.max(1, Number(args.hops ?? 1)), 2);
        const visitedComps = new Set<string>();
        const visitedNets = new Set<string>();
        const addNonGnd = (c: ProjectComponent) => { for (const p of c.pins) if (p.net && !GND_NET_RE.test(p.net.trim())) visitedNets.add(p.net.trim()); };
        if (centerDes) { const c = this.findComp(centerDes); if (c) { visitedComps.add(c.designator); addNonGnd(c); } }
        if (centerNet) visitedNets.add(centerNet);
        for (let h = 0; h < hops; h++) {
          for (const netName of Array.from(visitedNets)) {
            const net = this.snapshot.nets.find((n) => n.name.trim() === netName);
            if (!net) continue;
            for (const pin of net.pins) {
              visitedComps.add(pin.designator);
              if (h + 1 < hops) { const c = this.findComp(pin.designator); if (c) addNonGnd(c); }
            }
          }
        }
        return {
          center: centerDes || centerNet, hops,
          components: this.snapshot.components.filter((c) => visitedComps.has(c.designator)).slice(0, 24)
            .map((c) => ({ designator: c.designator, partNumber: c.partNumber, value: c.value, pins: c.pins.map((p) => `${p.name}->${p.net || 'OPEN'}`) })),
          nets: Array.from(visitedNets).slice(0, 24),
        };
      }
      case 'query_verified_facts': {
        const comp = requireComp();
        const matchedProfile = matchDatasheetProfile(comp, this.trustedProfiles);
        const cached = lookupDynamicKnowledgeEntry({ manufacturer: comp.manufacturer, fullMpn: comp.partNumber, packageName: comp.footprint, lcscId: comp.lcscId, cacheDir: this.dynamicCacheDir });
        return {
          designator: comp.designator, partNumber: comp.partNumber,
          matchedProfileId: matchedProfile?.profileId ?? null, voltageConstraints: matchedProfile?.voltageConstraints ?? null,
          linearRegulator: matchedProfile?.linearRegulator ?? null, mosfetModel: matchedProfile?.mosfetModel ?? null,
          verifiedFactKeys: matchedProfile?.verifiedFactKeys ?? cached.entry?.verifiedFacts.map((f) => f.factKey) ?? [],
          dynamicCacheTrustTier: cached.entry?.trustTier ?? null,
        };
      }
      case 'query_operating_conditions':
        return { policyPresent: Boolean(this.policy), policy: this.policy ?? null };
      case 'compute_electrical_math': {
        const formula = String(args.formula ?? '').trim();
        if (formula === 'voltage_divider') {
          const [vin, rTop, rBot] = [Number(args.vinV), Number(args.rTopOhms), Number(args.rBotOhms)];
          if (!(rTop > 0 && rBot > 0 && Number.isFinite(vin))) throw new Error('Invalid voltage_divider args');
          return { voutV: Number(((vin * rBot) / (rTop + rBot)).toFixed(4)), currentMa: Number(((vin / (rTop + rBot)) * 1000).toFixed(4)) };
        }
        if (formula === 'buck_fb_vout') {
          const [vref, rTop, rBot] = [Number(args.vrefV), Number(args.rTopOhms), Number(args.rBotOhms)];
          if (!(vref > 0 && rTop >= 0 && rBot > 0 && Number.isFinite(vref) && Number.isFinite(rTop) && Number.isFinite(rBot))) {
            throw new Error('Invalid buck_fb_vout args');
          }
          const vout = vref * (1 + rTop / rBot);
          return { voutV: Number(vout.toFixed(4)), currentMa: Number(((vout / (rTop + rBot)) * 1000).toFixed(4)) };
        }
        if (formula === 'ldo_thermal') {
          const pdW = Math.max(0, (Number(args.vinV) - Number(args.voutV)) * Number(args.loadA));
          return { pdW: Number(pdW.toFixed(4)), tjC: Number((Number(args.ambientC ?? 25) + pdW * Number(args.rThetaJaCPerW)).toFixed(2)) };
        }
        if (formula === 'mosfet_conduction') {
          const loadA = Number(args.loadA);
          const pdW = loadA * loadA * Number(args.rdsOnOhm);
          return { pdW: Number(pdW.toFixed(4)), tjC: Number((Number(args.ambientC ?? 25) + pdW * Number(args.rThetaJaCPerW ?? 62)).toFixed(2)) };
        }
        if (formula === 'i2c_pullup') return computeI2cPullupBounds({ vPullup: Number(args.vddV ?? 3.3), cbPf: Number(args.busCapPf ?? 100), mode: args.fastMode ? 'fast' : 'standard' });
        if (formula === 'led_resistor') {
          const vf = Number(args.vfV ?? 2.0);
          return computeLedSeriesResistor({ vDrive: Number(args.vccV ?? 5), vfMin: vf, vfMax: vf, targetCurrentMa: Number(args.targetMa ?? 10) });
        }
        throw new Error(`Unsupported formula: ${formula}`);
      }
      case 'run_deterministic_check': {
        if (!this.allowDeterministicCheck) throw new Error('ROUND1_DETERMINISTIC_CHECK_BLOCKED: independent AI review Round 1 must not pre-read deterministic rule findings.');
        const res = runDeterministicAuditWithCoverage(this.snapshot, { policy: this.policy, extraTrustedProfiles: this.trustedProfiles });
        return { findingCount: res.findings.length, findings: res.findings.slice(0, 20).map((f) => ({ ruleId: f.ruleId, severity: f.severity, designators: f.designators, nets: f.nets, title: f.title })) };
      }
      case 'query_pcb_geometry': {
        const netFilter = typeof args.net === 'string' && args.net.trim() ? args.net.trim().toUpperCase() : null;
        const desFilter = typeof args.designator === 'string' && args.designator.trim() ? args.designator.trim().toUpperCase() : null;
        const pads = (this.snapshot.pcbPads ?? []).filter((p) => (!netFilter || (p.net ?? '').trim().toUpperCase() === netFilter) && (!desFilter || p.designator.trim().toUpperCase() === desFilter));
        const vias = (this.snapshot.pcbVias ?? []).filter((v) => !netFilter || (v.net ?? '').trim().toUpperCase() === netFilter);
        const traces = (this.snapshot.pcbTraceSegments ?? []).filter((t) => !netFilter || (t.net ?? '').trim().toUpperCase() === netFilter);
        const comps = (this.snapshot.pcbComponents ?? []).filter((c) => !desFilter || c.designator.trim().toUpperCase() === desFilter);
        return {
          pcbDrcState: this.snapshot.pcbDrcState, pcbDrcItemCount: this.snapshot.pcbDrcItems.length, stackup: this.snapshot.pcbStackup ?? null,
          routingAvailable: Boolean(this.snapshot.pcbRouting?.hasRouting),
          traceCount: this.snapshot.pcbRouting?.totalTraceSegments ?? traces.length, viaCount: this.snapshot.pcbRouting?.totalVias ?? vias.length,
          unroutedRatlineCount: this.snapshot.pcbRouting?.unroutedRatlineCount ?? null, copperAreaCount: this.snapshot.pcbCopperAreas?.length ?? 0,
          matchedPadCount: pads.length, matchedViaCount: vias.length, matchedTraceCount: traces.length,
          padsSample: pads.slice(0, 20), viasSample: vias.slice(0, 20), tracesSample: traces.slice(0, 20), componentsSample: comps.slice(0, 20),
        };
      }
      case 'query_gerber_manufacturing': {
        const g = this.snapshot.gerberData;
        if (!g) return { available: false, reason: 'No Gerber/CAM package attached to current snapshot.' };
        const pkg = g.packageData as { sourceKind?: string; sourceSha256?: string; copperLayerCount?: number; securityErrors?: string[]; layers?: Array<Record<string, unknown>> } | undefined;
        return {
          available: true, parsed: g.parsed, fabProfileId: g.fabProfileId ?? 'none', fileCount: g.files.length,
          copperLayerCount: pkg?.copperLayerCount ?? g.files.filter((f) => /^copper_/i.test(f.layerRole)).length,
          sourceKind: pkg?.sourceKind ?? 'directory', sourceSha256: pkg?.sourceSha256 ?? null, securityErrors: pkg?.securityErrors ?? [],
          files: g.files.slice(0, 24).map((f) => ({ path: f.path, layerRole: f.layerRole, format: f.format, sha256: f.sha256 })),
          ...(pkg?.layers ? {
            layers: pkg.layers.slice(0, 24).map((l) => ({
              fileName: l.fileName, role: l.role, roleSource: l.roleSource, parseOk: l.parseOk,
              units: l.units, hasNegativePolarity: l.hasNegativePolarity, unsupportedFeatures: l.unsupportedFeatures,
            })),
          } : {}),
        };
      }
      case 'build_minimal_repro_circuit': {
        const desSet = new Set(Array.isArray(args.designators) ? args.designators.map((d) => String(d).trim().toUpperCase()) : []);
        const comps = this.snapshot.components.filter((c) => desSet.has(c.designator.trim().toUpperCase()));
        const netNames = new Set(comps.flatMap((c) => c.pins.map((p) => p.net).filter(Boolean)));
        const nets = this.snapshot.nets.filter((n) => netNames.has(n.name));
        return { projectName: `${this.snapshot.projectName}-minimal-repro`, componentCount: comps.length, netCount: nets.length, components: comps, nets };
      }
      default:
        throw new Error(`Unknown or non-whitelisted read-only tool: ${tool}`);
    }
  }
}
