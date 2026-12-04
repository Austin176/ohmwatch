# 迭代 4 开发与复查记录（Iteration 4 Review Log）

- **日期**：2026-12-04
- **对应版本**：`v0.5.0`
- **验证环境**：Windows x64 + Node.js v26.14.0 + 嘉立创EDA专业版 V4.1.123

---

## 一、 迭代前排查发现的问题

1. **`format validate` 误将跨文件提示计入问题数**：实测 `lceda-pro format validate` 返回的统计结构为 `summary: { error, warning, info }` 而非 `total/errorCount`，此前回退读取 `problems.length` 把 `info`（跨文档引用提示）计入 `FormatProblems`。已修正为只统计 `error` 级错误（3 套内置工程 `FormatProblems` 均为 `0`）。
2. **多档位与单上限供电电压解析盲区**：实测立创商城器件中，`CH340C` 的供电字段为 `"3.3V；5V"`（中文分号分隔），`AMS1117-3.3` 为 `"15V"`（单最大输入值），原区间正则无法覆盖。已在 `parseSupplyRange()` 中补齐三类格式支持并添加单测。
3. **`ELEC-LED-CURRENT-LIMIT` 标记 `autoFixable: true` 但未实现修复**：已补齐破线串联 `1kΩ (C21190)` 限流电阻自动修复，消除了扫描标记与 `fix` 实现的不一致。

---

## 二、 本轮新增核心能力

1. **跨规格书引脚与热降额约束引擎**（`src/datasheet/specs.ts`）
   - 内置并支持从工程 `datasheets/*.json` 扩展器件规格书约束模型，实测覆盖 `DS-TP4056-PROG-OPEN`、`DS-NE555-RESET-FLOAT`、`DS-STM32-BOOT0-FLOAT`、`DS-CH340-V3-DECOUPLE` 与 `DS-LDO-THERMAL-DISSIPATION`（基于 SOT-223 `RθJA≈90°C/W` 核算压差功耗温升），审查报告自动关联立创/官方 `datasheetUrl` 链接，同时将规格书摘要注入第二层大模型提示词。
2. **原理图 LED 串联限流修复 + PCB 物理间距/板框走线自动推挤修复**（`src/fixer/autoFixer.ts`）
   - **Fix 5（原理图）**：自动移除 LED 电源直连线段，插入立创基础库 `1kΩ 0603 (C21190)` 限流电阻并建立独立限流网络 `LED1_LIM`。
   - **Fix 6（PCB 版图）**：解析 `BOARD_OUTLINE`（层 11）包围盒与 `IPCB_DrcViolation`，自动将贴边违规走线内推至 `>=0.6mm` 安全边距，并将异网平行过近走线推开至安全中心距。
   - **幂等性实测验证**：对 `fixed-case1-555-charger` 再次执行 `--in-place` 修复，`Applied Patch Actions: 0`，不会重复叠加元件或导线。
3. **标准 stdio MCP Server + `SKILL.md` + Markdown 审图报告导出**
   - 新增 `src/mcp/server.ts`（`npm run mcp` 暴露 `ohmwatch_doctor`、`ohmwatch_scan`、`ohmwatch_fix` 三个标准工具）、仓库根目录 `SKILL.md` 以及 `src/report/markdown.ts`（`--out-md`）。

---

## 三、 实测验证结果

- `npm test`：**9/9** 单元测试全部通过。
- `npm run fix:case1`：执行 4 项修复动作，缺陷 **7 → 4**；二次幂等执行动作数为 **0**。
- `npm run fix:case2`：执行 3 项修复动作，缺陷 **7 → 4**。
- `npm run fix:case3`：执行 2 项 PCB 走线推挤动作，PCB 违规 **6 → 4**（全部 `Safe Spacing` 间距与板框违规清零）。
