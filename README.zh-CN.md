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
  <strong>给强 AI 装上硬件安全眼睛 · 面向嘉立创 EDA 专业版（EasyEDA Pro）的证据驱动审查引擎</strong><br />
  <em>别让打板成为你的第一次电路测试。</em>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <strong>#嘉立创EDA AI生态热身赛</strong>
</p>

<p align="center">
  <a href="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml"><img src="https://github.com/Austin176/ohmwatch/actions/workflows/ci.yml/badge.svg" alt="Offline CI" /></a>
  <a href="docs/ROADMAP.md"><img src="https://img.shields.io/badge/candidate-v1.3.0-0EA5E9?style=flat-square" alt="v1.3.0 RC" /></a>
  <img src="https://img.shields.io/badge/MCP-22%20只读工具-6366F1?style=flat-square" alt="22 个只读 MCP 工具" />
  <img src="https://img.shields.io/badge/内置芯片系列档案-95%20个-10B981?style=flat-square" alt="95 个内置芯片系列档案（当前工作树；v1.1.0 发布版：83）" />
  <img src="https://img.shields.io/badge/Windows%20x64-桌面端%20%2B%20CLI-0284C7?style=flat-square" alt="Windows x64 桌面端 + CLI" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18%20(核心零依赖)-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.18" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/授权协议-AGPL--3.0--only%20%2B%20Commercial-F59E0B?style=flat-square" alt="AGPL-3.0-only + Commercial" /></a>
</p>

<p align="center">
  <a href="#v130-核心升级亮点"><b>✨ v1.3.0 亮点</b></a> ·
  <a href="#30-秒上手选一种最适合你的用法"><b>⚡ 30 秒上手（AI / 桌面端）</b></a> ·
  <a href="#22-个-mcp-工具与-3-个内置-prompt"><b>MCP 工具表</b></a> ·
  <a href="#真实产品演示"><b>真实演示</b></a> ·
  <a href="#为什么强-ai-需要-ohmwatch"><b>为什么需要它</b></a> ·
  <a href="#下载-v120"><b>下载 v1.2.0</b></a> ·
  <a href="#95-个内置芯片系列档案与审查规则"><b>95 款芯片</b></a> ·
  <a href="#真实评测与验证记录"><b>评测数据</b></a> ·
  <a href="#受控安全修复闭环"><b>安全修复</b></a>
</p>

---

**OhmWatch** 是面向硬件工程师与 AI Agent 的独立电气安全、跨规格书、PCB 物理实现与 Gerber/CAM 联合审查武器库。它补足嘉立创原生 ERC/DRC 的盲区、拦截裸大模型的参数幻觉，让 **Antigravity / Claude Code / Codex / Cursor（Gemini 4 Neon / 6.3 Astra 等强 AI）** 直接通过标准 **MCP（22 工具 + 3 个内置 Prompt）** 完成零幻觉深审、查手册、排障与受控修复规划——同时提供开箱即用的 **Windows 离线桌面工作台**。

> **参赛说明（`#嘉立创EDA AI生态热身赛` · AI Agent 赛道）：** 逐字对齐立项指标的中文《目标验收表》（`G1–G5`）见 **[docs/ACCEPTANCE_CHECKLIST.md](docs/ACCEPTANCE_CHECKLIST.md)** · 3 个内置可运行测试案例见[内置可运行测试案例与预期结果](#内置可运行测试案例与预期结果) · 多模型实测证据见 **[Batch 2 盲测与 5 模型双引擎横评（`v1.1.0`）](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md)** 与 [docs/MODEL_COMPATIBILITY.md](docs/MODEL_COMPATIBILITY.md)。

> **工程诚实边界（`guaranteesFabricationSuccess: false`）：** OhmWatch 是打样前辅助验证工具，**不是**打样许可或安全认证机构。每个阶段（`SCH`、`PCB`、`GBR`、`SYNC`）严格区分 `PASS`、`FAIL`、`RISK`、`UNKNOWN`、`NOT_APPLICABLE` 五态，输入缺失、缺少规格书或遇到不支持的 Gerber 语法时诚实标记 `UNKNOWN`，绝不伪造绿灯。零告警也不等于板卡无故障。

---

## 当前源码的工程规则更新

[工程规则指南、出处与示例策略](docs/ENGINEERING.md)（[示例](docs/engineering.example.json)）· [硬件设计规则指南](docs/HARDWARE_DESIGN.md)（[示例](docs/ohmwatch.hardware.example.json)）· [接口兼容性规则指南](docs/INTERFACE_RULES.md)（[示例](docs/ohmwatch.i2c.example.json)）· [外部嘉立创 PR 审查 CI 模板](templates/lceda-pr/README.md)

可用 `scan --offline --project board.epro2 --json`（或 `node scripts/check-interfaces.mjs --hardware --project board.epro2 --policy docs/ohmwatch.hardware.example.json`）离线采集，在 `coverage.engineeringResults` 查看逐项证据和未执行原因。任何结果均不授予打板许可。

加上 `--sim-preflight` 可逐板运行局部直流预检。离线读取 `.epro`、`.epro2` 和 `.eprj3` 时，优先采用原理图实例的明确标称值。若与器件库默认值不同，相关仿真工况会列出两者，请对照 BOM 核实装配。电阻 `R010` 按 0.01 Ω 读取，电容 `104` 按 100 nF 读取。请给其他无明确编码的电容、电感标注单位，例如 `4.7 µF`、`10 µH`。求解收敛后整板功能仍为 `UNKNOWN`。

多板工程逐板审查，在原理图或 PCB 画布底栏切换板卡。自动修复、虚拟上电和 AI 拓扑复核需要单板工程。工作台的新豁免绑定具体告警的 `findingKey` 和 `evidenceHash`，证据变化后须重新确认。旧版无哈希豁免仅对单板上唯一匹配的告警生效。复扫将已豁免、证据变化和未证实修复的项目分别统计。

### 用自己的 AI 补充陌生器件的仿真映射

1. 在「电路仿真 → 嘉立创原理图」导入工程，选择板卡，展开「用自己的 AI 匹配模型」。此处列出原图仿真缺少映射的器件，自动分析的局部诊断覆盖另行统计。
2. 检查当前批次的料号、封装、标称值、引脚名、匿名连线和本地模型端口。确认适合分享后，复制给自己的 AI，无需在 OhmWatch 配置密钥。切换批次或重新导入后请重新复制。
3. 粘贴 JSON 并点「本地校验」。对照手册核对引脚和功能，勾选需要的映射。可选已有子电路，或只做电阻、电容、电感、恒流负载的端口等效。等效值由你按 Ω、F、H、A 填写。
4. 确认后在原图中指定参考地、激励和测点，运行仿真。映射仅适用于本次导入，原工程与审查结论不变。校验只检查模型是否存在和引脚连接，功能仍需独立验证。

## v1.3.0 核心升级亮点

**当前源码为 v1.3.0 候选版，尚未发布。** 本轮改进了扫描取消、证据定位与双语离线报告，并加强了电源和断路检查。下表列出从 [v1.2.0](https://github.com/Austin176/ohmwatch/releases/tag/v1.2.0) 延续的功能。

| 领域 | 工程师可以做什么 |
|---|---|
| 规则与档案 | 查询 95 个芯片系列档案。PCB-BOTTOM-CONNECTOR 按器件本体层识别底装直插排母，提示复核插接面。 |
| 证据与 AI | 从原厂 PDF 追溯参数，使用 Claude、Gemini、Azure 或本地模型接口复核。 |
| 持续集成 | 用 [PR 模板](templates/lceda-pr/README.md) 检查工程差异。 |
| 桌面工作台 | 对照立创 CLI 重排的两版 MiniDev 高清图，在备用拓扑中按网查看引脚。 |
| [USB-C 练习板](showcase/usb-diff-sync-lab/) | 对比 Rev1 的 6 条发现与 Rev2 的 0 条发现。高速回流仍为 UNKNOWN。 |

---

## 30 秒上手：选一种最适合你的用法

在源码仓库根目录运行首检（Node.js ≥ 22.18）。离线模式不运行嘉立创原生 DRC，未执行的检查仍需在 EDA 中核实。

```sh
node src/index.ts scan --offline --project examples/case1-555-charger --json
```

| 你是谁 | 推荐用法 | 耗时 |
|---|---|---|
| **🤖 会用 AI 的开发者 / 极客**（Antigravity / Claude Code / Codex / Cursor） | **接上 MCP + `SKILL.md`，直接用一句话让强 AI 审板、排障、补手册** | `~10 秒` |
| **🖥️ 硬件工程师**（零命令行 / 离线使用） | **下载 Windows MSI 或绿色便携版，拖入 `.epro2` / `.eprj3` / Gerber 开扫** | `~30 秒` |
| **⚙️ CI / 自动化开发者** | **CLI 一行命令或接入 `templates/lceda-pr/` PR 门禁模板出 JSON / Markdown 报告** | `~10 秒` |

### 方式 1（推荐）：用强 AI 一句话审板（MCP + Skill）

无需在工具里重复造低配 Agent 轮子——**把 OhmWatch 当作强 AI 的硬件外挂**：强 AI 负责复杂推理、读原厂 PDF 与多模态看图，OhmWatch 负责零改动采集、确定性物理检查、精确拓扑/数学计算与反证测谎。

```mermaid
flowchart LR
  User["用户 (一句话指令)"] --> AI["强 AI (Neon / 6.3 Astra / Claude / Codex)"]
  AI <-->|"MCP (22 只读/规划工具 + 3 Prompt)"| Engine["OhmWatch 确定性引擎 (SCH / PCB / GBR / SYNC)"]
  Engine --> Verify["反证测谎仪 (拓扑 + 手册参数 + 去重)"]
  Verify --> EDA["嘉立创 EDA 实时高亮定位 + 人工审批隔离修复"]
```

**第 0 步：把这句话直接发给你的 AI，自动完成安装与接入（零手动配置）**：

```text
帮我把 https://github.com/Austin176/ohmwatch 克隆到本地，确认 Node.js >= 22.18 后执行 npm ci 与 npm run doctor，再运行 node src/index.ts mcp --print-config 把 OhmWatch 注册为你当前的 MCP 服务，并加载仓库根目录的 SKILL.md；配置完成后用 ohmwatch_doctor 验证连通性。
```

**第 1 步（手动配置备选）：打印并粘贴 MCP 配置**（支持 Antigravity / Claude Code / Codex / Cursor）：

```bash
node src/index.ts mcp --print-config
```

输出即贴即用的 JSON（也可在桌面工作台首页一键点击 **「复制 MCP 配置」**）：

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

**第 2 步：直接对你的 AI 说任意一句话**（建议同时加载 [SKILL.md](SKILL.md) 自动解锁 6 步专家审图 SOP）：

| 场景 | 直接复制发给你的强 AI |
|---|---|
| **全流程审板** | `用 OhmWatch 以只读模式审查 ./my_board.epro2（不要改源工程）。补查未收录芯片的真实原厂 PDF，所有新发现必须过 ohmwatch_verify_candidates 测谎仪，最后帮我在嘉立创里高亮最严重的问题。` |
| **上电排障 / Bring-up** | `我的板子 ./my_board.epro2 上电后 3V3 拉低到 1.8V 且 U2 发烫，用 OhmWatch 查电源树、子电路和热耗散，告诉我下一针万用表/示波器最该测哪。` |
| **画板前约束简报** | `我要画一块 4 层 STM32F103 + CH340C + AMS1117-3.3 主控板（带 Type-C 和 I2C），先用 ohmwatch_design_brief 生成设计前硬件避坑清单。` |

### 方式 2：Windows 桌面工作台（零配置 / 100% 离线）

1. **下载与 SHA-256 校验**：前往 [GitHub Releases (`v1.2.0`)](https://github.com/Austin176/ohmwatch/releases/tag/v1.2.0) 下载推荐的 **[`OhmWatch_1.2.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/OhmWatch_1.2.0_x64_en-US.msi)** 或绿色版 [`OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/OhmWatch-Portable.zip)，并同时下载 [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.2.0/SHA256SUMS.txt)。内置运行时，**无需 Node.js、无需 API Key**。运行前可在 PowerShell 核对安装包完整性：
   ```powershell
   Get-FileHash .\OhmWatch_1.2.0_x64_en-US.msi -Algorithm SHA256
   # 将输出哈希与 v1.2.0 Release 页面的 SHA256SUMS.txt 逐字比对
   ```
   > **未签名社区版本提示（`signed=false`）：** 若下载的是未签名社区版，Windows 首次运行可能弹出 SmartScreen「Windows 已保护你的电脑」。核对 `SHA256SUMS.txt` 一致后点击 **「更多信息」→「仍要运行」** 即可；开发者亦可直接源码执行 `npm ci && npm run ui` 零弹窗启动（详见 [Windows 代码签名与杀毒误报治理指南](docs/WINDOWS_CODE_SIGNING_AND_AV.md)）。
2. **开扫**：点击内置示例板、拖入 `.epro2` / `.eprj3` 工程，或拖入制造 Gerber `.zip`（不装嘉立创 EDA 也能离线解析；本机装有 `lceda-pro` V4.1.70+ 时自动解锁实时高亮定位与原生 DRC 增强）。
3. **定位、导出线索或启动双模型复核**：点击器件位号在实时 `lceda-pro` 会话中高亮缩放定位（`POST /api/locate`）；点击 **「复制板级引导提示词」** 或 **「发给强 AI (MCP)」** 一键复制分压/未收录 IC 线索与 `scanId` 指令；也可在工作台启用受控双模型交叉复核（独立 `crossReviewModel` + 默认关闭的联网检索开关）并在卡片查看旁注核验与工具调用证据。

### 方式 3：源码 / CLI / Gerber / PR 门禁（Node.js ≥ 22.18.0）

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm ci
npm ci --prefix ui

# 环境检查、构建前端与运行离线单元测试（无需安装 EDA）
npm run doctor
npm run build --prefix ui
npm test
npm run typecheck

# 扫描内置 .eprj3 示例工程（零改动隔离副本运行）
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 扫描你自己的工程 / Gerber ZIP / 全流程联合审查
node src/index.ts scan --project ./my_board.epro2 --out-md report.md --out report.json
node src/index.ts scan --gerber ./gerbers.zip --fab jlcpcb-fr4 --out-md gbr-report.md
node src/index.ts scan --project ./my_board.epro2 --gerber ./gerbers.zip --stage ALL --fab jlcpcb-fr4 --out-md full-report.md

# v1.1.0+：生成板级 AI 引导提示词包 / 指定独立交叉复核模型（可选 --enable-web-search）
# 当前工作树模型网关另支持 OHMWATCH_LLM_PROVIDER=anthropic|gemini|azure|ollama|lmstudio|vllm
node src/index.ts scan --project ./my_board.epro2 --ai-brief --out-md report.md
node src/index.ts scan --project ./my_board.epro2 --mode deep --ai --cross-review-model qwen3.8-max

# 当前工作树外部嘉立创 PR 审查门禁（GitHub Actions 接入详见 templates/lceda-pr/README.md）
node templates/lceda-pr/ohmwatch-gate.mts --report report.json

# 设计前避坑简报 / 板型策略 / 未收录芯片缺口
node src/index.ts brief --chips STM32F103C8T6,CH340C,AMS1117-3.3 --preset mcu-mainboard --interfaces usb-c,i2c --layers 4
node src/index.ts policy init --project ./my_board.epro2 --out ./ohmwatch.policy.json
node src/index.ts datasheet gaps --project ./my_board.epro2
```

### 实板试用与脱敏反馈指引（外部硬件工程师）

正在用自己的真实板卡试用 OhmWatch？非常欢迎提交早期试用 Bug、误报边界案例与体验建议——**全程无需提交涉密原理图或完整量产工程**：

- **保护设计机密**：常规扫描 100% 本地离线运行，绝不上传板卡文件。反馈时**只提交脱敏摘录**（例如打码截图、脱敏后的 `--out-md` / `--out` JSON 片段，或删去敏感标题、客户信息与无关子电路的最小复现 `.epro2` / `.eprj3`）。
- **附带这 4 项信息可帮我们最快定位**：
  1. **版本与运行环境**：安装包版本或源码提交号（如 `v1.1.0` MSI/便携版或 `git rev-parse --short HEAD`）、操作系统，以及是纯离线扫描还是搭配本机 `lceda-pro`（附版本号）。
  2. **板卡与审查阶段**：板卡类型（MCU / 电源 / 混合信号）、层数、输入格式（`.epro2` / `.eprj3` / Gerber `.zip`）及涉及阶段（`SCH` / `PCB` / `GBR` / `SYNC`）。
  3. **预期结果 vs 实际结果**：规则 ID（如 `ELEC-...` / `DS-...`）、属于误报 / 漏报真实缺陷 / 安装或界面问题，并附脱敏报告片段。
  4. **芯片手册出处（如涉及 IC 规则）**：完整芯片料号（MPN）及原厂官方 PDF 链接/版本，确保所有规则修订都锚定真实手册。
- **反馈提交入口**：优先通过 [GitHub Bug 报告](.github/ISSUE_TEMPLATE/bug_report.yml) 提交脱敏记录。

### 内置可运行测试案例与预期结果

仓库内置 3 套可直接运行的嘉立创 `.eprj3` 工程，全部在隔离副本中只读执行（源工程前后 SHA-256 100% 零改动，真机集成记录见 [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json)）：

| 测试案例 | 运行命令 | 预期确定性检出结果 | 预期 AI 语义复核结果（阿里云百炼 `qwen-plus`, `v1.0.0` 实测） |
|---|---|---|---|
| **案例 1：555 + TP4056 充电板**（`examples/case1-555-charger`，5 器件 / 3 网络） | `npm run scan:case1` | **7 项缺陷（`1C / 5H / 1M`）**：`ELEC-IC-UNCONNECTED-POWER`（`U2.EP` 悬空）、`ELEC-POWER-VOLTAGE-RANGE`（`U1 3V3<4.5V`）、`PROTO-USBC-CC-PULLDOWN`、`ELEC-LED-CURRENT-LIMIT`、`ELEC-ISOLATED-COMPONENT`（`R1`）、`DS-TP4056-PROG-OPEN`、`DS-NE555-RESET-FLOAT` | `llm review --enable-ai-review`：`raw=3 → accepted=3`（`L3/REVIEW_REQUIRED`：`NE555` 定时脚悬空、`TP4056 BAT` 未接、`VBUS` 缺 TVS 过压防护） |
| **案例 2：STM32 + CH340 + EEPROM 核心板**（`examples/case2-mcu-board`，4 器件 / 6 网络） | `npm run scan:case2` | **7 项缺陷（`2C / 2H / 3M`）**：`ELEC-POWER-VOLTAGE-RANGE`（`U1 VDDA=5V`）、`ELEC-CROSS-VOLTAGE-DOMAIN`（`UART_5V_TX`）、`DS-STM32-BOOT0-FLOAT`、`DS-CH340-V3-DECOUPLE`、`PROTO-I2C-MISSING-PULLUP`（×2）、`DFM-UNANNOTATED-DESIGNATOR`（`?`）；**一档受控修复闭环**安全修复 3 项（`?→C2`、`U2.V3`、`U1.BOOT0`），复扫 `verify=PASS` 且二次规划 `2ndPlanOps=0` | `llm review --enable-ai-review`：`raw=3 → accepted=1`（`Evidence Validator` 自动拦截 `droppedHallucination=1` 与 `droppedDuplicate=1`，保留 `STM32 VDDA` 缺 `100nF` 就近退耦） |
| **案例 3：AMS1117 电源板 + 真实 PCB DRC**（`examples/case3-buck-power`，4 器件 / 3 网络） | `npm run scan:case3` | **5 项缺陷（`2C / 1H / 1M / 1L`）**：`DERATE-CAP-VOLTAGE`（`C1 10V<12V`）、`ELEC-POWER-RAIL-SHORT-RESISTOR`（`R1 1.5mΩ` 跨接 `3V3-GND`）、`DFM-PCB-DRC-VIOLATION`（6 项原生 PCB DRC 违规）、`DS-LDO-THERMAL-DISSIPATION`（`ΔV=8.7V`）、`DFM-JLCPCB-SMT-EXTENDED` | `llm review --enable-ai-review`：`raw=2 → accepted=1`（自动去重 `droppedDuplicate=1`，保留 `AMS1117` 输出端高频陶瓷退耦补充） |

完整多厂商模型实测见 **[`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md)** · 逐项《目标验收表》（`G1–G5`）见 **[`docs/ACCEPTANCE_CHECKLIST.md`](docs/ACCEPTANCE_CHECKLIST.md)**。

### 目标验收表总览（`G1–G5`）

| 编号 | 立项目标 | `v1.1.0` 达成状态 | 验证入口 / 证据 |
|:---:|---|:---:|---|
| **G1** | CLI 与 `.eprj3` 连通（自动探测 `lceda-pro` V4.1.70+，读取网表/BOM/DRC） | **已达成 (100%)** | `npm run doctor`、`npm run test:integration` |
| **G2** | 电气安全与 DFM 引擎（≥10 类高危规则 + 跨手册 AI 语义审查） | **已达成 (100% · 四阶段 / 83 款芯片 / 18 MCP 工具 / 698 项测试)** | `npm run build --prefix ui && npm test` |
| **G3** | CLI 自动修复与复验闭环（≥3 类典型缺陷） | **已达成 (100% · 4 类一档安全操作 `plan→approve→apply→verify`)** | [`evidence/stage-f/case2-approved-fix-verify.json`](evidence/stage-f/case2-approved-fix-verify.json) |
| **G4** | ≥3 个可运行 `.eprj3` 案例（高危暗雷检出率 ≥90%） | **已达成 (100% · 案例 1–3 预期暗雷 18/18 全命中)** | `npm run scan:case1` / `scan:case2` / `scan:case3` |
| **G5** | 多模型横向兼容性（同版本同样例 ≥3 家主流厂商） | **已补充三系列 5 模型双引擎盲测（Qwen / DeepSeek / GLM）**；`case1–3` 独立网关按原口径保留 `1/3`（`qwen-plus`） | [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) · [`docs/MODEL_COMPATIBILITY.md`](docs/MODEL_COMPATIBILITY.md) |

---

## 22 个 MCP 工具与 3 个内置 Prompt

标准 stdio 服务（`npm run mcp`）严格保持**只读 / 仅规划**，永久排除 `approve`、`apply`、`fix` 与任意 `shell`：

| 分类 | 工具名 | 核心能力 |
|---|---|---|
| **扫描与避坑简报** | `ohmwatch_doctor` · `ohmwatch_scan` · `ohmwatch_investigation_brief` · `ohmwatch_explain` · `ohmwatch_design_brief` | 检测 `lceda-pro`；跑 `SCH/PCB/GBR/SYNC` 全流程审查并返回 `coverage` 与 `uncoveredIcs`；输出板级分压/未收录 IC/异常连接调查线索；生成画板前约束简报 |
| **电路与数学调查** | `ohmwatch_query_circuit` · `ohmwatch_compute_math` | 零复扫查询总览/器件/网络/电源树/N-hop 子电路/PCB 几何/Gerber/身份/LCSC；精确计算分压、Buck 反馈、LDO 热耗散、MOS 损耗、I2C 上拉、LED 限流与电容降额 |
| **手册与策略闭环** | `ohmwatch_datasheet_gaps` · `ohmwatch_validate_datasheet_draft` · `ohmwatch_policy_tool` | 找出内置 95 个系列档案（`v1.1.0` 发布版为 83 个）之外的未覆盖 IC；校验 AI 读官方 PDF 编译的 JSON 草案（真实引脚干跑 + `strictQuotes`）；推荐与校验板型策略及 `unknownRailNets` |
| **客观证据测谎仪** | `ohmwatch_verify_candidates` · `ohmwatch_validate_findings` | 用真实网表、PCB 几何、Gerber 层、手册参数与 Prompt Injection 拦截器对 AI 候选逐条分级（`VERIFIED` / `SUPPORTED_RISK` / `HYPOTHESIS` / `REJECTED`） |
| **定位、视觉与安全规划** | `ohmwatch_locate` · `ohmwatch_export_visual` · `ohmwatch_plan_fix` · `ohmwatch_get_plan` · `ohmwatch_verify` · `ohmwatch_report` | 嘉立创 EDA 实时高亮定位；隔离只读导出原理图高清 PNG 供多模态审图；生成冻结一档 `FixPlan` 与查询复验报告 |
| **版本对比** | `ohmwatch_diff_revisions` | 对比两个工程或报告的器件、网络、PCB 几何和审查发现。 |
| **BOM 降本** | `ohmwatch_bom_costdown` | 筛查基础库无源替代候选，不提供实时价格或库存。 |
| **变更预览** | `ohmwatch_whatif_preview` | 在内存中预览无源器件改值、额定电压或不装配（DNP）的影响。 |
| **上电计划** | `ohmwatch_bringup_plan` | 按电源拓扑生成分阶段上电清单并推荐测点。 |

**内置 3 个 MCP Prompt 模板（`prompts/list` / `prompts/get`）**：
- `ohmwatch_audit_board`：一键触发 6 步只读专家审板 SOP
- `ohmwatch_debug_symptom`：基于真实网表与热耗散的交互式故障树排障
- `ohmwatch_compile_datasheet`：未收录芯片 PDF → 声明式约束 JSON 编译校验流程

---

## 为什么强 AI 需要 OhmWatch

> **一句话定位：** 原生 ERC/DRC 检查「线有没有连错、间距够不够」；裸大模型容易编造手册参数、漏掉真实拓扑缺陷；OhmWatch 用确定性物理引擎打底，再用反证测谎仪把强 AI 的推理能力安全释放出来。

### 四阶段证据链路（`SCH → PCB → GBR + SYNC`）

| 审查阶段 | 检查内容 | 诚实边界 |
|---|---|---|
| **SCH**（原理图电气与跨规格书） | 工作电压与 AbsMax 区分、跨电压域直连、倒灌路径、MOSFET 体二极管方向与 Vgs 驱动、DC-DC 电感/反馈分压/自举包络、隔离地短接、三极管发射极悬空、电阻稳态功耗、电容差分耐压降额、USB-C/I2C/UART/CAN 协议、**95 款内置芯片规格**（`v1.1.0` 发布版为 83 款）+ 受控动态规格书验证 | 未标明数值的电源网络（如 `VDD`、`VBAT`）显式输出覆盖盲区提示，绝不伪装通过 |
| **PCB**（超越 DRC 的物理实现） | 聚合嘉立创原生 PCB DRC，补充封装引脚-焊盘失配、电源主干/单过孔瓶颈、退耦电容物理环路距离、USB ESD 器件摆放顺序、高速换层回流地过孔、开关节点邻近干扰、高低压爬电/电气间隙、散热过孔 | 永不自动改动既有 PCB 布局布线，物理整改保留为结构化工程建议 |
| **GBR**（Gerber / CAM 制造审查） | 零外部依赖纯 TypeScript RS-274X + Excellon DRL 引擎（内置 JLCPCB Standard FR-4 基线）：板框闭合、同网铺铜连通合并与异网间距、PTH 孔环、G85 槽孔比例、钻孔到铜间距、阻焊桥、丝印线宽与上焊盘 | 遇到负片极性（`%LPC*%`）或未展开宏表达式诚实降级为 `UNKNOWN` |
| **SYNC**（跨阶段一致性） | `SCH ↔ PCB`（器件遗漏/多出、网表与封装一致性）及 `PCB ↔ Gerber`（层数、钻孔坐标、板框尺寸，容忍原点平移与旋转） | 缺失某阶段输入时显式标记范围不足，不假定一致 |

### 对比原生 ERC/DRC 与裸大模型

| 真实板卡高频致命缺陷 | 嘉立创原生 ERC/DRC | 裸大模型（`qwen-plus` 实测） | **OhmWatch v1.1.0（+ 强 AI MCP）** |
|---|:---:|:---:|---|
| **5V CH340 ↔ 3.3V STM32 UART 跨压直连** | `PASS` | 漏报/不稳定 | **`[CRITICAL]` 精确检出**（附网络、轨压与 ΔV=1.7V） |
| **Buck 续流二极管反接**（`TPS5450 D2: A→PH, K→GND`） | `PASS` | 漏报 | **`[CRITICAL]` 上电短路前拦截** |
| **芯片内部 LDO 外拖外部 IC**（`BQ25622.REGN → XC6206`） | `PASS` | 漏报（`0/3` 且 `5 FP`） | **`[HIGH]` 跨芯片家族检出** |
| **DAC 容性过载 / 核心 VREG 误用钽电容** | `PASS` | 编造手册参数 | **`[HIGH/MED]` 精确拦截**（`1nF > 100pF`、高 ESR） |
| **LDO 输入电容不足 / 压差热耗散 / 电容降额** | `PASS` | 频繁幻觉容值/耐压 | **`[CRITICAL/HIGH/MED]` 附原厂手册章节** |
| **LED 缺限流 / I2C 缺上拉 / `BOOT0`·`V3`·`ILIM` 悬空** | `PASS` | 不稳定 | **`[HIGH/MED]` 检出 + 公式 + 一档受控修复** |
| **Gerber CAM、`SCH↔PCB↔Gerber` 同步与基础库降本** | 分散工具/人工肉眼 | 无法解析物理几何 | **本地自动联动审查**（五态诚实分级） |

---

## 真实产品演示

### 1. 双入口桌面工作台、板级引导提示词与「发给强 AI (MCP)」一键交接

<p align="center">
  <img src="docs/assets/v1.2-ui-overview-zh.png" width="49%" alt="OhmWatch 工作台首页（离线直扫 + MCP 22 工具双入口）" />
  <img src="docs/assets/v1.2-minidev-hd-zoom-dark.png" width="49%" alt="MiniDev · 4096 px · 1:1" />
</p>

- **双入口零门槛**：左侧直接拖入 `.epro2` / `.eprj3` / Gerber 离线开扫，右侧一键复制 MCP JSON 配置或开场指令，把 OhmWatch 接入 Antigravity / Claude Code / Codex / Cursor。
- **跨手册证据链 + 双模式 AI 交接**：每条缺陷附真实芯片手册章节、位号与网络；支持 **「发给强 AI (MCP)」**（带 `scanId` 与工程路径）和 `v1.1.0` 新增的 **「复制板级引导提示词」**（含分压/热耗散、未收录 IC 与异常连接线索），并支持在工作台配置独立交叉复核模型与查看旁注/工具调用证据。

### 2. ⚡ 虚拟上电与电气病理实验台（`.epcb2`/`.epro2` 真几何 + Auto-Span FLIR 热成像）

无需靠猜封装或矩形凑板框——离线解析器直接读取文件内嵌的 **`FOOTPRINT` 真实焊盘/丝印、Layer 11 真实板框（多边形/圆弧）、`PAD_NET` 网络映射与底层镜像变换**，并叠加 4 阶段物理上电时序、自上而下电源树与实时 `Ta` / `负载` What-If 热模型：

<p align="center">
  <img src="docs/assets/ui-power-on-rev1-zh.png" width="49%" alt="STM32F103 MiniDev Rev 1.0 虚拟上电实验台（8 项病理事件与热成像）" />
  <img src="docs/assets/ui-power-on-rev2-zh.png" width="49%" alt="STM32F103 MiniDev Rev 2.0 虚拟上电实验台（0 事件通电基线正常）" />
</p>

- **左图（Rev 1.0 故障态）**：`55.0 × 36.1 mm · 140 PADS` 真几何还原，`U3 (AMS1117)` FLIR 红外热斑 `48.0°C`，右侧精准列出 **8 项上电电气病理事件**（跨压直连、I2C 缺上拉、LED 缺限流、LDO 输入电容不足、`CH340.V3`/`BOOT0` 悬空）。
- **右图（Rev 2.0 修复后）**：`152 PADS` 全数对齐，**`0` 事件 · 绿灯「通电基线正常」**，13 颗健康无源件智能折叠。

![OhmWatch 真实审查与受控安全修复能力展示](docs/assets/ohmwatch-showcase-loop-zh.svg)

#### 离线备用拓扑与按网聚焦

选中 +3V3，在四个分区之间追踪全部 19 个引脚。右侧双列清单可查看 U1 的完整料号。

![离线拓扑与引脚清单](docs/assets/v1.2-fallback-topology-focus.png)

> 工作台、MiniDev 放大图与备用拓扑均来自 v1.2.0 本地实机（1440 × 900）。

### 3. 端到端实板自测闭环：STM32F103 MiniDev（`Rev 1.0 → Rev 2.0`）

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

## 下载 v1.2.0

**最新发布版为 [v1.2.0](https://github.com/Austin176/ohmwatch/releases/tag/v1.2.0)。** v1.3.0 候选版尚未发布。本地构建产物示例为 `OhmWatch_1.3.0_x64_en-US.msi`、`OhmWatch-Portable.zip` 和 `SHA256SUMS.txt`。下表保留历史版本 v1.1.0 的下载链接。

预构建的 **Windows x64** 桌面包已内置独立工作台界面、审查引擎、嵌入式 Node.js 运行时、官方离线 EasyEDA 查看器与内置示例板（**开箱即用，无需手动安装 Node.js**）：

| 安装包类型 | 格式 | 下载入口（`v1.1.0` Release） |
|---|---|---|
| **Windows MSI 安装包（推荐）** | `.msi` | [下载 `OhmWatch_1.1.0_x64_en-US.msi`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch_1.1.0_x64_en-US.msi) |
| **绿色免安装便携版** | `.zip` | [下载 `OhmWatch-Portable.zip`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/OhmWatch-Portable.zip) |
| **校验和与发布说明** | `.txt` / `.md` | [`SHA256SUMS.txt`](https://github.com/Austin176/ohmwatch/releases/download/v1.1.0/SHA256SUMS.txt) · [`RELEASE_NOTES.md`](https://github.com/Austin176/ohmwatch/releases/tag/v1.1.0) · [历史 `releases/v1.0.0` 归档](https://github.com/Austin176/ohmwatch/tree/releases/v1.0.0) |

- **说明**：当前社区版本暂未购置商业代码签名（`signed=false`），首次运行可能触发 Windows SmartScreen 提示——PowerShell `Get-FileHash` 校验命令与 **「更多信息」→「仍要运行」** 步骤见[方式 2：Windows 桌面工作台](#方式-2windows-桌面工作台零配置--100-离线)，开发者亦可直接源码执行 `npm ci && npm run ui` 零弹窗启动（详见 [Windows 代码签名与杀毒误报治理指南](docs/WINDOWS_CODE_SIGNING_AND_AV.md)）。`.epro` / `.epro2` / `.eprj3` / Gerber 均支持离线直扫，本机装有嘉立创 EDA 专业版（`lceda-pro` V4.1.70+）时支持官方实时网表与 DRC 增强。

---

## 95 个内置芯片系列档案与审查规则

[接口兼容性检查](docs/INTERFACE_RULES.md)包含离线运行命令、手册出处和[示例策略](docs/ohmwatch.i2c.example.json)。当前未发布源码树较已发布的 `v1.1.0` 构建新增 **12 份档案**（**95** vs. **83**）。

[硬件设计检查与读书笔记](docs/HARDWARE_DESIGN.md)包含运放偏置、去耦回流、电源阶跃、MOS 栅极电荷与 PCB 传播延时的原理、适用范围及[工况示例](docs/ohmwatch.hardware.example.json)。

当前[工程规则目录](src/analyzer/engineering/catalog.ts)有 25 条规则，另有 95 份内置芯片系列档案。电源检查区分输入电压范围和 LDO 压差。Gerber 文件截断或为空时，不能据此判定同步通过。

> **95 份内置档案**（当前未发布工作树；已发布的 `v1.1.0` 构建为 **83 份**）按芯片家族正则（`partNumberRegex`）匹配型号和封装变体。`node src/index.ts knowledge audit-builtin` 检查引用、验证状态和已登记的文档哈希，不会重新下载或校验 PDF 原文。**通用电气规则**（USB-C/I2C/UART/CAN/RS-485/自举电容/隔离地短接/三极管发射极悬空/电容降额/电阻短路等）、**PCB 物理审查**、**Gerber/CAM**、`SCH↔PCB↔Gerber` 同步与真几何解析对**任意嘉立创专业版工程**均开箱可用；系列外芯片可通过 `--mode dynamic` / `--local-pdf` 或强 AI 读取原厂 PDF 动态扩展。

### 内置芯片系列档案（[`src/datasheet/builtinProfiles.ts`](src/datasheet/builtinProfiles.ts) — 当前工作树共 95 份）

| 器件分类 | 已收录内置芯片 | 核心规格书约束 |
|---|---|---|
| **MCU / 无线 SoC / DSP（16）** | `STM32F1/F4/G0/H7/WLE5`、`CH32V203`、`ESP32-S3/C3/P4/WROOM`、`ESP8266`、`RP2040`、`TMS320F280039C`、`ATtiny1616`、`ATmega328P`、`K230-SOC` | 工作/极限电压、`BOOT0`/`EN`/`CHIP_PU`/`RUN` 配置脚、`VCAP`/`VDD`/`VREG` 低 ESR 陶瓷电容、DAC 最大容性负载、QFN `EP→GND`、`K230` USB VBUS 30 kΩ 检测 |
| **LDO / 基准源 / 电源开关（17）** | `AMS1117-3.3/5.0`、`XC6206`、`XC6220`、`TLV755`、`TLV75733`、`ME6211`、`ME6214`、`SC662K`、`RT9193`、`AP2210`、`L78L12`、`REF2033`、`TPS2553`、`TPS22919`、`LM66200`、`TPS3700` | `VIN` 上下限、压差欠压、热耗散估算（`RθJA`、ΔV）、最小 `Cin`/`Cout`、`EN`/`CE` 悬空、负载开关与 ORing 防护 |
| **DC-DC 电源、充电与电池保护（21）** | `TP4056`、`BQ25622`、`BQ25185`、`IP5306`、`IP5355`、`XB8886`、`SCT2650`、`TPS5450`、`TPS54302`、`TPS62825-DMQ`、`TPS62825-FIXED`、`TPS62867-RQY`、`TLV62569`、`AP6320X`、`MP1584`、`MP9943`、`SY8089`、`LM2596`、`MT3608`、`TPS61165`、`TPS63900` | `PROG`/`ILIM`/`TS`/`EN`/`FB`/`VOS` 悬空或错网、`REGN` 禁止外拖、PowerPAD `EP→GND`、Buck 二极管极性、自举电容与反馈分压包络 |
| **USB / CAN / RS-232/485 / ESD（15）** | `CH340`、`CH343`、`CH224K`、`CP2102N`、`FT232R`、`SL2.1A`、`TUSB320`、`MAX3232`、`TJA1050`、`TJA1051`/`TJA1051-3`、`SN65HVD230`、`SP3485`、`USBLC6`、`RCLAMP0854P` | 3.3V/5V 离散档位、双电源 `VIO` 校验、`CH340.V3` 与 `SL2.1A.VDD33/18` 退耦、CAN/RS485 端接与轨压、ESD 防护摆放 |
| **电机 / 栅极驱动与功率 MOS（6）** | `DRV8833`、`TB6612FNG`、`FD6288`、`AO3400A`、`IRLZ44N`、`IRF540N` | 栅极驱动 `Vgs` 裕量、体二极管方向、自举/VM 储能电容、散热焊盘接地 |
| **传感器 / ADC / 电流检测 / OSD / 存储 / 定时（17）** | `MPU-6500`、`ICM-42688-P`、`BMP280`、`DPS310`、`IST8310`、`INA219`、`INA226`、`INA228`、`INA139`、`ADS101x`、`ADS111x`、`AT7456E`、`MAX7456`、`W25Q`、`RS128M32-LPDDR3`、`NE555`、`TLC555` | `REGOUT` 退耦与禁外拖、3.3V/3.45V 严格供电、分流器开尔文检测、I²C `ADDR`/`A0`/`A1` 绑带校验、LPDDR3 `VREFCA`/`VREFDQ`、`NE555.RESET` 悬空/接地检查 |
| **数字逻辑（3）** | `SN74LS04`、`SN74HCT04`、`CD4001B` | [直流噪声裕量、适用工况与 I²C 示例](docs/INTERFACE_RULES.md) |

> **遇到 95 个内置系列之外的新芯片？** 可用 `--mode dynamic` / `--local-pdf <mpn=file.pdf>`，或让强 AI 调用 `ohmwatch_datasheet_gaps` → 阅读真实原厂 PDF → 编译 JSON 草案并调用 `ohmwatch_validate_datasheet_draft(strictQuotes=true)` 干跑校验 → 人工执行一次 `datasheet approve`（SHA-256 锁定）。

### 板型自适应策略与定点豁免（`ohmwatch.policy.json`）

内置 5 套板型预设（`mcu-mainboard`、`sensor-breakout`、`power-industrial`、`compact-fc`、`hand-solder-proto`），支持 `policy init` 与 `policy validate`。致命烧板规则禁止全局关闭；针对单器件/单网络的 `waivers` 必须写明 `reason` 并在报告中强制公示。

---

## 真实评测与验证记录

| 验证维度 | 范围与实测结果 | 详细证据 |
|---|---|---|
| **离线自动化回归（当前工作树）** | **`1,444 / 1,447` 离线测试通过**（`0` 失败、`3` 项既有可选 PDN 跳过，覆盖 4 类离线归档拒收、原生 Claude/Gemini/Azure 与本地回环 LLM 及 PR 门禁单测），核心与 UI `typecheck`、前端构建全部全绿；不含真机 EDA 集成测试（`npm run test:integration`） | `npm test` (`node --test tests/*.test.ts`) |
| **真机无头 EDA 集成** | `npm run test:integration` 通过（`case1`/`case2`/`case3` 扫描 + `case2` 受控修复幂等闭环，源工程 SHA-256 零改动） | [`evidence/stage-f/manifest.json`](evidence/stage-f/manifest.json) |
| **Batch 2 盲测与 5 模型双引擎横评（`v1.1.0`）** | **6 块未见开源板**（`ext-07..09` Dev `10 TP / 0 FP = 100.0%`；`ext-10..12` 一次性 Holdout 基线 `24 TP / 8 FP = 75.0%`）；`deepseek-v4.1-flash` 达 **`88.9%` (`8/9`) 精确率**与 **5 项真实盲区命中**；`qwen3.8-flash` **`3/3` 全板完成**；`qwen3.8-max` 在 `ext-10` 交叉复核捕获 **`7/8` 误报** | [`benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/BATCH2_EXTERNAL_BENCHMARK_SUMMARY.md) |
| **独立真实开源工程评测** | **18 块独立开源工程**（6 块 `dev_validation` + 12 块未见 `blind_test`，含 4 套真实 Gerber ZIP）+ **5 组完整（+1 组部分）公开 issue/errata 修复前后对照**；**32 条独立确认真实缺陷**（已核验子集 `29 TP / 3 FN / 0 FP`，召回率 90.6%；未逐条核验告警严格归为 `unconfirmed alerts`，绝不计入 TP/FP） | [`docs/BENCHMARK.md`](docs/BENCHMARK.md) · [`docs/BLIND_BENCHMARK_PROTOCOL.md`](docs/BLIND_BENCHMARK_PROTOCOL.md) |
| **受控双引擎 AI 压测** | `ext-02-usbhub`（干净基线：4 条 AI 假设被确定性核验器 100% 拦截，`0` 误报泄漏）、`ext-01-mppt-charger`（独立发现 `U6 ILIM OPEN` 升为 `SUPPORTED_RISK`）、`esp32-h2-zigbee.epro2`（61 器件，`18,669` tokens，`$0.011418`，`35.0s`） | [`docs/RELEASE_ACCEPTANCE.md`](docs/RELEASE_ACCEPTANCE.md) |
| **历史 6 板 P2-3 存档（`v0.7.0`）** | 精确率 `100.0% (19 TP / 0 FP)`、缺陷召回 `100.0% (8 / 8)`、平均扫描耗时 `27.73s`、API 费用 `$0.00`（作为旧版本样本内历史记录独立存档） | [`benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md`](benchmarks/external/P2_EXTERNAL_BENCHMARK_SUMMARY.md) |

---

### 2026-12-26 原生流式协议复测

电容 v2 和公开 [MiniDev Rev1 原理图](showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2) 通过同一受控网关测试。Direct 为阿里云百炼直连，Relay 为受信 HTTPS 中转。型号是请求 ID，无法据此认证上游身份。default 表示未显式设置推理档位。

| 线路 | 请求型号 | 协议 | 推理设置 | 电容 | 整板 · 有效响应/请求 | 独立命中 |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | Anthropic Messages SSE | budget 2048 | PASS | PASS 3/3 | 4/4 · LED1, U1, U2, U3 |
| Relay | `claude-fable-5-1` | Anthropic Messages SSE | budget 2048 | UNKNOWN | UNKNOWN 3/3 | — |
| Relay | `gemini-4-neon` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | 4/4 · LED1, U1, U2, U3 |
| Relay | `gemini-4-carbon` | Gemini GenerateContent SSE | medium | PASS | UNKNOWN 0/1 | — |
| Relay | `gemini-4-helium` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | 3/4 · LED1, U1, U2 |
| Relay | `gpt-6.3-astra` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | 2/4 · LED1, U1 |
| Relay | `gpt-6.2-sol` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | 1/4 · U1 |
| Relay | `deepseek-v4.1-flash-1214` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 3/4 · LED1, U1, U2 |
| Relay | `minimax-m4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 2/4 · U1, U2 |
| Relay | `glm-5.4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 3/4 · LED1, U1, U2 |
| Direct (DashScope) | `glm-5.4` | OpenAI Chat SSE | default | UNKNOWN | UNKNOWN — | — |
| Relay | `grok-4.6` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 1/4 · LED1 |
| Relay | `kimi-k3.2-flash` | OpenAI Chat SSE | default | PASS | PASS 2/2 | 2/4 · LED1, U2 |
| Direct (DashScope) | `qwen4-max` | OpenAI Chat SSE | thinking_budget 2048 | PASS | UNKNOWN 3/3 | — |

**身份例外。** 请求 `claude-fable-5-1` 时，电容和三次整板请求都回显 `claude-opus-5-5`，因此不计 Fable 成绩。百炼 GLM 电容响应未通过结构校验，未进入板测。Carbon 超时，未记录 HTTP 524。Qwen 三轮结构均有效，但整板审查未完成。

只统计独立阶段有证据支持的 LED1、U1、U2、U3 命中，交叉复核不加分。首轮无需工具且有可核验候选时，可以两次请求完成审查。仅完整且可归属的结果计分。单板结果不能推断通用排名或量产可靠性。`guaranteesFabricationSuccess: false`。

详见[桌面四协议实测与配置](docs/MODEL_COMPATIBILITY.md#native-streaming-retest)。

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

## 安全、隐私与能力边界

- **默认离线与零上传**：常规扫描不上传工程文件或手册，受控联网检索默认关闭（仅显式传入 `--enable-web-search` 或启用 UI 开关时开启）。公开手册下载逐跳校验公网 IPv4、固定 DNS 并限制重定向、超时与下载体积（[`docs/RELIABILITY_REVIEW.md`](docs/RELIABILITY_REVIEW.md)）。
- **离线归档四类拒收 & 受控 AI 协议边界**：离线 `.epro2` 采集对损坏包（`EPRO2_ZIP_DIRECTORY_MISSING`）、空证据包（`OFFLINE_NO_EVIDENCE`）、超限包（`ARCHIVE_TOO_LARGE`）与路径穿越包（`EPRO2_UNSAFE_PATH`，如 `../`、`/`、`C:\`）均不解压直接拒收并返回结构化错误码。Claude、Gemini、OpenAI Responses 仅允许官方或显式受信 HTTPS 主机，Azure 仅允许官方端点，均校验 TLS 证书；免密本地模型（`ollama`/`lmstudio`/`vllm`）锁定固定 `127.0.0.1` 回环端口（`11434`/`1234`/`8000`），本地模型联调待补充实测。
- **全栈 Session Token (`X-OhmWatch-Token`) & 权限加固**：本地服务与 Tauri 桌面端每次启动生成随机 Session Token，除 `/api/health` 与 `OPTIONS` 外所有 `/api/*` 强制鉴权（图片与 PDF 端点支持 `?token=`），Tauri 同步收紧 CSP 并清除 Windows 管理员默认残留 ACE。
- **`UNKNOWN` 结论严格对齐 & API Key 仅存当前会话**：`assessReviewStatus` 仅在显式 `conclusion === 'FAIL'` 时判定 `ISSUES_FOUND`，缺失或 `UNKNOWN` 结论写入 `evidenceGaps`（`UNKNOWN_FINDING_CONCLUSION`）保持 `INCOMPLETE`。工作台输入的模型 Key 仅留存内存会话，不持久化到浏览器 `localStorage`；长期使用请配置环境变量（如 `DEEPSEEK_API_KEY`）。
- **EDA 与审查边界**：当前支持嘉立创 EDA 专业版（`lceda-pro` V4.1.70+）`.eprj3`/`.epro`/`.epro2`（`<= 32 MiB`）及标准 RS-274X/Excellon Gerber ZIP，暂不支持 KiCad/Altium。静态规则不能替代电路仿真、实板带载热测或 SI/PI/EMC 认证测试。
- **威胁模型**：`PathGuard`、HMAC 审批锁、Prompt Injection 拦截器与状态目录权限加固运行在当前操作系统用户权限边界内（详见 [SECURITY.md](SECURITY.md)）。

---

## Roadmap

| 阶段 | 重点内容 | 状态 |
|---|---|:---:|
| 当前源码 v1.3.0 | 扫描取消、证据定位、电源与断路检查、双语离线报告 | 候选版 |
| 已发布 v1.2.0 | 95 个芯片档案、原厂 PDF 证据检索、PR 检查模板 | 已发布 |
| 已发布 v1.1.0 | 板级调查与双模型复核 | 已发布 |
| 后续 | 真实 API 评测、外部仓库 PR 实测与 Windows 代码签名 | 待验证 |
| **长期（`v2.0+`）** | 探索 KiCad 等多 EDA 适配器（以真实板卡评测达标为前提） | **探索中** |

完整路线图见 **[docs/ROADMAP.md](docs/ROADMAP.md)** · 完整版本历史见 **[CHANGELOG.md](CHANGELOG.md)**。

---

## 参与贡献

欢迎提交**基于原厂 PDF 核验的芯片规格档案**、**外部开源板评测样本**、**误报回归用例**与**确定性审查规则**：

- **[CONTRIBUTING.md](CONTRIBUTING.md)** · **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** · **[SECURITY.md](SECURITY.md)**
- [提交 Bug 报告](.github/ISSUE_TEMPLATE/bug_report.yml) · [提出功能建议](.github/ISSUE_TEMPLATE/feature_request.yml)

---

## 开源协议与商业授权

自 **`v0.7.0`** 起（含 **`v1.1.0`**），OhmWatch 采用 **双重授权（Dual Licensing）** 模式：

- **社区版（`AGPL-3.0-only`）**：依据 **[GNU Affero General Public License v3.0](LICENSE)**（`AGPL-3.0-only`）开源发布。商业使用者在遵守 `AGPL-3.0-only` 条款（包括修改源码及网络服务源码披露义务）的前提下，可以自由在商业环境中使用社区版本。
- **商业授权（Commercial License）**：如需闭源商业集成、专有分发或不触发 `AGPL-3.0-only` 源码披露义务的内部/托管部署，可联系版权持有者获取独立商业授权，详见 **[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)**。
- **历史版本（`<= v0.6.1`）**：`v0.6.1` 及此前版本继续适用原 **MIT License**（保留于 Git 历史与标签），不会被追溯撤销。
- **相关文档**：[开源协议 (`AGPL-3.0-only`)](LICENSE) · [商业授权说明](COMMERCIAL-LICENSING.md) · [第三方声明](THIRD_PARTY_NOTICES.md) · [授权 FAQ](docs/legal/LICENSING_FAQ.md) · [CLA 草案](CLA-DRAFT.md)

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Austin176/ohmwatch&type=Date)](https://www.star-history.com/#Austin176/ohmwatch&Date)
