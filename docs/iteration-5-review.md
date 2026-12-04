# 迭代 5 开发与复查记录（Iteration 5 Review Log）

- **日期**：2026-12-05
- **对应版本**：`v0.6.0`
- **验证环境**：Windows x64 + Node.js v26.14.0 + 嘉立创EDA专业版 V4.1.123

---

## 一、 本轮完成内容

1. **安全隔离工作区与路径护栏**（`src/security/workspace.ts`、`src/fixer/autoFixer.ts`、`src/mcp/server.ts`）
   - 新增工作区隔离校验：创建唯一隔离副本时拒绝重叠工作区根目录、拒绝工程内部 symlink/junction 逃逸，防止路径穿越或误删已有目录。
   - 在 `autoFixer` 与 MCP `ohmwatch_fix` 工具入口加固 `inPlace` / `outProjectDir` 危险参数拦截。
2. **规则精度升级：离散电压轨与电容差分耐压校验**（`src/analyzer/rules.ts`、`src/datasheet/specs.ts`）
   - `parseSupplySpec` 显式区分连续工作区间（`operatingRange`）、离散多档位供电（`discreteRails`，拒绝落入中间非法电压）与单最大耐压（`maxOnly`）。
   - 电容耐压降额校验升级为计算两引脚间的真实电位差（`differential voltage`），消除浮地或非零参考电位下的误报。
3. **语义审查去重与严格一对一基准评测**（`src/analyzer/semanticAudit.ts`、`src/bench/runner.ts`、`examples/*/ground-truth.json`）
   - 跨层去重：自动过滤大模型语义结果中与第一层确定性规则重复的发现。
   - 严格评测判定：禁止“空模型输出蹭第一层规则过关”，语义检查强制一对一匹配；同步完善 Case 1~3 的 `ground-truth.json` 评测基准。

---

## 二、 实测验证结果

- `npm test`：**14/14** 单元测试全部通过（新增工作区沙箱安全、离散电压轨/差分耐压、跨层去重与一对一基准匹配测试）。
- `npm run scan:case1`：无头只读扫描正常通过，原工程零改动。
