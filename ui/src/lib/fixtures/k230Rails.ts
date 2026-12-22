// SPDX-License-Identifier: AGPL-3.0-only
import type { Part } from '../edaCircuit.ts';
import { passive } from '../spice.ts';

// K230-S6 PDN-C validation fixtures. Currents, stackup and control parameters are
// scenario inputs, not properties inferred from the regulator's part number.
export function k230Rails(parts: Part[]) {
  const cpu = parts.find((p) => p.designator === 'U1' && p.partNumber === 'K230');
  if (!cpu) return [];
  return ['CORE_0V8', 'ACC_0V8'].flatMap((net, i) => {
    const core = i === 0,
      reg = 'U' + (5 + i),
      ind = 'L' + (1 + i);
    const get = (id: string) => parts.find((p) => p.designator === id);
    const u = get(reg),
      l = get(ind),
      r = get('R' + (47 + i));
    const pin = (p: Part | undefined, n: string) => p?.pins?.find((x) => x.number === n)?.net;
    if (
      !u ||
      !/^TPS62867RQY[RT]$/.test(u.partNumber ?? '') ||
      u.pins?.length !== 9 ||
      ['GND', 'GND', 'SYS_5V', 'PMU_EN', 'CORE_PG', 'VSET' + (5 + i), 'SW' + (5 + i), net, net].some(
        (v, k) => pin(u, String(k + 1)) !== v,
      ) ||
      !l ||
      l.partNumber !== 'XAL4020-221MEC' ||
      !passive(l)?.endsWith(' 220n') ||
      pin(l, '1') !== pin(u, '7') ||
      pin(l, '2') !== net ||
      !r ||
      !passive(r)?.endsWith(' 12.1k') ||
      !r.pins?.some((x) => x.net === pin(u, '6')) ||
      !r.pins.some((x) => x.net === 'GND')
    )
      return [];
    const loadsA: Record<string, number> = {},
      limitsMv: Record<string, number[]> = {};
    function group(names: string, total: number, min = 720) {
      const pins = names.split(' ');
      for (const n of pins) {
        const id = n.includes('.') ? n : 'U1.' + n;
        loadsA[id] = total / pins.length;
        limitsMv[id] = [min, 880];
      }
    }
    if (core) {
      group('G9 K9 L9 M9 N9 P9 G10 K11 L11 M11 N11 P11 F12 P13', 2.25);
      group('K13 L13 M13 N13', 0.4, 744);
      group('FB1.1', 0.12);
      group('FB2.1', 0.1, 744);
    } else {
      group('G12 H12 J12', 1);
      group('H8 J8 H9 J9 H10 J10', 3);
    }
    if (
      Object.keys(loadsA).some((id) => {
        const [ref, n] = id.split('.');
        return pin(get(ref), n) !== net;
      })
    )
      return [];
    const caps = parts.filter((p) => /^C\d+$/.test(p.designator) && p.pins?.some((x) => x.net === net));
    if (caps.length !== (core ? 27 : 19) || caps.some((c) => !passive(c) || !c.pins?.some((x) => x.net === 'GND')))
      return [];
    const count = (v: string) => caps.filter((c) => passive(c)?.endsWith(' ' + v)).length;
    if (
      count('47u') !== 1 ||
      count('22u') !== 1 ||
      count('10u') !== (core ? 4 : 5) ||
      count('1u') !== (core ? 3 : 2) ||
      count('100n') !== (core ? 18 : 10)
    )
      return [];
    return [
      {
        net,
        reg,
        ind,
        caps: caps.length,
        pathMohm: core ? 5.327087282 : 6.117499282,
        endpoint: core ? 'U1.K13' : 'U1.J9',
        profile: 'K230 PDN-C',
        conditions: (scenario: string) => {
          const single = scenario === 'single';
          const worst = scenario !== 'nominal',
            staged = scenario === 'staged';
          return {
            net,
            sources: [ind + '.2'],
            sense: reg + '.8',
            loadsA,
            limitsMv,
            supplyMv: 800,
            accuracyPct: 2,
            zMm: [0, 0.1245, 0.6897, 0.8137, 1.3789, 1.5034],
            copperUm: [35, 15.2, 15.2, 15.2, 15.2, 35],
            platingUm: 18,
            meshMm: 0.075,
            copperC: 70,
            returnMohm: core ? 0.862187456445993 : 0.96275,
            dynamic: {
              fraction: staged || single ? 0.8 : worst ? 1 : 0.5,
              slewAUs: 10,
              sourceUf: worst ? 34.55 : 45.13,
              loadUf: worst ? (core ? 20.4425 : 24.2645) : core ? 31.45 : 37.33,
              pathNh: worst ? 2 : 1,
              localNh: worst ? 0.5 : 0.2,
              sourceEsrMohm: worst ? 4 : 2,
              loadEsrMohm: worst ? 5 : 2,
              inductorNh: worst ? 264 : 220,
              vinMv: worst ? 4500 : 5000,
              controller: {
                type: 'cot-psm',
                kpAPerMv: worst ? 0.05 : 0.1,
                kiAPerMvUs: worst ? 0.012 : 0.024,
                peakA: worst ? 7 : 7.7,
                valleyA: 6.5,
                highMohm: 11,
                lowMohm: 10.5,
                dcrMohm: worst ? 6.4 : 5.8,
                frequencyMHz: 2.4,
                latencyNs: worst ? 80 : 30,
                stepNs: staged || single ? 1 : 2,
                bandMv: 8,
                recoverUs: 20,
                phase: 0,
                steps: staged ? 4 : 1,
                pauseUs: 8,
              },
            },
            thermal: { ambientC: 40, h: 10, limitC: 80, heatSources: [] },
          };
        },
      },
    ];
  });
}
