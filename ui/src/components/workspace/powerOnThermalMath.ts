import type {
  PowerOnComponentNode,
  PowerOnSimulationModel,
  PowerOnThermalEstimate,
} from '../../types/workbench.ts';

interface ColorStop {
  tempC: number;
  r: number;
  g: number;
  b: number;
}

// Authentic 7-stop FLIR Ironbow palette (25°C deep indigo -> 150°C+ incandescent white-yellow)
export const IRONBOW_STOPS: readonly ColorStop[] = [
  { tempC: 25, r: 8, g: 11, b: 32 },
  { tempC: 45, r: 43, g: 16, b: 85 },
  { tempC: 65, r: 120, g: 28, b: 109 },
  { tempC: 85, r: 188, g: 55, b: 84 },
  { tempC: 105, r: 237, g: 105, b: 37 },
  { tempC: 125, r: 251, g: 182, b: 26 },
  { tempC: 150, r: 252, g: 255, b: 164 },
];

export function tempToIronbowRgb(tempC: number): [number, number, number] {
  if (!Number.isFinite(tempC)) return [8, 11, 32];
  if (tempC <= IRONBOW_STOPS[0].tempC) return [IRONBOW_STOPS[0].r, IRONBOW_STOPS[0].g, IRONBOW_STOPS[0].b];
  const last = IRONBOW_STOPS[IRONBOW_STOPS.length - 1];
  if (tempC >= last.tempC) return [last.r, last.g, last.b];

  for (let i = 0; i < IRONBOW_STOPS.length - 1; i++) {
    const a = IRONBOW_STOPS[i];
    const b = IRONBOW_STOPS[i + 1];
    if (tempC >= a.tempC && tempC <= b.tempC) {
      const t = (tempC - a.tempC) / (b.tempC - a.tempC);
      return [
        Math.round(a.r + (b.r - a.r) * t),
        Math.round(a.g + (b.g - a.g) * t),
        Math.round(a.b + (b.b - a.b) * t),
      ];
    }
  }
  return [last.r, last.g, last.b];
}

export function tempToIronbowHex(tempC: number): string {
  const [r, g, b] = tempToIronbowRgb(tempC);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

export function tempToIronbowRgba(tempC: number, alpha: number): string {
  const [r, g, b] = tempToIronbowRgb(tempC);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

/**
 * Auto-span FLIR Ironbow mapping: stretches [minC, maxC] cleanly across the full Ironbow palette
 * so moderate real-world hotspots (e.g., 48°C AMS1117 @ 25°C ambient) show unmistakably
 * while keeping the scalebar honestly labeled with its exact active range.
 */
export function tempToAutoSpanIronbowRgba(
  tempC: number,
  minC: number,
  maxC: number,
  alpha: number,
): string {
  const span = Math.max(10, maxC - minC);
  const norm = Math.max(0, Math.min(1, (tempC - minC) / span));
  const mappedTemp = 25 + norm * 125;
  return tempToIronbowRgba(mappedTemp, alpha);
}

export function tempToAutoSpanIronbowHex(tempC: number, minC: number, maxC: number): string {
  const span = Math.max(10, maxC - minC);
  const norm = Math.max(0, Math.min(1, (tempC - minC) / span));
  return tempToIronbowHex(25 + norm * 125);
}

function classifyThermalStatus(
  tjC: number | null,
  powerW: number | null,
  ratedPowerW?: number,
): PowerOnThermalEstimate['thermalStatus'] {
  if (tjC === null && powerW === null) return 'unknown';
  if ((tjC !== null && tjC >= 115) || (ratedPowerW !== undefined && powerW !== null && powerW > ratedPowerW)) {
    return 'critical';
  }
  if ((tjC !== null && tjC >= 85) || (ratedPowerW !== undefined && powerW !== null && powerW > ratedPowerW * 0.7)) {
    return 'hot';
  }
  if (tjC !== null && tjC >= 60) return 'warm';
  return 'cool';
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * Pure client-side 60fps What-If recalculation when user drags Ta or I_load sliders.
 * Uses the backend baseline model's exact linear regulator & ohmic resistor parameters.
 */
export function applyLocalThermalWhatIf(
  base: PowerOnSimulationModel,
  ambientTempC: number,
  loadScale: number,
): PowerOnSimulationModel {
  const baseLoadScale = base.conditions.loadScale > 0 ? base.conditions.loadScale : 1;
  const scaleRatio = loadScale / baseLoadScale;

  if (
    Math.abs(ambientTempC - base.conditions.ambientTempC) < 0.01 &&
    Math.abs(loadScale - base.conditions.loadScale) < 0.001
  ) {
    return base;
  }

  const thermalByDes = new Map<string, PowerOnThermalEstimate>();
  let worstTjC: number | null = null;
  let worstThermalDesignator: string | undefined;
  let totalEstimatedPowerW = 0;

  const nodes = base.nodes.map((node) => {
    const th = node.thermal;
    if (!th) return node;

    let nextTh: PowerOnThermalEstimate = th;
    if (th.model === 'ldo_linear' && th.vinV !== undefined && th.voutV !== undefined && th.rThetaJaCPerW !== undefined) {
      const baseCurrentA = (th.assumedCurrentA ?? 0) / baseLoadScale;
      const effCurrentA = baseCurrentA * loadScale;
      const powerW = Math.max(0, th.vinV - th.voutV) * effCurrentA;
      const deltaTC = powerW * th.rThetaJaCPerW;
      const tjC = ambientTempC + deltaTC;
      nextTh = {
        ...th,
        powerW: round3(powerW),
        assumedCurrentA: round3(effCurrentA),
        deltaTC: round1(deltaTC),
        tjC: round1(tjC),
        thermalStatus: classifyThermalStatus(tjC, powerW),
        formula: `P = (${th.vinV}V - ${th.voutV}V) × ${Math.round(effCurrentA * 1000)}mA = ${powerW.toFixed(2)}W; Tj = ${ambientTempC}°C + ${powerW.toFixed(2)}W × ${th.rThetaJaCPerW}°C/W = ${tjC.toFixed(1)}°C`,
        assumption: `基于简化线性稳压估算，负载倍率 ${loadScale.toFixed(1)}x（${Math.round(effCurrentA * 1000)}mA）与典型热阻 RθJA=${th.rThetaJaCPerW}°C/W。`,
      };
    } else if (th.model === 'resistor_ohmic' && th.powerW !== null && th.rThetaJaCPerW !== undefined) {
      const deltaTC = th.powerW * th.rThetaJaCPerW;
      const tjC = ambientTempC + deltaTC;
      nextTh = {
        ...th,
        deltaTC: round1(deltaTC),
        tjC: round1(tjC),
        thermalStatus: classifyThermalStatus(tjC, th.powerW, th.ratedPowerW),
        formula: `P = ${th.powerW.toFixed(3)}W; Tj ≈ ${ambientTempC}°C + ${th.powerW.toFixed(3)}W × ${th.rThetaJaCPerW}°C/W = ${tjC.toFixed(1)}°C`,
      };
    } else if (th.model === 'rail_short') {
      const tjEst = Math.min(350, ambientTempC + 250);
      nextTh = {
        ...th,
        deltaTC: round1(tjEst - ambientTempC),
        tjC: round1(tjEst),
      };
    } else if (th.powerW !== null && th.rThetaJaCPerW !== undefined) {
      const powerW = th.powerW * scaleRatio;
      const deltaTC = powerW * th.rThetaJaCPerW;
      const tjC = ambientTempC + deltaTC;
      nextTh = {
        ...th,
        powerW: round3(powerW),
        deltaTC: round1(deltaTC),
        tjC: round1(tjC),
        thermalStatus: classifyThermalStatus(tjC, powerW, th.ratedPowerW),
      };
    }

    thermalByDes.set(node.designator, nextTh);
    if (nextTh.powerW !== null && nextTh.model !== 'rail_short') {
      totalEstimatedPowerW += nextTh.powerW;
    }
    if (nextTh.tjC !== null && (worstTjC === null || nextTh.tjC > worstTjC)) {
      worstTjC = nextTh.tjC;
      worstThermalDesignator = node.designator;
    }
    return { ...node, thermal: nextTh };
  });

  const pcbGeometry = base.pcbGeometry
    ? {
        ...base.pcbGeometry,
        components: base.pcbGeometry.components.map((c) => {
          const th = thermalByDes.get(c.designator);
          if (!th) return c;
          return {
            ...c,
            tjC: th.tjC,
            powerW: th.powerW,
            thermalStatus: th.thermalStatus,
          };
        }),
      }
    : undefined;

  return {
    ...base,
    conditions: {
      ...base.conditions,
      ambientTempC,
      loadScale,
    },
    boardSummary: {
      ...base.boardSummary,
      worstTjC,
      worstThermalDesignator,
      totalEstimatedPowerW: round3(totalEstimatedPowerW),
    },
    nodes,
    ...(pcbGeometry ? { pcbGeometry } : {}),
  };
}

/**
 * Estimate physical component footprint bounding box in mil for clean 2D PCB rendering.
 */
export function estimateFootprintMil(
  footprint: string | undefined,
  category: PowerOnComponentNode['category'],
): { w: number; h: number } {
  const fp = (footprint ?? '').toUpperCase();
  if (/LQFP[-_]?100|QFP[-_]?100/.test(fp)) return { w: 630, h: 630 };
  if (/LQFP[-_]?64|QFP[-_]?64/.test(fp)) return { w: 470, h: 470 };
  if (/LQFP[-_]?48|QFP[-_]?48/.test(fp)) return { w: 355, h: 355 };
  if (/LQFP[-_]?32|QFP[-_]?32/.test(fp)) return { w: 315, h: 315 };
  if (/QFN[-_]?48|QFN[-_]?32/.test(fp)) return { w: 235, h: 235 };
  if (/QFN/.test(fp)) return { w: 195, h: 195 };
  if (/SOT[-_]?223/.test(fp)) return { w: 260, h: 165 };
  if (/SOIC[-_]?16|SOP[-_]?16|ESOP[-_]?16/.test(fp)) return { w: 395, h: 205 };
  if (/SOIC[-_]?8|SOP[-_]?8|ESOP[-_]?8/.test(fp)) return { w: 205, h: 165 };
  if (/TSSOP|MSOP/.test(fp)) return { w: 210, h: 175 };
  if (/SOT[-_]?23/.test(fp)) return { w: 118, h: 98 };
  if (/TYPE[-_ ]?C|USB[-_ ]?C/.test(fp)) return { w: 360, h: 295 };
  if (/USB/.test(fp)) return { w: 320, h: 260 };
  if (/0201/.test(fp)) return { w: 40, h: 25 };
  if (/0402/.test(fp)) return { w: 58, h: 34 };
  if (/0603/.test(fp)) return { w: 80, h: 46 };
  if (/0805/.test(fp)) return { w: 102, h: 62 };
  if (/1206/.test(fp)) return { w: 145, h: 78 };
  if (/HDR|PIN|CONN|HEADER/.test(fp)) return { w: 240, h: 110 };

  if (category === 'source') return { w: 310, h: 230 };
  if (category === 'regulator') return { w: 240, h: 165 };
  if (category === 'ic') return { w: 280, h: 240 };
  if (category === 'mosfet' || category === 'diode') return { w: 120, h: 85 };
  return { w: 84, h: 48 };
}
