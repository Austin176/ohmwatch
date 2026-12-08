<p align="center">
  <a href="https://github.com/Austin176/ohmwatch">
    <img src="docs/assets/ohmwatch-hero-banner-zh.svg" alt="OHMWATCH — AI 驱动的硬件安全与 DFM 审查专家" width="100%" />
  </a>
</p>

<p align="center">
  <img src="docs/assets/ohmwatch-logo.svg" width="64" alt="OhmWatch Logo" />
</p>

<h1 align="center">OhmWatch</h1>

<p align="center">
  <strong>面向嘉立创 EDA 专业版（EasyEDA Pro）的证据锚定式硬件安全与跨规格书审查引擎：在打样前零误报抓出原生 ERC 放过、裸大模型漏检或编造的真实致命电路 Bug。</strong>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <img src="https://img.shields.io/badge/版本-v0.6.1%20(v0.7.0--dev)-0EA5E9?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(零运行时依赖)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <img src="https://img.shields.io/badge/嘉立创%20EDA%20专业版-V4.1.70%2B%20CLI-2563EB?style=flat-square" alt="EasyEDA Pro V4.1.70+" />
  <a href="docs/BENCHMARK.md"><img src="https://img.shields.io/badge/外部%206%20板精确率-100%25%20(19%2F19)-10B981?style=flat-square" alt="External Precision 100%" /></a>
  <a href="docs/BENCHMARK.md"><img src="https://img.shields.io/badge/外部真缺陷召回率-100%25%20(8%2F8)-059669?style=flat-square" alt="External Recall 100%" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/授权协议-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#真实产品演示"><b>真实演示</b></a> ·
  <a href="#ohmwatch-与传统-ercdrc-及裸大模型的区别"><b>对比原生 ERC</b></a> ·
  <a href="#支持的芯片与审查规则"><b>27 款芯片与规则</b></a> ·
  <a href="#真实测试结果"><b>外部盲测数据</b></a> ·
  <a href="#安装与快速开始"><b>快速开始</b></a> ·
  <a href="#安全修复机制"><b>安全修复闭环</b></a> ·
  <a href="docs/BENCHMARK.md"><b>评测文档</b></a> ·
  <a href="docs/ROADMAP.md"><b>路线图</b></a>
</p>

---

## 真实产品演示

### 1. 工程导入、跨规格书证据追溯与受控安全修复闭环

![OhmWatch 真实审查与受控安全修复能力展示](docs/assets/ohmwatch-showcase-loop-zh.svg)

> 上图展示的所有命令、规则编号、引脚/网络证据、芯片手册章节号与审批流程均采集自本机 `lceda-pro` 在 [`examples/case2-mcu-board`](examples/case2-mcu-board) 与 [`showcase/stm32f103-minidev`](showcase/stm32f103-minidev) 上的真实运行结果。*（交互终端录屏 GIF 待补充，详见发布前素材清单。）*

### 2. 真板端到端实录：STM32F103 MiniDev（`Rev 1.0 → Rev 2.0`）

为验证「画板 → 导出 `.epro2` → OhmWatch 审查 → 整改 → 复扫清零」完整闭环，我们在嘉立创 EDA 专业版 V4.1.126 上绘制了一块 `55 mm × 36 mm` 双层 STM32F103C8T6 最小系统板（**本案例为自画端到端 Dogfooding，不计入下方 6 块第三方开源板客观基准集**）。

- **Rev 1.0 初版**原生原理图 ERC 显示 `PASS`，但 OhmWatch 在 `.eprj3` 与 `.epro2` 双模式下完全一致地抓出了全部 **9 项真实硬件缺陷（`2 Critical / 5 High / 2 Medium / 0 误报`）**——涵盖 `CH340C(5V) ↔ STM32(3.3V)` 跨电压域直连、`LED1` 缺限流电阻、`AMS1117` 输入电容不足（`200nF < 1µF`）、`CH340C.V3` 与 `STM32.BOOT0` 悬空、`I2C` 缺上拉以及 20 项 PCB DRC 违规。
- **Rev 2.0 终版**按报告逐条修订后，`.eprj3` 与 `.epro2` 双模式复扫告警与 PCB DRC **全部清零（`0` 告警）**，源 `.epro2` SHA-256 100% 零改动。

| 实拍对比项 | Rev 1.0 初版（审查前 · 原生 ERC `PASS`） | Rev 2.0 终版（修复后 · `0` 告警） |
|---|---|---|
| **高清原理图** | <img src="showcase/stm32f103-minidev/images/01_rev1_schematic.png" width="380" alt="Rev 1.0 初版原理图" /> | <img src="showcase/stm32f103-minidev/images/05_rev2_schematic.png" width="380" alt="Rev 2.0 终版原理图" /> |
| **PCB 2D 阻焊仿真** | <img src="showcase/stm32f103-minidev/images/03_rev1_pcb_2d.png" width="380" alt="Rev 1.0 PCB 2D" /> | <img src="showcase/stm32f103-minidev/images/06_rev2_pcb_2d.png" width="380" alt="Rev 2.0 PCB 2D" /> |
| **PCB 3D 实物渲染** | <img src="showcase/stm32f103-minidev/images/04_rev1_pcb_3d.png" width="380" alt="Rev 1.0 PCB 3D" /> | <img src="showcase/stm32f103-minidev/images/07_rev2_pcb_3d.png" width="380" alt="Rev 2.0 PCB 3D" /> |
| **原生 ERC / PCB DRC** | 原理图 `PASS` / PCB **20 项违规** | 原理图 `PASS` / PCB **`0` 项违规**（全网布通 + 双面覆铜） |
| **OhmWatch 双模式扫描** | **9 项真缺陷（`2C / 5H / 2M / 0 FP`）** | **`0` 项告警（`.eprj3` 与 `.epro2` 完全清零）** |

完整图文实录与原始报告：[DESIGN_AND_AUDIT_WALKTHROUGH.md](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [Rev 1 检出报告](showcase/stm32f103-minidev/reports/rev1_eprj3_scan.md) · [Rev 2 零告警报告](showcase/stm32f103-minidev/reports/rev2_eprj3_scan.md)。

---

## 核心功能介绍

- **单文件 `.epro2` / `.eprj3` 零改动只读直扫**：直接传入 `.epro`/`.epro2`（上限 `32 MiB`）或 `.eprj3` 工程目录，在受 `PathGuard`（允许根目录白名单、禁止符号链接/Junction 逃逸）保护的隔离临时副本中通过 `lceda-pro` 无头采集，**源工程前后执行 SHA-256 字节级零改动校验**。
- **双层确定性联合审查引擎**：结合 **Layer 1 电气安全/协议/降额/DFM 规则** 与 **Layer 1.5 内置 27 款跨芯片规格书约束引擎**，每条告警精确锚定位号、引脚号、网络名与原厂数据手册章节，并聚合嘉立创原生 SCH ERC 与 PCB DRC 坐标级违规。
- **板型自适应策略与定点豁免（`ohmwatch.policy.json`）**：内置 5 套板型预设（`mcu-mainboard` / `sensor-breakout` / `power-industrial` / `compact-fc` / `hand-solder-proto`），支持 `policy init` 自动画像与 `policy validate` 校验；严禁全局关闭致命烧板底线，支持带理由的单器件/单网络 `waivers` 并在报告强制公示。
- **AI 的三大可控收口角色（零幻觉污染）**：
  1. **外部 AI Agent 交互入口（`SKILL.md` / 只读 stdio MCP）**：让 Claude Code、Codex、Cursor、Antigravity 直接调用确定性硬件体检与冻结修复计划。
  2. **原厂 PDF 芯片手册规则编译器（`datasheet gaps` / `validate --strict-quotes` / `approve`）**：自动列出板上未收录主动 IC，由 AI 读**真实原厂 PDF 手册**生成带 `sectionRef` 与原文 `sourceQuote` 的 `datasheets/<chip>.json` 草案，经当前板卡真实引脚干跑验证后，由人工绑定 PDF SHA-256 永久生效。
  3. **板型策略师**：按工程师意图生成并校验 `ohmwatch.policy.json`（如传感器子板跳过 I2C 上拉、24V 工业板启用 `2.0x` 降额）。
  *（裸大模型直接审图在外部实测精确率为 `0.0%`，当前**默认关闭**。）*
- **一档受控原理图自动修复闭环（`plan → approve → apply → verify`）**：基于官方 `SCH_Source*` CLI 通道支持 4 类不破线高确定性原理图修复，强制真实终端人工审批、隔离副本执行与白名单拓扑差分复扫。
- **盲区透明披露**：对不含具体数值的电源网名（如 `VDD`/`VBAT`）或无法导出网表的降级态主动输出信息性盲区提示，绝不假装安全。

---

## OhmWatch 与传统 ERC/DRC 及裸大模型的区别

> **一句话总结：** 嘉立创原生 ERC/DRC 查的是“画得合不合几何与连通语法”；OhmWatch 查的是“连上了但上电会烧板、跑飞或振荡的电路逻辑与芯片手册硬约束”，且避免裸大模型高频编造手册参数的幻觉风险。

| 真实硬件隐患（全部来自已验证真板） | 嘉立创原生 ERC / DRC | 裸大模型（同集 `qwen-plus` 实测） | **OhmWatch（确定性 + 27 款跨规格书引擎）** |
|---|:---:|:---:|---|
| **5V CH340 与 3.3V STM32 串口直连**（跨电压域击穿 IO） | `PASS` | 不稳定 | **`[CRITICAL]` 精准拦下**，标出涉事网络与压差 `1.7V` |
| **Buck 续流二极管正负极反接**（飞控板 `TPS5450 D2`） | `PASS` | 漏检 | **`[CRITICAL]` 精准拦下**，避免上电直通烧芯片 |
| **内部稳压脚违规给外部 IC 供电**（`BQ25622.REGN → XC6206`） | `PASS` | 漏检（MPPT 板漏 3 错 5） | **`[HIGH]` 跨规格书命中**，覆盖 5 大 IC 家族 |
| **缓冲 DAC 容性过载 / 内核 `VDD` 误用高 ESR 钽电容** | `PASS` | 漏检并编造参数 | **`[HIGH/MED]` 命中**（`1nF > 100pF`、`C16` 钽电容） |
| **LDO 输入电容不足 / 压差热耗散 / 电容差分降额** | `PASS` | 高频编造 µF / V 阈值 | **`[CRITICAL/HIGH/MED]` 全命中**，附官方 Datasheet 链接 |
| **LED 缺限流 / I2C 缺上拉 / `BOOT0`、`V3`、`ILIM` 悬空** | `PASS` | 结论飘忽 | **`[HIGH/MED]` 全检出**，附计算公式与一档受控修复 |
| **原生 ERC/PCB DRC 聚合与立创基础库降本提示** | 桌面端人工核对 | 无法读取真实版图坐标 | **`lceda-pro` 无头聚合** + 源工程 SHA-256 只读锁 |
| **6 块外部开源真板精确率 / 真实缺陷召回率** | 仅连通/几何 | **`0.0%`（`0 TP / 8 FP`）** | **`100.0%`（`19 TP / 0 FP`）&amp; `100.0%`（`8 / 8`）** |

---

## 核心工作流程图

![OhmWatch 确定性硬件审查流程与外部真板实测战绩](docs/assets/ohmwatch-workflow.svg)

---

## 支持的芯片与审查规则

### 内置 27 款已核验芯片规格库（[`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts)）

| 器件类别 | 内置芯片列表（共 27 款） | 典型规格书检查项 |
|---|---|---|
| **MCU 与 DSP（7 款）** | `STM32F103`、`STM32F4`（`F405/407/411/415/417/427/429/446`）、`ESP32-S3`、`ESP32-C3`、`RP2040`、`TMS320F280039C`（`F280037C/39C`）、`ATtiny1616`（`1614/1617/3216/814`） | 工作/极限电压、`BOOT0`/`EN`/`CHIP_PU`/`RUN` 悬空或误接地、`VCAP`/`VDD`/`VREG_VOUT` 低 ESR 陶瓷电容、DAC 最大容性负载（`50pF`/`100pF`）、QFN `EP→GND` |
| **LDO 与电压基准（7 款）** | `AMS1117-3.3`、`AMS1117-5.0`、`XC6206P33`、`TLV75733P`、`ME6211C33`、`SC662K-3.3`、`REF2033` | 输入电压范围、压差欠压、热耗散估算（`RθJA`/ΔV）、最小输入退耦电容（`≥1µF`）、`EN`/`CE` 悬空 |
| **电源管理与充电（4 款）** | `TP4056`、`BQ25620/BQ25622`、`TPS5450`（`5430/5431/5451/54331/54360`）、`MT3608` | `PROG`/`ILIM`/`TS`/`EN` 悬空或错接、`REGN` 禁止外供外部 IC、PowerPAD `EP→GND`、Buck 续流二极管极性 |
| **USB 桥接、Hub 与接口（5 款）** | `CH340`（`C/G/N/T/E/B`）、`CP2102/CP2102N`、`FT232R`（`RL/RQ`）、`SL2.1A`、`MAX3232` | 离散 3.3V/5V 供电轨、`CH340.V3` 与 `SL2.1A.VDD33/18` 退耦与禁外供、`RSTb` 误接地、QFN `EP→GND` |
| **传感器、存储与定时（4 款）** | `MPU-6050/6500/9250`、`BMP280/BME280`、`W25Q16–256`、`NE555/LM555/TLC555` | `REGOUT` 退耦与禁外供、严禁 5V 过压、`NE555.RESET` 悬空或误接地 |

> **遇到未收录的新芯片？** 运行 `node src/index.ts datasheet gaps --project <path>` 列出缺口 IC，用 AI 读原厂 PDF 编译 `datasheets/<chip>.json`，经 `datasheet validate --strict-quotes` 干跑验证并 `datasheet approve` 后永久纳入确定性引擎。

### 确定性规则族一览（Layer 1 + Layer 1.5）

| 审查维度 | 规则 ID | 覆盖内容 |
|---|---|---|
| **电源与电压安全** | `ELEC-POWER-VOLTAGE-RANGE`、`ELEC-CROSS-VOLTAGE-DOMAIN`、`ELEC-POWER-RAIL-SHORT-RESISTOR`、`ELEC-IC-UNCONNECTED-POWER`、`ELEC-EP-CONNECTION-REVIEW`、`ELEC-POWER-COVERAGE-NOTICE` | 连续区间/离散多档位/绝对最大耐压越界、跨电压域直连、毫欧级电源死短路、芯片电源/散热焊盘悬空、未命名电源轨盲区公示 |
| **被动件与极性安全** | `DERATE-CAP-VOLTAGE`、`DERATE-CAP-UNKNOWN-POTENTIAL`、`ELEC-CAP-POLARITY-REVERSED`、`ELEC-DIODE-POLARITY-REVERSED`、`ELEC-LED-CURRENT-LIMIT`、`ELEC-PASSIVE-SINGLE-ENDED-OPEN`、`ELEC-ISOLATED-COMPONENT` | 电容两端真实电位差降额（默认 `1.5x`，可配 `2.0x`）、极性电容与续流/保护二极管反接、LED 缺限流电阻、单端悬空被动件、全引脚未连线 BOM 器件 |
| **总线与协议** | `PROTO-USBC-CC-PULLDOWN`、`PROTO-I2C-MISSING-PULLUP` | Type-C 受电端独立 `5.1kΩ` 下拉（检测到 PD 芯片自动跳过）、I2C `SDA/SCL` 合法电源域上拉 |
| **跨规格书与热设计** | `DS-INTERNAL-LDO-EXTERNAL-LOAD`、`DS-PIN-CAP-LOAD-EXCEEDED`、`DS-VREG-CAP-DIELECTRIC-ESR`、`DS-LDO-INPUT-CAP-INSUFFICIENT`、`DS-LDO-DROPOUT-UNDERVOLT`、`DS-LDO-THERMAL-DISSIPATION`、`DS-EP-WRONG-NET` 及芯片专属 `DS-*` 规则 | 内部稳压脚外供、DAC 容性过载、内核 VREG 高 ESR 电容、LDO 输入容值与温升、关键引脚悬空/错接 |
| **原生 DRC 与 DFM** | `ELEC-SCH-DRC-ERROR`、`DFM-PCB-DRC-VIOLATION`、`DFM-UNANNOTATED-DESIGNATOR`、`DFM-JLCPCB-SMT-EXTENDED` | 聚合嘉立创原生 SCH ERC 与 PCB DRC 坐标级违规、`.esch2` 未编号 `?` 位号、立创 SMT 扩展库阻容换料降本提示 |

---

## 真实测试结果

全部外部评测板均来自 **GitHub 第三方开源作者**（非 OhmWatch 作者设计），覆盖太阳能 MPPT 充电、USB Hub、TI C2000 DSP、机器人主控、STM32F4 飞控与升压适配器（共 `288` 器件 / `240` 网络）。

### 6 块外部第三方开源板对比总览（`P2-3` 终态）

| 指标 | P1 基线（P2 前） | 裸 LLM（`qwen-plus`，3 外部板） | **OhmWatch 确定性 + 27 款规格书（6 外部板）** |
|---|:---:|:---:|:---:|
| **可操作告警精确率 (Precision)** | `28.6%`（`2 TP / 5 FP`） | **`0.0%`（`0 TP / 8 FP`）** | **`100.0%`（`19 TP / 0 FP`）** |
| **外部真实缺陷召回率 (Recall)** | `0.0%`（`0 / 6`） | **`0.0%`（`0 / 6`）** | **`100.0%`（`8 / 8`）** |
| **外部真实缺陷 F1** | `0.00` | `0.00` | **`1.00`** |
| **Clean 基线板误报数** | `4 FP` | `3 FP`（`ext-02`） | **`0 FP`**（`ext-02` &amp; `ext-06`） |
| **API 成本** | `¥0` | Pending（待补充账单统计） | **`¥0`（100% 本地离线）** |

### 内置 3 套 `.eprj3` 案例真机扫描实测（`lceda-pro` V4.1.126）

| 案例目录 | 工程场景 | 真机无头扫描耗时 | 检出项 | 源工程 SHA-256 零改动 |
|---|---|:---:|---|:---:|
| [`examples/case1-555-charger`](examples/case1-555-charger) | Type-C + TP4056 + NE555 | `8.95 s` | `7` 项（`1C / 5H / 1M / 0L`） | `100%` |
| [`examples/case2-mcu-board`](examples/case2-mcu-board) | STM32F103 + CH340C + AT24C256 | `12.76 s` | `7` 项（`2C / 2H / 3M / 0L`）+ `1` 未收录 IC | `100%` |
| [`examples/case3-buck-power`](examples/case3-buck-power) | 12V→3.3V AMS1117 + 真实 PCB DRC | `9.65 s` | `5` 项（`2C / 1H / 1M / 1L`，含 6 处 PCB DRC） | `100%` |

完整评测矩阵（Ground Truth、Precision/Recall/F1、Evidence Accuracy、扫描耗时、API 成本与多模型状态）详见 **[docs/BENCHMARK.md](docs/BENCHMARK.md)**。

---

## 安装与快速开始

OhmWatch 基于 **Node.js >= 22.18** 原生 TypeScript 运行，**零第三方运行时依赖**（无需 `npm install` 即可直接执行 CLI、离线单测与 MCP Server）。

### 第 1 步：环境安装与自检

- **Node.js `>= 22.18.0`**（支持 Node 22 / 24 / 26）
- **嘉立创 EDA 专业版 `V4.1.70+`**（提供 `lceda-pro` CLI；离线单测无需安装嘉立创 EDA）

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch

# 检查 Node 与本机 lceda-pro CLI 状态
npm run doctor

# 运行离线测试与 TypeScript 类型检查
npm test
npm run typecheck
```

### 第 2 步：环境变量与可选 API 配置

默认确定性审查 **100% 本地离线运行，无需任何 API Key**。按需配置：

```powershell
# 可选：自定义 lceda-pro.exe 路径（未设置时自动探测）
$env:LCEDA_PRO_BIN = "E:\lceda-pro\lceda-pro.exe"

# 可选：允许读取当前工作目录之外的工程根目录（PathGuard 白名单）
$env:OHMWATCH_ALLOWED_ROOTS = "D:\PCB_Projects"

# 可选：仅当使用实验性多模型对比/评测时，参考 models.example.json 配置厂商 API Key 环境变量
```

### 第 3 步：选择测试工程（或导入你自己的 `.epro2`）

- **内置 `.eprj3` 案例**：`examples/case1-555-charger`、`examples/case2-mcu-board`、`examples/case3-buck-power`
- **内置 `.epro2` 实录**：`showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2`
- **你自己的工程**：在嘉立创 EDA 专业版中导出 `.epro2` 单文件（`<= 32 MiB`）或 `.eprj3` 工程目录。

### 第 4 步：启动无头只读扫描

```bash
# 运行内置 3 套案例
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 扫描你自己的 .epro2 或 .eprj3 工程，同时导出 Markdown 与 JSON 报告
node src/index.ts scan --project ./my_board.epro2 --out-md report.md --out report.json

# 可选：自动画像生成板型策略文件并带策略扫描
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts scan --project ./my_board.epro2 --policy ./ohmwatch.policy.json --out-md report.md
```

### 第 5 步：阅读审查报告与扩展未收录芯片

打开 `report.md` 即可按严重等级查看：
1. **风险汇总**：`CRITICAL / HIGH / MEDIUM / LOW` 统计与原生 SCH ERC / PCB DRC 状态；
2. **证据锚定明细**：每条问题均附涉事位号、引脚/网络、手册章节依据、立创/官方 Datasheet 链接与整改建议；
3. **盲区公示与未收录主动 IC 提示**：若板卡包含 27 款内置库之外的芯片，可运行：

```bash
node src/index.ts datasheet gaps --project ./my_board.epro2
```

---

## 真实运行示例

### 1. 真机终端输出（`npm run scan:case2`）

```text
[OhmWatch] Loading .eprj3 project (read-only staged headless mode): E:\antigravity\ohmwatch\examples\case2-mcu-board

[OhmWatch] Project: case2-mcu-board | Mode: eprj3-readonly-stage | Source: jlceda_netlist_v2 | Components: 4 | Nets: 6
[OhmWatch] Native DRC: SCH=PASS (items=2) | PCB=empty (violations=0) | FormatProblems=0
[OhmWatch] Summary: total=7 (det=7, ai=0 | critical=2, high=2, medium=3, low=0)

  [CRITICAL] ELEC-POWER-VOLTAGE-RANGE (electrical) - 器件供电电压超过绝对最大额定值
    Devices: U1 | Nets/Pins: 5V
    Evidence: [ST STM32F103x8 Datasheet §5.2 Absolute Maximum Ratings (VDD-VSS 4.0V)]
              器件 U1 绝对最大耐压上限为 4V，但其电源引脚 VDDA 接入了 5V (5V)。

  [CRITICAL] ELEC-CROSS-VOLTAGE-DOMAIN (electrical) - 不同供电电压域 IC 信号线直接互联
    Devices: U1, U2 | Nets/Pins: UART_5V_TX
    Evidence: 信号网络 UART_5V_TX 同时直连了 U1(3.3V) 与 U2(5V)，供电域无交集且最小压差达 1.7V。

  [HIGH] DS-STM32-BOOT0-FLOAT (electrical) - STM32 BOOT0 启动模式选择脚悬空 (U1.BOOT0 #44)
  [HIGH] DS-CH340-V3-DECOUPLE (electrical) - CH340 在 5V 供电下 V3 内部稳压输出脚悬空 (U2.V3 #4)
  [MEDIUM] PROTO-I2C-MISSING-PULLUP (protocol) - I2C_SCL / I2C_SDA 缺少上拉电阻 (U1, U3)
  [MEDIUM] DFM-UNANNOTATED-DESIGNATOR (dfm) - 存在 1 个未编号位号：?[CL05B104KO5NNNC]

[OhmWatch] Uncovered Active ICs (1, not in 27 builtin or approved datasheets):
  - U3 (AT24C256C-SSHL-T, 8 pins) -> datasheets/at24c256c-sshl-t.json
```

### 2. 通过 Agent Skill 或标准 stdio MCP 调用

启动只读/计划 MCP Server（`npm run mcp`）或在 Claude Code / Codex / Cursor / Antigravity 中挂载 [SKILL.md](SKILL.md)：

```text
请使用 OhmWatch 对 ./my_board.epro2 执行只读电气安全、跨规格书约束与 DFM 审查。
不要修改我的原始工程文件；重点排查跨电压域冲突、二极管/电容极性、LDO 退耦与热耗散、
芯片内部稳压脚外供、关键引脚悬空和 PCB DRC 违规，并按严重等级输出带芯片手册依据的整改清单。
```

---

## 安全修复机制

OhmWatch 内置基于官方 `lceda-pro` CLI `SCH_Source*` 通道的一档受控原理图安全修复闭环；旧版无审批 `ohmwatch fix` 与 MCP `ohmwatch_fix` 已永久禁用（返回 `MIGRATION_REQUIRED`）。

```bash
# 1. 生成冻结的确定性修复计划（自动嗅探 0402/0603/0805 封装与立创基础库 C 号）
node src/index.ts plan --project examples/case2-mcu-board [--kinds assign_designator,attach_pin_passive] [--exclude op_2] [--pkg 0603]

# 2. 独立真实终端交互审批（单次有效原子 HMAC 锁，禁止 -y 绕过，永不暴露给 MCP）
node src/index.ts approve --plan <PLAN_ID>

# 3. 仅在隔离副本经官方 SCH_Source* 执行，可选导出修复后的 _fixed.epro2 与高清 PNG
node src/index.ts apply --plan <PLAN_ID> --export-epro2 --export-png

# 4. 独立二次复扫 + 白名单拓扑差分核验
node src/index.ts verify --run <RUN_ID>
```

- **仅开放 4 类不破线一档安全操作**：`assign_designator`（未编号位号分配）、`ground_exposed_pad`（受控手册明确规定 `EP→GND` 接地）、`attach_pin_passive`（`STM32 BOOT0` 10kΩ、`CH340(5V) V3` 100nF、`Type-C CC1/CC2` 5.1kΩ 基础库阻容）、`add_i2c_pullup`（仅确认唯一合法正电源域 `<=5.5V` 时外挂 `4.7kΩ`/`2.2kΩ`）。
- **零原板破坏**：禁止原地写，前后校验源工程 SHA-256；`verify` 强制校验非目标引脚 100% 不变、0 新电气回归、0 格式错误；绝不改动既有 PCB，并在含 PCB 工程中输出 `pcbSyncRequired` 同步提示。
- **高风险改动坚持只读建议**：嘉立创扩展 API 无编程式 Undo，破线、电平转换或高速 PCB 走线推挤一旦误判会静默毁板，故始终输出结构化整改清单交由工程师决策。

---

## 技术架构

```text
  .epro / .epro2 / .eprj3（源工程 · SHA-256 字节级只读锁）
            │
            ▼  PathGuard（根目录白名单 · 拦截软链接/Junction · 归档 <= 32 MiB）
  ┌─────────────────────────────────────────────────────────────────────────────┐
  │  隔离无头采集层（src/collector/ + src/cli/lceda.ts）                        │
  │  lceda-pro CLI → JLCEDA v2 全网表 · 多页器件参数 · 原生 SCH ERC / PCB DRC   │
  └─────────────────────────────────────────────────────────────────────────────┘
            │
            ▼
  ┌─────────────────────────────────────────┐   ┌───────────────────────────────┐
  │  确定性核心审查引擎                     │   │  板型策略与定点豁免层         │
  │  • Layer 1：src/analyzer/（6 个子模块） │◄──┤  src/policy/boardPolicy.ts    │
  │  • Layer 1.5：src/datasheet/（27 内置   │   │  （5 预设 · 致命底线不可关 ·  │
  │    + 人工审批项目 datasheets/*.json）   │   │   waivers 强制公示）          │
  └────────────────────┬────────────────────┘   └───────────────────────────────┘
                       │
                       ▼
  ┌─────────────────────────────────────────────────────────────────────────────┐
  │  交互接口与受控子系统                                                       │
  │  • CLI（src/index.ts）· Markdown/JSON 报告（src/report/markdown.ts）        │
  │  • 4 阶段有界只读 Agent（src/agent/）· 标准 stdio MCP（src/mcp/）           │
  │    MCP 仅暴露只读与计划工具（永不暴露 approve / apply / shell）             │
  │  • 一档受控修复闭环（src/fixer/ + src/application/ + src/security/）        │
  │    plan → 真实终端 HMAC approve → 隔离副本 SCH_Source* apply → verify       │
  │  • 实验性 LLM 网关（src/llm/ + src/evidence/ · 默认关闭）                   │
  │    抗 SSRF ControlledLLMGateway → 独立 Evidence Validator 反幻觉过滤        │
  └─────────────────────────────────────────────────────────────────────────────┘
```

**标准 stdio MCP 暴露工具（`src/agent/toolRegistry.ts`）**：`ohmwatch_doctor`、`ohmwatch_scan`、`ohmwatch_explain`、`ohmwatch_plan_fix`、`ohmwatch_get_plan`、`ohmwatch_verify`、`ohmwatch_validate_findings`、`ohmwatch_report`。

---

## 当前限制

- **EDA 与格式范围**：当前仅适配 **嘉立创 EDA 专业版（`lceda-pro` V4.1.70+）**，支持 `.eprj3` 工程目录与 `<= 32 MiB` 的 `.epro`/`.epro2` 单文件直扫；`agent` 与 `plan`/`apply`/`verify` 当前接受 `.eprj3` 工程目录（支持 `--export-epro2` 导出）。暂不支持 KiCad / Altium。
- **修复边界**：仅开放 4 类不破线一档原理图安全修复；绝不自动修改既有 PCB 版图；破线、电平转换、热设计及 PCB 布线违规均为只读建议。
- **覆盖盲区**：不含可解析电压数值的电源网名（如 `VDD`、`VBAT`）或无法导出网表的 `canvas_fallback` 状态会主动输出覆盖盲区提示，不会假装安全。
- **裸大模型实证结论（NO-GO）**：无真实芯片手册上下文的裸模型在外部板实测精确率仅 `0.0% (0/8)`，当前默认关闭。
- **威胁模型边界**：默认扫描 100% 离线；PathGuard 与状态目录 ACL 加固运行在当前操作系统账户权限内，不防御同进程任意代码或本机管理员篡改（详见 [SECURITY.md](SECURITY.md)）。

---

## Roadmap

| 阶段 | 重点内容 | 当前状态 |
|---|---|:---:|
| **当前（`v0.6.1 → v0.7.0`）** | 27 款内置芯片、6 块外部板 `100%` 精确率/召回率、`.epro2` 直扫、板型策略层、AI 读 PDF 规则编译器、一档 `plan → approve → apply → verify` 闭环 | **已在 `feat/v0.7.0-agent-core` 完成，待合入 `main` 并发布 `v0.7.0`** |
| **下一阶段（`v0.7.x`）** | 拆分 `src/datasheet/specs.ts`、引入全新盲测第三方板（CAN / 电机驱动 / 多路开关电源）、社区芯片规格包与真实画板用户试用 | **规划中** |
| **中期（`v0.8.x`）** | 基于真实芯片手册 RAG 的 AI 语义复验（须通过外部精确率 `≥60%` 门槛）、终端演示 GIF 与 CI Action 封装 | **规划中** |
| **长期（`v0.9+`）** | 探索 KiCad 等多 EDA 适配器（以真实板卡评测达标为前提） | **探索中** |

详细路线图见 **[docs/ROADMAP.md](docs/ROADMAP.md)**，完整版本历史见 **[CHANGELOG.md](CHANGELOG.md)**。

---

## Contributing

欢迎硬件工程师与开源贡献者参与——尤其欢迎提交**基于原厂 PDF 核验的芯片规格档案**、**外部开源板评测样本**、**误报回归用例**与**确定性审查规则**！

- 开发与 PR 规范见 **[CONTRIBUTING.md](CONTRIBUTING.md)**
- 社区行为准则见 **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)**
- 安全漏洞私密披露流程见 **[SECURITY.md](SECURITY.md)**
- 问题反馈与功能建议请使用 [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) 与 [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) 模板。

---

## 开源协议与商业授权

自 **`v0.7.0`** 起，OhmWatch 采用 **双重授权（Dual Licensing）** 模式：

- **社区版（`AGPL-3.0-only`）**：依据 **[GNU Affero General Public License v3.0](LICENSE)**（`AGPL-3.0-only`）开源发布。商业使用者在遵守 `AGPL-3.0-only` 条款（包括修改源码及网络服务源码披露义务）的前提下，可以自由使用社区版本。
- **商业授权（Commercial License）**：如企业希望进行闭源商业集成、专有分发或不依据 `AGPL-3.0-only` 公开对应修改源码的专有部署，可联系项目版权持有者获取独立商业授权。商业授权的具体范围与条款以双方正式签署的书面协议为准，详情见 **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**。
- **历史版本说明（`<= v0.6.1`）**：`v0.6.1` 及此前版本继续适用原 **MIT License**（记录于 Git 历史与标签），不会被追溯撤销。
- **第三方声明**：详见 **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**。
- **授权与贡献入口**：[开源协议 (`AGPL-3.0-only`)](LICENSE) · [商业授权说明](COMMERCIAL-LICENSING.md) · [授权常见问题 FAQ](docs/legal/LICENSING_FAQ.md) · [贡献指南](CONTRIBUTING.md) / [CLA 协议草案（待律师审核）](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
