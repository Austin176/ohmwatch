<p align="center">
  <a href="https://github.com/Austin176/ohmwatch">
    <img src="docs/assets/ohmwatch-hero-banner.svg" alt="OHMWATCH — AI Hardware Design Auditor" width="100%" />
  </a>
</p>

<p align="center">
  <img src="docs/assets/ohmwatch-logo.svg" width="64" alt="OhmWatch Logo" />
</p>

<h1 align="center">OhmWatch</h1>

<p align="center">
  <strong>Evidence-based, safety-first hardware design auditor for EasyEDA Pro (嘉立创 EDA 专业版) — catching fatal electrical, cross-datasheet, and DFM bugs that native ERC marks <code>PASS</code> and bare LLMs miss or hallucinate.</strong>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <img src="https://img.shields.io/badge/version-v0.6.1%20(v0.7.0--dev)-0EA5E9?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(Zero%20Deps)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <img src="https://img.shields.io/badge/EasyEDA%20Pro-V4.1.70%2B%20CLI-2563EB?style=flat-square" alt="EasyEDA Pro V4.1.70+" />
  <a href="docs/BENCHMARK.md"><img src="https://img.shields.io/badge/External%206--Board%20Precision-100%25%20(19%2F19)-10B981?style=flat-square" alt="External Precision 100%" /></a>
  <a href="docs/BENCHMARK.md"><img src="https://img.shields.io/badge/External%20Errata%20Recall-100%25%20(8%2F8)-059669?style=flat-square" alt="External Recall 100%" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#real-product-showcase"><b>Product Showcase</b></a> ·
  <a href="#ohmwatch-vs-native-ercdrc--bare-llms"><b>Why OhmWatch</b></a> ·
  <a href="#supported-chips--audit-rules"><b>27 ICs &amp; Rules</b></a> ·
  <a href="#real-benchmark-results"><b>Benchmarks</b></a> ·
  <a href="#installation--quick-start"><b>Quick Start</b></a> ·
  <a href="#controlled-safe-repair-mechanism"><b>Safe Repair</b></a> ·
  <a href="docs/BENCHMARK.md"><b>BENCHMARK.md</b></a> ·
  <a href="docs/ROADMAP.md"><b>Roadmap</b></a>
</p>

---

## Real Product Showcase

### 1. Real CLI Audit, Datasheet Grounding & Safe Repair Loop

![OhmWatch Real Audit and Controlled Safe Repair Showcase](docs/assets/ohmwatch-showcase-loop.svg)

> Every command, finding, pin reference, datasheet section, and workflow step shown above is captured directly from real `lceda-pro` headless runs against [`examples/case2-mcu-board`](examples/case2-mcu-board) and [`showcase/stm32f103-minidev`](showcase/stm32f103-minidev). *(An animated terminal `.gif` recording is pending — see the release checklist.)*

### 2. End-to-End Real Board Dogfooding: STM32F103 MiniDev (`Rev 1.0 → Rev 2.0`)

To verify the full `design → export .epro2 → OhmWatch audit → fix → clean re-scan` loop, we built a `55 mm × 36 mm` 2-layer STM32F103C8T6 board in EasyEDA Pro V4.1.126 *(self-authored dogfooding showcase — excluded from the independent 6-board external benchmark below)*.

- **Rev 1.0** passed EasyEDA Pro's native schematic ERC (`PASS`), yet OhmWatch deterministically flagged all **9 real hardware defects (`2 Critical / 5 High / 2 Medium / 0 FP`)** identically in both `.eprj3` and `.epro2` modes: `5V CH340C ↔ 3.3V STM32` UART cross-voltage conflict, `LED1` missing series resistor, `AMS1117` insufficient input capacitance (`200nF < 1µF`), floating `CH340C.V3` & `STM32.BOOT0`, missing `I2C` pull-ups, and 20 PCB DRC violations.
- **Rev 2.0** fixed every reported issue and passed both `.eprj3` and `.epro2` re-scans with **`0` findings and `0` PCB DRC violations**, while keeping source `.epro2` SHA-256 hashes 100% unchanged.

| Real Capture | Rev 1.0 (Before Audit — Native ERC `PASS`) | Rev 2.0 (After Audit Fixes — `0` Findings) |
|---|---|---|
| **Schematic Export** | <img src="showcase/stm32f103-minidev/images/01_rev1_schematic.png" width="380" alt="STM32F103 MiniDev Rev 1.0 Schematic" /> | <img src="showcase/stm32f103-minidev/images/05_rev2_schematic.png" width="380" alt="STM32F103 MiniDev Rev 2.0 Schematic" /> |
| **PCB 2D Render** | <img src="showcase/stm32f103-minidev/images/03_rev1_pcb_2d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 2D" /> | <img src="showcase/stm32f103-minidev/images/06_rev2_pcb_2d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 2D" /> |
| **PCB 3D Render** | <img src="showcase/stm32f103-minidev/images/04_rev1_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 3D" /> | <img src="showcase/stm32f103-minidev/images/07_rev2_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 3D" /> |
| **Native ERC / PCB DRC** | SCH `PASS` / PCB **20 violations** | SCH `PASS` / PCB **`0` violations** |
| **OhmWatch Dual-Mode Scan** | **9 real defects (`2C / 5H / 2M / 0 FP`)** | **`0` findings (`.eprj3` &amp; `.epro2` clean)** |

Full walkthrough and raw reports: [DESIGN_AND_AUDIT_WALKTHROUGH.md](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [Rev 1 Report](showcase/stm32f103-minidev/reports/rev1_eprj3_scan.md) · [Rev 2 Clean Report](showcase/stm32f103-minidev/reports/rev2_eprj3_scan.md).

---

## Core Capabilities

- **Zero-Mutation Read-Only Ingestion (`.epro` / `.epro2` / `.eprj3`)**: Stages projects in an isolated temporary workspace guarded by `PathGuard` (symlink/junction escape rejection, allowed-root enforcement, `32 MiB` archive cap) and verifies **before/after SHA-256 equality** on the user's source project.
- **Dual-Layer Deterministic Audit Engine**: Combines **Layer 1** electrical safety, protocol, derating, and JLCPCB DFM/DRC rules with **Layer 1.5** cross-datasheet constraints for **27 verified IC families** — citing exact component designators, pin numbers, nets, and manufacturer datasheet sections.
- **Board-Type Policy & Disclosed Waivers (`ohmwatch.policy.json`)**: Ships 5 built-in presets (`mcu-mainboard`, `sensor-breakout`, `power-industrial`, `compact-fc`, `hand-solder-proto`) with `policy init` auto-profiling and `policy validate`. Fatal board-burning rules can never be globally disabled; scoped per-device/per-net `waivers` require an explicit `reason` and are always disclosed in reports.
- **Three Grounded AI Roles (Zero Hallucination Contamination)**:
  1. **External AI Agent Tool (`SKILL.md` / Read-Only Stdio MCP)**: Let Claude Code, Codex, Cursor, or Antigravity run deterministic hardware audits and generate frozen fix plans without memorizing CLI flags.
  2. **Datasheet Rule Compiler (`datasheet gaps` / `validate --strict-quotes` / `approve`)**: Detects uncovered active ICs on your board, lets an AI read the **official manufacturer PDF** to emit a `datasheets/<chip>.json` draft with `sectionRef` + verbatim `sourceQuote`, dry-runs it against real board pins, and locks it with human-approved PDF SHA-256 hashing.
  3. **Board Policy Strategist**: Translates user design intent (e.g., sensor breakout without on-board I2C pull-ups, 24V industrial `2.0x` capacitor derating) into a validated `ohmwatch.policy.json`.
  *(Bare LLM schematic review is **OFF by default** after our empirical external benchmark measured `0.0%` precision.)*
- **Controlled Tier-1 Schematic Repair Loop (`plan → approve → apply → verify`)**: Supports 4 provably safe non-destructive schematic repairs via EasyEDA Pro's official `SCH_Source*` CLI API, guarded by real-TTY human approval, isolated-copy execution, and allowlisted topology-diff verification.
- **Transparent Coverage Blindspot Disclosure**: Never fakes green checkmarks — unnamed voltage rails (e.g., `VDD`, `VBAT`) or netlist-unavailable states emit explicit informational coverage notices.

---

## OhmWatch vs. Native ERC/DRC & Bare LLMs

> **In one sentence:** Native ERC/DRC checks whether wires are *drawn and spaced* legally; OhmWatch checks whether a *legally wired* circuit will burn silicon, brown out, oscillate, or fail to boot per manufacturer datasheets — without the hallucination rate of bare LLMs.

| Real Hardware Defect (All Observed on Real Boards) | EasyEDA Native ERC / DRC | Bare LLM (`qwen-plus` Empirical Test) | **OhmWatch (Deterministic + 27-IC Engine)** |
|---|:---:|:---:|---|
| **5V CH340 ↔ 3.3V STM32 direct UART connection** | `PASS` | Unreliable | **`[CRITICAL]` Caught** with net, rails &amp; ΔV=1.7V |
| **Reversed Buck freewheeling diode** (`TPS5450 D2: A→PH, K→GND`) | `PASS` | Missed | **`[CRITICAL]` Caught** before power-on short |
| **Internal IC LDO powering external IC** (`BQ25622.REGN → XC6206`) | `PASS` | Missed (`0/3` on MPPT board + `5 FP`) | **`[HIGH]` Caught** across 5 IC families |
| **Buffered DAC capacitive overload / Core VREG tantalum cap** | `PASS` | Missed + invented fake specs | **`[HIGH/MED]` Caught** (`1nF > 100pF`, high-ESR `C16`) |
| **LDO input cap deficit / thermal ΔT / cap voltage derating** | `PASS` | Frequently fabricates µF / V limits | **`[CRITICAL/HIGH/MED]` Caught** with datasheet link |
| **Missing LED resistor / I2C pull-up / floating `BOOT0`/`V3`/`ILIM`** | `PASS` | Inconsistent | **`[HIGH/MED]` Caught** + formula &amp; Tier-1 safe fix |
| **Native SCH ERC / PCB DRC + JLCPCB Basic Part cost hints** | Manual desktop clicks | Cannot inspect real PCB geometry | **Aggregated headlessly** via `lceda-pro` + SHA-256 read-only |
| **External 6-Board Precision / Errata Recall** | Geometry only | **`0.0%` (`0 TP / 8 FP`)** | **`100.0%` (`19 TP / 0 FP`) &amp; `100.0%` (`8 / 8`)** |

---

## Core Workflow

![OhmWatch Core Workflow and External Benchmark Proof](docs/assets/ohmwatch-workflow-en.svg)

---

## Supported Chips & Audit Rules

### Built-In Verified Datasheet Profiles (27 ICs in [`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts))

| Category | Verified Built-In ICs (27 Profiles) | Key Datasheet Constraints Checked |
|---|---|---|
| **MCUs &amp; DSPs (7)** | `STM32F103`, `STM32F4` (`F405/407/411/415/417/427/429/446`), `ESP32-S3`, `ESP32-C3`, `RP2040`, `TMS320F280039C` (`F280037C/39C`), `ATtiny1616` (`1614/1617/3216/814`) | Operating/AbsMax rails, `BOOT0`/`EN`/`CHIP_PU`/`RUN` pull/float checks, `VCAP`/`VDD`/`VREG_VOUT` low-ESR ceramic requirement, DAC max capacitive load (`50pF`/`100pF`), QFN `EP→GND` |
| **LDOs &amp; Voltage References (7)** | `AMS1117-3.3`, `AMS1117-5.0`, `XC6206P33`, `TLV75733P`, `ME6211C33`, `SC662K-3.3`, `REF2033` | Min/max `VIN`, dropout undervoltage, thermal dissipation estimate (`RθJA`, ΔV), minimum input capacitance (`≥1µF`), `EN`/`CE` float |
| **DC-DC &amp; Battery Chargers (4)** | `TP4056`, `BQ25620/BQ25622`, `TPS5450` (`5430/5431/5451/54331/54360`), `MT3608` | `PROG` / `ILIM` / `TS` / `EN` open or wrong-net, `REGN` forbidden external IC load, PowerPAD `EP→GND`, Buck diode orientation |
| **USB Bridges, Hubs &amp; Interfaces (5)** | `CH340` (`C/G/N/T/E/B`), `CP2102/CP2102N`, `FT232R` (`RL/RQ`), `SL2.1A`, `MAX3232` | Discrete 3.3V/5V supply rails, `CH340.V3` &amp; `SL2.1A.VDD33/18` decoupling &amp; no-external-load, `RSTb` tied-GND, QFN `EP→GND` |
| **Sensors, Memory &amp; Timers (4)** | `MPU-6050/6500/9250`, `BMP280/BME280`, `W25Q16–256`, `NE555/LM555/TLC555` | `REGOUT` decoupling &amp; no-external-load, strict 3.3V/3.45V rails, `NE555.RESET` float or tied-GND |

> **Need a chip not in the 27 built-in profiles?** Run `node src/index.ts datasheet gaps --project <path>` to list uncovered active ICs, compile a grounded `datasheets/<chip>.json` from the official PDF, validate with `datasheet validate --strict-quotes`, and approve with `datasheet approve`.

### Deterministic Audit Rule Families (Layer 1 + Layer 1.5)

| Layer | Rule IDs | What It Checks |
|---|---|---|
| **Power &amp; Voltage Safety** | `ELEC-POWER-VOLTAGE-RANGE`, `ELEC-CROSS-VOLTAGE-DOMAIN`, `ELEC-POWER-RAIL-SHORT-RESISTOR`, `ELEC-IC-UNCONNECTED-POWER`, `ELEC-EP-CONNECTION-REVIEW`, `ELEC-POWER-COVERAGE-NOTICE` | Operating range &amp; Absolute Maximum violations (continuous, discrete rails, max-only), cross-voltage-domain IO conflicts, milliohm rail shorts, floating IC power/EP pins, transparent unnamed-rail coverage disclosure |
| **Passive &amp; Polarity Safety** | `DERATE-CAP-VOLTAGE`, `DERATE-CAP-UNKNOWN-POTENTIAL`, `ELEC-CAP-POLARITY-REVERSED`, `ELEC-DIODE-POLARITY-REVERSED`, `ELEC-LED-CURRENT-LIMIT`, `ELEC-PASSIVE-SINGLE-ENDED-OPEN`, `ELEC-ISOLATED-COMPONENT` | Differential capacitor voltage derating (default `1.5x`, configurable `2.0x` via policy), polarized cap &amp; Buck/protection diode reversal, LED missing series resistor, single-ended floating passives, unconnected BOM parts |
| **Protocol Integrity** | `PROTO-USBC-CC-PULLDOWN`, `PROTO-I2C-MISSING-PULLUP` | USB-C Sink independent `5.1kΩ` CC1/CC2 pull-downs (skipped if USB-PD controller detected), I2C `SDA/SCL` pull-ups to valid I/O rail |
| **Cross-Datasheet &amp; Thermal** | `DS-INTERNAL-LDO-EXTERNAL-LOAD`, `DS-PIN-CAP-LOAD-EXCEEDED`, `DS-VREG-CAP-DIELECTRIC-ESR`, `DS-LDO-INPUT-CAP-INSUFFICIENT`, `DS-LDO-DROPOUT-UNDERVOLT`, `DS-LDO-THERMAL-DISSIPATION`, `DS-EP-WRONG-NET`, plus chip-specific `DS-*` pin rules | Cross-family datasheet checks (`REGN`/`V3`/`VCAP`/`VDD33`/`REGOUT` external load, DAC pF overload, VREG high-ESR cap, LDO `Cin` &amp; thermal rise) |
| **Native ERC / PCB DRC &amp; DFM** | `ELEC-SCH-DRC-ERROR`, `DFM-PCB-DRC-VIOLATION`, `DFM-UNANNOTATED-DESIGNATOR`, `DFM-JLCPCB-SMT-EXTENDED` | Aggregates EasyEDA Pro native SCH ERC, PCB DRC `(x,y) mil` coordinates, `.esch2` unannotated `?` parts, and JLCPCB SMT Extended-to-Basic cost-saving hints |

---

## Real Benchmark Results

All external benchmark boards are **third-party GitHub open-source designs** (not authored by the OhmWatch team) spanning power, USB Hub, C2000 DSP, robotics, flight controller, and boost adapter designs (`288` components / `240` nets total).

### External 6-Board Benchmark Summary (`P2-3` Current State)

| Metric | P1 Baseline | Bare LLM (`qwen-plus`, 3 ext boards) | **OhmWatch Deterministic + 27-IC Engine (6 ext boards)** |
|---|:---:|:---:|:---:|
| **Actionable Precision** | `28.6%` (`2 TP / 5 FP`) | **`0.0%` (`0 TP / 8 FP`)** | **`100.0%` (`19 TP / 0 FP`)** |
| **Independent Errata Recall** | `0.0%` (`0 / 6`) | **`0.0%` (`0 / 6`)** | **`100.0%` (`8 / 8`)** |
| **F1 Score (External Errata)** | `0.00` | `0.00` | **`1.00`** |
| **Clean Baseline False Positives** | `4 FP` | `3 FP` (`ext-02`) | **`0 FP`** (`ext-02` &amp; `ext-06`) |
| **API Cost** | `$0` | Pending exact billing log | **`$0` (100% local offline)** |

### Built-In `.eprj3` Benchmark Cases (Live Verified on `lceda-pro` V4.1.126)

| Case | Board Scenario | Measured Headless Scan Time | Findings (Verified) | Source SHA-256 Unchanged |
|---|---|:---:|---|:---:|
| [`examples/case1-555-charger`](examples/case1-555-charger) | USB-C + TP4056 + NE555 | `8.95 s` | `7` (`1C / 5H / 1M / 0L`) | `100%` |
| [`examples/case2-mcu-board`](examples/case2-mcu-board) | STM32F103 + CH340C + AT24C256 | `12.76 s` | `7` (`2C / 2H / 3M / 0L`) + `1` uncovered IC | `100%` |
| [`examples/case3-buck-power`](examples/case3-buck-power) | 12V→3.3V AMS1117 + real PCB DRC | `9.65 s` | `5` (`2C / 1H / 1M / 1L`, 6 PCB DRC) | `100%` |

See the complete metrics table, per-board Ground Truth, Precision/Recall/F1, Evidence Accuracy, latency, API cost, and multi-model status (`Pending` where untested) in **[docs/BENCHMARK.md](docs/BENCHMARK.md)**.

---

## Installation & Quick Start

OhmWatch runs natively on **Node.js >= 22.18** with **zero third-party runtime dependencies** — no `npm install` or build step is required to run the CLI, offline tests, or MCP server.

### Step 1: Environment Setup

- **Node.js `>= 22.18.0`** (Node 22 / 24 / 26 — native TypeScript execution).
- **EasyEDA Pro (`lceda-pro`) `V4.1.70+`** (required only for live `.eprj3` / `.epro2` project scans; offline tests work without EasyEDA installed).

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch

# Verify Node.js and EasyEDA Pro CLI binary detection
npm run doctor

# Run offline test suite & TypeScript check (no EasyEDA required)
npm test
npm run typecheck
```

### Step 2: Environment & Optional API Configuration

Default deterministic scans are **100% local and offline** (no API key needed). Configure optional environment variables only if needed:

```powershell
# Optional: custom EasyEDA Pro binary path (auto-detected if omitted)
$env:LCEDA_PRO_BIN = "E:\lceda-pro\lceda-pro.exe"

# Optional: allow scanning projects outside the current working directory (PathGuard whitelist)
$env:OHMWATCH_ALLOWED_ROOTS = "D:\PCB_Projects"

# Optional: experimental LLM gateway only (bare LLM audit is OFF by default)
# Copy models.example.json and export provider keys such as DEEPSEEK_API_KEY / DASHSCOPE_API_KEY / GEMINI_API_KEY
```

### Step 3: Pick a Built-In Test Project (or Export Your Own `.epro2`)

- **Built-in `.eprj3` fixtures**: `examples/case1-555-charger`, `examples/case2-mcu-board`, `examples/case3-buck-power`
- **Built-in `.epro2` showcase**: `showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2`
- **Your own board**: In EasyEDA Pro, export as `.epro2` (single file, `<= 32 MiB`) or `.eprj3` folder.

### Step 4: Start a Read-Only Audit Scan

```bash
# Scan built-in test projects
npm run scan:case1
npm run scan:case2
npm run scan:case3

# Scan your own .epro2 archive or .eprj3 folder and export Markdown + JSON reports
node src/index.ts scan --project ./my_board.epro2 --out-md report.md --out report.json

# Optional: profile your board and apply a board-type preset
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts scan --project ./my_board.epro2 --policy ./ohmwatch.policy.json --out-md report.md
```

### Step 5: Read the Audit Report (and Optional Datasheet Gap Check)

Open `report.md` (or stdout) to inspect:
1. **Risk Summary**: counts by `CRITICAL / HIGH / MEDIUM / LOW` + native SCH ERC / PCB DRC status.
2. **Evidence-Anchored Findings**: exact `Devices`, `Nets/Pins`, `Evidence` (with datasheet section & formula), `Datasheet Link`, and `Suggestion`.
3. **Coverage Notices & Uncovered Active ICs**: if your board uses an IC outside the 27 built-in profiles, run:

```bash
node src/index.ts datasheet gaps --project ./my_board.epro2
```

---

## Real Run Example

### 1. Real CLI Output (`npm run scan:case2`)

```text
[OhmWatch] Loading .eprj3 project (read-only staged headless mode): E:\antigravity\ohmwatch\examples\case2-mcu-board

[OhmWatch] Project: case2-mcu-board | Mode: eprj3-readonly-stage | Source: jlceda_netlist_v2 | Components: 4 | Nets: 6
[OhmWatch] Native DRC: SCH=PASS (items=2) | PCB=empty (violations=0) | FormatProblems=0
[OhmWatch] Summary: total=7 (det=7, ai=0 | critical=2, high=2, medium=3, low=0)

  [CRITICAL] ELEC-POWER-VOLTAGE-RANGE (electrical) - Supply exceeds Absolute Maximum Rating
    Devices: U1
    Nets/Pins: 5V
    Evidence: [ST STM32F103x8 Datasheet §5.2 Absolute Maximum Ratings (VDD-VSS 4.0V)]
              U1 abs-max is 4V, but power pin VDDA is connected to 5V (5V).

  [CRITICAL] ELEC-CROSS-VOLTAGE-DOMAIN (electrical) - Cross-voltage-domain IC signal direct connection
    Devices: U1, U2
    Nets/Pins: UART_5V_TX
    Evidence: Signal net UART_5V_TX directly connects U1(3.3V) and U2(5V) (min ΔV = 1.7V).

  [HIGH] DS-STM32-BOOT0-FLOAT (electrical) - STM32 BOOT0 floating
    Devices: U1 | Nets/Pins: U1.BOOT0(#44) | Ref: ST AN2586 §4.1

  [HIGH] DS-CH340-V3-DECOUPLE (electrical) - CH340 V3 floating in 5V mode
    Devices: U2 | Nets/Pins: U2.V3(#4) | Ref: WCH CH340 §5

  [MEDIUM] PROTO-I2C-MISSING-PULLUP (protocol) - I2C_SCL / I2C_SDA missing pull-up (U1, U3)
  [MEDIUM] DFM-UNANNOTATED-DESIGNATOR (dfm) - 1 unannotated part: ?[CL05B104KO5NNNC]

[OhmWatch] Uncovered Active ICs (1, not in 27 builtin or approved datasheets):
  - U3 (AT24C256C-SSHL-T, 8 pins) -> datasheets/at24c256c-sshl-t.json
```

### 2. Using OhmWatch via Agent Skill or Standard Stdio MCP

Start the read-only/plan-only stdio MCP server (`npm run mcp`) or load [SKILL.md](SKILL.md) in Claude Code, Codex, Cursor, or Antigravity:

```text
Audit ./my_board.epro2 with OhmWatch in read-only mode. Do not modify my source files.
Prioritize cross-voltage-domain conflicts, reversed diodes/capacitors, LDO input capacitance & thermal rise,
internal LDO pin misuse, floating strap pins, and PCB DRC violations, with datasheet section citations.
```

---

## Controlled Safe Repair Mechanism

OhmWatch enforces a **strictly gated, non-destructive Tier-1 schematic repair loop** built on EasyEDA Pro's official `SCH_Source*` CLI API and `waitForPersistReady` persistence barrier. Legacy unapproved `ohmwatch fix` and MCP `ohmwatch_fix` are permanently disabled (`MIGRATION_REQUIRED`).

```bash
# 1. Generate a frozen deterministic FixPlan (auto-sniffs 0402/0603/0805 packages & LCSC Basic C-numbers)
node src/index.ts plan --project examples/case2-mcu-board [--kinds assign_designator,attach_pin_passive] [--exclude op_2] [--pkg 0603]

# 2. Interactive human confirmation in a real TTY (atomic single-use HMAC lock; no -y bypass; never exposed in MCP)
node src/index.ts approve --plan <PLAN_ID>

# 3. Execute ONLY inside an isolated copy via official SCH_Source* CLI; optionally export fixed .epro2 & HD PNG
node src/index.ts apply --plan <PLAN_ID> --export-epro2 --export-png

# 4. Run independent second-pass verification with allowlisted topology diff
node src/index.ts verify --run <RUN_ID>
```

| Safety Control | Enforcement Guarantee |
|---|---|
| **Allowed Tier-1 Operations (4 only)** | `assign_designator` (multi-sheet `?` numbering), `ground_exposed_pad` (verified datasheet `EP→GND` only), `attach_pin_passive` (`STM32 BOOT0` 10kΩ, `CH340(5V) V3` 100nF, `Type-C CC1/CC2` 5.1kΩ), `add_i2c_pullup` (only on confirmed single valid rail `<=5.5V`, `4.7kΩ`/`2.2kΩ`) |
| **Source Protection** | Never writes in-place (`--in-place` removed); before/after **SHA-256 integrity verification** on source project |
| **Placement &amp; Package Sniffing** | Auto-sniffs dominant `0402`/`0603`/`0805` package with verified LCSC Basic C-numbers; routes outward cleanly or parks passives in a safe-zone array near dense pins |
| **Topology Diff &amp; PCB Guard** | `verify` asserts 100% of non-target pins remain unchanged, 0 new electrical regressions, 0 format errors; never edits existing PCB layout and emits `pcbSyncRequired` reminder |
| **Why Wire-Breaking / PCB Edits Stay Advice-Only** | EasyEDA Pro extension APIs do not provide programmatic undo; wire-cutting, level shifting, or pushing high-speed traces risks silent board destruction, so those remain structured advice |

---

## Technical Architecture

```text
  .epro / .epro2 / .eprj3 (User Source Project · SHA-256 Read-Only Lock)
            │
            ▼  PathGuard (Allowed Roots · No Symlinks/Junctions · 32 MiB Archive Cap)
  ┌─────────────────────────────────────────────────────────────────────────────┐
  │  Isolated Headless Collector (src/collector/ + src/cli/lceda.ts)            │
  │  lceda-pro CLI → JLCEDA v2 Netlist · Multi-Sheet Parts · Native ERC / DRC   │
  └─────────────────────────────────────────────────────────────────────────────┘
            │
            ▼
  ┌─────────────────────────────────────────┐   ┌───────────────────────────────┐
  │  Deterministic Core                     │   │  Board Policy & Waivers       │
  │  • Layer 1: src/analyzer/ (6 modules)   │◄──┤  src/policy/boardPolicy.ts    │
  │  • Layer 1.5: src/datasheet/ (27 ICs +  │   │  (5 presets · hard safety     │
  │    approved project datasheets/*.json)  │   │   floor · disclosed waivers)  │
  └────────────────────┬────────────────────┘   └───────────────────────────────┘
                       │
                       ▼
  ┌─────────────────────────────────────────────────────────────────────────────┐
  │  Interfaces & Guarded Subsystems                                            │
  │  • CLI (src/index.ts) · Markdown/JSON Reports (src/report/markdown.ts)      │
  │  • Bounded Read-Only Agent (src/agent/) · Stdio MCP Server (src/mcp/)       │
  │    MCP exposes read/plan/verify tools ONLY (never approve or apply)         │
  │  • Controlled Tier-1 Fixer (src/fixer/ + src/application/ + src/security/)  │
  │    plan → real-TTY HMAC approve → isolated SCH_Source* apply → verify       │
  │  • Experimental LLM Gateway (src/llm/ + src/evidence/ — OFF by default)     │
  │    SSRF-guarded ControlledLLMGateway → Independent Evidence Validator       │
  └─────────────────────────────────────────────────────────────────────────────┘
```

**Exposed Stdio MCP Tools (`src/agent/toolRegistry.ts`)**: `ohmwatch_doctor`, `ohmwatch_scan`, `ohmwatch_explain`, `ohmwatch_plan_fix`, `ohmwatch_get_plan`, `ohmwatch_verify`, `ohmwatch_validate_findings`, `ohmwatch_report` *(strictly read-only / plan-only — `approve`, `apply`, and `shell` are never exposed)*.

---

## Current Limitations

- **EDA &amp; Format Scope**: Currently targets **EasyEDA Pro (`lceda-pro` V4.1.70+)** only (`.eprj3` directories and `.epro`/`.epro2` single-file archives `<= 32 MiB`). `agent` and `plan`/`apply`/`verify` accept `.eprj3` directories (with `--export-epro2` output support). KiCad / Altium adapters are not yet implemented.
- **Repair Scope**: Only 4 non-destructive Tier-1 schematic operations are auto-fixable; existing PCB layouts are never modified automatically. Wire-breaking fixes, cross-voltage level shifting, thermal redesigns, and PCB DRC routing remain structured human advice.
- **Coverage Blindspots**: Power nets without parseable numeric voltages (e.g., `VDD`, `VBAT`) or projects that fall back to `canvas_fallback` cannot be checked for numeric voltage limits and are explicitly reported as informational coverage notices.
- **Bare LLM Audit (`NO-GO`)**: Without grounded datasheet text retrieval, bare LLM review scored `0.0%` precision (`0/8`) on external boards and remains OFF by default.
- **Threat Model Boundary**: Default scans run 100% offline. `PathGuard`, HMAC approval locks, and state-directory ACL hardening operate under the current OS user boundary and do not defend against in-process arbitrary code execution or local administrator tampering (see [SECURITY.md](SECURITY.md)).

---

## Roadmap

| Horizon | Focus | Status |
|---|---|:---:|
| **Current (`v0.6.1 → v0.7.0`)** | 27 built-in ICs, 6-board external `100%` precision / `100%` recall, `.epro2` direct scan, Board Policy layer, AI PDF→JSON datasheet compiler, Tier-1 `plan → approve → apply → verify` loop | **Implemented on `feat/v0.7.0-agent-core` (pending merge &amp; v0.7.0 release)** |
| **Next (`v0.7.x`)** | Modularize `src/datasheet/specs.ts`, expand blind external benchmark to new domains (CAN bus, H-bridge motor drivers, multi-rail SMPS), community datasheet packs &amp; early-adopter trials | **Planned** |
| **Mid-Term (`v0.8.x`)** | Grounded Datasheet-RAG re-evaluation (subject to strict `≥60%` external precision Go/No-Go gate), interactive terminal `.gif` &amp; CI GitHub Action packaging | **Planned** |
| **Long-Term (`v0.9+`)** | Additional EDA adapters (e.g., KiCad) only after real-board benchmark parity | **Exploring** |

See the full milestone breakdown in **[docs/ROADMAP.md](docs/ROADMAP.md)** and detailed version history in **[CHANGELOG.md](CHANGELOG.md)**.

---

## Contributing

Contributions are welcome — especially **verified IC datasheet profiles** (backed by official manufacturer PDFs), **external open-source benchmark boards**, **false-positive regression tests**, and **deterministic analyzer rules**.

- Read **[CONTRIBUTING.md](CONTRIBUTING.md)** for setup, testing, and PR guidelines.
- Follow our **[Code of Conduct](CODE_OF_CONDUCT.md)**.
- Report security issues privately via **[SECURITY.md](SECURITY.md)**.
- Use our [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) and [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) templates.

---

## License & Dual Licensing

Starting from **`v0.7.0`**, OhmWatch uses a **Dual-Licensing** model:

- **Community Edition (`AGPL-3.0-only`)**: Released under the **[GNU Affero General Public License v3.0](LICENSE)** (`AGPL-3.0-only`). Commercial organizations are welcome to use the Community Edition in commercial environments provided they comply with all `AGPL-3.0-only` terms (including source disclosure obligations).
- **Commercial License**: Organizations requiring closed-source integration, proprietary distribution, or hosted/internal deployment without `AGPL-3.0-only` source-disclosure obligations may obtain an independent commercial license from the copyright holder. The scope and terms of commercial licensing are governed solely by a mutually signed written agreement — see **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**.
- **Prior Releases (`<= v0.6.1`)**: Releases `v0.6.1` and earlier remain licensed under the **MIT License** (preserved in Git history/tags) and are not retroactively revoked.
- **Third-Party Notices**: See **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**.
- **Quick Links**: [License (`AGPL-3.0-only`)](LICENSE) · [Commercial Licensing](COMMERCIAL-LICENSING.md) · [Licensing FAQ](docs/legal/LICENSING_FAQ.md) · [Contributing](CONTRIBUTING.md) / [CLA Draft (Pending Legal Review)](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
