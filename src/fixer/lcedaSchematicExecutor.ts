// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { closeSession, invokeCode, LCEDA_BARRIER_GUARD_SOURCE, LcedaInvokeError, openProjectSession } from '../cli/lceda.ts';
import type { FixOperation } from './operations.ts';
import { isRegionClear, rectsIntersect } from './schematicPlacement.ts';

export interface SchematicExecutorParams {
  eprj3File: string;
  operations: FixOperation[];
  exportEpro2?: boolean;
  exportPng?: boolean;
  exportOutputDir?: string;
}

export interface SchematicExecutorResult {
  appliedIds: string[];
  placementSummary?: Array<{ opId: string; kind: string; mode: string; pageName: string }>;
  exportedEpro2Path?: string;
  exportedPngPaths?: string[];
}

export class SchematicApplyTimeoutError extends Error {
  readonly sessionId: string;
  readonly cause: unknown;
  constructor(sessionId: string, cause: unknown) {
    super(`apply timed out; session ${sessionId} kept alive because the injected script may still be running`);
    this.name = 'SchematicApplyTimeoutError';
    this.sessionId = sessionId;
    this.cause = cause;
  }
}

interface RawInvokeResult {
  appliedIds: string[];
  placementSummary: Array<{ opId: string; kind: string; mode: string; pageName: string }>;
  epro2Base64?: string;
  epro2FileName?: string;
  pngExports?: Array<{ pageName: string; base64: string; fileName: string }>;
}

export const LCEDA_RESULT_ASSERTION_SOURCE = `${LCEDA_BARRIER_GUARD_SOURCE}
const assertSourceOk = (res, label) => {
  if (!res || res.ok !== true) {
    throw new Error(label + ' failed [' + (res?.error?.code || 'UNKNOWN') + ']: ' + (res?.error?.message || JSON.stringify(res)));
  }
  return res.value;
};
`;

export const LCEDA_PREFLIGHT_SOURCE = `
const pageData = new Map(), compIds = new Map(), designators = new Map(), netToPage = new Map();
const index = (map, key, value) => {
  if (!key) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
};
const unique = (values, key) => {
  if (values?.size !== 1) throw new Error('Missing or ambiguous target: ' + key);
  return values.values().next().value;
};
const pageKeys = new Set();

for (const pg of pages) {
  const pageKey = JSON.stringify([pg.projectId, pg.schematicName, pg.pageName]);
  if (pageKeys.has(pageKey) || pageData.has(pg.pageUuid)) throw new Error('Ambiguous source page: ' + pg.pageName);
  pageKeys.add(pageKey);
  const tabId = await eda.dmt_EditorControl.openDocument(pg.pageUuid);
  if (!tabId) throw new Error('editor.openDocument returned no tab id for page ' + pg.pageName);
  if (typeof eda.dmt_EditorControl.waitForDocumentReady !== 'function') throw new Error('editor.waitForDocumentReady is unavailable; refusing to read an unconfirmed page');
  assertBarrierOk(await eda.dmt_EditorControl.waitForDocumentReady(tabId, 30000), 'editor.waitForDocumentReady(' + pg.pageName + ')');
  await sleep(300);
  const comps = assertArrayResult(await eda.sch_PrimitiveComponent.getAll(), 'schematic.getAll components');
  const wires = assertArrayResult(await eda.sch_PrimitiveWire.getAll(), 'schematic.getAll wires');
  const rects = typeof eda.sch_PrimitiveRectangle?.getAll === 'function'
    ? assertArrayResult(await eda.sch_PrimitiveRectangle.getAll(), 'schematic.getAll rectangles') : [];
  const obstacles = [];
  let frameMaxX = -Infinity;
  for (const r of rects) {
    const rx = Number(r.getState_TopLeftX?.() ?? r.getState_X?.() ?? NaN), rw = Number(r.getState_Width?.() ?? NaN);
    if (Number.isFinite(rx) && Number.isFinite(rw)) frameMaxX = Math.max(frameMaxX, rx + Math.abs(rw));
  }
  for (const c of comps) {
    const cType = String(c.getState_ComponentType?.() || '');
    if (cType === 'sheet') continue;
    const pid = String(c.getState_PrimitiveId?.() || '').trim(), uid = String(c.getState_UniqueId?.() || '').trim();
    const des = String(c.getState_Designator?.() || '').trim();
    const cx = Number(c.getState_X?.() ?? 0), cy = Number(c.getState_Y?.() ?? 0);
    const entry = { page: pg, pid, uid, des, x: cx, y: cy, cType };
    index(compIds, pid, entry);
    index(compIds, uid, entry);
    if (!des.includes('?')) index(designators, des.toUpperCase(), entry);
    const pins = pid ? assertArrayResult(await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(pid), 'component.getAllPinsByPrimitiveId(' + pid + ')') : [];
    if (pins.length) {
      let minX = cx - 20, maxX = cx + 20, minY = cy - 20, maxY = cy + 20;
      for (const p of pins) {
        const px = Number(p.x ?? cx), py = Number(p.y ?? cy);
        if (px < minX) minX = px; if (px > maxX) maxX = px;
        if (py < minY) minY = py; if (py > maxY) maxY = py;
      }
      obstacles.push({ minX: minX - 10, maxX: maxX + 10, minY: minY - 10, maxY: maxY + 10 });
    } else obstacles.push({ minX: cx - 25, maxX: cx + 25, minY: cy - 25, maxY: cy + 25 });
  }
  for (const w of wires) {
    const net = String(w.getState_Net?.() || '').trim();
    index(netToPage, net, pg);
    const line = w.getState_Line?.();
    if (Array.isArray(line) && line.length >= 4) {
      const flat = Array.isArray(line[0]) ? line.flat() : line;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const x = Number(flat[i]), y = Number(flat[i + 1]);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
      if (Number.isFinite(minX)) obstacles.push({ minX: minX - 4, maxX: maxX + 4, minY: minY - 4, maxY: maxY + 4 });
    }
  }
  let netlist;
  if (operations.some(op => op.kind === 'ground_exposed_pad' || op.kind === 'attach_pin_passive')) {
    netlist = JSON.parse(await eda.sch_Netlist.getNetlist(ESYS_NetlistType.JLCEDA_PRO)).components;
  }
  pageData.set(pg.pageUuid, { identity: pg, obstacles, frameMaxX, safeCursor: null, netlist });
}

const getSafeAnchor = (pd) => {
  if (!pd.safeCursor) {
    let maxX = pd.obstacles.length ? Math.max(...pd.obstacles.map((o) => o.maxX)) : 800;
    const maxY = pd.obstacles.length ? Math.max(...pd.obstacles.map((o) => o.maxY)) : 600;
    if (Number.isFinite(pd.frameMaxX) && pd.frameMaxX > maxX) maxX = pd.frameMaxX;
    const snap10 = (v) => Math.ceil(v / 10) * 10;
    pd.safeCursor = { originX: snap10(maxX + 120), originY: snap10(maxY - 80), idx: 0 };
  }
  const idx = pd.safeCursor.idx++;
  return { x: pd.safeCursor.originX + (idx % 4) * 150, y: pd.safeCursor.originY - Math.floor(idx / 4) * 160 };
};
const pageRef = (id3) => ({ projectId: id3.projectId, schematicName: id3.schematicName, pageName: id3.pageName });
const addWire = async (id3, line, net) => assertSourceOk(await eda.sch_SourcePrimitiveWire.add({ ...pageRef(id3), line, ...(net ? { net } : {}) }), 'wire.add');
const addFlag = async (id3, type, net, x, y, rotation = 0) => assertSourceOk(await eda.sch_SourcePrimitiveComponent.addNetFlag({ ...pageRef(id3), type, net, x, y, rotation }), 'addNetFlag(' + net + ')');
const addLabel = async (id3, net, x, y, rotation = 0) => assertSourceOk(await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...pageRef(id3), net, x, y, rotation }), 'addNetLabel(' + net + ')');
const getPinGeomList = async (id3, primitiveId, label) => {
  const g = assertSourceOk(await eda.sch_SourcePin.getGeometry({ ...pageRef(id3), primitiveId }), 'pin.getGeometry(' + label + ')');
  return Array.isArray(g) ? g : g?.pins || [];
};
const placeTwoPinPassive = async (id3, dev, anchor, designator, labelKind) => {
  const added = assertSourceOk(await eda.sch_SourcePrimitiveComponent.add({ ...pageRef(id3), libraryUuid: dev.libraryUuid, name: dev.name, x: anchor.x, y: anchor.y, designator, rotation: 90 }), 'component.add(' + designator + ')');
  const pPins = (await getPinGeomList(id3, added.primitiveId || added.id, designator)).slice().sort((a, b) => b.y - a.y);
  if (pPins.length < 2) throw new Error('Added ' + labelKind + ' has <2 pins: ' + designator);
  return [pPins[0], pPins[1]];
};

const targets = new Map(), claimed = new Set(), claimedPins = new Set();
for (const op of operations) {
  const next = op.newDesignator || op.after;
  if (next) {
    const key = next.trim().toUpperCase();
    if (claimed.has(key) || designators.has(key)) throw new Error('Duplicate designator: ' + next);
    claimed.add(key);
  }
  if (op.kind === 'add_i2c_pullup') {
    targets.set(op, { page: unique(netToPage.get(op.targetNet), op.targetNet) });
    continue;
  }
  const loc = unique(compIds.get(op.componentId), op.componentId);
  if (!loc.pid || unique(compIds.get(loc.pid), loc.pid) !== loc ||
      (loc.uid && unique(compIds.get(loc.uid), loc.uid) !== loc) ||
      (op.pageUuid && op.pageUuid !== loc.page.pageUuid) || (op.boardId && op.boardId !== loc.page.boardId))
    throw new Error('Component identity mismatch');
  if (op.kind === 'assign_designator') {
    if ((loc.des || '?') !== op.expectedBefore || claimed.has(loc)) throw new Error('Precondition mismatch for ' + op.componentId);
    claimed.add(loc);
    targets.set(op, loc);
    continue;
  }
  if (!['ground_exposed_pad', 'attach_pin_passive'].includes(op.kind) ||
      unique(designators.get(op.designator.trim().toUpperCase()), op.designator) !== loc)
    throw new Error('Designator mismatch');
  const resolvePin = (pins) => {
    const byNumber = new Map(), byName = new Map();
    for (const p of pins) {
      index(byNumber, String(p.pinNumber ?? p.number ?? '').trim(), p);
      index(byName, String(p.pinName ?? p.name ?? '').trim().toUpperCase(), p);
    }
    const pin = unique(byNumber.get(String(op.pinNumber)), op.pinNumber);
    if (unique(byName.get(op.pinName.trim().toUpperCase()), op.pinName) !== pin) throw new Error('Pin identity mismatch');
    return pin;
  };
  const pin = resolvePin(await getPinGeomList(loc.page, loc.pid, op.designator));
  const logical = resolvePin(Object.values(pageData.get(loc.page.pageUuid).netlist?.[loc.uid]?.pinInfoMap || {}));
  if (op.kind === 'ground_exposed_pad' && op.targetNet !== 'GND') throw new Error('EP target mismatch');
  const physicalKey = JSON.stringify([loc.page.pageUuid, loc.pid, op.pinNumber]);
  if (!loc.uid || claimedPins.has(physicalKey) || !Number.isFinite(pin.x) || !Number.isFinite(pin.y) ||
      typeof logical.net !== 'string' || logical.net.trim() !== (op.existingNet || '') ||
      (pin.net != null && pin.net !== logical.net)) throw new Error('Pin precondition mismatch');
  claimedPins.add(physicalKey);
  targets.set(op, { ...loc, pin });
}

`;

export async function executeLcedaSchematicOperations(params: SchematicExecutorParams): Promise<SchematicExecutorResult> {
  const { eprj3File, operations, exportEpro2 = false, exportPng = false, exportOutputDir } = params;
  if (!operations.length) return { appliedIds: [] };

  const scriptDir = mkdtempSync(join(tmpdir(), 'ohmwatch-sch-exec-'));
  let opened: Awaited<ReturnType<typeof openProjectSession>>;
  try { opened = await openProjectSession(eprj3File, true); }
  catch (err) { rmSync(scriptDir, { recursive: true, force: true }); throw err; }

  try {
    const payload = JSON.stringify({ operations, exportEpro2, exportPng, projectBaseName: basename(eprj3File, '.eprj3') });
    const scriptSource = `
const { operations, exportEpro2, exportPng, projectBaseName } = ${payload};
const sleep = (ms) => new Promise((r) => eda.sys_Timer.setTimeoutTimer('ow-' + Math.random(), ms, r));
const blobToBase64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
  reader.onerror = () => reject(new Error('FileReader failed to convert Blob to base64'));
  reader.readAsDataURL(blob);
});
${LCEDA_RESULT_ASSERTION_SOURCE}
${rectsIntersect.toString()}
${isRegionClear.toString()}

let proj = null;
for (let i = 0; i < 40; i++) {
  proj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
  if (proj?.uuid) break;
  await sleep(250);
}
if (!proj?.uuid) throw new Error('Timed out loading project for approved apply');
assertBarrierOk(await eda.dmt_Project.waitForReady(proj.uuid, 30000), 'project.waitForReady');

const schematics = assertArrayResult(await eda.dmt_Schematic.getAllSchematicsInfo(), 'schematic.getAllSchematicsInfo');
const pages = [];
for (const sch of schematics) {
  for (const pg of sch?.page || []) {
    if (pg?.uuid && pg?.name && sch?.name) {
      pages.push({ boardId: sch.boardUuid || sch.boardId, projectId: proj.uuid, schematicUuid: sch.uuid, schematicName: sch.name, pageUuid: pg.uuid, pageName: pg.name });
    }
  }
}
if (!pages.length) throw new Error('No schematic page found in project');

const lcscCache = new Map();
for (const op of operations) {
  if ((op.kind === 'attach_pin_passive' || op.kind === 'add_i2c_pullup') && !lcscCache.has(op.part.lcscId)) {
    const found = await eda.lib_Device.getByLcscIds(op.part.lcscId);
    const dev = Array.isArray(found) ? found[0] : found;
    if (!dev?.libraryUuid || !dev?.name) throw new Error('LCSC basic part not resolved via lib_Device.getByLcscIds: ' + op.part.lcscId);
    lcscCache.set(op.part.lcscId, dev);
  }
}

${LCEDA_PREFLIGHT_SOURCE}
const appliedIds = [], placementSummary = [], touchedPageUuids = new Set();
for (const op of operations) {
  if (op.kind === 'assign_designator') {
    const loc = targets.get(op), id3 = loc.page;
    assertSourceOk(await eda.sch_SourcePrimitiveComponent.update({ ...pageRef(id3), primitiveId: loc.pid, designator: op.after }), 'component.update(' + op.after + ')');
    touchedPageUuids.add(id3.pageUuid); appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode: 'attribute', pageName: id3.pageName });
  } else if (op.kind === 'ground_exposed_pad') {
    const loc = targets.get(op), id3 = loc.page, pd = pageData.get(id3.pageUuid), pin = loc.pin;
    const side = String(pin.side || 'bottom').toLowerCase();
    if (side === 'bottom') {
      const endY = pin.y - 25;
      await addWire(id3, [[pin.x, pin.y], [pin.x, endY]]); await addFlag(id3, 'Ground', 'GND', pin.x, endY, 0);
      pd.obstacles.push({ minX: pin.x - 15, maxX: pin.x + 15, minY: endY - 25, maxY: pin.y });
    } else if (side === 'left' || side === 'right') {
      const turnX = pin.x + (side === 'left' ? -30 : 30), endY = pin.y - 25;
      await addWire(id3, [[pin.x, pin.y], [turnX, pin.y], [turnX, endY]]); await addFlag(id3, 'Ground', 'GND', turnX, endY, 0);
      pd.obstacles.push({ minX: Math.min(pin.x, turnX) - 10, maxX: Math.max(pin.x, turnX) + 10, minY: endY - 25, maxY: pin.y + 10 });
    } else {
      const upY = pin.y + 20, rightX = pin.x + 25, endY = upY - 20;
      await addWire(id3, [[pin.x, pin.y], [pin.x, upY], [rightX, upY], [rightX, endY]]); await addFlag(id3, 'Ground', 'GND', rightX, endY, 0);
      pd.obstacles.push({ minX: pin.x - 10, maxX: rightX + 15, minY: endY - 25, maxY: upY + 10 });
    }
    touchedPageUuids.add(id3.pageUuid); appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode: 'direct', pageName: id3.pageName });
  } else if (op.kind === 'attach_pin_passive') {
    const loc = targets.get(op), id3 = loc.page, pd = pageData.get(id3.pageUuid), pin = loc.pin;
    const side = String(pin.side || 'right').toLowerCase(), signalNet = op.existingNet || op.fallbackNetName;
    let mode = 'safe_zone', anchor = null, directSourcePin = null;
    if (op.placementMode !== 'safe-zone-only' && !op.existingNet && (side === 'left' || side === 'right')) {
      const dx = side === 'left' ? -1 : 1, candX = pin.x + dx * 55, candY = pin.y - 25;
      const box = { minX: Math.min(pin.x + dx * 10, candX - 25), maxX: Math.max(pin.x + dx * 10, candX + 25), minY: candY - 60, maxY: pin.y + 20 };
      if (isRegionClear(box, pd.obstacles, 8)) { mode = 'direct'; anchor = { x: candX, y: candY }; directSourcePin = pin; pd.obstacles.push(box); }
    }
    if (mode === 'safe_zone') {
      anchor = getSafeAnchor(pd);
      if (!op.existingNet) {
        const stubLen = Math.ceil(Math.max(50, signalNet.length * 7 + 16) / 10) * 10;
        if (side === 'left' || side === 'right') {
          const dx = side === 'left' ? -1 : 1, endX = pin.x + dx * stubLen;
          await addWire(id3, [[pin.x, pin.y], [endX, pin.y]]);
          await addLabel(id3, signalNet, dx > 0 ? pin.x + 10 : endX + 2, pin.y, 0);
        } else {
          const turnY = pin.y + (side === 'top' ? 20 : -20);
          await addWire(id3, [[pin.x, pin.y], [pin.x, turnY], [pin.x + stubLen, turnY]]);
          await addLabel(id3, signalNet, pin.x + 10, turnY, 0);
        }
      }
    }
    const [topPin, botPin] = await placeTwoPinPassive(id3, lcscCache.get(op.part.lcscId), anchor, op.newDesignator, 'passive');
    if (directSourcePin) {
      await addWire(id3, [[directSourcePin.x, directSourcePin.y], [topPin.x, directSourcePin.y], [topPin.x, topPin.y]]);
    } else {
      const turnY = topPin.y + 15, endX = topPin.x + Math.max(55, Math.ceil((signalNet.length * 7 + 16) / 10) * 10);
      await addWire(id3, [[topPin.x, topPin.y], [topPin.x, turnY], [endX, turnY]]);
      await addLabel(id3, signalNet, topPin.x + 10, turnY, 0);
    }
    const gndY = botPin.y - 20;
    await addWire(id3, [[botPin.x, botPin.y], [botPin.x, gndY]]);
    await addFlag(id3, 'Ground', op.targetRailNet, botPin.x, gndY, 0);
    touchedPageUuids.add(id3.pageUuid); appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode, pageName: id3.pageName });
  } else if (op.kind === 'add_i2c_pullup') {
    const id3 = targets.get(op).page, pd = pageData.get(id3.pageUuid);
    const [topPin, botPin] = await placeTwoPinPassive(id3, lcscCache.get(op.part.lcscId), getSafeAnchor(pd), op.newDesignator, 'pullup resistor');
    const pwrY = topPin.y + 20, turnY = botPin.y - 15, endX = botPin.x + Math.max(55, Math.ceil((op.targetNet.length * 7 + 16) / 10) * 10);
    await addWire(id3, [[topPin.x, topPin.y], [topPin.x, pwrY]]); await addFlag(id3, 'Power', op.pullupRailNet, topPin.x, pwrY, 0);
    await addWire(id3, [[botPin.x, botPin.y], [botPin.x, turnY], [endX, turnY]]); await addLabel(id3, op.targetNet, botPin.x + 10, turnY, 0);
    touchedPageUuids.add(id3.pageUuid); appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode: 'safe_zone', pageName: id3.pageName });
  } else throw new Error('Unsupported operation kind: ' + op.kind);
}

assertBarrierOk(await eda.sch_SourceDocument.waitForPersistReady({ projectId: proj.uuid, timeoutMs: 25000 }), 'document.waitForPersistReady');
assertBarrierOk(await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 10000 }), 'document.waitForAllDocsConsistent');
await sleep(400);

let epro2Base64, epro2FileName;
if (exportEpro2) {
  epro2FileName = projectBaseName + '_fixed.epro2';
  const f = await eda.sys_FileManager.getProjectFileByProjectUuid(proj.uuid, epro2FileName, undefined, 'epro2');
  if (!f) throw new Error('Requested .epro2 export was not produced: ' + epro2FileName);
  epro2Base64 = await blobToBase64(f);
  if (!epro2Base64) throw new Error('Requested .epro2 export produced an empty payload: ' + epro2FileName);
}
const pngExports = [];
if (exportPng) {
  for (const pageUuid of touchedPageUuids) {
    const pg = pages.find((p) => p.pageUuid === pageUuid);
    const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
    if (!tabId) throw new Error('editor.openDocument returned no tab id for PNG export page ' + pageUuid);
    if (typeof eda.dmt_EditorControl.waitForDocumentReady !== 'function') throw new Error('editor.waitForDocumentReady is unavailable for PNG export');
    assertBarrierOk(await eda.dmt_EditorControl.waitForDocumentReady(tabId, 15000), 'editor.waitForDocumentReady(PNG ' + pageUuid + ')');
    assertBarrierOk(await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 10000 }), 'document.waitForAllDocsConsistent(PNG ' + pageUuid + ')');
    await sleep(300);
    const pngFileName = projectBaseName + '_' + (pg?.pageName || 'page') + '_fixed.png';
    const pngBlob = await eda.sch_ManufactureData.getPngFile(pngFileName, { width: 2400 });
    if (!pngBlob) throw new Error('Requested PNG export was not produced: ' + pngFileName);
    const pngBase64 = await blobToBase64(pngBlob);
    if (!pngBase64) throw new Error('Requested PNG export produced an empty payload: ' + pngFileName);
    pngExports.push({ pageName: pg?.pageName || pageUuid, fileName: pngFileName, base64: pngBase64 });
  }
}
return { appliedIds, placementSummary, epro2Base64, epro2FileName, pngExports };
`;

    const scriptFile = join(scriptDir, 'apply-schematic-source.js');
    writeFileSync(scriptFile, scriptSource, 'utf-8');
    const raw = await invokeCode<RawInvokeResult>(opened.sessionId, '', 120_000, { codeFile: scriptFile });
    await closeSession(opened.sessionId, true);

    let exportedEpro2Path: string | undefined;
    const exportedPngPaths: string[] = [];
    if (exportOutputDir) {
      mkdirSync(exportOutputDir, { recursive: true });
      if (raw.epro2Base64 && raw.epro2FileName) {
        exportedEpro2Path = join(exportOutputDir, raw.epro2FileName);
        writeFileSync(exportedEpro2Path, Buffer.from(raw.epro2Base64, 'base64'));
      }
      for (const item of raw.pngExports ?? []) {
        if (!item.base64) continue;
        const p = join(exportOutputDir, item.fileName.replace(/[<>:"/\\|?*]/g, '_'));
        writeFileSync(p, Buffer.from(item.base64, 'base64'));
        exportedPngPaths.push(p);
      }
    }
    return {
      appliedIds: raw.appliedIds ?? [],
      placementSummary: raw.placementSummary ?? [],
      ...(exportedEpro2Path ? { exportedEpro2Path } : {}),
      ...(exportedPngPaths.length ? { exportedPngPaths } : {}),
    };
  } catch (err) {
    const isTimeout = err instanceof LcedaInvokeError ? err.isTimeout() : err instanceof Error && /REQUEST_TIMEOUT/i.test(err.message);
    if (isTimeout) throw new SchematicApplyTimeoutError(opened.sessionId, err);
    await closeSession(opened.sessionId, true);
    throw err;
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }
}
