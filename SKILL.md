---
name: ohmwatch
description: >-
  Evidence-anchored cross-datasheet electrical safety, PCB physical, Gerber/CAM, and JLCPCB DFM/DRC
  audit toolkit with human-approved isolated repair for EasyEDA Pro (嘉立创EDA专业版 V4.1.70+) projects.
license: AGPL-3.0-only
compatibility: Node.js >= 22.18, EasyEDA Pro V4.1.70+
---

# OhmWatch Skill (Frontier-AI Hardware Audit Toolkit & MCP Server)

OhmWatch is designed to be **driven by strong external AI agents** (Antigravity, Claude Code, Codex, Cursor, Gemini 4 Neon, 6.3 Astra, etc.). Instead of re-implementing weak LLM loops internally, OhmWatch provides the **deterministic physics engine, topology query tools, datasheet draft validator, objective evidence lie-detector, schematic visual exporter, EasyEDA locator, and safe repair planner**.

## When to Use

Trigger this skill whenever the user asks to:
- Audit a 嘉立创EDA (`.eprj3`, `.epro`, `.epro2`) schematic/PCB or Gerber `.zip` for electrical safety, cross-voltage domains, capacitor derating/polarity, protocol pull-ups/ESD, datasheet pin constraints, PCB physical layout, or JLCPCB DFM/CAM issues;
- Generate a **Pre-Design Hardware Guardrail Brief** (`ohmwatch_design_brief`) before drawing a board;
- Close uncovered IC datasheet gaps outside the **224 built-in chips** by reading an official PDF datasheet and validating a grounded JSON draft;
- Interactively diagnose bring-up/hardware symptoms using real netlist, power-tree, and deterministic electrical math tools;
- Locate flagged components directly in an open EasyEDA Pro editor (`ohmwatch_locate`) or generate a frozen Tier-1 `FixPlan` (`ohmwatch_plan_fix`) for human approval.

## Frontier-AI Hardware Audit SOP (6 Steps)

Follow this exact workflow when reviewing a board with OhmWatch MCP tools:

1. **Deterministic Baseline & Board Brief (`ohmwatch_scan` + `ohmwatch_investigation_brief`)**
   - Call `ohmwatch_scan` with `projectPath` (supports `.eprj3`, `.epro`, `.epro2`, or Gerber dir/file). Attach `gerberPath` (and `fabProfileId: "jlcpcb-fr4"`) when available, and optionally pass `stages: ["SCH", "PCB", "GBR", "SYNC"]` or `scanMode: "dynamic"`.
   - Record `scanId`, `reviewStatus`, `stageSummaries`, `coverage.unknownRailNets`, `uncoveredIcs`, and `investigationSummary`.
   - Immediately call **`ohmwatch_investigation_brief(scanId)`** to get concrete board-specific leads (feedback dividers to verify, uncovered ICs to look up, connection anomalies, and deterministic cross-review targets).
   - Never treat zero deterministic findings as proof of hardware safety when `coverage` reports blindspots or `INCOMPLETE`.

2. **Resolve Unknown Power Rails & Board Policy (`ohmwatch_query_circuit` + `ohmwatch_compute_math` + `ohmwatch_policy_tool`)**
   - If `unknownRailNets` is non-empty (e.g. `VDD`, `VSYS`, `VBAT`), inspect the regulator feedback divider via `ohmwatch_query_circuit(queryType="subcircuit"|"power_tree")` and compute exact rail voltages via `ohmwatch_compute_math(formula="buck_fb_vout"|"voltage_divider")`.
   - Optionally call `ohmwatch_policy_tool(action="propose", scanId)` to suggest a board preset (`mcu-mainboard`, `sensor-breakout`, `power-industrial`, `compact-fc`, `hand-solder-proto`) and validate custom policies with `action="validate"`.

3. **Close Uncovered IC Gaps Using Real Official PDFs (`ohmwatch_datasheet_gaps` + `ohmwatch_validate_datasheet_draft`)**
   - Call `ohmwatch_datasheet_gaps(scanId)` to list active ICs outside the 224 built-in profiles.
   - **HARD RULE:** NEVER fabricate voltage limits, capacitor minimums, or pin directions from memory. Read the real official manufacturer PDF datasheet first.
   - Compile a `DatasheetConstraintProfile` JSON draft with exact `sectionRef` and verbatim `sourceQuote`, then call `ohmwatch_validate_datasheet_draft(draftJson, scanId, strictQuotes=true)` to dry-run against real board pins.
   - Hand the validated draft to the user for interactive human approval (`node src/index.ts datasheet approve --project <path> --profile <profileId> --document <official.pdf>`).

4. **Deep System-Level Investigation (`ohmwatch_query_circuit` + `ohmwatch_export_visual`)**
   - Use `ohmwatch_query_circuit` (`overview`, `component`, `net`, `power_tree`, `subcircuit`, `pcb_geometry`, `gerber`, `minimal_repro`, `device_identity`, `lcsc_lookup`) to check cross-subsystem defects that fixed rules miss: partial power-down backfeed, inductive flyback absence, op-amp common-mode/feedback risks, MOSFET gate-drive/bootstrap issues, power sequencing, and USB/CAN/RS-485 protection.
   - For multimodal visual review (hot-loop layout, schematic readability, net-port orientation, overlapping labels), call `ohmwatch_export_visual(scanId)` and inspect the returned schematic PNGs directly.

5. **Mandatory Adversarial Counter-Check & Lie-Detector Gate (`ohmwatch_verify_candidates`)**
   - Before reporting ANY AI-discovered risk, challenge yourself against legal hardware idioms:
     - Is a `0Ω` resistor bridging `AGND↔GND` a valid single-point star ground?
     - Does the crystal oscillator IC integrate internal load capacitors (e.g. `SL2.1A`)?
     - Is an unconnected pin an unused push-pull output (e.g. `CH340N RTS#`) rather than a floating input?
     - Is a `TS_BIAS` divider or DNP option intentional per the official datasheet?
   - Pass all remaining candidate findings through **`ohmwatch_verify_candidates(scanId, candidates)`** (supports both dot `U1.VSENSE` and colon `U1:VSENSE` pin syntax; run `ohmwatch_validate_findings` if L1–L4 schema formatting is needed). Report `VERIFIED` / `SUPPORTED_RISK` separately from `HYPOTHESIS`, and clearly drop `REJECTED` items.

6. **Locate & Propose Safe Repairs (`ohmwatch_locate` + `ohmwatch_plan_fix`)**
   - Highlight key findings inside the user's open EasyEDA Pro window via `ohmwatch_locate(designator, scanId)`.
   - For eligible Tier-1 fixes (`assign_designator`, `ground_exposed_pad`, `attach_pin_passive`, `add_i2c_pullup`), call `ohmwatch_plan_fix(scanId)` to produce a frozen `FixPlan`.
   - Always let the human execute `approve` → `apply` → `verify` in their own interactive terminal.

## Safety Policy

- **Never** modify a user's `.eprj3` / `.epro2` project in-place (`--in-place` and `--out-project` are disabled).
- **Never** bypass human approval: legacy `ohmwatch fix` and MCP `ohmwatch_fix` return `MIGRATION_REQUIRED`.
- MCP server is strictly read-only / plan-only and permanently excludes `approve`, `apply`, `fix`, `shell`, and `exec`.
- Unverified AI findings never enter auto-fix (`autoFixable: false`).

## Verified MCP Tool Catalog (25 Read-Only / Plan-Only Tools)

Start stdio MCP server: `node src/index.ts mcp` (or print ready-to-paste config: `node src/index.ts mcp --print-config`).

| Tool | Purpose |
|---|---|
| `ohmwatch_doctor` | Detect `lceda-pro` binary and list active EasyEDA Pro sessions. |
| `ohmwatch_scan` | Run deterministic `SCH/PCB/GBR/SYNC` audit (`.eprj3`/`.epro`/`.epro2`/Gerber ZIP or active GUI session) with `coverage`, `reviewStatus`, `uncoveredIcs`, and `investigationSummary`. |
| `ohmwatch_investigation_brief` | Build unified board-level `InvestigationPacket` (feedback dividers, uncovered IC datasheet leads, anomalies, cross-review targets, guided prompt) with zero rescan. |
| `ohmwatch_explain` | Retrieve full evidence and remediation guidance for a `findingId`. |
| `ohmwatch_query_circuit` | Zero-rescan query over persisted scan: `overview`, `component`, `net`, `power_tree`, `subcircuit`, `pcb_geometry`, `gerber`, `minimal_repro`, `device_identity`, `lcsc_lookup`. |
| `ohmwatch_compute_math` | Exact deterministic engineering math: `voltage_divider`, `buck_fb_vout`, `ldo_thermal`, `mosfet_conduction`, `i2c_pullup`, `led_resistor`, `cap_derating`. |
| `ohmwatch_datasheet_gaps` | List active ICs outside the 224 built-in / project-approved profiles. |
| `ohmwatch_validate_datasheet_draft` | Validate an AI-compiled datasheet JSON draft with real-board pin dry-run & `--strict-quotes`. |
| `ohmwatch_policy_tool` | List presets (`presets`), propose `ohmwatch.policy.json` + `unknownRailNets` (`propose`), or validate policy JSON (`validate`). |
| `ohmwatch_verify_candidates` | Objective topology / PCB / Gerber / datasheet-spec / duplicate verifier (`VERIFIED` / `SUPPORTED_RISK` / `HYPOTHESIS` / `REJECTED`). |
| `ohmwatch_validate_findings` | Strict L1–L4 schema & anchor validator against a persisted `scanId`. |
| `ohmwatch_locate` | Select and zoom to a component designator inside an active EasyEDA Pro session. |
| `ohmwatch_export_visual` | Export isolated read-only schematic page PNGs for multimodal visual inspection. |
| `ohmwatch_design_brief` | Generate a deterministic pre-design hardware guardrail brief before drawing. |
| `ohmwatch_plan_fix` | Generate a frozen deterministic Tier-1 `FixPlan` awaiting human approval. |
| `ohmwatch_get_plan` | Inspect a frozen `FixPlan` and its approval status. |
| `ohmwatch_verify` | Retrieve independent verification result for a `runId`. |
| `ohmwatch_report` | Retrieve summary report for a persisted `runId`. |
| `ohmwatch_diff_revisions` | Structured read-only revision diff between two `.epro2`/`.epro`/`.eprj3`/JSON reports (components, pin rewiring, nets, PCB geometry, high-risk changes, 5-way findings, waiver linkage). |
| `ohmwatch_bom_costdown` | Read-only BOM cost-down & alternative-part analysis (pluggable Batch 2A adapter; returns structured `NOT_AVAILABLE` when unbound). |
| `ohmwatch_whatif_preview` | Read-only in-memory what-if simulation preview without mutating project files (pluggable Batch 2A adapter; returns structured `NOT_AVAILABLE` when unbound). |
| `ohmwatch_bringup_plan` | Read-only staged hardware bring-up checklist & safe power-on plan (pluggable Batch 2B adapter; returns structured `NOT_AVAILABLE` when unbound). |
| `ohmwatch_fab_readiness_summary` | Summarize fabrication blockers and missing evidence for a scan or project. |
| `ohmwatch_build_diagnostic_brief` | Collect local evidence for one finding, reference or net. |
| `ohmwatch_focus_desktop_target` | Send a ref or net to the local desktop. Copy the port and session token in Model settings. Prefer setting `OHMWATCH_DESKTOP_TOKEN` locally. Never include credentials in shared prompts. |

## Quick CLI Commands

```bash
# Print ready-to-paste MCP config snippet for Antigravity / Claude Code / Codex / Cursor
node src/index.ts mcp --print-config

# Start stdio MCP server
node src/index.ts mcp

# Environment check & read-only CLI scan
node src/index.ts doctor
node src/index.ts scan --project <path_or_epro2> [--gerber <gerbers.zip>] [--stage ALL] [--fab jlcpcb-fr4]

# Human-only interactive approvals (never exposed to MCP)
node src/index.ts approve --plan <PLAN_ID>
node src/index.ts apply --plan <PLAN_ID> [--export-epro2] [--export-png]
node src/index.ts datasheet approve --project <path> --profile <profileId> --document <official.pdf>
```

## Verified `lceda-pro` CLI Boundary

- **Valid subcommands**: `doctor`, `open`, `session list|close|abort`, `invoke`, `functions`, `doc api|external|format`, `format validate`, `mode query|switch`, `activate`, `stop`.
- **Non-existent (NEVER invent)**: `lceda-pro project create`, `lceda-pro pcb route`, `lceda-pro export gerber`, `lceda-pro drc`.
