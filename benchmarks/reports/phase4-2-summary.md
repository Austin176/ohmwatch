# OhmWatch Phase 4.2 / 4.2.1 Cross-Project Real EDA Validation Summary

- **Branch / Commit**: `feat/v0.7.0-agent-core` / `760bcf37ae7a84550091f67b7c568b3c33aa57f9`
- **Package Version**: `0.6.1` (unchanged)
- **Real EDA**: 嘉立创EDA(专业版) / EasyEDA Pro `4.1.126 (4.1.126.e878aa07)`
- **Adapter**: OhmWatch `v0.6.1` (`lcedaCollector` `jlceda_netlist_v2` + `eprj3Loader`)
- **Agent CLI Entry**: `npm run agent -- --project "<path>" --task "执行完整的只读电路安全审查" --json` (`enableAiReview=false`, `explicitFixPlanRequested=false`)

## 1. Phase 4.2 Baseline Matrix (Audit-Corrected, Original Logs Preserved)

| Run ID | Case / Variant | Mode | State | Exit | Dur (ms) | Format Checks (Err / Warn) | Comps / Nets | Det Findings | TP / FP / FN | Precision / Recall / F1 | Hash Unchanged |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `A-01` | `case-a-buck` / `clean` | Real CLI + LCEDA | `DEGRADED` | 1 | 8348 | 2 (0 / 5) | 4 / 3 | 0 | 0 / 0 / 0 | N/A / N/A / N/A | TRUE |
| `A-02` | `case-a-buck` / `mutant-01` | Real CLI + LCEDA | `DEGRADED` | 1 | 8788 | 2 (0 / 5) | 4 / 3 | 3 | 3 / 0 / 0 | 1.00 / 1.00 / 1.00 | TRUE |
| `B-01` | `case-b-mcu` / `clean` | Real CLI + LCEDA | `DEGRADED` | 1 | 12934 | 3 (0 / 3) | 6 / 5 | 0 | 0 / 0 / 0 | N/A / N/A / N/A | TRUE |
| `B-02` | `case-b-mcu` / `mutant-01` | Real CLI + LCEDA | `DEGRADED` | 1 | 11935 | 3 (0 / 3) | 5 / 6 | 4 | 4 / 0 / 0 | 1.00 / 1.00 / 1.00 | TRUE |
| `C-01` | `case-c-555` / `clean` | Real CLI + LCEDA | `DEGRADED` | 1 | 8571 | 2 (0 / 2) | 8 / 6 | 0 | 0 / 0 / 0 | N/A / N/A / N/A | TRUE |
| `C-02` | `case-c-555` / `mutant-01` | Real CLI + LCEDA | `DEGRADED` | 1 | 9025 | 2 (0 / 2) | 7 / 6 | 4 | 4 / 0 / 0 | 1.00 / 1.00 / 1.00 | TRUE |
| `X-01a` | `case-a-buck` / `unsupported-format` | Real CLI | `REJECTED` | 1 | 322 | 0 (0 / 0) | N/A | 0 | - | - | TRUE |
| `X-01b` | `case-a-buck` / `missing-datasheet` | Real CLI + LCEDA | `DEGRADED` | 1 | 8996 | 2 (0 / 5) | 4 / 3 | 0 | - | - | TRUE |
| `F-01a` | Controlled (`provider=undefined`) | Harness (Real Snap) | `DEGRADED` | 1 | 55 | - | 4 / 3 | 3 (preserved) | - | - | TRUE |
| `F-01b` | Controlled (External `AbortSignal`) | Harness (Mock LLM) | `CANCELLED` | 1 | **117** | - | 4 / 3 | 3 (preserved) | - | - | TRUE |
| `J-01a` | Mock Malformed JSON | Harness (Mock LLM) | `DEGRADED` | 1 | 22 | - | 4 / 3 | 3 (preserved) | - | - | TRUE |
| `J-01b` | Mock Hallucinated Candidate (`U999`) | Harness (Mock LLM) | `DEGRADED` | 1 | 28 | - | 4 / 3 | 3 (preserved) | - | - | TRUE |

- **Phase 4.2 Format Validation Audit Totals (from all 8 `eda-format-validate.log.json` `checks` arrays)**: **16** file checks, **0** format errors, **25** format warnings.
- **Phase 4.2 `F-01b` Timing Correction**: Unified to Manifest `timing.durationMs = 117 ms` (replacing prior summary typo `57 ms`).

---

## 2. Phase 4.2.1 Real LCEDA Pro Re-validation (Tiered Coverage Policy + MCU 48-Pin Pagination)

| Run ID | Case / Variant | State | Exit | Dur (ms) | Inspect Truncated | `inspect_project` Calls | Blocking DS Unmatched | Det Findings | TP / FP / FN | Hash Unchanged |
|---|---|---|---|---|---|---|---|---|---|---|
| `A-01-p421` | `case-a-buck` / `clean` | **`SUCCEEDED`** | `0` | 8157 | `false` | 1 | `0` | 0 | 0 / 0 / 0 | TRUE |
| `A-02-p421` | `case-a-buck` / `mutant-01` | **`SUCCEEDED`** | `0` | 8525 | `false` | 1 | `0` | 3 | **3 / 0 / 0** | TRUE |
| `B-01-p421` | `case-b-mcu` / `clean` | `DEGRADED` | `1` | 12397 | **`false`** | **3** (48 pins) | `1` (`U3` EEPROM IC) | 0 | 0 / 0 / 0 | TRUE |
| `B-02-p421-r1` | `case-b-mcu` / `mutant-01` (repeat 1) | `DEGRADED` | `1` | 12438 | **`false`** | **3** (48 pins) | `1` (`U3` EEPROM IC) | 4 | **4 / 0 / 0** | TRUE |
| `B-02-p421-r2` | `case-b-mcu` / `mutant-01` (repeat 2) | `DEGRADED` | `1` | 12136 | **`false`** | **3** (48 pins) | `1` (`U3` EEPROM IC) | 4 | **4 / 0 / 0** | TRUE |
| `B-02-p421-r3` | `case-b-mcu` / `mutant-01` (repeat 3) | `DEGRADED` | `1` | 12104 | **`false`** | **3** (48 pins) | `1` (`U3` EEPROM IC) | 4 | **4 / 0 / 0** | TRUE |
| `C-01-p421` | `case-c-555` / `clean` | **`SUCCEEDED`** | `0` | 8909 | `false` | 1 | `0` | 0 | 0 / 0 / 0 | TRUE |
| `C-02-p421` | `case-c-555` / `mutant-01` | **`SUCCEEDED`** | `0` | 8911 | `false` | 1 | `0` | 4 | **4 / 0 / 0** | TRUE |
| `X-01b-p421` | `case-a-buck` / `missing-datasheet` | `DEGRADED` | `1` | 8576 | `false` | 1 | `1` (`UNKNOWN-REG-X01`) | 0 | - | TRUE |

- **B-02 3× Repeat Stability** (strictly comparing `ruleId`, `category`, `severity`, `designators`, `nets`, `evidence` while excluding random `findingId`/`scanId`/`taskId`/`planId`): **`r1 == r2 == r3` (100% identical across all 4 findings)**.

## Key Caveats (Unchanged)

1. **Case A Topology**: Original `examples/case3-buck-power` is actually an `AMS1117-3.3` linear regulator (LDO) board, NOT a switching Buck converter with inductor and feedback divider.
2. **Independent Motor Driver Board**: **MISSING** from the current repository/workspace; temporary Case C (`case-c-555`) does NOT replace it for the Final Benchmark.
