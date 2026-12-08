# OhmWatch Hardware Audit Benchmark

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
| `deepseek-chat` / `deepseek-reasoner` | DeepSeek (`openai-compatible`) | External + Built-In | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | `Pending` | **Pending** |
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

## 6. How to Reproduce Locally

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
