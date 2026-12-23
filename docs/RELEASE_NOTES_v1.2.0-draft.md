# OhmWatch v1.2.0 Release Notes (Draft / 发版说明草稿)

> **v1.2.0 RC · feat/board-lab** — 本地验证完成，尚未发布。 Local verification complete. No public release yet.

- [简体中文版](#简体中文版)
- [English Version](#english-version)

---

<a id="简体中文版"></a>
## 简体中文版

### 版本定位

**OhmWatch `v1.2.0`** 围绕 **「全板兼容 × 全 AI 兼容 × 离线体验与样板升级 × 工程化严谨门禁」** 四条主线完成三轮深度演进，继续坚持 **核心零新增 npm 依赖、默认 100% 本地离线、五态诚实披露（`PASS` / `FAIL` / `RISK` / `UNKNOWN` / `N/A`）** 的工程底线。

---

### 1. 全板兼容三轮升级（Board Compatibility R1–R3）

- **三层嵌套归档安全解压与四类结构化拒收**：
  - `src/collector/epro2Schema.ts`（`archivePackages`）支持最多 **3 层**嵌套 `.epro2`/`.zip` 归档隔离解析，并将内层压缩包与展开文档一并计入总条目数与展开体积预算（超限触发 `EPRO2_DEPTH_LIMIT` / `EPRO2_EXPANDED_LIMIT`）。
  - 离线采集层对四类异常归档不解压直接拒收并返回结构化错误码：损坏包（`EPRO2_ZIP_DIRECTORY_MISSING`）、空证据包（`OFFLINE_NO_EVIDENCE`）、超限包（`ARCHIVE_TOO_LARGE`）以及路径穿越包（`EPRO2_UNSAFE_PATH`，拦截 `../`、`/`、`C:\` 等越界路径）。
  - 跨文件流作用域隔离匿名网络、独立隔离嵌套子工程，并尊重器件实例级参数覆盖。
- **模拟地 / 数字地 / 功率地 / 隔离地分离与电源轨降噪**：
  - 统一地网识别模块（`src/netClass.ts`）识别 `GND` / `VSS` / `AGND` / `DGND` / `PGND` / `ISO_GND` 等本地参考地，严格保留各自原始网络标识而非强制混并，降低跨地误合并与误报。
  - 电源轨识别排除带数字前缀的普通信号网（如 `5VOLT_ENABLE`、`TX_VCC`），减少非电源网络触发的误判。
- **物理证据图连通性限定、级联稳压与未知件邻接分区**：
  - 通用电路图构建（`ui/src/lib/universalGraph.ts`）按真实物理连接证据限定节点连通性，支持级联稳压拓扑识别与未分类器件邻接模块分区标注（`adjacentModule`）。
- **规则库与内置芯片档案扩充**：
  - 内置芯片系列档案由 `v1.1.0` 的 **83 份**扩充至 **95 份**（`node src/index.ts knowledge audit-builtin` 实测：`total=95`, `verifiedWithProvenance=11`, `citedPendingHash=84`, `missingCitation=0`, `physicsConflict=0`）。
  - 集成 **25 项**工程工况与拓扑检查（`docs/ENGINEERING.md`）、**5 项**硬件设计检查（`docs/HARDWARE_DESIGN.md`）、接口兼容性检查（`docs/INTERFACE_RULES.md`）、ADS 地址脚校验，并对工况输入字符串中的 Unicode 双向控制符（`U+202A–U+202E`、`U+2066–U+2069`）实施显式拒绝加固。

---

### 2. 全 AI 兼容与本地受控模型（AI Compatibility R1–R3 · 核心零新增依赖）

- **原生 HTTPS 多厂商协议直连**：
  - 新增零外部依赖原生 HTTPS 传输层（`src/llm/providers/native.ts`），直接支持 **Anthropic (Claude)**、**Google Gemini** 与 **Azure OpenAI** 官方协议，并将桌面/Web 工作台 `/api/ai-review` 审阅路径统一收敛至受控审查链路。
- **本地免 Key 回环锁定模型预设**：
  - 新增 **Ollama (`http://127.0.0.1:11434/v1`)**、**LM Studio (`http://127.0.0.1:1234/v1`)** 与 **vLLM (`http://127.0.0.1:8000/v1`)** 本地免密钥预设，严格锁定 `127.0.0.1` 固定回环端口，杜绝免密通道访问非预期主机。
- **PDF Grounded RAG 分页核引**：
  - 离线 PDF 提取与核验引擎（`src/datasheet/datasheetExtractor.ts`、`src/datasheet/factVerifier.ts`、`src/llm/controlledSemanticReview.ts`）支持按页索引提取、页码与原文摘录锚定；MCP 侧支持宿主固定信任 PDF 索引加载以核验芯片草案引脚引用，降低参数幻觉。
- **安全护栏与脱敏**：
  - 强制端点公网白名单与私网解析拦截（`assertResolvedEndpointNotPrivate`）、官方 HTTPS 主机校验、结构化响应格式有界回退，以及全链路密钥与本机绝对路径自动脱敏（`redactLlmSecrets` / `scrubLocalPathsForPrompt`）。

---

### 3. 离线桌面体验与教学样板升级

- **嘉立创专业版 CLI 重排 MiniDev 双版 4096px 高清原理图**：
  - 全流程经本机 `lceda-pro` CLI 重排 **STM32F103 MiniDev Rev1（故障教学版）** 与 **Rev2（修复对照版）** 原理图并导出 **4096×2635** 高清图纸，逐图视觉核验满足端口顺走线向外延伸、零倒插、零叠字。
- **精简双版首页与 1:1 高清放大对照弹窗**：
  - 桌面工作台首页精简展示双版 MiniDev 高清原理图缩略预览、推荐首测入口、底部 3 个无截断回归夹具（`Case 1`–`Case 3`）及 `SCH` / `PCB` / `GBR` / `SYNC` 四阶段状态卡，1440×900 一屏全览无溢出。
  - 点击原理图打开 **1:1 原始尺寸放大对照弹窗**（支持浅/深色模式与 Rev1/Rev2 切换），零配置离线直看 4096px 细节。
- **备用原理图拓扑四分区避障与全引脚按网聚焦**：
  - 升级备用原理图拓扑视图（`ui/src/lib/fallbackSchematicLayout.ts`、`StageWorkbenchView.tsx`）：按 **电源/稳压、核心芯片、接口/连接器、分立/无源** 四大功能区排布，正交总线绕开所有器件实体避免穿框压字。
  - 支持点击任意网络（如 `+3V3`）按网聚焦并完整高亮全部引脚（Rev1 `+3V3` **19 脚全高亮**，突破总览 16 脚抽样上限），右侧同步展示紧凑双列引脚清单与选中器件（如 `U1`）完整料号说明及关联网络。

<p align="center">
  <img src="assets/v1.2-ui-overview-zh.png" width="49%" alt="OhmWatch v1.2 中文首页一屏全览" />
  <img src="assets/v1.2-minidev-hd-zoom-dark.png" width="49%" alt="深色模式新版 MiniDev 4096px 原理图 1:1 放大对照弹窗" />
</p>
<p align="center">
  <img src="assets/v1.2-fallback-topology-focus.png" width="85%" alt="备用原理图拓扑聚焦 +3V3（19 脚）与右侧紧凑双列引脚清单 + U1 完整料号详情" />
</p>

---

### 4. 工程化门禁与严谨度升级

- **外部嘉立创 PR 审查 CI 门禁模板（`templates/lceda-pr/`）**：
  - 提供即插即用的 `ohmwatch.yml` 与 `ohmwatch-gate.mts`，基于 `merge-base` 自动识别变更的 `.epro2`/`.eprj3` 及附属 `.esch2`/`.epcb2` 文件；零密钥、无需安装本机 EDA，通过 `--offline --json` 在 GitHub Actions Job Summary 中输出五态规则汇总（独立列示 `NOT_RUN` 与 `UNSUPPORTED`）及结构化 `error.code` 门禁诊断。
- **三端四态透明披露与可复验豁免**：
  - CLI、MCP 与桌面工作台统一采用 `PASS` / `FAIL` / `RISK` / `UNKNOWN`（及 `N/A`）状态模型，工作台引入石板蓝 `UNKNOWN` 视觉分层、三元分母透明计数、1000h 双轨校核口径与三列工程单位展示；新豁免绑定 `findingKey` 与 `evidenceHash`，证据变更后自动标为失效并要求复核。
- **封板验证**
  - 安装可选 PDN 依赖后，1,143 项测试全部通过，0 失败、0 跳过。桌面服务端构建通过。
  - 核心 `npm run typecheck`、UI `npm run typecheck --prefix ui`、`npm run build --prefix ui` 全部通过；桌面端 4 场景实机渲染验收 `console.error = 0`、`pageerror = 0`、`HTTP >= 400 = 0`。

---

### 5. 底装接插件与 [USB-C 高阶样板](../showcase/usb-diff-sync-lab/)

`PCB-BOTTOM-CONNECTOR` 依据本体层判断插接面。贯穿焊盘无法说明排母装在哪一面，底装 J3 需人工核对结构要求（RISK）。

[Rev1](../showcase/usb-diff-sync-lab/images/rev1.png) 实扫 6 条发现，包含 J3、USB 差分线长偏差、C1 封装和 R6/R16 位号差异共三条同步发现，以及原生 DRC 违规。[Rev2](../showcase/usb-diff-sync-lab/images/rev2.png) 为 0 条发现。高速回流证据不足，GBR 未运行，均为 UNKNOWN。

| Rev1 | Count |
|---|---:|
| PCB-BOTTOM-CONNECTOR · J3 | 1 |
| PCB-DIFF-PAIR-LENGTH-MISMATCH | 1 |
| SYNC-SCH-PCB-COMPONENT · C1, R6, R16 | 3 |
| DFM-PCB-DRC-VIOLATION | 1 |

Windows x64 · `OhmWatch_1.2.0_x64_en-US.msi` · `OhmWatch-Portable.zip` · `SHA256SUMS.txt`

---

### 6. 诚实能力边界与未验证项披露

- **真实云端 API 与本地实体模型端到端实测待补充**：Anthropic (Claude)、Google Gemini、Azure OpenAI 原生传输与 Ollama / LM Studio / vLLM 回环端点目前均已通过离线单测与协议模拟验证；使用真实外部 API Key 与本机推理服务的端到端评测尚未在本次发版说明中计入实测分。
- **外部仓库真实 PR 门禁实测待确认**：`templates/lceda-pr/` 门禁逻辑已通过离线单测，外部第三方 GitHub 仓库的真实 PR 触发验证待后续确认。
- **Windows 安装包代码签名状态（`signed=false`）**：社区版 Windows MSI 与便携 ZIP 预构建包当前仍未配置商业 EV/OV 代码签名证书，首次运行可能弹出 Windows SmartScreen 警告；建议先核对 `SHA256SUMS.txt`，或直接通过源码 `npm ci && npm run ui` 零弹窗运行（详见 [`docs/WINDOWS_CODE_SIGNING_AND_AV.md`](./WINDOWS_CODE_SIGNING_AND_AV.md)）。
- **工程辅助边界（`guaranteesFabricationSuccess: false`）**：OhmWatch 是打样前辅助验证工具，不能替代人工复审、电路仿真、实板带载热测或制造签核；零告警不等于硬件绝对无缺陷。

---

<a id="english-version"></a>
## English Version

### Release Summary

**OhmWatch `v1.2.0`** advances four parallel pillars — **Board Compatibility**, **AI Protocol & Local-Model Compatibility**, **Offline Desktop UX & Reference Boards**, and **Engineering Rigor & CI Gates** — while keeping **zero new core npm dependencies**, **100% offline-first deterministic scanning**, and **honest five-state disclosure (`PASS` / `FAIL` / `RISK` / `UNKNOWN` / `N/A`)**.

---

### 1. Three-Round Board Compatibility Upgrades (R1–R3)

- **3-Level Safe Nested Archive Extraction & Structured Rejection**:
  - `src/collector/epro2Schema.ts` (`archivePackages`) safely unpacks up to **3 nested levels** of `.epro2`/`.zip` archives while charging both inner archives and extracted payloads against total entry and byte budgets (`EPRO2_DEPTH_LIMIT`, `EPRO2_EXPANDED_LIMIT`).
  - Offline archive collection rejects four malformed/unsafe archive classes **without extraction** using structured error codes: `EPRO2_ZIP_DIRECTORY_MISSING` (corrupted ZIP), `OFFLINE_NO_EVIDENCE` (empty evidence), `ARCHIVE_TOO_LARGE` (over size limit), and `EPRO2_UNSAFE_PATH` (blocking `../`, `/`, `C:\` path traversal).
  - Scopes anonymous nets across separate file streams, isolates nested sub-projects, and honors per-instance part value overrides.
- **Analog / Digital / Power / Isolated Ground Separation & Rail De-Noising**:
  - Shared ground classifier (`src/netClass.ts`) recognizes `GND`, `VSS`, `AGND`, `DGND`, `PGND`, `ISO_GND`, etc. while preserving each net's original domain identity instead of merging distinct ground domains.
  - Excludes numbered signal prefixes (e.g., `5VOLT_ENABLE`, `TX_VCC`) from power-rail heuristics.
- **Physical-Evidence Graph Qualification, Cascade Regulators & Adjacency Partitioning**:
  - `ui/src/lib/universalGraph.ts` qualifies connectivity by physical pin/net evidence, tracks cascaded regulator chains, and annotates unclassified parts with `adjacentModule` context.
- **Expanded Built-In IC Library & Engineering Checks**:
  - Built-in IC family profiles increased from **83** (`v1.1.0`) to **95** (`node src/index.ts knowledge audit-builtin`: `total=95`, `verifiedWithProvenance=11`, `citedPendingHash=84`, `missingCitation=0`, `physicsConflict=0`).
  - Integrates **25** operating-point and topology checks (`docs/ENGINEERING.md`), **5** hardware design checks (`docs/HARDWARE_DESIGN.md`), interface compatibility checks (`docs/INTERFACE_RULES.md`), ADS address-pin validation, and explicit rejection of Unicode bidirectional control characters (`U+202A–U+202E`, `U+2066–U+2069`) in engineering condition strings.

---

### 2. Full AI Compatibility & Controlled Local Models (R1–R3 · Zero New Core Deps)

- **Native HTTPS Transports**:
  - Zero-dependency native HTTPS adapters (`src/llm/providers/native.ts`) for **Anthropic (Claude)**, **Google Gemini**, and **Azure OpenAI**, unified under the desktop/web `/api/ai-review` controlled review pipeline.
- **Keyless Loopback-Locked Local Model Presets**:
  - Built-in keyless presets for **Ollama (`http://127.0.0.1:11434/v1`)**, **LM Studio (`http://127.0.0.1:1234/v1`)**, and **vLLM (`http://127.0.0.1:8000/v1`)**, locked strictly to loopback `127.0.0.1` fixed ports.
- **Page-Cited PDF Grounded RAG**:
  - Offline/local PDF page indexing and page-number citation verification (`src/datasheet/datasheetExtractor.ts`, `src/datasheet/factVerifier.ts`, `src/llm/controlledSemanticReview.ts`), plus host-pinned trusted PDF index loading in MCP for verifying datasheet draft pin citations.
- **Endpoint Guardrails & Secret Redaction**:
  - Public-host allowlisting and private-IP resolution blocking (`assertResolvedEndpointNotPrivate`), bounded response-format fallback, and automatic secret / local-path redaction (`redactLlmSecrets`, `scrubLocalPathsForPrompt`).

---

### 3. Offline Workbench UX & Reflowed Tutorial Boards

- **EasyEDA Pro CLI-Reflowed MiniDev 4096px Schematics**:
  - Both **STM32F103 MiniDev Rev1 (Faulty Tutorial)** and **Rev2 (Fixed Reference)** schematics were reflowed via local `lceda-pro` CLI and exported at **4096×2635** resolution — visually verified for 100% outward-extending net ports, zero inverted ports, and zero overlapping labels.
- **Streamlined Overview & 1:1 HD Zoom Comparison Modal**:
  - The landing screen presents both reflowed MiniDev thumbnails, the recommended first-scan CTA, all 3 untruncated regression fixtures (`Case 1`–`Case 3`), and the 4-stage status strip (`SCH` / `PCB` / `GBR` / `SYNC`) cleanly within a single `1440×900` frame in both Chinese and English.
  - Clicking either thumbnail opens a **1:1 actual-size zoom comparison dialog** supporting light/dark themes and instant Rev1/Rev2 switching.
- **Fallback Schematic Topology with 4-Section Obstacle-Avoiding Routing & Full Net Focus**:
  - Upgraded fallback schematic canvas (`ui/src/lib/fallbackSchematicLayout.ts`, `StageWorkbenchView.tsx`) groups components into 4 functional sections (**Power**, **Core**, **Connectors**, **Discrete / passive**) with orthogonal bus routing outside all component bodies.
  - Clicking any net (such as `+3V3`) focuses and highlights **every pin on that net** (all **19 pins** of `+3V3` on MiniDev Rev1, lifting the 16-pin overview sampling cap), paired with a compact two-column pin list and full part metadata (e.g., `U1` MPN & attached nets) in the right inspector rail.

<p align="center">
  <img src="assets/v1.2-ui-overview-en.png" width="49%" alt="OhmWatch v1.2 English Workbench Overview" />
  <img src="assets/v1.2-minidev-hd-zoom-dark.png" width="49%" alt="Dark-Mode 1:1 4096px MiniDev Schematic Zoom Dialog" />
</p>

---

### 4. Engineering Rigor & CI Gate Template

- **External EasyEDA Pro PR Review CI Gate (`templates/lceda-pr/`)**:
  - Drop-in `ohmwatch.yml` and `ohmwatch-gate.mts` resolve merge-base diffs across `.epro2`/`.eprj3` files and sidecar `.esch2`/`.epcb2` changes with zero secrets and no EDA installation required, emitting five-state rule summaries (separating `NOT_RUN` and `UNSUPPORTED`) and structured `error.code` diagnostics.
- **Three-Surface Four-State Transparency & Hash-Bound Waivers**:
  - Unified `PASS` / `FAIL` / `RISK` / `UNKNOWN` (plus `N/A`) semantics across CLI, MCP, and Desktop UI, with slate-blue `UNKNOWN` styling, transparent ternary denominators, 1000h dual-track signoff framing, tri-column engineering units, and `findingKey + evidenceHash` waivers that auto-invalidate when evidence changes.
- **Candidate verification**
  - With optional PDN dependencies installed, 1,143 tests passed, 0 failed and 0 skipped. The desktop server build passed.
  - Core `npm run typecheck`, UI `npm run typecheck --prefix ui`, and `npm run build --prefix ui` all green; 4-scene live desktop capture verified `console.error = 0`, `pageerror = 0`, `HTTP >= 400 = 0`.

---

### 5. Bottom-mounted connectors and the [USB-C lab](../showcase/usb-diff-sync-lab/)

`PCB-BOTTOM-CONNECTOR` uses body placement because through-hole pads span both sides. J3 needs mechanical review (RISK).

[Rev1](../showcase/usb-diff-sync-lab/images/rev1.png) produced six findings across four rules. [Rev2](../showcase/usb-diff-sync-lab/images/rev2.png) produced zero. High-speed return lacks evidence and GBR was unrun. Both remain UNKNOWN.

| Rev1 | Count |
|---|---:|
| PCB-BOTTOM-CONNECTOR · J3 | 1 |
| PCB-DIFF-PAIR-LENGTH-MISMATCH | 1 |
| SYNC-SCH-PCB-COMPONENT · C1, R6, R16 | 3 |
| DFM-PCB-DRC-VIOLATION | 1 |

Windows x64 · `OhmWatch_1.2.0_x64_en-US.msi` · `OhmWatch-Portable.zip` · `SHA256SUMS.txt`

---

### 6. Honest Boundaries & Unverified Scope

- **Live External API & Local-Model End-to-End Runs Pending**: Native Claude/Gemini/Azure HTTPS transports and keyless Ollama/LM Studio/vLLM endpoints are verified by offline unit/mock tests; live end-to-end evaluations with real cloud keys and local model runtimes remain pending external runs.
- **Live External-Repo PR Gate Trial Pending**: `templates/lceda-pr/` is verified by offline gate tests; live third-party GitHub PR trial confirmation remains pending.
- **Unsigned Windows Community Packages (`signed=false`)**: Pre-built Windows MSI and Portable ZIP packages do not yet carry a commercial EV/OV code-signing certificate and may trigger Windows SmartScreen on first launch. Verify `SHA256SUMS.txt` before running, or run from source via `npm ci && npm run ui` (see [`docs/WINDOWS_CODE_SIGNING_AND_AV.md`](./WINDOWS_CODE_SIGNING_AND_AV.md)).
- **Not a Fabrication Sign-Off (`guaranteesFabricationSuccess: false`)**: OhmWatch is a pre-tapeout verification aid and does not replace SPICE simulation, thermal bench testing, or human sign-off. Zero findings never certifies hardware safety.
