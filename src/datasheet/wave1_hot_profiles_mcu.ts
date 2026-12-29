// SPDX-License-Identifier: AGPL-3.0-only
import { device } from './wave1_hot_profiles.ts';

export const mcuProfiles = [
  device('GD32F103C8T6', '', 'p.49', '5f50b2250d9c814634e86f10c727a8a029c12d0a852d9abf1416c40a94503c96',
    ['VDD|VDDA', 2.6, 3.6], 'VSS|VSSA', 'BOOT0', {
      source: ['GIGADEVICE', 'https://www.gd32mcu.com/data/documents/datasheet/GD32F103xx%20Datasheet_Rev3.3.pdf'],
    }),
  device('ESP32-S3-WROOM-1', '-N4 -N8 -N16 -N8R2 -N8R8 -N16R8', 'p.27', '27d71971da07c280c6068d08c74720d1a25b8f20cf8494dc1765bdd28d40d435',
    ['3V3|VDD33|VDD', 3, 3.6], 'GND', 'EN', {
      lcsc: ['C2913202', 'C2913199'],
      source: ['ESPRESSIF', 'https://documentation.espressif.com/esp32-s3-wroom-1_wroom-1u_datasheet_en.pdf'],
    }),
  device('ESP32-C3-WROOM-02', '-N4 -H4', 'p.21', '622db737a711a75e89185aed850f3854c77d515c32ddf0ba9886653663cfdabe',
    ['3V3|VDD33|VDD', 3, 3.6], 'GND', 'EN', {
      lcsc: ['C2934560'],
      source: ['ESPRESSIF', 'https://documentation.espressif.com/ESP32-C3-Wroom-02_datasheet_en.pdf'],
    }),
  device('ESP32-C6-WROOM-1', '-N4 -N8 -N16', 'p.26', '163020762fa6d499e0c611c5a13e78ad9d4720b421c6bc5e14e16fc748862b73',
    ['3V3|VDD33|VDD', 3, 3.6], 'GND', 'EN', {
      lcsc: ['C5366877'],
      source: ['ESPRESSIF', 'https://documentation.espressif.com/esp32-c6-wroom-1_wroom-1u_datasheet_en.pdf'],
    }),
  device('STM32G431CBT6', 'TR', 'p.21', null,
    ['VDD', 1.71, 3.6], 'VSS', '', {
      lcsc: ['C529355'],
      source: ['STMICROELECTRONICS', 'https://www.st.com/resource/en/datasheet/stm32g431cb.pdf'],
      note: 'VDDA 按所用模拟外设另核，不能套用 VDD 下限。',
    }),
  device('CH32V003F4P6', '', 'CH32V003DS0', null,
    ['VDD', 2.7, 5.5], 'VSS', '', {
      lcsc: ['C5187096'],
      source: ['WCH', 'https://www.wch-ic.com/downloads/CH32V003DS0_PDF.html'],
    }),
  device('MSPM0G3507', 'SPMR SPTR SRGZR SRHBR SDGS28R', 'p.25', 'e34570a2550fb8056a28d5a05bd911568e4f740e6e437574ffbaf2b9537956d0',
    ['VDD', 1.62, 3.6], 'VSS', 'VCORE'),
  device('MSPM0G1507', 'SPMR SPTR SRGZR SRHBR SDGS28R SRGER SYCJR', 'p.30', '721e29ad02976c8d263bd40121a6e30b8337a74ed0f5a589784828e6237c5606',
    ['VDD', 1.62, 3.6], 'VSS', 'VCORE'),
  device('MSPM0L1306', 'SRHBR TRHBR SDGS28R TDGS28R SRGER TRGER SDGS20R TDGS20R SDYYR TDYYR SRTRR', 'p.16', '725e3636300968cac8fbe6365ccc259bd5ae612e1b4c0e71d415b7171caae63d',
    ['VDD', 1.62, 3.6], 'VSS', 'VCORE'),
  device('MSP430G2553', 'IRHB32 IPW28 IPW20 IN20 IPW20R IPW28R IRHB32R IRHB32T', 'p.21', 'a9eaa2a79e39d64962190079491bfd3c0f3a2898f1a781d8ffc5962add767ac0',
    ['DVCC|VCC', 1.8, 3.6], 'DVSS|VSS', ''),
  device('MSP430FR2355', 'PT RHA DBT RSM TPT TRHA TRSM TDBT TDBTR TPTR TRHAR TRHAT TRSMR TRSMT', 'p.27', '16c45455bbc29ffccbe9514ea74a9024a24e85c7bd3b7f27a89ff68a32b710a4',
    ['DVCC', 1.8, 3.6], 'DVSS', ''),
  device('MSP430FR2433', 'IRGE IYQW IRGER IRGET IYQWR IYQWT', 'p.16', '70c1ef07c0fc79ff4625533a9aba76a610f5a757a2857e3d7afa50ab1a6cf1e7',
    ['DVCC', 1.8, 3.6], 'DVSS', ''),
  device('MSP430FR5969', 'IRGZ IRGZR IRGZT', 'p.17', '79b851fbdc63bcaea7e92df6ac67f1e092885b9d65ab9b3b1434987d78b040bd',
    ['DVCC|AVCC', 1.8, 3.6], 'DVSS|AVSS', ''),
  device('MSP430FR6989', 'IPZ IPN IPNR IPZR', 'p.29', 'fcc1dee943b9b1955b37e28d6a9569b1d7be3af68b30361d418d218bc099f7f1',
    ['DVCC|AVCC|ESIDVCC', 1.8, 3.6], 'DVSS|AVSS', ''),
];
