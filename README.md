# OhmWatch — 面向嘉立创EDA的证据锚定电气安全审查与受控审批修复 Agent

> 参赛话题：#嘉立创EDA AI生态热身赛 · [完整更新记录 (CHANGELOG.md)](./CHANGELOG.md) · [V0.6.1 验收矩阵](./docs/v0.6.1/03-验收矩阵.csv)

**OhmWatch** 是一个面向 **嘉立创EDA专业版内置 CLI (`lceda-pro` V4.1.70+)** 与 **`.eprj3` 工程格式** 的硬件电气安全、跨规格书约束与 DFM 联合审查系统。系统采用 **“只读扫描 → 确定性计划 → 独立人工终端审批 → 隔离副本受控执行 → 独立重扫复验”** 的安全架构，并支持作为标准只读 **MCP Server** 或 **Agent Skill** 接入主流 AI 宿主。

> **安全边界声明**：OhmWatch 严禁原地修改（`--in-place`）或覆盖调用者指定目录（`--out-project`）；旧版无审批 `fix` / `ohmwatch_fix` 入口已禁用并返回 `MIGRATION_REQUIRED`。当前版本仅对唯一可证明安全的**未编号位号分配（`assign_designator`）**提供受审批隔离执行，其余电气/协议/热设计/PCB 违规均为**仅建议模式**。不得声称通过 ERC/DRC 即证明电路完全电气安全。

---

## 功能状态矩阵（如实标注）

| 能力模块 | 当前状态 | 验证方式与证据 |
| --- | --- | --- |
| `.eprj3` 隔离副本无头只读扫描（SHA-256 零改动） | **Verified (Requires LCEDA Pro)** | 本机 `lceda-pro.exe` 实测 Case 1~3 全命中，源哈希不变（[manifest.json](./evidence/stage-f/manifest.json)） |
| 路径守卫 / 链接与 Junction 防护 / 自有临时目录清理 | **Verified** | 离线回归与负测 `A-01 ~ A-06` 全通过（[security.test.ts](./tests/security.test.ts)） |
| 确定性计划 + 独立人工审批（原子锁）+ 隔离副本 `assign_designator` + 独立复验 | **Verified (Requires LCEDA Pro)** | 离线合同/并发/故障注入 `B-01 ~ B-10` + 本机 `case2` 真机闭环 `PASS`（[case2-approved-fix-verify.json](./evidence/stage-f/case2-approved-fix-verify.json)） |
| 显式电压模型 / Type-C 角色 / NXP UM10204 I2C 公式 / 电容双端压差与极性 / 散热焊盘复核 | **Verified** | 离线规则与探针回归 `D-01 ~ D-08` 及多轮边界测试全通过（[rules.test.ts](./tests/rules.test.ts)） |
| 跨规格书约束引擎（内置 5 款 + 工程 `datasheets/*.json` 扩展） | **Verified** | 覆盖悬空、误接禁止网络与 EP 接错网络校验（[datasheet_mcp.test.ts](./tests/datasheet_mcp.test.ts)） |
| 语义证据锚定校验 / Prompt Injection 拦截 / 最大二分匹配评测 | **Verified (Offline)** | 离线负测与二分匹配 `C-01 ~ C-10` 全通过（[semantic.test.ts](./tests/semantic.test.ts)） |
| 有限步 Agent 运行时 + Typed Provider 契约（防 SSRF / 暂态重试 / 失败降级） | **Verified (Offline)** | Fake Provider 契约测试 `E-01 ~ E-04, E-06` 全通过（[agent_provider.test.ts](./tests/agent_provider.test.ts)） |
| 标准 stdio MCP Server（只读 + 计划查询，无 `approve` / 默认无 `apply`） | **Verified** | 协议协商与隔离边界测试通过（[workflow.test.ts](./tests/workflow.test.ts)） |
| 真实大模型 API 端到端实测与多厂商 Benchmark（`E-05` / `F-06`） | **Not run / Blocked** | 需操作者显式授权 API Key 后执行 `npm run bench`；绝不以 mock 冒充真实厂商 |
| 电气/协议/PCB 自动改线与推挤 | **Advice-only (Not enabled)** | 前置条件与连通性复验未完备前仅输出人工建议（`autoFixable: false`） |

---

## 核心架构与能力

1. **双通道工程采集（明确区分副作用边界）**：
   - **`.eprj3` 隔离副本无头模式（推荐，`--project <dir>`）**：通过 `pathGuard` 校验可信根目录并拒绝符号链接/NTFS junction，递归发现 `.esch2`/`.epcb2` 并解析原始未编号 `PrimitiveId`，在 `mkdtemp` 自有暂存副本中运行 `lceda-pro open --headless true`、`JLCEDA` v2 网表、`SCH_Drc`、`PCB_Drc.checkDetailed` 与 `format validate`（仅统计 error 级格式错误），**源工程 SHA-256 100% 字节级零改动**。
   - **活跃窗口直连模式（省略 `--project`）**：直连当前打开的嘉立创EDA专业版窗口；**注意**：该模式调用 `sch_Netlist.getNetlist()` 可能触发编辑器自动编号并切换当前文档标签，CLI 启动时会打印明确副作用警告。
2. **三层联合审查与盲区透明披露**：
   - **Layer 1 确定性电气与 DFM 引擎**：显式电压规格模型（`operatingRange` / `discreteRails` / `absoluteMaximum` / `unknown`，原始单值不推断 `0..max`）、连接器/排阻/多轨 IC 精确分类、LED 电源地及 GPIO 直驱限流检查、Type-C 角色判定、NXP UM10204 I2C 阻值公式、电容双端电势差与极性反接检测、未收录型号散热焊盘 `REVIEW_REQUIRED`；对无电压数字的电源网络（如 `VCC`、`V_SYS`）主动输出 `ELEC-POWER-COVERAGE-NOTICE` 盲区提示，不再静默跳过。
   - **Layer 1.5 跨规格书引脚与热降额引擎**：内置 `TP4056` / `NE555` / `STM32F103` / `CH340` / `AMS1117` 约束并自动加载工程目录 `datasheets/*.json`；同时检出悬空、误接禁止网络（如 `PROG->5V`、`RESET->GND`、`V3->5V`）及 EP 误接非地网络；线性稳压器热模型显式声明假设负载电流与热阻，不声称实测温升。
   - **Layer 2 大模型语义引擎（`--ai`，可选）**：统一证据验证器校验真实位号、引脚归属、**实际网络连接关系**与受控手册注册表，限制模型不得拉高未确认结论严重度，拦截 Prompt Injection 与响应截断（`finishReason=length`）；AI 层任何异常自动降级，完整保留确定性报告。
3. **受控审批隔离修复与独立复验（`plan -> approve -> apply -> verify`）**：
   - `plan` 仅对未编号器件生成确定性 `assign_designator` 计划并冻结 `planHash`；
   - `approve` 强制在独立交互式终端手动输入确认口令（禁止 `--yes`），审批记录短期有效且通过 OS 级独占锁原子一次性消费；
   - `apply` 核验 `planHash`、`sourceHash` 与审批后，通过官方 `--code-file` 在唯一隔离副本中执行并严格校验 `save()` 返回值；随后在**不重叠的独立暂存根**重新打开副本做完整复验（核对源未变、位号全局唯一、器件/引脚/网络拓扑不变与稳定违规指纹无新增/升级），异常或 EDA 未完成时标 `ROLLED_BACK` / `VERIFY_INCOMPLETE` 绝不发布。

---

## 快速开始

### 环境要求与配置变量
- **Node.js >= 22.18**（支持 Node 22/24/26，零外部依赖）
- **嘉立创EDA专业版 V4.1.70+**（仅真机扫描与集成测试需要；离线单元测试无需安装 EDA）
- **可选环境变量（操作者配置）**：
  - `LCEDA_PRO_BIN`：自定义 `lceda-pro.exe` 路径（未设置时自动探测常见路径与 `PATH`）
  - `OHMWATCH_ALLOWED_ROOTS`：允许读取的工程根目录白名单（多路径用系统分隔符隔开，默认为当前工作目录 `cwd`）
  - `OHMWATCH_TMP_DIR`：独立临时工作区根目录（不得与源工程重叠，默认为 `<cwd>/.ohmwatch-tmp`）

### 常用命令（全部可复现）
```bash
# 1. 环境自检与帮助
node src/index.ts --version
node src/index.ts --help
npm run doctor

# 2. 运行全部离线测试（安全护栏、审批闭环、证据/评测、电气规则、Agent/Provider、Tool Registry、CLI 健壮性、多轮边界回归）
npm test

# 3. 无头只读扫描 3 套内置 .eprj3 案例（可加 --out-md report.md --out report.json）
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 4. 受控审批隔离修复闭环（以含未编号器件的 case2 为例）
node src/index.ts plan --project examples/case2-mcu-board
node src/index.ts approve --plan <PLAN_ID>
node src/index.ts apply --plan <PLAN_ID>
node src/index.ts verify --run <RUN_ID>

# 5. 本机真机 EDA 集成回归（扫描三案例 + 临时副本受控修复复验，证据写入 evidence/stage-f/）
npm run test:integration

# 6. 启动只读标准 stdio MCP Server（不包含 approve 工具）
npm run mcp

# 7. 开启大模型语义审查或多厂商横向评测（仅在操作者显式提供授权 API Key 时上传脱敏网表摘要）
node src/index.ts scan --project examples/case1-555-charger --ai --provider deepseek --model deepseek-chat
npm run bench
```

---

## 已知限制与威胁边界

1. **OS 隔离边界**：路径白名单与自有临时目录校验运行在当前 OS 账户权限下，不能对抗同账户恶意进程；强隔离部署需使用独立 OS 用户或只读容器挂载。
2. **数据上传边界**：默认扫描与修复 100% 本地离线执行，不发送网络请求；仅在显式启用 `--ai` 或 `npm run bench` 时向配置的 HTTPS Endpoint 上传工程器件/网表摘要（API Key 仅从环境变量读取，绝不写入日志或报告）。
3. **规则覆盖范围**：无电压数字的电源网络（如 `VCC`/`V_SYS`）与 `canvas_fallback` 无网表状态会触发覆盖率盲区声明而非静默跳过或误报；采集层已支持遍历工程内全部原理图页与主板并在报告中披露 `板 X/Y · 原理图页 M/N` 覆盖范围。
4. **测试样例来源**：当前 3 套 `.eprj3` 案例为仓库内置教学/验证工程，建议结合外部第三方真实工程持续扩充回归集。

---

## 实测证据索引

- 基线审计：[evidence/baseline/baseline.json](./evidence/baseline/baseline.json)
- 阶段 F 真机集成汇总：[evidence/stage-f/manifest.json](./evidence/stage-f/manifest.json)
- 完整 V0.6.1 验收矩阵：[docs/v0.6.1/03-验收矩阵.csv](./docs/v0.6.1/03-验收矩阵.csv)
- 迭代开发复盘：[iteration-1](./docs/iteration-1-review.md) · [iteration-2](./docs/iteration-2-review.md) · [iteration-3](./docs/iteration-3-review.md) · [iteration-4](./docs/iteration-4-review.md) · [iteration-5](./docs/iteration-5-review.md)

## 开源协议

[MIT License](./LICENSE)
