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
  <strong>Give Frontier AI Eyes for Hardware Safety · Evidence-Grounded Auditor for EasyEDA Pro</strong><br />
  <em>Don't let fabrication be your first circuit test.</em>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文（完整中文文档）</a> · <strong>#嘉立创EDA AI生态热身赛</strong>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <a href="docs/RELEASE_NOTES_v1.2.0-draft.md"><img src="https://img.shields.io/badge/candidate-v1.2.0-0EA5E9?style=flat-square" alt="v1.2.0 RC" /></a>
  <img src="https://img.shields.io/badge/MCP-18%20Read--Only%20Tools-6366F1?style=flat-square" alt="18 Read-Only MCP Tools" />
  <img src="https://img.shields.io/badge/Built--In%20IC%20Families-95%20Profiles-10B981?style=flat-square" alt="95 Built-In IC Family Profiles (Working Tree; v1.1.0: 83)" />
  <img src="https://img.shields.io/badge/Windows%20x64-Desktop%20%2B%20CLI-0284C7?style=flat-square" alt="Windows x64 Desktop + CLI" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(Zero%20Core%20Deps)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#whats-new-in-v120"><b>✨ What's New in v1.2.0</b></a> ·
  <a href="#30-second-quick-start-pick-your-workflow"><b>⚡ 30s Quick Start (AI / Desktop)</b></a> ·
  <a href="#18-mcp-tools--3-built-in-prompts"><b>MCP Tools</b></a> ·
  <a href="#see-it-in-action"><b>Showcase</b></a> ·
  <a href="#why-frontier-ai-needs-ohmwatch"><b>Why OhmWatch</b></a> ·
  <a href="#download-v120"><b>Download v1.2.0</b></a> ·
  <a href="#95-built-in-ic-family-profiles--audit-rules"><b>95 ICs</b></a> ·
  <a href="#real-benchmark--verification"><b>Benchmarks</b></a> ·
  <a href="#controlled-safe-repair-loop"><b>Safe Repair</b></a>
</p>

---

**OhmWatch** is an independent, deterministic-first electrical safety, cross-datasheet, PCB physical, and Gerber/CAM toolkit for human engineers and strong AI agents. Instead of reinventing weak LLM loops inside the app, OhmWatch exposes an **18-tool + 3-prompt read-only MCP server** so **Antigravity, Claude Code, Codex, and Cursor (Gemini 4 Neon, 6.3 Astra, etc.)** can audit boards, verify official PDFs, debug bring-up faults, and locate parts in EasyEDA Pro with zero fabricated specs — alongside a standalone **offline Windows desktop workbench**.

> **Contest Entry (`#嘉立创EDA AI生态热身赛` · AI Agent Track):** Full Chinese documentation is in [README.zh-CN.md](README.zh-CN.md). Verbatim goal acceptance table (`G1–G5`): **[docs/ACCEPTANCE_CHECKLIST.md](docs/ACCEPTANCE_CHECKLIST.md)** · 3 runnable test cases &amp; expected outputs: [Built-In Runnable Test Cases](#built-in-runnable-test-cases--expected-results) · Multi-model verification: **[Batch 2 Blind Benchmark &amp; 5-Model Dual-Engine Eval (`v1.1.0`)](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md)** &amp; [docs/MODEL_COMPATIBILITY.md](docs/MODEL_COMPATIBILITY.md).

> **Engineering Honesty (`guaranteesFabricationSuccess: false`):** OhmWatch is a pre-tapeout verification aid, **not** a manufacturing sign-off authority. Every stage (`SCH`, `PCB`, `GBR`, `SYNC`) separates `PASS`, `FAIL`, `RISK`, `UNKNOWN`, and `NOT_APPLICABLE` so incomplete inputs, missing datasheets, or unsupported Gerber syntax are never disguised as green checkmarks. Zero findings does not certify hardware safety.

---

## Engineering rules in this working tree

[Engineering guide, references and policy inputs](docs/ENGINEERING.md) ([example](docs/engineering.example.json)) · [Hardware design guide](docs/HARDWARE_DESIGN.md) ([example](docs/ohmwatch.hardware.example.json)) · [Interface compatibility guide](docs/INTERFACE_RULES.md) ([example](docs/ohmwatch.i2c.example.json)) · [External LCEDA PR review CI template](templates/lceda-pr/README.md)

Use `scan --offline --project board.epro2 --json` (or `node scripts/check-interfaces.mjs --hardware --project board.epro2 --policy docs/ohmwatch.hardware.example.json`) to collect without native EDA. Read `coverage.engineeringResults` for individual limits and missing inputs. No result grants manufacturing approval.

Add `--sim-preflight` for local DC checks on each board. Offline imports of `.epro`, `.epro2` and `.eprj3` use explicit schematic instance values first. When a library default differs, affected simulations show both values so you can check the assembly BOM. A resistor marked `R010` means 0.01 Ω and a capacitor marked `104` means 100 nF. Include units for uncoded capacitors and inductors, such as `4.7 µF` and `10 µH`. Board functionality remains `UNKNOWN` even when the solver converges.

Multi-board projects are audited one board at a time. Switch boards below the schematic or PCB canvas. Automatic fixes, power-on simulation and AI topology review require a single-board project. New workbench waivers bind to `findingKey` and `evidenceHash` and require review when evidence changes. Legacy waivers without hashes apply only to unique matches on a single board. Rescans separate waivers, changed evidence and unconfirmed fixes.

### Map unfamiliar parts with your own AI

1. Open **Circuit → EasyEDA Pro**, import a project, choose a board and expand **Map models with your AI**. These gaps apply to schematic simulation. Automatic diagnostic coverage is tracked separately.
2. Review part IDs, packages, values, pin names, aliased connections and local model ports before sharing. Copy the batch to your AI without configuring an API key in OhmWatch. Copy again after changing batches or reimporting.
3. Paste the JSON reply and click **Check locally**. Check the pin order and function against the datasheet before selecting a mapping. Use an existing local subcircuit or supply your own R, C, L or current sink equivalent in Ω, F, H or A.
4. Confirm the selection, set the reference ground, stimulus and probe, then **Run in place**. Mappings apply to this import only. The source project and audit results stay unchanged. Local checks cover model availability and pin connectivity. Function still requires independent validation.

## What's New in v1.2.0

[Bilingual candidate notes](docs/RELEASE_NOTES_v1.2.0-draft.md) · All 1,143 offline tests passed with optional PDN dependencies installed.

| Area | What you can check |
|---|---|
| Rules and profiles | Consult 95 IC family profiles. PCB-BOTTOM-CONNECTOR uses body placement to flag bottom-mounted through-hole headers for assembly review. |
| Evidence and AI | Trace limits to vendor PDFs and review findings with Claude, Gemini, Azure or local model adapters. |
| CI | Check project changes with the [PR template](templates/lceda-pr/README.md). |
| Desktop | Compare two CLI-relayout MiniDev schematics at full resolution and follow pins by net in the fallback view. |
| [USB-C lab](showcase/usb-diff-sync-lab/) | Compare six Rev1 findings with zero in Rev2. High-speed return remains UNKNOWN. |

---

## 30-Second Quick Start: Pick Your Workflow

| Who You Are | Recommended Path | Setup Time |
|---|---|---|
| **🤖 AI Power User** (Antigravity / Claude Code / Codex / Cursor) | **Connect MCP + `SKILL.md` and audit/debug/compile datasheets in one prompt** | `~10s` |
| **🖥️ Hardware Engineer** (Zero CLI / Offline) | **Install Windows MSI or Portable ZIP, drop `.epro2` / `.eprj3` / Gerber** | `~30s` |
| **⚙️ Developer / CI Automation** | **One-line CLI or drop-in `templates/lceda-pr/` PR gate returning JSON / Markdown reports** | `~10s` |

### Way 1 (Featured): Drive OhmWatch from a Strong AI (MCP + Skill)

Strong AI handles deep reasoning, official PDF reading, and visual inspection. OhmWatch handles zero-mutation extraction, deterministic physics checks, exact engineering math, and an objective counter-evidence lie-detector.

```mermaid
flowchart LR
  User["User (One Prompt)"] --> AI["Frontier AI (Neon / 6.3 Astra / Claude / Codex)"]
  AI <-->|"MCP (18 Read-Only/Plan Tools + 3 Prompts)"| Engine["OhmWatch Deterministic Engine (SCH / PCB / GBR / SYNC)"]
  Engine --> Verify["Evidence Lie-Detector (Topology + Spec + Dedupe)"]
  Verify --> EDA["Live EasyEDA Locate + Human-Approved Isolated Fix"]
```

**Step 0: One-Prompt Auto-Install (Zero Manual Setup)** — paste this straight into your AI agent:

```text
Clone https://github.com/Austin176/ohmwatch locally, verify Node.js >= 22.18, run npm ci and npm run doctor, then run node src/index.ts mcp --print-config to register OhmWatch in your MCP servers and load the repo's SKILL.md. Verify connectivity with ohmwatch_doctor when done.
```

**Step 1 (Manual Setup Alternative): Print and paste the MCP config snippet:**

```bash
node src/index.ts mcp --print-config
```

Ready-to-paste JSON (also available via the 1-click **Copy MCP Config** button inside the desktop workbench):

```json
{
  "mcpServers": {
    "ohmwatch": {
      "command": "node",
      "args": ["/path/to/ohmwatch/src/index.ts", "mcp"]
    }
  }
}
```

**Step 2: Paste any of these prompts to your AI** (load [SKILL.md](SKILL.md) to unlock the full 6-step audit SOP):

| Goal | Copy &amp; Send to Your AI |
|---|---|
| **Full Board Audit** | `Audit ./my_board.epro2 with OhmWatch in read-only mode (do not modify source files). Check uncovered ICs against real official PDFs, run every new finding through ohmwatch_verify_candidates, and highlight the most critical part in EasyEDA Pro.` |
| **Bring-Up Debug** | `My ./my_board.epro2 pulls 3V3 down to 1.8V and U2 gets hot. Use OhmWatch power_tree, subcircuit, and math tools to rank causes and tell me the next best multimeter/scope measurement.` |
| **Pre-Design Brief** | `I am designing a 4-layer STM32F103 + CH340C + AMS1117-3.3 board with USB-C and I2C. Generate a pre-design guardrail brief via ohmwatch_design_brief first.` |

### Way 2: Windows Desktop Workbench (Zero Setup / 100% Offline)

1. **Download &amp; Verify SHA-256**: Get **[`OhmWatch_1.1.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch_1.1.0_x64_en-US.msi)** (recommended) or [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch-Portable.zip) together with [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/SHA256SUMS.txt) from [GitHub Releases (`v1.1.0`)](https://github.com/Austin176/ohmwatch/releases/tag/v1.1.0). Embedded runtime — **no Node.js or API key required**. Before running, you can verify file integrity in PowerShell:
   ```powershell
   Get-FileHash .\OhmWatch_1.1.0_x64_en-US.msi -Algorithm SHA256
   # Compare the hash against SHA256SUMS.txt from the v1.1.0 Release page
   ```
   > **Unsigned Community Build Notice (`signed=false`):** Because `v1.1.0` community releases do not yet carry a commercial EV/OV code-signing certificate, Windows SmartScreen may show *"Windows protected your PC"* on first launch. After checking `SHA256SUMS.txt`, click **More info → Run anyway** — or run from source via `npm ci && npm run ui` for zero unsigned-binary alerts (see [Windows Code Signing &amp; AV Guide](docs/WINDOWS_CODE_SIGNING_AND_AV.md)).
2. **Open a Board**: Click a built-in demo board, drop an `.epro2` / `.eprj3` project, or drop a Gerber `.zip` (offline parsing works without EasyEDA Pro installed; local `lceda-pro` V4.1.70+ unlocks live highlight/zoom and native DRC enrichment).
3. **Locate, Export Leads, or Cross-Review**: Click designators to highlight/zoom inside a live `lceda-pro` window (`POST /api/locate`); click **Copy Guided Prompt** or **Hand off to AI (MCP)** to copy structured divider/uncovered-IC leads or `scanId` handoff prompts; or run controlled dual-model AI review (optional separate `crossReviewModel` + off-by-default web search toggle) with inline side-note and tool-call evidence.

### Way 3: Source / CLI / Gerber / PR Gate (Node.js ≥ 22.18.0)

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm ci
npm ci --prefix ui

# Run diagnostics, build the web UI and run 1,143 offline tests (no EasyEDA required)
npm run doctor
npm run build --prefix ui
npm test
npm run typecheck

# Built-in .eprj3 demo fixtures (isolated read-only copies)
npm run scan:case1
npm run scan:case2
npm run scan:case3

# Scan your own board, standalone Gerber ZIP, or full SCH+PCB+GBR+SYNC pipeline
node src/index.ts scan --project ./my_board.epro2 --out-md report.md --out report.json
node src/index.ts scan --gerber ./gerbers.zip --fab jlcpcb-fr4 --out-md gbr-report.md
node src/index.ts scan --project ./my_board.epro2 --gerber ./gerbers.zip --stage ALL --fab jlcpcb-fr4 --out-md full-report.md

# v1.1.0+: Emit board-level AI InvestigationPacket brief or specify a separate cross-review model (optional --enable-web-search)
# Working-tree LLM providers also support OHMWATCH_LLM_PROVIDER=anthropic|gemini|azure|ollama|lmstudio|vllm
node src/index.ts scan --project ./my_board.epro2 --ai-brief --out-md report.md
node src/index.ts scan --project ./my_board.epro2 --mode deep --ai --cross-review-model qwen3.8-max

# Working-tree external LCEDA PR review gate (see templates/lceda-pr/README.md for GitHub Actions setup)
node templates/lceda-pr/ohmwatch-gate.mts --report report.json

# Pre-design guardrail brief, board policy, and uncovered IC gap finder
node src/index.ts brief --chips STM32F103C8T6,CH340C,AMS1117-3.3 --preset mcu-mainboard --interfaces usb-c,i2c --layers 4
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts datasheet gaps --project ./my_board.epro2
```

### Real-Board Trial & Sanitized Feedback Guide (External Hardware Engineers)

Testing OhmWatch on a real board? We welcome early-adopter bug reports, false-positive edge cases, and usability feedback — **without ever asking for confidential schematics or proprietary production files**:

- **Keep your design private**: Standard scans run 100% locally/offline and never upload your board. Share **sanitized excerpts only** (e.g., masked screenshots, redacted `--out-md` / `--out` JSON snippets, or a stripped minimal `.epro2` / `.eprj3` repro with sensitive titles, customer info, and unrelated subcircuits removed).
- **4 core items that help us triage quickly**:
  1. **Build &amp; environment**: OhmWatch package or commit (e.g., `v1.1.0` MSI/Portable or `git rev-parse --short HEAD`), OS version, and whether offline-only or paired with local `lceda-pro` (version).
  2. **Board &amp; stage context**: Board type (MCU / power / mixed-signal), layer count, input format (`.epro2` / `.eprj3` / Gerber `.zip`), and stage (`SCH` / `PCB` / `GBR` / `SYNC`).
  3. **Expected vs. actual result**: Rule ID (e.g., `ELEC-...` / `DS-...`), whether it is a false positive, missed real defect, or UI/install issue, plus the sanitized report snippet.
  4. **Datasheet reference (if IC-related)**: Exact MPN and official manufacturer PDF URL/revision so any rule fix is anchored in real specs.
- **Where to send feedback**: File a sanitized report via [GitHub Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml).

### Built-In Runnable Test Cases & Expected Results

All 3 built-in EasyEDA Pro `.eprj3` fixtures run in read-only isolated copies (`sourceHashBefore === sourceHashAfter`, zero mutation; raw captures in [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json)):

| Case | Run Command | Expected Deterministic Output | Expected AI Review (`Alibaba-Qwen / qwen-plus`, `v1.0.0`) |
|---|---|---|---|
| **Case 1: 555 + TP4056 Charger** (`examples/case1-555-charger`, 5 parts / 3 nets) | `npm run scan:case1` | **7 findings (`1C / 5H / 1M`)**: `ELEC-IC-UNCONNECTED-POWER` (`U2.EP`), `ELEC-POWER-VOLTAGE-RANGE` (`U1 3V3<4.5V`), `PROTO-USBC-CC-PULLDOWN`, `ELEC-LED-CURRENT-LIMIT`, `ELEC-ISOLATED-COMPONENT` (`R1`), `DS-TP4056-PROG-OPEN`, `DS-NE555-RESET-FLOAT` | `llm review --enable-ai-review`: `raw=3 → accepted=3` (`L3/REVIEW_REQUIRED`: `NE555` floating timing pins, `TP4056 BAT` open, `VBUS` OVP missing) |
| **Case 2: STM32 + CH340 + EEPROM MCU Board** (`examples/case2-mcu-board`, 4 parts / 6 nets) | `npm run scan:case2` | **7 findings (`2C / 2H / 3M`)**: `ELEC-POWER-VOLTAGE-RANGE` (`U1 VDDA=5V`), `ELEC-CROSS-VOLTAGE-DOMAIN` (`UART_5V_TX`), `DS-STM32-BOOT0-FLOAT`, `DS-CH340-V3-DECOUPLE`, `PROTO-I2C-MISSING-PULLUP` (×2), `DFM-UNANNOTATED-DESIGNATOR` (`?`); **Tier-1 controlled fix loop** resolves 3 ops (`?→C2`, `U2.V3`, `U1.BOOT0`) with `verify=PASS` &amp; `2ndPlanOps=0` | `llm review --enable-ai-review`: `raw=3 → accepted=1` (`droppedHallucination=1`, `droppedDuplicate=1`; kept `STM32 VDDA` missing `100nF` decoupling) |
| **Case 3: AMS1117 Buck/LDO Power + PCB DRC** (`examples/case3-buck-power`, 4 parts / 3 nets) | `npm run scan:case3` | **5 findings (`2C / 1H / 1M / 1L`)**: `DERATE-CAP-VOLTAGE` (`C1 10V<12V`), `ELEC-POWER-RAIL-SHORT-RESISTOR` (`R1 1.5mΩ` across `3V3-GND`), `DFM-PCB-DRC-VIOLATION` (6 native PCB DRC items), `DS-LDO-THERMAL-DISSIPATION` (`ΔV=8.7V`), `DFM-JLCPCB-SMT-EXTENDED` | `llm review --enable-ai-review`: `raw=2 → accepted=1` (`droppedDuplicate=1`; kept `AMS1117` output ceramic decoupling) |

Full reproducible multi-vendor logs: **[`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md)** · Full `G1–G5` goal acceptance checklist: **[`docs/ACCEPTANCE_CHECKLIST.md`](docs/ACCEPTANCE_CHECKLIST.md)**.

### Goal Acceptance Summary (`G1–G5`)

| ID | Proposal Goal | `v1.1.0` Status | Verification Entry |
|:---:|---|:---:|---|
| **G1** | Auto-detect `lceda-pro` (V4.1.70+) &amp; extract `.eprj3` netlist/BOM/DRC | **PASS (100%)** | `npm run doctor`, `npm run test:integration` |
| **G2** | Deterministic engine (`>=10` high-risk rules) + cross-datasheet AI semantic review | **PASS (100% — 4 stages, 83 ICs, 18 MCP tools, 698 tests)** | `npm run build --prefix ui && npm test` |
| **G3** | CLI auto-fix &amp; re-verify loop (`>=3` defect classes) | **PASS (100% — 4 Tier-1 ops via `plan→approve→apply→verify`)** | [`evidence/stage-f/case2-approved-fix-verify.json`](evidence/stage-f/case2-approved-fix-verify.json) |
| **G4** | `>=3` runnable `.eprj3` fixtures with `>=90%` high-risk recall | **PASS (100% — 18/18 expected hits on Cases 1–3)** | `npm run scan:case1`, `scan:case2`, `scan:case3` |
| **G5** | Same-version multi-vendor LLM verification (`>=3` vendors) | **5-model DashScope eval added (Qwen / DeepSeek / GLM)**; separate-vendor `case1–3` gate remains `1/3` (`qwen-plus`) | [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) · [`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md) |

---

## 18 MCP Tools & 3 Built-In Prompts

The stdio MCP server (`npm run mcp`) is strictly **read-only / plan-only** — `approve`, `apply`, `fix`, and `shell` are permanently excluded:

| Group | Tools | What They Do |
|---|---|---|
| **Scan &amp; Brief** | `ohmwatch_doctor` · `ohmwatch_scan` · `ohmwatch_investigation_brief` · `ohmwatch_explain` · `ohmwatch_design_brief` | Detect `lceda-pro`; run `SCH/PCB/GBR/SYNC` audits returning `coverage` &amp; `uncoveredIcs`; emit board-level divider/uncovered-IC/anomaly investigation leads; build pre-design guardrail briefs |
| **Circuit &amp; Math** | `ohmwatch_query_circuit` · `ohmwatch_compute_math` | Zero-rescan queries (`overview`, `component`, `net`, `power_tree`, `subcircuit`, `pcb_geometry`, `gerber`, `minimal_repro`, `device_identity`, `lcsc_lookup`) and exact formulas (`voltage_divider`, `buck_fb_vout`, `ldo_thermal`, `mosfet_conduction`, `i2c_pullup`, `led_resistor`, `cap_derating`) |
| **Datasheet &amp; Policy** | `ohmwatch_datasheet_gaps` · `ohmwatch_validate_datasheet_draft` · `ohmwatch_policy_tool` | List uncovered ICs outside the 95 built-in family profiles (83 in published `v1.1.0` builds); validate PDF-grounded JSON drafts with pin dry-run &amp; `strictQuotes`; propose/validate board policies &amp; `unknownRailNets` |
| **Lie-Detector** | `ohmwatch_verify_candidates` · `ohmwatch_validate_findings` | Objective topology, PCB geometry, Gerber layer, datasheet spec-limit, duplicate &amp; prompt-injection verifier (`VERIFIED` / `SUPPORTED_RISK` / `HYPOTHESIS` / `REJECTED`) |
| **Locate, Visual &amp; Plan** | `ohmwatch_locate` · `ohmwatch_export_visual` · `ohmwatch_plan_fix` · `ohmwatch_get_plan` · `ohmwatch_verify` · `ohmwatch_report` | Live EasyEDA Pro highlight/zoom; isolated read-only schematic PNG export for multimodal review; frozen Tier-1 `FixPlan` &amp; verification reports |

**3 Built-In MCP Prompts (`prompts/list` / `prompts/get`)**:
- `ohmwatch_audit_board`: 6-step read-only board audit SOP
- `ohmwatch_debug_symptom`: Evidence-ranked hardware bring-up fault-tree diagnosis
- `ohmwatch_compile_datasheet`: Official PDF → grounded DatasheetConstraintProfile draft workflow

---

## Why Frontier AI Needs OhmWatch

> **In one sentence:** Native ERC/DRC checks whether wires are *drawn and spaced* legally; bare LLMs invent datasheet limits and miss topology faults; OhmWatch anchors strong AI reasoning in deterministic physics and an objective lie-detector.

### Four-Stage Evidence Pipeline (`SCH → PCB → GBR + SYNC`)

| Stage | What It Checks | Explicit Boundary |
|---|---|---|
| **SCH** (Schematic & Cross-Datasheet) | Operating vs. AbsMax rails, cross-voltage-domain IO, backfeed paths, MOSFET body-diode/Vgs drive, DC-DC inductor/FB/bootstrap envelope, isolation ground shorts, open BJT emitters, resistor steady-state power, differential cap derating, USB-C/I2C/UART/CAN rules, **95 built-in IC profiles** (83 in published `v1.1.0` builds) + dynamic datasheet verification | Unnamed voltage nets (e.g., `VDD`, `VBAT`) emit explicit coverage notices instead of fake passes |
| **PCB** (Physical Implementation) | Aggregates native EasyEDA Pro PCB DRC plus footprint pin-pad mismatch, power bottleneck/single-via checks, decoupling loop distance, USB ESD placement order, high-speed return-path vias, switching-noise proximity, HV isolation clearance, thermal vias | Never auto-edits existing PCB layouts; routing/layout fixes stay structured human guidance |
| **GBR** (Gerber / CAM Manufacturing) | Zero-dependency TypeScript RS-274X + Excellon DRL engine (JLCPCB Standard FR-4 baseline): board outline closure, same-net copper-pour merge & foreign-net clearance, annular ring, G85 slot ratio, drill-to-copper clearance, solder mask dam, silkscreen width/over-pad | Negative-polarity layers (`%LPC*%`) or unexpanded macro expressions stay `UNKNOWN` |
| **SYNC** (Cross-Stage Consistency) | `SCH ↔ PCB` (missing/extra components, netlist & footprint consistency) and `PCB ↔ Gerber` (layer count, drill coordinates, board outline with origin/rotation tolerance) | Reports incomplete inputs explicitly rather than assuming match |

### Comparison Against Native ERC/DRC & Bare LLMs

| Real Hardware Defect (Observed on Real Boards) | EasyEDA Native ERC / DRC | Bare LLM (`qwen-plus` Test) | **OhmWatch v1.1.0 (+ Strong AI MCP)** |
|---|:---:|:---:|---|
| **5V CH340 ↔ 3.3V STM32 direct UART connection** | `PASS` | Unreliable | **`[CRITICAL]` Caught** with net, rails &amp; ΔV=1.7V |
| **Reversed Buck freewheeling diode** (`TPS5450 D2: A→PH, K→GND`) | `PASS` | Missed | **`[CRITICAL]` Caught** before power-on short |
| **Internal IC LDO powering external IC** (`BQ25622.REGN → XC6206`) | `PASS` | Missed (`0/3` + `5 FP`) | **`[HIGH]` Caught** across IC families |
| **Buffered DAC capacitive overload / Core VREG tantalum cap** | `PASS` | Invented fake specs | **`[HIGH/MED]` Caught** (`1nF > 100pF`, high-ESR) |
| **LDO input cap deficit / thermal ΔT / cap voltage derating** | `PASS` | Fabricates µF / V limits | **`[CRITICAL/HIGH/MED]` Caught** with datasheet ref |
| **Missing LED resistor / I2C pull-up / floating `BOOT0`/`V3`/`ILIM`** | `PASS` | Inconsistent | **`[HIGH/MED]` Caught** + formula &amp; Tier-1 safe fix |
| **Gerber CAM &amp; `SCH↔PCB↔Gerber` sync + JLCPCB Basic cost hints** | Manual clicks / separate tools | Cannot parse geometry | **Automated offline** with `PASS/FAIL/RISK/UNKNOWN` |

---

## See It In Action

### 1. Dual-Entry Desktop Workbench, Guided Prompts & One-Click MCP AI Handoff

<p align="center">
  <img src="docs/assets/v1.2-ui-overview-en.png" width="49%" alt="OhmWatch Hero Workbench (Offline Scan + 18 MCP Tools)" />
  <img src="docs/assets/v1.2-minidev-hd-zoom-dark.png" width="49%" alt="MiniDev · 4096 px · 1:1" />
</p>

- **Dual Entry in One Screen**: Drop an `.epro2` / `.eprj3` / Gerber archive for zero-setup offline review, or click **Copy MCP Config** / **Copy AI Starter Prompt** to connect Antigravity, Claude Code, Codex, or Cursor in seconds.
- **Datasheet Evidence Chain + Dual Handoff**: Every finding cites the verified IC datasheet section, designator, and net. Use **Hand off to AI (MCP)** (`scanId` + path) or `v1.1.0`'s **Copy Guided Prompt** (divider/thermal, uncovered-IC &amp; anomaly leads), and inspect cross-review side-notes and tool-call evidence directly on cards.

### 2. ⚡ Virtual Power-On & Thermal Lab (Embedded `.epcb2`/`.epro2` Geometry + Auto-Span FLIR)

Instead of guessing footprints or faking rectangular outlines, the offline parser reads embedded **`FOOTPRINT` pads/silkscreen, Layer 11 `BoardOutline` polygons/arcs, `PAD_NET` mappings, and bottom-layer mirrors** directly from EasyEDA Pro files — powering a 4-stage startup timeline, top-down power tree, and live `Ta` / load What-If thermal canvas:

<p align="center">
  <img src="docs/assets/ui-power-on-rev1-en.png" width="49%" alt="STM32F103 MiniDev Rev 1.0 Virtual Power-On Lab (8 Events & FLIR Thermal)" />
  <img src="docs/assets/ui-power-on-rev2-zh.png" width="49%" alt="STM32F103 MiniDev Rev 2.0 Virtual Power-On Lab (0 Events Clean Baseline)" />
</p>

- **Rev 1.0 (Fault State)**: Exact `55.0 × 36.1 mm · 140 PADS` board geometry, `U3 (AMS1117)` FLIR hot spot at `48.0°C`, and **8 startup pathology events** surfaced live (`UART` cross-voltage, missing `I2C` pull-ups, missing `LED` resistor, `LDO` input cap deficit, floating `CH340.V3` & `BOOT0`).
- **Rev 2.0 (Clean Baseline)**: Exact `152 PADS` aligned, **`0` events · green baseline verified**, with healthy passives auto-collapsed.

![OhmWatch Real Audit and Controlled Safe Repair Showcase](docs/assets/ohmwatch-showcase-loop.svg)

#### Offline fallback topology and net focus

Select +3V3 to trace all 19 pins across four regions. The two-column pin list shows the full part number for U1.

![Offline topology and pin list](docs/assets/v1.2-fallback-topology-focus.png)

> The workbench, MiniDev zoom and fallback topology views are v1.2.0 local captures at 1440 × 900.

### 3. End-to-End Real Board Dogfooding: STM32F103 MiniDev (`Rev 1.0 → Rev 2.0`)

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

## Download v1.2.0

**Unpublished candidate.** Local builds produce `OhmWatch_1.2.0_x64_en-US.msi`, `OhmWatch-Portable.zip`, `SHA256SUMS.txt`. [Candidate notes](docs/RELEASE_NOTES_v1.2.0-draft.md) · The table links to the published v1.1.0 builds.

Pre-built **Windows x64** desktop packages bundle the standalone UI, audit engine, embedded Node.js runtime, official offline EasyEDA viewer, and built-in demo boards (**no Node.js installation required**):

| Package | Format | Distribution (`v1.1.0`) |
|---|---|---|
| **Windows MSI Installer (Recommended)** | `.msi` | [Download `OhmWatch_1.1.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch_1.1.0_x64_en-US.msi) |
| **Portable Archive** | `.zip` | [Download `OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch-Portable.zip) |
| **Checksums &amp; Release Notes** | `.txt` / `.md` | [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/SHA256SUMS.txt) · [`RELEASE_NOTES.md`](https://github.com/Austin176/ohmwatch/releases/tag/v1.1.0) · [Prior `releases/v1.0.0` Archive](https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0) |

- **Notes**: Community releases are currently unsigned (`signed=false`) and may trigger Windows SmartScreen on first launch — see [Way 2: Windows Desktop Workbench](#way-2-windows-desktop-workbench-zero-setup--100-offline) for the PowerShell `Get-FileHash` verification snippet and **More info → Run anyway** steps, or run from source via `npm ci && npm run ui` (see [Windows Code Signing &amp; AV Guide](docs/WINDOWS_CODE_SIGNING_AND_AV.md)). Live `.eprj3`/`.epro2` project scans use local EasyEDA Pro (`lceda-pro` V4.1.70+) when available, while offline schematic/PCB/Gerber parsing works without EDA installed.

---

## 95 Built-In IC Family Profiles & Audit Rules

See [interface checks](docs/INTERFACE_RULES.md) and the [sample policy](docs/ohmwatch.i2c.example.json) for offline use. The current unreleased source tree includes **12 more profiles** than the published `v1.1.0` builds (**95** vs. **83**).

[Hardware design checks](docs/HARDWARE_DESIGN.md) cover amplifier bias paths, decoupling returns, rail transients, MOSFET gate charge and PCB flight time. Use the [example policy](docs/ohmwatch.hardware.example.json) with the offline `--hardware` option.

> **95 built-in profiles** (unreleased working tree; **83** in published `v1.1.0` builds) use family matching (`partNumberRegex`) across SKU and package variants. `node src/index.ts knowledge audit-builtin` checks citations, verification metadata and recorded document hashes without fetching or rehashing PDFs. The **generic electrical rules** (USB-C, I2C, UART, CAN/RS-485, bootstrap cap, isolation ground short, BJT open emitter, cap derating, resistor shorts, etc.), **PCB physical checks**, **Gerber/CAM**, **`SCH↔PCB↔Gerber` sync**, and real-geometry parsing work on **any EasyEDA Pro board**, and unlisted ICs can be added dynamically via `--mode dynamic`, `--local-pdf`, or AI-assisted PDF compilation.

### Built-In Datasheet Family Profiles ([`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts) — 95 Family Profiles in Working Tree)

| Category | Built-In ICs | Representative Constraints Checked |
|---|---|---|
| **MCUs, Wireless SoCs &amp; DSPs (16)** | `STM32F1/F4/G0/H7/WLE5`, `CH32V203`, `ESP32-S3/C3/P4/WROOM`, `ESP8266`, `RP2040`, `TMS320F280039C`, `ATtiny1616`, `ATmega328P`, `K230-SOC` | Operating/AbsMax rails, `BOOT0`/`EN`/`CHIP_PU`/`RUN` strap pins, `VCAP`/`VDD`/`VREG` low-ESR ceramic caps, DAC max capacitive load, QFN `EP→GND`, `K230` USB VBUS 30 kΩ detection |
| **LDOs, Vrefs &amp; Power Switches (17)** | `AMS1117-3.3/5.0`, `XC6206`, `XC6220`, `TLV755`, `TLV75733`, `ME6211`, `ME6214`, `SC662K`, `RT9193`, `AP2210`, `L78L12`, `REF2033`, `TPS2553`, `TPS22919`, `LM66200`, `TPS3700` | Min/max `VIN`, dropout undervoltage, thermal dissipation (`RθJA`, ΔV), minimum `Cin`/`Cout`, `EN`/`CE` float, load-switch / ORing protection |
| **DC-DC Converters, Chargers &amp; BMS (21)** | `TP4056`, `BQ25622`, `BQ25185`, `IP5306`, `IP5355`, `XB8886`, `SCT2650`, `TPS5450`, `TPS54302`, `TPS62825-DMQ`, `TPS62825-FIXED`, `TPS62867-RQY`, `TLV62569`, `AP6320X`, `MP1584`, `MP9943`, `SY8089`, `LM2596`, `MT3608`, `TPS61165`, `TPS63900` | `PROG`/`ILIM`/`TS`/`EN`/`FB`/`VOS` open or wrong-net, `REGN` forbidden external load, PowerPAD `EP→GND`, Buck diode polarity, bootstrap cap &amp; feedback envelope |
| **USB, CAN, RS-232/485 &amp; ESD (15)** | `CH340`, `CH343`, `CH224K`, `CP2102N`, `FT232R`, `SL2.1A`, `TUSB320`, `MAX3232`, `TJA1050`, `TJA1051`/`TJA1051-3`, `SN65HVD230`, `SP3485`, `USBLC6`, `RCLAMP0854P` | Discrete 3.3V/5V rails, dual-supply `VIO`, `CH340.V3` &amp; `SL2.1A.VDD33/18` decoupling, CAN/RS485 termination &amp; rails, ESD clamping placement |
| **Motor / Gate Drivers &amp; MOSFETs (6)** | `DRV8833`, `TB6612FNG`, `FD6288`, `AO3400A`, `IRLZ44N`, `IRF540N` | Gate drive `Vgs` headroom, body-diode orientation, bootstrap/VM bulk caps, thermal pad grounding |
| **Sensors, ADCs, Current, OSD, Memory &amp; Timers (17)** | `MPU-6500`, `ICM-42688-P`, `BMP280`, `DPS310`, `IST8310`, `INA219`, `INA226`, `INA228`, `INA139`, `ADS101x`, `ADS111x`, `AT7456E`, `MAX7456`, `W25Q`, `RS128M32-LPDDR3`, `NE555`, `TLC555` | `REGOUT` decoupling &amp; no-external-load, strict 3.3V/3.45V rails, shunt Kelvin sense, I²C `ADDR`/`A0`/`A1` strap checks, LPDDR3 `VREFCA`/`VREFDQ`, `NE555.RESET` float/tie checks |
| **Digital logic (3)** | `SN74LS04`, `SN74HCT04`, `CD4001B` | [DC noise margins, supply limits and I²C example](docs/INTERFACE_RULES.md) |

> **Need an IC outside the 95 built-in family profiles?** Use `--mode dynamic` / `--local-pdf <mpn=file.pdf>`, or let your strong AI call `ohmwatch_datasheet_gaps` → read the real official PDF → validate a JSON draft via `ohmwatch_validate_datasheet_draft(strictQuotes=true)` → run one-time human `datasheet approve` (SHA-256 PDF lock).

### Board-Type Policy & Disclosed Waivers (`ohmwatch.policy.json`)

Ships 5 built-in presets (`mcu-mainboard`, `sensor-breakout`, `power-industrial`, `compact-fc`, `hand-solder-proto`) with `policy init` and `policy validate`. Fatal board-burning rules can never be globally disabled; scoped per-device/per-net `waivers` require an explicit `reason` and are always disclosed in reports.

---

## Real Benchmark & Verification

| Validation Dimension | Scope & Measured Result | Details |
|---|---|---|
| **Offline Automated Suite (current tree)** | **1,143 passed**, 0 failed, 0 skipped (covers 4 offline archive rejection classes, native Claude/Gemini/Azure &amp; loopback local LLM checks, and PR gate tests; core + UI typechecks and UI build green). Excludes real EDA integration tests (`npm run test:integration`). | `npm test` (`node --test tests/*.test.ts`) |
| **Real Headless EDA Integration** | `npm run test:integration` PASS (`case1`, `case2`, `case3` scans + `case2` controlled fix idempotent loop, source SHA-256 unchanged) | [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json) |
| **Batch 2 Blind Benchmark &amp; 5-Model Dual-Engine Eval (`v1.1.0`)** | **6 unseen GitHub boards** (`ext-07..09` Dev `10 TP / 0 FP = 100.0%`; `ext-10..12` one-shot Holdout `24 TP / 8 FP = 75.0%`); `deepseek-v4.1-flash` reached **`88.9%` (`8/9`) precision** with **5 real blindspot catches**; `qwen3.8-flash` **`3/3` complete**; `qwen3.8-max` caught **`7/8` `ext-10` FPs** in cross-review | [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) |
| **Independent Real Open-Source Evaluation** | **18 independent open-source boards** (6 `dev_validation` + 12 unseen `blind_test`, incl. 4 real Gerber ZIPs) + **5 complete (+1 partial) GitHub issue/errata fix pairs**; **32 independently confirmed real defects** (`29 TP / 3 FN / 0 FP`, 90.6% recall; unconfirmed blind alerts isolated strictly as `unconfirmed alerts`, never counted as TP/FP) | [`docs/BENCHMARK.md`](docs/BENCHMARK.md) · [`docs/BLIND_BENCHMARK_PROTOCOL.md`](docs/BLIND_BENCHMARK_PROTOCOL.md) |
| **Bounded Dual-Engine AI Stress Test** | `ext-02-usbhub` (clean baseline: 4 AI hypotheses 100% rejected by deterministic verifier, `0` FP leaks), `ext-01-mppt-charger` (`U6 ILIM OPEN` surfaced as `SUPPORTED_RISK`), `esp32-h2-zigbee.epro2` (61 components, `18,669` tokens, `$0.011418`, `35.0s`) | [`docs/RELEASE_ACCEPTANCE.md`](docs/RELEASE_ACCEPTANCE.md) |
| **Historical 6-Board P2-3 Archive (`v0.7.0`)** | `100.0%` actionable precision (`19 TP / 0 FP`), `100.0%` errata recall (`8 / 8`), `27.73s` avg scan latency, `$0.00` API cost (archived separately as historical sample-specific evidence) | [`benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md) |

### Live AI review on a public board (2026-12-26)

Only Qwen used Alibaba Cloud DashScope directly (**阿里云百炼官方直连**, 197 listed IDs). All seven other models used the same custom HTTPS Chat Completions relay (**经同一自定义 HTTPS 兼容中转路由**, 437 listed IDs). We tested one requested ID per brand, including the specified Flash variants. The IDs are request labels. The relay does not establish official model identity or tier, and we did not verify its upstream routes against each vendor directly. In particular, the catalog listed several Gemini 4 aliases without a Pro designation.

All runs used capacitor v2 and the same [MiniDev Rev1 schematic](showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2) with 27 components and 23 nets. Only the four deterministic failures [addressed in Rev2](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) count toward matches (LED1, U1, U2, U3). Four additional risks are excluded.

| Route | Brand and requested ID | Capacitor v2 | Board JSON by run | Independent matches | Grounded | Board time · tokens in / out or limitation |
|---|---|---|---|---|---|---|
| Direct | Alibaba Cloud · `qwen4-max` | 1/1 · 10.51 s | PASS 3/3 | 3/4 · LED1, U1, U2 | 5/6 | 122.15 s · 14,606 / 11,322 |
| Relay | OpenAI · `gpt-6.3-astra` | 1/1 · 46.72 s | PASS 3/3 | 2/4 · U2, U3 | 2/2 | 51.65 s · 24,096 / 2,493 |
| Relay | xAI · `grok-4.6` | 1/1 · 92.74 s | PASS 3/3 | 4/4 · LED1, U1, U2, U3 | 6/6 | 242.35 s · 15,826 / 19,379 |
| Relay | Anthropic · `claude-opus-5-5` | 1/3 | UNKNOWN 2/3 | — | — | HTTP 502 on round 2, then two capacitor 502s |
| Relay | Google · `gemini-4-neon` | 2/2 | UNKNOWN 0/1 → UNKNOWN 0/1 | — | — | Output limit |
| Relay | DeepSeek · `deepseek-v4.1-flash` | 1/1 · 13.30 s | UNKNOWN 1/3 | — | — | Output limit |
| Relay | Moonshot · `kimi-k3.2-flash` | 2/2 | UNKNOWN 2/2 → PASS 3/3 | 3/4 · LED1, U1, U2 | 5/5 | 60.70 s · 12,764 / 6,191 |
| Relay | MiniMax · `minimax-m4` | 2/2 | UNKNOWN 2/3 → UNKNOWN 0/1 | — | — | Interrupted first run, then HTTP 524 |

### Retest with streaming compatibility changes (2026-12-26)

After fixing SSE empty trailing `finish_reason` overwrites, widening the SSE wire envelope cap to `4 MiB` (while keeping final structured payload caps at `256 KiB` / `64 KiB`), and allowing a single exact ```` ```json ```` fence unwrap, all nine requested models were retested end to end on the final adapter using capacitor v2 and the MiniDev Rev1 fixture. The relay catalog returned HTTP 200 (437 entries); `glm-5.4` also received an Alibaba Cloud DashScope direct comparison (`Direct (Alibaba Cloud)`, 197 entries) because Relay timed out on round 1. Redacted JSON evidence is archived outside the repository in `D:\Codex\outputs\ai-flagship-retest-1226\v3-final\`.

| Route | Requested model | Capacitor v2 | Board JSON | Independent matches | Grounded | Board time · tokens in / out or observed cause |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | PASS · 10.06 s | PASS 3/3 | 4/4 · LED1, U1, U2, U3 | 6/6 | 169.93 s · 21,027 / 8,284 (8 provider attempts via bounded retries) |
| Relay | `claude-fable-5-1` | PASS · 12.19 s | PASS 3/3 | 4/4 · LED1, U1, U2, U3 | 6/6 | 157.88 s · 21,237 / 8,600 (4 provider attempts) |
| Relay | `gpt-6.2-sol` | PASS · 5.10 s | PASS 3/3 | 1/4 · U1 | 3/3 | 73.58 s · 23,559 / 3,802 |
| Relay | `deepseek-v4.1-flash-1214` | FAIL (`0 TP / 1 FP`) · 4.31 s | PASS 3/3 | 3/4 · LED1, U1, U2 | 5/6 | 146.35 s · 14,762 / 27,629 (20,626 reasoning) |
| Relay | `gemini-4-helium` | PASS · 6.77 s | UNKNOWN 2/2 | — | 4/4 | 20.08 s · 8,435 / 2,994 (no tools requested in round 1; 3/4 targets in 1 round) |
| Relay | `minimax-m4` | PASS · 11.12 s | UNKNOWN 1/2 | — | 0/0 | 159.79 s · 12,851 / 7,808 (4,031 reasoning; round 2 inner JSON incomplete) |
| Relay | `gemini-4-neon` | PASS · 17.16 s | UNKNOWN 1/2 | — | 0/0 | 135.24 s · 11,043 / 13,039 (9,236 reasoning; round 2 inner JSON incomplete) |
| Relay | `gemini-4-carbon` | PASS · 43.17 s | UNKNOWN 0/1 | — | 0/0 | 180.09 s · `LLM_TIMEOUT` on round 1 (cap 4,078 out / 3,808 reasoning) |
| Relay | `glm-5.4` | PASS · 30.14 s | UNKNOWN 0/1 | — | 0/0 | 180.12 s · `LLM_TIMEOUT` on round 1 (cap 1,672 out / 1,134 reasoning) |
| Direct (Alibaba Cloud) | `glm-5.4` | PASS · 32.26 s | UNKNOWN 2/3 | — | 5/5 | 443.91 s · `LLM_TIMEOUT` on round 2 (round 1 hit LED1/U1/U2 + cross-review valid) |

All nine Relay models plus the Alibaba Cloud direct comparison completed SSE streaming cleanly (`0` SSE framing or finish-reason errors). Only complete three-call board reviews (`PASS 3/3`) qualify for official independent matches (`guaranteesFabricationSuccess: false`); in an earlier pre-fence/1 MiB pass, `deepseek-v4.1-flash-1214` (cap PASS 4.28 s, board `PASS 3/3` 6/6 grounded), `gemini-4-helium` (`PASS 3/3` 32.20 s, 4/4 grounded), and `minimax-m4` (`PASS 3/3` 229.08 s, 3/3 grounded) also completed `PASS 3/3`, reflecting normal run-to-run variance. The four previously verified baselines (`qwen4-max`, `gpt-6.3-astra`, `grok-4.6`, `kimi-k3.2-flash`) remain unchanged above.

Capacitor fractions show `liveVerified=true` (1 TP, 0 FP, 0 FN) over completed benchmark attempts, including failed requests in the denominator. Each board fraction counts schema-valid replies over requests sent in one run. A dash means no board request or no complete result to score. We capped each model at three runs. The first MiniMax run has no final record, so it is excluded from both fractions. The first Claude run had a failed second call. Rechecking the saved replies by request ID confirmed two valid replies including the cross-review.

Only complete reviews with two independent rounds and one cross-review qualify. Each complete run produced eight cross-review notes, excluded from independent matches. Grounded counts check component, pin and net references. GPT omitted C7 from its U3 evidence, and one Qwen crystal finding referenced U1 pins without listing U1. Results describe one self-designed board and route availability at test time. They cannot establish a platform ranking or guarantee circuit safety.

We retained the original GPT and Qwen v2 runs. Their request formats are unchanged. In v1 both flagged the unspecified supply (1 TP, 1 FP) and requested tools in the last independent round, leaving board reviews `UNKNOWN`. Version 2 specifies an external regulated supply and load and closes tools in the final round. Kimi K3.2 Flash requested no tools on its first run, so only one independent round ran. Both replies were valid, but the board result remained `UNKNOWN` for that run.

To reproduce, set `OHMWATCH_LLM_PROVIDER` and `OHMWATCH_LLM_MODEL` in a separate process for each route. Use `qwen` with `DASHSCOPE_API_KEY`, or `custom` with `OHMWATCH_LLM_API_KEY`, an HTTPS `OHMWATCH_LLM_ENDPOINT` including its version path, and the exact `OHMWATCH_LLM_TRUSTED_HOSTS` entry. Keep credentials outside the repository. The second command authorizes paid requests and transmission of the public fixture's projected facts. Each run checks the model list first and makes at most four generation requests, with no retries or web search.

```bash
node scripts/run-vendor-matrix.mts --mock --json
node scripts/run-vendor-matrix.mts --configured --live --allow-paid --minidev --allow-external-upload --json
```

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

## Security, Privacy & Limitations

- **Default Local &amp; Offline**: Standard scans never upload project files or datasheets, and controlled web search stays **off by default** unless explicitly enabled via `--enable-web-search` or the UI toggle. Public datasheet downloads enforce public IPv4 validation, pinned DNS, redirect limits, timeouts, and size caps ([`docs/RELIABILITY_REVIEW.md`](docs/RELIABILITY_REVIEW.md)).
- **Offline Archive Rejection &amp; Controlled AI Transports**: Offline `.epro2` collection explicitly rejects damaged (`EPRO2_ZIP_DIRECTORY_MISSING`), empty (`OFFLINE_NO_EVIDENCE`), over-limit (`ARCHIVE_TOO_LARGE`), and path-traversal (`EPRO2_UNSAFE_PATH`: `../`, `/`, `C:\`) archives without extraction. Native Claude/Gemini/Azure transports enforce official HTTPS endpoints and TLS verification, while keyless local model endpoints (`ollama`/`lmstudio`/`vllm`) are locked to fixed `127.0.0.1` loopback ports (`11434`/`1234`/`8000`) (live external API/local-model runs pending external verification).
- **Session-Token Auth (`X-OhmWatch-Token`) &amp; ACL Hardening**: Local server and Tauri desktop runs generate a random per-launch Session Token guarding all `/api/*` routes except `/api/health` and `OPTIONS` (media/PDF endpoints accept `?token=`), tighten Tauri CSP, and strip lingering `BUILTIN\Administrators` ACEs on state directories.
- **Strict `UNKNOWN` Alignment &amp; Session-Only Keys**: `assessReviewStatus` emits `ISSUES_FOUND` only for explicit `conclusion === 'FAIL'`, routing missing or `UNKNOWN` conclusions to `evidenceGaps` (`UNKNOWN_FINDING_CONCLUSION`) under `INCOMPLETE`. Keys entered in the UI stay in memory for the current session only; use environment variables (`DEEPSEEK_API_KEY`, etc.) for repeat CLI/desktop usage.
- **EDA & Scope Limits**: Targets EasyEDA Pro (`lceda-pro` V4.1.70+) for `.eprj3`/`.epro`/`.epro2` (`<= 32 MiB`) and standard RS-274X/Excellon Gerber ZIPs. KiCad/Altium adapters are not yet implemented. Static review cannot replace SPICE simulation, thermal chamber measurement, bench bring-up, or SI/PI/EMC compliance testing.
- **Threat Model**: `PathGuard`, HMAC approval locks, prompt-injection filters, and state-directory ACL hardening operate under the current OS user boundary (see [SECURITY.md](SECURITY.md)).

---

## Roadmap

| Horizon | Focus | Status |
|---|---|:---:|
| Current v1.2.0 | 95 IC profiles, grounded PDF retrieval, PR gate template, 1,143 tests | Candidate |
| Published v1.1.0 | Board investigation and cross-review | Released |
| Next v1.2.x | Live API evaluations, external PR trials and Windows signing | Pending |
| **Long-Term (`v2.0+`)** | Multi-EDA adapters (e.g., KiCad) after real-board benchmark parity | **Exploring** |

Full roadmap: **[docs/ROADMAP.md](docs/ROADMAP.md)** · Full history: **[CHANGELOG.md](CHANGELOG.md)**.

---

## Contributing

Contributions are welcome — especially **verified IC datasheet profiles** (backed by official manufacturer PDFs), **open-source benchmark boards**, **false-positive regression tests**, and **deterministic analyzer rules**:

- **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** · **[SECURITY.md](SECURITY.md)**
- [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) · [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml)

---

## License & Dual Licensing

Starting from **`v0.7.0`** (including **`v1.1.0`**), OhmWatch uses a **Dual-Licensing** model:

- **Community Edition (`AGPL-3.0-only`)**: Released under the **[GNU Affero General Public License v3.0](LICENSE)** (`AGPL-3.0-only`). Commercial organizations are welcome to use the Community Edition in commercial environments provided they comply with all `AGPL-3.0-only` terms (including source disclosure obligations).
- **Commercial License**: Organizations requiring closed-source integration, proprietary distribution, or hosted/internal deployment without `AGPL-3.0-only` source-disclosure obligations may obtain an independent commercial license — see **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**.
- **Prior Releases (`<= v0.6.1`)**: Releases `v0.6.1` and earlier remain under the **MIT License** (preserved in Git history/tags) and are not retroactively revoked.
- **Quick Links**: [License (`AGPL-3.0-only`)](LICENSE) · [Commercial Licensing](COMMERCIAL-LICENSING.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) · [Licensing FAQ](docs/legal/LICENSING_FAQ.md) · [CLA Draft](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
