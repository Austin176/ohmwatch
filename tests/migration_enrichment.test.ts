// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEpro1Archive } from '../src/collector/epro1Parser.ts';
import { parseEpro2SchematicRecordStream } from '../src/collector/epro2Schema.ts';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  enrichMigratedSnapshot,
  enrichResistorArrayChannels,
  extractPassiveValueFallback,
  parseHiddenPinMap,
  recoverHiddenPinName,
  recoverMigratedFootprint,
  resolveAttributeTemplate,
  resolveMigratedUnitPins,
} from '../src/collector/migrationEnricher.ts';

function rec(left: Record<string, unknown>, right: Record<string, unknown>): string {
  return JSON.stringify(left) + '||' + JSON.stringify(right);
}

const v1Entry = (name: string, rows: unknown[][]) => ({
  name,
  text: rows.map((r) => JSON.stringify(r)).join('\n'),
});

test('resolves Altium/KiCad/EAGLE Value templates and Comment/Name/DeviceName fallbacks without overwriting explicit Value', () => {
  // 1. Value="={Comment}" -> resolves Comment
  const altiumPlacement = new Map<string, string | null>([
    ['Value', '={Comment}'],
    ['Comment', '4.7k'],
  ]);
  assert.equal(resolveAttributeTemplate('={Comment}', altiumPlacement), '4.7k');
  assert.equal(extractPassiveValueFallback('R1', 2, altiumPlacement).value, '4.7k');

  // 2. Cyclic template terminates safely
  const cyclic = new Map<string, string | null>([
    ['Value', '={Comment}'],
    ['Comment', '={Value}'],
  ]);
  assert.equal(resolveAttributeTemplate('={Comment}', cyclic), undefined);

  // 3. Capacitor Comment with value + rated voltage
  const capAttrs = new Map<string, string | null>([['Comment', '100nF 25V X7R']]);
  assert.deepEqual(extractPassiveValueFallback('C1', 2, capAttrs), { value: '100nF', ratedVoltage: '25V' });

  // 4. DeviceName structured fallback (ignores package code 0603, extracts 2.2k)
  const eagleAttrs = new Map<string, string | null>([['DeviceName', 'R_0603_2.2k_1%']]);
  assert.deepEqual(extractPassiveValueFallback('R2', 2, eagleAttrs), { value: '2.2k' });

  // 5. Resistor array shorthand "4x33R"
  const arrAttrs = new Map<string, string | null>([['Comment', '4x33R']]);
  assert.deepEqual(extractPassiveValueFallback('RN1', 8, arrAttrs), { value: '33R' });

  // 6. Ambiguous ranges / alternatives / ICs never fabricate values
  assert.deepEqual(extractPassiveValueFallback('C2', 2, new Map([['Name', '0.1uF~1uF']])), {});
  assert.deepEqual(extractPassiveValueFallback('C3', 2, new Map([['Comment', '10uF/1uF']])), {});
  assert.deepEqual(extractPassiveValueFallback('R3', 2, new Map([['DeviceName', '0603']])), {});
  assert.deepEqual(extractPassiveValueFallback('U1', 8, new Map([['Comment', '10k']])), {});

  // 7. End-to-end epro2 stream: explicit Value MUST NEVER be overwritten by Comment/Name
  const stream = [
    rec({ type: 'DOCHEAD', id: 's1' }, { docType: 'SYMBOL', uuid: 'sym-r' }),
    rec({ type: 'PIN', id: 'p1' }, { x: -10, y: 0 }),
    rec({ type: 'ATTR', id: 'p1n' }, { parentId: 'p1', key: 'Pin Number', value: '1' }),
    rec({ type: 'PIN', id: 'p2' }, { x: 10, y: 0 }),
    rec({ type: 'ATTR', id: 'p2n' }, { parentId: 'p2', key: 'Pin Number', value: '2' }),
    rec({ type: 'DOCHEAD', id: 'pg' }, { docType: 'SCH_PAGE', uuid: 'page-1' }),
    // R1: explicit Value="47k", Comment="10k" -> MUST keep 47k
    rec({ type: 'COMPONENT', id: 'c1' }, { partId: 'R.1', x: 100, y: 100, rotation: 0 }),
    rec({ type: 'ATTR', id: 'a1' }, { parentId: 'c1', key: 'Designator', value: 'R1' }),
    rec({ type: 'ATTR', id: 'a2' }, { parentId: 'c1', key: 'Symbol', value: 'sym-r' }),
    rec({ type: 'ATTR', id: 'a3' }, { parentId: 'c1', key: 'Value', value: '47k' }),
    rec({ type: 'ATTR', id: 'a4' }, { parentId: 'c1', key: 'Comment', value: '10k' }),
    // R2: Value="={Comment}", Comment="2.2k" -> resolves 2.2k
    rec({ type: 'COMPONENT', id: 'c2' }, { partId: 'R.1', x: 200, y: 100, rotation: 0 }),
    rec({ type: 'ATTR', id: 'b1' }, { parentId: 'c2', key: 'Designator', value: 'R2' }),
    rec({ type: 'ATTR', id: 'b2' }, { parentId: 'c2', key: 'Symbol', value: 'sym-r' }),
    rec({ type: 'ATTR', id: 'b3' }, { parentId: 'c2', key: 'Value', value: '={Comment}' }),
    rec({ type: 'ATTR', id: 'b4' }, { parentId: 'c2', key: 'Comment', value: '2.2k' }),
    // C1: no Value, Comment="10uF 16V", Footprint="Capacitor_SMD:C_0603_1608Metric"
    rec({ type: 'COMPONENT', id: 'c3' }, { partId: 'C.1', x: 300, y: 100, rotation: 0 }),
    rec({ type: 'ATTR', id: 'd1' }, { parentId: 'c3', key: 'Designator', value: 'C1' }),
    rec({ type: 'ATTR', id: 'd2' }, { parentId: 'c3', key: 'Symbol', value: 'sym-r' }),
    rec({ type: 'ATTR', id: 'd3' }, { parentId: 'c3', key: 'Comment', value: '10uF 16V' }),
    rec({ type: 'ATTR', id: 'd4' }, { parentId: 'c3', key: 'Footprint', value: 'Capacitor_SMD:C_0603_1608Metric' }),
    // R3: explicit Value="DNP", Comment="10k" -> MUST keep DNP
    rec({ type: 'COMPONENT', id: 'c4' }, { partId: 'R.1', x: 400, y: 100, rotation: 0 }),
    rec({ type: 'ATTR', id: 'e1' }, { parentId: 'c4', key: 'Designator', value: 'R3' }),
    rec({ type: 'ATTR', id: 'e2' }, { parentId: 'c4', key: 'Symbol', value: 'sym-r' }),
    rec({ type: 'ATTR', id: 'e3' }, { parentId: 'c4', key: 'Value', value: 'DNP' }),
    rec({ type: 'ATTR', id: 'e4' }, { parentId: 'c4', key: 'Comment', value: '10k' }),
  ].join('\n');

  const parsed = parseEpro2SchematicRecordStream(stream);
  const byDes = new Map(parsed.components.map((c) => [c.designator, c]));
  assert.equal(byDes.get('R1')?.value, '47k');
  assert.equal(byDes.get('R2')?.value, '2.2k');
  assert.equal(byDes.get('C1')?.value, '10uF');
  assert.equal(byDes.get('C1')?.ratedVoltage, '16V');
  assert.equal(byDes.get('C1')?.footprint, 'C_0603_1608Metric');
  assert.equal(byDes.get('C1')?.libraryFootprint, 'Capacitor_SMD:C_0603_1608Metric');
  assert.equal(byDes.get('R3')?.value, 'DNP');
});

test('recovers migrated special footprints and hidden pin names strictly from metadata without fabricating from nets', () => {
  // KiCad library-prefixed footprint
  assert.deepEqual(
    recoverMigratedFootprint('Package_QFP:LQFP-48_7x7mm_P0.5mm'),
    { footprint: 'LQFP-48_7x7mm_P0.5mm', libraryFootprint: 'Package_QFP:LQFP-48_7x7mm_P0.5mm' },
  );

  // Raw hex UUID falls back to Altium/EAGLE package attribute
  const uuidAttrs = new Map<string, string | null>([['PCB Footprint', 'SOT-23-5']]);
  assert.deepEqual(
    recoverMigratedFootprint('0123456789abcdef0123456789abcdef', uuidAttrs),
    { footprint: 'SOT-23-5' },
  );

  // Hidden pin map supports "VCC=14;GND=7" and "8:VDD,4:VSS"
  const pinMap = parseHiddenPinMap(new Map([['Hidden Pins', 'VCC=14;GND=7']]));
  assert.equal(pinMap.get('14'), 'VCC');
  assert.equal(pinMap.get('7'), 'GND');
  assert.equal(recoverHiddenPinName({ number: '14', name: '14' }, { hiddenPinMap: pinMap }), 'VCC');
  // Existing meaningful pin name is never overwritten
  assert.equal(recoverHiddenPinName({ number: '14', name: 'VDDA' }, { hiddenPinMap: pinMap }), 'VDDA');

  // End-to-end epro2 stream: PIN body hidden name + Pin Alias + Hidden Pins attribute
  const stream = [
    rec({ type: 'DOCHEAD', id: 's1' }, { docType: 'SYMBOL', uuid: 'sym-ic' }),
    rec({ type: 'PIN', id: 'p1' }, { x: 0, y: 0, pinNumber: '1', pinName: 'VCC' }),
    rec({ type: 'PIN', id: 'p2' }, { x: 0, y: 10 }),
    rec({ type: 'ATTR', id: 'p2num' }, { parentId: 'p2', key: 'Pin Number', value: '2' }),
    rec({ type: 'ATTR', id: 'p2alias' }, { parentId: 'p2', key: 'Pin Alias', value: 'SDA' }),
    rec({ type: 'PIN', id: 'p3' }, { x: 0, y: 20 }),
    rec({ type: 'ATTR', id: 'p3num' }, { parentId: 'p3', key: 'Pin Number', value: '7' }),
    rec({ type: 'DOCHEAD', id: 'pg' }, { docType: 'SCH_PAGE', uuid: 'page-1' }),
    rec({ type: 'COMPONENT', id: 'u1' }, { partId: 'IC.1', x: 100, y: 100, rotation: 0 }),
    rec({ type: 'ATTR', id: 'u1d' }, { parentId: 'u1', key: 'Designator', value: 'U1' }),
    rec({ type: 'ATTR', id: 'u1s' }, { parentId: 'u1', key: 'Symbol', value: 'sym-ic' }),
    rec({ type: 'ATTR', id: 'u1h' }, { parentId: 'u1', key: 'Hidden Pins', value: '7:GND' }),
  ].join('\n');

  const parsed = parseEpro2SchematicRecordStream(stream);
  const u1 = parsed.components[0]!;
  assert.deepEqual(
    u1.pins.map((p) => `${p.number}:${p.name}`),
    ['1:VCC', '2:SDA', '7:GND'],
  );
});

test('losslessly maps multi-unit and monolithic resistor array channels while preserving uncertainDesignators guardrails', () => {
  // 1. Multi-unit resistor array in epro2 with migrated letter unit IDs (.A/.B vs .1/.2)
  const stream = [
    rec({ type: 'DOCHEAD', id: 's-rn' }, { docType: 'SYMBOL', uuid: 'sym-rn' }),
    rec({ type: 'PIN', id: 'p1' }, { partId: 'R_Pack04.1', x: -10, y: 0 }),
    rec({ type: 'ATTR', id: 'a1' }, { parentId: 'p1', key: 'Pin Number', value: '1' }),
    rec({ type: 'PIN', id: 'p2' }, { partId: 'R_Pack04.1', x: 10, y: 0 }),
    rec({ type: 'ATTR', id: 'a2' }, { parentId: 'p2', key: 'Pin Number', value: '8' }),
    rec({ type: 'PIN', id: 'p3' }, { partId: 'R_Pack04.2', x: -10, y: 0 }),
    rec({ type: 'ATTR', id: 'a3' }, { parentId: 'p3', key: 'Pin Number', value: '2' }),
    rec({ type: 'PIN', id: 'p4' }, { partId: 'R_Pack04.2', x: 10, y: 0 }),
    rec({ type: 'ATTR', id: 'a4' }, { parentId: 'p4', key: 'Pin Number', value: '7' }),
    rec({ type: 'DOCHEAD', id: 'pg' }, { docType: 'SCH_PAGE', uuid: 'page-1' }),
    // Unit A (migrated prefix RN1.A -> matches .1)
    rec({ type: 'COMPONENT', id: 'rn1a' }, { partId: 'R_Pack04.A', x: 100, y: 100, rotation: 0 }),
    rec({ type: 'ATTR', id: 'rn1a-d' }, { parentId: 'rn1a', key: 'Designator', value: 'RN1' }),
    rec({ type: 'ATTR', id: 'rn1a-s' }, { parentId: 'rn1a', key: 'Symbol', value: 'sym-rn' }),
    rec({ type: 'ATTR', id: 'rn1a-c' }, { parentId: 'rn1a', key: 'Comment', value: '4x10k' }),
    // Unit B (migrated prefix RN1.2 -> matches .2)
    rec({ type: 'COMPONENT', id: 'rn1b' }, { partId: 'RN1.2', x: 100, y: 140, rotation: 0 }),
    rec({ type: 'ATTR', id: 'rn1b-d' }, { parentId: 'rn1b', key: 'Designator', value: 'RN1' }),
    rec({ type: 'ATTR', id: 'rn1b-s' }, { parentId: 'rn1b', key: 'Symbol', value: 'sym-rn' }),
    // Wires on unit A pins (90,100) and (110,100)
    rec({ type: 'WIRE', id: 'w1' }, { zIndex: 1 }),
    rec({ type: 'LINE', id: 'l1' }, { lineGroup: 'w1', startX: 80, startY: 100, endX: 90, endY: 100 }),
    rec({ type: 'ATTR', id: 'w1n' }, { parentId: 'w1', key: 'NET', value: 'D0' }),
    rec({ type: 'WIRE', id: 'w2' }, { zIndex: 1 }),
    rec({ type: 'LINE', id: 'l2' }, { lineGroup: 'w2', startX: 110, startY: 100, endX: 120, endY: 100 }),
    rec({ type: 'ATTR', id: 'w2n' }, { parentId: 'w2', key: 'NET', value: 'D0_R' }),
  ].join('\n');

  const parsed = parseEpro2SchematicRecordStream(stream);
  assert.equal(parsed.uncertainDesignators, undefined);
  assert.deepEqual(parsed.components.map((c) => c.pins.map((p) => p.number)), [['1', '8'], ['2', '7']]);
  assert.equal(parsed.components[0]?.value, '10k');

  const snap: ProjectSnapshot = {
    projectName: 'MigratedBoard',
    capturedAt: '2026-12-25T00:00:00Z',
    netlistSource: 'epro2_schema',
    components: parsed.components,
    nets: parsed.nets,
    schDrcPassed: false,
    schDrcStrictPassed: false,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
  };
  const enriched = enrichMigratedSnapshot(snap);
  assert.equal(enriched.components[0]?.resistorArrayChannels?.length, 2);
  assert.deepEqual(enriched.components[0]?.resistorArrayChannels?.[0], {
    channel: 'CH1', pinA: '1', pinB: '8', netA: 'D0', netB: 'D0_R', unitPartId: '1',
  });

  // 2. Monolithic 8-pin SMD resistor array (YC164 / R_Array_Convex_4x0603) opposite-pin channels
  const mono = enrichResistorArrayChannels([
    {
      uniqueId: 'rn2', designator: 'RN2', partNumber: 'YC164-JR-0710KL', displayName: '4x10k',
      footprint: 'R_Array_Convex_4x0603', value: '10k',
      pins: [
        { number: '1', name: '1', net: 'A1' }, { number: '2', name: '2', net: 'A2' },
        { number: '3', name: '3', net: 'A3' }, { number: '4', name: '4', net: 'A4' },
        { number: '5', name: '5', net: 'B4' }, { number: '6', name: '6', net: 'B3' },
        { number: '7', name: '7', net: 'B2' }, { number: '8', name: '8', net: 'B1' },
      ],
    },
  ]);
  assert.deepEqual(
    mono[0]?.resistorArrayChannels?.map((ch) => `${ch.channel}:${ch.pinA}-${ch.pinB}:${ch.netA}->${ch.netB}`),
    ['CH1:1-8:A1->B1', 'CH2:2-7:A2->B2', 'CH3:3-6:A3->B3', 'CH4:4-5:A4->B4'],
  );

  // 3. Fail-closed: uncertain designator MUST stay uncertain and never get channel guesses; out-of-range unit returns null
  const outOfRange = resolveMigratedUnitPins(
    [{ partId: 'X.1' }, { partId: 'X.2' }],
    'X.3',
    'U1',
  );
  assert.equal(outOfRange, null);

  const uncertainSnap: ProjectSnapshot = {
    ...snap,
    components: mono.map((c) => ({ ...c, resistorArrayChannels: undefined })),
    uncertainDesignators: ['RN2'],
  };
  const enrichedUncertain = enrichMigratedSnapshot(uncertainSnap);
  assert.deepEqual(enrichedUncertain.uncertainDesignators, ['RN2']);
  assert.equal(enrichedUncertain.components[0]?.resistorArrayChannels, undefined);
});

test('epro1 legacy archive supports migrated unit letter alias and hidden pin alias without weakening fail-closed guards', () => {
  const unit = (id: string, num: string, alias?: string) => [
    ['PART', id],
    ['PIN', 'pin', 1, null, 0, 0],
    ['ATTR', id + 'a', 'pin', 'NUMBER', num],
    ...(alias ? [['ATTR', id + 'b', 'pin', 'Pin Alias', alias]] : []),
  ];
  const res = parseEpro1Archive([
    v1Entry('s.esym', [...unit('R_Pack.1', '1', 'R1A'), ...unit('R_Pack.2', '2', 'R2A')]),
    v1Entry('p.esch', [
      ['COMPONENT', 'c1', 'R_Pack.A', 0, 0, 0, 0, { Designator: 'RN1', Symbol: 's', Comment: '33R' }],
      ['COMPONENT', 'c2', 'R_Pack.B', 100, 0, 0, 0, { Designator: 'RN1', Symbol: 's' }],
      ['COMPONENT', 'c3', 'R_Pack.3', 200, 0, 0, 0, { Designator: 'U9', Symbol: 's' }], // out-of-range MUST stay uncertain!
    ]),
  ], () => null);

  const rn1 = res.components.filter((c) => c.designator === 'RN1');
  assert.equal(rn1.length, 2);
  assert.equal(rn1[0]?.pins[0]?.number, '1');
  assert.equal(rn1[0]?.pins[0]?.name, 'R1A');
  assert.equal(rn1[0]?.value, '33R');
  assert.equal(rn1[1]?.pins[0]?.number, '2');
  assert.ok(res.uncertainDesignators.includes('U9'));
});
