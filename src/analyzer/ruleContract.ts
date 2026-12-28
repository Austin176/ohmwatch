// SPDX-License-Identifier: AGPL-3.0-only
import { engineeringRules } from './engineering/catalog.ts';
import { createHash } from 'node:crypto';
import type { AuditFinding, Severity } from './types.ts';

export type ReviewStage = 'SCH' | 'PCB' | 'GBR' | 'SYNC';
export const ALL_REVIEW_STAGES: readonly ReviewStage[] = ['SCH', 'PCB', 'GBR', 'SYNC'] as const;
export type StageRunState = 'COMPLETED' | 'NOT_RUN' | 'CANCELLED' | 'ERROR' | 'STALE' | 'UNSUPPORTED';
export type RuleAuthority = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type CheckConclusion = 'PASS' | 'FAIL' | 'RISK' | 'UNKNOWN' | 'NOT_APPLICABLE';
export type FactSource =
  | 'eda_direct'
  | 'user_operating_condition'
  | 'manufacturer_verified'
  | 'deterministic_formula'
  | 'conditional_inference'
  | 'unknown_or_conflict';
export type RuleLifecycle = 'DRAFT' | 'CANDIDATE' | 'VALIDATED' | 'SHADOW' | 'APPROVED' | 'ACTIVE' | 'DEPRECATED';
export type AutofixEligibility = 'none' | 'tier1_approved_only';

export interface StructuredEvidence {
  target: string;
  actualValue: string;
  allowedValue: string;
  basis: string;
  applicability: string;
  impact: string;
  exceptions?: string;
  remediation: string;
}

export interface RuleContract {
  ruleId: string;
  ruleVersion: string;
  stage?: ReviewStage;
  category: 'electrical' | 'protocol' | 'derating' | 'dfm';
  authority: RuleAuthority;
  lifecycle: RuleLifecycle;
  enabledByDefault?: boolean;
  algorithm?: string;
  remediationHint?: string;
  scope: string;
  applicableWhen: string;
  requiredFacts: string[];
  constraint: string;
  exceptions: string[];
  onMissingEvidence: 'UNKNOWN' | 'NOT_APPLICABLE' | 'RISK_WITH_COVERAGE_NOTICE';
  defaultSeverity: Severity;
  defaultConclusion: CheckConclusion;
  provenance: string;
  autofixEligibility: AutofixEligibility;
  blocksTapeoutByDefault: boolean;
}

export interface RuleEvaluationRecord {
  /** Per-rule result. NOT_RUN is distinct from the legacy stage summary's UNKNOWN. */
  conclusion?: CheckConclusion | 'NOT_RUN';
  ruleId: string;
  ruleVersion: string;
  stage?: ReviewStage;
  authority: RuleAuthority;
  lifecycle: RuleLifecycle;
  runState?: StageRunState;
  errorMessage?: string;
  counts: Record<CheckConclusion, number>;
  missingFacts?: string[];
}

export function inferRuleStage(ruleId: string): ReviewStage {
  if (/^(PCB-|DFM-PCB-)/i.test(ruleId)) return 'PCB';
  if (/^(GBR-|CAM-)/i.test(ruleId)) return 'GBR';
  if (/^SYNC-/i.test(ruleId)) return 'SYNC';
  return 'SCH';
}

type RcOpts = Partial<Pick<RuleContract, 'ruleVersion' | 'stage' | 'exceptions' | 'onMissingEvidence' | 'autofixEligibility' | 'blocksTapeoutByDefault' | 'lifecycle'>>;
const rc = (
  ruleId: string,
  category: RuleContract['category'],
  authority: RuleAuthority,
  defaultSeverity: Severity,
  defaultConclusion: CheckConclusion,
  scope: string,
  applicableWhen: string,
  requiredFacts: string[],
  constraint: string,
  provenance: string,
  opts: RcOpts = {},
): RuleContract => ({
  ruleId,
  ruleVersion: opts.ruleVersion ?? '1.0.0',
  ...(opts.stage ? { stage: opts.stage } : {}),
  category,
  authority,
  lifecycle: opts.lifecycle ?? 'ACTIVE',
  scope,
  applicableWhen,
  requiredFacts,
  constraint,
  exceptions: opts.exceptions ?? [],
  onMissingEvidence: opts.onMissingEvidence ?? 'NOT_APPLICABLE',
  defaultSeverity,
  defaultConclusion,
  provenance,
  autofixEligibility: opts.autofixEligibility ?? 'none',
  blocksTapeoutByDefault: opts.blocksTapeoutByDefault ?? (defaultConclusion === 'FAIL' && authority !== 'L4'),
});

const JLC_FAB_PROV = 'JLCPCB Standard FR-4 Capabilities (drill limits reviewed 2026-12-21) / Custom Fab Profile';

const CORE_CONTRACTS: RuleContract[] = [
  ...engineeringRules,
  rc('DS-ADS-ADDR-FLOAT', 'protocol', 'L1', 'medium', 'FAIL',
    'TI ADS101x / ADS111x ADDR pin', 'Fitted IC has a positively identified open ADDR pin',
    ['eda_direct:pin_nets','manufacturer_verified:pinRules'], 'ADDR must have a defined address strap',
    'TI SBAS473F p.16 and SBAS444E p.20 Table 7-2', { exceptions: ['DNP', 'unresolved netlist'], onMissingEvidence: 'UNKNOWN' }),
  rc('DS-INA226-ADDR-FLOAT', 'protocol', 'L1', 'medium', 'FAIL',
    'TI INA219 / INA226 / INA228 A0 and A1', 'Fitted IC has an open address pin',
    ['eda_direct:pin_nets','manufacturer_verified:pinRules'], 'A0 and A1 must have defined levels',
    'TI SBOS448G p.14, SBOS547C p.18, SLYS021A p.19', { exceptions: ['DNP','unresolved netlist'], onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-POWER-VOLTAGE-RANGE', 'electrical', 'L0', 'critical', 'FAIL',
    'All components with known supply rail and verified operating/AbsMax bounds',
    'Positive power pin connects to a resolved voltage rail and component has trusted voltageConstraints or valid supplyVoltage spec',
    ['eda_direct:pin_net', 'manufacturer_verified:voltageConstraints', 'resolved:rail_voltage'],
    'Net voltage must lie within [operatingRange.min, operatingRange.max] or match discreteRails within datasheet tolerance, and never exceed absoluteMaximum',
    'Manufacturer Datasheet Recommended Operating Conditions & Absolute Maximum Ratings',
    { ruleVersion: '1.2.0', exceptions: ['Pins explicitly documented as unpowered/optional in datasheet', 'Unknown voltage rails emit ELEC-POWER-COVERAGE-NOTICE'], onMissingEvidence: 'RISK_WITH_COVERAGE_NOTICE' }),
  rc('ELEC-AMP-DC-RETURN', 'electrical', 'L2', 'medium', 'RISK',
    'Recognized op amp or instrumentation amplifier input with a coupling capacitor',
    'Trace populated resistors from the input to a known DC potential or amplifier output',
    ['eda_direct:netlist', 'eda_direct:pin_name'], 'An AC-coupled amplifier input needs a DC bias path',
    'ADI A Designer’s Guide to Instrumentation Amplifiers, 3rd ed., Ch. 5, Figs. 5-3/5-4 and AN-937', { onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-DECOUPLING-RETURN', 'electrical', 'L2', 'medium', 'RISK',
    'Single-ground IC with an existing supply bypass capacitor', 'Compare the IC return with the capacitor return on the same rail',
    ['eda_direct:netlist'], 'Review a bypass loop that only closes through another ground domain',
    'ADI High Speed System Applications, Section 4, PC Board Layout and Design Tools', { onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-RAIL-TRANSIENT', 'electrical', 'L2', 'medium', 'RISK',
    'Explicit capacitor bank and constant current deficit', 'Resolve the declared effective capacitances on the rail and return',
    ['eda_direct:netlist', 'user_operating_condition:railTransients'], 'I × ESR + I × time / C must fit the allocated droop budget',
    'TI 2004/05 Power Supply Design Seminar Book, SLUP224 and ADI LT1584/5/7 Fig. 1', { onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-GATE-DRIVE-BUDGET', 'electrical', 'L2', 'medium', 'RISK',
    'Directly paralleled MOSFET gates on a declared drive net', 'Gate charges at the specified operating point are known',
    ['eda_direct:netlist', 'user_operating_condition:gateDrives'], 'Sum(Qg) × f must fit the average gate charge current allocation',
    'TI Fundamentals of MOSFET and IGBT Gate Driver Circuits, SLUA618A, p. 12', { onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-EDGE-FLIGHT-TIME', 'electrical', 'L2', 'medium', 'RISK',
    'Single-layer point-to-point interconnect', 'Both edge times and propagation delay per unit length are specified',
    ['eda_direct:pcb_trace_segments', 'eda_direct:pcb_pads', 'user_operating_condition:signalEdges'],
    'Review termination and reflections when one-way delay reaches half the faster edge time or a stricter configured fraction',
    'ADI Basic Linear Design, Chapter 12, Dealing with High Speed Logic and Howard Johnson, Line Length (Vol. 3, Issue 14)', { stage: 'PCB', onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-LOGIC-NOISE-MARGIN', 'electrical', 'L2', 'medium', 'RISK',
    'Direct push-pull output to input with trusted pin specifications',
    'Direction, operating supply and guaranteed DC levels are known for a common signal net',
    ['eda_direct:netlist', 'manufacturer_verified:digitalPinSpecs', 'resolved:io_supply'],
    'Check positive DC noise margins VOHmin - VIHmin and VILmax - VOLmax at datasheet loads',
    'Lessons in Electric Circuits, Vol. IV, Ch. 3 Logic Signal Voltage Levels / TI SZZA036C Fig. 50',
    { onMissingEvidence: 'UNKNOWN', exceptions: ['Bidirectional and open-drain pins are not push-pull drivers'] }),
  rc('ELEC-CROSS-VOLTAGE-DOMAIN', 'electrical', 'L1', 'critical', 'FAIL',
    'Signal nets directly connecting >=2 active ICs with non-overlapping I/O supply rails',
    'Net is non-power/non-ground signal connecting >=2 active ICs with resolved I/O rails whose minimum rail gap >= 1.2V',
    ['eda_direct:netlist', 'resolved:ic_io_rails', 'manufacturer_verified:pin_tolerance'],
    'Direct signal connection across incompatible I/O voltage domains without level shifting or verified 5V-tolerant (FT) pin capability',
    'Manufacturer Datasheet I/O VIH/VIL & Absolute Maximum Pin Voltage Specs',
    { ruleVersion: '1.3.0', exceptions: ['Lower-voltage IC connected pin(s) verified fiveVoltTolerant with maxInputV >= higher rail', 'Open-drain I2C bus pulled up to a rail compatible with all connected ICs', 'Explicit compatibleIoRails in verified datasheet profile'], onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-POWER-RAIL-SHORT-RESISTOR', 'electrical', 'L0', 'critical', 'FAIL',
    '2-pin BOM resistors <= 1.0 ohm',
    'Resistor value <= 1.0 ohm bridges positive power rail to GND or two rails differing by >= 0.5V',
    ['eda_direct:resistor_value', 'eda_direct:pin_nets', 'resolved:rail_voltage'],
    'Ultra-low resistance must not short positive supply rail directly to GND or another distinct rail',
    'Ohm Law (I = V / R, P = V^2 / R)',
    { exceptions: ['DNP (addIntoBom=false)'] }),
  rc('ELEC-DIODE-POLARITY-REVERSED', 'electrical', 'L0', 'critical', 'FAIL',
    '2-pin unidirectional diodes / Schottkys / unidirectional TVS',
    'Cathode connects to GND and Anode connects to a Buck SW/PH node or positive rail >= 1.5V',
    ['eda_direct:diode_pins', 'eda_direct:netlist'],
    'Catch/protection diode must be reverse-biased in normal operation (Cathode to +Rail/SW, Anode to GND)',
    'PN/Schottky Junction Conduction Physics',
    { exceptions: ['Bidirectional TVS/suppressor diodes', 'DNP (addIntoBom=false)'] }),
  rc('ELEC-CAP-POLARITY-REVERSED', 'electrical', 'L0', 'critical', 'FAIL',
    'Polarized capacitors (tantalum, aluminum electrolytic)',
    'Both pins connect to nets with resolved electric potentials and V(+) < V(-)',
    ['eda_direct:capacitor_polarity', 'resolved:pin_potentials'],
    'V(anode/+) >= V(cathode/-)',
    'Polarized Dielectric Breakdown Physics',
    { exceptions: ['Unpolarized MLCC/film capacitors'], onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-IC-UNCONNECTED-POWER', 'electrical', 'L0', 'critical', 'FAIL',
    'Active ICs',
    'Core power/ground pin or datasheet-mandated EP->GND pad has empty net',
    ['eda_direct:pin_nets', 'manufacturer_verified:epConnection'],
    'Required supply/GND/mandated-EP pins must not float',
    'IC Power Pin & Package Datasheet Requirements',
    { exceptions: ['VBAT when main VDD is connected', 'EP with unknown datasheet potential (routed to ELEC-EP-CONNECTION-REVIEW)'], autofixEligibility: 'tier1_approved_only' }),
  rc('ELEC-EP-CONNECTION-REVIEW', 'electrical', 'L2', 'medium', 'RISK',
    'Active ICs with floating Exposed Pad and no trusted EP spec',
    'EP/PAD pin is unconnected and matched profile has undefined epConnection',
    ['eda_direct:ep_pin_net'],
    'Exposed pad potential must be verified against package datasheet before tapeout',
    'IC Package Thermal Pad Engineering Review',
    { exceptions: ['Profiles where datasheet explicitly marks EP as FLOAT/NC'], onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-LED-CURRENT-LIMIT', 'electrical', 'L1', 'high', 'FAIL',
    '2-pin LEDs',
    'LED directly bridges power-to-GND or power/GND-to-active IC pin without series resistor',
    ['eda_direct:netlist', 'eda_direct:led_classification'],
    'Non-constant-current LED drive requires series current-limiting resistor',
    'Diode Exponential I-V Characteristic & IO Current Limits',
    { exceptions: ['Built-in resistor LEDs or constant-current sink drivers'] }),
  rc('ELEC-ISOLATED-COMPONENT', 'electrical', 'L1', 'high', 'FAIL',
    'Non-mechanical BOM components when netlist is available',
    'Component has >=1 pin and all pins have empty net',
    ['eda_direct:netlist'],
    'Electrical components on schematic should not be completely unconnected',
    'Schematic Connectivity Integrity',
    { exceptions: ['Mechanical/mounting holes/fiducials', 'canvas_fallback mode'] }),
  rc('ELEC-PASSIVE-SINGLE-ENDED-OPEN', 'electrical', 'L1', 'high', 'FAIL',
    '2-pin BOM passives (R/C/L/FB/Fuse/Diode/LED) when netlist is available',
    'Exactly 1 pin connected and 1 pin open',
    ['eda_direct:netlist'],
    '2-pin passive component must form a complete 2-terminal connection unless marked DNP',
    'Two-Terminal Circuit Continuity',
    { exceptions: ['DNP (addIntoBom=false)', 'Jumpers/headers/testpoints'] }),
  rc('ELEC-BUCK-FB-VOUT-MISMATCH', 'electrical', 'L1', 'critical', 'FAIL',
    'Adjustable DC-DC converters with verified fbVrefV',
    'FB pin connects solely to a 2-resistor divider (top to known Vout rail, bottom to GND)',
    ['manufacturer_verified:fbVrefV', 'eda_direct:resistor_ohms', 'resolved:vout_rail'],
    '|Vref * (1 + Rtop / Rbot) - Vtarget| <= max(15%, 0.35V)',
    'DC-DC Non-Inverting Feedback Divider Equation Vout = Vref * (1 + R1/R2)',
    { exceptions: ['Fixed-output regulators', 'External DAC/feedforward network on FB'] }),
  rc('ELEC-UART-TX-RX-CONFLICT', 'electrical', 'L1', 'high', 'FAIL',
    'Signal nets connecting >=2 active non-transceiver ICs on UART TX/RX pins',
    'Net connects >=2 TX pins (no RX) or >=2 RX pins (no TX and no connector)',
    ['eda_direct:netlist', 'eda_direct:pin_names'],
    'UART TX must pair with RX',
    'Asynchronous UART Push-Pull Driver Directionality',
    { exceptions: ['RS-232/RS-485/CAN transceivers & level shifters', 'Connector-backed RX bus'] }),
  rc('ELEC-IC-DECOUPLING-MISSING', 'electrical', 'L2', 'medium', 'RISK',
    'Multi-pin (>=12) active ICs on boards with >=6 parts and >=1 capacitor',
    'IC supply rail has zero GND-referenced capacitors anywhere on that rail',
    ['eda_direct:netlist', 'eda_direct:capacitors'],
    'IC supply rails should have decoupling capacitance to GND',
    'IC Power Integrity Decoupling Practice',
    { exceptions: ['Boards with <6 components or 0 capacitors (synthetic unit tests)'] }),
  rc('ELEC-XTAL-LOAD-CAP-MISSING', 'electrical', 'L1', 'high', 'FAIL',
    'Passive MHz 2-pin crystals connected to MCUs requiring external load caps',
    'Crystal pins connect to MCU without GND load capacitor (including through series <=100ohm damping resistor)',
    ['eda_direct:crystal_specs', 'eda_direct:netlist'],
    'Passive Pierce-oscillator crystal requires external load capacitors to GND',
    'Pierce Crystal Oscillator Startup Requirement',
    { ruleVersion: '1.1.0', exceptions: ['Active oscillators', '3-pin ceramic resonators with built-in caps', 'ICs with hasInternalXtalLoadCaps=true'] }),
  rc('ELEC-SCH-DRC-ERROR', 'electrical', 'L1', 'critical', 'FAIL',
    'Native EasyEDA Pro schematic ERC errors', 'schDrcItems contains error or fatalError',
    ['eda_direct:schDrcItems'], 'Native schematic ERC must report 0 errors', 'EasyEDA Pro Native Schematic ERC'),
  rc('ELEC-POWER-COVERAGE-NOTICE', 'electrical', 'L2', 'low', 'UNKNOWN',
    'Positive power pins connected to rails with unresolved voltage', 'unknownVoltagePowerNets.size > 0',
    ['eda_direct:pin_nets'], 'Transparently disclose unverified power rails instead of faking PASS',
    'OhmWatch Honesty & Blindspot Disclosure Principle',
    { exceptions: ['Rails resolved via user operatingConditions or regulator topology'], onMissingEvidence: 'UNKNOWN' }),
  rc('PROTO-USBC-CC-PULLDOWN', 'protocol', 'L1', 'high', 'FAIL',
    'USB Type-C connectors',
    'Passive sink CC1/CC2 lacks an independent nominal Rd path, shares a net or has an out-of-range termination',
    ['eda_direct:usbc_cc_pins', 'eda_direct:netlist', 'eda_direct:resistor_values'],
    'USB-C Sink requires independent 5.1k Rd pull-down on CC1 and CC2',
    'USB Type-C Cable and Connector Specification §4.5.2 (Rd = 5.1kΩ)',
    { ruleVersion: '1.1.0', onMissingEvidence: 'UNKNOWN', exceptions: ['USB-PD controller managed', 'Source/DFP or DRP role'], autofixEligibility: 'tier1_approved_only' }),
  rc('PROTO-I2C-PULLUP-RANGE', 'protocol', 'L2', 'medium', 'RISK',
    'Explicitly configured open-drain I2C lines with passive pull-ups to one rail',
    'Operating conditions specify a speed, capacitance or sink limit for the line',
    ['eda_direct:netlist', 'user_operating_condition:i2cBusSpeedKhz', 'user_operating_condition:i2cBusCapPf', 'resolved:pullup_rail'],
    'For parallel Rp, check (Vpu - VOLmax)/IOL <= Rp <= tr/(0.8473 Cb) and mode capacitance',
    'OpenStax University Physics Vol. 2 Ch. 10 / NXP UM10204 §6–7 / TI SLVA689A §2',
    { onMissingEvidence: 'UNKNOWN', exceptions: ['External, buffered or segmented buses need independent verification'] }),
  rc('PROTO-I2C-MISSING-PULLUP', 'protocol', 'L1', 'medium', 'RISK',
    'I2C SDA/SCL signal nets when policy i2cPullupPolicy === required',
    'Net matches I2C SDA/SCL and lacks pull-up resistor (direct or via series <=330ohm) or integrated-pullup buffer IC',
    ['eda_direct:netlist', 'user_operating_condition:i2cPullupPolicy'],
    'Open-drain I2C bus requires pull-up to valid I/O rail unless provided externally on host/module',
    'NXP UM10204 I2C-bus Specification §7.1',
    { ruleVersion: '1.2.0', exceptions: ['policy.rules.i2cPullupPolicy === external-on-host', 'policy.operatingConditions.externalPullups', 'Integrated pull-up TXS0101/2/4/8 (TI SCEA054)'], autofixEligibility: 'tier1_approved_only' }),
  rc('PROTO-USB-DP-DM-ERROR', 'protocol', 'L0', 'critical', 'FAIL',
    'USB D+ / D- pins on non-ESD-array components',
    'D+ and D- shorted together, tied to power/GND, or swapped across a shared net',
    ['eda_direct:netlist', 'eda_direct:pin_names'],
    'USB D+ must connect to D+, D- to D-, never shorted or tied to rail/GND',
    'USB 2.0 Differential Signaling Specification',
    { ruleVersion: '1.1.0', onMissingEvidence: 'UNKNOWN', exceptions: ['Symmetric ESD protection arrays'] }),
  rc('DERATE-CAP-VOLTAGE', 'derating', 'L3', 'low', 'RISK',
    'Capacitors with known rated voltage and >=2 resolved pin potentials',
    'ratedV < appliedV (L0 FAIL) or ratedV < appliedV * capDeratingFactor (L2/L3 RISK)',
    ['eda_direct:cap_rated_voltage', 'resolved:pin_potentials'],
    'ratedV >= appliedV (L0 absolute) and ratedV >= appliedV * capDeratingFactor (L3 policy derating)',
    'Capacitor Rated Voltage & MLCC DC-Bias Derating Practice',
    { ruleVersion: '1.2.0', exceptions: ['Custom policy capDeratingFactor adjustment'], onMissingEvidence: 'UNKNOWN' }),
  rc('DERATE-CAP-UNKNOWN-POTENTIAL', 'derating', 'L2', 'medium', 'RISK',
    'Capacitors with 1 known non-zero potential pin and >=1 unknown signal/bootstrap pin',
    'Unknown terminal is not a bounded rail-referenced pin or ratedV < knownV * factor',
    ['eda_direct:cap_rated_voltage', 'resolved:pin_potentials'],
    'Flag unknown differential voltage across capacitor for engineering review instead of assuming 0V',
    'Differential Capacitor Stress Review',
    { ruleVersion: '1.1.0', exceptions: ['Known bounded control pins (FB/EN/SDA/SCL) when ratedV >= knownV * factor'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-POWER-TRACE-TOO-NARROW', 'electrical', 'L2', 'high', 'RISK',
    'Routed PCB power/GND traces',
    'At least 10 mm total per power net below 8 mil (2/4-layer) or 5 mil (6+ layer), including branches',
    ['eda_direct:pcbRouting'],
    'Power trunk trace width should support expected current within acceptable ΔT',
    'IPC-2221 External Layer Conductor Ampacity Model (conditional on actual load current)',
    { ruleVersion: '1.3.0', exceptions: ['4+ layer GND nets', 'Separate narrow groups each below 10 mm retain medium review risk'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-NET-OPEN', 'dfm', 'L1', 'high', 'FAIL',
    'Offline two-layer signal routing', 'Top and bottom traces with bound electrical pads',
    ['eda_direct:pcbTraceSegments', 'eda_direct:pcbPads', 'eda_direct:pcbVias', 'eda_direct:pcbCopperAreas', 'eda_direct:pcbRoundCutouts'],
    'Required pins must share copper through verified plated transitions without unresolved drill or cutout intersections', 'PCB Connectivity Completeness',
    { stage: 'PCB', onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-UNROUTED-RATLINE', 'dfm', 'L1', 'high', 'FAIL',
    'Routed PCBs', 'Unrouted ratlines or incomplete nets > 0',
    ['eda_direct:pcbRouting', 'eda_direct:pcbDrcItems'],
    'All electrical nets must be routed prior to Gerber fabrication', 'PCB Connectivity Completeness'),
  rc('PCB-VIA-ANNULAR-RING-SMALL', 'dfm', 'L1', 'high', 'FAIL',
    'Routed PCBs with vias', 'Via annular ring < process minimum (3.85 mil 2-layer, 1.9 mil multilayer)',
    ['eda_direct:pcbRouting'],
    'Via pad diameter minus drill diameter must provide safe annular ring',
    'JLCPCB Drill Registration & Annular Ring Capability'),
  rc('PCB-DIFF-PAIR-LENGTH-MISMATCH', 'electrical', 'L3', 'medium', 'RISK',
    'High-speed differential pairs (USB, Ethernet TX/RX) >= 400 mil',
    'High-speed differential pair length mismatch >= 15 mm and > 25% of longer trace',
    ['eda_direct:pcbRouting'], 'High-speed differential pairs should be length-matched',
    'High-Speed Differential Skew Engineering Guideline',
    { ruleVersion: '1.1.0', exceptions: ['Low-speed differential buses (CAN, RS-485) exempt from 15 mm skew check'] }),
  rc('PCB-JLCPCB-PROCESS-UPCHARGE', 'dfm', 'L4', 'low', 'RISK',
    'PCB trace widths and via dimensions vs JLCPCB standard/free tiers',
    'Trace/via below screening thresholds for 2, 4 or 6+ layers',
    ['eda_direct:pcbRouting'], 'Inform user of fabrication process tier / upcharge implications',
    'JLCPCB PCB Manufacturing Capabilities, pricing screening heuristic only', { ruleVersion: '1.2.0' }),
  rc('SCH-DETACHED-NET-LABEL', 'electrical', 'L1', 'high', 'FAIL',
    'Schematic net labels and ports', 'Net label/port anchor is detached from wire/pin endpoint',
    ['eda_direct:schRouting'], 'Schematic net labels and ports must snap onto wire or pin endpoints',
    'EasyEDA Pro Schematic Connectivity Geometry'),
  rc('SCH-DANGLING-WIRE', 'electrical', 'L2', 'medium', 'RISK',
    'Schematic wire segments when SCH DRC reports wire/unconnected warnings',
    'Dangling wire endpoints > 0 and SCH DRC has wire warning',
    ['eda_direct:schRouting', 'eda_direct:schDrcItems'], 'Avoid dangling wire stubs in schematic',
    'Schematic Drafting & Connectivity Hygiene'),
  rc('DFM-UNANNOTATED-DESIGNATOR', 'dfm', 'L4', 'medium', 'FAIL',
    'All schematic components', 'Designator ends with "?" or SCH DRC reports AUTOREFDES',
    ['eda_direct:designators'], 'Every component must have a unique annotated designator for BOM/PnP',
    'BOM & Pick-and-Place Assembly Identification', { autofixEligibility: 'tier1_approved_only', blocksTapeoutByDefault: false }),
  rc('DFM-JLCPCB-SMT-EXTENDED', 'dfm', 'L4', 'low', 'RISK',
    'Passive resistors and capacitors when smtExtendedCheck !== false', 'Component partClass matches Extended Part',
    ['eda_direct:partClass'], 'Advisory hint to swap Extended passives for Basic Parts to reduce feeder change fees',
    'JLCPCB SMT Assembly Basic vs Extended Part Pricing', { exceptions: ['hand-solder-proto preset or smtExtendedCheck=false'] }),
  rc('DFM-PCB-DRC-VIOLATION', 'dfm', 'L1', 'high', 'FAIL',
    'Native EasyEDA Pro PCB DRC items', 'pcbDrcItems.length > 0 and pcbDrcState !== passed',
    ['eda_direct:pcbDrcItems'], 'PCB layout must satisfy design rules prior to manufacturing', 'EasyEDA Pro Native PCB DRC'),
  rc('DS-INTERNAL-LDO-EXTERNAL-LOAD', 'electrical', 'L1', 'high', 'FAIL',
    'IC pins marked forbidExternalIcSupply in verified datasheet profile',
    'Internal bias/LDO pin net connects to another active IC positive supply pin',
    ['manufacturer_verified:pinRules', 'eda_direct:netlist'],
    'Internal self-bias regulator pins must not power external ICs',
    'Manufacturer Datasheet Internal Regulator Pin Specifications'),
  rc('DS-PIN-CAP-LOAD-EXCEEDED', 'electrical', 'L1', 'medium', 'FAIL',
    'IC pins with verified maxCapacitiveLoadPf',
    'Total parsed GND-referenced capacitance on pin net > maxCapacitiveLoadPf * 1.05',
    ['manufacturer_verified:pinRules', 'eda_direct:capacitors'],
    'Direct capacitive load must not exceed datasheet stability limit',
    'Manufacturer Datasheet Output Stage Capacitive Load Limit', { onMissingEvidence: 'UNKNOWN' }),
  rc('DS-VREG-CAP-DIELECTRIC-ESR', 'electrical', 'L1', 'medium', 'FAIL',
    'Internal core VREG pins with requireLowEsrCeramicCap=true',
    'Tantalum or electrolytic capacitor decouples the VREG pin net to GND',
    ['manufacturer_verified:pinRules', 'eda_direct:capacitor_dielectric'],
    'Internal VREG compensation requires low-ESR ceramic MLCC capacitors',
    'Manufacturer Datasheet VREG Stability & ESR Specification'),
  rc('DS-FIXED-BUCK-FEEDBACK', 'electrical', 'L2', 'high', 'RISK',
    'Fixed-output TPS62825 variants and TPS62867 with resistor-selected fixed output',
    'FB nominal voltage deviates by more than 1% or FB and VOS refer to different nets',
    ['manufacturer_verified:device_profile', 'eda_direct:netlist'],
    'Sense the selected output directly, verify net labels and the mode resistor',
    'TI SLVSEF9I device comparison, SLUSDN8 Table 8-2', { onMissingEvidence: 'UNKNOWN' }),
  rc('DS-EP-WRONG-NET', 'electrical', 'L0', 'critical', 'FAIL',
    'ICs with epConnection === GND in verified datasheet profile', 'Exposed pad is connected to a non-GND net',
    ['manufacturer_verified:epConnection', 'eda_direct:ep_pin_net'],
    'GND-mandated Exposed Pad must connect only to GND',
    'Manufacturer Package Pinout & Thermal Pad Specification'),
  rc('DS-LDO-DROPOUT-UNDERVOLT', 'electrical', 'L1', 'high', 'FAIL',
    'Linear regulators with verified linearRegulator model', 'Vin - VoutNominal < minDropoutV',
    ['manufacturer_verified:linearRegulator', 'resolved:vin_voltage'], 'Vin - Vout >= minDropoutV',
    'Manufacturer Datasheet Dropout Voltage Specification', { onMissingEvidence: 'UNKNOWN' }),
  rc('DS-LDO-THERMAL-DISSIPATION', 'derating', 'L2', 'medium', 'RISK',
    'Linear regulators with Vin - Vout > maxSafeDropV or known componentLoads current',
    'Drop exceeds maxSafeDropV or computed Tj exceeds thermal threshold',
    ['manufacturer_verified:linearRegulator', 'resolved:vin_voltage'],
    'Tj = Ta + (Vin - Vout) * Iout * RthetaJA must stay within safe silicon junction limits',
    'Linear Power Dissipation P = (Vin - Vout) * Iout & JEDEC RθJA Thermal Model',
    { ruleVersion: '1.1.0', exceptions: ['Very low duty cycle / microamp load explicitly declared in operatingConditions.componentLoads'], onMissingEvidence: 'UNKNOWN' }),
  rc('DS-LDO-INPUT-CAP-INSUFFICIENT', 'electrical', 'L1', 'high', 'FAIL',
    'Linear regulators with verified minInputCapUf',
    'Total parsed GND-referenced input rail capacitance < minInputCapUf * 0.95',
    ['manufacturer_verified:linearRegulator', 'eda_direct:capacitors'], 'Total Cin >= minInputCapUf',
    'Manufacturer Datasheet Minimum Input Decoupling Requirement',
    { exceptions: ['Boards with 0 capacitors or unparsed capacitor values'], onMissingEvidence: 'UNKNOWN' }),
  rc('DS-MOSFET-VDS-EXCEEDED', 'electrical', 'L0', 'critical', 'FAIL',
    'MOSFETs with verified mosfetModel', 'Known |Vd - Vs| > vdsMaxV',
    ['manufacturer_verified:mosfetModel', 'resolved:drain_source_potentials'], '|Vds| <= vdsMaxV',
    'Manufacturer MOSFET Drain-Source Breakdown Rating V(BR)DSS', { onMissingEvidence: 'UNKNOWN' }),
  rc('DS-MOSFET-VGS-EXCEEDED', 'electrical', 'L0', 'critical', 'FAIL',
    'MOSFETs with verified mosfetModel', 'Known |Vg - Vs| > vgsMaxV',
    ['manufacturer_verified:mosfetModel', 'resolved:gate_source_potentials'], '|Vgs| <= vgsMaxV',
    'Manufacturer MOSFET Gate-Source Absolute Maximum Rating VGSS', { onMissingEvidence: 'UNKNOWN' }),
  rc('DS-MOSFET-INSUFFICIENT-VGS', 'electrical', 'L2', 'high', 'RISK',
    'MOSFETs with verified mosfetModel.vgsTestV', 'Gate is driven from a known logic/MCU rail with |Vg - Vs| < vgsTestV',
    ['manufacturer_verified:mosfetModel', 'resolved:gate_drive_voltage'],
    'Gate drive |Vgs| should reach RDS(on) test condition vgsTestV (never judge full turn-on by Vgs(th))',
    'Manufacturer MOSFET RDS(on) Test Condition VGS (not VGS(th))',
    { exceptions: ['Gate driver or level-shifted bootstrap supply'], onMissingEvidence: 'UNKNOWN' }),
  rc('DS-MOSFET-THERMAL-RISK', 'derating', 'L2', 'high', 'RISK',
    'MOSFETs with verified rdsOnMaxOhm, rThetaJaCPerW and user-declared componentLoads current',
    'Computed Tj = Ta + I^2 * Rds(on) * RthetaJA > 125°C',
    ['manufacturer_verified:mosfetModel', 'user_operating_condition:componentLoads'],
    'MOSFET conduction junction temperature must remain within safe operating limits',
    'Conduction Power Loss P = I^2 * RDS(on) & Thermal Resistance Model', { onMissingEvidence: 'UNKNOWN' }),
  rc('DS-MOSFET-BODY-DIODE-REVERSED', 'electrical', 'L0', 'critical', 'FAIL',
    'MOSFETs with verified mosfetModel and resolved Drain/Source potentials',
    'Intrinsic body diode (N-MOS S->D, P-MOS D->S) is forward-biased across rail-to-GND or higher-to-lower rail',
    ['manufacturer_verified:mosfetModel', 'resolved:drain_source_potentials'],
    'Intrinsic body diode must remain reverse-biased in off state to prevent rail-to-GND short or cross-rail back-feed',
    'MOSFET Intrinsic Body Diode Conduction Physics (N-MOS S->D, P-MOS D->S)',
    { stage: 'SCH', exceptions: ['Reverse-polarity protection P-MOSFET whose Source feeds an independent same-voltage load rail'], onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-DCDC-INDUCTOR-MISSING', 'electrical', 'L0', 'critical', 'FAIL',
    'Switching DC-DC regulator ICs with SW/PH/LX switch node pin connected',
    'Active IC has a connected SW/PH/LX switch pin and positive supply/boot pin, but zero inductors/chokes on the switch net',
    ['eda_direct:netlist', 'eda_direct:ic_pins', 'eda_direct:inductors'],
    'Switching regulator SW/PH/LX node must connect to a power inductor for energy storage and current limiting',
    'Buck/Boost Switching Converter Topology Fundamentals',
    { stage: 'SCH', exceptions: ['canvas_fallback mode without netlist'], onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-BACKFEED-PATH', 'electrical', 'L1', 'high', 'FAIL',
    'Unidirectional diodes and pull-up resistors bridging distinct voltage domains',
    'Diode conducts from higher positive rail to lower positive rail (Va - Vb >= 1.0V), or pull-up resistor ties a non-tolerant IC I/O pin to a rail > maxOp + 0.6V',
    ['eda_direct:netlist', 'resolved:rail_voltages', 'manufacturer_verified:pin_tolerance'],
    'No uncontrolled DC back-feeding path into a lower-voltage rail or non-tolerant IC ESD clamp diode',
    'Conditional pull-up risk only when tolerance unknown. INA226 SBOS547C §8.3, INA219 SBOS448G p.27 and INA228 SLYS021A pp.3–4 distinguish sense pins.',
    { ruleVersion: '1.1.0', stage: 'SCH', exceptions: ['Analog sense inputs on verified current monitors', 'Verified 5V-tolerant (FT) or off-state-tolerant pins', 'Bidirectional TVS diodes', 'DNP (addIntoBom=false)'], onMissingEvidence: 'UNKNOWN' }),
  rc('DERATE-RESISTOR-POWER', 'derating', 'L0', 'critical', 'FAIL',
    '2-pin BOM resistors (> 1.0 ohm) bridging two resolved potentials with |Va - Vb| >= 0.5V',
    'Calculated dissipation P = (Va - Vb)^2 / R exceeds rated power (FAIL) or 70% derating margin (RISK), or exceeds 0.125W with unknown package/rating (UNKNOWN)',
    ['eda_direct:resistor_value', 'resolved:pin_potentials', 'eda_direct:resistor_power_rating_or_package'],
    'Steady-state power dissipation P = V^2 / R must stay within resistor rated power and 70% derating guideline',
    'Joule Heating Law (P = V^2 / R) & Standard SMD Resistor Power Ratings',
    { stage: 'SCH', exceptions: ['DNP (addIntoBom=false)', 'Resistors <= 1.0 ohm handled by ELEC-POWER-RAIL-SHORT-RESISTOR'], onMissingEvidence: 'UNKNOWN' }),
  rc('PROTO-CAN-RS485-TERMINATION', 'protocol', 'L3', 'low', 'RISK',
    'CAN and RS-485 differential transceiver ICs and bridging termination resistors',
    'Transceiver CANH/CANL or RS485 A/B differential nets have no termination resistor, non-~120 ohm termination resistance, or unresolved template part number',
    ['eda_direct:netlist', 'eda_direct:transceiver_pins', 'eda_direct:resistors'],
    'Compare direct and split networks with cable Z0. 90–150 ohms is a project screening range for one nominal 120-ohm termination',
    'TI SLLA272D §6 / TI TCAN1043-Q1 §9.2.2.1 / OpenStax University Physics Vol. 2 §10.2',
    { stage: 'SCH', ruleVersion: '1.1.0', onMissingEvidence: 'UNKNOWN', exceptions: ['Mid-bus nodes', 'Multiple cable endpoints on one board'] }),
  rc('ELEC-BJT-OPEN-EMITTER', 'electrical', 'L1', 'high', 'FAIL',
    '3-pin discrete BOM BJT transistors exposing B/C/E pins',
    'Emitter (E) pin has empty net while Base (B) or Collector (C) is connected',
    ['eda_direct:netlist', 'eda_direct:transistor_pins'],
    'Discrete BJT emitter must connect to a return/bias circuit node rather than floating open',
    'BJT Conduction & Bias Return Path Fundamentals',
    { stage: 'SCH', exceptions: ['DNP (addIntoBom=false)', 'Completely isolated components handled by ELEC-ISOLATED-COMPONENT'] }),
  rc('DFM-DUPLICATE-DESIGNATOR', 'dfm', 'L1', 'medium', 'FAIL',
    'All annotated schematic components (non-empty, not ending with "?")',
    'Multiple distinct physical component instances (distinct uniqueIds) share the exact same annotated designator',
    ['eda_direct:designators', 'eda_direct:uniqueIds'],
    'Every distinct physical component across schematic pages must have a unique annotated designator (multi-unit symbols sharing one uniqueId are valid)',
    'Schematic BOM & Netlist Component Identity Integrity',
    { stage: 'SCH', exceptions: ['Multi-unit symbols sharing the same uniqueId', 'Unannotated "?" designators handled by DFM-UNANNOTATED-DESIGNATOR'] }),
  rc('PCB-FOOTPRINT-PIN-MISMATCH', 'dfm', 'L0', 'critical', 'FAIL',
    'Components present in both schematic netlist and PCB pads',
    'A connected schematic pin number has no matching physical pad on the PCB footprint',
    ['eda_direct:netlist', 'eda_direct:pcb_pads'],
    'Every connected schematic pin must map 1-to-1 to a physical PCB footprint pad',
    'Schematic-to-PCB Footprint Pin Mapping Consistency',
    { stage: 'PCB', exceptions: ['canvas_fallback mode or boards without collected pcbPads'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-POWER-BOTTLENECK', 'electrical', 'L1', 'high', 'RISK',
    'Multi-layer power rails and high-current copper trunks',
    'Multi-layer power rail transitions via a single small via (FAIL when declared load exceeds IPC-2152 estimate; RISK when load unknown) or wide trunk necks down abruptly',
    ['eda_direct:pcb_trace_segments', 'eda_direct:pcb_vias', 'user_operating_condition:componentLoads'],
    'Power rail via count and trace width must avoid localized current-density bottlenecks',
    'IPC-2152 / IPC-2221 Copper & Via Current-Carrying Geometry Guidelines (not a thermal simulation)',
    { stage: 'PCB', ruleVersion: '1.1.0', exceptions: ['Low-current sense/bias taps explicitly declared in operatingConditions'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-DECOUPLING-LOOP-DISTANCE', 'electrical', 'L2', 'medium', 'RISK',
    'Active IC power pins and local decoupling capacitors (<=2.2uF) on the same rail',
    'Nearest local decoupling capacitor pad is > 10 mm from the IC power pin pad',
    ['eda_direct:pcb_pads', 'eda_direct:netlist'],
    'Local decoupling capacitors should be placed within <= 10 mm (ideally 3–5 mm) of IC power pins',
    'High-Frequency Decoupling Loop Inductance Layout Guidelines',
    { stage: 'PCB', exceptions: ['Rails with no local decoupling capacitors (covered by ELEC-IC-DECOUPLING-MISSING)'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-HIGH-SPEED-RETURN-PATH', 'electrical', 'L2', 'medium', 'RISK',
    'High-speed / clock / differential nets transitioning layers or routing over reference planes',
    'Signal via lacks a nearby ground via, or a trace has a gap in adjacent ground fill. Local, concentric signal antipads with same-reference vias within 3 mm remain reviewable risks',
    ['eda_direct:pcb_trace_segments', 'eda_direct:pcb_vias', 'eda_direct:pcb_copper_areas'],
    'High-speed signals require continuous adjacent reference planes and nearby GND return vias at layer transitions',
    'TI SPRAAR7J §2.4, Bogatin Signal and Power Integrity §7.14. The 3 mm screening radius is an OhmWatch heuristic',
    { stage: 'PCB', ruleVersion: '1.3.0', exceptions: ['Segments shorter than 4 mm are excluded from the plane check'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-SWITCHING-NOISE-PROXIMITY', 'electrical', 'L2', 'high', 'RISK',
    'Switching regulator SW/PH/LX nodes near sensitive analog/FB/clock traces, and crystal-to-MCU layout distance',
    'SW node trace runs within < 1.0 mm of sensitive trace on same/adjacent layer, or crystal pads are > 15 mm from MCU clock pads',
    ['eda_direct:pcb_trace_segments', 'eda_direct:pcb_pads'],
    'Keep high di/dt switching nodes separated from sensitive nets (>=1 mm) and crystals close to MCU (<=15 mm)',
    'SMPS Layout & Crystal Oscillator Placement Guidelines (not an EMC simulation)',
    { stage: 'PCB', exceptions: ['Shielded inner-layer separation with intervening solid GND plane'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-ISOLATION-CLEARANCE', 'electrical', 'L1', 'critical', 'FAIL',
    'High-voltage (>=48V or HV/AC-named) copper relative to low-voltage (<=24V/GND) traces, pads and vias on the same layer',
    'Same-layer copper clearance falls below the project voltage tier, or HV net lacks declared peak voltage (UNKNOWN)',
    ['eda_direct:pcb_trace_segments', 'eda_direct:pcb_pads', 'eda_direct:pcb_vias', 'resolved:rail_voltages'],
    'Minimum clearance >= 0.6mm (48–100V), >= 1.5mm (100–300V), >= 2.5mm (>300V) baseline',
    'OhmWatch geometric screening thresholds, not a safety certification',
    { stage: 'PCB', ruleVersion: '1.1.0', exceptions: ['Conformal coated or potted assemblies verified to target safety standard'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-THERMAL-VIA-INSUFFICIENT', 'dfm', 'L2', 'medium', 'RISK',
    'Active ICs with Exposed Thermal Pads (EP) on PCB',
    'Exposed Pad footprint contains 0 thermal vias tying heat to inner/bottom copper planes',
    ['eda_direct:pcb_pads', 'eda_direct:pcb_vias'],
    'Exposed thermal pads on power ICs should include thermal vias to dissipate heat',
    'JEDEC / Manufacturer Exposed Pad Thermal Via Array Guidelines (not a thermal simulation)',
    { stage: 'PCB', exceptions: ['Floating/isolated EP explicitly specified by datasheet'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-STACKUP-LAYER-MISMATCH', 'dfm', 'L2', 'medium', 'RISK',
    'PCB enabled copper layers vs physical stackup manager copper layer count',
    'Both enabledCopperLayerCount (layerStatus===1 SIGNAL layers) and physicalCopperLayerCount (getStackup) are collected and disagree',
    ['eda_direct:pcb_stackup'],
    'Enabled copper layer count in Layer Manager should match physical stackup layer count for accurate impedance and fab ordering',
    'EasyEDA Pro Layer Manager vs Physical Stackup Consistency Check',
    { stage: 'PCB', exceptions: ['Boards without collected layer/stackup metadata'], onMissingEvidence: 'NOT_APPLICABLE' }),
  rc('PCB-BOTTOM-CONNECTOR', 'dfm', 'L2', 'medium', 'RISK',
    'Populated connectors on a board with top-side components',
    'A connector body is mounted on BottomLayer while another component is on TopLayer',
    ['eda_direct:pcb_components'],
    'Review mating orientation, pin order, enclosure clearance and assembly process',
    'PCB component placement and mechanical assembly review',
    { stage: 'PCB', exceptions: ['Bottom-only boards', 'DNP'], onMissingEvidence: 'UNKNOWN' }),
  rc('PCB-USB-ESD-PLACEMENT', 'protocol', 'L2', 'medium', 'RISK',
    'USB D+/D- ESD/TVS protection devices on PCB',
    'USB connector, ESD protection device, and downstream IC share USB D+/D- nets and PCB pads place ESD behind the IC or >15 mm from the USB receptacle',
    ['eda_direct:netlist', 'eda_direct:pcb_pads'],
    'USB ESD protection should sit physically close to the USB receptacle (<=15 mm) and ahead of the protected IC along the signal path',
    'IEC 61000-4-2 & USB 2.0 ESD Layout Placement Guidelines',
    { stage: 'PCB', exceptions: ['Boards without USB ESD devices or without collected PCB pads'], onMissingEvidence: 'NOT_APPLICABLE' }),
  rc('PROTO-USB-VBUS-CAP-EXCEEDED', 'protocol', 'L2', 'medium', 'RISK',
    'USB device/sink VBUS input rails directly connected to a USB receptacle',
    'Total parsed GND-referenced capacitance directly on a non-host/non-hub USB VBUS net exceeds 12 uF (10 uF USB 2.0 limit + 20% tolerance)',
    ['eda_direct:netlist', 'eda_direct:capacitors'],
    'Raw VBUS capacitance on a USB device/sink port should remain <= 10 uF to prevent host VBUS inrush droop',
    'USB 2.0 Specification §7.2.4.1 Inrush Current Limiting (C_VBUS <= 10 uF)',
    { stage: 'SCH', exceptions: ['USB Host/Hub downstream ports (which require >=120 uF bulk cap)', 'Ports isolated behind an inrush-limiting load switch or series diode/fuse'], onMissingEvidence: 'NOT_APPLICABLE' }),
  rc('ELEC-POWER-PROTECTION-ORDER', 'electrical', 'L2', 'medium', 'RISK',
    'External power inputs containing both a series fuse/PTC and a shunt TVS diode',
    'Shunt TVS to GND sits on the unfused connector net while the series fuse/PTC feeds active downstream ICs with no TVS on the protected side',
    ['eda_direct:netlist', 'eda_direct:fuses', 'eda_direct:tvs'],
    'Overvoltage clamp TVS should sit downstream of the input fuse/PTC so sustained clamping current trips the fuse safely',
    'Input Overvoltage / Overcurrent Protection Topology (Connector -> Fuse/PTC -> TVS -> Load)',
    { stage: 'SCH', exceptions: ['Intentional primary-side lightning arrestors paired with secondary protection'], onMissingEvidence: 'NOT_APPLICABLE' }),
  rc('ELEC-BOOTSTRAP-CAP-MISSING', 'electrical', 'L1', 'high', 'FAIL',
    'Active Buck/Boost converters and half-bridge gate drivers exposing BOOT/BST/VB and SW/VS pins',
    'Connected switch node has a BOOT/BST/VB bootstrap pin that floats, shorts to GND/SW, or lacks a bootstrap capacitor across BOOT and SW',
    ['eda_direct:netlist', 'eda_direct:ic_pins', 'eda_direct:capacitors'],
    'High-side N-MOSFET bootstrap gate supply requires a floating capacitor between BOOT/VB and SW/VS',
    'High-Side Bootstrap Gate-Drive Circuit Topology (BOOT/VB -> C_boot -> SW/VS)',
    { stage: 'SCH', exceptions: ['canvas_fallback mode without netlist', 'Unused half-bridge channel with unconnected SW/VS pin'], onMissingEvidence: 'UNKNOWN' }),
  rc('ELEC-ISOLATION-GROUND-SHORT', 'electrical', 'L0', 'critical', 'FAIL',
    'Active isolator ICs, optocouplers, and isolated power modules with paired primary/secondary pins',
    'Primary and secondary isolation ground pins (GND1/GND2, GNDA/GNDB, VSSA/VSSB) or isolator power domains share the same net',
    ['eda_direct:netlist', 'eda_direct:ic_pins'],
    'Galvanic isolation barrier requires physically separate primary and secondary ground/power nets',
    'Galvanic Isolation Barrier Integrity (IEC 62368-1 / Isolated Transceiver & Gate Driver Practice)',
    { stage: 'SCH', exceptions: ['Non-isolated dual-VDD MCUs without paired isolation ground pins'], onMissingEvidence: 'NOT_APPLICABLE' }),
  rc('PROTO-SPI-CS-CONFLICT', 'protocol', 'L2', 'medium', 'RISK',
    'Signal nets connecting >=2 distinct non-MCU SPI slave ICs on CS/SS chip-select pins',
    'Multiple non-MCU slave ICs share the exact same CS/SS net without daisy-chain architecture',
    ['eda_direct:netlist', 'eda_direct:pin_names'],
    'Each independent SPI slave device must have a dedicated chip-select line to avoid MISO bus contention',
    'SPI Bus Chip-Select Isolation (4-Wire SPI Topology)',
    { stage: 'SCH', lifecycle: 'SHADOW', exceptions: ['Daisy-chain shift registers / LED drivers (74HC595/MAX7219/WS2812/TMC)', 'MCU master CS outputs'], onMissingEvidence: 'NOT_APPLICABLE' }),
  rc('GBR-PARSE-INTEGRITY', 'dfm', 'L1', 'critical', 'FAIL',
    'Gerber/Excellon archive security, format syntax, and feature coverage boundary', 'Gerber/CAM package is provided',
    ['eda_direct:gerber_files'],
    'Archive must pass security checks (no traversal/symlink/zip-bomb) and valid RS-274X/Excellon syntax',
    'Ucamco Gerber Layer Format Specification Rev 2026.05 & Secure Archive Policy', { stage: 'GBR', ruleVersion: '1.1.0' }),
  rc('GBR-LAYER-COMPLETENESS', 'dfm', 'L1', 'high', 'FAIL',
    'Required PCB fabrication layers, duplicate layer conflicts, and .gbrjob layer count consistency', 'Gerber/CAM package is parsed',
    ['eda_direct:gerber_files'],
    'Package must contain unique copper layers, matching .gbrjob layer count, soldermask, and drill files',
    'Ucamco Gerber X2 & Job File Specification Rev 2020.08', { stage: 'GBR', onMissingEvidence: 'UNKNOWN' }),
  rc('GBR-BOARD-OUTLINE-INVALID', 'dfm', 'L1', 'critical', 'FAIL',
    'Board outline (Profile) closure and fab dimension bounds', 'Gerber/CAM package is parsed',
    ['eda_direct:gerber_profile'],
    'Board outline must be present, closed within 0.05mm tolerance, and within fab min/max board size',
    'Ucamco Gerber Profile Specification & JLCPCB FR-4 Capabilities', { stage: 'GBR', onMissingEvidence: 'UNKNOWN' }),
  rc('GBR-DRILL-ALIGNMENT', 'dfm', 'L1', 'critical', 'FAIL',
    'Excellon drill registration against the board outline and drill span',
    'Excellon drill files and board outline are present',
    ['eda_direct:gerber_profile', 'eda_direct:excellon_drills'],
    'Check the swept slot against the closed profile and plated hits against lands at both span endpoints',
    'CAM Drill-to-Gerber Registration Verification', { stage: 'GBR', onMissingEvidence: 'UNKNOWN' }),
  rc('GBR-COPPER-TRACE-WIDTH', 'dfm', 'L1', 'high', 'FAIL',
    'Minimum copper trace width against selected fab process profile', 'Copper layers and fab process profile are present',
    ['eda_direct:gerber_copper', 'fab_profile:min_trace_width'],
    'Copper draw segment width >= selected fab process minimum trace width', JLC_FAB_PROV, { stage: 'GBR', ruleVersion: '1.1.0' }),
  rc('GBR-NET-OPEN', 'dfm', 'L1', 'high', 'FAIL',
    'Gerber copper connectivity', 'Registered required endpoints or named copper islands',
    ['eda_direct:gerber_copper', 'eda_direct:gerber_drills'],
    'Required endpoints must share a copper path. Labels alone only establish risk.', 'CAM Connectivity',
    { stage: 'GBR', onMissingEvidence: 'UNKNOWN' }),
  rc('GBR-COPPER-CLEARANCE', 'dfm', 'L1', 'high', 'FAIL',
    'Minimum copper-to-copper spacing and short detection on positive-polarity copper layers',
    'Copper layers and fab process profile are present',
    ['eda_direct:gerber_copper', 'fab_profile:min_trace_spacing'],
    'Respect fab spacing and check conflicting X2 nets across verified plated spans (negative polarity emits UNKNOWN)',
    JLC_FAB_PROV, { stage: 'GBR', ruleVersion: '1.1.0', exceptions: ['Same-net X2 %TO.N% copper features or connected endpoints'], onMissingEvidence: 'UNKNOWN' }),
  rc('GBR-DRILL-ANNULAR-RING', 'dfm', 'L1', 'high', 'FAIL',
    'Minimum drill hole diameter, G85 plated slot width, via and component PTH annular rings, and drill-to-track clearance',
    'Excellon drill files and fab process profile are present',
    ['eda_direct:excellon_drills', 'eda_direct:gerber_copper', 'fab_profile:drill_limits'],
    'Drills, slots, annular rings, and hole-to-copper clearances must meet selected fab capabilities',
    JLC_FAB_PROV, { stage: 'GBR', ruleVersion: '1.3.0', onMissingEvidence: 'UNKNOWN' }),
  rc('GBR-COPPER-TO-EDGE', 'dfm', 'L1', 'high', 'FAIL',
    'Copper-to-board-outline clearance', 'Valid board outline, copper layers, and fab process profile are present',
    ['eda_direct:gerber_profile', 'eda_direct:gerber_copper', 'fab_profile:copper_to_edge'],
    'Copper features must stay >= fab minimum clearance from routed board outline',
    JLC_FAB_PROV, { stage: 'GBR', exceptions: ['Castellated holes or edge-plated pads'], onMissingEvidence: 'UNKNOWN' }),
  rc('GBR-SOLDERMASK-SILKSCREEN', 'dfm', 'L2', 'medium', 'RISK',
    'Solder mask bridge (dam), silkscreen line width, and silkscreen-over-pad checks',
    'Soldermask or silkscreen layers and fab process profile are present',
    ['eda_direct:gerber_soldermask', 'eda_direct:gerber_silkscreen', 'fab_profile:sm_silk_limits'],
    'Solder mask dams >= color-dependent minimum, silkscreen width >= 0.15mm, no silkscreen over exposed pads',
    JLC_FAB_PROV, { stage: 'GBR' }),
  rc('SYNC-SCH-PCB-COMPONENT', 'dfm', 'L1', 'critical', 'FAIL',
    'SCH<->PCB component completeness, multi-unit merging, DNP bare-board handling, and footprint matching',
    'Absence claims require complete collection on the side where a component is missing',
    ['eda_direct:sch_components', 'eda_direct:pcb_components'],
    'Every schematic BOM component must appear on PCB with matching footprint (handling DNP/mechanical/NetTie exceptions)',
    'Cross-Stage SCH<->PCB Design Integrity Check',
    { stage: 'SYNC', ruleVersion: '1.1.0', exceptions: ['Mounting holes, fiducials, testpoints, logos, and declared Net Ties'], onMissingEvidence: 'UNKNOWN' }),
  rc('SYNC-SCH-PCB-NETLIST', 'dfm', 'L1', 'critical', 'FAIL',
    'SCH<->PCB endpoint-set topology comparison (net-name invariant), unrouted ratlines, and unintended shorts',
    'Both sources are complete and required schematic endpoints are comparable with PCB pad nets',
    ['eda_direct:sch_netlist', 'eda_direct:pcb_pads'],
    'Endpoint connectivity partitions must match between SCH and PCB (exempting declared Net Ties)',
    'Cross-Stage Topology Equivalence Verification',
    { stage: 'SYNC', ruleVersion: '1.1.0', exceptions: ['Declared Net Tie / short-jumper bridges'], onMissingEvidence: 'UNKNOWN' }),
  rc('SYNC-PCB-GBR-LAYERS', 'dfm', 'L1', 'critical', 'FAIL',
    'PCB copper stackup layer count vs Gerber package copper layer count',
    'Both PCB and parsed Gerber package are present',
    ['eda_direct:pcb_stackup', 'eda_direct:gerber_files'],
    'Gerber copper layer count must match PCB copper layer count',
    'Cross-Stage PCB<->Gerber Fabrication Consistency', { stage: 'SYNC', onMissingEvidence: 'UNKNOWN' }),
  rc('SYNC-PCB-GBR-DRILLS', 'dfm', 'L1', 'critical', 'FAIL',
    'PCB vias/TH drills vs Excellon drill hits (rigid-transform & tolerance invariant)',
    'Both PCB drills and Gerber Excellon files are present',
    ['eda_direct:pcb_vias', 'eda_direct:pcb_pads', 'eda_direct:excellon_drills'],
    'All PCB drill coordinates and hole diameters must match Excellon within ±0.05mm after rigid alignment',
    'Cross-Stage PCB<->Excellon Drill Registration Check', { stage: 'SYNC', ruleVersion: '1.3.0', onMissingEvidence: 'UNKNOWN' }),
  rc('SYNC-PCB-GBR-COPPER-MASK', 'dfm', 'L1', 'critical', 'FAIL',
    'PCB copper pad & soldermask opening geometry vs Gerber copper/soldermask layers',
    'Both PCB pads and Gerber copper/soldermask layers are present',
    ['eda_direct:pcb_pads', 'eda_direct:gerber_copper', 'eda_direct:gerber_soldermask'],
    'PCB pads must align with Gerber copper flashes and soldermask openings within ±0.08mm',
    'Cross-Stage PCB<->Gerber Geometry Alignment Verification', { stage: 'SYNC', ruleVersion: '1.2.0', onMissingEvidence: 'UNKNOWN' }),
];

export const RULE_CONTRACTS: ReadonlyMap<string, RuleContract> = new Map(
  CORE_CONTRACTS.map((c) => [
    c.ruleId,
    { ...c, stage: c.stage ?? inferRuleStage(c.ruleId), enabledByDefault: c.enabledByDefault ?? (c.lifecycle === 'ACTIVE' || c.lifecycle === 'APPROVED') },
  ]),
);

export function getRulesByStage(stage: ReviewStage): RuleContract[] {
  return Array.from(RULE_CONTRACTS.values()).filter((c) => (c.stage ?? inferRuleStage(c.ruleId)) === stage);
}

let cachedDefaultRulesDigest: string | null = null;
let cachedSortedRuleEntries: string[] | null = null;

export function getRulesVersionDigest(disabledRuleIds?: readonly string[]): string {
  if (!cachedSortedRuleEntries) {
    cachedSortedRuleEntries = Array.from(RULE_CONTRACTS.values())
      .map((c) => `${c.ruleId}@${c.ruleVersion}:${c.stage ?? inferRuleStage(c.ruleId)}:${c.lifecycle}`)
      .sort();
  }
  if (!disabledRuleIds || disabledRuleIds.length === 0) {
    if (!cachedDefaultRulesDigest) {
      cachedDefaultRulesDigest = createHash('sha256')
        .update(JSON.stringify({ entries: cachedSortedRuleEntries, disabled: [] }), 'utf-8')
        .digest('hex');
    }
    return cachedDefaultRulesDigest;
  }
  const disabled = [...disabledRuleIds].sort();
  return createHash('sha256').update(JSON.stringify({ entries: cachedSortedRuleEntries, disabled }), 'utf-8').digest('hex');
}

export function getRuleContract(ruleId: string): RuleContract {
  const existing = RULE_CONTRACTS.get(ruleId);
  if (existing) return existing;
  return {
    ruleId,
    ruleVersion: '1.0.0',
    stage: inferRuleStage(ruleId),
    category: 'electrical',
    authority: 'L1',
    lifecycle: 'ACTIVE',
    enabledByDefault: true,
    scope: 'Datasheet-specific pin constraint',
    applicableWhen: 'Matched verified datasheet profile defines this pin rule',
    requiredFacts: ['manufacturer_verified:pinRules', 'eda_direct:pin_nets'],
    constraint: 'Pin must satisfy manufacturer datasheet requirement',
    exceptions: [],
    onMissingEvidence: 'NOT_APPLICABLE',
    defaultSeverity: 'high',
    defaultConclusion: 'FAIL',
    provenance: 'Manufacturer Datasheet Pin Rule',
    autofixEligibility: 'none',
    blocksTapeoutByDefault: true,
  };
}

export function hydrateFindingWithContract(
  finding: AuditFinding,
  options?: { shadowRuleIds?: Set<string> },
): AuditFinding {
  const contract = getRuleContract(finding.ruleId);
  const isShadow = options?.shadowRuleIds?.has(finding.ruleId) ?? false;
  const authority = finding.authority ?? contract.authority;
  const conclusion =
    finding.conclusion ??
    (authority === 'L3' || authority === 'L4'
      ? contract.defaultConclusion
      : finding.reviewStatus === 'REVIEW_REQUIRED' && contract.defaultConclusion !== 'UNKNOWN'
        ? 'RISK'
        : contract.defaultConclusion);

  return {
    ...finding,
    ruleVersion: finding.ruleVersion ?? contract.ruleVersion,
    stage: finding.stage ?? contract.stage ?? inferRuleStage(finding.ruleId),
    authority,
    conclusion,
    lifecycle: finding.lifecycle ?? (isShadow ? 'SHADOW' : contract.lifecycle),
    factSources: finding.factSources ?? ['eda_direct'],
  };
}

export function partitionFindingsByLifecycle(
  findings: AuditFinding[],
  options?: { shadowRuleIds?: Set<string> },
): { activeFindings: AuditFinding[]; shadowFindings: AuditFinding[] } {
  const activeFindings: AuditFinding[] = [];
  const shadowFindings: AuditFinding[] = [];
  for (const raw of findings) {
    const hydrated = hydrateFindingWithContract(raw, options);
    if (hydrated.lifecycle === 'SHADOW') {
      shadowFindings.push({ ...hydrated, autoFixable: false });
    } else if (hydrated.lifecycle === 'ACTIVE' || hydrated.lifecycle === 'APPROVED') {
      activeFindings.push(hydrated);
    }
  }
  return { activeFindings, shadowFindings };
}
