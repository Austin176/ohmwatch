---
name: ohmwatch
description: >-
  Cross-datasheet electrical safety, JLCPCB DFM/DRC audit, and automated CLI schematic/PCB repair
  Agent for EasyEDA Pro (嘉立创EDA专业版 V4.1.70+) and .eprj3 projects. Use when auditing schematics
  or PCBs for overvoltage, cross-voltage-domain IO conflicts, capacitor derating, Type-C CC pull-downs,
  I2C pull-ups, datasheet pin/thermal rules, or running automated CLI repairs and multi-model benchmarks.
license: MIT
compatibility: Node.js >= 22.18, EasyEDA Pro V4.1.70+
---

# OhmWatch Skill (嘉立创EDA 跨手册电气安全与 DFM 联合审查及自动修复)

## When to Use

Trigger this skill when the user asks to:
- Review or audit a 嘉立创EDA (`.eprj3`) schematic or PCB for electrical safety, datasheet pin compliance, derating, or JLCPCB DFM/SMT issues;
- Automatically repair missing Type-C 5.1kΩ CC pull-downs, I2C 4.7kΩ pull-ups, unannotated designators, LED series current-limiting resistors, floating IC exposed thermal pads, or PCB track safe-spacing violations;
- Benchmark multiple LLM vendors on `.eprj3` hardware audit tasks.

## Commands

Run from the `ohmwatch` repository root (zero `npm install` required on Node >= 22.18):

```bash
# 1. Check EasyEDA Pro CLI binary & active sessions
node src/index.ts doctor

# 2. Read-only headless .eprj3 audit (100% zero mutation on source .eprj3 files)
node src/index.ts scan --project <path/to/project_dir_or_eprj3> [--out-md report.md] [--json]

# 3. Enable Layer-2 LLM cross-datasheet semantic review
node src/index.ts scan --project <path/to/project> --ai --provider <deepseek|qwen|openai|gemini|anthropic|ollama> --model <model_name>

# 4. Run surgical CLI auto-fix into a unique isolated copy (original .eprj3 SHA-256 verified unchanged) + independent post-fix re-verification
node src/index.ts fix --project <path/to/project> [--out-md fix-report.md] [--json]

# 5. Start as a standard stdio MCP server for Claude Code / Cursor / Trae / Antigravity / Codex
node src/index.ts mcp
```
