import { invokeCode } from '../cli/lceda.ts';

export interface ComponentPin {
  number: string;
  name: string;
  net: string;
}

export interface ProjectComponent {
  uniqueId: string;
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
  pins: Array<{
    uniqueId: string;
    designator: string;
    pinNumber: string;
    pinName: string;
  }>;
}

export interface SchDrcItem {
  type: 'fatalError' | 'error' | 'warn' | string;
  rule: string;
  net?: string;
  primitiveCount: number;
}

export interface PcbDrcItem {
  ruleName: string;
  errorType: string;
  explanation: string;
  obj1?: string;
  obj1Type?: string;
  obj2?: string;
  obj2Type?: string;
  position?: { x: number; y: number };
}

export interface ProjectSnapshot {
  projectName: string;
  projectUuid?: string;
  boardName?: string;
  capturedAt: string;
  netlistSource: 'jlceda_netlist_v2' | 'canvas_fallback';
  components: ProjectComponent[];
  nets: ProjectNet[];
  schDrcPassed: boolean;
  schDrcStrictPassed: boolean;
  schDrcItems: SchDrcItem[];
  pcbDrcState: string;
  pcbDrcItems: PcbDrcItem[];
  unannotatedFromSource?: string[];
}

const COLLECT_SCRIPT = `
const proj = await eda.dmt_Project.getCurrentProjectInfo();
const boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];

// 1. Read raw canvas components on active page to preserve unannotated '?' designators
const rawDesignatorByUid = new Map();
const compsRaw = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
for (const c of compsRaw) {
  const uid = String(c.getState_UniqueId?.() || '').trim();
  const des = String(c.getState_Designator?.() || '').trim();
  if (uid && des) {
    rawDesignatorByUid.set(uid, des);
  }
}

// 2. Primary multi-sheet net & component source: JLCEDA JSON v2.0.0 netlist
const components = [];
const netMap = new Map();
let netlistSource = 'jlceda_netlist_v2';

let netlistJson = null;
try {
  const netlistStr = await eda.sch_Netlist.getNetlist(ESYS_NetlistType.JLCEDA_PRO);
  if (netlistStr && netlistStr.trim().startsWith('{')) {
    netlistJson = JSON.parse(netlistStr);
  }
} catch {
  netlistJson = null;
}

if (netlistJson && netlistJson.components && typeof netlistJson.components === 'object') {
  for (const [uid, entry] of Object.entries(netlistJson.components)) {
    const props = (entry && entry.props) || {};
    const pinInfoMap = (entry && entry.pinInfoMap) || {};

    const rawCanvasDes = rawDesignatorByUid.get(uid);
    const netlistDes = String(props['Designator'] || '').trim();
    const designator = (rawCanvasDes && rawCanvasDes.includes('?'))
      ? rawCanvasDes
      : (netlistDes || rawCanvasDes || '?');

    const mfgId = String(props['Manufacturer Part'] || '').trim();
    const devName = String(props['DeviceName'] || '').trim();
    const rawName = String(props['Name'] || '').trim();
    const lcscPartName = String(props['LCSC Part Name'] || '').trim();
    const partNumber = mfgId || devName || (rawName.startsWith('={') ? '' : rawName) || 'UNKNOWN';
    const displayName = lcscPartName ? (partNumber + ' (' + lcscPartName + ')') : partNumber;

    const pins = Object.values(pinInfoMap).map((p) => {
      const number = String(p?.number || '').trim();
      const name = String(p?.name || '').trim();
      const net = String(p?.net || '').trim();
      if (net) {
        if (!netMap.has(net)) netMap.set(net, []);
        netMap.get(net).push({
          uniqueId: uid,
          designator,
          pinNumber: number,
          pinName: name
        });
      }
      return { number, name, net };
    });

    const value = String(
      props['Value'] ||
      props['Resistance'] ||
      props['Capacitance'] ||
      props['Inductance'] ||
      ''
    ).trim();

    const ratedVoltage = String(
      props['Voltage Rated'] ||
      props['Voltage - Rated'] ||
      props['Rated Voltage'] ||
      ''
    ).trim();

    components.push({
      uniqueId: uid,
      designator,
      partNumber,
      displayName,
      manufacturer: String(props['Manufacturer'] || '').trim() || undefined,
      lcscId: String(props['Supplier Part'] || '').trim() || undefined,
      footprint: String(props['Supplier Footprint'] || props['FootprintName'] || '').trim() || undefined,
      partClass: String(props['JLCPCB Part Class'] || '').trim() || undefined,
      datasheetUrl: String(props['Datasheet'] || '').trim() || undefined,
      supplyVoltage: String(props['Voltage - Supply'] || '').trim() || undefined,
      value: value || undefined,
      ratedVoltage: ratedVoltage || undefined,
      description: String(props['Description'] || '').trim() || undefined,
      addIntoBom: props['Add into BOM'] ? props['Add into BOM'] === 'yes' : undefined,
      addIntoPcb: props['Convert to PCB'] ? props['Convert to PCB'] === 'yes' : undefined,
      pins
    });
  }
} else {
  // Fallback if project has no netlist yet
  netlistSource = 'canvas_fallback';
  let idx = 0;
  for (const c of compsRaw) {
    const compRef = c.getState_Component?.() || {};
    const compRefName = String(compRef.name || '');
    const designator = String(c.getState_Designator?.() || '').trim();
    const other = c.getState_OtherProperty?.() || {};
    if (!designator && (/drawing-symbol|frame|title/i.test(compRefName) || other['Page Size'])) {
      continue;
    }
    const uid = String(c.getState_UniqueId?.() || ('canvas_' + (++idx)));
    const mfgId = String(c.getState_ManufacturerId?.() || '').trim();
    const lcscPartName = String(other['LCSC Part Name'] || '').trim();
    const partNumber = mfgId || compRefName || 'UNKNOWN';
    const pinsRaw = (typeof c.getAllPins === 'function') ? ((await c.getAllPins().catch(() => [])) || []) : [];
    const pins = pinsRaw.map(p => ({
      number: String(p.getState_PinNumber?.() || '').trim(),
      name: String(p.getState_PinName?.() || '').trim(),
      net: ''
    }));
    components.push({
      uniqueId: uid,
      designator: designator || '?',
      partNumber,
      displayName: lcscPartName ? (partNumber + ' (' + lcscPartName + ')') : partNumber,
      lcscId: String(c.getState_SupplierId?.() || '').trim() || undefined,
      pins
    });
  }
}

const nets = Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins }));

// 3. Collect verbose Schematic DRC items (ISCH_DrcError[])
let schDrcItems = [];
let schDrcStrictPassed = true;
let schDrcPassed = true;
try {
  const verbose = await eda.sch_Drc.check(true, false, true);
  if (Array.isArray(verbose)) {
    schDrcItems = verbose.map(v => ({
      type: String(v?.type || 'warn'),
      rule: String(v?.rule || 'SCH_DRC'),
      net: v?.net ? String(v.net) : undefined,
      primitiveCount: Array.isArray(v?.primitives) ? v.primitives.length : 0
    }));
    schDrcStrictPassed = schDrcItems.length === 0;
    schDrcPassed = !schDrcItems.some(i => i.type === 'fatalError' || i.type === 'error');
  }
} catch {
  schDrcStrictPassed = Boolean(await eda.sch_Drc.check(false, false, false).catch(() => false));
  schDrcPassed = schDrcStrictPassed;
}

// 4. Collect PCB DRC result aligned with IPCB_DrcResult & IPCB_DrcViolation
let pcbDrcState = 'notChecked';
let pcbDrcItems = [];
try {
  const pcbUuid = boards[0]?.pcb?.uuid;
  if (pcbUuid) {
    const pcbTab = await eda.dmt_EditorControl.openDocument(pcbUuid).catch(() => null);
    if (pcbTab && eda.dmt_EditorControl.waitForDocumentReady) {
      await eda.dmt_EditorControl.waitForDocumentReady(pcbTab).catch(() => false);
    }
    const pcbLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])) || [];
    const pcbPolys = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
    const pcbComps = (await eda.pcb_PrimitiveComponent?.getAll?.().catch(() => [])) || [];
    if (pcbLines.length + pcbPolys.length + pcbComps.length > 0) {
      let pcbRes = null;
      try {
        pcbRes = await eda.pcb_Drc.checkDetailed({ includeGroups: false });
      } catch (e) {
        pcbRes = await eda.pcb_Drc.getDrcResult?.();
      }
      if (pcbRes && typeof pcbRes === 'object') {
        pcbDrcState = String(pcbRes.state || 'unknown');
        if (Array.isArray(pcbRes.violations)) {
          pcbDrcItems = pcbRes.violations.map(v => ({
            ruleName: String(v?.ruleName || 'PCB_DRC'),
            errorType: String(v?.errorType || 'violation'),
            explanation: String(v?.explanation || ''),
            obj1: v?.obj1 ? String(v.obj1) : undefined,
            obj1Type: v?.obj1Type ? String(v.obj1Type) : undefined,
            obj2: v?.obj2 ? String(v.obj2) : undefined,
            obj2Type: v?.obj2Type ? String(v.obj2Type) : undefined,
            position: v?.position
          }));
        }
      }
    } else {
      pcbDrcState = 'empty';
    }
  }
} catch {
  // PCB document not active or unavailable; degrade cleanly
}

return {
  projectName: proj?.friendlyName || 'Untitled',
  projectUuid: proj?.uuid,
  boardName: boards[0]?.name,
  capturedAt: new Date().toISOString(),
  netlistSource,
  components,
  nets,
  schDrcPassed,
  schDrcStrictPassed,
  schDrcItems,
  pcbDrcState,
  pcbDrcItems
};
`;

export async function collectProjectSnapshot(sessionId: string): Promise<ProjectSnapshot> {
  return invokeCode<ProjectSnapshot>(sessionId, COLLECT_SCRIPT, 60_000);
}
