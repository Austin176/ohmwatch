import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { closeSession, invokeCode, openProjectSession } from '../cli/lceda.ts';
import { collectSnapshotFromEprj3, resolveEprj3Target } from '../collector/eprj3Loader.ts';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';

export interface FixActionRecord {
  ruleId: string;
  action: string;
  details: string;
}

export interface AutoFixClosedLoopReport {
  sourceProjectDir: string;
  outputProjectDir: string;
  inPlace: boolean;
  appliedActions: FixActionRecord[];
  beforeFindings: AuditFinding[];
  afterFindings: AuditFinding[];
  resolvedRuleIds: string[];
  beforeCount: number;
  afterCount: number;
}

function prepareTargetProjectDir(
  inputPath: string,
  outProjectDir?: string,
  inPlace = false,
): { rootDir: string; eprj3File: string } {
  const src = resolveEprj3Target(inputPath);
  if (inPlace) {
    return src;
  }

  const targetRoot = resolve(
    outProjectDir || join(process.cwd(), '.ohmwatch-tmp', 'fixed-' + basename(src.rootDir)),
  );
  if (existsSync(targetRoot)) {
    rmSync(targetRoot, { recursive: true, force: true });
  }
  mkdirSync(dirname(targetRoot), { recursive: true });
  cpSync(src.rootDir, targetRoot, { recursive: true });

  // Align .eprj3 filename and internal "name" with targetRoot folder name (required by EasyEDA Pro .eprj3 spec)
  const targetName = basename(targetRoot);
  const oldEprjFiles = readdirSync(targetRoot).filter((f) => f.toLowerCase().endsWith('.eprj3'));
  const oldEprjPath = join(targetRoot, oldEprjFiles[0]);
  const newEprjPath = join(targetRoot, `${targetName}.eprj3`);

  const manifestObj = JSON.parse(readFileSync(oldEprjPath, 'utf-8')) as Record<string, unknown>;
  manifestObj.name = targetName;
  writeFileSync(newEprjPath, JSON.stringify(manifestObj, null, 2), 'utf-8');
  if (oldEprjPath !== newEprjPath && existsSync(oldEprjPath)) {
    rmSync(oldEprjPath, { force: true });
  }

  return { rootDir: targetRoot, eprj3File: newEprjPath };
}

/**
 * Executes surgical CLI auto-repairs inside a headless EasyEDA Pro session and
 * independently re-scans the saved .eprj3 project to prove defect resolution:
 *  1. DFM-UNANNOTATED-DESIGNATOR -> assigns unique sequential designators
 *  2. PROTO-USBC-CC-PULLDOWN -> places independent JLCPCB Basic Part 5.1kΩ (C23186) resistors on CC1/CC2 to GND
 *  3. PROTO-I2C-MISSING-PULLUP -> places JLCPCB Basic Part 4.7kΩ (C23162) pull-up resistors on SDA/SCL to logic rail
 *  4. ELEC-IC-UNCONNECTED-POWER (EP/PAD) -> ties floating exposed thermal ground pad to GND
 */
export async function runAutoFixClosedLoop(options: {
  projectPath: string;
  outProjectDir?: string;
  inPlace?: boolean;
}): Promise<AutoFixClosedLoopReport> {
  const srcResolved = resolveEprj3Target(options.projectPath);
  const target = prepareTargetProjectDir(
    options.projectPath,
    options.outProjectDir,
    Boolean(options.inPlace),
  );

  // Step 1: Baseline read-only scan before patching
  const beforeLoaded = await collectSnapshotFromEprj3(target.rootDir);
  const beforeFindings = runDeterministicAudit(beforeLoaded.snapshot);

  // Step 2: Open target .eprj3 in headless session and apply surgical schematic patches
  const opened = await openProjectSession(target.eprj3File, true);
  let appliedActions: FixActionRecord[] = [];

  try {
    appliedActions = await invokeCode<FixActionRecord[]>(
      opened.sessionId,
      `
        const sleep = (ms) => new Promise(r => eda.sys_Timer.setTimeoutTimer('fix-' + Math.random(), ms, r));
        let proj = null;
        for (let i = 0; i < 40; i++) {
          proj = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
          if (proj && proj.uuid) break;
          await sleep(250);
        }
        if (!proj || !proj.uuid) throw new Error('Timed out loading project for fix');

        await eda.dmt_Project.waitForReady().catch(() => false);
        const boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];
        const schUuid = boards[0]?.schematic?.uuid;
        if (!schUuid) throw new Error('No schematic found in project');
        const schInfo = await eda.dmt_Schematic.getSchematicInfo(schUuid);
        const pageUuid = schInfo?.page?.[0]?.uuid;
        if (!pageUuid) throw new Error('No schematic page found');

        const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
        if (tabId && eda.dmt_EditorControl.waitForDocumentReady) {
          await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => false);
        }
        await sleep(800);

        const actions = [];
        const compsRaw = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
        const realComps = compsRaw.filter(c => {
          const refName = String(c.getState_Component?.()?.name || '');
          const other = c.getState_OtherProperty?.() || {};
          return !(/drawing-symbol|frame|title/i.test(refName) || other['Page Size']);
        });

        // Track used designators to allocate collision-free sequential designators
        const usedDes = new Set();
        let maxY = 450;
        for (const c of realComps) {
          const d = String(c.getState_Designator?.() || '').trim();
          if (d && !d.includes('?')) usedDes.add(d.toUpperCase());
          const cy = Number(c.getState_Y?.() || 0);
          if (cy > maxY) maxY = cy;
        }

        function allocDesignator(prefix) {
          let n = 1;
          while (usedDes.has((prefix + n).toUpperCase())) n++;
          const res = prefix + n;
          usedDes.add(res.toUpperCase());
          return res;
        }

        function inferPrefix(c) {
          const cur = String(c.getState_Designator?.() || '').trim();
          const m = cur.match(/^([A-Za-z]+)/);
          if (m) return m[1].toUpperCase();
          const name = String(c.getState_ManufacturerId?.() || c.getState_Component?.()?.name || '');
          if (/^CL|^C\\d|cap|电容/i.test(name)) return 'C';
          if (/WAF|W8F|res|电阻/i.test(name)) return 'R';
          if (/led/i.test(name)) return 'LED';
          if (/type-c|usb/i.test(name)) return 'USBC';
          return 'U';
        }

        // Fix 1: Annotate any unannotated ('?' or empty) component designators
        for (const c of realComps) {
          const d = String(c.getState_Designator?.() || '').trim();
          if (!d || d.includes('?')) {
            const newDes = allocDesignator(inferPrefix(c));
            c.setState_Designator(newDes);
            await c.done();
            actions.push({
              ruleId: 'DFM-UNANNOTATED-DESIGNATOR',
              action: 'annotate_designator',
              details: (d || '?') + ' -> ' + newDes + ' (' + String(c.getState_ManufacturerId?.() || '') + ')'
            });
          }
        }

        // Read live JLCEDA v2 netlist to inspect exact pin connectivity
        const netlistStr = await eda.sch_Netlist.getNetlist(ESYS_NetlistType.JLCEDA_PRO);
        const netlist = JSON.parse(netlistStr);
        const compByUid = new Map();
        for (const c of realComps) {
          const uid = String(c.getState_UniqueId?.() || '');
          if (uid) compByUid.set(uid, c);
        }

        function outwardStub(comp, pin, len = 25) {
          const cx = Number(comp.getState_X?.() || 0);
          const cy = Number(comp.getState_Y?.() || 0);
          const px = Number(pin.getState_X());
          const py = Number(pin.getState_Y());
          const dx = px - cx;
          const dy = py - cy;
          if (Math.abs(dx) >= Math.abs(dy)) {
            return [px, py, dx < 0 ? px - len : px + len, py];
          }
          return [px, py, px, dy < 0 ? py - len : py + len];
        }

        let patchX = 250;
        const patchY = maxY + 240;

        // Fix 2: Type-C CC1 / CC2 independent 5.1kΩ (C23186) pull-down resistors to GND
        for (const [uid, entry] of Object.entries(netlist.components || {})) {
          const props = entry.props || {};
          const des = String(props['Designator'] || '');
          const mpn = String(props['Manufacturer Part'] || props['DeviceName'] || '');
          if (!/type[-_ ]?c|usbc/i.test(des + ' ' + mpn)) continue;

          const pinMap = entry.pinInfoMap || {};
          const floatingCc = Object.values(pinMap).filter(p => /^cc[12]$/i.test(String(p.name || '')) && !String(p.net || '').trim());
          if (floatingCc.length === 0) continue;

          const canvasUsb = compByUid.get(uid);
          if (!canvasUsb) continue;
          const usbPins = await canvasUsb.getAllPins();
          const [res5k1] = await eda.lib_Device.getByLcscIds(['C23186']);
          if (!res5k1) continue;

          for (const ccInfo of floatingCc) {
            const ccPin = usbPins.find(p => String(p.getState_PinNumber?.()) === String(ccInfo.number));
            if (!ccPin) continue;
            const ccNetName = des + '_' + String(ccInfo.name).toUpperCase();
            await eda.sch_PrimitiveWire.create(outwardStub(canvasUsb, ccPin, 25), ccNetName);

            const rDes = allocDesignator('R');
            const rComp = await eda.sch_PrimitiveComponent.create(res5k1, patchX, patchY, undefined, 0, false, true, true);
            rComp.setState_Designator(rDes);
            await rComp.done();
            patchX += 240;

            const rPins = await rComp.getAllPins();
            if (rPins.length >= 2) {
              await eda.sch_PrimitiveWire.create(outwardStub(rComp, rPins[0], 25), ccNetName);
              await eda.sch_PrimitiveWire.create(outwardStub(rComp, rPins[1], 25), 'GND');
            }
            actions.push({
              ruleId: 'PROTO-USBC-CC-PULLDOWN',
              action: 'add_cc_pulldown_5k1',
              details: 'Added ' + rDes + ' (C23186 5.1kΩ Basic) from ' + ccNetName + ' to GND'
            });
          }
        }

        // Fix 3: I2C SDA / SCL missing pull-up -> add 4.7kΩ (C23162) to logic rail (3V3 or 5V)
        const netPinsMap = new Map();
        const allNetNames = new Set();
        for (const entry of Object.values(netlist.components || {})) {
          for (const p of Object.values(entry.pinInfoMap || {})) {
            const n = String(p.net || '').trim();
            if (!n) continue;
            allNetNames.add(n);
            if (!netPinsMap.has(n)) netPinsMap.set(n, []);
            netPinsMap.get(n).push({ props: entry.props || {}, pin: p });
          }
        }

        const pullupRail = allNetNames.has('3V3') ? '3V3' : (allNetNames.has('5V') ? '5V' : '3V3');
        for (const [netName, members] of netPinsMap.entries()) {
          if (!/(^|_)(sda|scl|i2c_sda|i2c_scl)($|_|\d)/i.test(netName)) continue;
          const hasPullup = members.some(m => /^r\\d+/i.test(String(m.props['Designator'] || '')));
          if (hasPullup) continue;

          const [res4k7] = await eda.lib_Device.getByLcscIds(['C23162']);
          if (!res4k7) continue;

          const rDes = allocDesignator('R');
          const rComp = await eda.sch_PrimitiveComponent.create(res4k7, patchX, patchY, undefined, 0, false, true, true);
          rComp.setState_Designator(rDes);
          await rComp.done();
          patchX += 220;

          const rPins = await rComp.getAllPins();
          if (rPins.length >= 2) {
            await eda.sch_PrimitiveWire.create(outwardStub(rComp, rPins[0], 25), netName);
            await eda.sch_PrimitiveWire.create(outwardStub(rComp, rPins[1], 25), pullupRail);
          }
          actions.push({
            ruleId: 'PROTO-I2C-MISSING-PULLUP',
            action: 'add_i2c_pullup_4k7',
            details: 'Added ' + rDes + ' (C23162 4.7kΩ Basic) pulling ' + netName + ' to ' + pullupRail
          });
        }

        // Fix 4: Floating IC exposed thermal pad (EP / PAD) when GND net is already used on same IC
        for (const [uid, entry] of Object.entries(netlist.components || {})) {
          const props = entry.props || {};
          const des = String(props['Designator'] || '');
          if (!/^u\\d+/i.test(des)) continue;
          const pins = Object.values(entry.pinInfoMap || {});
          const hasGnd = pins.some(p => /^(gnd|vss|pgnd|agnd)$/i.test(String(p.name || '')) && String(p.net || '') === 'GND');
          const floatingEp = pins.filter(p => /^(ep|pad)$/i.test(String(p.name || '')) && !String(p.net || '').trim());
          if (!hasGnd || floatingEp.length === 0) continue;

          const canvasIc = compByUid.get(uid);
          if (!canvasIc) continue;
          const icPins = await canvasIc.getAllPins();
          for (const epInfo of floatingEp) {
            const epPin = icPins.find(p => String(p.getState_PinNumber?.()) === String(epInfo.number));
            if (!epPin) continue;
            await eda.sch_PrimitiveWire.create(outwardStub(canvasIc, epPin, 25), 'GND');
            actions.push({
              ruleId: 'ELEC-IC-UNCONNECTED-POWER',
              action: 'tie_exposed_pad_gnd',
              details: 'Wired ' + des + '.' + epInfo.name + '(#' + epInfo.number + ') thermal pad to GND'
            });
          }
        }

        await eda.sch_Document.save?.().catch(() => false);
        await sleep(1500);
        return actions;
      `,
      90_000,
    );
  } finally {
    await closeSession(opened.sessionId, true);
  }

  // Step 3: Independent post-fix re-scan on the saved .eprj3 output directory
  const afterLoaded = await collectSnapshotFromEprj3(target.rootDir);
  const afterFindings = runDeterministicAudit(afterLoaded.snapshot);

  const afterRuleKeys = new Set(afterFindings.map((f) => `${f.ruleId}:${f.nets.join(',')}`));
  const resolvedRuleIds = Array.from(
    new Set(
      beforeFindings
        .filter((f) => !afterRuleKeys.has(`${f.ruleId}:${f.nets.join(',')}`))
        .map((f) => f.ruleId),
    ),
  );

  return {
    sourceProjectDir: srcResolved.rootDir,
    outputProjectDir: target.rootDir,
    inPlace: Boolean(options.inPlace),
    appliedActions,
    beforeFindings,
    afterFindings,
    resolvedRuleIds,
    beforeCount: beforeFindings.length,
    afterCount: afterFindings.length,
  };
}
