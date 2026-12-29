// SPDX-License-Identifier: AGPL-3.0-only
import { device } from './wave1_hot_profiles.ts';

export const usbProfiles = [
  device('FUSB302B', 'MPX MPX-TR 01MPX', 'p.13', 'b7f571a0fe2343d884e66adf31f17cd52ba888e2415afd1d5cab58d46bb26494',
    ['VDD', 2.7, 5.5], 'GND', '', {
      lcsc: ['C132291'],
      source: ['ONSEMI', 'https://www.onsemi.com/pdf/datasheet/fusb302b-d.pdf'],
      note: 'VBUS 检测与 VDD 分开，VBUS 工作范围 4–21 V。',
    }),
  device('TUSB322I', 'RWBR', 'p.4', '7cbd82a81e2b32f56caeca413a6be83372c91e401cae32a0cf85db0646dc9683',
    ['VDD', 4.5, 5.5], 'GND', ''),
  device('TUSB2036', 'VF VFR', 'p.6', '1d4b59cb0ff58c38831078a314e6e1af546f7a6c6a954f5211ad5dc7f0aabbb3',
    ['VCC', 3, 3.6], 'GND', ''),
  device('TUSB3410', 'I IRHB IRHBR IRHBT IVF RHB RHBR RHBT VF', 'p.6', '1ee2c8831308d541c91d3b3d32babef48b30f727953e6938663a906af547c0fa',
    ['VCC', 3, 3.6], 'GND', ''),
  device('TUSB211', 'I IRWBR RWBR', 'p.4', 'ea7f9e0769e6b122f178283aadedd907b5d1d0856ed912f4d53b4d45fd7f8591',
    ['VCC', 3, 3.6], 'GND', ''),
  device('TUSB212', 'I IRWBR IRWBT RWBR RWBT', 'p.4', 'ae01af6419482179c83c852479e101445de4b672339e1899711535a1d058d679',
    ['VCC', 3, 3.6], 'GND', ''),
  device('TUSB1002A', 'I IRGER IRGET RGER RGET', 'p.5', 'afee60eb70e141ae9fd92bf1307e0e50290db920bf62e39d8742422a154cbf52',
    ['VCC', 3, 3.6], 'GND', ''),
  device('TUSB4041I', 'PAP PAPR', 'p.9', '5046fdf0dd53cd57ecb76c4fec4f5e3dd07ce3ddc31d45710a07c564d7ba0637',
    ['VDD', 0.99, 1.26], 'GND', 'VDD33', {
      second: ['VDD33', 3, 3.6],
    }),
  device('TUSB8041', 'I IRGCR IRGCT RGCR RGCT', 'p.9', 'b715bce72e988310d18dbc8eb041a05b5f15e4a0b690843a873abdc373a1ad87',
    ['VDD', 0.99, 1.26], 'GND', 'VDD33', {
      second: ['VDD33', 3, 3.6],
    }),
  device('TPD4S012', 'DRYR', 'p.4', 'd0d30ab9dd382055afebbcbd650bb9f4912820578a85cae1cf6a542773a14b82',
    ['VBUS', 0, 15], 'GND', ''),
];
