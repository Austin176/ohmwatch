# README v1.2.0 封板更新清单（Update Notes）

> 本文件仅记录建议在 **v1.2.0 封板 PR** 中同步修改 `README.md` 与 `README.zh-CN.md` 的具体位置与替换口径，当前分支不直接改动根目录 README，以确保与并行分支零文件冲突。所有旧版截图均原样保留在 `docs/assets/` 中，不做覆盖或删除。

---

## 1. 建议新增/替换的门面实机截图链接

所有 4 张新版 `1440×900` 高清实机截图已生成并通过视觉与零报错验收（`console.error=0`、`pageerror=0`、`HTTP>=400=0`）：

| 新图路径 | 尺寸 / 状态 | 建议接入位置 |
|---|---|---|
| `docs/assets/v1.2-ui-overview-zh.png` | `1440×900` · 已验收 | `README.zh-CN.md`「真实产品演示 → 1. 双入口桌面工作台」左图（替换 `docs/assets/ui-overview-zh.png` 引用，保留旧文件不删） |
| `docs/assets/v1.2-ui-overview-en.png` | `1440×900` · 已验收 | `README.md` `See It In Action → 1. Dual-Entry Desktop Workbench` 左图（替换 `docs/assets/ui-overview-en.png` 引用，保留旧文件不删） |
| `docs/assets/v1.2-minidev-hd-zoom-dark.png` | `1440×900` · 已验收 | `README.md` & `README.zh-CN.md` 演示区新增或替换右图，展示深色模式下 CLI 重排 4096px MiniDev 原理图 1:1 放大对照弹窗（零倒插、零叠字） |
| `docs/assets/v1.2-fallback-topology-focus.png` | `1440×900` · 已验收 | `README.md` & `README.zh-CN.md` 新增「离线备用拓扑与全引脚按网聚焦」演示条目，展示 `+3V3`（19 脚）四分区避障走线 + 右侧紧凑双列引脚清单 + `U1` 完整料号详情 |

> 附：`docs/assets/asset-manifest.csv` 可在封板 PR 中追加上述 4 条 `v1.2-*` 资产记录（保留既有行不变）。

---

## 2. 建议同步刷新的版本号与基线数字

封板前合并并行分支（「外部试用反馈：底层接插件漏检规则」与「新对照样板」）并跑完最终 `npm test` + `npm run release:check` 后，在 `README.md` 与 `README.zh-CN.md` 同步更新以下位置：

| 位置 | 当前值（工作树 `a4c93e0`） | 封板 PR 建议更新值 |
|---|---|---|
| 顶部 Release Badge 与锚点链接 | `v1.1.0` | `v1.2.0`（链接指向 `v1.2.0` Release 与最终 `RELEASE_NOTES.md`） |
| 内置芯片系列档案 Badge 与章节标题 | `95 Profiles`（注：`v1.1.0` 为 `83`） | `95`（如封板前新增档案则按 `knowledge audit-builtin` 实测刷新 `TBD`） |
| 离线自动化测试基线（Scope Note / CLI 示例 / Benchmark 表） | `1,115`（`a4c93e0` 当前套件为 `1,123`：`1,120 pass / 3 optional-PDN skip`，装齐 PDN 依赖后 `1,123 / 1,123`） | 合并全部并行分支后按最终 `npm test` 实测结果刷新（`1,123+`，注明可选 PDN 依赖口径） |
| `What's New` / `核心升级亮点` 表格 | 展示 `v1.1.0` 升级表 + 顶部临时 `Version Scope Note` | 升级为 `What's New in v1.2.0` / `v1.2.0 核心升级亮点`（摘取 `docs/RELEASE_NOTES_v1.2.0-draft.md` 核心四支柱 + 合并后的 `TBD` 项），移除临时工作树差异说明框 |
| 演示区截图说明脚注 | `v1.0.0 local runs` | 更新为 `v1.2.0 local workbench captures (1440×900)` |
| `Download` / `下载` 表格 | `OhmWatch_1.1.0_x64_en-US.msi` 等 | 更新为 `v1.2.0` 正式包名、`SHA256SUMS.txt` 与 Release 链接，保留 `signed=false` SmartScreen 诚实说明 |
| `Real-Board Trial` 反馈渠道占位 | `[Owner confirmation pending...]` / `[待主人确认...]` | 如主人已拍板私信/直联渠道则同步替换，否则保留 GitHub Issue 入口 |
| `Roadmap` 表格 | `Current (v1.1.0)` / `Next (v1.1.x)` | 推进至 `Current (v1.2.0)`，将已落地的 PDF Grounded RAG、PR CI 模板与 95+ 档案标为已交付，诚实保留真实 API 在线评测、外部仓库 PR 实测与代码签名待完成状态 |

---

## 3. 封板 PR 合入前最后核对项

1. 确认 `docs/RELEASE_NOTES_v1.2.0-draft.md` 中全部 `[TBD]` 占位已替换为最终实测事实后再合入根目录 `RELEASE_NOTES.md` 或 `CHANGELOG.md`。
2. 确认所有新旧图片相对路径在 GitHub 渲染下均有效，且未删除任何 `docs/assets/` 既有文件。
3. 执行 `npm run release:versions`、`npm run typecheck`、`npm run typecheck --prefix ui`、`npm run build --prefix ui` 与 `npm test`，确保全绿后再打 tag 发布。
