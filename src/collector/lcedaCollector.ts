import { invokeCode } from '../cli/lceda.ts';

export interface ComponentPin {
  number: string;
  name: string;
  net: string;
}

export interface ProjectComponent {
  designator: string;
  partNumber: string;
  displayName: string;
  manufacturer?: string;
  lcscId?: string;
  footprint?: string;
  partClass?: string;
  datasheetUrl?: string;
  supplyVoltage?: string;
  value?: string;
  ratedVoltage?: string;
  description?: string;
  addIntoBom?: boolean;
  addIntoPcb?: boolean;
  pins: ComponentPin[];
}

export interface ProjectNet {
  name: string;
  pins: Array<{ designator: string; pinNumber: string; pinName: string }>;
}

export interface PcbDrcItem {
  ruleName?: string;
  message?: string;
  severity?: string;
  raw?: unknown;
}

export interface ProjectSnapshot {
  projectName: string;
  projectUuid?: string;
  boardName?: string;
  capturedAt: string;
  components: ProjectComponent[];
  nets: ProjectNet[];
  schDrcPassed: boolean;
  pcbDrcItems: PcbDrcItem[];
}

const COLLECT_SCRIPT = `
const proj = await eda.dmt_Project.getCurrentProjectInfo();
const boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];
const compsRaw = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];

const components = [];
const netMap = new Map();

for (const c of compsRaw) {
  const compRef = c.getState_Component?.() || {};
  const compRefName = String(compRef.name || '');
  const designator = String(c.getState_Designator?.() || '').trim();
  const other = c.getState_OtherProperty?.() || {};
  const addIntoBom = c.getState_AddIntoBom?.();
  const addIntoPcb = c.getState_AddIntoPcb?.();

  // Filter out sheet frames / title blocks / pure graphic symbols
  if (!designator && (/drawing-symbol|frame|title/i.test(compRefName) || other['Page Size'])) {
    continue;
  }

  const mfgId = String(c.getState_ManufacturerId?.() || '').trim();
  const rawName = String(c.getState_Name?.() || '').trim();
  const lcscPartName = String(other['LCSC Part Name'] || '').trim();
  const partNumber = mfgId || compRefName || (rawName.startsWith('={') ? '' : rawName) || 'UNKNOWN';
  const displayName = lcscPartName ? (partNumber + ' (' + lcscPartName + ')') : partNumber;

  const pinsRaw = (typeof c.getAllPins === 'function') ? ((await c.getAllPins().catch(() => [])) || []) : [];
  const pins = pinsRaw.map(p => {
    const number = String(p.getState_PinNumber?.() || '').trim();
    const name = String(p.getState_PinName?.() || '').trim();
    const net = String(p.getState_Net?.() || '').trim();
    if (net) {
      if (!netMap.has(net)) netMap.set(net, []);
      netMap.get(net).push({ designator: designator || partNumber, pinNumber: number, pinName: name });
    }
    return { number, name, net };
  });

  const value = String(
    other['Value'] ||
    other['Resistance'] ||
    other['Capacitance'] ||
    other['Inductance'] ||
    ''
  ).trim();

  const ratedVoltage = String(
    other['Voltage Rated'] ||
    other['Voltage - Rated'] ||
    other['Rated Voltage'] ||
    ''
  ).trim();

  components.push({
    designator: designator || '?',
    partNumber,
    displayName,
    manufacturer: String(c.getState_Manufacturer?.() || '').trim() || undefined,
    lcscId: String(c.getState_SupplierId?.() || '').trim() || undefined,
    footprint: String(other['Supplier Footprint'] || '').trim() || undefined,
    partClass: String(other['JLCPCB Part Class'] || '').trim() || undefined,
    datasheetUrl: String(other['Datasheet'] || '').trim() || undefined,
    supplyVoltage: String(other['Voltage - Supply'] || '').trim() || undefined,
    value: value || undefined,
    ratedVoltage: ratedVoltage || undefined,
    description: String(other['Description'] || '').trim() || undefined,
    addIntoBom: typeof addIntoBom === 'boolean' ? addIntoBom : undefined,
    addIntoPcb: typeof addIntoPcb === 'boolean' ? addIntoPcb : undefined,
    pins
  });
}

const nets = Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins }));
const schDrcPassed = Boolean(await eda.sch_Drc.check(false, false, false).catch(() => false));

let pcbDrcItems = [];
try {
  const pcbRes = await eda.pcb_Drc.getDrcResult?.();
  if (Array.isArray(pcbRes)) {
    pcbDrcItems = pcbRes.map(item => ({
      ruleName: item?.ruleName || item?.type || 'PCB_DRC',
      message: item?.message || item?.description || JSON.stringify(item),
      severity: item?.severity || 'error',
      raw: item
    }));
  }
} catch {
  // PCB document may not be open yet; degrade gracefully
}

return {
  projectName: proj?.friendlyName || 'Untitled',
  projectUuid: proj?.uuid,
  boardName: boards[0]?.name,
  capturedAt: new Date().toISOString(),
  components,
  nets,
  schDrcPassed,
  pcbDrcItems
};
`;

export async function collectProjectSnapshot(sessionId: string): Promise<ProjectSnapshot> {
  return invokeCode<ProjectSnapshot>(sessionId, COLLECT_SCRIPT, 60_000);
}
