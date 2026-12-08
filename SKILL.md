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

## Commands

Run from the `ohmwatch` repository root (zero `npm install` required on Node >= 22.18):

```bash
# 1. Check EasyEDA Pro CLI binary & active sessions
node src/index.ts doctor

# 2. Read-only headless .eprj3 audit (100% zero mutation on source .eprj3 files)
node src/index.ts scan --project <path/to/project_dir_or_eprj3> [--out-md report.md] [--out report.json] [--json]

# 3. Optional Layer-2 LLM cross-datasheet semantic review (requires user-configured API key; degrades safely on error)
node src/index.ts scan --project <path/to/project> --ai --provider <deepseek|qwen|openai|gemini|anthropic|ollama> --model <model_name>

# 4. Controlled Tier-1 schematic repair workflow (isolated copy + official CLI SCH_Source* + independent verify)
node src/index.ts plan --project <path/to/project> [--kinds assign_designator,ground_exposed_pad,attach_pin_passive,add_i2c_pullup] [--exclude op_2] [--pkg 0603]
node src/index.ts approve --plan <PLAN_ID>     # Interactive human terminal confirmation required (no -y)
node src/index.ts apply --plan <PLAN_ID> [--export-epro2] [--export-png]
node src/index.ts verify --run <RUN_ID>

# 5. Start read-only standard stdio MCP server
node src/index.ts mcp
```
