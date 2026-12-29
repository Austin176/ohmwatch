// SPDX-License-Identifier: AGPL-3.0-only
import { device } from './wave1_hot_profiles.ts';

export const analogProfiles = [
  device('INA199', 'A3 A1 B3 A2 B2 A1DCKR A1DCKT A1RSWR A2DCKR A2DCKT A2RSWR A2RSWT A3DCKR A3DCKT A3RSWR B1DCKR B1DCKT B1RSWR B1RSWT B2DCKR B2DCKT B2RSWR', 'p.3', '80b0656c179849042489eb447679e03adb2a2cd7c16caa79382a6e6d6d3b9aae',
    ['V[+]', 2.7, 26], 'GND', 'REF'),
  device('INA240', 'A1 A2 A3 A4 A1D A1DR A1PWR A2DR A2PW A2PWR A3D A3DR A3PWR A4D A4DR A4PW A4PWR', 'p.4', 'a9f6c81d224a1a2df49c2f0843a3aad4c5a4383ad562780e4e62ae9ca5f3d3be',
    ['VS', 2.7, 5.5], 'GND', 'REF1|REF2', {
      note: 'IN± 共模范围为 −4 至 80 V，与 VS 分开。',
    }),
  device('INA180', 'A4 A2 A1IDBVR A1IDBVT A2IDBVR A2IDBVT A3IDBVR A3IDBVT A4IDBVR A4IDBVT B1IDBVR B1IDBVT B2IDBVR B2IDBVT B3IDBVR B3IDBVT B4IDBVR B4IDBVT A1 A3', 'p.7', '44b74bea4b569de7870f64e684637b777881a1d8e6e0d77e556457eb517ac548',
    ['VS', 2.7, 5.5], 'GND', ''),
  device('INA181', 'A1 A2 A3 A4 A1IDBVR A1IDBVT A1IDCKR A2IDBVR A2IDBVT A2IDCKR A3IDBVR A3IDBVT A3IDCKR A4IDBVR A4IDCKR', 'p.7', '95566456e31a7f66b855e1bde16497fac28c0d32def07b0de9174b24dd33fb65',
    ['VS', 2.7, 5.5], 'GND', 'REF'),
  device('INA260', 'AIPW AIPWR', 'p.5', '5160ed4af198b093e541beb3fe5f1048f00233fa23cd4f4822391acad9f94dcf',
    ['VS', 2.7, 5.5], 'GND', 'A0|A1'),
  device('INA3221', 'AIRGVR', 'p.4', 'd622c93ffe599b246fd3c6285996f219786235b635a30cca512229919a5f4ebc',
    ['VS', 2.7, 5.5], 'GND', 'A0'),
  device('INA333', 'AIDGKR AIDGKT AIDRGR AIDRGT', 'p.4', '446404e162fbb07e0ba30cfc07581208c29f8948d83a00f6e560985a7b5e7602',
    ['V[+]|VS[+]', 1.8, 5.5], 'V-|VS-', 'REF', {
      differential: true,
    }),
  device('INA128', 'P PA U UA', 'p.4', '971d68f301b07e81031e05040a872018f02cdae4c7913ed0171eba39a1cd67d4',
    ['V[+]|VS[+]', 4.5, 36], 'V-|VS-', 'REF', {
      differential: true,
    }),
  device('LM358', 'A ADGKR ADR AP APW APWR D DGKR DR P PE3 PSR PW PWR', 'p.5', 'a01aef67807ccdde0f6789f9578bf7282d4be11ac871ed5340ddddb14aaec912',
    ['VCC|V[+]|VCC[+]', 3, 30], 'V-|VCC-|GND', '', {
      differential: true,
    }),
  device('LMV358', 'I ID IDDUR IDGKR IDR IPW IPWR QD QDDUR QDGKR QDR QPWR', 'p.5', '6ba1349927d9d7ba1c1e74ccab520121d942ed2ac060be1dc46cd5009d7fcc4b',
    ['VCC|V[+]|VCC[+]', 2.7, 5.5], 'V-|VCC-|GND', '', {
      differential: true,
    }),
  device('MCP6002', '-I/SN -E/SN -I/P -I/MS', 'p.3', '4f879ab31115ecfa149dfea62073c9efdbc4beccbdfc3a8d7e10281f3877f8fb',
    ['VDD', 1.8, 6], 'VSS', '', {
      source: ['MICROCHIP', 'https://ww1.microchip.com/downloads/aemDocuments/documents/MSLD/ProductDocuments/DataSheets/MCP6001-1R-1U-2-4-1-MHz-Low-Power-Op-Amp-DS20001733L.pdf'],
      differential: true,
    }),
  device('OP07', 'CPZ CSZ CSZ-REEL7', 'p.1', 'cf47c2c20102c9bcea3f7298b7493f56c772e516d23c8f20901fffa3ae9845ef',
    ['V[+]|VCC[+]|V[+]S', 6, 36], 'V-|VCC-|V-S', '', {
      source: ['ANALOG DEVICES', 'https://www.analog.com/media/en/technical-documentation/data-sheets/op07.pdf'],
      differential: true,
    }),
  device('LM393', 'A AD ADGKR ADR AP APSR APWR D DGKR DR P PE3 PS PSR PW PWR', 'p.4', '2f28cd8c18e853f4cb4131ed7d635eb4d5b7705862735df353f4d76fd5c353ab',
    ['VCC|VCC[+]|V[+]', 2, 30], 'GND|VCC-|V-', '', {
      lcsc: ['C67470'],
      differential: true,
      note: '开集电极输出要获得高电平需要上拉。',
    }),
  device('LM2903', 'D DGKR DR P PSR PWR QD', 'p.4', '2f28cd8c18e853f4cb4131ed7d635eb4d5b7705862735df353f4d76fd5c353ab',
    ['VCC|VCC[+]|V[+]', 2, 30], 'GND|VCC-|V-', '', {
      differential: true,
    }),
  device('OPA197', 'ID IDBVR IDBVT IDGKR IDGKT IDR', 'p.5', '27653a7d5e965cbb2d23f7998919ebd774efd5cd3e126b8f0881469ae91166fd',
    ['V[+]', 4.5, 36], 'V-', '', {
      differential: true,
    }),
  device('OPA2197', 'ID IDGKR IDGKT IDR', 'p.5', '27653a7d5e965cbb2d23f7998919ebd774efd5cd3e126b8f0881469ae91166fd',
    ['V[+]', 4.5, 36], 'V-', '', {
      differential: true,
    }),
  device('OPA2333', 'AID AIDGKR AIDGKT AIDR AIDRBR AIDRBT', 'p.5', 'cd5571f3446fd2e784d2e88d4a646bf021a529a48bdf8147eb281f34cca5b5e3',
    ['V[+]', 1.8, 5.5], 'V-', '', {
      differential: true,
    }),
  device('TLV9002', 'S SIRUG SIRUGR SIDGS IDDFR IDGKR IDGKT IDR IDSGR IDSGT IPWR SIDGSR SIYCKR', 'p.14', 'e57d2bc201129fe024665d82712e6225c5ccb39b3e9fa68998458cf8ebd1fa86',
    ['V[+]', 1.8, 5.5], 'V-', '', {
      differential: true,
    }),
  device('TLV9062', 'S IDDFR IDGKR IDGKT IDR IDSGR IDSGT IPWR SIDGSR SIRUGR SIYCKR', 'p.10', '886beb416b9396aeda7b289a677503edd80c3d566795d460e68df46f0251bda7',
    ['V[+]', 1.8, 5.5], 'V-', '', {
      differential: true,
    }),
  device('TLV3201', 'AIDBVR AIDBVT AIDCKR AIDCKT', 'p.4', 'c906e41a02f11b40b9b2f748623dda778bc170d94a3cac9a4d402ee7cb9bfaf2',
    ['V[+]|VS[+]', 2.7, 5.5], 'V-|VS-|GND', '', {
      differential: true,
    }),
  device('ADS1220', 'IPW IPWR IRVAR IRVAT', 'p.6', '04750dca978c823b35872989a1d54cab2111eb0165a7b17cbf2e696ed5b18604',
    ['DVDD', 2.3, 5.5], 'DGND', 'AVDD|AVSS'),
  device('ADS1120', 'IPW IPWR IRVAR IRVAT', 'p.6', '444b443ee549f89bde630ea732d01b4e7b649c2758016804e221b957dbf68ac2',
    ['DVDD', 2.3, 5.5], 'DGND', 'AVDD|AVSS'),
];
