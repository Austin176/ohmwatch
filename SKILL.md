---
name: ohmwatch
description: >-
  Evidence-anchored cross-datasheet electrical safety, JLCPCB DFM/DRC audit, and human-approved
  isolated designator repair Agent for EasyEDA Pro (嘉立创EDA专业版 V4.1.70+) and .eprj3 projects.
license: MIT
compatibility: Node.js >= 22.18, EasyEDA Pro V4.1.70+
---

# OhmWatch Skill (嘉立创EDA 跨手册电气安全审查与受控审批修复)

## When to Use

Trigger this skill when the user asks to:
- Run a zero-side-effect headless audit on a 嘉立创EDA (`.eprj3`) schematic/PCB for electrical safety, explicit voltage ranges, cross-voltage-domain conflicts, capacitor derating/polarity, Type-C/I2C/LED/datasheet constraints, or JLCPCB DFM/DRC issues;
- Generate a frozen deterministic `FixPlan` (`assign_designator` only) for independent human approval and isolated-copy verification;
- Run read-only MCP queries or multi-model evidence-grounded benchmarks.

## Safety Policy

- **Never** modify a user's `.eprj3` project in-place (`--in-place` and `--out-project` are disabled).
- **Never** bypass human approval: legacy `ohmwatch fix` and MCP `ohmwatch_fix` return `MIGRATION_REQUIRED`.
- MCP server is read-only / plan-only and never exposes `approve`.
- All electrical, protocol, thermal, and PCB DRC issues are advice-only (`autoFixable: false`).

## What AI Actually Does in OhmWatch (Two Official Roles)

1. **External AI Agent calls OhmWatch (Skill / MCP)**: Claude Code, Codex, or Antigravity invokes `ohmwatch scan` / `plan` as a deterministic, zero-hallucination hardware safety verifier and controlled fixer.
2. **AI Datasheet Compiler (PDF → `datasheets/<chip>.json`)**: Instead of guessing rules from memory (bare LLM review is NO-GO at `0%` precision), when `scan` or `datasheet gaps` reports an uncovered IC outside the 27 builtin chips, the AI reads the **real official PDF datasheet**, compiles a grounded `datasheets/<chip>.json` draft with `sectionRef` + verbatim `sourceQuote`, runs `datasheet validate --strict-quotes --project <path>` for a real-board pin dry-run, and hands it to the engineer for one-time `datasheet approve` (SHA-256 PDF binding).

## PDF → Datasheet Rule Compilation Protocol

When asked to add rules for an uncovered IC on a board:
1. Run `node src/index.ts datasheet gaps --project <path>` to get the exact part number and real pin names on the board.
2. Read the user's **official PDF datasheet** (never invent limits or pin names from memory).
3. Write `datasheets/<chip>.json` with `profileId`, `partNumberRegex`, `summary`, `voltageConstraints`, optional `epConnection`, and `pinRules` — **every rule MUST carry `sectionRef` and verbatim `sourceQuote` from the PDF**.
4. Run `node src/index.ts datasheet validate --file datasheets/<chip>.json --project <path> --strict-quotes` and verify every `pinRule` matches real pins on the board (0 unmatched rules).
5. Ask the user to review the dry-run summary and run `node src/index.ts datasheet approve --project <path> --profile <profileId> --document <real.pdf>` in their interactive terminal.

## Commands

Run from the `ohmwatch` repository root (zero `npm install` required on Node >= 22.18):

```bash
# 1. Check EasyEDA Pro CLI binary & active sessions
node src/index.ts doctor

# 2. Read-only headless .eprj3 / .epro2 audit (100% zero mutation on source files)
node src/index.ts scan --project <path/to/project_dir_or_epro2> [--out-md report.md] [--out report.json] [--json]

# 3. Discover uncovered ICs & validate AI-extracted datasheet drafts with real-board pin dry-run
node src/index.ts datasheet gaps --project <path/to/project_or_epro2>
node src/index.ts datasheet validate --file datasheets/<chip>.json --project <path/to/project_or_epro2> --strict-quotes
node src/index.ts datasheet approve --project <path/to/project> --profile <profileId> --document <official.pdf>

# 4. Controlled Tier-1 schematic repair workflow (isolated copy + official CLI SCH_Source* + independent verify)
node src/index.ts plan --project <path/to/project> [--kinds assign_designator,ground_exposed_pad,attach_pin_passive,add_i2c_pullup] [--exclude op_2] [--pkg 0603]
node src/index.ts approve --plan <PLAN_ID>     # Interactive human terminal confirmation required (no -y)
node src/index.ts apply --plan <PLAN_ID> [--export-epro2] [--export-png]
node src/index.ts verify --run <RUN_ID>

# 5. Start read-only standard stdio MCP server
node src/index.ts mcp
```
