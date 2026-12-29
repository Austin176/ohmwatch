// SPDX-License-Identifier: AGPL-3.0-only
import { device } from './wave1_hot_profiles.ts';

export const sensorProfiles = [
  device('MPU6050', '', 'pp.14,22,31', null,
    ['VDD', 2.375, 3.46], 'GND', 'VLOGIC|REGOUT|CPOUT', {
      source: ['INVENSENSE', 'https://invensense.tdk.com/wp-content/uploads/2015/02/MPU-6000-Datasheet.pdf'],
      note: 'VLOGIC 接 VDD 或独立 1.8 V ±5% 逻辑电源。REGOUT 对地 100 nF，CPOUT 对地 2.2 nF。',
    }),
  device('BME280', '', 'p.2', 'a2ccdb449fec94380742fe8eec851a11d9bd4142252d332b34682b4deecd7d89',
    ['VDD', 1.71, 3.6], 'GND', 'VDDIO', {
      lcsc: ['C92489'],
      source: ['BOSCH', 'https://www.bosch-sensortec.com/media/boschsensortec/downloads/datasheets/bst-bme280-ds002.pdf'],
      second: ['VDDIO', 1.2, 3.6],
    }),
  device('BMI088', '', 'p.7', '53ab734dba49ac202fa6182fc2b545df6c6d7459c9fec6e851a1209e6bac417e',
    ['VDD', 2.4, 3.6], 'GND|GNDIO', 'VDDIO', {
      lcsc: ['C194919'],
      source: ['BOSCH', 'https://www.bosch-sensortec.com/media/boschsensortec/downloads/datasheets/bst-bmi088-ds001.pdf'],
      second: ['VDDIO', 1.2, 3.6],
    }),
  device('SHT30', '-DIS -DIS-B -DIS-F', 'Supply voltage', null,
    ['VDD', 2.15, 5.5], 'VSS', 'ADDR', {
      source: ['SENSIRION', 'https://sensirion.com/products/catalog/SHT30-DIS-B'],
    }),
  device('AT24C64D', '-SSHM-T -SSHM-B -MAHM-T -XHM-T', 'p.1', '2628afc5a77f7bb90ff235ae6f4ddbee72ea75d9c71088a4db728a0169f3fe08',
    ['VCC', 1.7, 5.5], 'GND', '', {
      source: ['MICROCHIP', 'https://ww1.microchip.com/downloads/en/DeviceDoc/AT24C64D-I2C-Compatible-2-Wire-Serial-EEPROM-64-Kbit-20005937B.pdf'],
    }),
  device('PCF8563', 'T T/5 TS TS/5', 'p.31', '2ed5d1b0a1051d0e81399417c4ff0ced0658fa36e13c0487670f9cb6dfb4f1d4',
    ['VDD', 1, 5.5], 'VSS', '', {
      source: ['NXP', 'https://www.nxp.com/docs/en/data-sheet/PCF8563.pdf'],
      note: '1 V 下限仅适用于接口空闲，I²C 通信需 1.8–5.5 V。',
    }),
  device('DS3231', '+ SN+ S+ SN#T&R S#T&R', 'p.2', 'dc81cd89bee82d0c57b654d6315e03dec913fb8fe753cc80b2a3f1cca71cbb34',
    ['VCC', 2.3, 5.5], 'GND', '', {
      source: ['ANALOG DEVICES', 'https://www.analog.com/media/en/technical-documentation/data-sheets/DS3231.pdf'],
      note: '仅以 VBAT 工作时，VCC 可接地。',
    }),
  device('TMP102', 'AIDRLR', 'p.4', 'c9da6620ef95f75ce94372f670a84d168e05922dd32cebfaa6517083f15ebfaf',
    ['V[+]', 1.4, 3.6], 'GND', 'ADD0'),
  device('TMP112', 'A N B D D0 D1 D2 D3 AIDRLR BIDRLR NAIDRLR D0IDPWR D1IDPWR D2IDPWR D3IDPWR DIDPWR', 'p.5', '6c8170ee079f3fbfa9dbfa6ab2baa2c15f750ce32afa05768d41b206c8846b56',
    ['V[+]', 1.4, 3.6], 'GND', 'ADD0'),
  device('TMP117', 'M N AIDRVR AIYBGR AIYBGT MAIDRVR MAIYBGR MAIYBGT NAIDRVR NAIYBGR NAIYBGT', 'p.5', '78212e91e478035a91165397a8de8a90bfc776759dc445243c033537f0c4b789',
    ['V[+]', 1.7, 5.5], 'GND', 'ADD0', {
      note: '超过 70 °C 时下限为 1.8 V。',
    }),
  device('TMP75', 'AIDGKR AIDR', 'p.4', '30ddeda575764440fc4354326dd4eb17459839ca37eaee3593a0e5fb5c0cbc06',
    ['V[+]', 2.7, 5.5], 'GND', 'A0|A1|A2'),
  device('LM75A', 'IM IMM', 'p.4', '15fab78ff0ec08f33f5fd048e86fed127ed59008fc8f352addf417f211b6abbd',
    ['VS|[+]VS', 2.7, 5.5], 'GND', 'A0|A1|A2'),
  device('HDC1080', 'DMBR', 'p.4', 'ff9fed45056ad05762d46f11905f1f14df425b8a8ef2d0d9cbb813c5711735e4',
    ['VDD', 2.7, 5.5], 'GND', ''),
  device('HDC2010', 'YPAR', 'p.4', '764733c7ce5bfce17adde093ed27da34795ee03c553975af10000c0d412394c6',
    ['VDD', 1.62, 3.6], 'GND', 'ADDR'),
  device('OPT3001', 'DNPR', 'p.4', 'f2ab3d4822cbd4e6b702b09c4c22144f6d0583931e0cfc168394de9ab942ca11',
    ['VDD', 1.6, 3.6], 'GND', 'ADDR'),
  device('OPT3002', 'DNPR DNPT', 'p.4', '5d06e97c479871c356e92d661918b9ecfba6b14ad2beae9121891c157c84b42e',
    ['VDD', 1.6, 3.6], 'GND', 'ADDR'),
];
