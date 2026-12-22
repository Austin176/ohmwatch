// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { executeProbe, probeImage, type BootReport } from '../ui/src/lib/bootProbe.ts';
import { buildUniversalGraph } from '../ui/src/lib/universalGraph.ts';
import { planSimulation } from '../ui/src/lib/universalSimulation.ts';
import { simulate } from '../ui/src/lib/spiceEngine.ts';
const result = (): BootReport => ({ status: 'UNKNOWN', detail: '', steps: [] });
const pass = async () => ({ status: 'PASS' as const, detail: 'test', taps: [], selectedPs: -100 });
test('probe reaches mailbox only after trained tap roundtrip and branches on failure', async () => {
  const good = result();
  await executeProbe(probeImage, good, pass);
  assert.equal(good.steps.length, 11);
  assert.equal(good.mailbox, 90);
  const bad = result();
  await assert.rejects(
    executeProbe(probeImage, bad, async () => ({ ...(await pass()), status: 'FAIL' })),
    /未到达/,
  );
  assert.equal(bad.steps.length, 5);
  assert.equal(bad.mailbox, undefined);
  await assert.rejects(executeProbe(new Uint8Array(4), result(), pass), /不支持/);
  await assert.rejects(executeProbe(probeImage.slice(0, 36), result(), pass), /越界/);
});
test('isolated battery return remains separate and probe charging follows physical board capacitor', async () => {
  const pin = (number: string, name: string, net: string) => ({ number, name, net });
  const parts = [
    {
      designator: 'J3',
      displayName: '排针',
      partNumber: 'PZ254V-11-02P',
      pins: [pin('1', '1', 'minus'), pin('2', '2', 'positive')],
    },
    {
      designator: 'U9',
      partNumber: 'ME4054BM5G-N',
      pins: [pin('2', 'GND', 'GND'), pin('3', 'BAT', 'positive')],
    },
    { designator: 'C7', value: '100nF', pins: [pin('1', '1', 'GND'), pin('2', '2', 'positive')] },
  ];
  const jobs = () =>
    planSimulation(buildUniversalGraph(parts)).jobs.filter((j) => j.scenario?.startsWith('孤立回流'));
  const [j] = jobs();
  assert.ok(j?.diagnostic);
  const p = await simulate(j.netlist);
  const v = p.traces.find((t) => t.name === j.probe)!.y;
  assert.ok(Math.abs(v.at(-1)! - 0.1 * (1 - Math.exp(-6))) < 1e-6);
  parts[0].pins[0].net = 'GND';
  assert.equal(jobs().length, 0);
});

test('read training failure prevents firmware completion even after write training passes', async () => {
  const r = result();
  await assert.rejects(
    executeProbe(probeImage, r, pass, async () => ({
      status: 'FAIL',
      detail: 'bit',
      bad: 1,
      words: [],
      centersPs: [],
      eyes: [],
    })),
    /未到达/,
  );
  assert.equal(r.steps.length, 5);
  assert.equal(r.mailbox, undefined);
});

test('single integration retention error vetoes earlier separate read training', async () => {
  const r = result();
  await assert.rejects(
    executeProbe(probeImage, r, pass, async () => {
      r.continuous = { status: 'FAIL', bad: 1, margin: -0.1, read: [], minV: 1.17, points: 3000 };
      return {
        status: 'PASS',
        bad: 0,
        words: Array(8).fill(1),
        centersPs: Array(4).fill(325),
        detail: 'read',
        eyes: [],
      };
    }),
    /未到达/,
  );
  assert.equal(r.steps.length, 5);
  assert.equal(r.mailbox, undefined);
});

test('DDR burst latches use the receiving differential pair for each byte and both edges', async () => {
  const { turnDeck } = await import('../ui/src/lib/ddrRoundTrip.ts');
  const netlist = [
    'Vio supply driver 0',
    'Vs s 0 PULSE(0 1 2410000312p 1p 1p 600p 1250p)',
    ...Array.from({ length: 40 }, (_, i) => 'Sup' + i + ' driver bit' + i + ' s 0 ddrv\nSdown' + i + ' bit' + i + ' 0 run s ddrv'),
    '.save i(vbus) v(flashcs)',
    '.tran 10p 2410006000p',
  ].join('\n');
  const base = { netlist } as Parameters<typeof turnDeck>[0];
  const words = Array(8).fill(1);
  const deck = turnDeck(base, 0, words).netlist;
  const stress = turnDeck(base, 0, words, true).netlist;
  assert.equal(stress.match(/^Cadj/gm)?.length, 31);
  assert.equal(stress.match(/^S(up|ru)\d+ localio /gm)?.length, 80);
  assert.ok(stress.includes('Rpkg driver pkg 0.035'));
  assert.ok(!deck.includes('Rpkg'));
  assert.equal(deck.match(/^Ssense/gm)?.length, 32);
  assert.equal(deck.match(/^Swlatch/gm)?.length, 256);
  for (let n = 0; n < 4; n++) {
    const p = 32 + n * 2;
    assert.ok(deck.includes('sample' + n + 'x0 mem' + (p + 1) + ' mem' + p + ' senseDqs'));
    assert.ok(deck.includes('sample' + n + 'x1 mem' + p + ' mem' + (p + 1) + ' senseDqs'));
    assert.ok(deck.includes('mem' + (8 * n) + ' store' + (8 * n) + 'x7 sample' + n + 'x7 0 gatebuf'));
  }
  assert.throws(() => turnDeck({ ...base, netlist: netlist.replace('i(vbus)', '') }, 0, words));
});

test('GPIO loading requires a shared controller supply and an unclaimed pulled line', async () => {
  const { gpioLoads } = await import('../ui/src/lib/gpioLoad.ts');
  const p = { id:'RX', fitted:true, nodes:['supply','line'], kind:'R', si:4700 };
  const io = { id:'line', ground:false, sources:[] as string[], pins:[{ ref:'host',role:'GPIO5' },{ref:'RX',role:'1'}] };
  const power = { id:'supply',ground:false,pins:[{ref:'host',role:'VDDIO'}] };
  const graph = { parts:[p], nets:[io,power] } as unknown as Parameters<typeof gpioLoads>[0];
  const base = { refs:['host'], nodes:{ supply:'n9' } } as unknown as Parameters<typeof gpioLoads>[1];
  const count = () => gpioLoads(graph, base).length;
  assert.equal(count(),1);
  power.pins[0].ref = 'other';
  assert.equal(count(),0);
  power.pins[0].ref = 'host';
  io.sources.push('driver');
  assert.equal(count(),0);
  io.sources.pop();
  p.fitted=false;
  assert.equal(count(),0);
  p.fitted=true;
  base.refs.push('RX');
  assert.equal(count(),0);
});
