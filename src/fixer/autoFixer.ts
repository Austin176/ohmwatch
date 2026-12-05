import { closeSession, invokeCode, openProjectSession } from '../cli/lceda.ts';
import { collectSnapshotFromEprj3, resolveEprj3Target } from '../collector/eprj3Loader.ts';
import { runDeterministicAudit, type AuditFinding } from '../analyzer/rules.ts';
import { computeDirectoryHash, createIsolatedProjectCopy } from '../security/workspace.ts';

export interface FixActionRecord {
  ruleId: string;
  action: string;
  details: string;
}

export interface AutoFixClosedLoopReport {
  sourceProjectDir: string;
  outputProjectDir: string;
  inPlace: false;
  sourceHashBefore: string;
  sourceHashAfter: string;
  sourceUnchanged: boolean;
  appliedActions: FixActionRecord[];
  beforeFindings: AuditFinding[];
  afterFindings: AuditFinding[];
  resolvedRuleIds: string[];
  beforeCount: number;
  afterCount: number;
  beforePcbViolations: number;
  afterPcbViolations: number;
}

/**
 * Executes surgical CLI auto-repairs inside a headless EasyEDA Pro session on a
 * program-owned isolated copy (`mkdtemp`) and independently re-scans the saved `.eprj3`
 * project to prove defect resolution while verifying the original project is untouched:
 *  1. DFM-UNANNOTATED-DESIGNATOR -> assigns unique sequential designators
 *  2. PROTO-USBC-CC-PULLDOWN -> places independent JLCPCB Basic Part 5.1kΩ (C23186) resistors on CC1/CC2 to GND
 *  3. PROTO-I2C-MISSING-PULLUP -> places JLCPCB Basic Part 4.7kΩ (C23162) pull-up resistors on SDA/SCL to logic rail
 *  4. ELEC-IC-UNCONNECTED-POWER (EP/PAD) -> ties floating exposed thermal ground pad to GND (whitelisted ICs only)
 *  5. ELEC-LED-CURRENT-LIMIT -> inserts 1kΩ (C21190) series current-limiting resistor
 *  6. DFM-PCB-DRC-VIOLATION -> nudges simple horizontal tracks violating safe spacing
 */
const ALLOWED_AUTO_FIX_KEYS = new Set(['projectPath', 'outProjectDir', 'inPlace', 'workspaceRootDir']);

export async function runAutoFixClosedLoop(options: {
  projectPath: string;
  outProjectDir?: string;
  inPlace?: boolean;
  workspaceRootDir?: string;
}): Promise<AutoFixClosedLoopReport> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Security error [INVALID_INPUT]: options must be a plain object.');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_AUTO_FIX_KEYS.has(key)) {
      throw new Error(`Security error [INVALID_INPUT]: unexpected option "${key}".`);
    }
  }
  if (typeof options.projectPath !== 'string' || !options.projectPath.trim()) {
    throw new Error('Security error [INVALID_INPUT]: projectPath must be a non-empty string.');
  }
  if (options.inPlace !== undefined) {
    if (typeof options.inPlace !== 'boolean') {
      throw new Error('Security error [INVALID_INPUT]: inPlace must be a boolean (and is disabled).');
    }
    if (options.inPlace) {
      throw new Error(
        'Security error: inPlace modification is disabled. OhmWatch always writes repairs to a new isolated copy.',
      );
    }
  }
  if (options.outProjectDir !== undefined) {
    throw new Error(
      'Security error: caller-specified outProjectDir is disabled to prevent accidental overwrite/deletion. Output is always created in a unique isolated directory.',
    );
  }

  // Stage A security lockdown: direct unapproved auto-fix is disabled until the
  // deterministic plan + independent human approval + isolated apply workflow (Stage B) is active.
  throw new Error(
    'Security error [WRITE_DISABLED_UNTIL_APPROVED]: MIGRATION_REQUIRED — direct unapproved auto-fix is disabled. Read-only scan remains available; repairs require the approved plan/apply workflow.',
  );

  // Legacy implementation retained below only as reference until Stage B replaces it with
  // approval-gated assign_designator execution.
  const srcResolved = resolveEprj3Target(options.projectPath);
  const isolated = createIsolatedProjectCopy(srcResolved.rootDir, options.workspaceRootDir);
  const target = { rootDir: isolated.rootDir, eprj3File: isolated.eprj3File };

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
        // Precondition guard: skip if a USB-PD / DRP controller IC is detected on the board
        const hasPdController = Object.values(netlist.components || {}).some(entry => {
          const p = entry.props || {};
          const txt = String(p['Manufacturer Part'] || '') + ' ' + String(p['DeviceName'] || '');
          return /fusb302|stusb4500|ch224|tps6598|cypd|tusb320|husb238/i.test(txt);
        });
        for (const [uid, entry] of Object.entries(netlist.components || {})) {
          if (hasPdController) break;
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

        // Fix 3: I2C SDA / SCL missing pull-up -> infer unambiguous bus voltage domain before placing 4.7kΩ (C23162)
        const netPinsMap = new Map();
        const railByCompUid = new Map();
        const posRailRe = /^(?:\\+)?(3V3|3\\.3V|VCC_3V3|VDD_3V3|5V0?|VCC_5V|VDD_5V|1V8|1\\.8V|VCC_1V8)$/i;
        for (const [uid, entry] of Object.entries(netlist.components || {})) {
          for (const p of Object.values(entry.pinInfoMap || {})) {
            const n = String(p.net || '').trim();
            if (!n) continue;
            if (/^(vcc|vdd|vddd|vio|vddio)$/i.test(String(p.name || '')) && posRailRe.test(n) && !railByCompUid.has(uid)) {
              railByCompUid.set(uid, n);
            }
            if (!netPinsMap.has(n)) netPinsMap.set(n, []);
            netPinsMap.get(n).push({ uid, props: entry.props || {}, pin: p });
          }
        }

        for (const [netName, members] of netPinsMap.entries()) {
          if (!/(^|_)(sda|scl|i2c_sda|i2c_scl)($|_|\d)/i.test(netName)) continue;
          const hasPullup = members.some(m => /^r\\d+/i.test(String(m.props['Designator'] || '')));
          if (hasPullup) continue;

          // Precondition guard: all ICs on this I2C bus must agree on one unambiguous logic rail
          const domainRails = Array.from(new Set(members.map(m => railByCompUid.get(m.uid)).filter(Boolean)));
          if (domainRails.length !== 1) continue;
          const pullupRail = domainRails[0];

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

        // Fix 4: Floating IC exposed thermal pad (EP / PAD) — guarded by datasheet GND-EP whitelist
        const epGndWhitelistRe = /^(TP4056|CH340|CP2102|ESP32|STM32|RP2040)/i;
        for (const [uid, entry] of Object.entries(netlist.components || {})) {
          const props = entry.props || {};
          const des = String(props['Designator'] || '');
          const mpn = String(props['Manufacturer Part'] || props['DeviceName'] || '');
          if (!/^u\\d+/i.test(des) || !epGndWhitelistRe.test(mpn)) continue;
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

        // Fix 5: LED directly wired across power rail and GND -> insert 1kΩ (C21190) series resistor
        const powerRailRe = /^(?:\\+)?(VBUS|5V0?|VCC_5V|VDD_5V|3V3|3\\.3V|VCC_3V3|12V|24V)$/i;
        for (const [uid, entry] of Object.entries(netlist.components || {})) {
          const props = entry.props || {};
          const des = String(props['Designator'] || '');
          const mpn = String(props['Manufacturer Part'] || props['DeviceName'] || '');
          if (!/^led\\d+/i.test(des) && !/\\bled\\b|发光二极管/i.test(mpn)) continue;

          const pins = Object.values(entry.pinInfoMap || {});
          const pwrPinInfo = pins.find(p => powerRailRe.test(String(p.net || '')));
          const gndPinInfo = pins.find(p => /^(gnd|vss|pgnd|agnd)$/i.test(String(p.net || '')));
          if (!pwrPinInfo || !gndPinInfo) continue;

          const canvasLed = compByUid.get(uid);
          if (!canvasLed) continue;
          const ledPins = await canvasLed.getAllPins();
          const targetPin = ledPins.find(p => String(p.getState_PinNumber?.()) === String(pwrPinInfo.number));
          if (!targetPin) continue;

          const px = Number(targetPin.getState_X());
          const py = Number(targetPin.getState_Y());
          const allWires = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];
          let detached = false;
          for (const w of allWires) {
            const coords = JSON.stringify(w.getState_Line?.() || []);
            if (coords.includes(px + ',' + py) || coords.includes('[' + px + ',' + py)) {
              await eda.sch_PrimitiveWire.delete(w.getState_PrimitiveId());
              detached = true;
            }
          }
          if (!detached) continue;

          const limNet = des + '_LIM';
          await eda.sch_PrimitiveWire.create(outwardStub(canvasLed, targetPin, 25), limNet);

          const [res1k] = await eda.lib_Device.getByLcscIds(['C21190']);
          if (res1k) {
            const rDes = allocDesignator('R');
            const rComp = await eda.sch_PrimitiveComponent.create(res1k, patchX, patchY, undefined, 0, false, true, true);
            rComp.setState_Designator(rDes);
            await rComp.done();
            patchX += 240;

            const rPins = await rComp.getAllPins();
            if (rPins.length >= 2) {
              await eda.sch_PrimitiveWire.create(outwardStub(rComp, rPins[0], 25), limNet);
              await eda.sch_PrimitiveWire.create(outwardStub(rComp, rPins[1], 25), String(pwrPinInfo.net));
            }
            actions.push({
              ruleId: 'ELEC-LED-CURRENT-LIMIT',
              action: 'insert_led_series_resistor_1k',
              details: 'Inserted ' + rDes + ' (C21190 1kΩ Basic) between ' + pwrPinInfo.net + ' and ' + limNet
            });
          }
        }

        await eda.sch_Document.save?.().catch(() => false);
        await sleep(1000);

        // Fix 6: PCB Safe Spacing (Board Outline <-> Track & parallel Track <-> Track) auto-nudge
        const pcbUuid = boards[0]?.pcb?.uuid;
        if (pcbUuid) {
          const pcbTab = await eda.dmt_EditorControl.openDocument(pcbUuid).catch(() => null);
          if (pcbTab && eda.dmt_EditorControl.waitForDocumentReady) {
            await eda.dmt_EditorControl.waitForDocumentReady(pcbTab).catch(() => false);
          }
          await sleep(500);
          const pcbLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])) || [];
          if (pcbLines.length > 0) {
            const drcBefore = await eda.pcb_Drc.checkDetailed({ includeGroups: false }).catch(() => null);
            const violations = (drcBefore && Array.isArray(drcBefore.violations)) ? drcBefore.violations : [];
            if (violations.length > 0) {
              const lineById = new Map();
              for (const l of pcbLines) {
                lineById.set(String(l.getState_PrimitiveId()), l);
              }

              // Compute board outline bbox from layer 11 polylines
              let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
              const polys = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
              for (const pl of polys) {
                if (Number(pl.getState_Layer?.()) !== 11) continue;
                const src = pl.getState_Polygon?.()?.getSource?.() || [];
                for (let i = 0; i < src.length; i++) {
                  if (typeof src[i] === 'number' && typeof src[i + 1] === 'number') {
                    const vx = src[i], vy = src[i + 1];
                    if (vx < minX) minX = vx;
                    if (vx > maxX) maxX = vx;
                    if (vy < minY) minY = vy;
                    if (vy > maxY) maxY = vy;
                    i++;
                  }
                }
              }

              const nudgedIds = new Set();
              for (const v of violations) {
                if (!/safe spacing/i.test(String(v.errorType || ''))) continue;

                // Case A: Board Outline <-> Track clearance
                if (v.obj1Type === 'Board Outline' || v.obj2Type === 'Board Outline') {
                  const trackId = String(v.obj1Type === 'Track' ? v.obj1 : v.obj2);
                  const track = lineById.get(trackId);
                  if (!track || nudgedIds.has('outline:' + trackId) || !Number.isFinite(minY)) continue;

                  const sx = Number(track.getState_StartX()), sy = Number(track.getState_StartY());
                  const ex = Number(track.getState_EndX()), ey = Number(track.getState_EndY());
                  const halfW = Number(track.getState_LineWidth?.() || 10) / 2;
                  const margin = Math.ceil(halfW + 25); // >= 25mil (>0.63mm > 0.3mm JLCPCB rule)

                  if (sy === ey && Math.abs(sy - minY) < margin) {
                    const ny = minY + margin;
                    track.setState_StartY(ny);
                    track.setState_EndY(ny);
                    await track.done();
                    nudgedIds.add('outline:' + trackId);
                    actions.push({
                      ruleId: 'DFM-PCB-DRC-VIOLATION',
                      action: 'nudge_track_from_outline',
                      details: 'Moved horizontal track ' + trackId + ' Y ' + sy + ' -> ' + ny + 'mil (>=0.6mm from board edge)'
                    });
                  } else if (sy === ey && Math.abs(maxY - sy) < margin) {
                    const ny = maxY - margin;
                    track.setState_StartY(ny);
                    track.setState_EndY(ny);
                    await track.done();
                    nudgedIds.add('outline:' + trackId);
                    actions.push({
                      ruleId: 'DFM-PCB-DRC-VIOLATION',
                      action: 'nudge_track_from_outline',
                      details: 'Moved horizontal track ' + trackId + ' Y ' + sy + ' -> ' + ny + 'mil (>=0.6mm from board edge)'
                    });
                  }
                }

                // Case B: Parallel Track <-> Track safe spacing
                if (v.obj1Type === 'Track' && v.obj2Type === 'Track') {
                  const t1 = lineById.get(String(v.obj1));
                  const t2 = lineById.get(String(v.obj2));
                  const pairKey = [String(v.obj1), String(v.obj2)].sort().join(':');
                  if (!t1 || !t2 || nudgedIds.has(pairKey)) continue;

                  const y1s = Number(t1.getState_StartY()), y1e = Number(t1.getState_EndY());
                  const y2s = Number(t2.getState_StartY()), y2e = Number(t2.getState_EndY());
                  if (y1s === y1e && y2s === y2e) {
                    const w1 = Number(t1.getState_LineWidth?.() || 10);
                    const w2 = Number(t2.getState_LineWidth?.() || 10);
                    const minCenterDist = Math.ceil((w1 + w2) / 2 + 15);
                    if (Math.abs(y2s - y1s) < minCenterDist) {
                      const ny2 = y2s >= y1s ? y1s + minCenterDist : y1s - minCenterDist;
                      t2.setState_StartY(ny2);
                      t2.setState_EndY(ny2);
                      await t2.done();
                      nudgedIds.add(pairKey);
                      actions.push({
                        ruleId: 'DFM-PCB-DRC-VIOLATION',
                        action: 'separate_parallel_tracks',
                        details: 'Separated parallel track ' + v.obj2 + ' Y ' + y2s + ' -> ' + ny2 + 'mil (clearance >= 15mil)'
                      });
                    }
                  }
                }
              }
              await eda.pcb_Document?.save?.().catch(() => false);
              await sleep(1000);
            }
          }
        }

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

  const sourceHashAfter = computeDirectoryHash(srcResolved.rootDir);
  const sourceUnchanged = sourceHashAfter === isolated.sourceHash;
  if (!sourceUnchanged) {
    throw new Error(
      `Integrity error: source project hash changed during repair (${isolated.sourceHash} -> ${sourceHashAfter})`,
    );
  }

  return {
    sourceProjectDir: srcResolved.rootDir,
    outputProjectDir: target.rootDir,
    inPlace: false,
    sourceHashBefore: isolated.sourceHash,
    sourceHashAfter,
    sourceUnchanged,
    appliedActions,
    beforeFindings,
    afterFindings,
    resolvedRuleIds,
    beforeCount: beforeFindings.length,
    afterCount: afterFindings.length,
    beforePcbViolations: beforeLoaded.snapshot.pcbDrcItems.length,
    afterPcbViolations: afterLoaded.snapshot.pcbDrcItems.length,
  };
}
