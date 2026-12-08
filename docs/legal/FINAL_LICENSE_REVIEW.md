# OhmWatch AGPL 双重授权最终审计报告 (Final License Review)

> **审计日期**：2026-12-08  
> **审计分支**：`feat/v0.7.0-agent-core`（基于提交 `d261ced`，本地工作区未提交/未推送）  
> **历史基线**：`v0.6.1` 标签与 `main`（`a770191`）保持原 `MIT License` 未做任何修改。

---

## 最终结论：**CONDITIONALLY READY（有条件就绪）**

> **声明**：本报告中的技术与文件一致性检查**已全部通过**，但**技术测试通过不等同于法律审核通过**。在正式合并 `main` 并发布 `v0.7.0` 之前，仍必须完成本报告 **C 节（本人版权确认）**、**D 节（律师法律审核）** 与 **E 节（发布前必办清单）**。

---

## A. 已通过的技术检查

1. **`npm run typecheck`**：通过（`tsc --noEmit` 0 错误）。
2. **`npm test`**：通过（**`425 / 425`** 全部通过，0 失败、0 跳过）。
3. **`git diff --check`**：通过（无空白错误或冲突标记）。
4. **`npm pack --dry-run`**：通过（验证 `ohmwatch@0.7.0-dev` 打包清单）：
   - 包含 `LICENSE`（GNU AGPL-3.0 完整文本，544 行）、`THIRD_PARTY_NOTICES.md`、`README.md`、`README.zh-CN.md`、`CHANGELOG.md`、`SKILL.md`、`models.example.json`、`package.json`、`src/**`；
   - **未包含**内部法律草案 `CLA-DRAFT.md` 与 `docs/legal/*`。
5. **公开 Markdown 相对链接检查**：全部公开 `.md` 文件无失效相对链接。
6. **许可证与依赖技术一致性**：
   - `LICENSE` 为 GNU 官方完整 `AGPL-3.0` 原文（544 行）；
   - `package.json`：`version` 为 `0.7.0-dev`，`license` 为 `AGPL-3.0-only`；
   - 零运行时 npm 依赖，开发依赖仅含 `MIT`（`@types/node`、`undici-types`）与 `Apache-2.0`（`typescript` 及平台子包），均与 `AGPL-3.0-only` 兼容；
   - `v0.6.1` 历史 Git 标签与提交历史完全未修改。

---

## B. 已完成的授权文件

| 文件 | 路径 | 职责与状态 |
|---|---|---|
| GNU 官方协议文本 | [`LICENSE`](../../LICENSE) | 完整 GNU Affero General Public License v3.0 原文（544 行） |
| 清单配置 | [`package.json`](../../package.json) | `version: "0.7.0-dev"`，`license: "AGPL-3.0-only"`，`files` 含 `LICENSE` 与 `THIRD_PARTY_NOTICES.md` |
| 版权与依赖审计 | [`docs/legal/LICENSE_AUDIT.md`](./LICENSE_AUDIT.md) | 56 次提交作者审计、目录归属边界、第三方隔离清单 |
| 第三方声明 | [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) | 零运行时依赖、开发依赖与外部 `lceda-pro` CLI 边界声明 |
| 商业授权说明 | [`COMMERCIAL-LICENSING.md`](../../COMMERCIAL-LICENSING.md) | 明确区分 AGPL 社区商业使用权与 6 类商业授权场景，无虚构价格/合同条款 |
| 贡献者协议草案 | [`CLA-DRAFT.md`](../../CLA-DRAFT.md) | 明确标注 DRAFT（未启用），涵盖保留版权、永久免版税许可、双重再许可、雇主/学校权属与权利保证 |
| 双语文档与变更记录 | [`README.md`](../../README.md)、[`README.zh-CN.md`](../../README.zh-CN.md)、[`CHANGELOG.md`](../../CHANGELOG.md) | 统一标明 `<= v0.6.1` 为 MIT（不撤销），`v0.7.0+` 为 `AGPL-3.0-only + Commercial` |

---

## C. 需要本人确认的版权问题

> **注意**：Git 提交记录中的 `Author / Committer`（`Austin176 <hltw7bku@gmail.com>`）仅反映提交账号，**不等同于法律意义上的最终版权归属**。以下事项必须由维护者本人核实：

1. **GitHub 远端 Contributors 与 Pull Requests 核对**：本机离线环境无法访问 GitHub API（返回 `403`），需本人登录 GitHub 确认仓库 `Contributors` 与所有历史 `Pull Requests` 中不存在未记录的外部合并代码。
2. **雇佣关系 / 委托开发排查**：确认在撰写全部 56 个提交期间，是否存在劳动合同、保密协议或兼职/外包委托协议将职务或关联开发成果归属于公司或客户的情况。
3. **学校 / 科研项目知识产权排查**：若作者处于高校或科研院所体系，需确认本项目是否使用了学校/实验室经费、设备或科研项目背景，从而受限于高校/科研机构知识产权政策。
4. **文档/素材原创性再确认**：确认 `docs/assets/`、`examples/`、`showcase/stm32f103-minidev` 均由本人独立创作，未包含第三方受版权保护的图标、截图或模板。

---

## D. 需要律师审核的法律问题

1. **`CLA-DRAFT.md` 法律定稿**：由律师审核专利许可范围、个人 CLA 与机构 CLA（Entity CLA）区分、适用法律与管辖地条款；未经律师审核前，**不得正式启用**。
2. **正式《商业授权协议》模板**：[`COMMERCIAL-LICENSING.md`](../../COMMERCIAL-LICENSING.md) 仅作信息说明；实际对外签约前需由律师起草正式商业许可合同（定价模式、责任上限、违约与终止条款、担保与免责）。
3. **SPDX 源码头规范落地时机**：确定是否在 `v0.7.0` 正式发布前为 `src/` 与 `tests/` 全部原创文件统一添加 `// SPDX-License-Identifier: AGPL-3.0-only` 与 `// Copyright (c) 2026 Austin176`（同步确认 `src/index.ts` 中 `TOOL_VERSION` 与 `0.7.0` 发版时的版本同步）。
4. **与嘉立创 EDA CLI 交互的边界确认**：由律师复核以独立外部进程调用 `lceda-pro` CLI 在 `AGPL-3.0-only` 下的对应源码（Corresponding Source）界定，确保合规无歧义。

---

## E. 发布 `v0.7.0` 之前必须完成的事项

1. 完成 **C 节** 的本人版权与 GitHub 远端历史核对。
2. 审阅当前工作区全部改动，按需补充源码 SPDX 头并在正式发版时将 `package.json` 与 `src/index.ts` 的 `TOOL_VERSION` 同步更新为 `0.7.0`。
3. 人工审核后执行 `git commit` 与 `git push`（本次审计按要求未提交、未推送）。
4. 若计划接收外部商业可再授权贡献，须在 **律师审核通过 `CLA-DRAFT.md` 并启用签署机制后** 再开放相关贡献合并。
5. 合并 `feat/v0.7.0-agent-core` 至 `main`，打 `v0.7.0` 标签，并在 GitHub Release Notes 中明确声明：`v0.6.1` 及以前版本继续适用 MIT License，自 `v0.7.0` 起采用 `AGPL-3.0-only` 与商业双重授权。
