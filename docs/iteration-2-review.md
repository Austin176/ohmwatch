# 迭代 2 开发与复查记录（Iteration 2 Review Log）

- **日期**：2026-12-04
- **对应版本**：`v0.3.0`
- **验证环境**：Windows x64 + Node.js v26.14.0 + 嘉立创EDA专业版 V4.1.123

---

## 一、 本轮完成内容

1. **`.eprj3` 无头只读副本加载器与 `.esch2` 源码未编号扫描器**（`src/collector/eprj3Loader.ts`、`src/cli/lceda.ts`）
   - 支持直接传入 `.eprj3` 文件或工程目录（`--project <path>`），先调用 `lceda-pro format validate` 校验 `.esch2`/`.epcb2` 源码记录流，并直接从磁盘 `.esch2` 的 `SCH_PAGE` 记录中解析 `Designator` 为 `null`/空/`?` 的未编号元件（解决了无头调用 `getNetlist` 前元件 `Unique ID` 为空、后自动分配位号导致漏检未编号元件的问题）。
   - 将工程克隆至本地隔离临时目录 `.ohmwatch-tmp` 后通过 `lceda-pro open --path <staged> --headless true` 启动隐藏渲染会话采集全工程 `JLCEDA` v2 网表与 DRC，结束后自动销毁无头会话并清理临时目录。
   - 修复了 `lceda-pro session list` 包含 `status: "closed"` 历史会话的问题，新增 `onlyAlive` 过滤防止误连已关闭会话。

2. **多厂商大模型跨手册语义审查与反幻觉锚定**（`src/llm/provider.ts`、`src/analyzer/semanticAudit.ts`）
   - 零外部依赖实现 `openai-compatible`（DeepSeek / 通义千问 / OpenAI / Kimi / 智谱 / Ollama 等）、`anthropic`、`gemini` 三套原生 HTTP 协议适配。
   - 将元件型号、供电范围、引脚拓扑及第一层已检出项压缩编码后送入大模型挖掘跨手册外围隐患，并通过 `verifyAndNormalizeSemanticFindings()` 强制核验返回位号是否真实存在于工程快照中，自动拦截并计数虚构位号（`hallucinationDroppedCount`）。

3. **多模型兼容性评测运行器与首个仓库内置 `.eprj3` 案例**（`src/bench/runner.ts`、`examples/case1-555-charger`）
   - 将实景连线的 `case1-555-charger` 工程（脱敏检查确认无个人隐私信息）及配套基准真值表 `ground-truth.json` 纳入仓库，可通过 `npm run scan:case1` 一键无头复现。
   - 实现 `npm run bench`：严格按赛事计分规则按厂商去重计数，并显式排除 `mock` 测试通道。

---

## 二、 实测验证结果

1. **原工程零改动证明（SHA-256 字节级对比）**：
   - 对含未编号器件的 `ReadOnlyTest` 执行扫描前后全目录文件 SHA-256 对比，结果 `HASH_IDENTICAL=True`、`TMP_CLEANED=True`，同时准确检出 `?[NE555P]` 未编号位号。
2. **内置案例一键无头复现（`npm run scan:case1`）**：
   - 无需手动打开嘉立创EDA图形界面，直接检出 5 项预期高危缺陷（`U2.EP(#9)` 悬空、`USBC1.CC1/CC2` 缺 5.1kΩ 下拉、`U1` 接 `3V3` 欠压、`LED1` 直连电源与地无串联限流电阻、`R1` 孤立）。
3. **单元测试全量通过（`npm test`）**：
   - 共 5 组测试套件（含规则回归、JSON 代码块剥离、虚构位号 `U99` 反幻觉拦截、多模型同厂商去重与 `mock` 剔除），5/5 全部通过。

---

## 三、 诚实披露的待完成项（下一轮迭代目标）

1. **真实大模型 API 实测记录待落盘**：本机环境变量中旧 `DASHSCOPE_API_KEY` 实测返回 HTTP 401，本轮仅用单测桩验证了 `semanticAudit` 与 `bench` 链路，未在 README 填入任何未经实测通过的模型厂商记录。提供有效 API Key 后即可一键跑出真实报告。
2. **还需补齐 Case 2 与 Case 3 两个 `.eprj3` 真实工程**（含真实 PCB 版图违规以实测验证 `IPCB_DrcResult` 链路），以满足赛事“至少 3 个可运行测试案例”的硬性要求。
3. **CLI 自动修复与二次复验闭环（`fix` 子命令）** 尚未实现，将在迭代 3 落地。
