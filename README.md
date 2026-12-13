<p align="center">
  <a href="https://github.com/Austin176/ohmwatch">
    <img src="docs/assets/ohmwatch-banner.png" alt="OHMWATCH — Evidence-Grounded Hardware Design Review" width="100%" />
  </a>
</p>

<p align="center">
  <img src="docs/assets/ohmwatch-logo.svg" width="64" alt="OhmWatch Logo" />
</p>

<h1 align="center">OhmWatch</h1>

<p align="center">
  <strong>Evidence-Grounded Hardware Design Review for EasyEDA Pro (嘉立创 EDA 专业版)</strong><br />
  <em>Don't let fabrication be your first circuit test.</em>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文（完整中文文档）</a> · <strong>#嘉立创EDA AI生态热身赛</strong>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <a href="https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0"><img src="https://img.shields.io/badge/release-v1.0.0-0EA5E9?style=flat-square" alt="Release v1.0.0" /></a>
  <img src="https://img.shields.io/badge/Windows%20x64-Desktop%20%2B%20CLI-0284C7?style=flat-square" alt="Windows x64 Desktop + CLI" />
  <img src="https://img.shields.io/badge/Built--In%20ICs-78%20Verified%20Profiles-10B981?style=flat-square" alt="78 Built-In IC Profiles" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(Zero%20Core%20Deps)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#download-v100"><b>Download v1.0.0</b></a> ·
  <a href="#see-it-in-action"><b>Showcase</b></a> ·
  <a href="#quick-start"><b>Quick Start</b></a> ·
  <a href="#three-stage-review--why-ohmwatch"><b>Why OhmWatch</b></a> ·
  <a href="#78-built-in-ic-profiles--audit-rules"><b>78 ICs &amp; Rules</b></a> ·
  <a href="#real-benchmark--verification"><b>Benchmarks</b></a> ·
  <a href="#controlled-safe-repair-loop"><b>Safe Repair</b></a> ·
  <a href="#cli-mcp--ai-agent-integration"><b>CLI &amp; MCP</b></a>
</p>

---

**OhmWatch** is an independent, deterministic-first electrical safety, cross-datasheet, PCB physical, and Gerber/CAM auditor for human-designed and AI-generated EasyEDA Pro boards. It catches fatal defects that native ERC marks `PASS` and bare LLMs miss or hallucinate — tracing every confirmed finding to exact designators, pins, nets, and official manufacturer datasheet sections.

> **Contest Entry (`#嘉立创EDA AI生态热身赛` · AI Agent Track):** Full Chinese documentation is in [README.zh-CN.md](README.zh-CN.md). Verbatim goal acceptance table (`G1–G5`): **[docs/ACCEPTANCE_CHECKLIST.md](docs/ACCEPTANCE_CHECKLIST.md)** · 3 runnable test cases &amp; expected outputs: [Built-In Runnable Test Cases](#built-in-runnable-test-cases--expected-results) · Verified LLM evidence (`Alibaba-Qwen / qwen-plus` on `v1.0.0`): [docs/MODEL_COMPATIBILITY.md](docs/MODEL_COMPATIBILITY.md).

> **Engineering Honesty (`guaranteesFabricationSuccess: false`):** OhmWatch is a pre-tapeout verification aid, **not** a manufacturing sign-off authority. Every stage (`SCH`, `PCB`, `GBR`, `SYNC`) separates `PASS`, `FAIL`, `RISK`, `UNKNOWN`, and `NOT_APPLICABLE` so incomplete inputs, missing datasheets, or unsupported Gerber syntax are never disguised as green checkmarks. Zero findings does not certify hardware safety.

---

## Download v1.0.0

Pre-built **Windows x64** desktop packages bundle the standalone UI, audit engine, embedded Node.js runtime, official offline EasyEDA viewer, and built-in demo boards (**no Node.js installation required**):

| Package | Format | Size | Direct Download (`releases` branch) |
|---|---|---:|---|
| **Windows MSI Installer (Recommended)** | `.msi` | 41.70 MiB | [Download `OhmWatch_1.0.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch_1.0.0_x64_en-US.msi) |
| **Portable Archive** | `.zip` | 41.59 MiB | [Download `OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch-Portable.zip) |
| **Legacy NSIS Installer** | NSIS `.exe` | 28.68 MiB | [Download `OhmWatch-Setup.exe`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch-Setup.exe) |

- Checksums & Release Notes: [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/blob/releases/v1.0.0/windows-x64/SHA256SUMS.txt) · [`RELEASE_NOTES.md`](https://github.com/Austin176/ohmwatch/blob/releases/v1.0.0/RELEASE_NOTES.md) · [Browse `releases/v1.0.0`](https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0)
- **Notes**: Windows MSI + Portable are recommended (default builds drop unsigned NSIS stubs to reduce AV heuristic alerts; see [Windows Code Signing & AV Guide](docs/WINDOWS_CODE_SIGNING_AND_AV.md) and [Code Signing Policy](CODE_SIGNING_POLICY.md)). Built-in tutorial sample (`STM32F103 MiniDev Rev1 -> Rev2`) includes SCH + PCB + real Gerber ZIPs for walking the full flow. Live `.eprj3`/`.epro2` project scans require local EasyEDA Pro (`lceda-pro` V4.1.70+); standalone Gerber ZIP scans run with zero EDA dependency.

---

## See It In Action

### 1. Bilingual Desktop Workbench & Datasheet Evidence Chain

<p align="center">
  <img src="docs/assets/ui-overview-en.png" width="48%" alt="OhmWatch Desktop Workbench Overview (English UI)" />
  <img src="docs/assets/ui-evidence-en.png" width="48%" alt="OhmWatch Critical Finding & Datasheet Evidence (English UI)" />
</p>

<p align="center">
  <img src="docs/assets/quick-demo-en.gif" width="90%" alt="OhmWatch Real Workflow Demo (English UI — real 13.2s scan + jump-cut captions)" />
</p>

![OhmWatch Real Audit and Controlled Safe Repair Showcase](docs/assets/ohmwatch-showcase-loop.svg)

> All screenshots and workflow steps above are captured directly from live local runs against [`examples/case2-mcu-board`](examples/case2-mcu-board) and [`showcase/stm32f103-minidev`](showcase/stm32f103-minidev). The walkthrough GIF uses jump-cut captions with the actual measured scan time (`13.2s`).

### 2. End-to-End Real Board Dogfooding: STM32F103 MiniDev (`Rev 1.0 → Rev 2.0`)

To validate the full `design → export .epro2 → OhmWatch audit → fix → clean re-scan` loop, we built a `55 mm × 36 mm` 2-layer STM32F103C8T6 board in EasyEDA Pro V4.1.126 *(self-authored dogfooding showcase — kept strictly separate from the independent external benchmark below)*:

- **Rev 1.0** passed EasyEDA Pro's native schematic ERC (`PASS`), yet OhmWatch deterministically flagged all **9 real hardware defects (`2 Critical / 5 High / 2 Medium / 0 FP`)** identically in `.eprj3` and `.epro2` modes: `5V CH340C ↔ 3.3V STM32` UART cross-voltage conflict, missing `LED1` series resistor, `AMS1117` insufficient input capacitance (`200nF < 1µF`), floating `CH340C.V3` & `STM32.BOOT0`, missing I2C pull-ups, and 20 PCB DRC violations.
- **Rev 2.0** fixed every issue and passed both `.eprj3` and `.epro2` re-scans with **`0` findings and `0` PCB DRC violations**, leaving source `.epro2` SHA-256 hashes 100% unchanged.

| Real Capture | Rev 1.0 (Before Audit — Native ERC `PASS`) | Rev 2.0 (After Fixes — `0` Findings) |
|---|---|---|
| **Schematic Export** | <img src="showcase/stm32f103-minidev/images/01_rev1_schematic.png" width="380" alt="STM32F103 MiniDev Rev 1.0 Schematic" /> | <img src="showcase/stm32f103-minidev/images/05_rev2_schematic.png" width="380" alt="STM32F103 MiniDev Rev 2.0 Schematic" /> |
| **PCB 2D Render** | <img src="showcase/stm32f103-minidev/images/03_rev1_pcb_2d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 2D" /> | <img src="showcase/stm32f103-minidev/images/06_rev2_pcb_2d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 2D" /> |
| **PCB 3D Render** | <img src="showcase/stm32f103-minidev/images/04_rev1_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 3D" /> | <img src="showcase/stm32f103-minidev/images/07_rev2_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 3D" /> |
| **Native ERC / PCB DRC** | SCH `PASS` / PCB **20 violations** | SCH `PASS` / PCB **`0` violations** |
| **OhmWatch Dual-Mode Scan** | **9 real defects (`2C / 5H / 2M / 0 FP`)** | **`0` findings (`.eprj3` &amp; `.epro2` clean)** |

Full walkthrough and raw reports: [DESIGN_AND_AUDIT_WALKTHROUGH.md](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [Rev 1 Report](showcase/stm32f103-minidev/reports/rev1_eprj3_scan.md) · [Rev 2 Clean Report](showcase/stm32f103-minidev/reports/rev2_eprj3_scan.md).

---

## Quick Start

### Option A: Desktop Workbench (3 Steps — Recommended for Engineers)

1. **Install**: Run [`OhmWatch-Setup.exe`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch-Setup.exe) (or extract `OhmWatch-Portable.zip`). No Node.js or API key required.
2. **Open a Project**: Select a built-in demo board, your own EasyEDA Pro `.epro2` / `.eprj3` project, or a manufacturing Gerber `.zip`.
3. **Audit & Locate**: Run an offline deterministic scan, inspect datasheet-backed evidence, click designators to highlight/zoom inside a live `lceda-pro` session (`POST /api/locate`), or preview a guarded Tier-1 repair plan.

### Option B: Source / CLI / Gerber / Developer Setup

Requirements: **Node.js ≥ 22.18.0** (native TypeScript execution). EasyEDA Pro (`lceda-pro` V4.1.70+) is needed only for live `.eprj3`/`.epro2` collection.

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm ci
npm ci --prefix ui

# Build web workbench & run offline test suite (638 tests, no EasyEDA required)
npm run doctor
npm run build --prefix ui
npm test
npm run typecheck

# Launch the bilingual Web Workbench locally
npm run dev --prefix ui
```

Run read-only CLI scans without modifying your original board files:

```bash
# Built-in .eprj3 demo fixtures
npm run scan:case1
npm run scan:case2
npm run scan:case3

# Scan your own .epro2 archive or .eprj3 folder
node src/index.ts scan --project ./my_board.epro2 --out-md report.md --out report.json

# Standalone Gerber/CAM scan (works without EasyEDA installed) or full SCH+PCB+GBR+SYNC scan
node src/index.ts scan --gerber ./gerbers.zip --fab jlcpcb-fr4 --out-md gbr-report.md
node src/index.ts scan --project ./my_board.epro2 --gerber ./gerbers.zip --stage ALL --fab jlcpcb-fr4 --out-md full-report.md

# Pre-design hardware guardrail brief before drawing schematics
node src/index.ts design-brief --chips STM32F103C8T6,CH340C,AMS1117-3.3 --preset mcu-mainboard --interfaces usb-c,i2c --layers 4

# Optional: board-type policy & uncovered IC gap scan
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts datasheet gaps --project ./my_board.epro2
```

### Built-In Runnable Test Cases & Expected Results

All 3 built-in EasyEDA Pro `.eprj3` fixtures run in read-only isolated copies (`sourceHashBefore === sourceHashAfter`, zero mutation; raw captures in [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json)):

| Case | Run Command | Expected Deterministic Output | Expected AI Review (`Alibaba-Qwen / qwen-plus`, `v1.0.0`) |
|---|---|---|---|
| **Case 1: 555 + TP4056 Charger** (`examples/case1-555-charger`, 5 parts / 3 nets) | `npm run scan:case1` | **7 findings (`1C / 5H / 1M`)**: `ELEC-IC-UNCONNECTED-POWER` (`U2.EP`), `ELEC-POWER-VOLTAGE-RANGE` (`U1 3V3<4.5V`), `PROTO-USBC-CC-PULLDOWN`, `ELEC-LED-CURRENT-LIMIT`, `ELEC-ISOLATED-COMPONENT` (`R1`), `DS-TP4056-PROG-OPEN`, `DS-NE555-RESET-FLOAT` | `llm review --enable-ai-review`: `raw=3 → accepted=3` (`L3/REVIEW_REQUIRED`: `NE555` floating timing pins, `TP4056 BAT` open, `VBUS` OVP missing) |
| **Case 2: STM32 + CH340 + EEPROM MCU Board** (`examples/case2-mcu-board`, 4 parts / 6 nets) | `npm run scan:case2` | **7 findings (`2C / 2H / 3M`)**: `ELEC-POWER-VOLTAGE-RANGE` (`U1 VDDA=5V`), `ELEC-CROSS-VOLTAGE-DOMAIN` (`UART_5V_TX`), `DS-STM32-BOOT0-FLOAT`, `DS-CH340-V3-DECOUPLE`, `PROTO-I2C-MISSING-PULLUP` (×2), `DFM-UNANNOTATED-DESIGNATOR` (`?`); **Tier-1 controlled fix loop** resolves 3 ops (`?→C2`, `U2.V3`, `U1.BOOT0`) with `verify=PASS` &amp; `2ndPlanOps=0` | `llm review --enable-ai-review`: `raw=3 → accepted=1` (`droppedHallucination=1`, `droppedDuplicate=1`; kept `STM32 VDDA` missing `100nF` decoupling) |
| **Case 3: AMS1117 Buck/LDO Power + PCB DRC** (`examples/case3-buck-power`, 4 parts / 3 nets) | `npm run scan:case3` | **5 findings (`2C / 1H / 1M / 1L`)**: `DERATE-CAP-VOLTAGE` (`C1 10V<12V`), `ELEC-POWER-RAIL-SHORT-RESISTOR` (`R1 1.5mΩ` across `3V3-GND`), `DFM-PCB-DRC-VIOLATION` (6 native PCB DRC items), `DS-LDO-THERMAL-DISSIPATION` (`ΔV=8.7V`), `DFM-JLCPCB-SMT-EXTENDED` | `llm review --enable-ai-review`: `raw=2 → accepted=1` (`droppedDuplicate=1`; kept `AMS1117` output ceramic decoupling) |

Full reproducible multi-vendor verification commands, token/latency logs, and sanitized JSON evidence: **[`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md)** · Full `G1–G5` goal acceptance checklist: **[`docs/ACCEPTANCE_CHECKLIST.md`](docs/ACCEPTANCE_CHECKLIST.md)**.

### Goal Acceptance Summary (`G1–G5`)

| ID | Proposal Goal | `v1.0.0` Status | Verification Entry |
|:---:|---|:---:|---|
| **G1** | Auto-detect `lceda-pro` (V4.1.70+) &amp; extract `.eprj3` netlist/BOM/DRC | **PASS (100%)** | `npm run doctor`, `npm run test:integration` |
| **G2** | Deterministic engine (`>=10` high-risk rules) + cross-datasheet AI semantic review | **PASS (100% — 4 stages, 78 ICs, 638 tests)** | `npm run build --prefix ui && npm test` |
| **G3** | CLI auto-fix &amp; re-verify loop (`>=3` defect classes) | **PASS (100% — 4 Tier-1 ops via `plan→approve→apply→verify`)** | [`evidence/stage-f/case2-approved-fix-verify.json`](evidence/stage-f/case2-approved-fix-verify.json) |
| **G4** | `>=3` runnable `.eprj3` fixtures with `>=90%` high-risk recall | **PASS (100% — 18/18 expected hits on Cases 1–3)** | `npm run scan:case1`, `scan:case2`, `scan:case3` |
| **G5** | Same-version multi-vendor LLM verification (`>=3` vendors) | **IN PROGRESS (1/3 verified: Alibaba-Qwen `qwen-plus`)** | [`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md) |

---

## Three-Stage Review & Why OhmWatch

> **In one sentence:** Native ERC/DRC checks whether wires are *drawn and spaced* legally; OhmWatch checks whether a *legally wired* circuit will burn silicon, brown out, oscillate, fail to boot, or violate manufacturing constraints — without bare-LLM hallucinations.

### Four-Stage Evidence Pipeline (`SCH → PCB → GBR + SYNC`)

| Stage | What It Checks | Explicit Boundary |
|---|---|---|
| **SCH** (Schematic & Cross-Datasheet) | Operating vs. AbsMax rails, cross-voltage-domain IO, backfeed paths, MOSFET body-diode/Vgs drive, DC-DC inductor/FB envelope, resistor steady-state power, differential cap derating, USB-C/I2C/UART/CAN rules, **78 built-in IC profiles** + dynamic datasheet verification | Unnamed voltage nets (e.g., `VDD`, `VBAT`) emit explicit coverage notices instead of fake passes |
| **PCB** (Physical Implementation) | Aggregates native EasyEDA Pro PCB DRC plus footprint pin-pad mismatch, power bottleneck/single-via checks, decoupling loop distance, USB ESD placement order, high-speed return-path vias, switching-noise proximity, HV isolation clearance, thermal vias | Never auto-edits existing PCB layouts; routing/layout fixes stay structured human guidance |
| **GBR** (Gerber / CAM Manufacturing) | Zero-dependency TypeScript RS-274X + Excellon DRL engine (JLCPCB Standard FR-4 baseline): board outline closure, same-net copper-pour merge & foreign-net clearance, annular ring, G85 slot ratio, drill-to-copper clearance, solder mask dam, silkscreen width/over-pad | Negative-polarity layers (`%LPC*%`) or unexpanded macro expressions stay `UNKNOWN` |
| **SYNC** (Cross-Stage Consistency) | `SCH ↔ PCB` (missing/extra components, netlist & footprint consistency) and `PCB ↔ Gerber` (layer count, drill coordinates, board outline with origin/rotation tolerance) | Reports incomplete inputs explicitly rather than assuming match |

### Comparison Against Native ERC/DRC & Bare LLMs

| Real Hardware Defect (Observed on Real Boards) | EasyEDA Native ERC / DRC | Bare LLM (`qwen-plus` Test) | **OhmWatch v1.0.0** |
|---|:---:|:---:|---|
| **5V CH340 ↔ 3.3V STM32 direct UART connection** | `PASS` | Unreliable | **`[CRITICAL]` Caught** with net, rails &amp; ΔV=1.7V |
| **Reversed Buck freewheeling diode** (`TPS5450 D2: A→PH, K→GND`) | `PASS` | Missed | **`[CRITICAL]` Caught** before power-on short |
| **Internal IC LDO powering external IC** (`BQ25622.REGN → XC6206`) | `PASS` | Missed (`0/3` + `5 FP`) | **`[HIGH]` Caught** across IC families |
| **Buffered DAC capacitive overload / Core VREG tantalum cap** | `PASS` | Invented fake specs | **`[HIGH/MED]` Caught** (`1nF > 100pF`, high-ESR) |
| **LDO input cap deficit / thermal ΔT / cap voltage derating** | `PASS` | Fabricates µF / V limits | **`[CRITICAL/HIGH/MED]` Caught** with datasheet ref |
| **Missing LED resistor / I2C pull-up / floating `BOOT0`/`V3`/`ILIM`** | `PASS` | Inconsistent | **`[HIGH/MED]` Caught** + formula &amp; Tier-1 safe fix |
| **Gerber CAM &amp; `SCH↔PCB↔Gerber` sync + JLCPCB Basic cost hints** | Manual clicks / separate tools | Cannot parse geometry | **Automated offline** with `PASS/FAIL/RISK/UNKNOWN` |

---

## Architecture & Optional Dual-Engine AI

![OhmWatch evidence-grounded review architecture](docs/assets/ohmwatch-workflow-en.svg)

- **Default Mode (100% Offline & Zero API Cost)**: Deterministic Layer 1 + Layer 1.5 rules run completely offline with `PathGuard` staging and before/after source SHA-256 verification.
- **Optional Bounded Dual-Engine AI Review (`--mode deep --ai`)**: Only runs when explicitly requested with your own API key (environment variable or session-only UI input — keys are never persisted to `localStorage`).
  - Official DeepSeek Flash path (`deepseek-flash`, non-thinking JSON protocol) executes an independent review **without reading deterministic rule alerts**, queries read-only netlist/component evidence under strict token/turn budgets, and cross-verifies every hypothesis against objective topology facts.
  - Unconfirmed AI hypotheses remain strictly advisory and **never enter automatic repair**.

```powershell
# Optional: explicit deep AI review (requires your own API key)
$env:DEEPSEEK_API_KEY = "YOUR_KEY"
node src/index.ts scan --project ./examples/case2-mcu-board --mode deep --ai
```

---

## 78 Built-In IC Profiles & Audit Rules

### Verified Built-In Datasheet Profiles ([`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts) — 78 Profiles)

| Category | Verified Built-In ICs | Representative Constraints Checked |
|---|---|---|
| **MCUs, Wireless SoCs &amp; DSPs (14)** | `STM32F1/F4/G0/H7/WLE5`, `ESP32-S3/C3/P4/WROOM`, `ESP8266`, `RP2040`, `TMS320F280039C`, `ATtiny1616`, `ATmega328P` | Operating/AbsMax rails, `BOOT0`/`EN`/`CHIP_PU`/`RUN` strap pins, `VCAP`/`VDD`/`VREG` low-ESR ceramic caps, DAC max capacitive load, QFN `EP→GND` |
| **LDOs, Vrefs &amp; Power Switches (16)** | `AMS1117-3.3/5.0`, `XC6206`, `XC6220`, `TLV755`, `TLV75733`, `ME6211`, `SC662K`, `RT9193`, `AP2210`, `L78L12`, `REF2033`, `TPS2553`, `TPS22919`, `LM66200`, `TPS3700` | Min/max `VIN`, dropout undervoltage, thermal dissipation (`RθJA`, ΔV), minimum `Cin`/`Cout`, `EN`/`CE` float, load-switch / ORing protection |
| **DC-DC Converters &amp; Chargers (15)** | `TP4056`, `BQ25622`, `BQ25185`, `IP5306`, `TPS5450`, `TPS54302`, `TLV62569`, `AP6320X`, `MP1584`, `MP9943`, `SY8089`, `LM2596`, `MT3608`, `TPS61165`, `TPS63900` | `PROG`/`ILIM`/`TS`/`EN` open or wrong-net, `REGN` forbidden external load, PowerPAD `EP→GND`, Buck diode polarity &amp; feedback envelope |
| **USB, CAN, RS-232/485 &amp; ESD (15)** | `CH340`, `CH343`, `CH224K`, `CP2102N`, `FT232R`, `SL2.1A`, `TUSB320`, `MAX3232`, `TJA1050`, `TJA1051`/`TJA1051-3`, `SN65HVD230`, `SP3485`, `USBLC6`, `RCLAMP0854P` | Discrete 3.3V/5V rails, `CH340.V3` &amp; `SL2.1A.VDD33/18` decoupling, CAN/RS485 supply &amp; termination rails, ESD clamping placement |
| **Motor / Gate Drivers &amp; MOSFETs (6)** | `DRV8833`, `TB6612FNG`, `FD6288`, `AO3400A`, `IRLZ44N`, `IRF540N` | Gate drive `Vgs` headroom, body-diode orientation, bootstrap/VM bulk caps, thermal pad grounding |
| **Sensors, Current, OSD, Flash &amp; Timers (12)** | `MPU-6500`, `ICM-42688-P`, `BMP280`, `DPS310`, `IST8310`, `INA226`, `INA139`, `AT7456E`, `MAX7456`, `W25Q`, `NE555`, `TLC555` | `REGOUT` decoupling &amp; no-external-load, strict 3.3V/3.45V rails, shunt Kelvin sense, `NE555.RESET` float/tie checks |

> **Need an IC outside the 78 built-in profiles?** Use `--mode dynamic` for evidence-verified dynamic lookup, or run `datasheet gaps` → compile a `datasheets/<chip>.json` draft with verbatim PDF quotes → `datasheet validate --strict-quotes` → `datasheet approve` (SHA-256 PDF lock).

### Board-Type Policy & Disclosed Waivers (`ohmwatch.policy.json`)

Ships 5 built-in presets (`mcu-mainboard`, `sensor-breakout`, `power-industrial`, `compact-fc`, `hand-solder-proto`) with `policy init` and `policy validate`. Fatal board-burning rules can never be globally disabled; scoped per-device/per-net `waivers` require an explicit `reason` and are always disclosed in reports.

---

## Real Benchmark & Verification

| Validation Dimension | Scope & Measured Result | Details |
|---|---|---|
| **Offline Automated Suite (`v1.0.0`)** | **`638 / 638` unit &amp; regression tests PASS** (`0` fail), core &amp; UI `typecheck`, Vite + desktop server bundle, release metadata check | Reproducible via `npm run release:check` |
| **Real Headless EDA Integration** | `npm run test:integration` PASS (`case1`, `case2`, `case3` scans + `case2` controlled fix idempotent loop, source SHA-256 unchanged) | [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json) |
| **Independent Real Open-Source Evaluation** | **18 independent open-source boards** (6 `dev_validation` + 12 unseen `blind_test`, incl. 4 real Gerber ZIPs) + **5 complete (+1 partial) GitHub issue/errata fix pairs**; **32 independently confirmed real defects** (`29 TP / 3 FN / 0 FP`, 90.6% recall; unconfirmed blind alerts isolated strictly as `unconfirmed alerts`, never counted as TP/FP) | [`docs/BENCHMARK.md`](docs/BENCHMARK.md) · [`docs/BLIND_BENCHMARK_PROTOCOL.md`](docs/BLIND_BENCHMARK_PROTOCOL.md) |
| **Bounded Dual-Engine AI Stress Test** | `ext-02-usbhub` (clean baseline: 4 AI hypotheses 100% rejected by deterministic verifier, `0` FP leaks), `ext-01-mppt-charger` (`U6 ILIM OPEN` surfaced as `SUPPORTED_RISK`), `esp32-h2-zigbee.epro2` (61 components, `18,669` tokens, `$0.011418`, `35.0s`) | [`docs/RELEASE_ACCEPTANCE.md`](docs/RELEASE_ACCEPTANCE.md) |
| **Historical 6-Board P2-3 Archive (`v0.7.0`)** | `100.0%` actionable precision (`19 TP / 0 FP`), `100.0%` errata recall (`8 / 8`), `27.73s` avg scan latency, `$0.00` API cost (archived separately as historical sample-specific evidence) | [`benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md) |

---

## Controlled Safe Repair Loop

OhmWatch enforces a **strictly gated, non-destructive Tier-1 schematic repair loop** built on EasyEDA Pro's official `SCH_Source*` CLI API and `waitForPersistReady` persistence barrier. Legacy unapproved `ohmwatch fix` and MCP `ohmwatch_fix` are permanently disabled (`MIGRATION_REQUIRED`).

```bash
# 1. Generate a frozen deterministic FixPlan (auto-sniffs 0402/0603/0805 packages & LCSC Basic C-numbers)
node src/index.ts plan --project ./examples/case2-mcu-board [--kinds assign_designator,attach_pin_passive] [--exclude op_2] [--pkg 0603]

# 2. Interactive human confirmation in a real TTY (atomic single-use HMAC lock; no -y bypass; never exposed in MCP)
node src/index.ts approve --plan <PLAN_ID>

# 3. Execute ONLY inside an isolated copy via official SCH_Source* CLI; optionally export fixed .epro2 & HD PNG
node src/index.ts apply --plan <PLAN_ID> --export-epro2 --export-png

# 4. Run independent second-pass verification with allowlisted topology diff
node src/index.ts verify --run <RUN_ID>
```

| Safety Control | Enforcement Guarantee |
|---|---|
| **Allowed Tier-1 Operations (4 only)** | `assign_designator` (multi-sheet `?` numbering), `ground_exposed_pad` (verified datasheet `EP→GND` only), `attach_pin_passive` (`STM32 BOOT0` 10kΩ, `CH340(5V) V3` 100nF, `Type-C CC1/CC2` 5.1kΩ), `add_i2c_pullup` (confirmed single valid rail `<=5.5V`, `4.7kΩ`/`2.2kΩ`) |
| **Source Protection** | Never writes in-place (`--in-place` removed); before/after **SHA-256 integrity verification** on source project |
| **Topology Diff &amp; PCB Guard** | `verify` asserts 100% of non-target pins remain unchanged, 0 new electrical regressions, 0 format errors; never edits existing PCB layout and emits `pcbSyncRequired` reminder |

---

## CLI, MCP & AI Agent Integration

### Sample CLI Output (`npm run scan:case2`)

```text
[OhmWatch] Loading .eprj3 project (read-only staged headless mode): ./examples/case2-mcu-board
[OhmWatch] Project: case2-mcu-board | Mode: eprj3-readonly-stage | Source: jlceda_netlist_v2 | Components: 4 | Nets: 6
[OhmWatch] Native DRC: SCH=PASS (items=2) | PCB=empty (violations=0) | FormatProblems=0
[OhmWatch] Summary: total=7 (det=7, ai=0 | critical=2, high=2, medium=3, low=0)

  [CRITICAL] ELEC-POWER-VOLTAGE-RANGE (electrical) - Supply exceeds Absolute Maximum Rating
    Devices: U1 | Nets/Pins: 5V
    Evidence: [ST STM32F103x8 Datasheet §5.2] U1 abs-max is 4V, but power pin VDDA is connected to 5V.

  [CRITICAL] ELEC-CROSS-VOLTAGE-DOMAIN (electrical) - Cross-voltage-domain IC signal direct connection
    Devices: U1, U2 | Nets/Pins: UART_5V_TX
    Evidence: Signal net UART_5V_TX directly connects U1(3.3V) and U2(5V) (min ΔV = 1.7V).
```

### Standard Stdio MCP Server (9 Read-Only / Plan-Only Tools) & Agent Skill

Start the stdio MCP server (`npm run mcp`) or load [SKILL.md](SKILL.md) in Claude Code, Codex, Cursor, or Antigravity:

- **Exposed Tools (9)**: `ohmwatch_doctor`, `ohmwatch_scan`, `ohmwatch_explain`, `ohmwatch_plan_fix`, `ohmwatch_get_plan`, `ohmwatch_verify`, `ohmwatch_validate_findings`, `ohmwatch_design_brief`, `ohmwatch_report` *(strictly read-only / plan-only — `approve`, `apply`, and `shell` are never exposed)*.

```text
Audit ./my_board.epro2 with OhmWatch in read-only mode. Do not modify my source files.
Report cross-voltage conflicts, reversed diodes/capacitors, LDO input cap & thermal rise,
floating strap pins, PCB physical checks, and Gerber CAM findings with datasheet citations.
```

---

## Security, Privacy & Limitations

- **Default Local & Offline**: Standard scans never upload project files or datasheets. Public datasheet downloads enforce public IPv4 validation, pinned DNS, redirect limits, timeouts, and size caps ([`docs/RELIABILITY_REVIEW.md`](docs/RELIABILITY_REVIEW.md)).
- **Session-Only API Keys**: Keys entered in the UI stay in memory for the current session only; use environment variables (`DEEPSEEK_API_KEY`, etc.) for repeat CLI/desktop usage.
- **EDA & Scope Limits**: Targets EasyEDA Pro (`lceda-pro` V4.1.70+) for `.eprj3`/`.epro`/`.epro2` (`<= 32 MiB`) and standard RS-274X/Excellon Gerber ZIPs. KiCad/Altium adapters are not yet implemented. Static review cannot replace SPICE simulation, thermal chamber measurement, bench bring-up, or SI/PI/EMC compliance testing.
- **Threat Model**: `PathGuard`, HMAC approval locks, and state-directory ACL hardening operate under the current OS user boundary (see [SECURITY.md](SECURITY.md)).

---

## Roadmap

| Horizon | Focus | Status |
|---|---|:---:|
| **Current (`v1.0.0`)** | Three-stage `SCH → PCB → Gerber/CAM + SYNC` deterministic engine, **78 built-in IC profiles**, bilingual Tauri Windows desktop workbench, bounded dual-engine AI review, `ohmwatch_design_brief`, and 638 offline tests | **Released (`v1.0.0`)** |
| **Previous (`v0.7.0`)** | Modular `src/datasheet/` engine, `.epro2` direct scan, Board Policy layer, AI PDF→JSON compiler, Tier-1 `plan → approve → apply → verify` loop | **Released (`v0.7.0`)** |
| **Next (`v1.1.x`)** | Expanded blind external benchmarks (CAN, motor drivers, multi-rail SMPS), 100+ verified IC profiles, code-signed Windows installers | **Next Up** |
| **Mid-Term (`v1.2.x`)** | Grounded Datasheet-RAG re-evaluation (strict `≥60%` precision Go/No-Go gate) &amp; reusable GitHub Action pre-tapeout gate | **Planned** |
| **Long-Term (`v2.0+`)** | Multi-EDA adapters (e.g., KiCad) after real-board benchmark parity | **Exploring** |

Full roadmap: **[docs/ROADMAP.md](docs/ROADMAP.md)** · Full history: **[CHANGELOG.md](CHANGELOG.md)**.

---

## Contributing

Contributions are welcome — especially **verified IC datasheet profiles** (backed by official manufacturer PDFs), **open-source benchmark boards**, **false-positive regression tests**, and **deterministic analyzer rules**:

- **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** · **[SECURITY.md](SECURITY.md)**
- [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) · [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml)

---

## License & Dual Licensing

Starting from **`v0.7.0`** (including **`v1.0.0`**), OhmWatch uses a **Dual-Licensing** model:

- **Community Edition (`AGPL-3.0-only`)**: Released under the **[GNU Affero General Public License v3.0](LICENSE)** (`AGPL-3.0-only`). Commercial organizations are welcome to use the Community Edition in commercial environments provided they comply with all `AGPL-3.0-only` terms (including source disclosure obligations).
- **Commercial License**: Organizations requiring closed-source integration, proprietary distribution, or hosted/internal deployment without `AGPL-3.0-only` source-disclosure obligations may obtain an independent commercial license — see **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**.
- **Prior Releases (`<= v0.6.1`)**: Releases `v0.6.1` and earlier remain under the **MIT License** (preserved in Git history/tags) and are not retroactively revoked.
- **Quick Links**: [License (`AGPL-3.0-only`)](LICENSE) · [Commercial Licensing](COMMERCIAL-LICENSING.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) · [Licensing FAQ](docs/legal/LICENSING_FAQ.md) · [CLA Draft](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
