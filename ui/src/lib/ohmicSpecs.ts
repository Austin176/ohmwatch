// SPDX-License-Identifier: AGPL-3.0-only
// Extracted from the individual Yageo specification sheets; hashes cover the exact PDF revisions.
// The suffix L is part of the ordering code. All RC fixtures share this revision.
export const rcSeries = {
  source: 'https://yageogroup.com/content/datasheet/asset/file/PYU-RC_GROUP_51_ROHS_L',
  sha256: '7b6f0ae72708ca4b38126f84b5407a3e970a94cb60bc1a0afdaeb25a23d839bb',
} as const;
export type OhmicSpec={ohms:number;pkg:string;tol:number;ppm:number;watts:number;volts:number;sha256:string};
export const yageo: Readonly<Record<string, OhmicSpec>> = {
  "RC0201FR-07100RL": {
    "ohms": 100.0,
    "pkg": "0201",
    "tol": 0.01,
    "ppm": 200.0,
    "watts": 0.05,
    "volts": 25,
    "sha256": "65f66d93fe687f6ff02db9be3ac2ea801f0e0e18546f86c726c8f4ee66d29013"
  },
  "RC0201FR-071ML": {
    "ohms": 1000000.0,
    "pkg": "0201",
    "tol": 0.01,
    "ppm": 200.0,
    "watts": 0.05,
    "volts": 25,
    "sha256": "e93564e7ae09f1db203db61484965a4693b5c14c13c4330eeb7544f231671921"
  },
  "RC0201FR-07402KL": {
    "ohms": 402000.0,
    "pkg": "0201",
    "tol": 0.01,
    "ppm": 200.0,
    "watts": 0.05,
    "volts": 25,
    "sha256": "af2be8d1875aeab8134e304ba4365d2f08677229d72e36b98c67d2b43507dcc0"
  },
  "RC0402FR-0710KL": {
    "ohms": 10000.0,
    "pkg": "0402",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.063,
    "volts": 50,
    "sha256": "d020b82849bcea88490c9efacac25f05771848ba0bd146ee9ad10de2741f3c39"
  },
  "RC0402FR-0712K1L": {
    "ohms": 12100.0,
    "pkg": "0402",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.063,
    "volts": 50,
    "sha256": "599a3303a87f5272dec82ad5cc5638ca964a01428ca9ba1252aa070225c8bfc7"
  },
  "RC0603FR-07100KL": {
    "ohms": 100000.0,
    "pkg": "0603",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.1,
    "volts": 75,
    "sha256": "b408962e819a36003c0c79722d20189456c6b2829e66cd1424d0b70a964d5203"
  },
  "RC0603FR-0710KL": {
    "ohms": 10000.0,
    "pkg": "0603",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.1,
    "volts": 75,
    "sha256": "752130d34ca34bab6cf445ebac571a74b045c1cf998d0e09c92b4241758aa8a6"
  },
  "RC0603FR-071KL": {
    "ohms": 1000.0,
    "pkg": "0603",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.1,
    "volts": 75,
    "sha256": "f2fcd2cb0416a9ed484a52afe7d419ecbbe68771034485dc47931c52c90f7de2"
  },
  "RC0603FR-07220RL": {
    "ohms": 220.0,
    "pkg": "0603",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.1,
    "volts": 75,
    "sha256": "54e98426becb72a8db413d5125e1e92f953ff0dcd351c45f7d5e1901c8412139"
  },
  "RC0603FR-074K7L": {
    "ohms": 4700.0,
    "pkg": "0603",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.1,
    "volts": 75,
    "sha256": "2eaf811e21ef66700c351a89cd19087a3ee804c5986a17482a30486d15c3273e"
  },
  "RC0805FR-0782KL": {
    "ohms": 82000.0,
    "pkg": "0805",
    "tol": 0.01,
    "ppm": 100.0,
    "watts": 0.125,
    "volts": 150,
    "sha256": "3e8f1599eb386599f9729f317077618d865d448d1b911400052f3f8953f365c8"
  },
  "RT0402BRD07100KL": {
    "ohms": 100000.0,
    "pkg": "0402",
    "tol": 0.001,
    "ppm": 25.0,
    "watts": 0.063,
    "volts": 50,
    "sha256": "f0c5c7ff4419e34b68a86eb0346d357000b7c4d10087b11bd3b4e578f7ea200c"
  },
  "RT0402BRD0710KL": {
    "ohms": 10000.0,
    "pkg": "0402",
    "tol": 0.001,
    "ppm": 25.0,
    "watts": 0.063,
    "volts": 50,
    "sha256": "5f74022a76f51539d5856a0b65200e72125b654c1b3673c461ac0534c1a67ae8"
  }
};
