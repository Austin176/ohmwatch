<p align="center">
  <a href="https://github.com/Austin176/ohmwatch">
    <img src="docs/assets/ohmwatch-banner.png" alt="OHMWATCH — 证据驱动的硬件电气审查工具" width="100%" />
  </a>
</p>

<h1 align="center">OhmWatch</h1>

<p align="center">
  <strong>面向嘉立创 EDA 专业版的证据驱动硬件审查、离线 SPICE 仿真预检与强 AI MCP 武器库</strong><br />
  <em>别让打板成为你的第一次电路测试。</em>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <strong>#嘉立创EDA AI生态热身赛</strong>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <a href="https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0"><img src="https://img.shields.io/badge/release-v1.3.0-0284C7?style=flat-square" alt="最新发布 v1.3.0" /></a>
  <img src="https://img.shields.io/badge/MCP-22%20只读工具-6366F1?style=flat-square" alt="22 个只读 MCP 工具" />
  <img src="https://img.shields.io/badge/内置芯片档案-95%20系列-10B981?style=flat-square" alt="95 个内置芯片系列档案" />
  <img src="https://img.shields.io/badge/离线仿真-ngspice%2046%20WASM-8B5CF6?style=flat-square" alt="离线 ngspice 46 WASM" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(核心零依赖)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/授权协议-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#真实产品亮点一览"><b>✨ 亮点一览</b></a> ·
  <a href="#30-秒上手"><b>⚡ 30 秒上手</b></a> ·
  <a href="#为什么需要-ohmwatch"><b>为什么需要它</b></a> ·
  <a href="#22-个只读-mcp-工具与-3-个内置-prompt"><b>MCP 工具</b></a> ·
  <a href="#95-款芯片档案工程规则与安全修复"><b>规则与安全修复</b></a> ·
  <a href="#实测评测与多模型验证"><b>实测数据</b></a> ·
  <a href="#下载与版本发布"><b>下载安装</b></a>
</p>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/v1.3-hero-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/v1.3-hero-zh-light.png" />
    <img src="docs/assets/v1.3-hero-zh-dark.png" alt="OhmWatch v1.3.0 桌面工作台实机画面——原理图定位、五态阶段栏与通俗说明" width="100%" />
  </picture>
</p>

<p align="center">
  <sub>当前源码 <code>v1.3.0</code> 桌面工作台离线扫描 <code>STM32F103_MiniDev_Rev1</code> 实拍——自动跟随 GitHub 深浅主题切换。</sub>
</p>

---

**OhmWatch** 是一款离线优先、证据驱动的硬件审查桌面工作台、内置 SPICE 预检仿真器与 **22 工具只读 MCP 服务**，专为**嘉立创 EDA 专业版（EasyEDA Pro）**（`.epro2` / `.epro` / `.eprj3`）和 **Gerber / Excellon CAM** 制造包打造。

- **写给新手与电子爱好者：** 无需命令行，拖入工程即可开扫；打开顶栏 **「通俗说明」** 一键把晦涩规则翻译成「不改会怎样 / 怎么一步步修」；首页内置 **Rev1 → Rev2 教学样板**可一键试玩，也能导出**单文件离线 HTML 报告**发给朋友或群友双击直接看。
- **写给一线硬件工程师：** 拦截原生 ERC/DRC 放过的真实烧板与返工隐患——5V/3.3V 跨压直连、Buck 续流二极管反接、电容耐压不足、芯片启动脚悬空、换层漏打过孔开路、Gerber 孔环/槽孔违规与 `SCH ↔ PCB ↔ Gerber` 错版——内置 **95 个芯片系列档案**、**25 条工程规则**、**离线 `ngspice 46` WASM 仿真**与 **回板防冒烟 3 阶段上电点测工单**。
- **写给强 AI 重度用户（Antigravity / Claude Code / Codex / Cursor）：** 不在软件里造低配 Agent 轮子，直接通过标准 **stdio MCP**（`22 只读/规划工具 + 3 内置 Prompt` + [`SKILL.md`](SKILL.md)）把你最强的模型接上真实网表、原厂 PDF 校对与客观反证测谎仪。

> **工程诚实边界（`guaranteesFabricationSuccess: false`）：** OhmWatch 是打板前辅助验证工具，**不是**打样许可或安全认证机构。每个阶段（`SCH`、`PCB`、`GBR`、`SYNC`）严格区分 `PASS`、`FAIL`、`RISK`、`UNKNOWN`、`NOT_APPLICABLE` 五态。缺少芯片手册、电源网络仅写 `VCC` 未标明电压、或遇到不支持的 Gerber 负片语法时，一律诚实标为 `UNKNOWN`，绝不伪造绿灯。零告警也不等于电路无故障。

---

## 真实产品亮点一览

### 1. ⚡ 虚拟上电与 PCB 真几何热成像实验台

不靠猜封装、不拿方框糊弄板框——离线解析器直接读取嘉立创工程内嵌的 **`FOOTPRINT` 真实焊盘、Layer 11 真实板框（多边形/圆弧）、`PAD_NET` 网络映射与底层镜像**，叠加 **4 阶段上电时序（`0 ms → 1 ms → 10 ms → 10 s 稳态热平衡`）**、带 ESD 倒灌弧线的自上而下电源树，以及可实时拖动的 `Ta` / 负载热模型滑块：

<p align="center">
  <img src="docs/assets/v1.3-poweron-zh-dark.png" alt="OhmWatch v1.3.0 虚拟上电与 PCB 真几何热成像实验台" width="100%" />
</p>

- **真几何还原（`55.0 × 36.1 mm · 140 PADS`）：** 通电前直观标出 `U3 (AMS1117)` `48.0 °C` 热斑、`5V ↔ 3.3V` ESD 倒灌（`ΔV = 1.7 V`）以及右侧 8 项上电电气病理事件。

---

### 2. 🧪 内置离线 SPICE 电路仿真（`ngspice 46 · WASM`）与原图直流预检

无需联网、无需额外装软件——桌面端内置 WebAssembly 版 **`ngspice 46`**，支持直流工作点、瞬态、交流与直流扫描，并配备实时多通道示波器读数；CLI 与工作台同时提供 `--sim-preflight` 对嘉立创原理图直接做局部直流预检：

<p align="center">
  <img src="docs/assets/v1.3-circuit-sim-zh-dark.png" alt="OhmWatch v1.3.0 内置离线 ngspice 46 WASM 电路仿真与实时示波器" width="100%" />
</p>

- **原图标称值优先：** 离线读取 `.epro` / `.epro2` / `.eprj3` 时优先采用原理图实例标称值（如 `R010` → `0.01 Ω`、`104` → `100 nF`）；若与器件库默认值不一致会同时列明方便核对 BOM。局部求解收敛仅代表所列工况，整板功能仍诚实保持 `UNKNOWN`。
- **免 Key 用自己的 AI 补充陌生器件映射：** 在「电路仿真 → 嘉立创原理图 → 用自己的 AI 匹配模型」中，核对当前批次引脚与连接后一键复制给外部 AI，粘贴 JSON 点 **「本地校验」**（对照手册确认引脚顺序后可复用本地子电路或 R/C/L/恒流等效），确认即可原地运行仿真，源工程与审查结果零改动。

---

### 3. 🔬 离线 Gerber / CAM 审查、换层缺孔断路检测与跨阶段同步

单独拖入 Gerber `.zip` 或与嘉立创工程联动扫描。零外部依赖的纯 TypeScript **RS-274X + Excellon DRL** 引擎按 **JLCPCB Standard FR-4** 工艺基线渲染多层铜皮、阻焊、丝印与金属化槽孔，同时支持离线检出 **Gerber 断路（`GBR-NET-OPEN`）** 与 **PCB 顶底层换层漏打过孔开路（`PCB-NET-OPEN`）**：

<p align="center">
  <img src="docs/assets/v1.3-gerber-zh-dark.png" alt="OhmWatch v1.3.0 离线 Gerber / Excellon CAM 审查视图" width="100%" />
</p>

- **跨阶段一致性（`SCH ↔ PCB ↔ Gerber`）：** 联动核验器件漏装/多出、网表与封装一致、层数、钻孔坐标及板框轮廓（容忍原点平移与旋转）；遇到空文件或截断 Gerber 绝不误判同步通过。

---

### 4. 🛡️ 回板防冒烟 3 阶段上电点测工单

板子打回来别急着直接插电——OhmWatch 按真实电源树拓扑自动生成 3 阶段实测工单：**Stage 0（断电外观与测短路）** → **Stage 1（限流上电测轨压）** → **Stage 2（晶振 / 复位 / 总线）**：

<p align="center">
  <img src="docs/assets/v1.3-bringup-zh-dark.png" alt="OhmWatch v1.3.0 回板防冒烟 3 阶段上电点测工单与精准 PCB 焊盘坐标" width="100%" />
</p>

- **精准推荐好扎针的大焊盘：** 直接给出器件位号、板面与毫米坐标（如 `D1.2 · 顶层 Top · (12.88, 23.88 mm)`）、蜂鸣档防短路阈值（`≥ 10 Ω`）、**EDA 定位**、**故障树**、现场实测值记录与一键导出 **Markdown / JSON**。

---

### 5. 🌿 新手通俗模式、Rev1 → Rev2 教学向导与免安装离线 HTML

- **一键「通俗说明」：** 把规则代码实时翻译为普通创客也看得懂的「不改会怎样」和「具体改法」，不牺牲底层工程精度。
- **内置 Rev1 → Rev2 前后对照教学板：** 首页一键开扫即可亲手体验查错、高亮定位与切换「改好版 Rev2」看告警归零。
- **单文件离线交互 HTML（`--out-html`）：** CLI 与工作台均可导出零外链单文件 HTML 报告（中英文独立洁净输出），无需安装任何软件，双击浏览器即可分享评审。
- **多板逐板审查 &amp; 哈希绑定豁免：** 多板工程在画布底栏逐板切换；工作台豁免绑定 `(findingKey, evidenceHash)`，一旦底层电路证据变动自动失效并提醒重新确认。

---

### 6. 端到端实板自测闭环：STM32F103 MiniDev（`Rev 1.0 → Rev 2.0`）

为验证「画板 → 导出 `.epro2` → OhmWatch 审图 → 修正 → 复扫归零」全闭环，我们在嘉立创 EDA 专业版 V4.1.126 中完整绘制了一块 `55 mm × 36 mm` 双层 STM32F103C8T6 最小系统板*（作者自主自测展示，与下方第三方独立评测严格分开统计）*：

| 实机导图 | Rev 1.0（审图前 — 原生 ERC `PASS`） | Rev 2.0（修复后 — `0` 告警） |
|---|---|---|
| **原理图导出** | <img src="showcase/stm32f103-minidev/images/01_rev1_schematic.png" width="380" alt="STM32F103 MiniDev Rev 1.0 原理图" /> | <img src="showcase/stm32f103-minidev/images/05_rev2_schematic.png" width="380" alt="STM32F103 MiniDev Rev 2.0 原理图" /> |
| **PCB 3D 渲染** | <img src="showcase/stm32f103-minidev/images/04_rev1_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 1.0 PCB 3D" /> | <img src="showcase/stm32f103-minidev/images/07_rev2_pcb_3d.png" width="380" alt="STM32F103 MiniDev Rev 2.0 PCB 3D" /> |
| **原生 ERC / PCB DRC** | SCH `PASS` / PCB **20 项违规** | SCH `PASS` / PCB **`0` 项违规** |
| **OhmWatch 双模式审查** | **9 项真实缺陷（`2C / 5H / 2M / 0 FP`）** | **`0` 告警（`.eprj3` 与 `.epro2` 均清零）** |

完整过程与原始报告：[DESIGN_AND_AUDIT_WALKTHROUGH.md](showcase/stm32f103-minidev/DESIGN_AND_AUDIT_WALKTHROUGH.md) · [Rev 1 报告](showcase/stm32f103-minidev/reports/rev1_eprj3_scan.md) · [Rev 2 干净复扫报告](showcase/stm32f103-minidev/reports/rev2_eprj3_scan.md) · [USB-C 差分同步练习板](showcase/usb-diff-sync-lab/)。

---

## 30 秒上手

选一种最顺手的用法：

| 你是谁 | 推荐路径 | 上手耗时 |
|---|---|---|
| **🖥️ 硬件工程师 / 电子新手** | 下载 **Windows MSI / 绿色便携版**，拖入 `.epro2` / `.eprj3` / Gerber `.zip` | `~30 秒`（零命令行） |
| **🤖 AI 开发者 / 极客**（Antigravity / Claude Code / Codex / Cursor） | 接上 **22 工具 MCP + `SKILL.md`**，一句话审板、排障、补手册 | `~10 秒` |
| **⚙️ 工程师 / CI 自动化** | **CLI** 一行扫描或接入 [`templates/lceda-pr/`](templates/lceda-pr/README.md) PR 门禁 | `~10 秒` |

### 方式 1：Windows 桌面工作台（零命令行 · 100% 离线）

1. **下载最新发布版（[`v1.3.0`](https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0)）：** 下载 [`OhmWatch_1.3.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch_1.3.0_x64_en-US.msi)（推荐）或绿色版 [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch-Portable.zip)，同时下载 [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/SHA256SUMS.txt)。内置运行时与离线查看器，**无需 Node.js、无需 API Key**。
   ```powershell
   Get-FileHash .\OhmWatch_1.3.0_x64_en-US.msi -Algorithm SHA256
   ```
   > **未签名社区版本提示（`signed=false`）：** 当前社区包暂未购置商业签名，首次运行可能弹出 Windows SmartScreen。核对 `SHA256SUMS.txt` 一致后点击 **「更多信息」→「仍要运行」** 即可；也可直接从源码运行当前 `v1.3.0`（`npm ci && npm run ui`，详见 [Windows 代码签名与杀毒误报治理指南](docs/WINDOWS_CODE_SIGNING_AND_AV.md)）。
2. **拖入工程开扫：** 点击内置 MiniDev 教学板或拖入 `.epro2` / `.eprj3` / Gerber `.zip`。不装嘉立创 EDA 也能离线解析；本机装有 `lceda-pro`（V4.1.70+）时自动解锁实时高亮定位与原生 DRC 增强。

### 方式 2：用强 AI 一句话审板（MCP + `SKILL.md`）

```mermaid
flowchart LR
  User["用户 (一句话指令)"] --> AI["强 AI (Gemini / Claude / Codex / Cursor)"]
  AI <-->|"MCP (22 只读/规划工具 + 3 Prompt)"| Engine["OhmWatch 确定性引擎 (SCH / PCB / GBR / SYNC)"]
  Engine --> Verify["客观反证测谎仪 (拓扑 + 手册参数 + 去重)"]
  Verify --> EDA["嘉立创 EDA 实时高亮定位 + 人工审批隔离修复"]
```

**方式 A — 一句话让 AI 自动装好（零手动配置）** *（直接发给你的 AI 助手）*：

```text
帮我把 https://github.com/Austin176/ohmwatch 克隆到本地，确认 Node.js >= 22.18 后执行 npm ci 与 npm run doctor，再运行 node src/index.ts mcp --print-config 把 OhmWatch 注册为你当前的 MCP 服务，并加载仓库根目录的 SKILL.md；配置完成后用 ohmwatch_doctor 验证连通性。
```

**方式 B — 手动粘贴 MCP 配置** *（也可在桌面工作台一键点「复制 MCP 配置」）*：

```bash
node src/index.ts mcp --print-config
```

```json
{
  "mcpServers": {
    "ohmwatch": {
      "command": "node",
      "args": ["/path/to/ohmwatch/src/index.ts", "mcp"]
    }
  }
}
```

**常用指令示例** *（加载 [`SKILL.md`](SKILL.md) 自动解锁 6 步专家审图 SOP）*：

| 场景 | 直接复制发给你的强 AI |
|---|---|
| **全流程审板** | `用 OhmWatch 以只读模式审查 ./my_board.epro2（不要改源工程）。补查未收录芯片的真实原厂 PDF，所有新发现必须过 ohmwatch_verify_candidates 测谎仪，最后帮我在嘉立创里高亮最严重的问题。` |
| **上电排障 / Bring-up** | `我的板子 ./my_board.epro2 上电后 3V3 拉低到 1.8V 且 U2 发烫，用 OhmWatch 查电源树、子电路和热耗散，告诉我下一针万用表/示波器最该测哪。` |
| **画板前避坑简报** | `我要画一块 4 层 STM32F103 + CH340C + AMS1117-3.3 主控板（带 Type-C 和 I2C），先用 ohmwatch_design_brief 生成设计前硬件避坑清单。` |

### 方式 3：源码 / CLI / 离线预检 / PR 门禁（`Node.js >= 22.18`）

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm ci && npm ci --prefix ui

# 环境自检、构建前端、运行全量离线测试（无需安装 EDA）
npm run doctor && npm run build --prefix ui && npm test && npm run typecheck

# 一行离线扫描（支持 JSON / Markdown / 单文件交互 HTML / 局部直流 SPICE 预检）
node src/index.ts scan --offline --project examples/case1-555-charger --json
node src/index.ts scan --offline --sim-preflight --project ./my_board.epro2 --out-md report.md --out-html report.html
node src/index.ts scan --project ./my_board.epro2 --gerber ./gerbers.zip --stage ALL --fab jlcpcb-fr4 --out-md full-report.md

# 改版差分、设计前简报、板型策略、未收录芯片缺口与工程规则检查
node src/index.ts diff --base ./rev1.epro2 --head ./rev2.epro2 --offline --out-md diff.md
node src/index.ts brief --chips STM32F103C8T6,CH340C,AMS1117-3.3 --preset mcu-mainboard --interfaces usb-c,i2c --layers 4
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts datasheet gaps --project ./my_board.epro2
node scripts/check-interfaces.mjs --hardware --project ./my_board.epro2 --policy docs/ohmwatch.hardware.example.json

# 外部嘉立创工程 PR 审查 CI 门禁（GitHub Actions 接入详见 templates/lceda-pr/README.md）
node templates/lceda-pr/ohmwatch-gate.mts --report report.json

# 受控双模型深度复核（支持 Anthropic / Gemini / OpenAI / Azure / Ollama / LM Studio / vLLM）
node src/index.ts scan --project ./my_board.epro2 --ai-brief --out-md report.md
node src/index.ts scan --project ./my_board.epro2 --mode deep --ai --cross-review-model qwen3.8-max
```

> 离线扫描不包含嘉立创原生 DRC，原生检查仍需在编辑器内另行运行。

---

## 为什么需要 OhmWatch

> **一句话定位：** 原生 ERC/DRC 检查「线有没有连错、间距够不够」；裸大模型容易编造手册参数、漏掉真实拓扑缺陷；OhmWatch 用确定性物理引擎打底，再用反证测谎仪把强 AI 的推理能力安全释放出来。

### 对比原生 ERC/DRC 与裸大模型

| 真实板卡高频致命缺陷 | 嘉立创原生 ERC / DRC | 裸大模型（`qwen-plus` 实测） | **OhmWatch（+ 强 AI MCP）** |
|---|:---:|:---:|---|
| **5V CH340 ↔ 3.3V STM32 UART 跨压直连** | `PASS` | 不稳定/漏报 | **`[CRITICAL]` 精确检出**（附网络、轨压与 `ΔV = 1.7 V`） |
| **Buck 续流二极管反接**（`TPS5450 D2: A→PH, K→GND`） | `PASS` | 漏报 | **`[CRITICAL]` 上电短路前拦截** |
| **芯片内部 LDO 外拖外部 IC**（`BQ25622.REGN → XC6206`） | `PASS` | 漏报（`0/3` 且 `5 FP`） | **`[HIGH]` 跨芯片家族检出** |
| **顶底层换层走线漏打过孔开路** | 未跑 DRC 易漏 | 无法解析物理几何 | **离线检出 `PCB-NET-OPEN` / `GBR-NET-OPEN`** |
| **仅标 `VCC` 未写明电压值** | `PASS` | 自行瞎猜 3.3 V / 5 V | **显式判为未知电压并提示具体化** |
| **LDO 输入电容不足 / 压差热耗散 / 电容降额** | `PASS` | 编造容值/耐压上限 | **`[CRITICAL/HIGH/MED]` 附原厂手册章节** |
| **Gerber CAM、`SCH↔PCB↔Gerber` 同步与基础库降本** | 分散工具/肉眼 | 无法解析铜皮钻孔 | **本地自动联动审查**（五态诚实分级） |

### 四阶段证据链路（`SCH → PCB → GBR + SYNC`）

| 审查阶段 | 检查内容 | 诚实边界 |
|---|---|---|
| **SCH**（原理图电气与跨规格书） | 工作/极限电压、跨压域直连、倒灌路径、MOS 体二极管与 Vgs 驱动、DC-DC 电感/反馈/自举包络、隔离地短接、三极管发射极悬空、电阻功耗、电容差分降额、USB-C/I²C/UART/CAN 协议、**95 款内置芯片档案** + 动态 PDF 核验 | 仅标 `VCC`、`VDD`、`VBAT` 等未写明数值的电源网络显式输出未知电压与覆盖盲区提示，绝不伪装通过 |
| **PCB**（物理实现） | 聚合嘉立创原生 PCB DRC，补充离线换层漏打过孔开路（`PCB-NET-OPEN`）、封装引脚-焊盘失配、底装直插排母提示（`PCB-BOTTOM-CONNECTOR`）、电源主干/单过孔瓶颈、退耦环路距离、USB ESD 摆放顺序、回流地过孔、高低压间隙与散热过孔 | 永不自动改动既有 PCB 布局布线，物理整改保留为结构化工程建议 |
| **GBR**（Gerber / CAM 制造审查） | 零外部依赖纯 TypeScript RS-274X + Excellon DRL 引擎（JLCPCB Standard FR-4 基线）：板框闭合、同网铺铜合并与异网间距、`GBR-NET-OPEN`、PTH 孔环、G85 槽孔比例、钻孔到铜间距、阻焊桥、丝印线宽与上焊盘 | 遇到负片极性（`%LPC*%`）或未展开宏表达式诚实降级为 `UNKNOWN` |
| **SYNC**（跨阶段一致性） | `SCH ↔ PCB`（器件漏装/多出、网表与封装一致）及 `PCB ↔ Gerber`（层数、钻孔坐标、板框尺寸，容忍原点平移与旋转） | 缺失或截断输入绝不假定一致 |

---

## 22 个只读 MCP 工具与 3 个内置 Prompt

标准 stdio 服务（`npm run mcp`，桌面安装包内亦自带可直接执行的独立入口）严格保持**只读 / 仅规划**，永久排除 `approve`、`apply`、`fix` 与任意 `shell`：

| 分类 | 工具名 | 核心能力 |
|---|---|---|
| **扫描与简报（5）** | `ohmwatch_doctor` · `ohmwatch_scan` · `ohmwatch_investigation_brief` · `ohmwatch_explain` · `ohmwatch_design_brief` | 检测 `lceda-pro`；跑 `SCH/PCB/GBR/SYNC` 全流程审查并返回 `coverage` 与 `uncoveredIcs`；输出板级分压/未收录 IC 调查线索；生成画板前约束简报 |
| **电路与数学（2）** | `ohmwatch_query_circuit` · `ohmwatch_compute_math` | 零复扫查询总览/器件/网络/电源树/子电路/PCB 几何/Gerber/身份/LCSC；精确计算分压、Buck 反馈、LDO 热耗散、MOS 损耗、I²C 上拉、LED 限流与电容降额 |
| **手册与策略（3）** | `ohmwatch_datasheet_gaps` · `ohmwatch_validate_datasheet_draft` · `ohmwatch_policy_tool` | 列出内置 95 个系列之外的未覆盖 IC；校验 AI 读官方 PDF 编译的 JSON 草案（真实引脚干跑 + `strictQuotes`）；推荐与校验板型策略及 `unknownRailNets` |
| **反证测谎仪（2）** | `ohmwatch_verify_candidates` · `ohmwatch_validate_findings` | 用真实网表、PCB 几何、Gerber 层、手册参数与 Prompt Injection 拦截器对 AI 候选逐条分级（`VERIFIED` / `SUPPORTED_RISK` / `HYPOTHESIS` / `REJECTED`） |
| **定位、视觉与规划（6）** | `ohmwatch_locate` · `ohmwatch_export_visual` · `ohmwatch_plan_fix` · `ohmwatch_get_plan` · `ohmwatch_verify` · `ohmwatch_report` | 嘉立创 EDA 实时高亮定位；隔离只读导出原理图高清 PNG 供多模态审图；生成冻结一档 `FixPlan` 与查询复验报告 |
| **对比、降本、预演与回板（4）** | `ohmwatch_diff_revisions` · `ohmwatch_bom_costdown` · `ohmwatch_whatif_preview` · `ohmwatch_bringup_plan` | 对比两版工程差异；筛查立创基础库无源替代（不编造实时价格/库存）；内存中预演无源改值或 DNP；生成 3 阶段回板防冒烟清单与测点坐标 |

**3 个内置 MCP Prompt（`prompts/list` / `prompts/get`）：**
- `ohmwatch_audit_board` — 6 步只读专家审板 SOP
- `ohmwatch_debug_symptom` — 基于真实网表与热耗散的交互式故障树排障
- `ohmwatch_compile_datasheet` — 未收录芯片官方 PDF → 声明式约束 JSON 编译校验流程

---

## 95 款芯片档案、工程规则与安全修复

### 规则手册与策略示例

- **[工程规则指南与出处（25 条）](docs/ENGINEERING.md)**（[示例策略](docs/engineering.example.json)）· **[硬件设计规则指南](docs/HARDWARE_DESIGN.md)**（[示例](docs/ohmwatch.hardware.example.json)）· **[接口兼容性规则指南](docs/INTERFACE_RULES.md)**（[示例](docs/ohmwatch.i2c.example.json)）· **[外部嘉立创 PR 审查 CI 模板](templates/lceda-pr/README.md)**

### 95 个内置芯片系列档案（[`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts)）

按芯片家族正则（`partNumberRegex`）匹配具体型号与封装变体（`node src/index.ts knowledge audit-builtin` 离线校验引用、验证状态与文档哈希）。通用电气、PCB、Gerber 与同步规则对**任意嘉立创专业版工程**均开箱可用；系列外新芯片可通过 `--mode dynamic`、`--local-pdf` 或强 AI 读取原厂 PDF 动态扩展（`strictQuotes=true` + 人工 `datasheet approve` SHA-256 锁定）。

| 器件分类 | 已收录芯片系列（共 95 份） | 核心规格书约束 |
|---|---|---|
| **MCU / 无线 SoC / DSP（16）** | `STM32F1/F4/G0/H7/WLE5`、`CH32V203`、`ESP32-S3/C3/P4/WROOM`、`ESP8266`、`RP2040`、`TMS320F280039C`、`ATtiny1616`、`ATmega328P`、`K230-SOC` | 工作/极限电压、`BOOT0`/`EN`/`CHIP_PU`/`RUN` 配置脚、`VCAP`/`VDD`/`VREG` 低 ESR 陶瓷电容、DAC 容性负载、QFN `EP→GND`、`K230` VBUS 检测 |
| **LDO / 基准源 / 电源开关（17）** | `AMS1117-3.3/5.0`、`XC6206`、`XC6220`、`TLV755`、`TLV75733`、`ME6211`、`ME6214`、`SC662K`、`RT9193`、`AP2210`、`L78L12`、`REF2033`、`TPS2553`、`TPS22919`、`LM66200`、`TPS3700` | `VIN` 上下限、压差欠压、热耗散（`RθJA`、`ΔV`）、最小 `Cin`/`Cout`、`EN`/`CE` 悬空、负载开关与 ORing 防护 |
| **DC-DC 电源、充电与 BMS（21）** | `TP4056`、`BQ25622`、`BQ25185`、`IP5306`、`IP5355`、`XB8886`、`SCT2650`、`TPS5450`、`TPS54302`、`TPS62825-DMQ/FIXED`、`TPS62867-RQY`、`TLV62569`、`AP6320X`、`MP1584`、`MP9943`、`SY8089`、`LM2596`、`MT3608`、`TPS61165`、`TPS63900` | `PROG`/`ILIM`/`TS`/`EN`/`FB`/`VOS` 悬空或错网、`REGN` 禁外拖、PowerPAD `EP→GND`、Buck 二极管极性、自举电容与反馈分压包络 |
| **USB / CAN / RS-232/485 / ESD（15）** | `CH340`、`CH343`、`CH224K`、`CP2102N`、`FT232R`、`SL2.1A`、`TUSB320`、`MAX3232`、`TJA1050`、`TJA1051`/`TJA1051-3`、`SN65HVD230`、`SP3485`、`USBLC6`、`RCLAMP0854P` | 3.3V/5V 离散档位、双电源 `VIO`、`CH340.V3` 与 `SL2.1A.VDD33/18` 退耦、CAN/RS485 端接与轨压、ESD 摆放顺序 |
| **电机 / 栅极驱动与功率 MOS（6）** | `DRV8833`、`TB6612FNG`、`FD6288`、`AO3400A`、`IRLZ44N`、`IRF540N` | 栅极驱动 `Vgs` 裕量、体二极管方向、自举/VM 储能电容、散热焊盘接地 |
| **传感器 / ADC / 电流 / OSD / 存储 / 定时（17）** | `MPU-6500`、`ICM-42688-P`、`BMP280`、`DPS310`、`IST8310`、`INA219`、`INA226`、`INA228`、`INA139`、`ADS101x`、`ADS111x`、`AT7456E`、`MAX7456`、`W25Q`、`RS128M32-LPDDR3`、`NE555`、`TLC555` | `REGOUT` 退耦与禁外拖、3.3V/3.45V 严格供电、开尔文检测、I²C `ADDR`/`A0`/`A1` 绑带、LPDDR3 `VREFCA`/`VREFDQ`、`NE555.RESET` 悬空检查 |
| **数字逻辑（3）** | `SN74LS04`、`SN74HCT04`、`CD4001B` | [直流噪声裕量、适用工况与 I²C 示例](docs/INTERFACE_RULES.md) |

### 板型策略与受控一档安全修复闭环

内置 5 套板型预设（`mcu-mainboard`、`sensor-breakout`、`power-industrial`、`compact-fc`、`hand-solder-proto`）。致命烧板规则禁止全局关闭；定点 `waivers` 必须写明 `reason` 并绑定 `(findingKey, evidenceHash)` 在报告中强制公示。

针对确定性原理图修补，OhmWatch 强制执行**不破线的一档受控修复闭环**（经嘉立创官方 `SCH_Source*` CLI 与 `waitForPersistReady` 落盘屏障）。旧版无审批 `ohmwatch fix` 与 MCP `ohmwatch_fix` 已永久禁用（`MIGRATION_REQUIRED`）。

```bash
# 1. 生成冻结的确定性修复计划（自动嗅探 0402/0603/0805 封装与立创基础库 C 号）
node src/index.ts plan --project ./examples/case2-mcu-board [--kinds assign_designator,attach_pin_passive] [--pkg 0603]

# 2. 真实终端人工确认（单次有效 HMAC 原子锁；禁止 -y 绕过；绝不暴露给 MCP）
node src/index.ts approve --plan <PLAN_ID>

# 3. 仅在隔离副本内执行（源工程前后 SHA-256 校验零改动），可选导出修复后 .epro2 与高清 PNG
node src/index.ts apply --plan <PLAN_ID> --export-epro2 --export-png

# 4. 独立二次复扫，强制核验非目标引脚 100% 不变且 0 新增回归
node src/index.ts verify --run <RUN_ID>
```

> 仅允许 4 类一档安全操作：`assign_designator`、`ground_exposed_pad`、`attach_pin_passive`（`STM32 BOOT0` 10 kΩ、`CH340(5V) V3` 100 nF、`Type-C CC1/CC2` 5.1 kΩ）与 `add_i2c_pullup`（单合法轨 `≤ 5.5 V`，`4.7 kΩ`/`2.2 kΩ`）。永不自动改动既有 PCB（同步输出 `pcbSyncRequired` 提示）。

---

## 实测评测与多模型验证

### 自动化与独立板卡验证总览

| 验证维度 | 范围与实测结果 | 详细证据 |
|---|---|---|
| **离线自动化回归（`v1.3.0`）** | **`1,646` 通过**、`0` 失败、`5` 项可选 PDN 测试跳过（缺可选 `scipy`/`shapely`）——已在 GitHub Actions **Ubuntu &amp; Windows × Node 22 &amp; Node 24** 全矩阵通过，核心与 UI `typecheck`、前端/服务端构建、PR 门禁（`9/9`）与 Rust `cargo check --locked` 全绿；不含真机 EDA 集成（`npm run test:integration`） | `npm test` (`node --test tests/*.test.ts`) |
| **真机无头 EDA 集成** | `npm run test:integration` 通过（`case1`–`case3` 扫描 + `case2` 受控修复幂等闭环，源工程 SHA-256 零改动） | [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json) |
| **Batch 2 盲测与 5 模型双引擎横评（`v1.1.0`）** | **6 块未见开源板**（`ext-07..09` Dev `10 TP / 0 FP = 100.0%`；`ext-10..12` 一次性 Holdout `24 TP / 8 FP = 75.0%`）；`deepseek-v4.1-flash` 达 **`88.9%` (`8/9`) 精确率**与 **5 项真实盲区命中**；`qwen3.8-flash` **`3/3` 全板完成**；`qwen3.8-max` 在 `ext-10` 交叉复核捕获 **`7/8` 误报** | [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) |
| **独立真实开源工程评测** | **18 块独立开源工程**（6 块 `dev_validation` + 12 块未见 `blind_test`，含 4 套真实 Gerber ZIP）+ **5 组完整（+1 组部分）公开 issue/errata 修复前后对照**；**32 条独立确认真实缺陷**（已核验子集 `29 TP / 3 FN / 0 FP`，召回率 90.6%；未逐条核验告警严格归为 `unconfirmed alerts`） | [`docs/BENCHMARK.md`](docs/BENCHMARK.md) · [`docs/BLIND_BENCHMARK_PROTOCOL.md`](docs/BLIND_BENCHMARK_PROTOCOL.md) |
| **受控双引擎 AI 压测** | `ext-02-usbhub`（干净基线：4 条 AI 假设被确定性核验器 100% 拦截，`0` 误报泄漏）、`ext-01-mppt-charger`（独立发现 `U6 ILIM OPEN` 升为 `SUPPORTED_RISK`）、`esp32-h2-zigbee.epro2`（61 器件，`18,669` tokens，`$0.0114`，`35.0 s`） | [`docs/RELEASE_ACCEPTANCE.md`](docs/RELEASE_ACCEPTANCE.md) |

### 2026-12-26 多平台顶级模型原生流式协议复测

电容 v2 与公开 [MiniDev Rev1 原理图](showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2) 通过同一受控网关实测。Direct 为阿里云百炼直连，Relay 为受信 HTTPS 中转；型号为请求 ID，不代表上游身份认证。若在支持推理档位的 Gemini 流式探测中遇到输出预算收紧，显式设置 `OHMWATCH_LLM_REASONING_EFFORT=low`（可见与思考 token 共享输出上限）。

| 线路 | 请求型号 | 协议 | 推理设置 | 电容 | 整板 · 有效响应/请求 | 独立命中 |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | Anthropic Messages SSE | budget 2048 | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `claude-fable-5-1` | Anthropic Messages SSE | budget 2048 | UNKNOWN | UNKNOWN 3/3 | — |
| Relay | `gemini-4-neon` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `gemini-4-carbon` | Gemini GenerateContent SSE | medium | PASS | UNKNOWN 0/1 | — |
| Relay | `gemini-4-helium` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `gpt-6.3-astra` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **2/4** · LED1, U1 |
| Relay | `gpt-6.2-sol` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **1/4** · U1 |
| Relay | `deepseek-v4.1-flash-1214` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `minimax-m4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **2/4** · U1, U2 |
| Relay | `glm-5.4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Direct (DashScope) | `glm-5.4` | OpenAI Chat SSE | default | UNKNOWN | UNKNOWN — | — |
| Relay | `grok-4.6` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **1/4** · LED1 |
| Relay | `kimi-k3.2-flash` | OpenAI Chat SSE | default | PASS | PASS 2/2 | **2/4** · LED1, U2 |
| Direct (DashScope) | `qwen4-max` | OpenAI Chat SSE | thinking_budget 2048 | PASS | UNKNOWN 3/3 | — |

> **身份与计分说明：** 请求 `claude-fable-5-1` 时全部回显 `claude-opus-5-5`，因此不计 Fable 成绩；百炼直连 GLM 电容响应未过结构校验未进入板测；Carbon 超时且未记录 HTTP 524；Qwen 三轮结构均有效但整板未完成。仅统计独立阶段有证据支持的 `LED1`、`U1`、`U2`、`U3` 命中，交叉复核不加分。单板结果不能推断通用排名或量产可靠性（`guaranteesFabricationSuccess: false`）。详见 [docs/MODEL_COMPATIBILITY.md#native-streaming-retest](docs/MODEL_COMPATIBILITY.md#native-streaming-retest)。

<details>
<summary><b>📋 参赛目标验收表（G1–G5）与内置可运行测试案例（案例 1–3）</b></summary>

#### 立项目标验收表（`#嘉立创EDA AI生态热身赛` · 逐项详表见 [docs/ACCEPTANCE_CHECKLIST.md](docs/ACCEPTANCE_CHECKLIST.md)）

| 编号 | 立项目标 | 达成状态 | 验证入口 / 证据 |
|:---:|---|:---:|---|
| **G1** | CLI 与 `.eprj3` 连通（自动探测 `lceda-pro` V4.1.70+，读取网表/BOM/DRC） | **已达成 (100%)** | `npm run doctor`、`npm run test:integration` |
| **G2** | 电气安全与 DFM 引擎（≥10 类高危规则 + 跨手册 AI 语义审查） | **已达成 (100% · 四阶段 / 95 款芯片 / 22 MCP 工具)** | `npm run build --prefix ui && npm test` |
| **G3** | CLI 自动修复与复验闭环（≥3 类典型缺陷） | **已达成 (100% · 4 类一档安全操作 `plan→approve→apply→verify`)** | [`evidence/stage-f/case2-approved-fix-verify.json`](evidence/stage-f/case2-approved-fix-verify.json) |
| **G4** | ≥3 个可运行 `.eprj3` 案例（高危暗雷检出率 ≥90%） | **已达成 (100% · 案例 1–3 预期暗雷 18/18 全命中)** | `npm run scan:case1` / `scan:case2` / `scan:case3` |
| **G5** | 多模型横向兼容性（同版本同样例 ≥3 家主流厂商） | **已补齐 14 组原生流式多平台复测 + 5 模型双引擎盲测**；旧版 `case1–3` 网关按原口径保留 `1/3`（`qwen-plus`） | [`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md) · [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) |

#### 内置可运行测试案例（隔离副本只读运行，源工程零改动）

| 测试案例 | 运行命令 | 预期确定性检出结果 |
|---|---|---|
| **案例 1：555 + TP4056 充电板**（`examples/case1-555-charger`） | `npm run scan:case1` | **7 项缺陷（`1C / 5H / 1M`）**：`ELEC-IC-UNCONNECTED-POWER`（`U2.EP`）、`ELEC-POWER-VOLTAGE-RANGE`（`U1 3V3<4.5V`）、`PROTO-USBC-CC-PULLDOWN`、`ELEC-LED-CURRENT-LIMIT`、`ELEC-ISOLATED-COMPONENT`（`R1`）、`DS-TP4056-PROG-OPEN`、`DS-NE555-RESET-FLOAT` |
| **案例 2：STM32 + CH340 + EEPROM 核心板**（`examples/case2-mcu-board`） | `npm run scan:case2` | **7 项缺陷（`2C / 2H / 3M`）**：`ELEC-POWER-VOLTAGE-RANGE`（`U1 VDDA=5V`）、`ELEC-CROSS-VOLTAGE-DOMAIN`（`UART_5V_TX`）、`DS-STM32-BOOT0-FLOAT`、`DS-CH340-V3-DECOUPLE`、`PROTO-I2C-MISSING-PULLUP`（×2）、`DFM-UNANNOTATED-DESIGNATOR`（`?`）；一档受控修复安全处理 3 项，复扫 `verify=PASS` 且 `2ndPlanOps=0` |
| **案例 3：AMS1117 电源板 + 真实 PCB DRC**（`examples/case3-buck-power`） | `npm run scan:case3` | **5 项缺陷（`2C / 1H / 1M / 1L`）**：`DERATE-CAP-VOLTAGE`（`C1 10V<12V`）、`ELEC-POWER-RAIL-SHORT-RESISTOR`（`R1 1.5mΩ`）、`DFM-PCB-DRC-VIOLATION`（6 项原生 PCB DRC）、`DS-LDO-THERMAL-DISSIPATION`（`ΔV=8.7V`）、`DFM-JLCPCB-SMT-EXTENDED` |

</details>

---

## 下载与版本发布

**最新正式发布：** **[`v1.3.0`](https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0)**

| 安装包类型（`v1.3.0` 最新发布） | 格式 | 下载入口 |
|---|---|---|
| **Windows x64 MSI 安装包（推荐）** | `.msi` | [`OhmWatch_1.3.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch_1.3.0_x64_en-US.msi) |
| **Windows x64 绿色免安装便携版** | `.zip` | [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/OhmWatch-Portable.zip) |
| **校验和与发布说明** | `.txt` / `.md` | [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.3.0/SHA256SUMS.txt) · [发布说明（`v1.3.0`）](https://github.com/Austin176/ohmwatch/releases/tag/v1.3.0) |

<details>
<summary><b>历史版本归档（<code>v1.2.0</code> / <code>v1.1.0</code> / <code>v1.0.0</code>）</b></summary>

- **`v1.2.0`**：[`OhmWatch_1.2.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/OhmWatch_1.2.0_x64_en-US.msi) · [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/OhmWatch-Portable.zip) · [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/SHA256SUMS.txt) · [发布说明](https://github.com/Austin176/ohmwatch/releases/tag/v1.2.0)
- **`v1.1.0`**：[`OhmWatch_1.1.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch_1.1.0_x64_en-US.msi) · [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch-Portable.zip) · [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/SHA256SUMS.txt) · [发布说明](https://github.com/Austin176/ohmwatch/releases/tag/v1.1.0)
- **`v1.0.0`**：[`releases/v1.0.0` 归档](https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0)

</details>

---

## 安全、隐私与能力边界

- **默认 100% 本地离线：** 常规扫描绝不上传原理图、PCB 或手册；受控联网检索默认关闭（仅显式传入 `--enable-web-search` 时启用）。公开手册下载逐跳校验公网 IPv4、固定 DNS 并限制重定向、超时与体积（[`docs/RELIABILITY_REVIEW.md`](docs/RELIABILITY_REVIEW.md)）。
- **离线归档拒收与受控 AI 传输边界：** 对损坏包（`EPRO2_ZIP_DIRECTORY_MISSING`）、空证据包（`OFFLINE_NO_EVIDENCE`）、超限包（`ARCHIVE_TOO_LARGE`）与路径穿越包（`EPRO2_UNSAFE_PATH`）均不解压直接拒收。云端模型仅允许官方或显式受信 HTTPS 主机并校验 TLS；免密本地模型（`ollama`/`lmstudio`/`vllm`）锁定 `127.0.0.1` 回环端口（`11434`/`1234`/`8000`）。
- **每次启动随机 Session Token 与仅内存 Key：** 本地服务与 Tauri 桌面端每次启动生成随机 `X-OhmWatch-Token` 保护所有 `/api/*` 接口，收紧 Tauri CSP 并清除状态目录默认残留管理员 ACE；界面输入的 API Key 仅存当前内存会话，不写入 `localStorage`。
- **EDA 与审查边界：** 当前面向嘉立创 EDA 专业版（`lceda-pro` V4.1.70+）`.eprj3`/`.epro`/`.epro2`（`≤ 32 MiB`）与标准 RS-274X/Excellon Gerber ZIP，暂不支持 KiCad/Altium。静态规则与局部直流预检不能替代完整 SPICE 验证、温箱实测、上电调板或 SI/PI/EMC 认证测试。

---

## 路线图与参与贡献

| 阶段 | 重点内容 | 状态 |
|---|---|:---:|
| **已发布（`v1.3.0`）** | 离线 `ngspice 46` WASM 预检、PCB/Gerber 断路与未知 `VCC` 检查、新手通俗模式、双语离线 HTML、扫描取消与打包加固 | **已发布** |
| **已发布（`v1.2.0`）** | 95 个芯片档案、原厂 PDF 证据检索、Gerber CAM 视图与 PR 门禁模板 | **已发布** |
| **已发布（`v1.1.0`）** | 板级调查任务包、双模型交叉复核与 Session Token 加固 | **已发布** |
| **后续计划** | 远端 CI 与 Windows 代码签名、外部仓库 PR 实测与真实 API 评测 | **规划中** |
| **长期（`v2.0+`）** | 探索 KiCad 等多 EDA 适配器（以真实板卡评测达标为前提） | **探索中** |

完整路线图见 **[docs/ROADMAP.md](docs/ROADMAP.md)** · 完整版本历史见 **[CHANGELOG.md](CHANGELOG.md)**。

**欢迎实板脱敏试用反馈与贡献！** 请仅提交打码截图、脱敏报告或删去涉密信息的最小复现工程，通过 [提交 Bug 报告](.github/ISSUE_TEMPLATE/bug_report.yml) 或 [提出功能建议](.github/ISSUE_TEMPLATE/feature_request.yml) 反馈。贡献规范见 **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** · **[SECURITY.md](SECURITY.md)**。

---

## 开源协议与商业授权

自 **`v0.7.0`** 起，OhmWatch 采用 **双重授权（Dual Licensing）** 模式：

- **社区版（`AGPL-3.0-only`）：** 依据 **[GNU Affero General Public License v3.0](LICENSE)** 开源发布。商业用户在遵守 `AGPL-3.0-only` 条款（含源码披露义务）的前提下可自由使用。
- **商业授权（Commercial License）：** 如需闭源集成、专有分发或不触发 `AGPL-3.0-only` 源码披露义务的内部/托管部署，详见 **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**。
- **历史版本（`<= v0.6.1`）：** 继续适用原 **MIT License**（保留于 Git 历史与标签）。
- **相关文档：** [开源协议 (`AGPL-3.0-only`)](LICENSE) · [商业授权说明](COMMERCIAL-LICENSING.md) · [第三方声明](THIRD_PARTY_NOTICES.md) · [授权 FAQ](docs/legal/LICENSING_FAQ.md) · [CLA 草案](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
