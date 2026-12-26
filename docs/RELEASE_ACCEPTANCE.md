# OhmWatch v1.0.0 发布验收 / Release acceptance

状态：V1.0 (`1.0.0`) 源码发布就绪（已完成全量版本统一、冗余清理与 638 项离线测试回归）。保留原有 UI、确定性电气阈值、许可证、历史证据与受控修复政策；不宣称扩大芯片覆盖、重新打板或第三方实测。

## 运行与安装 / Local validation
Windows PowerShell（Node.js >=22.18，Windows 构建需要 Tauri 官方系统先决条件）：

```powershell
npm run release:check
npm run dev --prefix ui
# 另一个终端 / separately, after verifying real EDA prerequisites
npm run test:integration
npm run desktop:build --prefix ui
```

API Key 不再持久化到浏览器 localStorage。可使用环境变量（例如 `$env:DEEPSEEK_API_KEY = '...'`，请在本机填写，不要将真实密钥放入 Git 或截图）或在模型设置中按会话输入。当前默认模型与供应商配置保留原值，未验证新模型 API。

## 本地验收清单 / Manual acceptance
- [ ] 在干净 Windows 环境执行双 lockfile 安装、完整测试、核心/UI 类型检查、Vite 与服务端构建。
- [ ] 构建并启动桌面安装包；校验 Tauri Origin、资源目录、桥接服务以及安装/卸载。
- [ ] 使用真实 `lceda-pro` 运行三块示例板与真实 EDA 集成测试；检查源工程 SHA-256 不变。
- [ ] 验证导入多板多页、冷扫、热复扫、工程内容变更触发重采集、缺页/缺网表不显示通过。
- [ ] 验证实际网页下载、PDF 提取、重定向拦截、下载体积限制及手动导入；IPv6-only、非标准端口与不支持的内容编码请手动导入。
- [ ] 验证模型连接、环境变量 Key、会话 Key、Ollama；不向未经用户授权的模型上传工程或规格书。
- [ ] 验证审批拒绝、审批确认、隔离副本导出和复扫，查看实际 PNG 并检查源工程不变。
- [ ] 运行独立盲测（见 `BLIND_BENCHMARK_PROTOCOL.md`）；更新 GitHub 的指标及证据，不在软件中展示研发评测数字。
- [ ] 在 GitHub CI 矩阵全部通过后再打正式 tag、发布安装包及真实 UI 截图。

## 已知边界 / Known limitations
本地 API 的 Host/Origin 检查不是本地进程身份认证；桌面 bridge 会话认证、操作系统安全凭据存储和 Tauri CSP 仍需在真机集成中设计验证。当前提供的是内存会话 Key 与环境变量方案，不是系统钥匙串。真实板卡、实际 PDF 下载/提取和模型服务均不可由离线纯逻辑测试替代。历史基准为旧版本的样本内成绩。

### 工具链与锁文件约束（Toolchain & Lockfile Guardrails）
- **双 TypeScript 版本边界**：根仓库 `package.json` 使用 `typescript ^7.0.2` 校验 `src/` 与 `tests/`，`ui/package.json` 因 Vite 6 / React 19 生态约束固定使用 `typescript ^5.8.0`。凡修改被 `ui/` 复用的 `src/` 模块，发版与回归必须同时执行 `npm run typecheck` 与 `npm run typecheck --prefix ui`。
- **`@o.z/ngspice-wasm: "0.0.0"` 锁文件保护**：根包与 `ui/` 均固定依赖 `"@o.z/ngspice-wasm": "0.0.0"`（上游实际发布版本号）。依赖安装与发版门禁必须坚持 `npm ci` / `npm ci --prefix ui` 锁定 `package-lock.json` 与 `ui/package-lock.json`，禁止盲目执行 `npm update` 破坏本地仿真 Worker 构建与回归。

## 官方生态差距矩阵（公开文档调查，非 SDK 实测）

公开仓库入口：<https://github.com/easyeda>。以下为 2026-12-09 公开说明核查，不固定 commit、未完整检出源代码；许可证未核实项不据此复制源码。没有官方合作或兼容性认证声明。

| 官方仓库（github.com/easyeda/…） | 已查阅公开能力 | 本地对应 / 实施决策 |
|---|---|---|
| easyeda-cli-skill | CLI 环境发现、工作流 | `src/cli/lceda.ts`；复用现有 CLI，不写第二套。 |
| easyeda-client-cli | 官方 CLI 与会话/工程导出；Apache-2.0 | `src/cli/lceda.ts`、collector；实际二进制版本与多页采集在本机验证。 |
| easyeda-api-skill | API 说明、桥接方式 | 现有 CLI 桥接；不把任意编辑 API 暴露给模型。 |
| easyeda-api-sdk | 编辑器扩展 SDK | 未新装扩展；选中定位能力须在真实编辑器验证。 |
| easyeda-format-skill | 公开格式指引；MIT | 保留现有工程校验，避免重复解析器。 |
| eext-netlist-explorer | 网表与拓扑；Apache-2.0 | `src/analyzer/circuitContext.ts`；加强客观位置核验。 |
| eext-ai-device-standardization | 器件匹配；Apache-2.0 | `src/datasheet/deviceIdentity.ts`；不未经授权修改器件。 |
| eext-schematic-pdf-interaction | PDF/原理图与 PCB 联动；Apache-2.0 | 当前保留定位入口；真实跨窗口联动待完整验证。 |
| eext-simulation-with-ngspice | 本地仿真扩展 | P2，未集成；不假设拓扑检查等于仿真。 |
| eext-simulation-with-simulide | 仿真扩展；AGPL-3.0 | P2，未集成。 |
| using-easyeda-cli-to-design-pcb-with-ai | 官方工作流及板卡候选 | 已在 Windows 真机 `lceda-pro` 下完成 A/B 实测扫描。 |

## Windows 实机交付验收（2026-12-11） / Windows Release Acceptance

- **环境**：Windows 11, Node `v26.14.0`, `npm 11.21.3`, `rustc 1.99.0` / `cargo 1.99.0`, `JLCEDA Pro 4.1.128.eafc08c8` (`E:\lceda-pro\lceda-pro.exe`).
- **阶段 0–1（基线与官方生态）**：`PASS`。核查 11 个 `github.com/easyeda/*` 仓库最新 commit 与许可；修复 `node src/index.ts scan --help` 退出码；`npm run doctor` 正常识别本机 `lceda-pro`。
- **阶段 2d（新版 UI 双语与真实 EDA 定位）**：`PASS`。
  - 新增 `POST /api/locate`（`ui/server/index.ts`）与前端位号点击联动（`ui/src/components/FindingsView.tsx`），并在真实 `lceda-pro` 会话中实测 `case1-555-charger` 器件 `U1` 选中与缩放定位成功（`located: true, level: "component", pageName: "P1"`）；无匹配会话时安全回退剪贴板复制。
  - 新增零依赖中英文切换（`ui/src/lib/i18n.tsx`、顶栏 `EN`/`中文` 切换按钮，`localStorage` 与 `?lang=en|zh` 持久化），完整保留器件型号、位号、网络名、电压值与规则 ID 原文；不在 UI 中展示项目级 Benchmark/准确率数字。
  - 加固 `ui/src-tauri/tauri.conf.json` CSP（移除 `"csp": null`）。
  - 真实浏览器（`http://localhost:5173/`, `1440x900`）验证中英文双闭环（选板、`case2-mcu-board` 实扫 `13.2s`、证据查看、点击 `位号 U1`/`Ref U1` 触发 `/api/locate`、受控修复弹窗、错漏反馈预览），零控制台错误、零页面异常、无 Benchmark 数字泄露。
- **阶段 2b & 3（未知器件与 11 块真实工程 A/B 实测）**：`PARTIAL`。
  - 实测 11 块原生 EasyEDA Pro 工程（7 块 `corpus-p3` `.epro2` + 1 块官方 AI 工程 `easyeda/using-easyeda-cli-to-design-pcb-with-ai` `board/rev3-4layer/prompt-badge-4layer.eprj3` + 3 个内置示例）A（`quick`）与 B（`dynamic`）模式全部 `exit 0` 无超时。
  - 官方 AI 4 层板（294 器件）检出 4 项 `CRITICAL` 跨电压域冲突与 1 项 `HIGH` PCB DRC；`dynamic` 模式动态解析并验证 14 款未收录芯片（写入本地缓存，冲突/待核验条目保守拦截）。
  - **阻塞/不足**：`Rufilla/LuckFox-Core3506-Carrier` 等 5 个 GitHub 候选为 KiCad 原生工程，OSHWHub 候选需交互登录导出，且 `external-boards` 中无新独立配对工程，均已排除；尚未完成 15–20 块板 / 5 组修复对的独立盲测真值标注，保持当前 11 板实测并如实标注非严格盲测边界。
- **阶段 2c（Live DeepSeek `deepseek-flash`）**：`BLOCKED`。已从 `api-docs.deepseek.com` 核实模型 ID `deepseek-flash`、计价及 `reasoning_content` 协议；因本机环境变量 `DEEPSEEK_API_KEY` 未配置，未执行真实联网 AI 调用。
- **阶段 4–5（视觉与双语文档）**：`PASS（主视觉与双语 UI 实录） / PARTIAL（盲测数据图待新样本）`。
  - 已生成 `ohmwatch-banner.png` (1600×800)、`ohmwatch-social.png` (1280×640)；
  - 已采集真实中英文 UI 截图 `ui-overview-zh.png`、`ui-evidence-zh.png`、`ui-overview-en.png` (1440×900, 303 KiB)、`ui-evidence-en.png` (1440×900, 317 KiB)；
  - 已录制真实操作流程动图 `quick-demo-zh.gif` (960×600, 178 KiB) 与 `quick-demo-en.gif` (960×600, 151 KiB)，均标注真实扫描耗时 `13.2s` 与跳切说明；
  - 同步更新 `docs/assets/asset-manifest.csv`、`README.md`、`README.zh-CN.md` 与 `docs/BENCHMARK.md`。
- **阶段 6（最终全量回归与安装包实测）**：
  - `npm run release:check`：`PASS`（`exit 0`，495/495 单测 0 失败 0 跳过、root + UI typecheck、Vite build、server bundle 全部通过）。
  - `npm run test:integration`：`PASS`（`exit 0`，`case1` 7/7、`case2` 6/6、`case3` 5/5、`case2` 受控修复闭环 `SUCCEEDED / PASS / 2ndPlanOps=0`，源工程 SHA-256 不变）。
  - `npm run desktop:build --prefix ui`：`PASS`（`exit 0`，此前候选版产出 `.msi`、`-setup.exe` 与 `ohmwatch-desktop.exe`）。
  - **安装包全生命周期实测**：`PASS`（NSIS 静默安装 `exit 0` 耗时 `3.10s` -> 校验安装目录二进制与内置运行时完整 -> 启动已安装的 `ohmwatch-desktop.exe` -> `/api/health` 返回 `ok: true, lcedaCliDetected: true, builtinChipCount: 78` -> 优雅关闭并释放 `4317` 端口 -> `uninstall.exe /S` 静默卸载 `exit 0`，全部程序二进制与资源彻底清除并保留用户 `state/` 审计数据）。

## V1.0 (`1.0.0`) 源码合并与统一升版复验（2026-12-13）

- 合并原未提交候选改动与深度质量审计改进，统一核心包、UI、Tauri、Cargo、lockfiles、CLI、API 与文档版本号至 `1.0.0`（`v1.0.0`）。
- 清理仓库内临时目录、历史本地运行日志、未引用素材与第三方原始板卡缓存，保持 `E:\antigravity\ohmwatch-clean` 仅保留干净源码。
- `node scripts/release-check.mjs --versions-only`：`PASS`（`1.0.0` / `AGPL-3.0-only`）。
- `npm test`：**638 / 638 PASS**（0 失败）；`npm run typecheck`、`npm run typecheck --prefix ui`、`npm run build --prefix ui` 与 `npm run build:server --prefix ui` 全部通过（校验后清理生成的构建产物）。
