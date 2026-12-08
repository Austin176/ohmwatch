# OhmWatch Roadmap

> **Guiding Principle:** Every roadmap milestone must directly help hardware engineers catch more real pre-tapeout bugs or reduce false positives — validated on **independent third-party boards**, never on synthetic mock assumptions.

---

## Current Milestone: `v0.6.1 → v0.7.0` (Released `v0.7.0`)

- [x] **Zero-Mutation Read-Only Ingestion**: `.eprj3` staged headless collection + `.epro` / `.epro2` direct archive scan (`<= 32 MiB`) with `PathGuard` and before/after SHA-256 verification.
- [x] **Modular Layer-1 Electrical & DFM Engine**: Split into 6 focused modules (`src/analyzer/`), covering voltage range/discrete rails/AbsMax, cross-voltage-domain conflicts, milliohm rail shorts, differential cap derating, diode & cap polarity, single-ended open passives, LED/I2C/USB-C, native SCH ERC / PCB DRC aggregation, and JLCPCB Basic Part cost hints.
- [x] **Layer-1.5 Cross-Datasheet Engine (27 Built-In ICs)**: Covers MCUs/DSPs, LDOs, chargers, Buck/Boost converters, USB bridges/hubs, sensors, flash, and timers — including cross-family checks for internal LDO external loading (`REGN`/`V3`/`VCAP`/`VDD33`/`REGOUT`), DAC capacitive overload, and core VREG low-ESR ceramic requirements.
- [x] **External 6-Board Benchmark**: `100.0%` actionable precision (`19 TP / 0 FP`) and `100.0%` independent errata recall (`8 / 8`) across 6 third-party GitHub open-source boards, plus empirical bare-LLM NO-GO evaluation (`0.0%` precision).
- [x] **Board-Type Policy & Disclosed Waivers**: 5 built-in presets (`mcu-mainboard`, `sensor-breakout`, `power-industrial`, `compact-fc`, `hand-solder-proto`), `policy init` / `policy validate`, non-disableable fatal safety floor, and transparent per-device/per-net waivers.
- [x] **AI PDF-to-Rule Datasheet Compiler**: `datasheet gaps`, `datasheet validate --strict-quotes` (real-board pin dry-run), and `datasheet approve` (SHA-256 PDF binding).
- [x] **Controlled Tier-1 Schematic Repair Loop**: `plan → real-TTY HMAC approve → isolated SCH_Source* apply → allowlisted topology-diff verify` with `--export-epro2` & `--export-png` for 4 safe non-destructive schematic operations.
- [x] **Agent & MCP Ecosystem**: Bounded 4-stage read-only Agent, read-only/plan-only standard stdio MCP server, and `SKILL.md`.
- [x] **Merge & Tag `v0.7.0`**: Merge `feat/v0.7.0-agent-core` to `main`, tag `v0.7.0` (`AGPL-3.0-only` + commercial dual-licensing), and prepare GitHub Release notes.

---

## Next: `v0.7.x` — Unseen-Domain Generalization & Community Adoption

- [x] **Datasheet Module Refactor**: Split `src/datasheet/specs.ts` (~1,473 lines) into clean validation, loader, coverage-policy, and rule-execution modules (`types.ts`, `profileValidation.ts`, `profileLoader.ts`, `coveragePolicy.ts`, `ruleExecutor.ts`, plus backwards-compatible `specs.ts` facade) before expanding past 30+ built-in ICs.
- [ ] **Unseen External Blind Benchmark Set (Batch 2)**: Add 4–6 new third-party open-source boards from uncovered hardware domains — **CAN bus transceivers, H-bridge / BLDC motor drivers, multi-rail switching power supplies, and isolated RS-485/industrial I/O** — to test true out-of-sample generalization.
- [ ] **Community Datasheet Packs**: Expand verified built-in profiles toward 40–50 common LCSC/JLCPCB ICs (`TJA1050`/`SN65HVD230`, `DRV8833`/`DRV8301`, `MP1584`/`SY8089`, `INA219`/`INA226`, `CH343`, `STM32G0`/`G4`, `ESP32-WROOM`) with official PDF quotes.
- [ ] **Early-Adopter Hardware Engineer Trials (P3)**: Collect real-world bug reports, false-positive edge cases, and ergonomics feedback from practicing EasyEDA Pro designers.
- [ ] **Formal Latency & Multi-Model Benchmark Completion**: Fill all `Pending` latency and multi-vendor cells in [`docs/BENCHMARK.md`](BENCHMARK.md).

---

## Mid-Term: `v0.8.x` — Grounded Datasheet-RAG & Workflow Polish

- [ ] **Grounded Datasheet-RAG Experiment (`P1-C`)**: Re-evaluate LLM semantic review *only* when official PDF datasheet excerpts are explicitly supplied in context (zero parameter fabrication from memory), gated strictly by the **≥ 60% external precision & ≥ 2 blindspot catches** Go/No-Go threshold.
- [ ] **Interactive Terminal Demo & Visual Diff Reports**: Add recorded CLI walkthrough GIFs and optional HTML/visual schematic pin-highlight audit reports.
- [ ] **CI / Pre-Tapeout Gate Templates**: Provide ready-to-use GitHub Actions workflows for automated `.epro2` / `.eprj3` pre-manufacturing checks.

---

## Long-Term: `v0.9+` — Multi-EDA Exploration

- [ ] **KiCad Schematic/Netlist Adapter**: Explore a read-only KiCad adapter sharing the same deterministic rule core, board policy engine, and 27+ IC datasheet library — shipping only after matching real-board external precision standards.
- [ ] **Explicitly Out of Scope (Unless Real Geometry/Physics Data Exists)**: Full SI/PI electromagnetic simulation, 3D thermal FEA, EMC compliance prediction, FPGA timing closure, and automated high-speed PCB rerouting.
