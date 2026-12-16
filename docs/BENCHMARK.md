# OhmWatch Hardware Audit Benchmark

> **Historical evidence / 历史证据:** Legacy `P1 → P2-3` metrics below refer to earlier versions (`<= v0.7.0`) and are kept as historical reference alongside the `v1.0.0` evaluation records. Unmatched alerts on incomplete truth sets remain unconfirmed, not false positives.

> **Methodology Principle:** Never validate an auditor solely on self-authored toy boards. OhmWatch separates **independent third-party open-source boards** (primary objective benchmark), **built-in `.eprj3` regression fixtures** (reproducible CLI/CI regression), and **self-authored dogfooding boards** (end-to-end UX verification, excluded from external precision/recall scores).
>
> **Honesty Rule:** Every number below comes from real `lceda-pro` or real LLM API runs recorded in this repository. Metrics not yet measured are explicitly marked **`Pending`**.

---

## 1. Benchmark Methodology & Definitions

| Metric | Definition |
|---|---|
| **Ground Truth** | Independent datasheet-verified hardware errata manually audited by a hardware engineer (external boards) or frozen deterministic fingerprints (built-in fixtures). Never passed into prompts or agent context. |
| **Precision** | `TP / (TP + FP)` over actionable findings (`critical`, `high`, `medium`, `low` actionable hints; excludes informational `ELEC-POWER-COVERAGE-NOTICE` blindspot disclosures). |
| **Recall** | `TP_errata / Total_Ground_Truth_Errata` on independent hardware defects. |
| **F1 Score** | `2 × (Precision × Recall) / (Precision + Recall)`. |
| **Evidence Accuracy** | Share of reported findings whose cited designators, pins, nets, and datasheet constraints are 100% factually valid against the real netlist and official manufacturer PDF datasheet. |
| **Scan Latency** | End-to-end wall-clock duration including isolated staging, `lceda-pro` headless extraction, rule execution, and cleanup. |
| **API Cost** | External LLM API spend per board (`$0.00` for OhmWatch's default local deterministic engine). |

---

## 2. Primary Benchmark: 6 External Third-Party Open-Source Boards (`P2-3`)

All 6 boards are authored by independent GitHub hardware developers (not the OhmWatch author) and imported headlessly via `lceda-pro` V4.1.126 into gitignored local folders under `benchmarks/external/<case-id>/source/`.

### 2.1 Per-Board Deterministic + 27-IC Datasheet Results

| Case ID | Third-Party Repository | Board Type | Parts / Nets | Ground Truth Errata | Actionable Findings (`TP / FP`) | Precision | Errata Recall | F1 (Errata) | Evidence Accuracy | Scan Latency | API Cost |
|---|---|---|:---:|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| `ext-01-mppt-charger` | `keith06388/mpptcharger2` | Solar MPPT Charger (`BQ25622E` + `ATtiny1616` + `XC6206` + OLED) | `30 / 22` | 3 (`C1` single-ended open, `BQ25622.ILIM` open, `BQ25622.REGN → XC6206`) | `4 TP / 0 FP` | `100.0%` | `100.0%` (`3/3`) | `1.00` | `100.0%` (`4/4`) | **`10.23 s`** (`10,225 ms`) | `$0.00` |
| `ext-02-usbhub` | `FrankYanhanSun/USBhub` | `SL2.1A` 4-Port USB 2.0 Hub *(Clean baseline)* | `29 / 20` | 0 (Clean) | `0 TP / 0 FP` | `N/A` (`0 FP`) | `N/A` | `N/A` | `N/A` | **`11.69 s`** (`11,693 ms`) | `$0.00` |
| `ext-03-dsp-power` | `Epiphany-Leave/Switching-power-experimental-platform` | TI C2000 `F280039C` SMPS Lab Board | `62 / 65` | 3 (`TLV75733 Cin 200nF < 1µF`, DAC `1nF > 100pF`, `VDD` tantalum cap `C16`) | `6 TP / 0 FP` | `100.0%` | `100.0%` (`3/3`) | `1.00` | `100.0%` (`6/6`) | **`45.07 s`** (`45,067 ms`) | `$0.00` |
| `ext-04-mindpaw` | `ace-trump-tech/MindPaw` | `ESP-12F` Robotics Controller (Dual `AMS1117`) | `40 / 19` | 1 (`U4`/`U5`/`SPK1` in BOM with all pins unconnected) | `5 TP / 0 FP` | `100.0%` | `100.0%` (`1/1`) | `1.00` | `100.0%` (`5/5`) | **`39.15 s`** (`39,153 ms`) | `$0.00` |
| `ext-05-f4-fc` | `0xC0FFEE-ZY/Hardware-F4_Flight-Controller-ESC` | `STM32F405` Drone Flight Controller (`TPS5450` + `MPU-6500` + `BMP280`) | `92 / 85` | 1 (`[CRITICAL]` Buck diode `D2 SS56` reversed `A→PH, K→GND`) | `3 TP / 0 FP` | `100.0%` | `100.0%` (`1/1`) | `1.00` | `100.0%` (`3/3`) | **`48.58 s`** (`48,584 ms`) | `$0.00` |
| `ext-06-flarm-usb` | `rikvdb229/FLARM-USB-Updater` | `FT232RL` + `MAX3232` + `MT3608` 12V Boost Adapter *(Clean baseline)* | `35 / 29` | 0 (Clean; 3 extended-part cost hints) | `1 TP / 0 FP` | `100.0%` | `N/A` | `N/A` | `100.0%` (`1/1`) | **`11.65 s`** (`11,645 ms`) | `$0.00` |
| **External Total (6 Boards)** | **6 Independent Authors** | **Power / Hub / DSP / IoT / FC / Boost** | **`288 / 240`** | **8 Independent Errata** | **`19 TP / 0 FP`** | **`100.0%`** | **`100.0%` (`8/8`)** | **`1.00`** | **`100.0%` (`19/19`)** | **`27.73 s` avg** (`10.23 – 48.58 s`) | **`$0.00`** |

> **Anti-Overfitting Note:** Because all 8 errata across the current 6 external boards are now deterministically caught, future P2 generalization validation must introduce **brand-new unseen third-party open-source boards** (e.g., CAN bus, H-bridge motor driver, multi-rail SMPS) rather than re-scoring only these 6 boards.

### 2.2 Stage-by-Stage Progression (`P1 → P2-3`)

| Stage | External Boards | Actionable Precision | Errata Recall | Built-In Verified ICs | Real-Board FP Classes Eliminated |
|---|:---:|:---:|:---:|:---:|---|
| P1 Baseline | 3 | `28.6%` (`2 / 7`) | `0.0%` (`0 / 6`) | 5 | — |
| P2-1 | 3 | `100.0%` (`5 / 5`) | `33.3%` (`2 / 6`) | 17 | 5 classes (frames/power symbols, `VCC+5V`/`A3V3`/`D3V3`, I2C `VDD`, crystals, `VREF`) |
| P2-2 | 6 | `100.0%` (`15 / 15`) | `62.5%` (`5 / 8`) | 27 | 8 classes (+ mounting holes, non-LED connectors, multi-style power rail names) |
| **P2-3 (Current)** | **6** | **`100.0%` (`19 / 19`)** | **`100.0%` (`8 / 8`)** | **27** | **9 classes** (+ `@100kHz` ESR cap misclassified as crystal; +3 cross-family datasheet rules) |

Full per-finding audit trail: [`benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md`](../benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md).

---

### 2.3 v1.0.0 Live CLI A/B Evaluation (11 Native EasyEDA Pro Boards, `lceda-pro` 4.1.128)

Executed on Windows (`lceda-pro` V4.1.128.eafc08c8, Node v26.14.0) comparing **Mode A (`--mode quick`, offline deterministic)** vs **Mode B (`--mode dynamic`, deterministic + LCSC/datasheet dynamic pipeline)**:

| Board | Source | Comps / Nets / Pages | Mode A Findings (`C/H/M/L`) | Mode B Findings (`C/H/M/L`) | Unmatched ICs (`A → B`) | PCB DRC State |
|---|---|:---:|:---:|:---:|:---:|:---:|
| `esp32-h2-zigbee` | `corpus-p3` (`.epro2`) | `61 / 47 / 1` | `4 (1C/1H/0M/2L)` | `4 (1C/1H/0M/2L)` | `3 → 2` | `failed` |
| `esp32s3-usb-devboard` | `corpus-p3` (`.epro2`) | `45 / 33 / 8` | `5 (1C/2H/0M/2L)` | `5 (1C/2H/0M/2L)` | `1 → 0` | `failed` |
| `single-channel-bldc-esc` | `corpus-p3` (`.epro2`) | `138 / 56 / 1` | `3 (0C/1H/1M/1L)` | `3 (0C/1H/1M/1L)` | `5 → 1` | `failed` |
| `HydroNodeStation` | `corpus-p3` (`.epro2`) | `117 / 85 / 1` | `3 (0C/1H/0M/2L)` | `3 (0C/1H/0M/2L)` | `5 → 4` | `passed` |
| `Quad_01_FC-STM32` | `corpus-p3` (`.epro2`) | `96 / 100 / 1` | `5 (1C/3H/0M/1L)` | `5 (1C/3H/0M/1L)` | `5 → 3` | `failed` |
| `Quad_08_GIMBAL` | `corpus-p3` (`.epro2`) | `93 / 79 / 1` | `4 (0C/3H/0M/1L)` | `4 (0C/3H/0M/1L)` | `4 → 1` | `failed` |
| `uart-to-can-gps-adapter` | `corpus-p3` (`.epro2`) | `36 / 21 / 1` | `2 (0C/0H/0M/2L)` | `2 (0C/0H/0M/2L)` | `1 → 1` | `passed` |
| `easyeda-ai-prompt-badge` | `easyeda/using-easyeda-cli-to-design-pcb-with-ai` (`84560a0`, `.eprj3`) | `294 / 74 / 1` | `5 (4C/1H/0M/0L)` | `5 (4C/1H/0M/0L)` | `4 → 3` | `failed` |
| `case1-555-charger` | `examples/` (`.eprj3`) | `5 / 3 / 1` | `7 (1C/5H/1M/0L)` | `7 (1C/5H/1M/0L)` | `0 → 0` | `empty` |
| `case2-mcu-board` | `examples/` (`.eprj3`) | `4 / 6 / 1` | `7 (2C/2H/3M/0L)` | `7 (2C/2H/3M/0L)` | `1 → 0` | `empty` |
| `case3-buck-power` | `examples/` (`.eprj3`) | `4 / 3 / 1` | `5 (2C/1H/1M/1L)` | `5 (2C/1H/1M/1L)` | `0 → 0` | `failed` |

- **Official EasyEDA AI Board (`prompt-badge-4layer.eprj3`, 294 components)**: Deterministically flagged 4 `CRITICAL` `ELEC-CROSS-VOLTAGE-DOMAIN` issues (`U1 ↔ U3` on `SCL2`/`SDA2`, `U1 ↔ U2` on `SCL1`/`SDA1`) and 1 `HIGH` `DFM-PCB-DRC-VIOLATION`.
- **Dynamic Unknown-IC Pipeline (Mode B)**: Dynamically resolved and verified **14 previously unknown ICs** with datasheet SHA-256 provenance (`78L10`, `AT24C256C-SSHL-T`, `DRV8300DPWR`, `DRV8311HRRWR`, `ESP-PSRAM64H`, `HR1117V-3.3`, `LSM6DS3TR-C`, `MAX17048G+T10`, `MS561101BA03-50`, `RT9013-33GB`, `STM32G431C6T6`, `SY8303AAIC`, `TPS63021DSJR`, `WS2812B-2020`), while holding conflicted/unverified parts conservatively (`conflicted` / `pending_verification`).
- **Mode C (Live DeepSeek `deepseek-flash`)**: `BLOCKED` (no `DEEPSEEK_API_KEY` configured); **Live Alibaba Qwen `qwen-plus`** later evaluated via `ControlledLLMGateway` on Batch 2 Holdout (`ext-10..12`, see Section 2.4 & Section 4).
- **Candidate Exclusions & Gaps**: `Rufilla/LuckFox-Core3506-Carrier`, `Manawyrm/ATAPIMega`, `Manawyrm/Gigaset-Debug-Adapter`, `variegated-coffee/open-lcc-board`, and `uw-x/clearbuds-hw` are KiCad-native (`.kicad_sch`/`.kicad_pcb`), not EasyEDA Pro; OSHWHub/OSHWLab candidates require interactive login/export and are excluded. Independent blind ground-truth labeling across 15–20 boards / 5 bug-fix pairs remains partial (Batch 2 adds 6 more independent boards with a strict Dev/Holdout split).

---

### 2.4 v1.1.0 Batch 2 External Benchmark (Dev/Holdout Split, 83 Built-In Verified ICs)

6 additional independent GitHub open-source boards (`ext-07..12`, zero overlap with `ext-01..06` or `corpus-p3`) were frozen with commit SHAs and SHA-256 digests (`lceda-pro` `4.1.128.eafc08c8`, `--mode quick --force-rescan`). **Dev and Holdout scores are kept strictly separate** (zero rule or profile tuning after unsealing Holdout).

#### Dev Tuning Set (`ext-07..09`, Post-Phase-3)

| Case ID | Repo / License | Parts / Nets / Pages | Uncovered ICs | Actionable Findings (`TP / FP`) | Precision | Scan Latency | Source SHA-256 Unchanged |
|---|---|---|:---:|:---:|:---:|---:|:---:|
| `ext-07-rs485-power-hat` | `bartei/drdro-powercom` (`GPL-3.0`) | `48 / 27 / 1` | `0` | `4 TP / 0 FP` | `100.0%` | `16.02 s` (`16,016 ms`) | `TRUE` |
| `ext-08-bldc-single-esc` | `012345kxy/ch32v203-single-esc` (`CERN-OHL-P-2.0`) | `68 / 40 / 1` | `0` | `2 TP / 0 FP` | `100.0%` | `15.95 s` (`15,949 ms`) | `TRUE` |
| `ext-09-usbc-pd-powerbank` | `Picomicro/Ultralight-...-power-bank...` (`CC-BY-SA-4.0`) | `45 / 27 / 1` | `0` | `4 TP / 0 FP` | `100.0%` | `15.38 s` (`15,375 ms`) | `TRUE` |
| **Dev Total (3 Boards)** | **3 Independent Authors** | **`161 / 94`** | **`0`** | **`10 TP / 0 FP`** | **`100.0%`** | **`15.78 s` avg** | **`TRUE`** |

#### Holdout Blind Set (`ext-10..12`, One-Shot Unsealed, Zero Rule Tuning)

| Case ID | Repo / License | Parts / Nets / Pages | Actionable Findings (`TP / FP / UNK`) | Precision | Scan Latency | Key Catches / Honest Blindspot &amp; FP Audit | Source SHA-256 Unchanged |
|---|---|---|:---:|:---:|---:|---|:---:|
| `ext-10-usbpd-can-analyzer` | `AugetyYoYo/YoYo-USBPD-CAN-Analyzer` (`MIT`) | `304 / 186 / 14` | `11 TP / 8 FP / 0 UNK` | `57.9%` (`11/19`) | `44.09 s` (`44,090 ms`) | Caught `R35`/`R36` (`USB2 CC1/CC2` `5.1kΩ` open) &amp; `D5` open; 8 FPs exposed 4 unseen edge cases (cross-page duplicate `U1`/`U5` merged by designator, non-isolated `LT8641` `GND1`/`GND2`, dual-supply CAN `VIO=3.3V`, spare sub-unit `U1` + empty headers); FN: `Q3(gge229_1).E(#2)` open | `TRUE` |
| `ext-11-attiny-rs485-encoder` | `NaohiroIIDA/ATtiny1616_RS485_Module` (`MIT`) | `12 / 23 / 1` | `3 TP / 0 FP / 0 UNK` | `100.0%` (`3/3`) | `14.66 s` (`14,662 ms`) | Caught `U4(ATtiny1616) EP(#21)` open, 6 PCB outline spacing violations, `U10(H485EIDQ) EP(#9)` review | `TRUE` |
| `ext-12-pwm-fan-power-ctrl` | `YUAXI/HomeAssistant-PWM-Fan-Controlx4` (`MIT`) | `64 / 43 / 1` | `10 TP / 0 FP / 0 UNK` | `100.0%` (`10/10`) | `20.12 s` (`20,116 ms`) | Caught 3 fatal schematic bugs (`U5 CH340C GND(#1)` open, `USB1 CC1/CC2` open, `D1 SS34` anode open) + 3 unannotated parts + 3 PCB DRC + stackup + return-path + C12 derating | `TRUE` |
| **Holdout Total (3 Boards)** | **3 Independent Authors (`MIT`)** | **`380 / 252 / 16`** | **`24 TP / 8 FP / 0 UNK`** | **`75.0%` (`24/32`)** | **`26.29 s` avg** | **Shadow rule `PROTO-SPI-CS-CONFLICT`: `0` triggers / `0` FPs across all 6 boards** *(remains `SHADOW`)* | **`TRUE`** |

Full Batch 2 Dev/Holdout audit trail, `SHADOW` lifecycle log, and live `qwen-plus` transcript: [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](../benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md).

---

## 3. Built-In `.eprj3` Regression Fixtures (Reproducible Local Runs)

These 3 `.eprj3` projects ship directly in `examples/` with frozen `ground-truth.json` fingerprints so any developer can reproduce deterministic scan results locally.

### 3.1 Direct Headless CLI Scan (`node src/index.ts scan --project ...`, Measured on `lceda-pro` V4.1.126)

| Test Project | Ground Truth Fingerprints | Findings (`TP / FP / FN`) | Precision | Recall | F1 | Evidence Accuracy | Measured Scan Latency | Source SHA-256 Unchanged | API Cost |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| [`examples/case1-555-charger`](../examples/case1-555-charger) | 7 deterministic fingerprints | `7 / 0 / 0` | `100.0%` | `100.0%` | `1.00` | `100.0%` (`7/7`) | **`8.95 s`** (`8,947 ms`) | `TRUE` | `$0.00` |
| [`examples/case2-mcu-board`](../examples/case2-mcu-board) | 7 deterministic fingerprints | `7 / 0 / 0` | `100.0%` | `100.0%` | `1.00` | `100.0%` (`7/7`) | **`12.76 s`** (`12,758 ms`) | `TRUE` | `$0.00` |
| [`examples/case3-buck-power`](../examples/case3-buck-power) | 5 deterministic fingerprints | `5 / 0 / 0` | `100.0%` | `100.0%` | `1.00` | `100.0%` (`5/5`) | **`9.65 s`** (`9,646 ms`) | `TRUE` | `$0.00` |

### 3.2 Bounded Read-Only Agent Runs (`Phase 4.2.1` Clean + Mutant Suite)

Measured with `npm run agent -- --project <path> --json` (`enableAiReview=false`) on `lceda-pro` V4.1.126 (Phase 4.2.1 benchmark run; detailed local report excluded from public repo):

| Case / Variant | State | Measured Latency | Findings (`TP / FP / FN`) | Precision / Recall / F1 | Repeat Stability (3×) | Source SHA-256 Unchanged |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| `case-a-buck` / `clean` | `SUCCEEDED` | `8.16 s` | `0 / 0 / 0` | `N/A` (`0 FP`) | — | `TRUE` |
| `case-a-buck` / `mutant-01` | `SUCCEEDED` | `8.53 s` | `3 / 0 / 0` | `1.00 / 1.00 / 1.00` | — | `TRUE` |
| `case-b-mcu` / `clean` | `DEGRADED` *(1 uncovered IC `U3`)* | `12.40 s` | `0 / 0 / 0` | `N/A` (`0 FP`) | — | `TRUE` |
| `case-b-mcu` / `mutant-01` | `DEGRADED` *(1 uncovered IC `U3`)* | `12.10 – 12.44 s` | `4 / 0 / 0` | `1.00 / 1.00 / 1.00` | **`100%` (`r1 == r2 == r3`)** | `TRUE` |
| `case-c-555` / `clean` | `SUCCEEDED` | `8.91 s` | `0 / 0 / 0` | `N/A` (`0 FP`) | — | `TRUE` |
| `case-c-555` / `mutant-01` | `SUCCEEDED` | `8.91 s` | `4 / 0 / 0` | `1.00 / 1.00 / 1.00` | — | `TRUE` |

---

## 4. Multi-Model Comparison (Bare LLM vs. Deterministic Engine)

> **Empirical Go/No-Go Gate (defined prior to testing):** On 3–5 third-party external open-source boards, an LLM behind `Evidence Validator` must uncover **≥ 2 real circuit defects missed by deterministic rules** AND achieve **≥ 60% precision**.

| Engine / Model | Vendor / Protocol | Test Set | Raw / Validator Passed | Precision | External Errata Recall | F1 | Evidence Accuracy (Datasheet-Verified) | Avg Scan Latency | Avg Tokens (In / Out) | API Cost / Board | Status |
|---|---|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **OhmWatch Deterministic + 27 ICs** | Local (`lceda-pro` + TS) | 6 External Boards | `19 / 19` | **`100.0%`** | **`100.0%` (`8/8`)** | **`1.00`** | **`100.0%` (`19/19`)** | **`27.7 s`** (`10.2 – 48.6 s` ext; `8.9 – 12.8 s` built-in) | `0 / 0` | **`$0.00`** | **Verified (Production Default)** |
| `qwen-plus` (Bare LLM, Prompt v1) | Alibaba DashScope (`openai-compatible`) | 3 External Boards (`ext-01..03`) | `0 / 0` | `N/A` (`0` outputs) | `0.0%` (`0/6`) | `0.00` | `N/A` | `Pending` | `Pending` | `Pending` | **Tested — NO-GO** |
| `qwen-plus` (Bare LLM, Prompt v2) | Alibaba DashScope (`openai-compatible`) | 3 External Boards (`ext-01..03`) | `14 / 8` *(6 blocked)* | **`0.0%` (`0 TP / 8 FP`)** | **`0.0%` (`0/6`)** | **`0.00`** | **`0.0%` (`0/8` passed)** *(topology valid, datasheet limits fabricated)* | **`31.9 s`** (`23.4–38.2 s`) | `7,336 / 1,394` | `Pending` | **Tested — NO-GO** |
| `qwen-plus` (Controlled Dual-Engine via `ControlledLLMGateway`) | Alibaba DashScope (`openai-compatible`) | Batch 2 Holdout (`ext-10..12`, `90s` budget) | `ext-11`: `6 / 5` (`1` rejected, `16.7%`); `ext-10`/`12`: `90s` timeout (`0` emitted) | **`0.0%` (`0 TP / 5 FP`)** *(`HYPOTHESIS`)* | **`0.0%` (`0` blindspots)** | **`0.00`** | Baseline prior to tool `argsHint` & `citedComponents` upgrade | `152.3 s` (`ext-11`); `90.1 s` (`ext-10` TO); `174.9 s` (`ext-12` R2 TO) | `ext-11`: `7,588 / 6,837`; `ext-12` R1: `8,076 / 3,811` | `Pending` | **Tested (`v1.1.0`) — NO-GO** |
| **`deepseek-v4.1-flash`** *(Tool-Assisted Dual-Engine)* | Alibaba DashScope (`openai-compatible`) | Batch 2 Holdout (`ext-11`, `ext-12`; `ext-10` 16k TO) | `12 / 9` *(3 rejected, `25.0%`)* | **`88.9%` (`8 TP / 1 FP`)** | **`5` blindspots** (`TPS5430` `2.44V` divider, `CH340C V3`, `R6 10kΩ`, `={Value}`, `TMP_DATA` level) | `N/A` *(Holdout GT)* | **`88.9%` (`8/9`)** *(independent math & datasheet checks; `ext-12` cross-review over-flagged `6` TPs)* | `135.3 s` avg (`125.9 s` `ext-11`, `184.1 s` `ext-12`, `96.0 s` `ext-10` trunc) | `17,201 / 25,406` avg | `Pending` | **Tested (`v1.1.0`) — Strongest Blindspot Discovery** |
| **`qwen3.8-flash`** *(Tool-Assisted Dual-Engine)* | Alibaba DashScope (`openai-compatible`) | Batch 2 Holdout (`ext-10..12`, `3/3` complete) | `17 / 9` *(8 rejected, `47.1%`)* | **`44.4%` (`4 TP / 5 FP`)** | **`2` blindspots** (`ext-10` duplicate designators, `ext-11 R6 10kΩ`) | `N/A` | **`100%` tools (`11/11`)**; cross-review caught **`3/8` `ext-10` FPs (`0` TP false dismissals)** | **`145.6 s` avg** (`126.9 – 158.1 s`) | `28,250 / 13,496` avg | `Pending` | **Tested (`v1.1.0`) — Best Balanced (`3/3` Complete)** |
| **`qwen3.8-max`** *(Tool-Assisted Dual-Engine)* | Alibaba DashScope (`openai-compatible`) | Batch 2 Holdout (`ext-10..12`, `3/3` complete) | `15 / 0` *(15 rejected: `U1:VSENSE` colon syntax)* | `N/A` (`0` passed) | `0` passed *(computed `2.44V` divider, blocked on colon format)* | `N/A` | **`100%` tools (`7/7`)**; cross-review caught **`7/8` `ext-10` FPs** with near-zero TP false dismissals | **`266.8 s` avg** (`204.9 – 334.0 s`) | `27,127 / 11,963` avg | `Pending` | **Tested (`v1.1.0`) — Best Cross-Reviewer** |
| **`glm-5.4`** *(Tool-Assisted Dual-Engine)* | Alibaba DashScope (`openai-compatible`) | Batch 2 Holdout (`ext-11` complete; `ext-12/10` 180s TO) | `4 / 1` *(3 rejected, `75.0%`)* | **`100.0%` (`1 TP / 0 FP`)** | **`1` blindspot** (`ext-11 R6 10kΩ`) | `N/A` | `4/4` tools on `ext-11`; `180s` thinking timeout on `64/304`-part boards | `241.9 s` avg (`365.7 s` `ext-11`, `180 s` TO) | `4,952 / 10,898` (`ext-11`) | `Pending` | **Tested (`v1.1.0`) — Accurate on Small Boards, Latency-Bound** |
| `deepseek-flash` / `deepseek-chat` / `deepseek-reasoner` | DeepSeek (`openai-compatible`) | External + Built-In | `BLOCKED` *(no `DEEPSEEK_API_KEY`)* | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | **BLOCKED (No Key)** |
| `gemini-2.5-flash` / `gemini-2.5-pro` | Google (`gemini`) | External + Built-In | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | **Pending** |
| `claude-3-5-sonnet` / `claude-sonnet-4` | Anthropic (`anthropic`) | External + Built-In | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | **Pending** |
| `gpt-4.1` / `o3-mini` | OpenAI (`openai-compatible`) | External + Built-In | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | **Pending** |
| Local `ollama` models | Local (`openai-compatible`) | External + Built-In | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `$0.00` (Local) | **Pending** |

### Why Bare LLM Scored `0.0%` Precision (`0 TP / 8 FP`)

Full per-item manual datasheet verification is documented in [`benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md`](../benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md):
- The independent **Evidence Validator** successfully verified that cited designators and nets existed on the board (blocking 6 invalid/malformed candidates),
- However, without real PDF datasheet text in context, the bare LLM repeatedly **fabricated electrical thresholds** (e.g., claiming `XC6206` requires `≥10µF` when the datasheet specifies `≥1µF`, claiming `SL2.1A` requires `≥22µF` when reference design uses `10µF`, or giving dangerous advice to remove `BQ25622` `TS_BIAS` divider resistors).
- This empirical finding directly shaped OhmWatch's architecture: **keep bare LLM review OFF by default**, invest in deterministic rules + 27 verified IC profiles, and confine AI to **PDF-grounded datasheet rule compilation** (`datasheet gaps` / `validate --strict-quotes` / `approve`) and **board policy authoring**.

---

## 5. Self-Authored End-to-End Dogfooding (Excluded from External Scores)

| Project | Rev 1.0 Native ERC / PCB DRC | Rev 1.0 OhmWatch (`.eprj3` &amp; `.epro2`) | Rev 2.0 OhmWatch (`.eprj3` &amp; `.epro2`) | Source SHA-256 Unchanged |
|---|---|---|---|:---:|
| [`showcase/stm32f103-minidev`](../showcase/stm32f103-minidev) | SCH `PASS` / PCB `20` violations | **9 real defects** (`2C / 5H / 2M / 0 FP`) | **`0` findings** (`0` PCB DRC) | `TRUE` |

---

## 6. Runtime and Cache Benchmark (2026-12-13, Windows)

Measured on the real `showcase/stm32f103-minidev/rev2` `.eprj3` project with `--mode quick`; no DRC stage was skipped on a cold scan. Both paths produced the same result signature (`3` findings, `33` components, `25` nets).

| Execution path | Forced cold collection | Warm cache hit | Speedup |
|---|---:|---:|---:|
| Separate CLI processes (`node src/index.ts scan`) | `12,867.49 ms` | `430.89 ms` | `29.9×` |
| Long-lived process (`executeScan`, new `WorkflowStore` per call) | `11,396.87 ms` | `44.34 ms` | `257.0×` |
| Same long-lived process, subsequent cache hit | — | `32.27 ms` | `353.2×` vs cold |

**Interpretation:** the `100×` target is exceeded on the persistent-process scan path. A one-shot CLI still pays Node startup and module initialization, so its measured end-to-end speedup is approximately `30×`; do not present the in-process `257×` number as a one-shot CLI result.

The cache is a snapshot cache, not a findings cache: deterministic rules execute again on each scan. A hit requires the exact project path and SHA-256, collector schema version (`2`), and LCEDA binary metadata fingerprint. The process-wide lookup index is bounded to 4,096 entries, scoped by state directory, and every index hit re-reads and validates the referenced scan record from disk. The LCEDA fingerprint uses canonical path, size, mtime, and ctime; it is a best-effort metadata identity, not a cryptographic content digest. Collector schema changes invalidate older snapshots.

The cold-path probe also exposed native EDA wait costs: project UUID polling, the subsequent `waitForReady`, schematic/PCB document opening, and component extraction dominate wall time. The prelude no longer opens a schematic page that the collector immediately opens again. Independent PCB readers now run concurrently; their real-board result counts matched the sequential probe. A false readiness result, missing document tab, non-array critical read, or incomplete ratline page now fails closed rather than being treated as an empty successful read.

Verification on this worktree: `npm test` **602/602**; root and UI TypeScript checks pass; UI production build passes; CLI `--help` smoke test exits successfully. The historical-regression property suite passes **43/43** cases, with generated trials across path, parser, cache, approval, verification, CLI, and EDA-collector invariants.

## 7. How to Reproduce Locally

```bash
# 1. Verify environment & offline test suite
npm run doctor
npm test

# 2. Reproduce built-in deterministic cases
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 3. Reproduce STM32F103 MiniDev .epro2 read-only direct scan
node src/index.ts scan --project showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2
node src/index.ts scan --project showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2

# 4. Multi-model benchmark runner status:
# Legacy direct-HTTP `npm run bench` is currently gated (`LEGACY_LLM_PATH_DISABLED`)
# so all future LLM calls route exclusively through `ControlledLLMGateway`.
```
