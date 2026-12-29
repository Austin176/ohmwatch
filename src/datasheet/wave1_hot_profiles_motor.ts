// SPDX-License-Identifier: AGPL-3.0-only
import { device } from './wave1_hot_profiles.ts';

export const motorProfiles = [
  device('DRV8871', 'DDA DDAR', 'p.4', '09de551aa0c6d090fd14b000634cfd894d782a050eed13110fe2eb10f1b548bf',
    ['VM', 6.5, 45], 'GND|PGND', 'ILIM', { groundPadPage: 15 }),
  device('DRV8701', 'E P ERGER ERGET PRGER PRGET', 'p.5', '8f211bc6b6a0ae77fb7956a0a809644aa502a7095ab228425cc63fe4e5ffba3c',
    ['VM', 5.9, 45], 'GND|PGND', 'CPH|CPL|VCP|nSLEEP'),
  device('DRV8825', 'PWPR', 'p.4', '89082db6394fb0bc8115bfc7f2842c6cea83b2cd92fa297cfcefbda5da8d4179',
    ['VMA|VMB', 8.2, 45], 'GND', 'VCP|CP1|CP2|nSLEEP|nRESET'),
  device('DRV8835', 'DSSR', 'p.5', 'e939c81cd004a29c9c93758586db687c80adcbc15e72e100d347b2f579c4901e',
    ['VCC', 2, 7], 'GND', 'VM', {
      second: ['VM', 0, 11],
    }),
  device('DRV8848', 'PWP PWPR', 'p.4', 'e283834f3a64b19e64a9a0a928f0a52f9d6e22f6006d5eaf86f982d09034b979',
    ['VM', 4, 18], 'GND|PGND', 'VINT|nSLEEP', { groundPadPage: 3 }),
  device('DRV8876', 'PWPR PWPT RGTR', 'p.4', '0e7682bd43a3366f7de81c7bec3e1ce719d88e2fd9b6396997873fd25ecb591a',
    ['VM', 4.5, 37], 'GND|PGND', 'CPH|CPL|VCP|nSLEEP'),
  device('DRV8251', 'DDA DDAR', 'p.4', '06aaf72b9d6e077b41456432d3a7bab2c7118d6f2150478941b75721a59973e6',
    ['VM', 4.5, 48], 'GND|PGND', ''),
  device('DRV2605L', 'DGSR DGST YZFR YZFT', 'p.6', '0597de48de2dd1d08d3d2a801ced819c1c756f152916367608b9146c927bb290',
    ['VDD', 2, 5.2], 'GND', 'EN'),
  device('A4988', 'SETTR-T SETTR', 'p.4', 'd1dfba3bb7be2cbf2b689f39424569fc78b1f4fd1f427648bbd8f291ebb933ea',
    ['VDD', 3, 5.5], 'GND', 'CP1|CP2|VCP|VBB1|VBB2|VBB', {
      source: ['ALLEGRO MICROSYSTEMS', 'https://www.allegromicro.com/-/media/files/datasheets/a4988-datasheet.pdf'],
      note: '驱动时 VBB 8–35 V，休眠允许降至 0 V。',
    }),
  device('TMC2209', '-LA -LA-T', 'p.75', '1d9e8eed9ad2edc17b112c1d54e3c468c34102a629bc3dbf729828919a7b0893',
    ['VCC_IO|VCCIO', 3, 5.25], 'GND', 'CPI|CPO|VS|VCP', {
      lcsc: ['C465949'], groundPadPage: 10,
      source: ['ANALOG DEVICES', 'https://www.analog.com/media/en/technical-documentation/data-sheets/TMC2209_datasheet_rev1.09.pdf'],
      note: '内部稳压模式 VS 5.5–29 V，短接 5VOUT 时 4.7–5.4 V。CPI 与 CPO 间接 22 nF。',
    }),
  device('IR2104', 'S PBF SPBF STRPBF', 'p.2', null,
    ['VCC', 10, 20], 'COM', 'VB|VS', {
      source: ['INFINEON', 'https://www.infineon.com/assets/row/public/documents/24/49/infineon-ir2104-datasheet-en.pdf'],
      note: '核对 VB 相对 VS 的浮动电源；自举应用检查二极管与电容。',
    }),
  device('UCC27511', 'DBV DBVR DBVT', 'p.7', '781cc451dbb371a4137337a4bdecbe11a9f1ff8979a11e238e97d8a80a287b31',
    ['VDD', 4.5, 18], 'GND', ''),
  device('UCC27517', 'DBV DBVR DBVT', 'p.5', '6b7b8c088746010dfbce36367a03de3e971a91bd6fb705adad0c6258d44bf90c',
    ['VDD', 4.5, 18], 'GND', ''),
];
