// SPDX-License-Identifier: AGPL-3.0-only
import { device } from './wave1_hot_profiles.ts';

export const peripheralProfiles = [
  device('PAM8403', 'DR', 'pp.2–4,8', '9d853d04cace827e5349bd89cbf412292b855089669c7910cf0c062940c735b1',
    ['VDD|PVDD', 2.5, 5.5], 'GND|PGND', 'VREF', {
      source: ['DIODES INCORPORATED', 'https://www.diodes.com/datasheet/download/PAM8403.pdf'],
      note: 'VREF 建议使用 0.47–1 µF 陶瓷旁路电容。',
    }),
  device('MAX98357A', 'ETE+ ETE+T EWL+ EWL+T', 'p.4', 'dea228ad619901d34c2f5f106243bdb9b9e95e38989d4d66fd6c6c489bfa6f1c',
    ['VDD', 2.5, 5.5], 'GND', '', {
      source: ['ANALOG DEVICES', 'https://www.analog.com/media/en/technical-documentation/data-sheets/MAX98357A-MAX98357B.pdf'],
    }),
  device('MAX7219', 'CNG+ CWG+ EWG+ ENG+ CWG+T', 'p.2', '7585bd4469c4355ea7e7d7193710605f2ab96afa14491c377420d057f9c8d5eb',
    ['V[+]', 4, 5.5], 'GND', 'ISET', {
      source: ['ANALOG DEVICES', 'https://www.analog.com/media/en/technical-documentation/data-sheets/MAX7219-MAX7221.pdf'],
    }),
  device('TPA3116D2', 'DAD DADR', 'p.5', '4339471f438d786c444b4776925e75cf3a4ceafb8d6fad5de709d080670271a0',
    ['AVCC|PVCC', 4.5, 26], 'GND', 'SDZ'),
  device('TPA3118D2', 'DAP DAPR', 'p.5', '4339471f438d786c444b4776925e75cf3a4ceafb8d6fad5de709d080670271a0',
    ['AVCC|PVCC', 4.5, 26], 'GND', 'SDZ'),
  device('TPA2012D2', 'RTJR RTJT YZHR YZHT', 'p.4', '0c5469b88c9e0d5ea17e34f96059eedfcb9359f6c3b621d547e1f239a7676e5e',
    ['AVDD|PVDD', 2.5, 5.5], 'GND|PGND', 'SDL|SDR'),
  device('PCM1808', 'PW PWR', 'p.4', '4ac1a7ec0c05ee972ba52ad8ebbd7cc661ce1c4dff59cf33429b684ca0595547',
    ['VCC', 4.5, 5.5], 'AGND|DGND', 'VDD', {
      second: ['VDD', 2.7, 3.6],
    }),
  device('SN74HC595', 'N D DW DB PW DBR DR DT DWR NSR PWR', 'p.4', 'a0eaf2e1e5ee5930c00dbd12ddd39072af529b4a62c539c470520ff3c9b4a71c',
    ['VCC', 2, 6], 'GND', 'OE|SRCLR|RCLK|SRCLK'),
  device('SN74HC165', 'D DB N NS PW DBR DR NSR PWR PWT', 'p.4', '6d6041ae8ad8b41af76a7276fd3381399c476a384aca48cbd394a7dde185d203',
    ['VCC', 2, 6], 'GND', 'CLK|CLK ?INH|SH/LD'),
  device('SN74HC14', 'D DBR DR DT N NSR PW PWR PWT', 'p.4', '0b71140cd1b7b794aaaf637f21dea12c6953ee2bab856999d98c60d977952ebf',
    ['VCC', 2, 6], 'GND', '[1-6]A'),
  device('SN74HC245', 'DBR DW DWR N NSR PW PWR PWT', 'p.4', 'df2048da18ff1fc8ee828e3b408d0579b8bcced21ec0557dfe09ce299ec9dda2',
    ['VCC', 2, 6], 'GND', 'DIR|OE'),
  device('SN74LVC1T45', 'DBVR DBVT DCKR DCKT DPKR DRLR YZPR', 'p.4', 'e6fbd8400161399554fe905326e73236e74bb3af0b546ea1942deed14310536e',
    ['VCCA|VCCB', 1.65, 5.5], 'GND', 'DIR', {
      note: 'A、B 两侧独立供电，DIR 参考 VCCA。',
    }),
  device('TXS0108E', 'DGSR NMER PWR RGYR RKSR', 'p.6', '509ad35bc8fe170756e16fde0b5dac2fd2fbffaa590a9fc228afcb20d8867b24',
    ['VCCA', 1.4, 3.6], 'GND', 'VCCB|OE', {
      lcsc: ['C17206'],
      second: ['VCCB', 1.65, 5.5],
    }),
  device('TXS0104E', 'BQAR D DR NMNR PWR RGYR RUTR YZTR', 'p.9', '88295316d8d520f1b967af2ce9c7dc4b7491c1e647968728b9690c6514fb7b41',
    ['VCCA', 1.65, 3.6], 'GND', 'VCCB|OE', {
      second: ['VCCB', 2.3, 5.5],
    }),
  device('TXS0102', 'DCTR DCTT DCUR DCUT DQER DQMR DTTR YZPR', 'p.5', '75397ef71b07af6e47b81441a502a224c59b6ac359083d71516465f0c885eaf7',
    ['VCCA', 1.65, 3.6], 'GND', 'VCCB|OE', {
      second: ['VCCB', 2.3, 5.5],
    }),
  device('TXB0108', 'DQS ZXY PW RGY YZP NME RUK DGS RKS DGSR DQSR NMER PWR RGYR RUKR YZPR YZPR2 ZXYR', 'p.5', '8f8720b78129d8b4f2ba45ec53cfa16cb511185019ae24eb25253422cf650556',
    ['VCCA', 1.2, 3.6], 'GND', 'VCCB|OE', {
      second: ['VCCB', 1.65, 5.5],
    }),
  device('TXB0104', 'RUT D PW RGY YZT NMN BQA DYY BQAR DR DYYR NMNR PWR RGYR RUTR YZTR', 'p.6', '9a852f7bcc4104df0676d7ee3e4918429c3db2cbd79a5338aca0a1d34471e400',
    ['VCCA', 1.2, 3.6], 'GND', 'VCCB|OE', {
      second: ['VCCB', 1.65, 5.5],
    }),
  device('TCA9548A', 'DGSR MRGER PWR RGER', 'p.4', '2137822fd7128945ea44e83f4e100a932b30964d763715eeffe217ee6080a2dc',
    ['VCC', 1.65, 5.5], 'GND', 'A0|A1|A2|RESET'),
];
