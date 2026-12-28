# 更新记录 (Changelog)

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，完整记录 **OhmWatch** 的每一次迭代演进、问题修复与实测结果。

---

## [v1.3.0] — 2026-12-28

- 内置离线 `ngspice 46` WASM 电路仿真，支持通过 `--sim-preflight` 对原理图做直流预检。
- 加强 PCB 与 Gerber 审查，识别换层缺少过孔导致的断路风险。无法确认 `VCC` 电压时保留 `UNKNOWN`，避免误判。
- 新增三阶段防冒烟回板点测工单，标出探测焊盘与坐标，辅助分步上电核验。
- 新手通俗模式解释问题与排查步骤，双语单文件 HTML 报告可离线查看。改进桌面响应式布局、键盘操作、证据定位与 Gerber 缩放。
- 减少前端首载资源，打包时共享 `ngspice.mjs`，随 Windows 社区包提供可执行 MCP 服务。社区包未签名（`signed=false`）。
- 改进多模型审查与仿真证据处理，支持取消扫描，校验报告与输入的一致性，并对 Windows NTFS 并发建锁时的瞬时错误做有限重试。

## [v1.1.0] — 2026-12-16（可靠性与 Session Token 加固、Batch 2 盲测验证、83 款内置 IC、18 MCP 工具与双引擎协同升级）

### 新增 (Added)
- **Batch 2 外部第三方开源工程盲测集（Dev / Holdout 严格隔离）**：
  - 冻结 6 块独立 GitHub 开源工程（`ext-07..09` Dev 调优集、`ext-10..12` Holdout 盲测集，显式 SPDX 协议与 SHA-256 校验，源工程由 `.gitignore` 严格隔离不入库），覆盖 RS-485、BLDC 电调、USB-C PD 双向电源、隔离 CAN/CAN-FD 与多路风扇控制；
  - 沉淀完整独立核验报告 [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](./benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md)，严格保留开封 Dev（`10 TP / 0 FP = 100.0%`）与 Holdout 一次性盲测基线（`24 TP / 8 FP = 75.0%`）。
- **内置验证器件库扩充至 83 款与分级确定性规则（含 Holdout 暴露边缘修复）**：
  - 新增 `SCT2650`、`IP5355`、`XB8886`、`ME6214`、`CH32V203`（`knowledge audit-builtin` 保持 `0` 冲突、`0` 缺引用）；
  - 新增 `ELEC-BOOTSTRAP-CAP-MISSING`（`ACTIVE`）、`ELEC-ISOLATION-GROUND-SHORT`（`ACTIVE`，限定真实隔离器件并排除非隔离 Buck `GND1/GND2`）、`PROTO-SPI-CS-CONFLICT`（`SHADOW`）、`ELEC-BJT-OPEN-EMITTER`（`ACTIVE`）与 `DFM-DUPLICATE-DESIGNATOR`（`ACTIVE`），并升级 `PROTO-CAN-RS485-TERMINATION` 校验端接阻值（`~120Ω`）与 `={...}` 模板料号；
  - 升级 `ELEC-CROSS-VOLTAGE-DOMAIN` 按 `(uniqueId, designator)` 复合键隔离跨页同位号多物理实例并豁免开漏 `3.3V` 上拉，升级 `ELEC-POWER-VOLTAGE-RANGE` 独立校验双电源收发器 `VIO/VDDIO` 接口轨压。
- **板级线索任务包 `InvestigationPacket` 与第 18 个 MCP 工具**：
  - 新增 [`src/ai/investigationPacket.ts`](./src/ai/investigationPacket.ts) 与第 18 个只读 MCP 工具 **`ohmwatch_investigation_brief`**（以及 `ohmwatch_scan.investigationSummary`、CLI `--ai-brief`、`--enable-web-search`、`--cross-review-model`），自动提取待验算分压/热耗散、未收录 IC 缺口、连接异常与待复核确定性列表；
  - Web/桌面工作台新增 **「复制板级引导提示词」**、受控联网检索开关（默认关闭）与独立交叉复核模型配置（`crossReviewModel` / `crossReviewProvider`），前端卡片直观展示旁注核验与工具调用证据。

### 变更与安全加固 (Changed & Security)
- **`UNKNOWN` 审查结论对齐与 `/api/ai-review` 全厂商统一**：
  - `assessReviewStatus`（`src/analyzer/reviewStatus.ts`）不再从高危级别推断 `ISSUES_FOUND`，仅显式 `conclusion === 'FAIL'` 触发 `ISSUES_FOUND`，缺失或 `UNKNOWN` 写入 `evidenceGaps`；
  - 新增 `ui/server/aiReviewAdapter.ts`，将 Web/Desktop `/api/ai-review` 全厂商路径统一收敛至 `runDualEngineHardwareReview`（删除裸 `generateText` 旁路），并支持独立 `crossReviewProvider` 路由。
- **全栈随机 Session Token (`X-OhmWatch-Token`) 与权限/发行链路加固**：
  - 本地服务与 Tauri 桌面端每次启动生成随机 Session Token（`ui/server/requestGuard.ts`、`ui/src-tauri/src/lib.rs` `get_bridge_config`），除 `/api/health` 与 `OPTIONS` 外所有 `/api/*` 强制鉴权（图片与 PDF 端点额外支持 `?token=` 兜底）；
  - 修复 [`src/security/approval.ts`](./src/security/approval.ts) 在 Windows 管理员默认 DACL 环境下残留显式 `BUILTIN\Administrators` ACE 导致状态目录加固失败的问题（同步清除常见非当前用户/SYSTEM ACE）；
  - 修复 Tauri 桌面端 CSP（`http://127.0.0.1:*`）与无阻塞端口分配、修复 `.github/workflows/release-windows.yml` `secrets` 表达式语法与 `RELEASE_NOTES.md` 挂载、统一 `APP_VERSION` / `learnedKnowledge` / UI 默认版本号至 `1.1.0` 并修复 `/api/report` 覆盖盲区透传。
- **`.epro`/`.epro2` 解析修复与分类器降噪**：
  - 修复 `epro2Schema.ts` 与 `epro1Parser.ts` 的 `Device → Symbol` 继承及纯数字 `partId` 料号问题；完善排针/PTC/焊盘排除、单脚 BOM 配对插头豁免、双向 DRP VBUS 电容豁免及 `FD6288` IO 轨补充。
- **LLM 网关结构化信封兼容、工具协同与验证器升级**：
  - [`src/llm/schemas/llmResponseSchema.ts`](./src/llm/schemas/llmResponseSchema.ts)：在严禁 `shell`/`fixPlan`/`trustLevel` 等危险键的前提下，兼容模型将结构化 `content` 作为 JSON 对象返回并统一归一化为字符串；
  - [`src/ai/hardwareTools.ts`](./src/ai/hardwareTools.ts)、[`src/ai/findingVerifier.ts`](./src/ai/findingVerifier.ts) 与 [`src/ai/dualEngineReview.ts`](./src/ai/dualEngineReview.ts)：补齐 `buck_fb_vout` 公式支持、为只读工具补充 `argsHint`、支持 `{ designator, pin }` 反查与 `allInstances`、兼容 `U1:VSENSE` 冒号引脚语法，并为 `AI_CROSS_REVIEW_AUDIT` 注入 `citedComponents`；
  - [`src/llm/providerConfig.ts`](./src/llm/providerConfig.ts) 与 [`src/llm/providers/openaiCompatibleProvider.ts`](./src/llm/providers/openaiCompatibleProvider.ts)：提升受控上限至 `16384` tokens / `180s`（默认预算不变），对 DashScope Qwen3.5+ 施加 `thinking_budget: 2048` 限幅、仅显式开启时附带 `enable_search` 并修复 `deepseek-v4*` 思考标记兼容性。
- **全仓版本同步至 `1.1.0`**。

### 验证 (Verified)
- 离线单元测试 `npm test`（**698 / 698**）、前后端 TypeScript 类型检查、`npm run build --prefix ui`、`npm run build:server --prefix ui`、`cargo check`、`npm run release:versions` 与 `knowledge audit-builtin`（`total=83`, `missingCitation=0`, `physicsConflict=0`）全部通过。
- 线上受控双引擎 5 模型实测完成（`qwen-plus` 基线 + `deepseek-v4.1-flash`、`qwen3.8-flash`、`qwen3.8-max`、`glm-5.4`）：`deepseek-v4.1-flash` 在 Holdout 上达成 **`88.9%` (`8/9`) 精确率**并独立检出 **`5` 项真实盲区缺陷**（如 `ext-12` `TPS5430` `2.44V` 分压错配、`CH340C V3` 3.3V 未短接、`ext-11 R6 10kΩ`），`qwen3.8-flash` 实现 **`3/3` 全板完成与 `11/11` 工具命中**，`qwen3.8-max` 在 `ext-10` 交叉复核中零误杀纠偏 **`7/8` 确定性误报**。

---

## [v1.0.0] — 2026-12-13（三阶段 `SCH → PCB → Gerber + SYNC` 审查引擎、桌面工作台、受控双引擎 AI 复核与全面质量加固）

### 新增 (Added)
- **三阶段 + 跨阶段确定性硬件审查引擎（`SCH → PCB → Gerber/CAM + SYNC`）**：
  - 统一五态审查结论（`PASS` / `FAIL` / `RISK` / `UNKNOWN` / `NOT_APPLICABLE`）与覆盖盲区/采集缺口透明披露，禁止将零告警伪装为打样许可；
  - 零外部依赖纯 TypeScript Gerber RS-274X + Excellon DRL 制造审查引擎（`src/gerber/`、`src/analyzer/gerberRules.ts`），遇到负片极性（`%LPC*%`）或未展开宏表达式诚实降级为 `UNKNOWN`；
  - PCB 物理实现扩展审查（`src/analyzer/pcbPhysicalRules.ts`、`src/analyzer/routingRules.ts`）与跨阶段一致性校验（`src/analyzer/crossStageSyncRules.ts`、`src/analyzer/stageInvalidation.ts`）；
  - 设计前硬件约束简报（`src/policy/designBrief.ts`、`ohmwatch_design_brief` MCP 工具）与用户错漏反馈学习闭环（`src/policy/learnedKnowledge.ts`）。
- **受控双引擎独立 AI 复核（`src/ai/`）**：
  - CLI `--mode deep --ai` 与官方 DeepSeek Flash（`deepseek-flash`）工作台路径接入有界独立审查：不预读确定性规则告警，仅基于真实网表/引脚/器件证据核验后交叉复核；未证实结论不进入自动修复。
- **双语桌面与 Web 工作台（`ui/`）**：
  - 基于 React 19 + Vite + Tauri v2 的独立桌面与浏览器工作台，内置离线 EasyEDA 查看器、中英文即时切换、真实 `lceda-pro` 位号高亮定位（`POST /api/locate`）与独立后端打包脚本。

### 变更与安全加固 (Changed & Security)
- 加固 SHA-256 快照复用校验、审批完整性、本地路径与符号链接守卫、跨站请求检查及反馈路径脱敏（详见 `docs/RELIABILITY_REVIEW.md`）。
- 规格书公开下载（`src/security/publicDownload.ts`）逐跳校验公网 IPv4、固定 DNS、限制重定向次数、耗时与体积；UI 模型 API Key 仅存当前会话并清理历史明文存储。
- 统一全仓（CLI、API、MCP、UI、Tauri、Cargo、lockfiles 与文档）版本号为 **`1.0.0`**（`v1.0.0`），同步提供 `scripts/release-check.mjs` 与 `scripts/export-release-artifacts.mjs` 发行校验流水线。

### 验证 (Verified)
- 离线单元测试 `npm test`：**638 / 638** 全通过（0 失败），`npm run release:versions`、`npm run typecheck`、`npm run typecheck --prefix ui`、`npm run build --prefix ui` 与 `npm run build:server --prefix ui` 全部通过。

## [v0.7.0] — 2026-12-08（一档受控原理图自动修复闭环、`SCH_Source*` 执行器、外部 6 板 100% 精确率/召回率与 AGPL-3.0 双重授权）

### 新增 (Added)
- **板型自适应策略与定点豁免层**（[src/policy/boardPolicy.ts](./src/policy/boardPolicy.ts)）：新增 5 套内置板型预设（`mcu-mainboard` / `sensor-breakout` / `power-industrial` / `compact-fc` / `hand-solder-proto`）、确定性板型画像推荐（`policy init`）、硬底线防全局关闭校验（`policy validate`）、带理由的单器件/单网络 `waivers` 强制公示，以及 4 项自动修复旋钮（含经实测验证的 `2.2kΩ` 0402/0603/0805 立创基础库 C 号 `C25879`/`C4190`/`C17520`）。
- **AI 芯片手册规则编译闭环**（[src/datasheet/draftValidator.ts](./src/datasheet/draftValidator.ts)）：新增 `datasheet gaps`（未收录主动 IC 缺口扫描与 AI 提取提示词）与 `datasheet validate --strict-quotes`（物理边界校验 + 当前板卡真实引脚干跑预览防编造）。
- **一档高确定性不破线原理图受控自动修复闭环**（`v0.7.0-tier1-schematic-safe`）：
  - 新增 [src/fixer/passiveCatalog.ts](./src/fixer/passiveCatalog.ts)：固化经本机 `lceda-pro` 实测验证的 `0402`/`0603`/`0805` 立创 SMT 基础库 12 款阻容 C 号，自动嗅探当前板卡主流封装并支持 `plan --pkg` 覆盖；
  - 新增 [src/fixer/operations.ts](./src/fixer/operations.ts)：扩展 4 类一档安全操作（`assign_designator`、`ground_exposed_pad`、`attach_pin_passive`、`add_i2c_pullup`），审批单明示完整 C 号、耐压与落点方式，`plan` 新增 `--kinds` / `--exclude` / `--pkg` 筛选；
  - 新增 [src/fixer/schematicPlacement.ts](./src/fixer/schematicPlacement.ts) 与 [src/fixer/lcedaSchematicExecutor.ts](./src/fixer/lcedaSchematicExecutor.ts)：遵循官方 `easyeda-cli-skill` 规范采用快速异步 `SCH_Source*` 源数据通道 + `waitForPersistReady` 落盘屏障 + 混合避让策略，并支持 `apply --export-epro2`（直接吐出 `*_fixed.epro2`）与 `--export-png` 高清原理图导出。
- **白名单拓扑差分复验与既有 PCB 同步提示**（`src/application/verify.ts`）：在隔离副本独立复扫中校验既有器件与非目标引脚 100% 不变、仅允许已审批目标引脚与新增阻容变化、自动适配 EasyEDA Pro 瞬态 `ggeN` 编号漂移，并在不改动既有 PCB 时输出 `pcbSyncRequired` 提示。
- **P2-3 规则模块化拆分与外部 6 板 100% 精确率/召回率**：`src/analyzer/rules.ts` 拆分为 6 个模块，新增 3 类跨芯片家族通用规格书规则，6 块第三方开源板达成 `19/19 (100%)` 精确率与 `8/8 (100%)` 缺陷召回。
- **跨规格书引擎模块化拆分（`v0.7.x` 前置重构）**：将 1,474 行的 [src/datasheet/specs.ts](./src/datasheet/specs.ts) 按严格无环 DAG 拆分为 `types.ts`、`profileValidation.ts`、`profileLoader.ts`、`coveragePolicy.ts`、`ruleExecutor.ts` 5 个职责单一子模块，保留 `specs.ts` 向后兼容汇总入口，并新增 [tests/datasheet_modular_architecture.test.ts](./tests/datasheet_modular_architecture.test.ts) 锁定兼容导出、无环依赖与 27 款内置芯片规格自检。

### 变更与授权升级 (Changed & Licensing)
- **双重授权体系升级（`v0.7.0+`）**：自 `v0.7.0` 起，OhmWatch 社区版由 `MIT` 迁移为 **`AGPL-3.0-only`**（[LICENSE](./LICENSE)），并为闭源集成与专有部署提供独立商业授权说明（[COMMERCIAL-LICENSING.md](./COMMERCIAL-LICENSING.md)）；`v0.6.1` 及此前版本仍保持原 **MIT License** 授权，不会被追溯撤销。同步新增版权审计 [docs/legal/LICENSE_AUDIT.md](./docs/legal/LICENSE_AUDIT.md)、第三方声明 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 与贡献者协议草案 [CLA-DRAFT.md](./CLA-DRAFT.md)。

### 验证 (Verified)
- 离线单元测试 `npm test`：**428 / 428** 全通过，`npm run typecheck` 零错误。
- 外部 6 板实测端到端延迟与零回归：`ext-01`（`10.23s`）至 `ext-06`（`11.65s`），平均 **`27.73s`**，全部保持 `19 TP / 0 FP` 与源工程 SHA-256 零改动（详单见 [docs/BENCHMARK.md](./docs/BENCHMARK.md)）。
- 真机 `lceda-pro` 端到端闭环：`npm run test:integration`（Stage F Case 1~3 扫描 + Case 2 受控修复幂等闭环）、`case1-555-charger`（3 项：EP + CC1/CC2）、`case2-mcu-board`（3 项：`?->C2` + V3 + BOOT0）、`STM32F103 MiniDev Rev1`（4 项：V3 + BOOT0 + I2C1_SCL/SDA + `pcbSyncRequired`）全部 `SUCCEEDED / PASS`，源工程 SHA-256 零改动，全部导出高清 PNG 视觉验收通过。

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

---

## [v0.1.0] — 2026-12-04（起步立项：CLI 连通与工程骨架）

### 新增 (Added)
- 初始化 TypeScript（Node.js 原生运行）零外部依赖工程骨架与中文 `README.md`（含 `#嘉立创EDA AI生态热身赛` 话题）。
- 实现 `lceda-pro` CLI 桥接层（[src/cli/lceda.ts](./src/cli/lceda.ts)）与 `doctor` / `scan` 命令，跑通嘉立创 EDA V4.1.123 会话连通与 555 呼吸灯练习工程验证。
