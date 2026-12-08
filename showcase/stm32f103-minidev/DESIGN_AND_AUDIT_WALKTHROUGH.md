# STM32F103C8T6 开发板从零绘制到 OhmWatch 全流程检测实录

> **板卡名称**：`OhmWatch STM32F103 MiniDev`（55 mm × 36 mm 2 层板，嘉立创 EDA 专业版 V4.1.126）
> **检测工具**：`OhmWatch v0.6.1`（`.eprj3` 工程目录扫描 + `.epro2` 单文件直扫 + 只读 Agent 四阶段审查）
> **方法论声明**：本目录为自画端到端工作流验证与产品 Dogfooding 案例，**不计入** `benchmarks/external/` 的第三方开源板客观基准集。

---

## 1. 全流程对比总览

| 阶段指标 | Rev 1.0 初版（审查前） | Rev 2.0 终版（修复后） | 说明 |
| --- | :---: | :---: | --- |
| 器件总数 / 独立网络数 | `27` 器件 / `23` 网络 | `33` 器件 / `25` 网络 | 新增 `C1`, `C8`, `R3`, `R5`, `R7`, `R8`，规范 `R4` 位号 |
| `.esch2` 格式校验 | `0` 错误 | `0` 错误 | `lceda-pro format validate` 零错误 |
| 原生原理图 ERC / PCB DRC | SCH `PASS` / PCB **20 项违规** | SCH `PASS` / PCB **`0` 项违规** | 消除 `SW1`/`J3` 干涉，全网 100% 布通 + 双面 GND 覆铜 |
| OhmWatch `.eprj3` 扫描 | **9 项（2C / 5H / 2M / 0L）** | **`0` 项（0C / 0H / 0M / 0L）** | 9 项真实缺陷 100% 检出、0 误报、终版全部清零 |
| OhmWatch `.epro2` 直扫 | **9 项（完全一致）** | **`0` 项（完全一致）** | 源 `.epro2` SHA-256 前后零改动，临时目录 0 残留 |

---

## 2. Rev 1.0 初版绘制关键图片

- **初版原理图（高清导出）**：
  ![Rev 1.0 初版高清原理图](./images/01_rev1_schematic.png)
- **初版 PCB 布局与飞线**：
  ![Rev 1.0 PCB 布局与飞线](./images/02_rev1_pcb_placement.png)
- **初版 PCB 2D 阻焊仿真预览**：
  ![Rev 1.0 PCB 2D 阻焊仿真](./images/03_rev1_pcb_2d.png)
- **初版 PCB 3D 实物渲染预览**：
  ![Rev 1.0 PCB 3D 渲染](./images/04_rev1_pcb_3d.png)

---

## 3. OhmWatch 对初版的检测结果

- **`.eprj3` 扫描报告**：[rev1_eprj3_scan.md](./reports/rev1_eprj3_scan.md) / [rev1_eprj3_scan.json](./reports/rev1_eprj3_scan.json)
- **`.epro2` 单文件直扫报告**：[rev1_epro2_scan.md](./reports/rev1_epro2_scan.md) / [rev1_epro2_scan.json](./reports/rev1_epro2_scan.json)
- **源 `.epro2` SHA-256 零改动校验**：`9828D86D577C9CD5447DD31BD3969B70809B8B9799EC1CD9E488001F2ADB72EF`（前后完全一致）

检出全部 **9 项真实问题（0 误报）**：
1. `[CRITICAL]` `ELEC-CROSS-VOLTAGE-DOMAIN` — `U2(5V)` 与 `U1(3.3V)` 在 `UART1_RX` 跨电压域直连
2. `[CRITICAL]` `ELEC-CROSS-VOLTAGE-DOMAIN` — `U2(5V)` 与 `U1(3.3V)` 在 `UART1_TX` 跨电压域直连
3. `[HIGH]` `ELEC-LED-CURRENT-LIMIT` — `LED1` 直连 `+3V3` 与 `GND` 缺少限流电阻
4. `[HIGH]` `DFM-PCB-DRC-VIOLATION` — PCB DRC 20 项违规（`SW1`/`J3` 焊盘与钻孔干涉 + 未闭合 GND 孤岛）
5. `[HIGH]` `DS-LDO-INPUT-CAP-INSUFFICIENT` — `U3(AMS1117-3.3)` 输入端 `+5V` 总容值仅 `200nF < 1µF`
6. `[HIGH]` `DS-CH340-V3-DECOUPLE` — `U2(CH340C)` 在 5V 供电下 `V3(#4)` 引脚悬空
7. `[HIGH]` `DS-STM32-BOOT0-FLOAT` — `U1(STM32F103C8T6)` `BOOT0(#44)` 引脚悬空
8. `[MEDIUM]` `PROTO-I2C-MISSING-PULLUP` — `I2C1_SCL` 缺少上拉电阻
9. `[MEDIUM]` `PROTO-I2C-MISSING-PULLUP` — `I2C1_SDA` 缺少上拉电阻

> **Dogfooding 发现的潜在采集改进点**：嘉立创 EDA 专业版 V4.1.126 系统库电容耐压字段名为 `Voltage Rating`（如 `50V`），当前 `src/collector/lcedaCollector.ts` 仅读取 `Voltage Rated` / `Voltage - Rated` / `Rated Voltage`（靠 `displayName` 兜底解析成功），后续 P2-3 可顺手补齐该字段映射。

---

## 4. Rev 2.0 终版修订关键图片与复扫结果

依据 OhmWatch 报告逐条完成修复：CH340C 切换原生 3.3V 供电（`VCC`/`V3` 同接 `+3V3` + 双 `100nF` 退耦 `C7`/`C8`）、补 `C1`（`10µF 25V` LDO 输入滤波）、补 `R3`（`1kΩ` LED1 限流）、补 `R5`（`10kΩ` BOOT0 下拉）、补 `R7`/`R8`（`4.7kΩ` I2C 上拉）、规范 `R4` 编号、重构无干涉布局并全网 100% 布通 + 双面 GND 覆铜（`0` PCB DRC 违规）。

- **终版原理图（高清导出）**：
  ![Rev 2.0 终版高清原理图](./images/05_rev2_schematic.png)
- **终版 PCB 全网布线与双面覆铜**：
  ![Rev 2.0 PCB 布线与覆铜](./images/06b_rev2_pcb_layout.png)
- **终版 PCB 2D 阻焊仿真成品图**：
  ![Rev 2.0 PCB 2D 成品](./images/06_rev2_pcb_2d.png)
- **终版 PCB 3D 实物渲染成品图**：
  ![Rev 2.0 PCB 3D 成品](./images/07_rev2_pcb_3d.png)

**OhmWatch 终版双模式复扫结果（`0` 告警全清零）**：
- `.eprj3` 扫描报告：[rev2_eprj3_scan.md](./reports/rev2_eprj3_scan.md) — `total=0 (critical=0, high=0, medium=0, low=0)`，`PCB=passed (violations=0)`
- `.epro2` 直扫报告：[rev2_epro2_scan.md](./reports/rev2_epro2_scan.md) — `total=0`，源 `.epro2` SHA-256 前后零改动（`150834446B1078F2AEDCE7628D84FF080D8BB40D5C1D6D8A94FE0F5F23859636`），临时目录残留 `0`。
