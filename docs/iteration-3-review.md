# 迭代 3 开发与复查记录（Iteration 3 Review Log）

- **日期**：2026-12-04
- **对应版本**：`v0.4.0`
- **验证环境**：Windows x64 + Node.js v26.14.0 + 嘉立创EDA专业版 V4.1.123

---

## 一、 本轮完成内容

1. **补齐全部 3 套真实 `.eprj3` 可运行工程案例（满足赛事 >= 3 个测试案例硬指标）**
   - `examples/case1-555-charger`：Type-C + TP4056 + NE555 充电呼吸灯板（覆盖 Type-C CC 悬空、供电欠压、LED 无串联限流电阻、散热地焊盘悬空、孤立器件）。
   - `examples/case2-mcu-board`：STM32F103C8T6 + CH340C + AT24C256C 核心板（覆盖 `VDDA` 误接 `5V` 过压、`UART_5V_TX` 3.3V↔5V 跨电压域直连、`I2C_SCL`/`I2C_SDA` 缺失上拉、磁盘 `.esch2` 未编号电容 `?[CL05B104KO5NNNC]`）。
   - `examples/case3-buck-power`：AMS1117-3.3 电源与真实 PCB 违规板（原理图含 `12V` 轨接 `10V` 电容 `C1` 降额不足、`3V3` 轨 `C2` 对照组零误报、立创扩展库电阻 `R1(C7463372)`；`pcb1.epcb2` 绘制真实 `BOARD_OUTLINE` 板框及异网间距不足/贴近板框走线，打通非空版图自动执行 `PCB_Drc.checkDetailed`）。

2. **实现 `ohmwatch fix` CLI 自动修复与独立二次扫描复验闭环**（`src/fixer/autoFixer.ts`）
   - 默认在 `.ohmwatch-tmp/fixed-<name>` 副本上执行无头修复并同步修正 `.eprj3` 内部 `name` 字段，不污染原工程（支持 `--out-project` 指定输出目录或 `--in-place` 原地修复）。
   - 采用“按引脚相对器件中心外法线方向引出短线”策略，防止自动补线穿过元件本体误触相邻引脚。
   - 支持 **4 类工程缺陷自动修复**：
     1. `DFM-UNANNOTATED-DESIGNATOR`：自动推算前缀并分配不冲突位号；
     2. `PROTO-USBC-CC-PULLDOWN`：自动检索并放置两颗独立立创基础库 `5.1kΩ 0603 (C23186)` 电阻连接 `CC1/CC2 -> GND`；
     3. `PROTO-I2C-MISSING-PULLUP`：自动检索并放置立创基础库 `4.7kΩ 0603 (C23162)` 电阻将 `SDA/SCL` 上拉至逻辑电源轨；
     4. `ELEC-IC-UNCONNECTED-POWER`：对已接 `GND` 芯片的悬空底部散热焊盘（`EP/PAD`）自动补线接地。
   - 修复保存后，调用独立的 `collectSnapshotFromEprj3` 重新扫描输出工程，生成修复前后量化对比报告。

---

## 二、 复查中发现并解决的问题

- **内嵌脚本模板字符串正则转义缺陷**：初版 `autoFixer.ts` 在反引号模板字符串内直接书写了 `/^u\d+/i` 与 `/^r\d+/i`，TypeScript 将 `\d` 转义为字符 `d`（变成匹配 `ud+`），导致 `fix:case1` 首次实测时跳过了 `U2.EP(#9)` 的散热焊盘接地修复。在复查实测输出时当场定位并将三处反斜杠修正为 `\\d`，重跑 `fix:case1` 后确认 3 项补丁全部生效、`U2.EP(#9)` Critical 缺陷成功归零。
- **PCB 违规可读性增强**：实测 `case3-buck-power` 的 `IPCB_DrcViolation` 发现 `explanation` 字段仅返回规则集名（如 `copperThickness1oz`），遂改为提取 `errorType + obj1Type↔obj2Type + @(x,y)mil` 物理坐标，直观展示 `Track↔Track` 与 `Board Outline↔Track` 违规位置。

---

## 三、 全量实测结果汇总

- `npm test`：**6/6** 测试全部通过（含 3 套 `.eprj3` 清单与 `ground-truth.json` 完整性单测）。
- `npm run scan:case1` / `scan:case2` / `scan:case3`：3 套真实 `.eprj3` 工程无头只读扫描全部命中预期规则（共覆盖全部 10 大确定性规则族 + 真实 `PCB_Drc` 6 项违规），零误报、原工程文件零修改。
- `npm run fix:case1`：自动执行 3 项修复，独立复验缺陷 **5 → 3**（Critical 1 → 0）。
- `npm run fix:case2`：自动执行 3 项修复，独立复验缺陷 **5 → 2**（可自动修复项 100% 清零）。

---

## 四、 剩余最后一步

- 工程底座、3 套 `.eprj3` 真实案例、10 类规则 + PCB DRC、CLI 自动修复复验闭环与多模型评测器已全部收口；仅剩最后填入有效大模型 API Key 执行 `npm run bench` 并将实测通过的模型厂商记录写入 `reports/` 与 `README.md`。
