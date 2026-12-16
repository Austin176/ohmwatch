# OhmWatch Roadmap

> **Guiding Principle:** Every roadmap milestone must directly help hardware engineers catch more real pre-tapeout bugs or reduce false positives — validated on **independent third-party boards**, never on synthetic mock assumptions.

---

## Current Milestone: `v1.0.0` (Released `v1.0.0`)

- [x] **Three-Stage Evidence-First Engine (`SCH → PCB → Gerber/CAM + SYNC`)**: Deterministic rules across schematic electrical/datasheet, PCB physical implementation, zero-dependency Gerber RS-274X + Excellon DRL CAM, and cross-stage `SCH↔PCB` / `PCB↔Gerber` sync with explicit 5-state conclusions (`PASS / FAIL / RISK / UNKNOWN / NOT_APPLICABLE`).
- [x] **Bilingual Desktop & Web Workbench (`ui/`)**: React 19 + Vite + Tauri v2 workbench with offline EasyEDA viewer, live `lceda-pro` component highlighting (`POST /api/locate`), and EN/中文 toggle.
- [x] **Bounded Dual-Engine AI Review & Pre-Design Guardrail Brief**: Independent evidence-verified AI cross-review (`--mode deep --ai` / `deepseek-flash`), **78 built-in verified IC datasheet profiles**, pre-design hardware guardrail brief (`ohmwatch_design_brief`), and 638+ offline regression tests.
- [x] **Prior `v0.7.0` Foundation**: Zero-mutation `.eprj3`/`.epro2` ingestion, 27 built-in IC datasheet profiles, board-type policy & waivers, AI PDF-to-Rule compiler, controlled Tier-1 schematic repair loop, and `AGPL-3.0-only` + commercial dual-licensing.

---

## Next: `v1.1.x` — Unseen-Domain Generalization & Community Adoption

- [x] **Datasheet Module Refactor**: Split `src/datasheet/specs.ts` (~1,473 lines) into clean validation, loader, coverage-policy, and rule-execution modules (`types.ts`, `profileValidation.ts`, `profileLoader.ts`, `coveragePolicy.ts`, `ruleExecutor.ts`, plus backwards-compatible `specs.ts` facade) before expanding past 30+ built-in ICs.
- [x] **Pre-`v1.1.0` Reliability & Security Consolidation**: Align `assessReviewStatus` with UI `UNKNOWN` semantics, unify `/api/ai-review` across all providers under `ControlledLLMGateway` + `EvidenceVerifier`, and enforce per-launch random `X-OhmWatch-Token` session authentication on the local API.
- [ ] **Unseen External Blind Benchmark Set (Batch 2, Dev/Holdout Split)**: Freeze 4–6 new third-party open-source boards with explicit licenses & SHA-256 across **CAN bus transceivers, H-bridge / BLDC motor drivers, USB-C PD, and multi-rail switching power supplies** — independently annotated before running the engine.
- [ ] **Lifecycle-Gated High-Impact Deterministic Rules**: Add high-value rules exposed by Batch 2 & systematic gap analysis (e.g., Buck/half-bridge `BST`/`BOOT` bootstrap capacitor, cross-isolation ground bridging, UART `TX-TX`/`RX-RX` collision, multi-slave SPI `CS` conflict), gating heuristic rules behind `SHADOW` until holdout zero-FP verification.
- [ ] **Live Controlled Dual-Engine LLM Benchmark**: Run live API verification across supported vendors through `ControlledLLMGateway` and fill `Pending` / `BLOCKED` entries in [`docs/BENCHMARK.md`](BENCHMARK.md).
- [ ] **Early-Adopter Hardware Engineer Trials (P3)**: Collect real-world bug reports, false-positive edge cases, and ergonomics feedback from practicing EasyEDA Pro designers.

---

## Mid-Term: `v1.2.x` — Grounded Datasheet-RAG & Workflow Polish

- [ ] **Grounded Datasheet-RAG Experiment (`P1-C`)**: Re-evaluate LLM semantic review *only* when official PDF datasheet excerpts are explicitly supplied in context (zero parameter fabrication from memory), gated strictly by the **≥ 60% external precision & ≥ 2 blindspot catches** Go/No-Go threshold.
- [ ] **Interactive Terminal Demo & Visual Diff Reports**: Add recorded CLI walkthrough GIFs and optional HTML/visual schematic pin-highlight audit reports.
- [ ] **CI / Pre-Tapeout Gate Templates**: Provide ready-to-use GitHub Actions workflows for automated `.epro2` / `.eprj3` pre-manufacturing checks.

---

## Long-Term: `v2.0+` — Multi-EDA Exploration

- [ ] **KiCad Schematic/Netlist Adapter**: Explore a read-only KiCad adapter sharing the same deterministic rule core, board policy engine, and 78+ IC datasheet library — shipping only after matching real-board external precision standards.
- [ ] **Explicitly Out of Scope (Unless Real Geometry/Physics Data Exists)**: Full SI/PI electromagnetic simulation, 3D thermal FEA, EMC compliance prediction, FPGA timing closure, and automated high-speed PCB rerouting.
