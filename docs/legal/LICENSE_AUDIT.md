# OhmWatch 版权与许可证审计报告 (License & Copyright Audit)

> **审计日期**：2026-12-08  
> **审计对象**：`Austin176/ohmwatch`（当前分支 `feat/v0.7.0-agent-core`，基线提交 `d261ced`，历史标签 `v0.6.1`）  
> **目标授权体系**：`v0.6.1` 及以前保留 `MIT License`；`v0.7.0` 及以后迁移为 `AGPL-3.0-only + Commercial Dual Licensing`。

---

## 1. 审计结论摘要

- **是否具备切换至双重授权的条件**：**具备（附 1 项人工核对前置条件）**。
- **核心依据**：
  1. 完整 Git 提交历史共 **56 个提交**（覆盖 `main`、`feat/v0.6.1-safe-agent`、`feat/v0.7.0-agent-core`），所有提交的 `Author` 与 `Committer` 均为单一维护者 **`Austin176 <hltw7bku@gmail.com>`**。
  2. `src/` 与 `tests/` 中未发现复制或改写的第三方源代码及第三方版权头。
  3. 工程**零运行时 npm 依赖**，仅有的 2 项直接开发依赖（`@types/node` 为 `MIT`、`typescript` 为 `Apache-2.0`）均与 `AGPL-3.0-only` 完全兼容。
  4. `benchmarks/external/` 中仅跟踪了项目自研的 `manifest.json`（来源元数据）与 `ground-truth.json`（审计真值标注），第三方开源板原始工程文件（`source/`）均已被 `.gitignore` 排除、未纳入 Git 仓库。
- **需人工最终确认的前置项**：当前离线终端环境无法通过 `gh` CLI 或未认证的 GitHub API 访问远程仓库贡献者/PR 列表（API 返回 `403`）。正式切换发布 `v0.7.0` 前，请维护者在 GitHub 仓库页面确认 `Contributors` 与 `Pull Requests (All)` 中确实无外部未署名合并贡献。

---

## 2. 逐项审计明细

### 2.1 当前许可证与清单配置
- **根目录 `LICENSE`（迁移前）**：`MIT License`，版权声明为 `Copyright (c) 2026 Austin176`。
- **`package.json`（迁移前）**：`name: "ohmwatch"`，`version: "0.6.1"`，`license: "MIT"`，无 `dependencies` 字段，仅 `devDependencies`（`@types/node: ^26.6.11`、`typescript: ^7.0.2`）。

### 2.2 Git 完整提交历史与外部贡献排查
- **检查命令**：`git log --all --format="%an <%ae> | %cn <%ce>" | Sort-Object -Unique`
- **提交总数**：`56`
- **唯一提交者**：`Austin176 <hltw7bku@gmail.com>`
- **外部贡献者 / 外部 PR**：本地 Git 历史中为 **0**；GitHub 远端 API 因环境限制返回 `403`（`gh` CLI 未安装），需维护者在 GitHub Web UI 最终目视核对。

### 2.3 源代码与测试代码版权排查（`src/`、`tests/`）
- 全量正则扫描（`copyright|spdx|license|adapted from|third-party`）未在 `src/`（55 个文件）与 `tests/`（36 个文件）中发现任何第三方版权声明或复制的第三方代码片段。
- 全部源代码、规则引擎、安全网关、MCP Server、Tier-1 原理图修复器与测试套件均由项目维护者原创编写，可纳入 `AGPL-3.0-only` 与商业双重授权体系。

### 2.4 文档、示例与展示资产排查（`docs/`、`examples/`、`showcase/`、`benchmarks/external/`）
| 目录 / 文件 | 归属与内容性质 | 能否纳入双重授权 | 说明 |
|---|---|---|---|
| `docs/`（含 `docs/assets/*.svg`, `ohmwatch-social-preview.png`, `docs/ROADMAP.md`, `docs/BENCHMARK.md`, `docs/user-guide/eprj3-format.md`） | 项目维护者原创文档、图表与格式说明 | **可以**（`AGPL-3.0-only` / 商业授权） | 无第三方版权素材 |
| `examples/`（`case1-555-charger`, `case2-mcu-board`, `case3-buck-power`） | 项目内置测试回归工程（`.eprj3`） | **可以** | 仅用于测试与演示 |
| `showcase/stm32f103-minidev` | 维护者自研 Dogfooding 演示板（`Rev 1.0` / `Rev 2.0`） | **可以** | 文档中已明确标注为自研展示板 |
| `benchmarks/external/`（已跟踪文件） | `README.md`、`manifest.template.json`、`P1/P2` 评测报告及 6 份 `manifest.json` + `ground-truth.json` | **仅限上述元数据与报告** | 第三方开源板原始工程（`source/`、`*.eprj3`、`*.esch2`、`*.epcb2`）版权归原 GitHub 作者所有，**已被 `.gitignore` 屏蔽且严禁纳入仓库或商业授权** |

### 2.5 第三方依赖与外部工具边界
- **npm 依赖**：详见 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)。所有直接与传递开发依赖均为 `MIT` 或 `Apache-2.0`，不存在 `GPL-2.0-only` 或与 `AGPL-3.0-only` 冲突的依赖。
- **外部运行时工具**：
  - **Node.js（`>= 22.18.0`）**：用户运行环境，不随仓库打包分发。
  - **嘉立创 EDA 专业版 CLI（`lceda-pro`）**：专有外部软件，OhmWatch 仅通过标准进程调用（`execFileSync` / `spawn`）与其 CLI 交互，不链接、不修改、不随仓库分发任何 EasyEDA Pro 二进制文件或闭源 SDK。
- **原厂芯片手册（Datasheet）约束**：`src/datasheet/builtinProfiles.ts` 中的规则为维护者基于公开技术参数提炼的工程约束与章节索引（`sectionRef`），不包含未授权分发的原厂完整 PDF 文件。

---

## 3. 不能纳入商业授权或需隔离的内容清单

1. **第三方开源评测板原始工程**（本地留存且已 `.gitignore` 的 `benchmarks/external/*/source/`）：版权归各 GitHub 原作者所有，按各自开源协议使用，**绝不纳入** OhmWatch 仓库或商业授权范围。
2. **第三方开发依赖包**（`typescript`、`@types/node` 等）：按各自 `Apache-2.0` / `MIT` 协议受保护，不因 OhmWatch 采用商业授权而改变其原有许可证。
3. **历史已发布版本（`v0.6.1` 及以前）**：在 `MIT License` 下发布的版本与 Git 提交历史（标签 `v0.6.1`）继续受原 `MIT License` 约束，**不可追溯撤销**。
