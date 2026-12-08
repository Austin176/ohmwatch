# OhmWatch — 面向嘉立创EDA专业版的只读电气安全与 DFM 审查工具

> [完整更新记录 (CHANGELOG.md)](./CHANGELOG.md) · [外部 6 板实测汇总](./benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md) · [STM32 开发板从画板到检测实录](./showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [P1 外部 LLM 实证报告](./benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md) · [项目方向指南](./docs/PROJECT_COMPASS_PROMPT.md)

**OhmWatch** 是面向 **嘉立创EDA专业版内置 CLI（`lceda-pro` V4.1.70+）**、**`.eprj3` 工程文件夹** 及 **`.epro` / `.epro2` 单文件工程归档** 的硬件电气安全、跨规格书约束与 DFM 联合审查工具。

核心用户价值：**在打样前帮画板工程师发现自己没注意到的真实电路问题，且误报低到值得信赖。**

> **安全边界声明**：
> - 确定性规则优先，AI 审查默认关闭；AI 结论必须经独立 Evidence Validator 校验后才能输出。
> - 对用户原始工程（`.eprj3` 或 `.epro`/`.epro2`）严格**只读**，全部在隔离临时副本中执行并做前后 SHA-256 校验；严禁原地修改（`--in-place`）或覆盖调用者目录（`--out-project`）。
> - 旧版无审批 `fix` / `ohmwatch_fix` 与绕过网关的旧版 `scan --ai` / `bench` 均已禁用。当前仅对唯一可证明安全的**未编号位号分配（`assign_designator`）**提供人工审批后的隔离副本执行，其余电气/协议/热设计/PCB 违规均为**仅建议模式**。

---

## 功能状态矩阵（如实标注）

| 能力模块 | 当前状态 | 验证方式与实测证据 |
| --- | --- | --- |
| `.eprj3` 与 `.epro`/`.epro2` 隔离副本无头只读扫描（源 SHA-256 零改动） | **Verified (Requires LCEDA Pro)** | 本机 `lceda-pro.exe` 实测 3 块自画工程 + 6 块 GitHub 第三方开源工程全部跑通，源哈希 100% 不变 |
| Layer 1 确定性电气安全与 DFM 规则引擎 | **Verified (6 外部真板 `19/19` 零误报)** | 覆盖电源电压范围、跨电压域、电容降额与极性反接、LED 限流、I2C 上拉、Type-C 角色、单端悬空被动件、超低阻值电源死短路、降压续流/电源保护二极管反接、未编号位号与 SMT 扩展库；见 [P2_EXTERNAL_BENCHMARK_SUMMARY.md](./benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md) |
| Layer 1.5 跨规格书约束引擎（内置 **27 款**验证芯片 + 工程 `datasheets/*.json` 审批扩展） | **Verified** | 内置 `TP4056`/`NE555`/`STM32F1`/`STM32F4`/`CH340`/`AMS1117-3.3/5.0`/`BQ25622`/`XC6206`/`TLV75733`/`SL2.1A`/`REF2033`/`TMS320F280039C`/`ATtiny1616`/`ME6211`/`ESP32-S3`/`ESP32-C3`/`RP2040`/`CP2102N`/`TPS5450`/`SC662K`/`W25Q`/`MPU-6500`/`BMP280`/`FT232R`/`MAX3232`/`MT3608`，支持关键引脚悬空/误接、EP 接地、LDO 压差/热耗散/输入电容下限、**内部稳压脚禁止外供**、**模拟输出最大容性负载**及 **内核 VREG 低 ESR 陶瓷电容**检查 |
| 路径守卫 / 符号链接与 Junction 防护 / 自有临时目录安全清理 | **Verified** | 离线安全负测与单文件归档边界测试全通过（[security.test.ts](./tests/security.test.ts)、[epro_archive_scan.test.ts](./tests/epro_archive_scan.test.ts)） |
| 确定性计划 + 独立人工终端审批（原子锁）+ 隔离副本 `assign_designator` + 独立复验 | **Verified (Requires LCEDA Pro)** | 仅支持 `.eprj3` 工程文件夹；离线合同/并发/故障注入 `B-01 ~ B-10` + `case2` 真机闭环 `PASS` |
| 受控 LLM 网关（`ControlledLLMGateway` + DNS 抗 SSRF + 独立 Evidence Validator） | **Verified / Bare-LLM NO-GO** | 已在 3 块外部开源板上完成 `qwen-plus` 真实端到端实测：无真实规格书上下文的裸模型精确率 `0% (0/8)`，按门槛暂缓重型 Agent LLM 集成（详见 [P1 外部实证报告](./benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md)） |
| 只读 Agent 规划执行（`agent`）与标准 stdio MCP Server（`mcp`） | **Verified** | 只读 4 阶段（`scan → inspect → datasheet → report`），Context 预算硬限制与只读门禁全量测试通过 |

---

## 实测效果一览（6 块非本人设计的 GitHub 开源真板）

截至 P2-3，OhmWatch 已在 **6 块覆盖不同板型的第三方开源工程**（太阳能 MPPT 充电板、SL2.1A USB Hub、TI C2000 DSP 电源平台、ESP-12F 机器人主控、STM32F405 无人机飞控、FT232+MT3608 升压适配器，共 288 器件 / 240 网络）上完成真实无头采集与逐条人工核验：

- **可操作告警精确率**：**`19 / 19 (100.0%)`**（从 P2 前的 `28.6%` 提升至 `100%`，累计消除 9 类真实工程误报/误分类）；
- **外部独立审图缺陷确定性召回**：**`8 / 8 (100.0%)`**，覆盖飞控板 **TPS5450 续流二极管 `D2` 正负极反接**、MPPT 板 **`BQ25622.REGN` 违规给外部 LDO 供电** / **`C1` 单端悬空** / **`ILIM` 悬空**、DSP 板 **TLV75733 输入总电容不足** / **缓冲 DAC `1nF > 100pF` 容性过载** / **内核 `VDD` 误用高 ESR 钽电容**、机器人板未连线 BOM 器件等；
- **内置规格书覆盖**：自动命中 6 块外部板上的 **22 颗**核心 IC；另附 [STM32F103 MiniDev 从零画板到检测清零实录](./showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) 端到端图文案例。

---

## 快速开始

### 环境要求与可选环境变量
- **Node.js >= 22.18**（支持 Node 22/24/26，零外部运行时依赖）
- **嘉立创EDA专业版 V4.1.70+**（仅真机扫描与集成测试需要；离线单元测试无需安装 EDA）
- **可选环境变量**：
  - `LCEDA_PRO_BIN`：自定义 `lceda-pro.exe` 路径（未设置时自动探测常见路径与 `PATH`）
  - `OHMWATCH_ALLOWED_ROOTS`：允许读取的工程根目录白名单（多路径用系统分隔符隔开，默认为当前工作目录 `cwd`）
  - `OHMWATCH_TMP_DIR`：独立临时工作区根目录（不得与源工程重叠，默认为 `<cwd>/.ohmwatch-tmp`）

### 常用命令
```bash
# 1. 环境自检与帮助
node src/index.ts --version
node src/index.ts --help
npm run doctor

# 2. 运行全部离线测试（400+ 项：确定性规则、规格书库、安全护栏、审批闭环、Agent/Gateway 契约）
npm test
npm run typecheck

# 3. 无头只读扫描：支持 .eprj3 工程文件夹 或 .epro/.epro2 单文件归档（源工程零改动）
npm run scan:case1
npm run scan:case2
npm run scan:case3
node src/index.ts scan --project ./path/to/my_board.epro2 --out-md report.md --out report.json

# 如需扫描当前工作目录之外的工程，请显式授权根目录：
# PowerShell: $env:OHMWATCH_ALLOWED_ROOTS="D:\PCB_Projects"; node src/index.ts scan --project "D:\PCB_Projects\demo.epro2" --out-md report.md

# 4. 只读 Agent 审查（4 阶段有界只读流水线，AI 默认关闭）
node src/index.ts agent --project examples/case2-mcu-board --task "执行只读电路安全审查"

# 5. 受控审批隔离修复闭环（仅限 .eprj3 工程的未编号位号分配）
node src/index.ts plan --project examples/case2-mcu-board
node src/index.ts approve --plan <PLAN_ID>
node src/index.ts apply --plan <PLAN_ID>
node src/index.ts verify --run <RUN_ID>

# 6. 启动只读标准 stdio MCP Server（不暴露 approve 工具，默认不启用 apply）
npm run mcp

# 7. 受控 LLM 连通性探针与轻量语义审查（默认关闭，需显式 --enable-ai-review 并配置环境变量密钥）
node src/index.ts llm smoke --enable-ai-review
node src/index.ts llm review --project examples/case1-555-charger --enable-ai-review
```

---

## 已知限制与威胁边界

1. **输入格式边界**：`scan` 同时支持 `.eprj3` 工程目录/文件与 `.epro`/`.epro2` 单文件归档（上限 32 MiB，自动隔离无头转换后清理临时目录，源文件 SHA-256 零改动）；受审批修复闭环（`plan`/`apply`/`verify`）与 `agent` 仍仅接受 `.eprj3` 工程目录。
2. **OS 隔离边界**：路径白名单与自有临时目录校验运行在当前 OS 账户权限下，不防御同进程任意代码或本机管理员权限篡改。
3. **数据与网络边界**：默认扫描 100% 本地离线执行，不发送网络请求；仅在显式执行 `llm smoke` / `llm review --enable-ai-review` 时通过 `ControlledLLMGateway`（强制 HTTPS + DNS 抗 SSRF + 凭据脱敏）访问配置端点。
4. **盲区透明披露**：对不含电压数值的电源网络（如 `VDD`、`VBAT`）或 `canvas_fallback` 无网表状态，主动输出覆盖率盲区提示而非静默当作安全。

---

## 开源协议

[MIT License](./LICENSE)
