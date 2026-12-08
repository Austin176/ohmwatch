// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { closeSession, invokeCode, LcedaInvokeError, openProjectSession } from '../cli/lceda.ts';
import type { FixOperation } from './operations.ts';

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

/**
 * Official CLI `SCH_Source*` schematic executor (following `easyeda/easyeda-cli-skill`
 * best practices for EasyEDA Pro v4.1.118+):
 * - Uses fast async `eda.sch_Source*` APIs addressed by `{ projectId, schematicName, pageName }`;
 * - Reads exact pin coordinates/side/bodyBBox via `eda.sch_SourcePin.getGeometry`;
 * - Resolves verified LCSC basic-library parts via `eda.lib_Device.getByLcscIds`;
 * - Awaits `eda.sch_SourceDocument.waitForPersistReady` + `eda.sch_Document.waitForAllDocsConsistent`;
 * - Returns optional `.epro2` & high-res PNG exports as Base64 via `FileReader` so Node writes
 *   them cleanly under OhmWatch's isolated output directory (avoiding client APP_PROJECT_DIR limits).
 */
export async function executeLcedaSchematicOperations(
  params: SchematicExecutorParams,
): Promise<SchematicExecutorResult> {
  const { eprj3File, operations, exportEpro2 = false, exportPng = false, exportOutputDir } = params;
  if (operations.length === 0) return { appliedIds: [] };

  const opened = await openProjectSession(eprj3File, true);
  const scriptDir = mkdtempSync(join(tmpdir(), 'ohmwatch-sch-exec-'));

  try {
    const payload = JSON.stringify({
      operations,
      exportEpro2,
      exportPng,
      projectBaseName: basename(eprj3File, '.eprj3'),
    });

    const scriptSource = `
const { operations, exportEpro2, exportPng, projectBaseName } = ${payload};
const sleep = (ms) => new Promise((r) => eda.sys_Timer.setTimeoutTimer('ow-' + Math.random(), ms, r));

const blobToBase64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
  reader.onerror = () => reject(new Error('FileReader failed to convert Blob to base64'));
  reader.readAsDataURL(blob);
});

const assertSourceOk = (res, label) => {
  if (!res || res.ok !== true) {
    const code = res?.error?.code || 'UNKNOWN';
    const msg = res?.error?.message || JSON.stringify(res);
    throw new Error(label + ' failed [' + code + ']: ' + msg);
  }
  return res.value;
};

// 1. Wait for project ready and enumerate all schematic pages with Source identity triples
let proj = null;
for (let i = 0; i < 40; i++) {
  proj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
  if (proj && proj.uuid) break;
  await sleep(250);
}
if (!proj || !proj.uuid) throw new Error('Timed out loading project for approved apply');
await eda.dmt_Project.waitForReady(proj.uuid, 30000).catch(() => false);

const schematics = (await eda.dmt_Schematic.getAllSchematicsInfo().catch(() => [])) || [];
const pages = [];
for (const sch of schematics) {
  for (const pg of sch?.page || []) {
    if (pg?.uuid && pg?.name && sch?.name) {
      pages.push({
        projectId: proj.uuid,
        schematicUuid: sch.uuid,
        schematicName: sch.name,
        pageUuid: pg.uuid,
        pageName: pg.name,
      });
    }
  }
}
if (pages.length === 0) throw new Error('No schematic page found in project');

// 2. Pre-fetch all LCSC passive parts required by approved operations
const lcscCache = new Map();
for (const op of operations) {
  if (op.kind === 'attach_pin_passive' || op.kind === 'add_i2c_pullup') {
    const lcscId = op.part.lcscId;
    if (!lcscCache.has(lcscId)) {
      const found = await eda.lib_Device.getByLcscIds(lcscId);
      const dev = Array.isArray(found) ? found[0] : found;
      if (!dev || !dev.libraryUuid || !dev.name) {
        throw new Error('LCSC basic part not resolved via lib_Device.getByLcscIds: ' + lcscId);
      }
      lcscCache.set(lcscId, dev);
    }
  }
}

// 3. Read-only scan of all pages to locate components, wires, and obstacle boxes
const pageData = new Map(); // pageUuid -> { identity, comps, wires, obstacles }
const compIndexByPid = new Map();
const compIndexByUid = new Map();
const compIndexByDes = new Map();
const netToPage = new Map();

for (const pg of pages) {
  const tabId = await eda.dmt_EditorControl.openDocument(pg.pageUuid);
  if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId, 30000).catch(() => false);
  }
  await sleep(300);
  const comps = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
  const wires = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];
  const rects = (await eda.sch_PrimitiveRectangle?.getAll?.().catch(() => [])) || [];
  const obstacles = [];
  let frameMaxX = -Infinity;
  for (const r of rects) {
    const rx = Number(r.getState_TopLeftX?.() ?? r.getState_X?.() ?? NaN);
    const rw = Number(r.getState_Width?.() ?? NaN);
    if (Number.isFinite(rx) && Number.isFinite(rw)) {
      const rightEdge = rx + Math.abs(rw);
      if (rightEdge > frameMaxX) frameMaxX = rightEdge;
    }
  }

  for (const c of comps) {
    const cType = String(c.getState_ComponentType?.() || '');
    if (cType === 'sheet') continue; // Exclude titleblock/sheet frame from obstacle bounds
    const pid = String(c.getState_PrimitiveId?.() || '').trim();
    const uid = String(c.getState_UniqueId?.() || '').trim();
    const des = String(c.getState_Designator?.() || '').trim();
    const cx = Number(c.getState_X?.() ?? 0);
    const cy = Number(c.getState_Y?.() ?? 0);
    const entry = { page: pg, pid, uid, des, x: cx, y: cy, cType };
    if (pid) compIndexByPid.set(pid, entry);
    if (uid) compIndexByUid.set(uid, entry);
    if (des && !des.includes('?') && !compIndexByDes.has(des.toUpperCase())) {
      compIndexByDes.set(des.toUpperCase(), entry);
    }
    const pins = pid ? (await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(pid).catch(() => [])) || [] : [];
    if (pins.length > 0) {
      let minX = cx - 20, maxX = cx + 20, minY = cy - 20, maxY = cy + 20;
      for (const p of pins) {
        const px = Number(p.x ?? cx), py = Number(p.y ?? cy);
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      obstacles.push({ minX: minX - 10, maxX: maxX + 10, minY: minY - 10, maxY: maxY + 10 });
    } else {
      obstacles.push({ minX: cx - 25, maxX: cx + 25, minY: cy - 25, maxY: cy + 25 });
    }
  }
  for (const w of wires) {
    const net = String(w.getState_Net?.() || '').trim();
    if (net && !netToPage.has(net)) netToPage.set(net, pg);
    const line = w.getState_Line?.();
    if (Array.isArray(line) && line.length >= 4) {
      const flat = Array.isArray(line[0]) ? line.flat() : line;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const x = Number(flat[i]), y = Number(flat[i + 1]);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (Number.isFinite(minX)) {
        obstacles.push({ minX: minX - 4, maxX: maxX + 4, minY: minY - 4, maxY: maxY + 4 });
      }
    }
  }
  pageData.set(pg.pageUuid, { identity: pg, obstacles, frameMaxX, safeCursor: null });
}

const locateComp = (componentId, designator) => {
  return (
    compIndexByPid.get(componentId) ||
    compIndexByUid.get(componentId) ||
    (designator ? compIndexByDes.get(designator.trim().toUpperCase()) : undefined)
  );
};

// Verify all targets exist before mutating anything
for (const op of operations) {
  if (op.kind === 'assign_designator') {
    if (!locateComp(op.componentId)) throw new Error('Target component not found: ' + op.componentId);
  } else if (op.kind === 'ground_exposed_pad' || op.kind === 'attach_pin_passive') {
    if (!locateComp(op.componentId, op.designator)) {
      throw new Error('Target component not found: ' + op.designator + ' (' + op.componentId + ')');
    }
  }
}

// Pure placement helpers mirroring src/fixer/schematicPlacement.ts
const rectsIntersect = (a, b, m = 0) => !(a.maxX + m < b.minX || a.minX - m > b.maxX || a.maxY + m < b.minY || a.minY - m > b.maxY);
const isRegionClear = (cand, obs, m = 5) => obs.every((o) => !rectsIntersect(cand, o, m));
const getSafeAnchor = (pd) => {
  if (!pd.safeCursor) {
    let maxX = 800, maxY = 600;
    if (pd.obstacles.length > 0) {
      maxX = Math.max(...pd.obstacles.map((o) => o.maxX));
      maxY = Math.max(...pd.obstacles.map((o) => o.maxY));
    }
    if (Number.isFinite(pd.frameMaxX) && pd.frameMaxX > maxX) {
      maxX = pd.frameMaxX;
    }
    const snap10 = (v) => Math.ceil(v / 10) * 10;
    pd.safeCursor = { originX: snap10(maxX + 120), originY: snap10(maxY - 80), idx: 0 };
  }
  const col = pd.safeCursor.idx % 4;
  const row = Math.floor(pd.safeCursor.idx / 4);
  pd.safeCursor.idx++;
  return { x: pd.safeCursor.originX + col * 150, y: pd.safeCursor.originY - row * 160 };
};

const addWire = async (id3, line, net) => {
  const opts = { projectId: id3.projectId, schematicName: id3.schematicName, pageName: id3.pageName, line };
  if (net) opts.net = net;
  assertSourceOk(await eda.sch_SourcePrimitiveWire.add(opts), 'wire.add');
};
const addFlag = async (id3, type, net, x, y, rotation = 0) => {
  assertSourceOk(
    await eda.sch_SourcePrimitiveComponent.addNetFlag({
      projectId: id3.projectId,
      schematicName: id3.schematicName,
      pageName: id3.pageName,
      type,
      net,
      x,
      y,
      rotation,
    }),
    'addNetFlag(' + net + ')',
  );
};
const addLabel = async (id3, net, x, y, rotation = 0) => {
  assertSourceOk(
    await eda.sch_SourcePrimitiveAttribute.addNetLabel({
      projectId: id3.projectId,
      schematicName: id3.schematicName,
      pageName: id3.pageName,
      net,
      x,
      y,
      rotation,
    }),
    'addNetLabel(' + net + ')',
  );
};

// 4. Execute approved operations via SCH_Source*
const appliedIds = [];
const placementSummary = [];
const touchedPageUuids = new Set();

for (const op of operations) {
  if (op.kind === 'assign_designator') {
    const loc = locateComp(op.componentId);
    const id3 = loc.page;
    const currentDes = loc.des || '?';
    const bothUnann = (currentDes === '?' || currentDes.includes('?')) && (op.expectedBefore === '?' || op.expectedBefore.includes('?'));
    if (currentDes !== op.expectedBefore && !bothUnann) {
      throw new Error('Precondition mismatch for ' + op.componentId + ': expected ' + op.expectedBefore + ', got ' + currentDes);
    }
    assertSourceOk(
      await eda.sch_SourcePrimitiveComponent.update({
        projectId: id3.projectId,
        schematicName: id3.schematicName,
        pageName: id3.pageName,
        primitiveId: loc.pid,
        designator: op.after,
      }),
      'component.update(' + op.after + ')',
    );
    touchedPageUuids.add(id3.pageUuid);
    appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode: 'attribute', pageName: id3.pageName });
    continue;
  }

  if (op.kind === 'ground_exposed_pad') {
    const loc = locateComp(op.componentId, op.designator);
    const id3 = loc.page;
    const pd = pageData.get(id3.pageUuid);
    const geom = assertSourceOk(
      await eda.sch_SourcePin.getGeometry({
        projectId: id3.projectId,
        schematicName: id3.schematicName,
        pageName: id3.pageName,
        primitiveId: loc.pid,
      }),
      'pin.getGeometry(' + op.designator + ')',
    );
    const pinList = Array.isArray(geom) ? geom : geom?.pins || [];
    const pin = pinList.find((p) => String(p.pinNumber) === String(op.pinNumber)) ||
      pinList.find((p) => String(p.pinName || '').toUpperCase() === String(op.pinName || '').toUpperCase());
    if (!pin) throw new Error('EP pin not found: ' + op.designator + '.' + op.pinName + '(#' + op.pinNumber + ')');

    const side = String(pin.side || 'bottom').toLowerCase();
    let mode = 'direct';
    if (side === 'bottom') {
      const endY = pin.y - 25;
      await addWire(id3, [[pin.x, pin.y], [pin.x, endY]]);
      await addFlag(id3, 'Ground', 'GND', pin.x, endY, 0);
      pd.obstacles.push({ minX: pin.x - 15, maxX: pin.x + 15, minY: endY - 25, maxY: pin.y });
    } else if (side === 'left' || side === 'right') {
      const dx = side === 'left' ? -1 : 1;
      const turnX = pin.x + dx * 30;
      const endY = pin.y - 25;
      await addWire(id3, [[pin.x, pin.y], [turnX, pin.y], [turnX, endY]]);
      await addFlag(id3, 'Ground', 'GND', turnX, endY, 0);
      pd.obstacles.push({ minX: Math.min(pin.x, turnX) - 10, maxX: Math.max(pin.x, turnX) + 10, minY: endY - 25, maxY: pin.y + 10 });
    } else {
      const upY = pin.y + 20, rightX = pin.x + 25, endY = upY - 20;
      await addWire(id3, [[pin.x, pin.y], [pin.x, upY], [rightX, upY], [rightX, endY]]);
      await addFlag(id3, 'Ground', 'GND', rightX, endY, 0);
      pd.obstacles.push({ minX: pin.x - 10, maxX: rightX + 15, minY: endY - 25, maxY: upY + 10 });
    }
    touchedPageUuids.add(id3.pageUuid);
    appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode, pageName: id3.pageName });
    continue;
  }

  if (op.kind === 'attach_pin_passive') {
    const loc = locateComp(op.componentId, op.designator);
    const id3 = loc.page;
    const pd = pageData.get(id3.pageUuid);
    const dev = lcscCache.get(op.part.lcscId);
    const geom = assertSourceOk(
      await eda.sch_SourcePin.getGeometry({
        projectId: id3.projectId,
        schematicName: id3.schematicName,
        pageName: id3.pageName,
        primitiveId: loc.pid,
      }),
      'pin.getGeometry(' + op.designator + ')',
    );
    const pinList = Array.isArray(geom) ? geom : geom?.pins || [];
    const pin = pinList.find((p) => String(p.pinNumber) === String(op.pinNumber)) ||
      pinList.find((p) => String(p.pinName || '').toUpperCase() === String(op.pinName || '').toUpperCase());
    if (!pin) throw new Error('Target pin not found: ' + op.designator + '.' + op.pinName + '(#' + op.pinNumber + ')');

    const side = String(pin.side || 'right').toLowerCase();
    let mode = 'safe_zone';
    let anchor = null;
    let directSourcePin = null;
    const signalNet = op.existingNet || op.fallbackNetName;

    if (op.placementMode !== 'safe-zone-only' && !op.existingNet && (side === 'left' || side === 'right')) {
      const dx = side === 'left' ? -1 : 1;
      const candX = pin.x + dx * 55;
      const candY = pin.y - 25;
      const box = {
        minX: Math.min(pin.x + dx * 10, candX - 25),
        maxX: Math.max(pin.x + dx * 10, candX + 25),
        minY: candY - 60,
        maxY: pin.y + 20,
      };
      if (isRegionClear(box, pd.obstacles, 8)) {
        mode = 'direct';
        anchor = { x: candX, y: candY };
        directSourcePin = pin;
        pd.obstacles.push(box);
      }
    }

    if (mode === 'safe_zone') {
      anchor = getSafeAnchor(pd);
      if (!op.existingNet) {
        const estTextW = Math.max(50, signalNet.length * 7 + 16);
        const stubLen = Math.ceil(estTextW / 10) * 10;
        if (side === 'left' || side === 'right') {
          const dx = side === 'left' ? -1 : 1;
          const endX = pin.x + dx * stubLen;
          await addWire(id3, [[pin.x, pin.y], [endX, pin.y]]);
          await addLabel(id3, signalNet, dx > 0 ? pin.x + 10 : endX + 2, pin.y, 0);
        } else {
          const dy = side === 'top' ? 1 : -1;
          const turnY = pin.y + dy * 20;
          const endX = pin.x + stubLen;
          await addWire(id3, [[pin.x, pin.y], [pin.x, turnY], [endX, turnY]]);
          await addLabel(id3, signalNet, pin.x + 10, turnY, 0);
        }
      }
    }

    const added = assertSourceOk(
      await eda.sch_SourcePrimitiveComponent.add({
        projectId: id3.projectId,
        schematicName: id3.schematicName,
        pageName: id3.pageName,
        libraryUuid: dev.libraryUuid,
        name: dev.name,
        x: anchor.x,
        y: anchor.y,
        designator: op.newDesignator,
        rotation: 90,
      }),
      'component.add(' + op.newDesignator + ')',
    );
    const addedPid = added.primitiveId || added.id;
    const pGeom = assertSourceOk(
      await eda.sch_SourcePin.getGeometry({
        projectId: id3.projectId,
        schematicName: id3.schematicName,
        pageName: id3.pageName,
        primitiveId: addedPid,
      }),
      'pin.getGeometry(' + op.newDesignator + ')',
    );
    const pPins = (Array.isArray(pGeom) ? pGeom : pGeom?.pins || []).slice().sort((a, b) => b.y - a.y);
    if (pPins.length < 2) throw new Error('Added passive has <2 pins: ' + op.newDesignator);
    const topPin = pPins[0], botPin = pPins[1];

    if (directSourcePin) {
      await addWire(id3, [[directSourcePin.x, directSourcePin.y], [topPin.x, directSourcePin.y], [topPin.x, topPin.y]]);
    } else {
      const turnY = topPin.y + 15;
      const endX = topPin.x + Math.max(55, Math.ceil((signalNet.length * 7 + 16) / 10) * 10);
      await addWire(id3, [[topPin.x, topPin.y], [topPin.x, turnY], [endX, turnY]]);
      await addLabel(id3, signalNet, topPin.x + 10, turnY, 0);
    }
    const gndY = botPin.y - 20;
    await addWire(id3, [[botPin.x, botPin.y], [botPin.x, gndY]]);
    await addFlag(id3, 'Ground', op.targetRailNet, botPin.x, gndY, 0);

    touchedPageUuids.add(id3.pageUuid);
    appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode, pageName: id3.pageName });
    continue;
  }

  if (op.kind === 'add_i2c_pullup') {
    const id3 = netToPage.get(op.targetNet) || pages[0];
    const pd = pageData.get(id3.pageUuid);
    const dev = lcscCache.get(op.part.lcscId);
    const anchor = getSafeAnchor(pd);

    const added = assertSourceOk(
      await eda.sch_SourcePrimitiveComponent.add({
        projectId: id3.projectId,
        schematicName: id3.schematicName,
        pageName: id3.pageName,
        libraryUuid: dev.libraryUuid,
        name: dev.name,
        x: anchor.x,
        y: anchor.y,
        designator: op.newDesignator,
        rotation: 90,
      }),
      'component.add(' + op.newDesignator + ')',
    );
    const addedPid = added.primitiveId || added.id;
    const pGeom = assertSourceOk(
      await eda.sch_SourcePin.getGeometry({
        projectId: id3.projectId,
        schematicName: id3.schematicName,
        pageName: id3.pageName,
        primitiveId: addedPid,
      }),
      'pin.getGeometry(' + op.newDesignator + ')',
    );
    const pPins = (Array.isArray(pGeom) ? pGeom : pGeom?.pins || []).slice().sort((a, b) => b.y - a.y);
    if (pPins.length < 2) throw new Error('Added pullup resistor has <2 pins: ' + op.newDesignator);
    const topPin = pPins[0], botPin = pPins[1];

    // Top pin -> Power flag pointing UP (rotation=0)
    const pwrY = topPin.y + 20;
    await addWire(id3, [[topPin.x, topPin.y], [topPin.x, pwrY]]);
    await addFlag(id3, 'Power', op.pullupRailNet, topPin.x, pwrY, 0);

    // Bottom pin -> down -> right stub -> horizontal NetLabel (rotation=0)
    const turnY = botPin.y - 15;
    const endX = botPin.x + Math.max(55, Math.ceil((op.targetNet.length * 7 + 16) / 10) * 10);
    await addWire(id3, [[botPin.x, botPin.y], [botPin.x, turnY], [endX, turnY]]);
    await addLabel(id3, op.targetNet, botPin.x + 10, turnY, 0);

    touchedPageUuids.add(id3.pageUuid);
    appliedIds.push(op.id);
    placementSummary.push({ opId: op.id, kind: op.kind, mode: 'safe_zone', pageName: id3.pageName });
    continue;
  }

  throw new Error('Unsupported operation kind: ' + op.kind);
}

// 5. Official CLI wait barriers: disk persist + canvas/read-model consistency
const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId: proj.uuid, timeoutMs: 25000 });
if (persisted && persisted.ok === false) {
  throw new Error('waitForPersistReady failed: ' + JSON.stringify(persisted.error));
}
await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 10000 }).catch(() => false);
await sleep(400);

// 6. Optional exports returned as Base64 so Node writes them safely inside isolated output dir
let epro2Base64;
let epro2FileName;
if (exportEpro2) {
  epro2FileName = projectBaseName + '_fixed.epro2';
  const f = await eda.sys_FileManager.getProjectFileByProjectUuid(proj.uuid, epro2FileName, undefined, 'epro2');
  if (f) {
    epro2Base64 = await blobToBase64(f);
  }
}

const pngExports = [];
if (exportPng) {
  for (const pageUuid of touchedPageUuids) {
    const pg = pages.find((p) => p.pageUuid === pageUuid);
    const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
    if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
      await eda.dmt_EditorControl.waitForDocumentReady(tabId, 15000).catch(() => false);
    }
    await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 10000 }).catch(() => false);
    await sleep(300);
    const pngFileName = projectBaseName + '_' + (pg?.pageName || 'page') + '_fixed.png';
    const pngBlob = await eda.sch_ManufactureData.getPngFile(pngFileName, { width: 2400 }).catch(() => null);
    if (pngBlob) {
      pngExports.push({
        pageName: pg?.pageName || pageUuid,
        fileName: pngFileName,
        base64: await blobToBase64(pngBlob),
      });
    }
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
      ...(exportedPngPaths.length > 0 ? { exportedPngPaths } : {}),
    };
  } catch (err) {
    const isTimeout =
      err instanceof LcedaInvokeError
        ? err.isTimeout()
        : err instanceof Error && /REQUEST_TIMEOUT/i.test(err.message);
    if (isTimeout) {
      throw new SchematicApplyTimeoutError(opened.sessionId, err);
    }
    await closeSession(opened.sessionId, true);
    throw err;
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }
}
