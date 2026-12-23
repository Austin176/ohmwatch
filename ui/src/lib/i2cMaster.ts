import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
const anna = 'https://content.u-blox.com/sites/default/files/ANNA-B402_DataSheet_UBX-20032372.pdf#page=19';
const esp = 'https://docs.ai-thinker.com/_media/esp8266/docs/esp-12f_product_specification_en.pdf#page=8';
export function gpioMaster(g: UniversalGraph, m: GraphModule, rail: string) {
  const [clk, data] = m.inputs;
  const found = g.parts.flatMap((p) => {
    if (!p.fitted || p.issues.length || !p.nodes.includes(clk) || !p.nodes.includes(data)) return [];
    const at = (n: number, label: string) =>
      p.endpoints.find((e) => e.number === String(n) && e.name === label)?.node;
    if (
      p.partNumber === 'ANNA-B402-00B' &&
      p.manufacturer === 'U-BLOX' &&
      p.footprint === 'SMD-56P' &&
      at(9, 'VCC') === rail &&
      at(4, 'GND') === m.ground &&
      at(10, 'GPIO_10') === data &&
      at(11, 'GPIO_11') === clk
    )
      return [{ p, url: anna }];
    if (
      p.partNumber === 'ESP-12F(ESP8266MOD)' &&
      /^Ai-Thinker/i.test(p.manufacturer ?? '') &&
      at(8, 'VCC') === rail &&
      at(9, 'GND') === m.ground &&
      at(13, 'GPIO4') === data &&
      at(14, 'GPIO5') === clk
    )
      return [{ p, url: esp }];
    return [];
  });
  return found.length === 1 ? found[0] : undefined;
}
export function bindMasters(g: UniversalGraph) {
  for (const m of g.modules) {
    if (m.type !== 'I2C' || m.inputs.length !== 2 || !m.ground) continue;
    const pulls = g.parts.filter((p) => p.fitted && p.kind === 'R' && m.refs.includes(p.id));
    const rail = pulls[0]?.nodes.find((n) => !m.inputs.includes(n));
    if (!rail || rail === m.ground || pulls.length !== 2 || !pulls.every((p) => p.nodes.includes(rail)))
      continue;
    const h = gpioMaster(g, m, rail);
    if (h && !m.refs.includes(h.p.id)) {
      m.refs.push(h.p.id);
      m.evidence.push(h.url + ' · 仅按实接 GPIO 假定开漏模式');
      if (h.p.kind === 'Unknown') h.p.kind = 'Wireless module';
    }
  }
}
export function ioLoad(p: GraphPart, m: GraphModule, rail: string) {
  const at = (n: number, label: string) =>
    p.endpoints.find((e) => e.number === String(n) && e.name === label)?.node;
  const [clk, data] = m.inputs;
  if (p.issues.length) return false;
  return (
    (p.partNumber === '0.96OLED模块_4P' &&
      at(1, 'GND') === m.ground &&
      at(2, 'VCC') === rail &&
      at(3, 'SCL') === clk &&
      at(4, 'SDA') === data) ||
    (p.partNumber === 'LSM6DSVQTR' &&
      /^ST\b/.test(p.manufacturer ?? '') &&
      at(5, 'VDD_IO') === rail &&
      at(8, 'VDD') === rail &&
      at(12, 'CS') === rail &&
      at(6, 'GND') === m.ground &&
      at(7, 'GND') === m.ground &&
      at(13, 'SCL') === clk &&
      at(14, 'SDA') === data)
  );
}
