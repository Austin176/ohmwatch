<p align="center">
  <img src="docs/assets/ohmwatch-logo.svg" width="96" alt="OhmWatch logo" />
</p>

<h1 align="center">OhmWatch</h1>

<p align="center">
  嘉立创 EDA 专业版（EasyEDA Pro）的开源硬件安全与跨规格书审查工具：在打样前零误报抓出原生 ERC 放过、裸 AI 漏检的真实致命电路 Bug。
</p>

<p align="center">
  <a href="#有了嘉立创自带-ercdrc为什么还需要-ohmwatch"><b>比原生 DRC 强在哪</b></a> ·
  <a href="#核心亮点6-块第三方开源真板-100-精确率与-100-缺陷召回"><b>6 板外部盲测</b></a> ·
  <a href="#关于自动修复受控审批--隔离副本闭环"><b>自动修复机制</b></a> ·
  <a href="#效果展示"><b>STM32 前后对比</b></a> ·
  <a href="#安装与开始使用"><b>快速开始</b></a> ·
  <a href="benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md"><b>裸 LLM 实证</b></a> ·
  <a href="SKILL.md"><b>Agent Skill</b></a> ·
  <a href="CHANGELOG.md"><b>更新日志</b></a>
</p>

![OhmWatch 确定性硬件审查流程与外部真板实测战绩](docs/assets/ohmwatch-workflow.svg)

`OhmWatch` 是面向 **嘉立创 EDA 专业版（`lceda-pro` V4.1.70+）**、**`.eprj3` 工程目录** 及 **`.epro` / `.epro2` 单文件工程归档** 的硬件电气安全、跨芯片规格书约束与 DFM 联合审查引擎。你只需要把工程交给 OhmWatch（CLI / Agent Skill / 标准 stdio MCP），它会在隔离副本中通过官方 `lceda-pro` CLI 提取真实网表、器件属性与原生 DRC，**对源工程保持字节级只读（SHA-256 零改动）**，只输出经确定性规则与芯片数据手册证据锚定的真实电路隐患。

## 有了嘉立创自带 ERC/DRC，为什么还需要 OhmWatch？

一句话总结：**嘉立创原生 ERC/DRC 查的是“画得合不合几何与连通语法”（线断没断、间距够不够）；OhmWatch 查的是“连上了但上电会烧板、会跑飞、会不稳定的电路逻辑与芯片手册硬约束”。**

在实际打样中，大量返工恰恰出在 **原生原理图 ERC 显示 `PASS`** 的板子上：

| 真实硬件隐患（全部来自已验证真板） | 嘉立创原生 ERC / DRC | **OhmWatch** |
|---|:---:|---|
| **5V CH340 与 3.3V STM32 串口直连**（跨电压域击穿 IO） | `PASS`（不管电压域） | **`[CRITICAL]` 精确拦下**，标出涉事网络与压差 |
| **Buck 续流二极管正负极反接**（飞控板 `TPS5450 D2: A→PH, K→GND`） | `PASS`（连通即合法） | **`[CRITICAL]` 精确拦下**，避免上电直通烧芯片 |
| **芯片内部稳压脚违规给外部芯片供电**（`BQ25622.REGN → XC6206`） | `PASS`（不知芯片手册） | **`[HIGH]` 跨规格书规则命中**，覆盖 5 大 IC 家族 |
| **DAC 模拟输出外挂过大电容 / 内核 `VDD` 误用高 ESR 钽电容** | `PASS` | **`[HIGH]` 命中**（`1nF > 100pF`、`C16` 钽电容风险） |
| **LDO 输入电容不足 / 压差热耗散超限 / 电容耐压降额不足** | `PASS` | **`[HIGH]` 命中**，附芯片手册章节与立创 Datasheet 链接 |
| **LED 缺限流电阻 / I2C 缺上拉 / `BOOT0`、`V3`、`ILIM` 悬空** | `PASS` | **`[HIGH/MED]` 全检出**，并给出计算公式与推荐值 |
| **SMT 贴片降本 & 无头自动化接入 Agent/CI** | 需手工核对 BOM / 桌面点击 | **自动标出可替换基础库的扩展库阻容** + CLI / MCP 零改动盲审 |

> OhmWatch 不是替代原生 DRC，而是在**聚合嘉立创原生 ERC / PCB DRC** 的基础上，把硬件老工程师「核对芯片手册 + 查电源拓扑 + 控贴片成本」的审图经验固化成确定性规则。

## 核心亮点：6 块第三方开源真板 `100%` 精确率与 `100%` 缺陷召回

硬件工程师在打样前最大的痛点只有两个：**原生原理图 ERC 经常报 `PASS`，却放过了上电就炸板的逻辑与手册错误**；而直接把网表丢给大模型审图，又会高频编造电容/电压参数、误报满屏，根本不敢信。

我们在 **6 块非本人设计的 GitHub 第三方开源工程**（涵盖太阳能 MPPT 充电板、USB Hub、TI C2000 DSP 开关电源、2830⭐ 机器人主控板、STM32F4 无人机飞控、FT232+MT3608 升压适配器，共 `288` 器件 / `240` 网络）上做了端到端真实盲测与逐条芯片手册核验：

| 对比维度 | 嘉立创原生原理图 ERC | 裸 LLM 审图（同集实测 `qwen-plus`） | **OhmWatch（确定性 + 27 款跨规格书引擎）** |
|---|---|---|---|
| **外部真板告警精确率** | 仅查电气连通性，不管芯片手册与拓扑安全 | **`0.0%`（`0 TP / 8 FP`）**，高频编造规格书参数甚至给出破坏电路的错误建议 | **`100.0%`（`19 TP / 0 FP`）**，Clean 基线板零误报 |
| **外部独立真实缺陷召回** | 对二极管反接、内部 LDO 外供、DAC 容性过载、内核钽电容等报 `PASS` | **`0 / 8`**（在 MPPT 板上漏检 3 处真 Bug 并误报 5 处） | **`100.0%`（`8 / 8` 全部确定性命中）** |
| **源工程文件安全** | 直接在编辑器内操作 | 依赖外部云端，若配合写工具易误改工程 | **100% 字节级只读隔离副本 + 前后 SHA-256 校验**，严禁原地写 |
| **运行依赖与接入方式** | 需人工在桌面端逐项核对 | 需 API Key、有幻觉风险且耗时 20–40s | **Node >= 22.18 零 `npm install` 依赖**，支持 `.epro2` 直扫 / CLI / Skill / 只读 MCP |

### 在第三方开源真板上实抓的典型致命 Bug

1. **STM32F405 无人机飞控（`0xC0FFEE-ZY/Hardware-F4_Flight-Controller-ESC`）**：
   抓出 `[CRITICAL]` **`TPS5450` Buck 降压续流二极管 `D2 (SS56)` 正负极反接**（`A→PH, K→GND`，上电开关节点直通烧毁芯片）。
2. **太阳能 MPPT 充电板（`keith06388/mpptcharger2`）**：
   抓出 **`BQ25622.REGN` 内部自用稳压引脚违规给外部 LDO `XC6206` 供电**、`C1` 单端悬空、`BQ25622 ILIM` 悬空（同一块板上裸 LLM 漏检全部 3 项真缺陷并输出 5 条误报）。
3. **TI C2000 DSP 开关电源实验平台（`Epiphany-Leave/Switching-power-experimental-platform`）**：
   抓出缓冲 DAC 输出脚外挂 **`1nF > 100pF` 容性过载**、MCU 内核 **`VDD` 稳压轨误用高 ESR 钽电容 `C16`**、`TLV75733` 输入电容不足（`200nF < 1µF`）。
4. **2830⭐ 开源机器人主控板（`ace-trump-tech/MindPaw`）& Clean 基线板（`USBhub` / `FLARM-USB-Updater`）**：
   精准抓出留在 BOM 中却全引脚未连线的器件（`U4`/`U5`/`SPK1`），同时在 2 块设计完好的 Clean 开源板上保持 **0 误报**。

完整 6 板逐条证据表与人工核验明细见 [P2 外部 6 板实测汇总](benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md)，裸大模型实证对比见 [P1 外部 LLM 实证报告](benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md)。

## 关于自动修复：受控审批 + 隔离副本闭环（官方 CLI `SCH_Source*` 通道）

OhmWatch **内置一档高确定性原理图受控自动修复闭环**（基于嘉立创官方 `lceda-pro` CLI `SCH_Source*` 源数据接口 + `waitForPersistReady` 落盘屏障），坚持「绝不静默改原板、绝不擅动既有 PCB」的安全路线：

- **已跑通真机闭环的 4 类一档安全自动修复（`plan → approve → apply → verify`）**：
  1. **`assign_designator`**：多页原理图未编号位号（`?`）确定性自动分配；
  2. **`ground_exposed_pad`**：仅针对受控规格书明确规定 `EP→GND` 的悬空散热焊盘（如 `TP4056.EP`），顺引脚方向外挂 `GND` 标识（未知芯片 EP 严禁盲目接地）；
  3. **`attach_pin_passive`**：确定性悬空关键脚外挂立创基础库阻容（`STM32 BOOT0` 10kΩ 下拉、`CH340(5V) V3` 100nF 退耦、`Type-C CC1/CC2` 独立 5.1kΩ 下拉）；
  4. **`add_i2c_pullup`**：仅在确认唯一合法正电源域（`<= 5.5V`）时，为 `I2C SCL/SDA` 外挂 4.7kΩ 上拉（未知/混合电压域自动退回人工建议）。
- **混合避让 + 封装自动嗅探 + 可交付产物**：
  - 自动嗅探当前工程主流贴片封装（`0402`/`0603`/`0805`，支持 `plan --pkg` 覆盖）并匹配已验证的立创 SMT 基础库 C 号；在 `plan` 阶段支持 `--kinds` / `--exclude` 按需筛选，审批单明示完整 C 号、耐压与落点方式；
  - 引脚外侧空位充足时就近直连，密集芯片引脚自动引出水平短线标注网名并将新增阻容整齐排入图框外侧的空白安全区，严格顺走线方向、零倒插、零叠字；
  - 经独立终端原子锁审批并在隔离副本执行后，由白名单拓扑差分引擎完成独立二次复扫（校验非目标引脚 100% 不变、0 新电气告警、0 格式错误），支持 `--export-epro2` 直接吐出可导入嘉立创的 `*_fixed.epro2` 与 `--export-png` 导出高清原理图供视觉复核；若工程含既有 PCB，自动提示导入后执行「更新原理图到 PCB」。
- **为什么对破线/跨电压域/PCB 走线仍坚持只读建议？**
  - 嘉立创扩展 API 不提供编程式 Undo，破线改拓扑或推挤高速走线一旦误判会静默毁板；对这类高风险问题，OhmWatch 输出带位号、引脚、网络、芯片手册章节与计算公式的结构化整改清单供人工决策。

## 它能做什么

| 使用场景 | 能力 |
|---|---|
| **单文件 `.epro2` / `.eprj3` 零改动直扫** | 直接传入嘉立创导出的 `.epro` / `.epro2` 单文件或 `.eprj3` 工程目录，自动在受 PathGuard 保护的隔离临时副本中无头采集全工程网表与多页原理图，源工程 SHA-256 100% 零改动 |
| **Layer 1 电气安全规则引擎** | 覆盖电源电压区间/离散档位越界、跨电压域信号直连（如 5V↔3.3V）、电容差分耐压降额与极性反接、降压续流/保护二极管反接、LED 缺限流电阻、I2C 缺上拉、Type-C CC 角色、单端悬空被动件、超低阻值电源死短路 |
| **Layer 1.5 跨芯片规格书约束（内置 27 款 IC）** | 内置 `STM32F1/F4`、`ESP32-S3/C3`、`RP2040`、`TMS320F280039C`、`BQ25622`、`TPS5450`、`AMS1117`、`TLV75733`、`CH340`、`CP2102N`、`FT232R`、`SL2.1A`、`TP4056`、`MPU-6500` 等 **27 款**已核验芯片约束，查内部 LDO 外供（`REGN`/`V3`/`VCAP`）、模拟输出容性过载、内核 VREG 低 ESR 陶瓷要求、LDO 输入容值与热耗散、关键启动脚悬空与 EP 接地；支持工程内 `datasheets/*.json` 人工审批扩展 |
| **原生 ERC / PCB DRC 聚合与制造降本（DFM）** | 自动聚合嘉立创原生原理图 ERC、`format validate` 与 PCB DRC 坐标级违规；检测未编号位号、未连线 BOM 器件，以及可替换为立创 SMT 基础库的扩展库阻容降本提示 |
| **板型自适应策略与定点豁免（`ohmwatch.policy.json`）** | 内置 5 套板型预设（`mcu-mainboard` / `sensor-breakout` / `power-industrial` / `compact-fc` / `hand-solder-proto`）+ 工程自动画像（`policy init`）；可按板型动态调整电容降额倍率（1.5x/2.0x）、I2C 上拉归属、SMT 提示、Type-C 角色及自动修复旋钮（`allowedKinds` / 封装 / `4.7k` vs `2.2k` / 安全区模式）；严禁全局关闭致命底线，支持带理由的单器件/单网络 `waivers` 并在报告顶部强制公示 |
| **AI 读原厂 PDF 自动编译确定性规则（`datasheet gaps` / `validate`）** | 扫描自动列出不在 27 款内置库中的未知主动 IC；外部 AI 客户端读原厂 PDF 生成带 `sectionRef` 与 `sourceQuote` 原文引用的 `datasheets/<chip>.json` 草案，经 `datasheet validate --strict-quotes` 做物理边界校验与当前板卡真实引脚干跑预览，再由人工 `datasheet approve` 绑定 PDF SHA-256 永久生效 |
| **只读 Agent 流水线与标准 stdio MCP** | 内置 4 阶段有界只读 Agent（`scan → inspect → datasheet → report`）与标准 stdio MCP Server，可直接接入 Claude Code、Codex、Antigravity 等 AI 客户端，让外部 AI 在画板前后调用 OhmWatch 做确定性体检 |
| **人工审批后的受控自动修复闭环（一档 4 类）** | 覆盖 `assign_designator`（未编号位号）、`ground_exposed_pad`（受控手册规定 `EP→GND`）、`attach_pin_passive`（`BOOT0`/`V3`/`Type-C CC` 外挂基础库阻容）与 `add_i2c_pullup`（已确认电源域 I2C 上拉）；经 `plan (--kinds/--exclude/--pkg) → 独立终端 approve → 隔离副本 SCH_Source* apply (--export-epro2/--export-png) → 白名单拓扑差分 verify` 全审计闭环，绝不动源工程与既有 PCB |
| **盲区透明披露与可选受控 LLM 网关** | 对不含数值电压的电源网名（如 `VDD`/`VBAT`）或无网表回退态主动披露盲区而非假装安全；AI 审查默认关闭，显式开启时必须经过抗 SSRF 网关与独立 Evidence Validator 拦截幻觉 |

已通过的 425 项离线安全/规则/契约测试与完整迭代记录见 [更新日志 (CHANGELOG.md)](CHANGELOG.md) 和 [项目方向指南](docs/PROJECT_COMPASS_PROMPT.md)。

## 直接这样使用

### 1. 一条命令扫描导出的 `.epro2` 或 `.eprj3` 工程

```bash
# 直接扫描嘉立创 EDA 导出的 .epro2 单文件，输出 Markdown 审图报告与结构化 JSON
node src/index.ts scan --project ./my_board.epro2 --out-md report.md --out report.json

# 扫描当前工作目录之外的工程（需显式配置允许读取的根目录白名单）
# PowerShell:
$env:OHMWATCH_ALLOWED_ROOTS="D:\PCB_Projects"; node src/index.ts scan --project "D:\PCB_Projects\demo.epro2" --out-md report.md
```

### 2. 直接告诉支持 Skill / MCP 的 AI Agent

将本仓库的 [SKILL.md](SKILL.md) 或 `npm run mcp` 接入你的 AI 客户端后，无需记忆任何命令：

```text
请使用 OhmWatch 对工程 ./my_board.epro2 执行只读电气安全、跨规格书约束与 DFM 审查。
不要修改我的原始工程文件；重点排查跨电压域冲突、二极管/电容极性、LDO 退耦与热耗散、
芯片内部稳压脚外供、关键引脚悬空和 PCB DRC 违规，并按严重等级输出带芯片手册依据的整改清单。
```

### 3. 一档受控人工审批原理图自动修复（含导出 `_fixed.epro2` 与高清 PNG）

```bash
# 1. 生成冻结的确定性修复计划（自动嗅探 0402/0603/0805 主流封装，支持按类别/条目/封装筛选）
node src/index.ts plan --project examples/case2-mcu-board [--kinds assign_designator,attach_pin_passive] [--exclude op_2] [--pkg 0603]

# 2. 独立真实终端交互确认（原子锁，明示立创基础库 C 号与耐压，禁止 -y 绕过）
node src/index.ts approve --plan <PLAN_ID>

# 3. 仅在隔离副本经官方 CLI SCH_Source* 执行，自动完成白名单拓扑差分复扫，并可选导出 .epro2 与高清 PNG
node src/index.ts apply --plan <PLAN_ID> --export-epro2 --export-png
node src/index.ts verify --run <RUN_ID>
```

## 效果展示

### STM32F103 MiniDev：从原生 ERC `PASS` 到 9 项真缺陷全检出并清零

为验证「画板 → 导出 `.epro2` → OhmWatch 审查 → 整改 → 复扫清零」完整闭环，我们用嘉立创 EDA 专业版 V4.1.126 绘制了一块 `55 mm × 36 mm` STM32F103C8T6 最小系统板（**本案例为自画端到端 Dogfooding，不计入上方 6 块第三方开源板客观基准集**）。

初版 Rev 1.0 **原生原理图 ERC 显示 `PASS`**，但 OhmWatch 在 `.eprj3` 与 `.epro2` 双模式下完全一致地抓出了全部 **9 项真实硬件缺陷（0 误报）**——包括 `CH340C(5V)` 与 `STM32(3.3V)` `UART1` 跨电压域直连、`LED1` 缺限流电阻、`AMS1117` 输入电容不足、`CH340C.V3` 悬空、`STM32.BOOT0` 悬空、`I2C` 缺上拉及 20 项 PCB DRC 干涉。按报告逐条整改至 Rev 2.0 后，所有告警与 PCB DRC 违规 **全部清零（`0` 告警）**，源 `.epro2` SHA-256 零改动。

| 对比项 | Rev 1.0 初版（审查前） | Rev 2.0 终版（按报告修复后） |
|---|---|---|
| **高清原理图** | <img src="showcase/stm32f103-minidev/images/01_rev1_schematic.png" width="380" alt="Rev 1.0 初版原理图" /> | <img src="showcase/stm32f103-minidev/images/05_rev2_schematic.png" width="380" alt="Rev 2.0 终版原理图" /> |
| **PCB 2D 阻焊仿真** | <img src="showcase/stm32f103-minidev/images/03_rev1_pcb_2d.png" width="380" alt="Rev 1.0 PCB 2D" /> | <img src="showcase/stm32f103-minidev/images/06_rev2_pcb_2d.png" width="380" alt="Rev 2.0 PCB 2D" /> |
| **PCB 3D 实物渲染** | <img src="showcase/stm32f103-minidev/images/04_rev1_pcb_3d.png" width="380" alt="Rev 1.0 PCB 3D" /> | <img src="showcase/stm32f103-minidev/images/07_rev2_pcb_3d.png" width="380" alt="Rev 2.0 PCB 3D" /> |
| **原生 ERC / PCB DRC** | 原理图 `PASS` / PCB **20 项违规** | 原理图 `PASS` / PCB **`0` 项违规**（全网布通 + 双面铺铜） |
| **OhmWatch 双模式扫描** | **9 项真缺陷（2C / 5H / 2M / 0 误报）** | **`0` 项告警（`.eprj3` 与 `.epro2` 完全清零）** |

查看完整图文实录与原始报告：[STM32F103 MiniDev 端到端实录](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [Rev 1 检出 9 项报告](showcase/stm32f103-minidev/reports/rev1_eprj3_scan.md) · [Rev 2 零告警报告](showcase/stm32f103-minidev/reports/rev2_eprj3_scan.md)。

### 6 块外部第三方开源板实测演进（P1 → P2-3）

我们拒绝用自画板“自证”，而是持续在 GitHub 第三方开源硬件工程上做真实回归与误报清零：

| 迭代阶段 | 外部开源板数 | 外部可操作告警精确率 | 外部独立缺陷确定性召回 | 内置验证规格书 | 累计消除真实工程误报类型 |
|---|:---:|:---:|:---:|:---:|---|
| P1 基线（P2 前） | 3 | `2 / 7 (28.6%)` | `0 / 6 (0.0%)` | 5 | — |
| P2-1 | 3 | `5 / 5 (100.0%)` | `2 / 6 (33.3%)` | 17 | 5 类（图框/电源符号、`VCC+5V`/`A3V3`、I2C `VDD`、晶振、基准源） |
| P2-2 | 6 | `15 / 15 (100.0%)` | `5 / 8 (62.5%)` | 27 | 8 类（再消机械孔孤立件、带“不带LED”描述连接器、多风格电源轨） |
| **P2-3（当前）** | **6** | **`19 / 19 (100.0%)`** | **`8 / 8 (100.0%)`** | **27** | **9 类**（再消 `@100kHz` ESR 电容误判晶振；新增 3 类跨芯片家族通用规格书规则） |

## 安装与开始使用

OhmWatch 基于 **Node.js >= 22.18** 原生 TypeScript 运行时构建，**零外部运行时依赖**（不需要执行 `npm install` 即可直接运行 CLI、单测与 MCP Server）。

- **离线运行（单元测试 / 规则与契约验证）**：仅需 `Node.js >= 22.18`（支持 Node 22 / 24 / 26）。
- **真机工程扫描（`.eprj3` / `.epro` / `.epro2`）**：额外需要本机安装 **嘉立创 EDA 专业版 V4.1.70+**（提供 `lceda-pro` CLI）。

### 1. 克隆仓库并验证环境

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch

# 检查本机 Node 与 lceda-pro CLI 状态
npm run doctor

# 运行全部 425 项离线测试（无需安装嘉立创 EDA）
npm test
npm run typecheck
```

### 2. 运行内置案例与扫描你的工程

```bash
# 体验仓库内置的 3 套真实 .eprj3 案例
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 扫描你自己的 .epro2 单文件或 .eprj3 工程目录
node src/index.ts scan --project ./path/to/your_board.epro2 --out-md report.md --out report.json
```

常用可选环境变量：
- `LCEDA_PRO_BIN`：自定义 `lceda-pro.exe` 路径（未设置时自动探测常见安装目录与 `PATH`）。
- `OHMWATCH_ALLOWED_ROOTS`：允许读取的工程根目录白名单（多路径用系统分隔符隔开，默认仅限当前工作目录 `cwd`）。
- `OHMWATCH_TMP_DIR`：隔离临时工作区目录（不得与源工程重叠，默认为 `<cwd>/.ohmwatch-tmp`）。

### 3. 启动只读 MCP Server 或只读 Agent

```bash
# 启动标准 stdio MCP Server（仅暴露只读与计划工具，永不暴露 approve）
npm run mcp

# 按板型自动画像生成策略文件（或在扫描/计划时临时指定 --preset / --policy）
node src/index.ts policy init --project ./path/to/your_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts policy validate --file ./ohmwatch.policy.json
node src/index.ts scan --project ./path/to/your_board.epro2 --preset sensor-breakout --out-md report.md

# 检查板卡上未收录的未知芯片，并校验 AI 从原厂 PDF 提取的规格书规则草案（含真实引脚干跑预览）
node src/index.ts datasheet gaps --project ./path/to/your_board.epro2
node src/index.ts datasheet validate --file datasheets/<chip>.json --project ./path/to/your_board.epro2 --strict-quotes
node src/index.ts datasheet approve --project ./path/to/your_board --profile <PROFILE_ID> --document ./official_datasheet.pdf

# 运行 4 阶段有界只读 Agent（默认纯确定性，无需 API Key）
node src/index.ts agent --project examples/case2-mcu-board --task "执行只读电路安全审查"

# （实验性 / 不推荐：裸 LLM 外部实测精确率 0%，仅作研究对照）
node src/index.ts llm review --project examples/case1-555-charger --enable-ai-review
```

## AI 在 OhmWatch 里到底用来干什么？

很多人看到“AI + EDA”会默认是用大模型直接看原理图找 Bug——但我们已经在 3 块第三方开源板上实测证伪了裸 LLM 直接审图（精确率仅 `0% (0/8)`，高频编造容值/耐压参数）。因此 OhmWatch 把 AI 明确收口在**真正擅长且零幻觉污染的三个位置**：

1. **交互入口（Skill / 只读 MCP）**：让 Claude Code / Codex / Antigravity 在帮你画板、改板前后调用 OhmWatch，拿到 100% 确定性的硬件体检报告与受控修复计划，无需用户记 CLI 命令。
2. **芯片手册规则编译器（原厂 PDF → `datasheets/<chip>.json`）**：规则引擎零误报但手写芯片库太慢；`scan` / `datasheet gaps` 会自动列出板上不在 27 款内置库里的未知芯片，由 AI 读**真实原厂 PDF 手册**生成带章节号 `sectionRef` 与原文摘录 `sourceQuote` 的 JSON 草案，经 `datasheet validate --strict-quotes` 在当前板卡真实引脚上干跑防编造，再由工程师一次 `datasheet approve` 绑定 PDF 哈希——**此后永久按确定性规则 100% 零误报复查**。
3. **板型策略师（板型意图 → `ohmwatch.policy.json`）**：不同板子的“对错标准”和“修复偏好”本就不同（例如传感器子板不该强加 I2C 上拉、24V 工业板需要 2.0x 电容降额、手焊原型不需要 SMT 换料费提示、高密度飞控偏好 `0402 + 2.2kΩ`）。`policy init --project` 先对板卡做确定性画像并推荐 5 套内置预设（`mcu-mainboard` / `sensor-breakout` / `power-industrial` / `compact-fc` / `hand-solder-proto`），再由 AI 按你的一句话需求微调 `ohmwatch.policy.json` 并经 `policy validate` 校验——**禁止全局关闭致命烧板底线，仅允许带理由的单器件/单网络 `waivers` 并在报告强制公示**。

## 为什么它适合真实工程与 Agent

直接把原理图截图或整份网表塞给大模型，既容易漏掉真正的电源/器件致命错接，又容易编造不存在的电容或电压约束；而把写权限直接开放给 Agent，更可能静默破坏宝贵的硬件工程。OhmWatch 采用**确定性优先 + 分层隔离**的工程架构：

- **读前隔离**：PathGuard 校验根目录白名单、拦截符号链接 / Windows Junction 逃逸，在自有临时副本中无头采集，源工程前后做 **SHA-256 零改动校验**；
- **确定性规则优先**：Layer 1 电气安全/DFM + Layer 1.5 **27 款芯片跨规格书引擎**提供 100% 可复现、带手册章节与实测依据的结论；
- **反幻觉门禁**：AI 审查默认关闭；即使显式开启，所有模型候选都必须通过独立的 **Evidence Validator** 验证拓扑真实性，并通过抗 SSRF 的 `ControlledLLMGateway`；
- **严格写权限收口**：旧版无审批 `fix` / `ohmwatch_fix` 已永久禁用；唯一允许的自动修改是可证明安全的 `assign_designator`，且必须经过独立终端交互确认（原子锁）与隔离副本二次复验。

```text
.epro / .epro2 / .eprj3 (源工程 · SHA-256 只读锁)
       │ PathGuard + 隔离临时副本
       ▼
lceda-pro CLI 无头采集 (全网表 · 多页器件 · 原生 ERC / PCB DRC)
       │
       ▼
Layer 1 电气安全 & DFM  +  Layer 1.5 27 款跨规格书约束引擎
       │                                      ▲
       ▼                                      │ (默认关闭 · 显式开启须经
结构化报告 (Markdown / JSON)                   │  Evidence Validator 过滤)
  ├── CLI / 只读 Agent / 标准 stdio MCP        └── ControlledLLMGateway
  └── plan → 独立终端 approve → 隔离副本 apply → 独立 verify (仅位号分配)
```

## 能力边界与安全声明

- **输入格式与修复边界**：`scan` 支持 `.eprj3` 工程目录及 `.epro`/`.epro2` 单文件归档（上限 `32 MiB`，转换后自动清理临时副本）；`agent` 与受控修复闭环（`plan`/`apply`/`verify`）当前接受 `.eprj3` 工程目录（支持 `--export-epro2` 导出修复后的 `.epro2`），仅开放 4 类不破线一档原理图安全修复（`assign_designator` / `ground_exposed_pad` / `attach_pin_passive` / `add_i2c_pullup`），严禁修改既有 PCB，破线/跨电压域/热设计/PCB 违规均为**只读建议模式**。
- **裸 LLM 实证结论（NO-GO）**：我们在 3 块第三方开源板上实测了无真实规格书上下文的裸模型（`qwen-plus`），精确率仅为 **`0% (0/8)`**。在引入真实芯片手册检索增强（RAG）并突破精度门槛前，项目继续坚持确定性规则与结构化规格书库为主线，不盲目堆叠重型 AI 审查。
- **盲区透明披露**：对于不含具体电压数值的电源网络（如 `VDD`、`VBAT`）或无法导出网表的 `canvas_fallback` 状态，OhmWatch 会主动输出信息性覆盖盲区声明，绝不静默当作安全。
- **数据与威胁边界**：默认扫描 100% 本地离线执行，不发送任何外网请求；PathGuard 与状态目录权限加固（含 Windows ACL）运行在当前操作系统账户权限下，不防御同进程任意代码或本机管理员篡改。安全与归档负测详见 [security.test.ts](tests/security.test.ts) 与 [epro_archive_scan.test.ts](tests/epro_archive_scan.test.ts)。

## 文档导航与开发

- 外部 6 板实测战绩与误报演进：[benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md](benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md)
- 裸大模型外部开源板实证报告：[benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md](benchmarks/external/P1_EXTERNAL_EVALUATION_REPORT.md)
- STM32F103 MiniDev 从零画板到检测清零实录：[showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md)
- 完整迭代与版本变更记录：[CHANGELOG.md](CHANGELOG.md)
- Agent Skill 定义：[SKILL.md](SKILL.md)
- 项目方向守护指南与威胁模型：[docs/PROJECT_COMPASS_PROMPT.md](docs/PROJECT_COMPASS_PROMPT.md)
- 工作区开发与画板合规约束：[AGENTS.md](AGENTS.md)

## 许可证

[MIT](LICENSE)

## Star History

感谢每一颗 star。

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
