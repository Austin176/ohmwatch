<p align="center">
  <a href="https://github.com/Austin176/ohmwatch">
    <img src="docs/assets/ohmwatch-banner.png" alt="OHMWATCH — Evidence-Grounded Hardware Design Review" width="100%" />
  </a>
</p>

<h1 align="center">OhmWatch</h1>

<p align="center">
  <strong>Evidence-Grounded Hardware Design Review, Offline SPICE Preflight &amp; Frontier-AI MCP Toolkit for EasyEDA Pro</strong><br />
  <em>Don't let fabrication be your first circuit test.</em>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文（完整中文文档）</a> · <strong>#嘉立创EDA AI生态热身赛</strong>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <a href="https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0"><img src="https://img.shields.io/badge/release-v1.3.0-0284C7?style=flat-square" alt="Latest Release v1.3.0" /></a>
  <img src="https://img.shields.io/badge/MCP-22%20Read--Only%20Tools-6366F1?style=flat-square" alt="22 Read-Only MCP Tools" />
  <img src="https://img.shields.io/badge/IC%20Profiles-95%20Families-10B981?style=flat-square" alt="95 Built-In IC Family Profiles" />
  <img src="https://img.shields.io/badge/Simulator-ngspice%2046%20WASM-8B5CF6?style=flat-square" alt="Offline ngspice 46 WASM" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(Zero%20Core%20Deps)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#see-it-in-action"><b>✨ Highlights</b></a> ·
  <a href="#30-second-quick-start"><b>⚡ 30s Quick Start</b></a> ·
  <a href="#why-ohmwatch"><b>Why OhmWatch</b></a> ·
  <a href="#22-read-only-mcp-tools--3-built-in-prompts"><b>MCP Tools</b></a> ·
  <a href="#95-ic-profiles-engineering-rules--safe-repair"><b>Rules &amp; Safe Repair</b></a> ·
  <a href="#benchmarks--multi-model-verification"><b>Benchmarks</b></a> ·
  <a href="#download--releases"><b>Download</b></a>
</p>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/v1.3-hero-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/v1.3-hero-en-light.png" />
    <img src="docs/assets/v1.3-hero-en-dark.png" alt="OhmWatch v1.3.0 Desktop Workbench — Schematic Highlight, 5-State Audit Bar &amp; Plain-Language Guidance" width="100%" />
  </picture>
</p>

<p align="center">
  <sub>Real <code>v1.3.0</code> desktop workbench running offline on <code>STM32F103_MiniDev_Rev1</code> — automatically adapts to your GitHub dark/light theme.</sub>
</p>

---

**OhmWatch** is an offline-first, evidence-grounded hardware design review workbench, SPICE preflight simulator, and **22-tool read-only MCP server** built for **EasyEDA Pro** (`.epro2`, `.epro`, `.eprj3`) and **Gerber / Excellon CAM** packages.

- **For Makers &amp; Hardware Beginners:** Drop a board file with zero CLI setup, toggle **Plain** mode for jargon-free *"what breaks if unfixed / how to fix"* explanations, try the built-in **Rev1 → Rev2** guided board, or export a single self-contained HTML report to share with reviewers.
- **For Practicing Hardware Engineers:** Catch board-killing bugs that pass native ERC/DRC — cross-voltage UART direct connections, reversed Buck diodes, under-rated caps, floating strap pins, missing-via layer-transition opens, Gerber annular-ring/slot errors, and `SCH ↔ PCB ↔ Gerber` mismatches — backed by **95 IC family profiles**, **25 engineering rules**, **offline `ngspice 46` WASM simulation**, and a **3-stage anti-smoke bring-up checklist**.
- **For Frontier AI Agents (Antigravity, Claude Code, Codex, Cursor):** Instead of weak built-in LLM wrappers, connect your strongest model via standard **stdio MCP** (`22 read-only/plan tools + 3 prompts` + [`SKILL.md`](SKILL.md)) so AI audits real netlists, verifies official PDFs, and runs every candidate through an objective counter-evidence lie-detector.

> **Engineering Honesty (`guaranteesFabricationSuccess: false`):** OhmWatch is a pre-tapeout verification aid, **not** a manufacturing sign-off authority. Every stage (`SCH`, `PCB`, `GBR`, `SYNC`) explicitly separates `PASS`, `FAIL`, `RISK`, `UNKNOWN`, and `NOT_APPLICABLE`. Missing datasheets, ambiguous power net names (such as a bare `VCC` without a known voltage), or unsupported Gerber negative polarity are reported as `UNKNOWN` — never disguised as green checkmarks. Zero findings does not certify hardware safety.

---

## See It In Action

### 1. Virtual Power-On &amp; Real-Geometry FLIR Thermal Lab

Rather than guessing boxes or faking layouts, OhmWatch parses embedded **EasyEDA Pro `FOOTPRINT` pads, Layer 11 `BoardOutline` polygons/arcs, `PAD_NET` mappings, and bottom-layer mirrors** directly offline — rendering a 4-stage startup timeline (`0 ms → 1 ms → 10 ms → 10 s Thermal Steady`), a top-down power tree with ESD backfeed arcs, and live `Ta` / load What-If thermal sliders:

<p align="center">
  <img src="docs/assets/v1.3-poweron-en-dark.png" alt="OhmWatch v1.3.0 Virtual Power-On &amp; Real-Geometry FLIR Thermal Lab" width="100%" />
</p>

- **Real Board Geometry (`55.0 × 36.1 mm · 140 PADS`):** Spots `U3 (AMS1117)` thermal concentration (`48.0 °C`), cross-voltage `5V ↔ 3.3V` backfeed paths (`ΔV = 1.7 V`), and 8 startup pathology events before you ever apply bench power.

---

### 2. Built-In Offline SPICE Simulator (`ngspice 46 · WASM`) &amp; DC Preflight

Run transient, AC, DC sweep, and operating-point simulations **100% locally in WebAssembly** with interactive schematic editing and multi-channel oscilloscope probes — or run CLI/desktop `--sim-preflight` DC checks directly on EasyEDA Pro schematics:

<p align="center">
  <img src="docs/assets/v1.3-circuit-sim-en-dark.png" alt="OhmWatch v1.3.0 Built-In Offline ngspice 46 WASM Circuit Simulator &amp; Scope" width="100%" />
</p>

- **Explicit Instance Values First:** Offline `.epro` / `.epro2` / `.eprj3` imports honor explicit schematic instance values first (e.g., `R010` → `0.01 Ω`, `104` → `100 nF`) and flag library-default mismatches so you can verify your assembly BOM. Solver convergence checks listed operating conditions only — full-board functionality remains honestly `UNKNOWN`.
- **Map Unfamiliar Parts With Your Own AI (Zero API Key Needed):** Under **Circuit → EasyEDA Pro → Map models with your AI**, copy a sanitized batch of unmapped parts to any external AI, paste back the JSON, run **Check locally** (validating pin order/connectivity against your datasheet for local subcircuits or R/C/L/current-sink equivalents), and **Run in place** without mutating the source project.

---

### 3. Offline Gerber / CAM Viewer, Missing-Via Open-Circuit &amp; Cross-Stage Sync

Drop a standalone Gerber `.zip` or pair it with an EasyEDA Pro project. OhmWatch's zero-dependency TypeScript **RS-274X + Excellon DRL** engine renders multi-layer copper, solder mask, silkscreen, and plated slots against the **JLCPCB Standard FR-4** baseline — and flags both Gerber open circuits (`GBR-NET-OPEN`) and offline PCB missing-via layer-transition opens (`PCB-NET-OPEN`):

<p align="center">
  <img src="docs/assets/v1.3-gerber-en-dark.png" alt="OhmWatch v1.3.0 Offline Gerber &amp; Excellon CAM Viewer" width="100%" />
</p>

- **Cross-Stage Consistency (`SCH ↔ PCB ↔ Gerber`):** Verifies missing/extra parts, netlist/footprint parity, layer counts, drill coordinates, and board outlines (with origin/rotation tolerance). Truncated or empty Gerber files can never produce a false sync pass.

---

### 4. 3-Stage Anti-Smoke Bring-Up Checklist

Turn your audit into an actionable lab bench work order ordered by your board's real power tree: **Stage 0 (Power-Off Visual &amp; Rail-to-GND Shorts)** → **Stage 1 (Current-Limited Rails)** → **Stage 2 (Clock / Reset / Bus)**:

<p align="center">
  <img src="docs/assets/v1.3-bringup-en-dark.png" alt="OhmWatch v1.3.0 3-Stage Anti-Smoke Bring-Up Checklist with Exact PCB Pad Coordinates" width="100%" />
</p>

- **Exact Probe Pad Coordinates:** Automatically recommends large, easy-to-probe pads (e.g. `D1.2 · Top · (12.88, 23.88 mm)`) with continuity thresholds (`≥ 10 Ω`), interactive **Locate**, **Fault Tree**, live measurement logging, and 1-click **Export MD / JSON**.

---

### 5. Beginner-Friendly Plain Mode, Guided Rev1 → Rev2 Walkthrough &amp; Single-File HTML

- **Plain Language Toggle (`Plain` / `通俗说明`):** Translates dense rule codes into clear *"What happens if unfixed"* + *"How to fix step by step"* guidance for makers and students.
- **Built-In Rev1 → Rev2 Teaching Board:** Click **One-Click Scan** on launch to inspect real faults on `Rev1`, review fixes, and click **Compare with Rev2** to see every defect cleared to zero.
- **Single-File Offline HTML Report (`--out-html`):** Export a completely self-contained, zero-external-link interactive HTML report (available in English and Chinese) that teammates can double-click and review without installing anything.
- **Multi-Board &amp; Hash-Bound Waivers:** Multi-board projects are audited one board at a time; workbench waivers bind to `(findingKey, evidenceHash)` and automatically require re-confirmation whenever underlying evidence changes.

---

### 6. End-to-End Real Board Dogfooding: STM32F103 MiniDev (`Rev 1.0 → Rev 2.0`)

To validate the full `design → export .epro2 → OhmWatch audit → fix → clean re-scan` loop, we built a `55 mm × 36 mm` 2-layer STM32F103C8T6 board in EasyEDA Pro V4.1.126 *(self-authored dogfooding showcase — kept strictly separate from the independent third-party benchmarks below)*:

| Real Capture | Rev 1.0 (Before Audit — Native ERC `PASS`) | Rev 2.0 (After Fixes — `0` Findings) |
|---|---|---|
| **Schematic Export** | <img src="showcase/stm32f103-minidev/images/01_rev1_schematic.png" width="380" alt="STM32F103 MiniDev Rev 1.0 Schematic" /> | <img src="showcase/stm32f103-minidev/images/05_rev2_schematic.png" width="380" alt="STM32F103 MiniDev Rev 2.0 Schematic" /> |
| **PCB 2D / 3D** | <img src="showcase/stm32f103-minidev/images/04_rev1_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 3D" /> | <img src="showcase/stm32f103-minidev/images/07_rev2_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 3D" /> |
| **Native ERC / PCB DRC** | SCH `PASS` / PCB **20 violations** | SCH `PASS` / PCB **`0` violations** |
| **OhmWatch Dual-Mode Scan** | **9 real defects (`2C / 5H / 2M / 0 FP`)** | **`0` findings (`.eprj3` &amp; `.epro2` clean)** |

Full walkthrough and raw reports: [DESIGN_AND_AUDIT_WALKTHROUGH.md](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [Rev 1 Report](showcase/stm32f103-minidev/reports/rev1_eprj3_scan.md) · [Rev 2 Clean Report](showcase/stm32f103-minidev/reports/rev2_eprj3_scan.md) · [USB-C Diff Sync Lab](showcase/usb-diff-sync-lab/).

---

## 30-Second Quick Start

Pick the workflow that matches how you work:

| Who You Are | Recommended Path | Setup |
|---|---|---|
| **🖥️ Hardware Engineer / Maker** | Install **Windows MSI / Portable ZIP**, drop `.epro2` / `.eprj3` / Gerber `.zip` | `~30s` (Zero CLI) |
| **🤖 AI Power User** (Antigravity / Claude Code / Codex / Cursor) | Connect **22-tool MCP + `SKILL.md`** and audit/debug in one prompt | `~10s` |
| **⚙️ Developer / CI Automation** | Run **CLI** or drop in [`templates/lceda-pr/`](templates/lceda-pr/README.md) PR gate | `~10s` |

### Path 1: Windows Desktop App (Zero CLI · 100% Offline)

1. **Download Latest Published Release ([`v1.3.0`](https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0)):** Get [`OhmWatch_1.3.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch_1.3.0_x64_en-US.msi) (recommended) or [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch-Portable.zip) together with [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/SHA256SUMS.txt). Bundles the embedded Node.js runtime and offline viewer — **no Node.js or API key required**.
   ```powershell
   Get-FileHash .\OhmWatch_1.3.0_x64_en-US.msi -Algorithm SHA256
   ```
   > **Unsigned Community Build Notice (`signed=false`):** Community builds are currently unsigned and may trigger Windows SmartScreen on first launch. Verify `SHA256SUMS.txt` first, then click **More info → Run anyway** — or run the latest `v1.3.0` directly from source via `npm ci && npm run ui` ([Windows Code Signing &amp; AV Guide](docs/WINDOWS_CODE_SIGNING_AND_AV.md)).
2. **Open Any Board:** Click the built-in MiniDev demo board or drop an `.epro2` / `.eprj3` / Gerber `.zip`. Offline parsing works without EasyEDA Pro installed; local `lceda-pro` (V4.1.70+) unlocks live highlight/zoom and native DRC enrichment.

### Path 2: Drive OhmWatch from Frontier AI (MCP + `SKILL.md`)

```mermaid
flowchart LR
  User["User (One Prompt)"] --> AI["Frontier AI (Gemini / Claude / Codex / Cursor)"]
  AI <-->|"MCP (22 Read-Only/Plan Tools + 3 Prompts)"| Engine["OhmWatch Deterministic Engine (SCH / PCB / GBR / SYNC)"]
  Engine --> Verify["Evidence Lie-Detector (Topology + Spec + Dedupe)"]
  Verify --> EDA["Live EasyEDA Locate + Human-Approved Isolated Fix"]
```

**Option A — Zero-Setup One-Prompt Install** *(paste straight into your AI agent)*:

```text
Clone https://github.com/Austin176/ohmwatch locally, verify Node.js >= 22.18, run npm ci and npm run doctor, then run node src/index.ts mcp --print-config to register OhmWatch in your MCP servers and load the repo's SKILL.md. Verify connectivity with ohmwatch_doctor when done.
```

**Option B — Manual MCP Registration** *(or click **Copy MCP Config** inside the desktop app)*:

```bash
node src/index.ts mcp --print-config
```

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

**Try These Prompts** *(load [`SKILL.md`](SKILL.md) to unlock the 6-step read-only audit SOP)*:

| Goal | Copy &amp; Send to Your AI |
|---|---|
| **Full Board Audit** | `Audit ./my_board.epro2 with OhmWatch in read-only mode (do not modify source files). Check uncovered ICs against real official PDFs, run every new finding through ohmwatch_verify_candidates, and highlight the most critical part in EasyEDA Pro.` |
| **Bring-Up Debug** | `My ./my_board.epro2 pulls 3V3 down to 1.8V and U2 gets hot. Use OhmWatch power_tree, subcircuit, and math tools to rank causes and tell me the next best multimeter/scope measurement.` |
| **Pre-Design Brief** | `I am designing a 4-layer STM32F103 + CH340C + AMS1117-3.3 board with USB-C and I2C. Generate a pre-design guardrail brief via ohmwatch_design_brief first.` |

### Path 3: Source, CLI, Offline Preflight &amp; External PR Gate (`Node.js >= 22.18`)

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm ci && npm ci --prefix ui

# Verify environment, build UI, run full offline test suite (no EasyEDA required)
npm run doctor && npm run build --prefix ui && npm test && npm run typecheck

# 1-line offline scan (JSON / Markdown / standalone interactive HTML / local DC SPICE preflight)
node src/index.ts scan --offline --project examples/case1-555-charger --json
node src/index.ts scan --offline --sim-preflight --project ./my_board.epro2 --out-md report.md --out-html report.html
node src/index.ts scan --project ./my_board.epro2 --gerber ./gerbers.zip --stage ALL --fab jlcpcb-fr4 --out-md full-report.md

# Revision diff, pre-design guardrail brief, policy init, uncovered IC gaps & hardware rules
node src/index.ts diff --base ./rev1.epro2 --head ./rev2.epro2 --offline --out-md diff.md
node src/index.ts brief --chips STM32F103C8T6,CH340C,AMS1117-3.3 --preset mcu-mainboard --interfaces usb-c,i2c --layers 4
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts datasheet gaps --project ./my_board.epro2
node scripts/check-interfaces.mjs --hardware --project ./my_board.epro2 --policy docs/ohmwatch.hardware.example.json

# External EasyEDA Pro PR review CI gate (see templates/lceda-pr/README.md)
node templates/lceda-pr/ohmwatch-gate.mts --report report.json

# Controlled dual-model deep review (supports Anthropic / Gemini / OpenAI / Azure / Ollama / LM Studio / vLLM)
node src/index.ts scan --project ./my_board.epro2 --ai-brief --out-md report.md
node src/index.ts scan --project ./my_board.epro2 --mode deep --ai --cross-review-model qwen3.8-max
```

> Offline scans skip native EasyEDA Pro DRC; run native DRC separately inside the editor.

---

## Why OhmWatch

> **In one sentence:** Native ERC/DRC checks whether wires are *drawn and spaced* legally; bare LLMs invent datasheet limits and miss topology faults; OhmWatch anchors strong AI reasoning in deterministic physics and an objective lie-detector.

### Compared to Native ERC/DRC &amp; Bare LLMs

| Real Hardware Defect (Observed on Real Boards) | EasyEDA Native ERC / DRC | Bare LLM (`qwen-plus` Test) | **OhmWatch (+ Frontier AI MCP)** |
|---|:---:|:---:|---|
| **5V CH340 ↔ 3.3V STM32 direct UART connection** | `PASS` | Unreliable | **`[CRITICAL]` Caught** with net, rails &amp; `ΔV = 1.7 V` |
| **Reversed Buck freewheeling diode** (`TPS5450 D2: A→PH, K→GND`) | `PASS` | Missed | **`[CRITICAL]` Caught** before power-on short |
| **Internal IC LDO powering external IC** (`BQ25622.REGN → XC6206`) | `PASS` | Missed (`0/3` + `5 FP`) | **`[HIGH]` Caught** across IC families |
| **Missing via on Top↔Bottom layer transition** | Easy to miss w/o DRC | Cannot parse copper | **`PCB-NET-OPEN` / `GBR-NET-OPEN`** caught offline |
| **Ambiguous bare `VCC` net with unknown voltage** | `PASS` | Guesses 3.3 V / 5 V | **Explicit `UNKNOWN` voltage** prompt to specify rail |
| **LDO input cap deficit / thermal ΔT / cap voltage derating** | `PASS` | Fabricates µF / V limits | **`[CRITICAL/HIGH/MED]` Caught** with datasheet ref |
| **Gerber CAM &amp; `SCH↔PCB↔Gerber` sync + JLCPCB Basic cost hints** | Manual / separate tools | Cannot parse geometry | **Automated offline** with 5-state honest verdicts |

### Four-Stage Evidence Pipeline (`SCH → PCB → GBR + SYNC`)

| Stage | What It Checks | Explicit Boundary |
|---|---|---|
| **SCH** *(Schematic &amp; Cross-Datasheet)* | Operating vs. AbsMax rails, cross-voltage-domain IO, backfeed paths, MOSFET body-diode/Vgs drive, DC-DC inductor/FB/bootstrap envelope, isolation ground shorts, open BJT emitters, resistor power, differential cap derating, USB-C/I²C/UART/CAN rules, **95 built-in IC profiles** + dynamic PDF verification | Unspecified voltage nets (e.g., bare `VCC`, `VDD`, `VBAT`) emit explicit unknown-voltage notices instead of fake passes |
| **PCB** *(Physical Implementation)* | Aggregates native EasyEDA Pro PCB DRC plus offline missing-via layer-transition open checks (`PCB-NET-OPEN`), footprint pin-pad mismatch, bottom-mounted through-hole headers (`PCB-BOTTOM-CONNECTOR`), power bottlenecks, decoupling loop distance, USB ESD order, return vias, HV clearance, thermal vias | Never auto-edits existing PCB layouts; routing/layout fixes remain structured human guidance |
| **GBR** *(Gerber / CAM Manufacturing)* | Zero-dependency TypeScript RS-274X + Excellon DRL engine (JLCPCB Standard FR-4 baseline): board outline closure, copper-pour merge &amp; foreign-net clearance, `GBR-NET-OPEN`, annular ring, G85 slot ratio, drill-to-copper clearance, solder mask dam, silkscreen width/over-pad | Negative-polarity layers (`%LPC*%`) or unexpanded macro expressions stay `UNKNOWN` |
| **SYNC** *(Cross-Stage Consistency)* | `SCH ↔ PCB` (missing/extra parts, netlist &amp; footprint parity) and `PCB ↔ Gerber` (layer count, drill coordinates, board outline with origin/rotation tolerance) | Incomplete or truncated inputs never produce a false sync pass |

---

## 22 Read-Only MCP Tools &amp; 3 Built-In Prompts

The stdio MCP server (`npm run mcp`, also shipped as a runnable standalone script in desktop bundles) is strictly **read-only / plan-only** — `approve`, `apply`, `fix`, and `shell` are permanently excluded:

| Group | Tools | What They Do |
|---|---|---|
| **Scan &amp; Brief (5)** | `ohmwatch_doctor` · `ohmwatch_scan` · `ohmwatch_investigation_brief` · `ohmwatch_explain` · `ohmwatch_design_brief` | Detect `lceda-pro`; run `SCH/PCB/GBR/SYNC` audits returning `coverage` &amp; `uncoveredIcs`; emit board-level divider/uncovered-IC leads; generate pre-design guardrail briefs |
| **Circuit &amp; Math (2)** | `ohmwatch_query_circuit` · `ohmwatch_compute_math` | Zero-rescan queries (`overview`, `component`, `net`, `power_tree`, `subcircuit`, `pcb_geometry`, `gerber`, `minimal_repro`, `device_identity`, `lcsc_lookup`) and exact formulas (`voltage_divider`, `buck_fb_vout`, `ldo_thermal`, `mosfet_conduction`, `i2c_pullup`, `led_resistor`, `cap_derating`) |
| **Datasheet &amp; Policy (3)** | `ohmwatch_datasheet_gaps` · `ohmwatch_validate_datasheet_draft` · `ohmwatch_policy_tool` | List uncovered ICs outside the 95 built-in profiles; validate PDF-grounded JSON drafts with pin dry-run &amp; `strictQuotes`; propose/validate board policies &amp; `unknownRailNets` |
| **Evidence Lie-Detector (2)** | `ohmwatch_verify_candidates` · `ohmwatch_validate_findings` | Objective topology, PCB geometry, Gerber layer, datasheet spec-limit, duplicate &amp; prompt-injection verifier (`VERIFIED` / `SUPPORTED_RISK` / `HYPOTHESIS` / `REJECTED`) |
| **Locate, Visual &amp; Plan (6)** | `ohmwatch_locate` · `ohmwatch_export_visual` · `ohmwatch_plan_fix` · `ohmwatch_get_plan` · `ohmwatch_verify` · `ohmwatch_report` | Live EasyEDA Pro highlight/zoom; isolated read-only schematic PNG export for multimodal review; frozen Tier-1 `FixPlan` &amp; verification reports |
| **Diff, BOM, What-If &amp; Bring-Up (4)** | `ohmwatch_diff_revisions` · `ohmwatch_bom_costdown` · `ohmwatch_whatif_preview` · `ohmwatch_bringup_plan` | Compare two revisions; screen JLCPCB Basic passive alternatives (without fabricating live price/stock); preview passive/DNP edits in memory; generate 3-stage anti-smoke bring-up checklists with probe pads |

**3 Built-In MCP Prompts (`prompts/list` / `prompts/get`):**
- `ohmwatch_audit_board` — 6-step read-only board audit SOP
- `ohmwatch_debug_symptom` — Evidence-ranked hardware bring-up fault-tree diagnosis
- `ohmwatch_compile_datasheet` — Official PDF → grounded `DatasheetConstraintProfile` draft workflow

---

## 95 IC Profiles, Engineering Rules &amp; Safe Repair

### Reference Guides &amp; Policy Templates

- **[Engineering Rules &amp; Provenance (25 Rules)](docs/ENGINEERING.md)** ([example policy](docs/engineering.example.json)) · **[Hardware Design Rules](docs/HARDWARE_DESIGN.md)** ([example](docs/ohmwatch.hardware.example.json)) · **[Interface Compatibility Rules](docs/INTERFACE_RULES.md)** ([example](docs/ohmwatch.i2c.example.json)) · **[External EasyEDA PR Review CI Template](templates/lceda-pr/README.md)**

### 95 Built-In IC Family Profiles ([`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts))

Matches SKU and package variants via `partNumberRegex` (`node src/index.ts knowledge audit-builtin` verifies citations, verification metadata, and recorded hashes without network access). Generic electrical, PCB, Gerber, and sync rules work on **any EasyEDA Pro board**, and unlisted ICs can be added dynamically via `--mode dynamic`, `--local-pdf`, or AI-assisted PDF compilation (`strictQuotes=true` + human `datasheet approve` with SHA-256 PDF lock).

| Category | Built-In IC Families (95 Total) | Representative Constraints Checked |
|---|---|---|
| **MCUs, Wireless SoCs &amp; DSPs (16)** | `STM32F1/F4/G0/H7/WLE5`, `CH32V203`, `ESP32-S3/C3/P4/WROOM`, `ESP8266`, `RP2040`, `TMS320F280039C`, `ATtiny1616`, `ATmega328P`, `K230-SOC` | Operating/AbsMax rails, `BOOT0`/`EN`/`CHIP_PU`/`RUN` straps, `VCAP`/`VDD`/`VREG` low-ESR ceramic caps, DAC capacitive limits, QFN `EP→GND`, `K230` VBUS detection |
| **LDOs, Vrefs &amp; Power Switches (17)** | `AMS1117-3.3/5.0`, `XC6206`, `XC6220`, `TLV755`, `TLV75733`, `ME6211`, `ME6214`, `SC662K`, `RT9193`, `AP2210`, `L78L12`, `REF2033`, `TPS2553`, `TPS22919`, `LM66200`, `TPS3700` | Min/max `VIN`, dropout undervoltage, thermal dissipation (`RθJA`, `ΔV`), minimum `Cin`/`Cout`, `EN`/`CE` float, load-switch / ORing protection |
| **DC-DC Converters, Chargers &amp; BMS (21)** | `TP4056`, `BQ25622`, `BQ25185`, `IP5306`, `IP5355`, `XB8886`, `SCT2650`, `TPS5450`, `TPS54302`, `TPS62825-DMQ/FIXED`, `TPS62867-RQY`, `TLV62569`, `AP6320X`, `MP1584`, `MP9943`, `SY8089`, `LM2596`, `MT3608`, `TPS61165`, `TPS63900` | `PROG`/`ILIM`/`TS`/`EN`/`FB`/`VOS` open or wrong-net, `REGN` forbidden external load, PowerPAD `EP→GND`, Buck diode polarity, bootstrap cap &amp; feedback envelope |
| **USB, CAN, RS-232/485 &amp; ESD (15)** | `CH340`, `CH343`, `CH224K`, `CP2102N`, `FT232R`, `SL2.1A`, `TUSB320`, `MAX3232`, `TJA1050`, `TJA1051`/`TJA1051-3`, `SN65HVD230`, `SP3485`, `USBLC6`, `RCLAMP0854P` | Discrete 3.3V/5V rails, dual-supply `VIO`, `CH340.V3` &amp; `SL2.1A.VDD33/18` decoupling, CAN/RS485 termination &amp; rails, ESD placement order |
| **Motor / Gate Drivers &amp; MOSFETs (6)** | `DRV8833`, `TB6612FNG`, `FD6288`, `AO3400A`, `IRLZ44N`, `IRF540N` | Gate drive `Vgs` headroom, body-diode orientation, bootstrap/VM bulk caps, thermal pad grounding |
| **Sensors, ADCs, Current, OSD, Memory &amp; Timers (17)** | `MPU-6500`, `ICM-42688-P`, `BMP280`, `DPS310`, `IST8310`, `INA219`, `INA226`, `INA228`, `INA139`, `ADS101x`, `ADS111x`, `AT7456E`, `MAX7456`, `W25Q`, `RS128M32-LPDDR3`, `NE555`, `TLC555` | `REGOUT` decoupling &amp; no-external-load, strict 3.3V/3.45V rails, Kelvin sense, I²C `ADDR`/`A0`/`A1` straps, LPDDR3 `VREFCA`/`VREFDQ`, `NE555.RESET` float checks |
| **Digital Logic (3)** | `SN74LS04`, `SN74HCT04`, `CD4001B` | [DC noise margins, supply limits &amp; I²C example](docs/INTERFACE_RULES.md) |

### Board Policy &amp; Controlled Tier-1 Safe Repair Loop

OhmWatch ships 5 built-in board presets (`mcu-mainboard`, `sensor-breakout`, `power-industrial`, `compact-fc`, `hand-solder-proto`). Fatal board-burning rules can never be globally disabled; scoped `waivers` require an explicit `reason` and bind to `(findingKey, evidenceHash)`.

For deterministic schematic fixes, OhmWatch enforces a **strictly gated, non-destructive Tier-1 repair loop** over EasyEDA Pro's official `SCH_Source*` CLI API and `waitForPersistReady` barrier. Legacy unapproved `ohmwatch fix` and MCP `ohmwatch_fix` are permanently disabled (`MIGRATION_REQUIRED`).

```bash
# 1. Generate a frozen deterministic FixPlan (auto-sniffs 0402/0603/0805 & LCSC Basic C-numbers)
node src/index.ts plan --project ./examples/case2-mcu-board [--kinds assign_designator,attach_pin_passive] [--pkg 0603]

# 2. Interactive human confirmation in a real TTY (single-use HMAC lock; no -y bypass; never exposed in MCP)
node src/index.ts approve --plan <PLAN_ID>

# 3. Execute ONLY inside an isolated copy (before/after SHA-256 lock on source); export fixed .epro2 & PNG
node src/index.ts apply --plan <PLAN_ID> --export-epro2 --export-png

# 4. Independent second-pass verification asserting 100% of non-target pins unchanged & 0 new regressions
node src/index.ts verify --run <RUN_ID>
```

> Allowed Tier-1 operations (4 only): `assign_designator`, `ground_exposed_pad`, `attach_pin_passive` (`STM32 BOOT0` 10 kΩ, `CH340(5V) V3` 100 nF, `Type-C CC1/CC2` 5.1 kΩ), and `add_i2c_pullup` (confirmed single valid rail `≤ 5.5 V`, `4.7 kΩ`/`2.2 kΩ`). Existing PCB layouts are never auto-modified (`pcbSyncRequired` is emitted instead).

---

## Benchmarks &amp; Multi-Model Verification

### Verification Summary

| Validation Dimension | Scope &amp; Measured Result | Details |
|---|---|---|
| **Offline Automated Suite (`v1.3.0`)** | **1,646 passed**, `0` failed, `5` optional PDN tests skipped (missing optional `scipy`/`shapely`) — verified across **Ubuntu &amp; Windows × Node 22 &amp; Node 24** in GitHub Actions, plus core/UI typechecks, UI/server builds, PR gate (`9/9`), and Rust `cargo check --locked`. Excludes live EDA integration (`npm run test:integration`). | `npm test` (`node --test tests/*.test.ts`) |
| **Real Headless EDA Integration** | `npm run test:integration` PASS (`case1`–`case3` scans + `case2` controlled fix idempotent loop, source SHA-256 unchanged) | [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json) |
| **Batch 2 Blind Benchmark &amp; 5-Model Dual-Engine Eval (`v1.1.0`)** | **6 unseen GitHub boards** (`ext-07..09` Dev `10 TP / 0 FP = 100.0%`; `ext-10..12` one-shot Holdout `24 TP / 8 FP = 75.0%`); `deepseek-v4.1-flash` reached **`88.9%` (`8/9`) precision** with **5 real blindspot catches**; `qwen3.8-flash` **`3/3` complete**; `qwen3.8-max` caught **`7/8` `ext-10` FPs** in cross-review | [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) |
| **Independent Open-Source Board Evaluation** | **18 independent open-source boards** (6 `dev_validation` + 12 unseen `blind_test`, incl. 4 real Gerber ZIPs) + **5 complete (+1 partial) GitHub issue/errata fix pairs**; **32 independently confirmed defects** (`29 TP / 3 FN / 0 FP`, 90.6% recall; unconfirmed blind alerts isolated strictly as `unconfirmed alerts`) | [`docs/BENCHMARK.md`](docs/BENCHMARK.md) · [`docs/BLIND_BENCHMARK_PROTOCOL.md`](docs/BLIND_BENCHMARK_PROTOCOL.md) |
| **Bounded Dual-Engine AI Stress Test** | `ext-02-usbhub` (clean baseline: 4 AI hypotheses 100% rejected by deterministic verifier, `0` FP leaks), `ext-01-mppt-charger` (`U6 ILIM OPEN` surfaced as `SUPPORTED_RISK`), `esp32-h2-zigbee.epro2` (61 parts, `18,669` tokens, `$0.0114`, `35.0 s`) | [`docs/RELEASE_ACCEPTANCE.md`](docs/RELEASE_ACCEPTANCE.md) |

### Native Streaming Multi-Platform Evaluation · 26 December 2026

We ran capacitor v2 and the public [MiniDev Rev1 schematic](showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2) through the same controlled gateway. Direct uses Alibaba Cloud DashScope; Relay uses an operator-approved HTTPS endpoint. Model IDs identify requests and do not certify upstream identity. For small Gemini streaming probes on reasoning-capable models, set `OHMWATCH_LLM_REASONING_EFFORT=low` explicitly (visible + thought tokens share the output limit).

| Route | Requested Model | Protocol | Reasoning | Capacitor | Board · Valid / Requests | Independent Matches |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | Anthropic Messages SSE | budget 2048 | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `claude-fable-5-1` | Anthropic Messages SSE | budget 2048 | UNKNOWN | UNKNOWN 3/3 | — |
| Relay | `gemini-4-neon` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `gemini-4-carbon` | Gemini GenerateContent SSE | medium | PASS | UNKNOWN 0/1 | — |
| Relay | `gemini-4-helium` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `gpt-6.3-astra` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **2/4** · LED1, U1 |
| Relay | `gpt-6.2-sol` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **1/4** · U1 |
| Relay | `deepseek-v4.1-flash-1214` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `minimax-m4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **2/4** · U1, U2 |
| Relay | `glm-5.4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Direct (DashScope) | `glm-5.4` | OpenAI Chat SSE | default | UNKNOWN | UNKNOWN — | — |
| Relay | `grok-4.6` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **1/4** · LED1 |
| Relay | `kimi-k3.2-flash` | OpenAI Chat SSE | default | PASS | PASS 2/2 | **2/4** · LED1, U2 |
| Direct (DashScope) | `qwen4-max` | OpenAI Chat SSE | thinking_budget 2048 | PASS | UNKNOWN 3/3 | — |

> **Scoring &amp; Identity Notes:** `claude-fable-5-1` echoed `claude-opus-5-5` on all calls and is unscored. Direct GLM failed schema validation on the capacitor task; Carbon timed out without HTTP 524; Qwen returned 3 structurally valid replies but did not complete the board review. Matches count grounded independent findings for `LED1`, `U1`, `U2`, and `U3` (cross-review cannot add matches). Single-board results do not establish general rankings or production readiness (`guaranteesFabricationSuccess: false`). Full settings: [docs/MODEL_COMPATIBILITY.md#native-streaming-retest](docs/MODEL_COMPATIBILITY.md#native-streaming-retest).

<details>
<summary><b>📋 Contest Acceptance Checklist (G1–G5) &amp; Built-In Runnable Fixtures (Case 1–3)</b></summary>

#### Goal Acceptance Summary (`#嘉立创EDA AI生态热身赛` · Verbatim table: [docs/ACCEPTANCE_CHECKLIST.md](docs/ACCEPTANCE_CHECKLIST.md))

| ID | Proposal Goal | Status | Verification Entry |
|:---:|---|:---:|---|
| **G1** | Auto-detect `lceda-pro` (V4.1.70+) &amp; extract `.eprj3` netlist/BOM/DRC | **PASS (100%)** | `npm run doctor`, `npm run test:integration` |
| **G2** | Deterministic engine (`>=10` high-risk rules) + cross-datasheet AI semantic review | **PASS (100% — 4 stages, 95 ICs, 22 MCP tools)** | `npm run build --prefix ui && npm test` |
| **G3** | CLI auto-fix &amp; re-verify loop (`>=3` defect classes) | **PASS (100% — 4 Tier-1 ops via `plan→approve→apply→verify`)** | [`evidence/stage-f/case2-approved-fix-verify.json`](evidence/stage-f/case2-approved-fix-verify.json) |
| **G4** | `>=3` runnable `.eprj3` fixtures with `>=90%` high-risk recall | **PASS (100% — 18/18 expected hits on Cases 1–3)** | `npm run scan:case1`, `scan:case2`, `scan:case3` |
| **G5** | Same-version multi-vendor LLM verification (`>=3` vendors) | **14-run multi-platform native streaming eval + 5-model DashScope eval**; legacy `case1–3` gate remains `1/3` (`qwen-plus`) | [`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md) · [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) |

#### Built-In Runnable Test Cases (Zero-Mutation Isolated Copies)

| Case | Command | Expected Deterministic Findings |
|---|---|---|
| **Case 1: 555 + TP4056 Charger** (`examples/case1-555-charger`) | `npm run scan:case1` | **7 findings (`1C / 5H / 1M`)**: `ELEC-IC-UNCONNECTED-POWER` (`U2.EP`), `ELEC-POWER-VOLTAGE-RANGE` (`U1 3V3<4.5V`), `PROTO-USBC-CC-PULLDOWN`, `ELEC-LED-CURRENT-LIMIT`, `ELEC-ISOLATED-COMPONENT` (`R1`), `DS-TP4056-PROG-OPEN`, `DS-NE555-RESET-FLOAT` |
| **Case 2: STM32 + CH340 + EEPROM** (`examples/case2-mcu-board`) | `npm run scan:case2` | **7 findings (`2C / 2H / 3M`)**: `ELEC-POWER-VOLTAGE-RANGE` (`U1 VDDA=5V`), `ELEC-CROSS-VOLTAGE-DOMAIN` (`UART_5V_TX`), `DS-STM32-BOOT0-FLOAT`, `DS-CH340-V3-DECOUPLE`, `PROTO-I2C-MISSING-PULLUP` (×2), `DFM-UNANNOTATED-DESIGNATOR` (`?`); Tier-1 safe fix resolves 3 ops with `verify=PASS` &amp; `2ndPlanOps=0` |
| **Case 3: AMS1117 Power + PCB DRC** (`examples/case3-buck-power`) | `npm run scan:case3` | **5 findings (`2C / 1H / 1M / 1L`)**: `DERATE-CAP-VOLTAGE` (`C1 10V<12V`), `ELEC-POWER-RAIL-SHORT-RESISTOR` (`R1 1.5mΩ`), `DFM-PCB-DRC-VIOLATION` (6 native PCB DRC items), `DS-LDO-THERMAL-DISSIPATION` (`ΔV=8.7V`), `DFM-JLCPCB-SMT-EXTENDED` |

</details>

---

## Download &amp; Releases

**Latest Published Release:** **[`v1.3.0`](https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0)**

| Package (`v1.3.0` Latest) | Format | Download |
|---|---|---|
| **Windows x64 Installer (Recommended)** | `.msi` | [`OhmWatch_1.3.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch_1.3.0_x64_en-US.msi) |
| **Windows x64 Portable Archive** | `.zip` | [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch-Portable.zip) |
| **Integrity Checksums &amp; Notes** | `.txt` / `.md` | [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/SHA256SUMS.txt) · [Release Notes (`v1.3.0`)](https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0) |

<details>
<summary><b>Historical Releases (<code>v1.2.0</code> / <code>v1.1.0</code> / <code>v1.0.0</code>)</b></summary>

- **`v1.2.0`**: [`OhmWatch_1.2.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/OhmWatch_1.2.0_x64_en-US.msi) · [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/OhmWatch-Portable.zip) · [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/SHA256SUMS.txt) · [Release Notes](https://github.com/Austin176/ohmwatch/releases/tag/v1.2.0)
- **`v1.1.0`**: [`OhmWatch_1.1.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch_1.1.0_x64_en-US.msi) · [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch-Portable.zip) · [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/SHA256SUMS.txt) · [Release Notes](https://github.com/Austin176/ohmwatch/releases/tag/v1.1.0)
- **`v1.0.0`**: [`releases/v1.0.0` Archive](https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0)

</details>

---

## Security, Privacy &amp; Honest Boundaries

- **100% Local by Default:** Standard scans never upload schematics, PCBs, or datasheets. Web search stays off by default (`--enable-web-search` opt-in). Public PDF downloads enforce public IPv4 validation, pinned DNS, redirect limits, timeouts, and size caps ([`docs/RELIABILITY_REVIEW.md`](docs/RELIABILITY_REVIEW.md)).
- **Fail-Closed Archive &amp; Transport Guards:** Offline `.epro2` ingestion rejects corrupt (`EPRO2_ZIP_DIRECTORY_MISSING`), empty (`OFFLINE_NO_EVIDENCE`), over-limit (`ARCHIVE_TOO_LARGE`), and path-traversal (`EPRO2_UNSAFE_PATH`) archives without extraction. Cloud LLM protocols require official or explicitly trusted HTTPS hosts with TLS verification; keyless local endpoints (`ollama` / `lmstudio` / `vllm`) lock to `127.0.0.1` loopback ports (`11434` / `1234` / `8000`).
- **Per-Launch Session Auth &amp; Memory-Only Keys:** Local server and Tauri desktop launches generate a random `X-OhmWatch-Token` protecting all `/api/*` endpoints, tighten Tauri CSP, and clear inherited Windows Administrator ACEs on state directories. UI API keys live in session memory only.
- **Scope Limits:** Targets EasyEDA Pro (`lceda-pro` V4.1.70+) for `.eprj3`/`.epro`/`.epro2` (`≤ 32 MiB`) and standard RS-274X/Excellon Gerber ZIPs. KiCad/Altium adapters are not yet implemented. Static rules and local DC preflight cannot replace full SPICE validation, thermal chamber testing, bench bring-up, or SI/PI/EMC compliance testing.

---

## Roadmap &amp; Contributing

| Horizon | Focus | Status |
|---|---|:---:|
| **Published (`v1.3.0`)** | Offline `ngspice 46` WASM preflight, PCB/Gerber open-circuit &amp; unresolved `VCC` checks, beginner Plain Mode, bilingual offline HTML, scan cancellation &amp; bundle hardening | **Released** |
| **Published (`v1.2.0`)** | 95 IC profiles, grounded PDF retrieval, Gerber CAM viewer &amp; PR gate template | **Released** |
| **Published (`v1.1.0`)** | Board investigation packet, cross-review &amp; Session Token hardening | **Released** |
| **Next** | Hosted CI &amp; Windows code signing, external PR trials, live API evaluations | **Planned** |
| **Long-Term (`v2.0+`)** | Multi-EDA adapters (e.g., KiCad) after real-board benchmark parity | **Exploring** |

Full roadmap: **[docs/ROADMAP.md](docs/ROADMAP.md)** · Full history: **[CHANGELOG.md](CHANGELOG.md)**.

**Sanitized Real-Board Feedback &amp; Contributions Welcome!** Share masked reports or minimal stripped `.epro2` repros (never confidential customer files) via [GitHub Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) or [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml). See **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** · **[SECURITY.md](SECURITY.md)**.

---

## License &amp; Dual Licensing

Starting from **`v0.7.0`**, OhmWatch uses a **Dual-Licensing** model:

- **Community Edition (`AGPL-3.0-only`):** Released under the **[GNU Affero General Public License v3.0](LICENSE)**. Commercial use is welcome under `AGPL-3.0-only` terms (including source-disclosure obligations).
- **Commercial License:** Closed-source integration, proprietary distribution, or hosted/internal deployment without `AGPL-3.0-only` source disclosure is available under an independent commercial license — see **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**.
- **Prior Releases (`<= v0.6.1`):** Remain under the original **MIT License** in Git history/tags.
- **Links:** [License (`AGPL-3.0-only`)](LICENSE) · [Commercial Licensing](COMMERCIAL-LICENSING.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) · [Licensing FAQ](docs/legal/LICENSING_FAQ.md) · [CLA Draft](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
