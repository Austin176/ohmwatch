<p align="center">
  <a href="https://github.com/Austin176/ohmwatch">
    <img src="docs/assets/ohmwatch-banner.png" alt="OHMWATCH — 证据驱动的硬件电气审查工具" width="100%" />
  </a>
</p>

<p align="center">
  <img src="docs/assets/ohmwatch-logo.svg" width="64" alt="OhmWatch Logo" />
</p>

<h1 align="center">OhmWatch</h1>

<p align="center">
  <strong>面向嘉立创 EDA 专业版（EasyEDA Pro）的证据驱动硬件电气与制造审查引擎</strong><br />
  <em>别让打板成为你的第一次电路测试。</em>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <strong>#嘉立创EDA AI生态热身赛</strong>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <a href="https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0"><img src="https://img.shields.io/badge/版本-v1.0.0-0EA5E9?style=flat-square" alt="版本 v1.0.0" /></a>
  <img src="https://img.shields.io/badge/Windows%20x64-桌面端%20%2B%20CLI-0284C7?style=flat-square" alt="Windows x64 桌面端 + CLI" />
  <img src="https://img.shields.io/badge/内置芯片规格-78%20款已核验-10B981?style=flat-square" alt="78 款内置芯片规格" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(核心零依赖)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/授权协议-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#下载-v100"><b>下载 v1.0.0</b></a> ·
  <a href="#真实产品演示"><b>真实演示</b></a> ·
  <a href="#快速开始"><b>快速开始</b></a> ·
  <a href="#三阶段审查与核心优势"><b>为什么需要它</b></a> ·
  <a href="#78-款内置芯片与审查规则"><b>78 款芯片与规则</b></a> ·
  <a href="#真实评测与验证记录"><b>评测与验证</b></a> ·
  <a href="#受控安全修复闭环"><b>安全修复</b></a> ·
  <a href="#climcp-与-ai-agent-集成"><b>CLI 与 MCP</b></a>
</p>

---

**OhmWatch** 是面向硬件工程师与 AI 生成 PCB 的独立电气安全、跨规格书、PCB 物理实现与 Gerber/CAM 联合审查工具。它补充原生 ERC/DRC 的盲区，在打样前拦截「画线合法但通电烧片/不起振/制程违例」的致命缺陷，并将每条确认告警追溯到精确的器件位号、引脚、网络与原厂 Datasheet 章节。

> **参赛说明（`#嘉立创EDA AI生态热身赛` · AI Agent 赛道）：** 本仓库为赛事期间新建并持续提交的公开源码仓库。逐字对齐立项指标的中文《目标验收表》（`G1–G5`）见 **[docs/ACCEPTANCE_CHECKLIST.md](docs/ACCEPTANCE_CHECKLIST.md)** · 3 个内置可运行测试案例见[内置可运行测试案例与预期结果](#内置可运行测试案例与预期结果) · `v1.0.0` 模型实测记录（已实测通过阿里云百炼 `qwen-plus`）见 [docs/MODEL_COMPATIBILITY.md](docs/MODEL_COMPATIBILITY.md)。

> **工程诚实边界（`guaranteesFabricationSuccess: false`）：** OhmWatch 是打样前辅助验证工具，**不是**打样许可或安全认证机构。每个阶段（`SCH`、`PCB`、`GBR`、`SYNC`）严格区分 `PASS`、`FAIL`、`RISK`、`UNKNOWN`、`NOT_APPLICABLE` 五态，输入缺失、缺少规格书或遇到不支持的 Gerber 语法时诚实标记 `UNKNOWN`，绝不伪造绿灯。零告警也不等于板卡无故障。

---

## 下载 v1.0.0

预构建的 **Windows x64** 桌面包已内置独立工作台界面、审查引擎、嵌入式 Node.js 运行时、官方离线 EasyEDA 查看器与内置示例板（**开箱即用，无需手动安装 Node.js**）：

| 安装包类型 | 格式 | 大小 | 直链下载（`releases` 分支） |
|---|---|---:|---|
| **Windows MSI 安装包（推荐）** | `.msi` | 41.70 MiB | [下载 `OhmWatch_1.0.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch_1.0.0_x64_en-US.msi) |
| **绿色免安装便携版** | `.zip` | 41.59 MiB | [下载 `OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch-Portable.zip) |
| **旧版 NSIS 安装程序** | NSIS `.exe` | 28.68 MiB | [下载 `OhmWatch-Setup.exe`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch-Setup.exe) |

- 校验和与发布说明：[`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/blob/releases/v1.0.0/windows-x64/SHA256SUMS.txt) · [`RELEASE_NOTES.md`](https://github.com/Austin176/ohmwatch/blob/releases/v1.0.0/RELEASE_NOTES.md) · [浏览 `releases/v1.0.0`](https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0)
- **说明**：推荐优先下载 **MSI 安装包**或绿色便携版（默认构建已移除易误报的未签名 NSIS 引导器，并接入 SignPath / Azure / PFX 自动签名流程，详见 [Windows 代码签名与杀毒误报治理指南](docs/WINDOWS_CODE_SIGNING_AND_AV.md) 与 [代码签名策略](CODE_SIGNING_POLICY.md)）。内置教学样板（`STM32F103 MiniDev Rev1 → Rev2`）已包含 SCH + PCB + 真实 Gerber 包，可直接走通全流程。实时采集 `.eprj3`/`.epro2` 工程需本机安装嘉立创 EDA 专业版（`lceda-pro` V4.1.70+）；纯 Gerber ZIP 审查无需安装 EDA。

---

## 真实产品演示

### 1. 双语桌面工作台与跨规格书证据链

<p align="center">
  <img src="docs/assets/ui-overview-zh.png" width="48%" alt="OhmWatch 工作台总览（中文界面）" />
  <img src="docs/assets/ui-evidence-zh.png" width="48%" alt="OhmWatch 严重缺陷与规格书证据链（中文界面）" />
</p>

<p align="center">
  <img src="docs/assets/quick-demo-zh.gif" width="90%" alt="OhmWatch 真实操作流程演示（中文界面 — 真实扫描耗时 13.2s + 跳切字幕）" />
</p>

![OhmWatch 真实审查与受控安全修复能力展示](docs/assets/ohmwatch-showcase-loop-zh.svg)

> 以上界面截图与操作流程均采集自本机真实运行（目标工程为 [`examples/case2-mcu-board`](examples/case2-mcu-board) 与 [`showcase/stm32f103-minidev`](showcase/stm32f103-minidev)）。动图使用跳切字幕并保留了真实扫描耗时（`13.2s`）。

### 2. 端到端实板自测闭环：STM32F103 MiniDev（`Rev 1.0 → Rev 2.0`）

为验证「画板 → 导出 `.epro2` → OhmWatch 审图 → 修正 → 复扫归零」全流程，我们在嘉立创 EDA 专业版 V4.1.126 中完整绘制了一块 `55 mm × 36 mm` 双层 STM32F103C8T6 最小系统板*（作者自主自测展示，与下方第三方独立评测严格分开统计）*：

- **Rev 1.0** 原理图原生 ERC 显示 `PASS`，但 OhmWatch 在 `.eprj3` 与 `.epro2` 双模式下完全一致地检出全部 **9 项真实缺陷（`2 Critical / 5 High / 2 Medium / 0 FP`）**：`5V CH340C ↔ 3.3V STM32` UART 跨压直连、`LED1` 缺限流电阻、`AMS1117` 输入电容不足（`200nF < 1µF`）、`CH340C.V3` 与 `STM32.BOOT0` 悬空、I2C 缺上拉及 20 项 PCB DRC 违规。
- **Rev 2.0** 逐项修复后在双模式下复扫均达 **`0` 告警与 `0` PCB DRC 违规**，且源工程 `.epro2` 的 SHA-256 100% 零改动。

| 实机导图 | Rev 1.0（审图前 — 原生 ERC `PASS`） | Rev 2.0（修复后 — `0` 告警） |
|---|---|---|
| **原理图导出** | <img src="showcase/stm32f103-minidev/images/01_rev1_schematic.png" width="380" alt="STM32F103 MiniDev Rev 1.0 原理图" /> | <img src="showcase/stm32f103-minidev/images/05_rev2_schematic.png" width="380" alt="STM32F103 MiniDev Rev 2.0 原理图" /> |
| **PCB 2D 渲染** | <img src="showcase/stm32f103-minidev/images/03_rev1_pcb_2d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 2D" /> | <img src="showcase/stm32f103-minidev/images/06_rev2_pcb_2d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 2D" /> |
| **PCB 3D 渲染** | <img src="showcase/stm32f103-minidev/images/04_rev1_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 3D" /> | <img src="showcase/stm32f103-minidev/images/07_rev2_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 3D" /> |
| **原生 ERC / PCB DRC** | SCH `PASS` / PCB **20 项违规** | SCH `PASS` / PCB **`0` 项违规** |
| **OhmWatch 双模式审查** | **9 项真实缺陷（`2C / 5H / 2M / 0 FP`）** | **`0` 告警（`.eprj3` 与 `.epro2` 均清零）** |

完整过程与原始报告：[DESIGN_AND_AUDIT_WALKTHROUGH.md](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [Rev 1 报告](showcase/stm32f103-minidev/reports/rev1_eprj3_scan.md) · [Rev 2 干净复扫报告](showcase/stm32f103-minidev/reports/rev2_eprj3_scan.md)。

---

## 快速开始

### 方式 A：Windows 桌面工作台（3 步开用，推荐硬件工程师）

1. **安装**：运行 [`OhmWatch-Setup.exe`](https://github.com/Austin176/ohmwatch/raw/releases/v1.0.0/windows-x64/OhmWatch-Setup.exe)（或解压 `OhmWatch-Portable.zip`）。无需 Node.js，无需 API Key。
2. **导入工程**：直接选用内置示例板、打开本机嘉立创 `.epro2` / `.eprj3` 工程，或拖入制造 Gerber `.zip`。
3. **审查与定位**：执行本地离线确定性扫描，逐条查看芯片手册证据，点击位号在实时 `lceda-pro` 会话中高亮缩放定位（`POST /api/locate`），或生成受控一档修复方案。

### 方式 B：源码 / CLI / Gerber / 开发者集成

环境要求：**Node.js ≥ 22.18.0**（原生 TypeScript 执行）。仅实时采集 `.eprj3`/`.epro2` 时需要本机嘉立创 EDA 专业版 CLI（`lceda-pro` V4.1.70+）。

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm ci
npm ci --prefix ui

# 构建前端并运行全部 638 项离线单元测试（无需安装 EDA）
npm run doctor
npm run build --prefix ui
npm test
npm run typecheck

# 启动本地双语 Web 工作台
npm run dev --prefix ui
```

只读 CLI 审查命令（始终在隔离副本运行，源工程字节级零改动）：

```bash
# 扫描仓库内置 .eprj3 示例工程
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 扫描你自己的 .epro2 或 .eprj3 工程并导出 Markdown / JSON 报告
node src/index.ts scan --project ./my_board.epro2 --out-md report.md --out report.json

# 纯 Gerber/CAM 制造审查（无需安装 EDA）或全流程 SCH+PCB+GBR+SYNC 联合审查
node src/index.ts scan --gerber ./gerbers.zip --fab jlcpcb-fr4 --out-md gbr-report.md
node src/index.ts scan --project ./my_board.epro2 --gerber ./gerbers.zip --stage ALL --fab jlcpcb-fr4 --out-md full-report.md

# 画图前生成硬件设计约束简报（Pre-Design Guardrail Brief）
node src/index.ts design-brief --chips STM32F103C8T6,CH340C,AMS1117-3.3 --preset mcu-mainboard --interfaces usb-c,i2c --layers 4

# 可选：自动画像生成板型策略 / 扫描未收录芯片缺口
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts datasheet gaps --project ./my_board.epro2
```

### 内置可运行测试案例与预期结果

仓库内置 3 套可直接运行的嘉立创 `.eprj3` 工程，全部在隔离副本中只读执行（源工程前后 SHA-256 100% 零改动，真机集成记录见 [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json)）：

| 测试案例 | 运行命令 | 预期确定性检出结果 | 预期 AI 语义复核结果（阿里云百炼 `qwen-plus`, `v1.0.0` 实测） |
|---|---|---|---|
| **案例 1：555 + TP4056 充电板**（`examples/case1-555-charger`，5 器件 / 3 网络） | `npm run scan:case1` | **7 项缺陷（`1C / 5H / 1M`）**：`ELEC-IC-UNCONNECTED-POWER`（`U2.EP` 悬空）、`ELEC-POWER-VOLTAGE-RANGE`（`U1 3V3<4.5V`）、`PROTO-USBC-CC-PULLDOWN`、`ELEC-LED-CURRENT-LIMIT`、`ELEC-ISOLATED-COMPONENT`（`R1`）、`DS-TP4056-PROG-OPEN`、`DS-NE555-RESET-FLOAT` | `llm review --enable-ai-review`：`raw=3 → accepted=3`（`L3/REVIEW_REQUIRED`：`NE555` 定时脚悬空、`TP4056 BAT` 未接、`VBUS` 缺 TVS 过压防护） |
| **案例 2：STM32 + CH340 + EEPROM 核心板**（`examples/case2-mcu-board`，4 器件 / 6 网络） | `npm run scan:case2` | **7 项缺陷（`2C / 2H / 3M`）**：`ELEC-POWER-VOLTAGE-RANGE`（`U1 VDDA=5V`）、`ELEC-CROSS-VOLTAGE-DOMAIN`（`UART_5V_TX`）、`DS-STM32-BOOT0-FLOAT`、`DS-CH340-V3-DECOUPLE`、`PROTO-I2C-MISSING-PULLUP`（×2）、`DFM-UNANNOTATED-DESIGNATOR`（`?`）；**一档受控修复闭环**安全修复 3 项（`?→C2`、`U2.V3`、`U1.BOOT0`），复扫 `verify=PASS` 且二次规划 `2ndPlanOps=0` | `llm review --enable-ai-review`：`raw=3 → accepted=1`（`Evidence Validator` 自动拦截 `droppedHallucination=1` 与 `droppedDuplicate=1`，保留 `STM32 VDDA` 缺 `100nF` 就近退耦） |
| **案例 3：AMS1117 电源板 + 真实 PCB DRC**（`examples/case3-buck-power`，4 器件 / 3 网络） | `npm run scan:case3` | **5 项缺陷（`2C / 1H / 1M / 1L`）**：`DERATE-CAP-VOLTAGE`（`C1 10V<12V`）、`ELEC-POWER-RAIL-SHORT-RESISTOR`（`R1 1.5mΩ` 跨接 `3V3-GND`）、`DFM-PCB-DRC-VIOLATION`（6 项原生 PCB DRC 违规）、`DS-LDO-THERMAL-DISSIPATION`（`ΔV=8.7V`）、`DFM-JLCPCB-SMT-EXTENDED` | `llm review --enable-ai-review`：`raw=2 → accepted=1`（自动去重 `droppedDuplicate=1`，保留 `AMS1117` 输出端高频陶瓷退耦补充） |

完整多厂商模型实测命令、耗时/Token 统计、异常降级说明与原始脱敏 JSON 证据见：**[`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md)** · 完整逐项《目标验收表》见：**[`docs/ACCEPTANCE_CHECKLIST.md`](docs/ACCEPTANCE_CHECKLIST.md)**。

### 目标验收表总览（`G1–G5`）

| 编号 | 立项目标 | `v1.0.0` 达成状态 | 验证入口 / 证据 |
|:---:|---|:---:|---|
| **G1** | CLI 与 `.eprj3` 连通（自动探测 `lceda-pro` V4.1.70+，读取网表/BOM/DRC） | **已达成 (100%)** | `npm run doctor`、`npm run test:integration` |
| **G2** | 电气安全与 DFM 引擎（≥10 类高危规则 + 跨手册 AI 语义审查） | **已达成 (100% · 四阶段 / 78 款芯片 / 638 项测试)** | `npm run build --prefix ui && npm test` |
| **G3** | CLI 自动修复与复验闭环（≥3 类典型缺陷） | **已达成 (100% · 4 类一档安全操作 `plan→approve→apply→verify`)** | [`evidence/stage-f/case2-approved-fix-verify.json`](evidence/stage-f/case2-approved-fix-verify.json) |
| **G4** | ≥3 个可运行 `.eprj3` 案例（高危暗雷检出率 ≥90%） | **已达成 (100% · 案例 1–3 预期暗雷 18/18 全命中)** | `npm run scan:case1` / `scan:case2` / `scan:case3` |
| **G5** | 多模型横向兼容性（同版本同样例 ≥3 家主流厂商） | **进行中 (1/3 家已实测：阿里云百炼 `qwen-plus`)** | [`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md) |

---

## 三阶段审查与核心优势

> **一句话定位：** 原生 ERC/DRC 检查「线有没有连错、间距够不够」；OhmWatch 检查「连线合法的电路通电后会不会烧片、欠压、振荡、无法启动或制程翻车」——同时杜绝裸大模型的参数幻觉。

### 四阶段证据链路（`SCH → PCB → GBR + SYNC`）

| 审查阶段 | 检查内容 | 诚实边界 |
|---|---|---|
| **SCH**（原理图电气与跨规格书） | 工作电压与 AbsMax 区分、跨电压域直连、倒灌路径、MOSFET 体二极管方向与 Vgs 驱动、DC-DC 电感与反馈分压包络、电阻稳态功耗、电容差分耐压降额、USB-C/I2C/UART/CAN 协议、**78 款内置芯片规格** + 受控动态规格书验证 | 未标明数值的电源网络（如 `VDD`、`VBAT`）显式输出覆盖盲区提示，绝不伪装通过 |
| **PCB**（超越 DRC 的物理实现） | 聚合嘉立创原生 PCB DRC，补充封装引脚-焊盘失配、电源主干/单过孔瓶颈、退耦电容物理环路距离、USB ESD 器件摆放顺序、高速换层回流地过孔、开关节点邻近干扰、高低压爬电/电气间隙、散热过孔 | 永不自动改动既有 PCB 布局布线，物理整改保留为结构化工程建议 |
| **GBR**（Gerber / CAM 制造审查） | 零外部依赖纯 TypeScript RS-274X + Excellon DRL 引擎（内置 JLCPCB Standard FR-4 基线）：板框闭合、同网铺铜连通合并与异网间距、PTH 孔环、G85 槽孔比例、钻孔到铜间距、阻焊桥、丝印线宽与上焊盘 | 遇到负片极性（`%LPC*%`）或未展开宏表达式诚实降级为 `UNKNOWN` |
| **SYNC**（跨阶段一致性） | `SCH ↔ PCB`（器件遗漏/多出、网表与封装一致性）及 `PCB ↔ Gerber`（层数、钻孔坐标、板框尺寸，容忍原点平移与旋转） | 缺失某阶段输入时显式标记范围不足，不假定一致 |

### 对比原生 ERC/DRC 与裸大模型

| 真实板卡高频致命缺陷 | 嘉立创原生 ERC/DRC | 裸大模型（`qwen-plus` 实测） | **OhmWatch v1.0.0** |
|---|:---:|:---:|---|
| **5V CH340 ↔ 3.3V STM32 UART 跨压直连** | `PASS` | 漏报/不稳定 | **`[CRITICAL]` 精确检出**（附网络、轨压与 ΔV=1.7V） |
| **Buck 续流二极管反接**（`TPS5450 D2: A→PH, K→GND`） | `PASS` | 漏报 | **`[CRITICAL]` 上电短路前拦截** |
| **芯片内部 LDO 外拖外部 IC**（`BQ25622.REGN → XC6206`） | `PASS` | 漏报（`0/3` 且 `5 FP`） | **`[HIGH]` 跨芯片家族检出** |
| **DAC 容性过载 / 核心 VREG 误用钽电容** | `PASS` | 编造手册参数 | **`[HIGH/MED]` 精确拦截**（`1nF > 100pF`、高 ESR） |
| **LDO 输入电容不足 / 压差热耗散 / 电容降额** | `PASS` | 频繁幻觉容值/耐压 | **`[CRITICAL/HIGH/MED]` 附原厂手册章节** |
| **LED 缺限流 / I2C 缺上拉 / `BOOT0`·`V3`·`ILIM` 悬空** | `PASS` | 不稳定 | **`[HIGH/MED]` 检出 + 公式 + 一档受控修复** |
| **Gerber CAM、`SCH↔PCB↔Gerber` 同步与基础库降本** | 分散工具/人工肉眼 | 无法解析物理几何 | **本地自动联动审查**（五态诚实分级） |

---

## 技术架构与可选双引擎 AI

![OhmWatch 证据驱动审查架构](docs/assets/ohmwatch-workflow.svg)

- **默认模式（100% 本地离线、零 API 费用）**：确定性 Layer 1 + Layer 1.5 规则全程离线运行，经 `PathGuard` 隔离副本采集并做前后 SHA-256 完整性校验。
- **可选受控双引擎 AI 复核（`--mode deep --ai`）**：仅在用户主动触发并自行提供 API Key 时调用（UI 中输入的 Key 仅存当前会话内存，不落盘 `localStorage`）。
  - 官方 DeepSeek Flash 通道（`deepseek-flash`，non-thinking JSON 协议）采用独立审查模式：**不预读确定性规则告警**，在受控 Token/轮次预算内查询只读网表与器件证据，最后由确定性核验器交叉反证。
  - 未经客观拓扑证实的 AI 猜测严格隔离为参考建议，**永不进入自动修复**。

```powershell
# 可选：显式触发深度 AI 复核（需自行配置 API Key）
$env:DEEPSEEK_API_KEY = "YOUR_KEY"
node src/index.ts scan --project ./examples/case2-mcu-board --mode deep --ai
```

---

## 78 款内置芯片与审查规则

### 已核验内置芯片规格库（[`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts) — 共 78 款）

| 器件分类 | 已收录内置芯片 | 核心规格书约束 |
|---|---|---|
| **MCU / 无线 SoC / DSP（14）** | `STM32F1/F4/G0/H7/WLE5`、`ESP32-S3/C3/P4/WROOM`、`ESP8266`、`RP2040`、`TMS320F280039C`、`ATtiny1616`、`ATmega328P` | 工作/极限电压、`BOOT0`/`EN`/`CHIP_PU`/`RUN` 配置脚、`VCAP`/`VDD`/`VREG` 低 ESR 陶瓷电容、DAC 最大容性负载、QFN `EP→GND` |
| **LDO / 基准源 / 电源开关（16）** | `AMS1117-3.3/5.0`、`XC6206`、`XC6220`、`TLV755`、`TLV75733`、`ME6211`、`SC662K`、`RT9193`、`AP2210`、`L78L12`、`REF2033`、`TPS2553`、`TPS22919`、`LM66200`、`TPS3700` | `VIN` 上下限、压差欠压、热耗散估算（`RθJA`、ΔV）、最小 `Cin`/`Cout`、`EN`/`CE` 悬空、负载开关与 ORing 防护 |
| **DC-DC 电源与电池充电（15）** | `TP4056`、`BQ25622`、`BQ25185`、`IP5306`、`TPS5450`、`TPS54302`、`TLV62569`、`AP6320X`、`MP1584`、`MP9943`、`SY8089`、`LM2596`、`MT3608`、`TPS61165`、`TPS63900` | `PROG`/`ILIM`/`TS`/`EN` 悬空或错网、`REGN` 禁止外拖、PowerPAD `EP→GND`、Buck 二极管极性与反馈分压包络 |
| **USB / CAN / RS-232/485 / ESD（15）** | `CH340`、`CH343`、`CH224K`、`CP2102N`、`FT232R`、`SL2.1A`、`TUSB320`、`MAX3232`、`TJA1050`、`TJA1051`/`TJA1051-3`、`SN65HVD230`、`SP3485`、`USBLC6`、`RCLAMP0854P` | 3.3V/5V 离散档位、`CH340.V3` 与 `SL2.1A.VDD33/18` 退耦、CAN/RS485 供电与接口轨压、ESD 防护摆放 |
| **电机 / 栅极驱动与功率 MOS（6）** | `DRV8833`、`TB6612FNG`、`FD6288`、`AO3400A`、`IRLZ44N`、`IRF540N` | 栅极驱动 `Vgs` 裕量、体二极管方向、自举/VM 储能电容、散热焊盘接地 |
| **传感器 / 电流检测 / OSD / Flash / 定时（12）** | `MPU-6500`、`ICM-42688-P`、`BMP280`、`DPS310`、`IST8310`、`INA226`、`INA139`、`AT7456E`、`MAX7456`、`W25Q`、`NE555`、`TLC555` | `REGOUT` 退耦与禁外拖、3.3V/3.45V 严格供电、分流器开尔文检测、`NE555.RESET` 悬空/接地检查 |

> **遇到 78 款之外的新芯片？** 可启用 `--mode dynamic` 走受控动态检索验证管道，或执行 `datasheet gaps` → 由 AI 依据原厂 PDF 编译 `datasheets/<chip>.json` 草案（含原文摘录）→ `datasheet validate --strict-quotes` 干跑校验 → `datasheet approve`（SHA-256 锁定）。

### 板型自适应策略与定点豁免（`ohmwatch.policy.json`）

内置 5 套板型预设（`mcu-mainboard`、`sensor-breakout`、`power-industrial`、`compact-fc`、`hand-solder-proto`），支持 `policy init` 与 `policy validate`。致命烧板规则禁止全局关闭；针对单器件/单网络的 `waivers` 必须写明 `reason` 并在报告中强制公示。

---

## 真实评测与验证记录

| 验证维度 | 范围与实测结果 | 详细证据 |
|---|---|---|
| **离线自动化回归（`v1.0.0`）** | **`638 / 638` 单元与回归测试全通过**（`0` 失败），核心与 UI `typecheck`、Vite 与桌面服务端打包、版本元数据校验全部通过 | `npm run release:check` 可复现 |
| **真机无头 EDA 集成** | `npm run test:integration` 通过（`case1`/`case2`/`case3` 扫描 + `case2` 受控修复幂等闭环，源工程 SHA-256 零改动） | [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json) |
| **独立真实开源工程评测** | **18 块独立开源工程**（6 块 `dev_validation` + 12 块未见 `blind_test`，含 4 套真实 Gerber ZIP）+ **5 组完整（+1 组部分）公开 issue/errata 修复前后对照**；**32 条独立确认真实缺陷**（已核验子集 `29 TP / 3 FN / 0 FP`，召回率 90.6%；未逐条核验告警严格归为 `unconfirmed alerts`，绝不计入 TP/FP） | [`docs/BENCHMARK.md`](docs/BENCHMARK.md) · [`docs/BLIND_BENCHMARK_PROTOCOL.md`](docs/BLIND_BENCHMARK_PROTOCOL.md) |
| **受控双引擎 AI 压测** | `ext-02-usbhub`（干净基线：4 条 AI 假设被确定性核验器 100% 拦截，`0` 误报泄漏）、`ext-01-mppt-charger`（独立发现 `U6 ILIM OPEN` 升为 `SUPPORTED_RISK`）、`esp32-h2-zigbee.epro2`（61 器件，`18,669` tokens，`$0.011418`，`35.0s`） | [`docs/RELEASE_ACCEPTANCE.md`](docs/RELEASE_ACCEPTANCE.md) |
| **历史 6 板 P2-3 存档（`v0.7.0`）** | 精确率 `100.0% (19 TP / 0 FP)`、缺陷召回 `100.0% (8 / 8)`、平均扫描耗时 `27.73s`、API 费用 `$0.00`（作为旧版本样本内历史记录独立存档） | [`benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md) |

---

## 受控安全修复闭环

OhmWatch 强制执行**不破线的一档原理图受控修复闭环**（基于嘉立创官方 `SCH_Source*` CLI 通道与 `waitForPersistReady` 落盘屏障）。旧版无审批 `ohmwatch fix` 与 MCP `ohmwatch_fix` 已永久禁用（`MIGRATION_REQUIRED`）。

```bash
# 1. 生成冻结的确定性修复计划（自动嗅探 0402/0603/0805 封装与立创基础库 C 号）
node src/index.ts plan --project ./examples/case2-mcu-board [--kinds assign_designator,attach_pin_passive] [--exclude op_2] [--pkg 0603]

# 2. 真实终端人工确认（单次有效 HMAC 原子锁；禁止 -y 绕过；绝不暴露给 MCP）
node src/index.ts approve --plan <PLAN_ID>

# 3. 仅在隔离副本内经官方 SCH_Source* 执行；可选导出修复后 .epro2 与高清 PNG
node src/index.ts apply --plan <PLAN_ID> --export-epro2 --export-png

# 4. 独立二次复扫 + 白名单拓扑差分核验
node src/index.ts verify --run <RUN_ID>
```

| 安全护栏 | 保障机制 |
|---|---|
| **仅允许 4 类一档安全操作** | `assign_designator`（多页 `?` 位号分配）、`ground_exposed_pad`（已核验 `EP→GND`）、`attach_pin_passive`（`STM32 BOOT0` 10kΩ、`CH340(5V) V3` 100nF、`Type-C CC1/CC2` 5.1kΩ）、`add_i2c_pullup`（单合法轨 `<=5.5V`，`4.7kΩ`/`2.2kΩ`） |
| **源工程零改动** | 移除 `--in-place`；全流程前后执行源工程 **SHA-256 字节级校验** |
| **拓扑差分与 PCB 保护** | `verify` 强制核验非目标引脚 100% 不变、0 新增电气回归、0 格式错误；永不修改既有 PCB 并输出 `pcbSyncRequired` 提示 |

---

## CLI、MCP 与 AI Agent 集成

### 真实 CLI 输出示例（`npm run scan:case2`）

```text
[OhmWatch] Loading .eprj3 project (read-only staged headless mode): ./examples/case2-mcu-board
[OhmWatch] Project: case2-mcu-board | Mode: eprj3-readonly-stage | Source: jlceda_netlist_v2 | Components: 4 | Nets: 6
[OhmWatch] Native DRC: SCH=PASS (items=2) | PCB=empty (violations=0) | FormatProblems=0
[OhmWatch] Summary: total=7 (det=7, ai=0 | critical=2, high=2, medium=3, low=0)

  [CRITICAL] ELEC-POWER-VOLTAGE-RANGE (electrical) - Supply exceeds Absolute Maximum Rating
    Devices: U1 | Nets/Pins: 5V
    Evidence: [ST STM32F103x8 Datasheet §5.2] U1 abs-max is 4V, but power pin VDDA is connected to 5V.

  [CRITICAL] ELEC-CROSS-VOLTAGE-DOMAIN (electrical) - Cross-voltage-domain IC signal direct connection
    Devices: U1, U2 | Nets/Pins: UART_5V_TX
    Evidence: Signal net UART_5V_TX directly connects U1(3.3V) and U2(5V) (min ΔV = 1.7V).
```

### 标准 Stdio MCP 服务（9 个只读/规划工具）与 Agent Skill

启动标准 MCP 服务（`npm run mcp`）或在 Claude Code、Codex、Cursor、Antigravity 中加载 [SKILL.md](SKILL.md)：

- **暴露工具（9 个）**：`ohmwatch_doctor`、`ohmwatch_scan`、`ohmwatch_explain`、`ohmwatch_plan_fix`、`ohmwatch_get_plan`、`ohmwatch_verify`、`ohmwatch_validate_findings`、`ohmwatch_design_brief`、`ohmwatch_report` *（严格只读/规划，绝不暴露 `approve`、`apply` 或任意 shell）*。

```text
用 OhmWatch 以只读模式审查 ./my_board.epro2，不要修改我的源工程。
重点列出跨电压域冲突、二极管/电容反接、LDO 输入电容与热耗散、悬空配置引脚、PCB 物理问题与 Gerber CAM 风险，并附原厂手册出处。
```

---

## 安全、隐私与能力边界

- **默认离线与零上传**：常规扫描不上传工程文件或手册。公开手册下载逐跳校验公网 IPv4、固定 DNS 并限制重定向、超时与下载体积（[`docs/RELIABILITY_REVIEW.md`](docs/RELIABILITY_REVIEW.md)）。
- **API Key 仅存当前会话**：工作台输入的模型 Key 仅留存内存会话，不持久化到浏览器 `localStorage`；长期使用请配置环境变量（如 `DEEPSEEK_API_KEY`）。
- **EDA 与审查边界**：当前支持嘉立创 EDA 专业版（`lceda-pro` V4.1.70+）`.eprj3`/`.epro`/`.epro2`（`<= 32 MiB`）及标准 RS-274X/Excellon Gerber ZIP，暂不支持 KiCad/Altium。静态规则不能替代电路仿真、实板带载热测或 SI/PI/EMC 认证测试。
- **威胁模型**：`PathGuard`、HMAC 审批锁与状态目录权限加固运行在当前操作系统用户权限边界内（详见 [SECURITY.md](SECURITY.md)）。

---

## Roadmap

| 阶段 | 重点内容 | 状态 |
|---|---|:---:|
| **当前版本（`v1.0.0`）** | 三阶段 `SCH → PCB → Gerber/CAM + SYNC` 确定性引擎、**78 款内置芯片规格**、双语 Tauri Windows 桌面工作台、受控双引擎 AI 复核、`ohmwatch_design_brief` 与 638 项离线测试 | **已发布（`v1.0.0`）** |
| **上一版（`v0.7.0`）** | 模块化 `src/datasheet/` 引擎、`.epro2` 直扫、板型策略层、AI 读 PDF 规则编译器、一档 `plan → approve → apply → verify` 闭环 | **已发布（`v0.7.0`）** |
| **下一阶段（`v1.1.x`）** | 扩充新领域盲测板（CAN / 电机驱动 / 多路开关电源）、100+ 已核验芯片档案、Windows 代码签名安装包 | **即将启动** |
| **中期（`v1.2.x`）** | 基于原厂 PDF RAG 的 AI 语义复验（须通过 `≥60%` 外部精确率门槛）与可复用 GitHub Action 打样前门禁 | **规划中** |
| **长期（`v2.0+`）** | 探索 KiCad 等多 EDA 适配器（以真实板卡评测达标为前提） | **探索中** |

完整路线图见 **[docs/ROADMAP.md](docs/ROADMAP.md)** · 完整版本历史见 **[CHANGELOG.md](CHANGELOG.md)**。

---

## 参与贡献

欢迎提交**基于原厂 PDF 核验的芯片规格档案**、**外部开源板评测样本**、**误报回归用例**与**确定性审查规则**：

- **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** · **[SECURITY.md](SECURITY.md)**
- [提交 Bug 报告](.github/ISSUE_TEMPLATE/bug_report.yml) · [提出功能建议](.github/ISSUE_TEMPLATE/feature_request.yml)

---

## 开源协议与商业授权

自 **`v0.7.0`** 起（含 **`v1.0.0`**），OhmWatch 采用 **双重授权（Dual Licensing）** 模式：

- **社区版（`AGPL-3.0-only`）**：依据 **[GNU Affero General Public License v3.0](LICENSE)**（`AGPL-3.0-only`）开源发布。商业使用者在遵守 `AGPL-3.0-only` 条款（包括修改源码及网络服务源码披露义务）的前提下，可以自由在商业环境中使用社区版本。
- **商业授权（Commercial License）**：如需闭源商业集成、专有分发或不触发 `AGPL-3.0-only` 源码披露义务的内部/托管部署，可联系版权持有者获取独立商业授权，详见 **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**。
- **历史版本（`<= v0.6.1`）**：`v0.6.1` 及此前版本继续适用原 **MIT License**（保留于 Git 历史与标签），不会被追溯撤销。
- **相关文档**：[开源协议 (`AGPL-3.0-only`)](LICENSE) · [商业授权说明](COMMERCIAL-LICENSING.md) · [第三方声明](THIRD_PARTY_NOTICES.md) · [授权 FAQ](docs/legal/LICENSING_FAQ.md) · [CLA 草案](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
