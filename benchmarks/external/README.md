# OhmWatch 外部第三方开源评测集（P1-B）

本目录用于验证 OhmWatch 的核心假设（见 [PROJECT_COMPASS_PROMPT.md](../../docs/PROJECT_COMPASS_PROMPT.md)）：

> **AI 能否发现确定性规则发现不了的真实电路问题，且误报率可接受？**

## 一、核心原则（防自证）

1. **非本人设计**：所有入库清单的工程必须来自第三方作者（GitHub 或立创开源广场 OSHWHub），不得来自 OhmWatch 作者本人画的板子。
2. **真实缺陷优先**：优先采集存在公开 **v1 → v2 硬件修 Bug 记录、勘误表（Errata）或社区评论确认缺陷** 的真实版本；禁止仅靠人为植入确定性规则已知缺陷来凑指标。
3. **版权与仓库隔离**：
   - `.gitignore` 已屏蔽 `benchmarks/external/*/source/`、`benchmarks/external/*/variants/` 及 `benchmarks/external/**/*.{eprj3,esch2,epcb2,epan2,ecfg}`。
   - **Git 只提交** `manifest.json`（来源链接、作者、许可证、输入目录 SHA-256）、`ground-truth.json`（独立人工标注真值）和评测汇总报告；**严禁提交第三方原始工程文件或无权分发的 PDF Datasheet**。
4. **真值隔离**：`ground-truth.json` 仅供评测统计脚本和人工复核使用，严禁传入 Agent、Prompt 或任何 LLM 上下文。

## 二、Go / No-Go 量化验证门槛（已对齐）

在 **3–5 块** 第三方开源工程上完成「确定性规则 vs 真实 LLM + Evidence Validator」对照评测后：

- **Go（值得推进 Phase 4.3.2–4.3.4 完整 Agent 语义集成）**：
  1. AI 经独立 Evidence Validator 过滤后，累计发现 **≥ 2 个确定性规则未覆盖的真实电路缺陷**（`TP_RULE_BLINDSPOT`）；且
  2. AI 自身精确率 **≥ 60%**（`TP / (TP + FP) >= 0.60`，即每 5 条通过 Validator 呈现给用户的 AI 结论中，至少 3 条是真实有价值的电路问题）。
- **No-Go / 转向 P2**：若未达标，则暂缓重型 Agent 语义集成，将主力投入转向 `src/analyzer` 确定性规则扩充与 `src/datasheet` 常用器件库建设。

## 三、接入第三方工程的标准步骤

1. 从 [CANDIDATES.md](./CANDIDATES.md) 或 OSHWHub / GitHub 下载目标开源工程。
2. 若原工程为 `.epro` / `.epro2` 单文件包：
   - 用本机嘉立创 EDA 专业版（LCEDA Pro）打开后，另存/导出为 `.eprj3` 文件夹格式；
   - 放入 `benchmarks/external/<case-id>/source/`（本地留存，不入 Git）。
3. 复制 [manifest.template.json](./manifest.template.json) 为 `benchmarks/external/<case-id>/manifest.json`，补全 `sourceUrl`、`license`、`commitOrVersion`、`sha256` 及 `knownErrata`。
4. 先跑**确定性基线**（零 LLM 调用）：
   ```powershell
   node src/index.ts scan --project benchmarks/external/<case-id>/source --json --out .ohmwatch-tmp/<case-id>-det.json
   ```
5. 待真实 LLM `llm smoke` 通过后，运行受控 AI 语义审查闭环，并由硬件工程师逐条按以下 5 类标注复核结果：
   - `TP_RULE_BLINDSPOT`：真实电路缺陷，且确定性规则未检出（核心增量价值）
   - `TP_RULE_OVERLAP`：真实电路缺陷，但已被确定性规则检出（用于检查去重质量）
   - `FP_TECHNICAL_WRONG`：通过了 Evidence Validator 拓扑校验，但电路判断在工程上不成立
   - `FP_LOW_VALUE_NOISE`：泛泛而谈或过度保守的噪声提示（工程师不愿看到）
   - `DROPPED_BY_VALIDATOR`：被 Evidence Validator 拦截的幻觉位号/无关网络/格式错误

## 四、目录约定

```text
benchmarks/external/
  README.md                 # 本规范（入库）
  CANDIDATES.md             # 外部开源工程候选清单（入库）
  manifest.template.json    # Manifest 模板（入库）
  <case-id>/
    manifest.json           # 来源、许可证、SHA-256、勘误说明（入库）
    ground-truth.json       # 人工确认缺陷与复核记录（入库）
    source/                 # 第三方 .eprj3 原文件（已被 .gitignore 忽略）
```
