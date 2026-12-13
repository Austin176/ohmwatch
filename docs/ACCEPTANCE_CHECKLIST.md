# OhmWatch v1.0.0 目标验收表（对照立项目标逐项核验）

> **参赛话题**：`#嘉立创EDA AI生态热身赛`  
> **参赛赛道**：AI Agent 赛道  
> **开源仓库**：<https://github.com/Austin176/ohmwatch>  
> **核验版本**：`OhmWatch v1.0.0`（完整连续 Commit 历史自 `d016fe7` 起）

---

## 一、核心目标验收总表（`G1–G5` 逐字对齐立项指标）

| 编号 | 验收维度 | 原始立项目标指标 | V1.0.0 实际达成情况 | 可复现验证命令 | 真实证据与测试路径 | 状态 |
|:---:|---|---|---|---|---|:---:|
| **G1** | **CLI 与 `.eprj3` 连通** | 自动探测运行中的 `lceda-pro` (V4.1.70+)，调用官方 API 与 `.eprj3` 解析成功读取网表/BOM/DRC | **超额达成**：除 `session list` / `invoke` 与 `.eprj3` 源数据解析外，升级为无头隔离副本采集（源工程前后 SHA-256 零改动），新增 `.epro`/`.epro2` 直扫、独立 Gerber RS-274X/Excellon DRL 解析、编辑器实时位号高亮定位（`POST /api/locate`）及 Windows 桌面工作台。 | `npm run doctor`<br>`npm run test:integration` | [`evidence/stage-f/manifest.json`](../evidence/stage-f/manifest.json)<br>[`src/cli/lceda.ts`](../src/cli/lceda.ts)<br>[`src/collector/lcedaCollector.ts`](../src/collector/lcedaCollector.ts) | **已达成 (100%)** |
| **G2** | **电气安全与 DFM 引擎** | 覆盖 ≥ 10 类高危电气安全、接口协议、耐压降额与嘉立创 PCB/SMT DFM 工艺规则，输出定位到具体位号/网络的结构化报告（第一层确定性规则 + 第二层跨手册 AI 语义审查） | **大幅超额达成**：确定性引擎升级为四阶段 `SCH → PCB → Gerber/CAM + SYNC` 联合审查与五态诚实分级（`PASS / FAIL / RISK / UNKNOWN / NOT_APPLICABLE`），内置 **78 款已核验芯片规格档案**、板型策略层与定点豁免、设计前硬件约束简报（`ohmwatch_design_brief`）；AI 层落地受控网关（`ControlledLLMGateway` + `Evidence Validator` 防幻觉核验 + 双引擎独立审查 `--mode deep --ai`）；离线单测 **638 / 638 PASS**。 | `npm run build --prefix ui`<br>`npm test`<br>`npm run typecheck` | [`src/analyzer/`](../src/analyzer/)<br>[`src/datasheet/builtinProfiles.ts`](../src/datasheet/builtinProfiles.ts)<br>[`src/ai/`](../src/ai/)<br>[`docs/RELEASE_ACCEPTANCE.md`](RELEASE_ACCEPTANCE.md) | **已达成 (100%)** |
| **G3** | **CLI 自动修复闭环** | 支持至少 3 类典型缺陷通过 CLI 自动修复，并重跑 `SCH_Drc` / `PCB_Drc` / 规则复验前后差异 | **已达成并安全升级**：为避免无审批直接覆写破坏用户原工程，将原 `fix` 命令安全升级为受控审批闭环 **`plan → approve（真终端 HMAC）→ apply（隔离副本 SCH_Source*）→ verify（白名单拓扑差分复验）`**（旧 `fix` / `ohmwatch_fix` 保留安全迁移提示 `MIGRATION_REQUIRED`）。支持 **4 类**一档不破线原理图自动修复（`assign_designator`、`ground_exposed_pad`、`attach_pin_passive`、`add_i2c_pullup`），已在 `case2-mcu-board` 真机完成 3 项自动修复+复扫归零闭环（`verifyResult.status = PASS`，二次规划 `2ndPlanOps = 0`，源工程 SHA-256 零改动）。 | `npm run test:integration`<br>`node src/index.ts plan --project examples/case2-mcu-board` | [`evidence/stage-f/case2-approved-fix-verify.json`](../evidence/stage-f/case2-approved-fix-verify.json)<br>[`evidence/stage-f/manifest.json`](../evidence/stage-f/manifest.json)<br>[`tests/tier1_schematic_autofix.test.ts`](../tests/tier1_schematic_autofix.test.ts) | **已达成 (100%)** |
| **G4** | **可运行测试案例与检出率** | 提供 ≥ 3 个含真实工程暗雷的 `.eprj3` 案例及预期结果与一键复现命令，对 3 个 `.eprj3` 工程实现高危暗雷检出率 ≥ 90% | **已达成 (100% 检出率)**：仓库内置 3 套完整可运行 `.eprj3` 案例（`case1` 7/7、`case2` 6/6 核心规则全命中共 7 项、`case3` 5/5 含 6 项真实 PCB DRC），预期暗雷命中率 **100%（18/18）**；另附端到端实板自测 `STM32F103 MiniDev Rev1→Rev2`（9→0 清零）及 18 块独立开源工程评测（32 条独立确认缺陷 `29 TP / 3 FN / 0 FP`，召回率 `90.6%`）。 | `npm run scan:case1`<br>`npm run scan:case2`<br>`npm run scan:case3` | [`examples/`](../examples/)<br>[`evidence/stage-f/`](../evidence/stage-f/)<br>[`showcase/stm32f103-minidev/`](../showcase/stm32f103-minidev/)<br>[`docs/BENCHMARK.md`](BENCHMARK.md) | **已达成 (100%)** |
| **G5** | **多模型横向兼容性** | 使用同一作品版本和同一组样例实测通过 ≥ 3 家主流大模型厂商并附可复现运行记录 | **进行中（已实测通过 1 / 3 家，架构已支持多厂商一键扩展）**：已完成第 1 家厂商 **阿里云百炼（Alibaba Cloud DashScope）`qwen-plus`** 在 `OhmWatch v1.0.0` 下对 `llm smoke` 及全部 3 套案例的真实运行与脱敏 JSON 证据落盘；核心网关已内置 `qwen` / `deepseek` / `openai` / `moonshot` / `zhipu` 预设及白名单自定义 OpenAI 兼容协议，待补充其余 2 家以上厂商 API Key 后按同一命令即可补齐。 | `$env:OHMWATCH_LLM_PROVIDER="qwen"`<br>`node src/index.ts llm smoke --enable-ai-review`<br>`node src/index.ts llm review --project examples/case2-mcu-board --enable-ai-review` | [`docs/MODEL_COMPATIBILITY.md`](MODEL_COMPATIBILITY.md)<br>[`evidence/model-verification/alibaba-qwen/`](../evidence/model-verification/alibaba-qwen/) | **进行中 (1/3 家已实测)** |

---

## 二、正常场景与异常场景验收明细

### 1. 正常场景（3 套内置 `.eprj3` 案例预期结果）

| 案例目录 | 一键运行命令 | 确定性层预期输出 | AI 语义层实测输出（`qwen-plus`, `v1.0.0`） |
|---|---|---|---|
| `examples/case1-555-charger` | `npm run scan:case1` | **7 项（`1C / 5H / 1M`）**：`ELEC-IC-UNCONNECTED-POWER` (`U2.EP`)、`ELEC-POWER-VOLTAGE-RANGE` (`U1 3V3<4.5V`)、`PROTO-USBC-CC-PULLDOWN`、`ELEC-LED-CURRENT-LIMIT`、`ELEC-ISOLATED-COMPONENT` (`R1`)、`DS-TP4056-PROG-OPEN`、`DS-NE555-RESET-FLOAT` | `raw=3 → accepted=3`（0 幻觉；补充 `NE555` 定时脚悬空、`TP4056 BAT` 未接、`VBUS` 缺 TVS 防护） |
| `examples/case2-mcu-board` | `npm run scan:case2` | **7 项（`2C / 2H / 3M`）**：`ELEC-POWER-VOLTAGE-RANGE` (`U1 VDDA=5V`)、`ELEC-CROSS-VOLTAGE-DOMAIN` (`UART_5V_TX`)、`DS-STM32-BOOT0-FLOAT`、`DS-CH340-V3-DECOUPLE`、`PROTO-I2C-MISSING-PULLUP` (×2)、`DFM-UNANNOTATED-DESIGNATOR` (`?`)；受控修复闭环修复 3 项并复扫 `PASS` | `raw=3 → accepted=1`（自动拦截 `droppedHallucination=1` + `droppedDuplicate=1`，保留 `STM32 VDDA` 缺 `100nF` 就近退耦） |
| `examples/case3-buck-power` | `npm run scan:case3` | **5 项（`2C / 1H / 1M / 1L`）**：`DERATE-CAP-VOLTAGE` (`C1 10V<12V`)、`ELEC-POWER-RAIL-SHORT-RESISTOR` (`R1 1.5mΩ` 跨接 `3V3-GND`)、`DFM-PCB-DRC-VIOLATION`（6 项原生 PCB DRC）、`DS-LDO-THERMAL-DISSIPATION` (`ΔV=8.7V`)、`DFM-JLCPCB-SMT-EXTENDED` | `raw=2 → accepted=1`（自动去重 `droppedDuplicate=1`，保留 `AMS1117` 输出陶瓷退耦建议） |

### 2. 异常场景与安全边界验证（均有自动化测试与实机日志覆盖）

| 异常 / 边界场景 | 预期安全行为 | 对应验证测试 / 证据 |
|---|---|---|
| **未审批或伪造审批执行修复** | `apply` 拒绝执行、旧 `ohmwatch fix` / MCP `ohmwatch_fix` 永久返回 `MIGRATION_REQUIRED`；重放审批或计划篡改均被原子锁拦截，源工程零改动 | [`tests/security.test.ts`](../tests/security.test.ts)、[`tests/workflow.test.ts`](../tests/workflow.test.ts) |
| **路径穿越 / 符号链接逃逸 / 内网 SSRF** | `PathGuard` 拒绝越界路径与 symlink/junction；规格书与 LLM 网关拦截私有 IPv4/IPv6、非白名单主机与重定向逃逸 | [`tests/security.test.ts`](../tests/security.test.ts)、[`tests/release_review.test.ts`](../tests/release_review.test.ts) |
| **大模型幻觉 / 重复告警 / 超时或限流（429）** | `Evidence Validator` 丢弃不存在的器件/网络幻觉项并去重；LLM 超时或 429 时安全降级并完整保留确定性规则结论，绝不崩溃 | [`docs/MODEL_COMPATIBILITY.md`](MODEL_COMPATIBILITY.md)、[`tests/agent_llm_execution.test.ts`](../tests/agent_llm_execution.test.ts) |
| **数据不完整 / 负片 Gerber / 未标注电源轨** | 显式输出 `UNKNOWN` / `INCOMPLETE` 与覆盖盲区提示，禁止将零告警伪装为 `PASS` 或打样许可 | [`tests/release_review.test.ts`](../tests/release_review.test.ts)、[`tests/stage05_gerber_cam.test.ts`](../tests/stage05_gerber_cam.test.ts) |

---

## 三、相较初始立项的架构升级说明（透明披露）

1. **修复入口安全升级（`fix` → `plan → approve → apply → verify`）**：立项时原计划提供 `fix` 命令；研发过程中发现无审批直接写入 `.eprj3` 存在误改原工程风险，因此在 `v0.6.1+` 将自动修复收口至受控审批闭环（保留 `fix` 命令并明确返回迁移说明），所有修改均在隔离副本执行并经前后 SHA-256 与白名单拓扑差分复验。
2. **形态大幅扩展（CLI → CLI + 9 工具 MCP + Skill + 双语桌面工作台）**：在保留全部零编译 CLI 能力（`doctor` / `scan` / `plan` / `approve` / `apply` / `verify` / `bench` / `llm` / `design-brief` / `policy` / `datasheet`）的基础上，新增 9 工具只读/规划 Stdio MCP Server、Agent `SKILL.md` 及 Tauri Windows 桌面安装包（发布于独立孤儿分支 `releases`）。
3. **规则与阶段扩展**：在原计划 10 类规则基础上扩展至四阶段（`SCH → PCB → Gerber/CAM + SYNC`）与 **78 款已核验内置芯片规格库**，覆盖真实开源板卡评测与自测闭环。
