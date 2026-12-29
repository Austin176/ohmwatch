// SPDX-License-Identifier: AGPL-3.0-only
import type { RuleContract } from './ruleContract.ts';

export const TRACE = 'PCB-TRACE-CURRENT-BOTTLENECK';
export const VIA = 'PCB-VIA-CURRENT-BOTTLENECK';
export const RF = 'PCB-RF-ANTENNA-KEEPOUT-COPPER';
export const XTAL = 'PCB-XTAL-LAYOUT-HAZARD';

function physical(ruleId: string, scope: string, applicableWhen: string, requiredFacts: string[],
  constraint: string, exceptions: string[]): RuleContract {
  return {
    ruleId, scope, applicableWhen, requiredFacts, constraint, exceptions,
    stage: 'PCB', category: 'dfm', authority: 'L2', lifecycle: 'ACTIVE', ruleVersion: '1.0.0',
    defaultSeverity: ruleId === XTAL ? 'medium' : 'high', defaultConclusion: 'RISK',
    onMissingEvidence: 'UNKNOWN', provenance: 'OhmWatch PCB geometry screening heuristics, subject to engineering review',
    autofixEligibility: 'none', blocksTapeoutByDefault: false,
  };
}

const pathFacts = ['eda_direct:pcb_pads', 'eda_direct:pcb_traces', 'eda_direct:pcb_vias', 'eda_direct:pcb_copper', 'conditional_inference:power_path'];
export const pcbTrapContracts = [
  physical(TRACE, 'Power trunk width', 'Identified power path at ≥1.5 A design reference', pathFacts,
    'Review unavoidable outer tracks ≤10 mil over 1.5 mm with ≤1 oz copper', ['Parallel copper', 'Short fanout']),
  physical(VIA, 'Power layer transition', 'Identified power path at ≥1.5 A design reference', pathFacts,
    'Review a single through via with drill ≤12 mil between outer layers', ['Parallel transitions']),
  physical(RF, 'On-module PCB antenna', 'Known integrated antenna with unique three-sided pad pattern',
    ['eda_direct:pcb_components', 'eda_direct:pcb_pads', 'eda_direct:pcb_copper'],
    'Keep projected antenna core clear on all copper layers', ['External antenna variants', 'Pour cutouts']),
  physical(XTAL, 'Passive oscillator loop', 'Crystal paired to both oscillator pins of one controller',
    ['eda_direct:pcb_pads', 'eda_direct:netlist', 'eda_direct:pcb_traces'],
    'Review pad distance >18 mm or adjacent switch-node crossing', ['Active oscillators', 'Nonadjacent layers']),
];
