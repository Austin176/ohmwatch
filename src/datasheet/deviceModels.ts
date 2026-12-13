// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import type { DeviceFactKey } from './datasheetExtractor.ts';

export type DeviceCapabilityModel =
  | 'Passive' | 'MCU' | 'LDO' | 'Buck' | 'Boost' | 'BuckBoost' | 'MOSFET' | 'BJT' | 'Diode'
  | 'OpAmp' | 'Comparator' | 'ADC' | 'DAC' | 'DigitalIO' | 'Logic' | 'Transceiver' | 'Sensor'
  | 'Memory' | 'BatteryCharger' | 'MotorDriver' | 'PowerSwitch' | 'Connector' | 'GenericIC';

export interface CapabilityClassificationResult {
  capabilities: DeviceCapabilityModel[];
  candidateRuleFamilies: string[];
  requestedFactKeys: DeviceFactKey[];
  basis: string;
}

const V_BASE: DeviceFactKey[] = ['operating_voltage_range', 'absolute_maximum_voltage'];
const DIGITAL_FACTS: DeviceFactKey[] = [...V_BASE, 'digital_io_five_volt_tolerant', 'digital_io_vih_min', 'digital_io_vil_max'];
const DCDC_FACTS: DeviceFactKey[] = [...V_BASE, 'buck_fb_vref', 'exposed_pad_connection'];

const CAPABILITY_REQUIRED_FACTS: Partial<Record<DeviceCapabilityModel, DeviceFactKey[]>> = {
  LDO: [...V_BASE, 'ldo_vout_nominal', 'ldo_dropout_voltage', 'ldo_max_output_current', 'ldo_min_input_cap_uf', 'ldo_min_output_cap_uf', 'ldo_esr_range_ohm', 'thermal_rtheta_ja', 'exposed_pad_connection'],
  Buck: [...DCDC_FACTS, 'thermal_rtheta_ja'],
  Boost: DCDC_FACTS,
  BuckBoost: DCDC_FACTS,
  MOSFET: ['mosfet_channel', 'mosfet_vds_max', 'mosfet_vgs_max', 'mosfet_vgs_test', 'mosfet_rds_on_max', 'mosfet_id_cont_max', 'thermal_rtheta_ja'],
  Logic: DIGITAL_FACTS,
  DigitalIO: DIGITAL_FACTS,
  MCU: [...V_BASE, 'digital_io_five_volt_tolerant', 'exposed_pad_connection'],
  Transceiver: [...V_BASE, 'digital_io_five_volt_tolerant'],
  Sensor: [...V_BASE, 'exposed_pad_connection'],
  Memory: V_BASE,
  BatteryCharger: [...V_BASE, 'exposed_pad_connection'],
  MotorDriver: [...V_BASE, 'thermal_rtheta_ja', 'exposed_pad_connection'],
  PowerSwitch: [...V_BASE, 'thermal_rtheta_ja'],
  GenericIC: [...V_BASE, 'exposed_pad_connection'],
};

const DIGITAL_RULES = ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-CROSS-VOLTAGE-DOMAIN', 'DECL-CONSTRAINT'];
const CAPABILITY_RULE_FAMILIES: Partial<Record<DeviceCapabilityModel, string[]>> = {
  LDO: ['ELEC-POWER-VOLTAGE-RANGE', 'DS-LDO-DROPOUT', 'DS-LDO-THERMAL', 'DS-LDO-INPUT-CAP', 'DECL-CONSTRAINT'],
  Buck: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-BUCK-FB-VOUT-MISMATCH', 'ELEC-EP-CONNECTION-REVIEW', 'DECL-CONSTRAINT'],
  Boost: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-EP-CONNECTION-REVIEW', 'DECL-CONSTRAINT'],
  BuckBoost: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-EP-CONNECTION-REVIEW', 'DECL-CONSTRAINT'],
  MOSFET: ['DS-MOSFET-VDS-EXCEEDED', 'DS-MOSFET-VGS-EXCEEDED', 'DS-MOSFET-INSUFFICIENT-VGS', 'DECL-CONSTRAINT'],
  Logic: DIGITAL_RULES,
  DigitalIO: DIGITAL_RULES,
  MCU: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-CROSS-VOLTAGE-DOMAIN', 'ELEC-IC-UNCONNECTED-POWER', 'DECL-CONSTRAINT'],
  Transceiver: DIGITAL_RULES,
  GenericIC: ['ELEC-POWER-VOLTAGE-RANGE', 'ELEC-IC-UNCONNECTED-POWER', 'ELEC-EP-CONNECTION-REVIEW', 'DECL-CONSTRAINT'],
};

const TEXT_CAP_RULES: Array<[RegExp, DeviceCapabilityModel[], string]> = [
  [/\b(74lvc|74hc|74hct|74ahc|sn74|cd40\d\d|logic\s+gate|inverter|buffer|schmitt|and\s+gate|or\s+gate|xor\s+gate)\b/i, ['Logic', 'DigitalIO'], 'text(Logic)'],
  [/\b(mcu|microcontroller|stm32|esp32|rp2040|atmega|attiny|gd32|ch32|nrf52|pic16|msp430|单片机)\b/i, ['MCU', 'DigitalIO'], 'text(MCU)'],
  [/\b(op[- ]?amp|operational\s+amplifier|运放|运算放大器|lm358|lm324|opa\d+|tl07\d|mcp60\d\d|tp15\d\d)\b/i, ['OpAmp'], 'text(OpAmp)'],
  [/\b(comparator|比较器|lm393|lm339|tlv3501)\b/i, ['Comparator'], 'text(Comparator)'],
  [/\b(adc|analog[- ]to[- ]digital|ads1115|hx711|mcp32\d\d)\b/i, ['ADC'], 'text(ADC)'],
  [/\b(dac|digital[- ]to[- ]analog|mcp4725|dac\d{4})\b/i, ['DAC'], 'text(DAC)'],
  [/\b(transceiver|can\s+transceiver|rs-?485|rs-?232|usb[- ]?uart|ch340|cp2102|ft232|tja105|max3232|sp3485)\b/i, ['Transceiver', 'DigitalIO'], 'text(Transceiver)'],
  [/\b(charger|battery\s+charger|充电管理|tp4056|bq25\d\d\d|ip5306)\b/i, ['BatteryCharger'], 'text(BatteryCharger)'],
  [/\b(motor\s+driver|h-bridge|gate\s+driver|drv8\d\d\d|tb6612|l298|fd6288)\b/i, ['MotorDriver'], 'text(MotorDriver)'],
  [/\b(sensor|imu|accelerometer|gyro|barometer|magnetometer|temperature\s+sensor|传感器|mpu6\d\d\d|bmp280|bme280|sht\d\d|ina2\d\d)\b/i, ['Sensor'], 'text(Sensor)'],
  [/\b(flash|eeprom|sram|fram|memory|w25q|at24c|24lc|mx25)\b/i, ['Memory'], 'text(Memory)'],
  [/\b(load\s+switch|power\s+switch|ideal\s+diode|or-?ing|tps22\d\d\d|tps25\d\d|lm66200)\b/i, ['PowerSwitch'], 'text(PowerSwitch)'],
];

/** Classifies a component into composable capability models without fabricating electrical parameters. */
export function classifyDeviceCapabilities(comp: ProjectComponent, extraDescription?: string): CapabilityClassificationResult {
  const caps = new Set<DeviceCapabilityModel>();
  const reasons: string[] = [];
  const text = `${comp.partNumber} ${comp.displayName} ${comp.description ?? ''} ${extraDescription ?? ''}`.trim();
  const pinNames = comp.pins.map((p) => p.name.trim().toUpperCase());
  const des = comp.designator.trim().toUpperCase();
  const hasPin = (re: RegExp) => pinNames.some((n) => re.test(n));

  const hasGds = hasPin(/^(G|GATE|G1|G2)$/) && hasPin(/^(D|DRAIN|D1|D2)$/) && hasPin(/^(S|SOURCE|S1|S2)$/);
  if (hasGds || /\b(mosfet|n-ch(?:annel)?|p-ch(?:annel)?|2n7002|ao34\d\d|si23\d\d|irlz?\d+|irf\d+)\b/i.test(text)) {
    caps.add('MOSFET');
    reasons.push(hasGds ? 'pins(G/D/S)' : 'text(MOSFET)');
  }
  const hasBce = hasPin(/^(B|BASE)$/) && hasPin(/^(C|COLLECTOR)$/) && hasPin(/^(E|EMITTER)$/);
  if (hasBce || /\b(bjt|npn|pnp|transistor|mmbt\d+|s8050|s8550|2n2222|2n3904)\b/i.test(text)) {
    caps.add('BJT');
    reasons.push(hasBce ? 'pins(B/C/E)' : 'text(BJT)');
  }
  const hasLdoPins = hasPin(/^(VIN|IN)$/) && hasPin(/^(VOUT|OUT)$/) && hasPin(/^(GND|VSS|ADJ)$/);
  if (/\b(ldo|low[- ]?dropout|linear\s+regulator|稳压器|线性稳压|me62\d\d|ht7\d\d\d|xc62\d\d|ams1117|lm1117|tlv7\d\d|ap2112|rt9193|sgm20\d\d|bl85\d\d)\b/i.test(text) || (hasLdoPins && !hasPin(/^(SW|LX|PH|BOOT|BST)$/))) {
    caps.add('LDO');
    reasons.push('LDO(text/pins)');
  }
  if (/\bbuck[- ]?boost\b/i.test(text)) { caps.add('BuckBoost'); reasons.push('text(BuckBoost)'); }
  else if (/\b(buck|step[- ]?down|降压)\b/i.test(text) || (hasPin(/^(SW|LX|PH)$/) && hasPin(/^FB$/))) { caps.add('Buck'); reasons.push('Buck(text/SW+FB)'); }
  else if (/\b(boost|step[- ]?up|升压)\b/i.test(text)) { caps.add('Boost'); reasons.push('text(Boost)'); }

  for (const [re, models, label] of TEXT_CAP_RULES) {
    if (re.test(text)) { models.forEach((m) => caps.add(m)); reasons.push(label); }
  }

  if (caps.size === 0) {
    if (/^(J|P|CN|CON|H)\d*/i.test(des) || /\b(connector|header|usb|type-?c|jst)\b/i.test(text)) { caps.add('Connector'); reasons.push('designator/text(Connector)'); }
    else if (/^D\d*/i.test(des) || /\b(diode|schottky|tvs|zener|led)\b/i.test(text)) { caps.add('Diode'); reasons.push('designator/text(Diode)'); }
    else if (/^(R|C|L|FB|F)\d*/i.test(des) && comp.pins.length === 2) { caps.add('Passive'); reasons.push('designator(Passive)'); }
    else { caps.add('GenericIC'); reasons.push('fallback(GenericIC)'); }
  }

  const capabilities = Array.from(caps);
  return {
    capabilities,
    candidateRuleFamilies: Array.from(new Set(capabilities.flatMap((c) => CAPABILITY_RULE_FAMILIES[c] ?? []))),
    requestedFactKeys: Array.from(new Set(capabilities.flatMap((c) => CAPABILITY_REQUIRED_FACTS[c] ?? []))),
    basis: reasons.join('; '),
  };
}
