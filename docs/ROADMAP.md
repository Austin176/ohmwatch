# OhmWatch Roadmap

> **Guiding Principle:** Every roadmap milestone must directly help hardware engineers catch more real pre-tapeout bugs or reduce false positives — validated on **independent third-party boards**, never on synthetic mock assumptions.

---

## v1.4 candidate

The current catalog contains **25 read-only/plan MCP tools** and **224 built-in IC datasheet profiles**. The offline audit reports 133 with verified provenance and 91 with citations pending hash verification.

## Released milestones

- [x] [`v1.3.0`](https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0) added offline ngspice 46 WASM preflight, missing-via and unresolved supply checks, three-stage bring-up checklists, Plain Mode and bilingual offline HTML reports. It also improved scan cancellation, report-to-input matching and Windows packaging.
- [x] [`v1.2.0`](https://github.com/Austin176/ohmwatch/releases/tag/v1.2.0) shipped 95 IC family profiles, vendor PDF evidence retrieval and a [PR check template](../templates/lceda-pr/README.md).

### `v1.1.0` foundation

- [x] **Three-Stage Evidence-First Engine (`SCH → PCB → Gerber/CAM + SYNC`)**: Deterministic rules across schematic electrical/datasheet, PCB physical implementation, zero-dependency Gerber RS-274X + Excellon DRL CAM, and cross-stage `SCH↔PCB` / `PCB↔Gerber` sync with explicit 5-state conclusions (`PASS / FAIL / RISK / UNKNOWN / NOT_APPLICABLE`).
- [x] **Bilingual Desktop & Web Workbench (`ui/`)**: React 19 + Vite + Tauri v2 workbench with offline EasyEDA viewer, live `lceda-pro` component highlighting (`POST /api/locate`), and EN/中文 toggle.
- [x] **Bounded Dual-Engine AI Review & Pre-Design Guardrail Brief**: Independent evidence-verified AI cross-review (`--mode deep --ai` / `ControlledLLMGateway`), **83 built-in verified IC datasheet profiles**, **18 read-only/plan MCP tools** (incl. `ohmwatch_investigation_brief`), pre-design hardware guardrail brief (`ohmwatch_design_brief`), and 698 offline regression tests.
- [x] **Prior `v0.7.0` / `v1.0.0` Foundation**: Zero-mutation `.eprj3`/`.epro2` ingestion, board-type policy & waivers, AI PDF-to-Rule compiler, controlled Tier-1 schematic repair loop, and `AGPL-3.0-only` + commercial dual-licensing.

---

## `v1.1.0` Follow-up: Unseen-Domain Generalization & Community Adoption

- [x] **Datasheet Module Refactor**: Split `src/datasheet/specs.ts` (~1,473 lines) into clean validation, loader, coverage-policy, and rule-execution modules (`types.ts`, `profileValidation.ts`, `profileLoader.ts`, `coveragePolicy.ts`, `ruleExecutor.ts`, plus backwards-compatible `specs.ts` facade) before expanding past 30+ built-in ICs.
- [x] **Pre-`v1.1.0` Reliability & Security Consolidation**: Align `assessReviewStatus` with UI `UNKNOWN` semantics, unify `/api/ai-review` across all providers under `ControlledLLMGateway` + `EvidenceVerifier`, and enforce per-launch random `X-OhmWatch-Token` session authentication on the local API.
- [x] **Unseen External Blind Benchmark Set (Batch 2, Dev/Holdout Split)**: Froze 6 new third-party open-source boards (`ext-07..09` Dev, `ext-10..12` Holdout) with explicit SPDX licenses & SHA-256 across **CAN/CAN-FD, RS-485, BLDC ESC, USB-C PD, and multi-rail switching power supplies** — completed one-shot unsealing (`ext-07..09` Dev `10 TP / 0 FP` = `100%`; `ext-10..12` Holdout `24 TP / 8 FP` = `75.0%` honest baseline).
- [x] **Lifecycle-Gated High-Impact Deterministic Rules**: Added `ELEC-BOOTSTRAP-CAP-MISSING` (`ACTIVE`), `ELEC-ISOLATION-GROUND-SHORT` (`ACTIVE`), and `PROTO-SPI-CS-CONFLICT` (`SHADOW`, `0` triggers / `0` FPs across all 6 Batch 2 boards; remains `SHADOW` pending multi-slave positive test boards).
- [x] **Live Controlled Dual-Engine LLM Benchmark (5 DashScope Models)**: Upgraded read-only tool hints/pin reverse-lookup & cross-review component context, and benchmarked `qwen-plus`, `deepseek-v4.1-flash`, `qwen3.8-flash`, `qwen3.8-max`, and `glm-5.4` on Batch 2 Holdout (`deepseek-v4.1-flash` reached `88.9%` precision with `5` real blindspot catches; `qwen3.8-flash` achieved `3/3` completion & `0` TP false dismissals; `qwen3.8-max` caught `7/8` `ext-10` FPs in cross-review). Direct non-DashScope vendors remain `BLOCKED`/`Pending` until keys are supplied.
- [x] **Holdout-Exposed Edge Fixes & Investigation Packet (Merged in `v1.1.0`)**: Preserving the honest one-shot pre-fix Holdout baseline (`75.0%`), isolated multi-subboard duplicate designators by `(uniqueId, designator)` in `ELEC-CROSS-VOLTAGE-DOMAIN`, added `DFM-DUPLICATE-DESIGNATOR` & `ELEC-BJT-OPEN-EMITTER`, restricted `ELEC-ISOLATION-GROUND-SHORT` to true isolated components (excluding symmetric Buck `GND1`/`GND2`), scoped dual-supply `VIO` pin checks separately, upgraded CAN/RS-485 termination checks, added `InvestigationPacket` + 18th MCP tool `ohmwatch_investigation_brief`, and fixed Windows elevated-ACL hardening & Tauri loopback CSP.
- [ ] **Early-Adopter Hardware Engineer Trials (P3)**: Collect real-world bug reports, false-positive edge cases, and ergonomics feedback from practicing EasyEDA Pro designers.

---

## Next steps — Grounded Datasheet-RAG & Workflow Polish

- [ ] Add Windows code signing and verify installation on a clean system. The v1.3.0 community packages are unsigned.
- [ ] Trial the PR check template on external pull requests and collect maintainer feedback.

- [ ] **Grounded Datasheet-RAG Experiment (`P1-C`)**: Re-evaluate LLM semantic review *only* when official PDF datasheet excerpts are explicitly supplied in context (zero parameter fabrication from memory), gated strictly by the **≥ 60% external precision & ≥ 2 blindspot catches** Go/No-Go threshold.
- [ ] **Interactive Terminal Demo & Visual Diff Reports**: Add recorded CLI walkthrough GIFs and optional HTML/visual schematic pin-highlight audit reports.
- [ ] **External PR trials** — Validate the published PR check template in external hardware repositories.

---

## Long-Term: `v2.0+` — Multi-EDA Exploration

- [ ] **KiCad Schematic/Netlist Adapter**: Explore a read-only KiCad adapter sharing the same deterministic rule core, board policy engine, and 224-profile IC datasheet library — shipping only after matching real-board external precision standards.
- [ ] **Explicitly Out of Scope (Unless Real Geometry/Physics Data Exists)**: Full SI/PI electromagnetic simulation, 3D thermal FEA, EMC compliance prediction, FPGA timing closure, and automated high-speed PCB rerouting.
