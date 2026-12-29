// SPDX-License-Identifier: AGPL-3.0-only
import { device } from './wave1_hot_profiles.ts';

export const busProfiles = [
  device('MAX485', 'CSA+ ESA+ CPA+ EPA+ CSA+T ESA+T', 'p.2', 'b7888c0d45b0dc581a11cbc10cc53e2e2563271d5a01baed74dbae2845065d05',
    ['VCC', 4.75, 5.25], 'GND', 'DE', {
      source: ['ANALOG DEVICES', 'https://www.analog.com/media/en/technical-documentation/data-sheets/MAX1487-MAX491.pdf'],
    }),
  device('SN75176B', 'DR PSR D P', 'p.4', '941eb2ec6bc5ff64a9d6376339ea4a3853b00de6d5197a800158b3b5be17f2fb',
    ['VCC', 4.75, 5.25], 'GND', 'DE'),
  device('SN65HVD3082E', 'D DGKR DR P', 'p.7', '7870ed3f8ee7f309e28a3d22e1e7d7c344d14662473a6229fe1ae3a903a5f781',
    ['VCC', 4.5, 5.5], 'GND', ''),
  device('THVD1450', 'D DGK DGKR DR DRBR DRBT', 'p.9', '98bf3c1dcb3f5b273e54cf827d064dc1f14cd5ae6598a5164841a4feda776fd6',
    ['VCC', 3, 5.5], 'GND', ''),
  device('SN65HVD233', 'D DR', 'p.6', 'f4873db5abea0d7eedfda21dcc9072ee52bc103f173e511cde174f80325d9323',
    ['VCC', 3, 3.6], 'GND', ''),
  device('SN65HVD251', 'DR P', 'p.5', 'fbeca5e73a04dfd65ba13bb9dcb5a9af46a61130bfc74b6fbb5731693df1ae29',
    ['VCC', 4.5, 5.5], 'GND', ''),
  device('TCAN332', 'G D DCNR DCNT DR GD GDCNR GDCNT GDR', 'p.5', 'cfa3317f153e7acec66e34a08c39fdbb0818299d9df8bd567a39b530f3cb38f1',
    ['VCC', 3, 3.6], 'GND', ''),
  device('W5500', '', 'p.59', 'b488d332d911a0cd2b537ca1cedfb3f6947e1025e6affca6241d811c24272270',
    ['VDD|AVDD', 2.97, 3.63], 'GND|AGND', '', {
      source: ['WIZNET', 'https://docs.wiznet.io/img/products/w5500/w5500_ds_v109e.pdf'],
    }),
  device('ISO7741', 'DWR DBQR FDWR FDBQR F', 'p.7', '448909d82a73369bea594f25070d4cf14bce97ec241633b25aa3a02559506c54',
    ['VCC1|VCC2', 2.25, 5.5], 'GND1|GND2', '', { lcsc: ['C571196'] }),
  device('ISO7721', 'FB B F BDWR DR DWR DWVR FBDWR FDR FDWR FDWVR FSDR', 'p.8', 'fb039c00ceb601b93618004839b2108d3358777a019f2526bca427b7f6c0649c',
    ['VCC1|VCC2', 2.25, 5.5], 'GND1|GND2', ''),
  device('ISO1540', 'DR', 'p.6', '812adf668b29f890e61586dbacd5b791d0e48e5035746950ee061108fe963369',
    ['VCC1|VCC2', 3, 5.5], 'GND1|GND2', ''),
  device('ISO1050', 'DW DUB DUBR DWR', 'p.6', 'e91f89be4f979392a4be5f167a60175e32b826da99df9970e5ef93065cf82e3a',
    ['VCC1', 3, 5.5], 'GND1|GND2', 'VCC2', {
      second: ['VCC2', 4.75, 5.25],
    }),
  device('ADUM1201', 'ARZ BRZ CRZ ARZ-RL7 BRZ-RL7 CRZ-RL7', 'p.23', '4f652988304d2ad2b31ad9605d91d5cf8264f4b844daa89429f67790bb2d91f8',
    ['VDD1|VDD2', 2.7, 5.5], 'GND1|GND2', '', {
      source: ['ANALOG DEVICES', 'https://www.analog.com/media/en/technical-documentation/data-sheets/ADuM1200_1201.pdf'],
    }),
];
