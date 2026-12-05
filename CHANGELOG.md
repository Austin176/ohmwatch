# 更新记录 (Changelog)

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，完整记录 **OhmWatch** 在「嘉立创EDA AI驱动硬件开发工具生态热身赛」期间的每一次迭代演进、问题修复与实测结果。

---

## [v0.6.1] — 2026-12-05（受控审批闭环、多页采集与第九轮审查全量修复）

### 变更与安全加固 (Changed & Security)
- **受控审批修复架构**：彻底移除旧版无审批 `autoFixer.ts` 死代码，`ohmwatch fix` / `ohmwatch_fix` 统一拒绝并返回 `MIGRATION_REQUIRED`；写入能力收口至 `plan -> approve -> apply -> verify` 仅位号分配（`assign_designator`）闭环。
- **超时孤儿治理（N1）与 `INCOMPLETE` 清理（N4）**：新增 `ApplyTimeoutError`、`TIMED_OUT` / `CLEANED` 状态与 `ohmwatch cleanup` 回收命令；超时保留无头会话与隔离目录避免竞态，回收后再安全清理；`VERIFY_INCOMPLETE` 自动清理未发布临时目录。
- **多板多页全覆盖（N2 / P2-22 / P2-63）**：`applyFix.ts` 先跨页只读定位全部目标器件，再按页分组修改并逐页保存；`lcedaCollector.ts` 遍历全部原理图页与主板并输出覆盖范围（`板 X/Y · 原理图页 M/N`）。
- **报告字段语义与盲区透明（P1-57 / P1-59 / P1-66 / P2-61 / P2-62 / P2-68 / P3-69~71）**：`planFix` 过滤并记录非 BOM 排除项；`designators` 与 `relatedParts` / `objectTypes` 彻底分离；`canvas_fallback` 下跳过孤立器件误报并登记覆盖盲区；PCB 采集区分 `apiFailed` 与 `empty`，原理图 DRC 标记降级；`format validate` 上限提升至 `200` 并分列 warning；新增 `unknownMinVoltage` 与 `unrelatedNetDroppedCount`。

### 验证 (Verified)
- 离线单元测试 `npm test` 全部通过；本机真机集成 `npm run test:integration`（Case 1~3 扫描 + Case 2 受控修复闭环）全部通过，证据见 [evidence/stage-f/manifest.json](./evidence/stage-f/manifest.json)。

---

## [v0.6.0] — 2026-12-05（迭代 5：安全隔离护栏、规则精度与严格评测）

### 新增 (Added)
- **安全隔离工作区与路径护栏**（`src/security/workspace.ts`）：创建 `.eprj3` 隔离副本时拒绝重叠工作区根目录、拒绝工程内部 symlink / junction 逃逸，防止路径穿越或误删既有目录。
- **沙箱安全测试套件**（`tests/security.test.ts`）：覆盖隔离目录创建、越界路径拦截、以及 `autoFixer` / MCP 工具中 `inPlace` 与 `outProjectDir` 危险参数拒绝。

### 改进 (Changed)
- **供电规格区分校验**（`src/analyzer/rules.ts`）：`parseSupplySpec` 显式区分连续工作区间（`operatingRange`）、离散多档位供电（`discreteRails`，拒绝落入中间非法电压）与单最大耐压（`maxOnly`）。
- **电容差分耐压降额**（`src/analyzer/rules.ts`）：计算电容两引脚间的真实电位差，消除浮地或非零参考电位下的误报。
- **跨层去重与严格一对一基准评测**（`src/analyzer/semanticAudit.ts`、`src/bench/runner.ts`）：过滤大模型输出中与第一层确定性规则重复的条目；`bench` 禁止空模型蹭第一层规则过关，强制一对一匹配语义期望项。

### 验证 (Verified)
- `npm test`：**14/14** 单元测试全部通过；`npm run scan:case1` 无头只读扫描通过（`FormatProblems=0`）。
- 详单见：[docs/iteration-5-review.md](./docs/iteration-5-review.md)

---

## [v0.5.0] — 2026-12-04（迭代 4：跨规格书引擎、LED/PCB 自动修复与 MCP/Skill 生态）

### 新增 (Added)
- **跨规格书引脚与热降额约束引擎**（`src/datasheet/specs.ts`）：内置 `TP4056.PROG`、`NE555.RESET`、`STM32F103.BOOT0`、`CH340C.V3` 退耦与 `AMS1117` SOT-223 压差热耗散模型，报告自动关联立创/官方 Datasheet 链接。
- **LED 限流与 PCB 走线推挤自动修复**（`src/fixer/autoFixer.ts`）：
  - 破线串联立创基础库 `1kΩ (C21190)` 限流电阻解决 LED 直连电源地问题；
  - 解析 PCB `BOARD_OUTLINE`（层 11）与 `IPCB_DrcViolation`，自动将贴边走线内推至 `>=0.6mm` 安全边距、分离平行过近异网铜线；
  - 验证二次执行 `--in-place` 满足 **100% 幂等性**（执行补丁数为 `0`）。
- **标准 stdio MCP Server 与 Agent Skill**：新增 `src/mcp/server.ts`（`ohmwatch_doctor` / `ohmwatch_scan` / `ohmwatch_fix`）与仓库级 [SKILL.md](./SKILL.md)。
- **Markdown 审图/修复报告导出**（`src/report/markdown.ts`）：支持 `--out-md <file.md>`。

### 修复 (Fixed)
- 修正 `lceda-pro format validate` 计数逻辑，只统计 `error` 级错误（3 套内置案例 `FormatProblems` 均归零）。
- 兼容中文分号多档位（如 `"3.3V；5V"`）与单上限（如 `"15V"`）供电电压解析。

### 验证 (Verified)
- `npm test`：9/9 通过；`npm run fix:case1`（7→4，二次 0 动作幂等）；`npm run fix:case3`（PCB 违规 6→4，Safe Spacing 清零）。
- 详单见：[docs/iteration-4-review.md](./docs/iteration-4-review.md)

---

## [v0.4.0] — 2026-12-04（迭代 3：Case 2/3 全量案例、PCB DRC 实测与 CLI 自动修复闭环）

### 新增 (Added)
- **仓库内置全部 3 套可运行 `.eprj3` 案例**：
  - `examples/case2-mcu-board`（`STM32F103 + CH340C + AT24C256` 跨电压域与 I2C 核心板）
  - `examples/case3-buck-power`（`AMS1117-3.3` 电源降额 + 真实 PCB 间距/板框违规板）
- **CLI 自动修复与独立复验闭环**（`src/fixer/autoFixer.ts`、`npm run fix`）：支持未编号分配、Type-C `CC1/CC2` 独立 `5.1kΩ (C23186)` 下拉、I2C `4.7kΩ (C23162)` 上拉、芯片悬空散热焊盘（`EP/PAD`）接地，并在保存后独立二次无头扫描验证修复效果。

### 修复 (Fixed)
- 修复 `autoFixer.ts` 内嵌模板字符串中 `/^u\d+/i` 与 `/^r\d+/i` 正则反斜杠转义缺陷，打通 `U2.EP(#9)` 自动接地。
- 优化 `IPCB_DrcViolation` 展示，提取 `errorType + obj1Type↔obj2Type + @(x,y)mil` 物理坐标。

### 验证 (Verified)
- 10 大规则族与 `PCB_Drc.checkDetailed` 全部在真实 `.eprj3` 工程实测打通；`fix:case1`（5→3）、`fix:case2`（5→2）复验通过；`npm test` 6/6 通过。
- 详单见：[docs/iteration-3-review.md](./docs/iteration-3-review.md)

---

## [v0.3.0] — 2026-12-04（迭代 2：`.eprj3` 无头只读副本、多模型语义引擎与 Case 1）

### 新增 (Added)
- **`.eprj3` 无头只读副本加载器与 `.esch2` 源码解析**（`src/collector/eprj3Loader.ts`）：支持 `--project <dir>`，直接从 `.esch2` 提取未编号器件，并在隔离副本中无头运行 `lceda-pro` 提取全工程网表与 DRC，确保原工程 100% 字节级零改动。
- **多厂商大模型跨手册语义引擎与横向评测**（`src/llm/provider.ts`、`src/analyzer/semanticAudit.ts`、`src/bench/runner.ts`）：零外部依赖支持 OpenAI 兼容协议、Anthropic 与 Google Gemini，内置反幻觉位号锚定过滤器，严格按厂商去重计数并剔除 `mock` 通道。
- **首个内置 `.eprj3` 测试案例**：`examples/case1-555-charger`（`npm run scan:case1`）。

### 修复 (Fixed)
- `listSessions(true)` 过滤 `status: "closed"` 历史会话，防止误连已关闭编辑器实例。

### 验证 (Verified)
- 对 `ReadOnlyTest` 扫描前后全目录 SHA-256 校验 `HASH_IDENTICAL=True`；`npm test` 5/5 通过。
- 详单见：[docs/iteration-2-review.md](./docs/iteration-2-review.md)

---

## [v0.2.1] — 2026-12-04（迭代 1：采集器重构、10 类规则与实景连线复查）

### 新增 (Added)
- 扩充至 **10 类确定性电气安全与嘉立创 DFM 规则**（[src/analyzer/rules.ts](./src/analyzer/rules.ts)），支持 `--json` 与 `--out` 导出。
- 补齐开源协议 [LICENSE](./LICENSE)（MIT）。

### 修复 (Fixed)
- 修复 `ISCH_PrimitiveComponentPin` 不存在 `getState_Net()` 导致真实连线工程网络恒为空的致命缺陷，切换至 `eda.sch_Netlist.getNetlist(ESYS_NetlistType.JLCEDA_PRO)`。
- 按官方 `IPCB_DrcResult` / `ISCH_DrcError` 类型重构 PCB 与原理图 DRC 解析逻辑。
- 跨电压域检查改用 `uniqueId` 作索引，消除多未编号 `U?` 碰撞；排除 `ADC_5V_SENSE` / `5V_PG` 等信号网与编码料号误判。
- 移除未实现的 `package.json` 占位脚本，并实测记录 `getNetlist` 会触发编辑器自动编号的副作用。

### 验证 (Verified)
- 在嘉立创 EDA 实景连线 555 工程上检出 `U1` 欠压、`LED1` 无限流与 `U2.EP` 悬空；`npm test` 3/3 通过。
- 详单见：[docs/iteration-1-review.md](./docs/iteration-1-review.md)

---

## [v0.1.0] — 2026-12-04（起步立项：CLI 连通与工程骨架）

### 新增 (Added)
- 初始化 TypeScript（Node.js 原生运行）零外部依赖工程骨架与中文 `README.md`（含 `#嘉立创EDA AI生态热身赛` 话题）。
- 实现 `lceda-pro` CLI 桥接层（[src/cli/lceda.ts](./src/cli/lceda.ts)）与 `doctor` / `scan` 命令，跑通嘉立创 EDA V4.1.123 会话连通与 555 呼吸灯练习工程验证。
