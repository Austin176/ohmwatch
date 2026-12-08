# OhmWatch 硬件工程审查报告 — STM32F103_MiniDev_Rev1

- **工具版本**：`OhmWatch v0.6.1` (`eprj3-readonly-stage`)
- **采集时间**：`2026-12-08T04:04:11.904Z`
- **工程规模**：器件 27 个 · 网络 23 条（网表源：`jlceda_netlist_v2`）
- **嘉立创原生 DRC**：原理图 `PASS` (9 项 · 严格模式 `FAIL`) · PCB `failed` (20 项违规) · 格式错误 0 项 / 警告 403 项
- **采集覆盖范围**：板 1/1 · 原理图页 1/1

## 风险统计汇总

| 总计 | Critical | High | Medium | Low | 支持 CLI 自动修复 |
| --- | --- | --- | --- | --- | --- |
| **9** | 2 | 5 | 2 | 0 | 0 |

## 审查问题明细

### 1. [CRITICAL] `ELEC-CROSS-VOLTAGE-DOMAIN` — 不同供电电压域 IC 信号线直接互联（电平冲突/IO 击穿风险）
- **涉事器件**：`U2, U1`
- **涉事网络/引脚**：`UART1_RX`
- **判定依据**：信号网络 UART1_RX 同时直连了 U2(5V) 与 U1(3.3V)，供电域无交集且最小压差达 1.7V。
- **修改建议**：请确认低压侧引脚是否支持 5V-Tolerant，否则必须增加电平转换芯片或电阻分压/钳位保护。
- **受控自动修复**：需人工设计决策

### 2. [CRITICAL] `ELEC-CROSS-VOLTAGE-DOMAIN` — 不同供电电压域 IC 信号线直接互联（电平冲突/IO 击穿风险）
- **涉事器件**：`U2, U1`
- **涉事网络/引脚**：`UART1_TX`
- **判定依据**：信号网络 UART1_TX 同时直连了 U2(5V) 与 U1(3.3V)，供电域无交集且最小压差达 1.7V。
- **修改建议**：请确认低压侧引脚是否支持 5V-Tolerant，否则必须增加电平转换芯片或电阻分压/钳位保护。
- **受控自动修复**：需人工设计决策

### 3. [HIGH] `ELEC-LED-CURRENT-LIMIT` — LED 两端直连电源与地（缺少串联限流电阻）
- **涉事器件**：`LED1`
- **涉事网络/引脚**：`+3V3, GND`
- **判定依据**：检测到 LED LED1 引脚直接接入了 +3V3 与 GND，回路中未串联限流电阻。
- **修改建议**：请确认 LED 正向压降 Vf、目标电流 I 与电阻功耗后，按简化直流模型 R=(Vdrive-Vf)/I 串联合适限流电阻。
- **受控自动修复**：需人工设计决策

### 4. [HIGH] `DFM-PCB-DRC-VIOLATION` — PCB DRC 检测到 20 项物理/工艺违规
- **涉事对象类型**：`SMD Pad↔SMD Pad, SMD Pad↔TH Pad, SMD Pad↔Hole, TH Pad, SMD Pad`
- **判定依据**：Safe Spacing[copperThickness1oz] SMD Pad↔SMD Pad@(978.308,161.934)mil | Safe Spacing[copperThickness1oz] SMD Pad↔SMD Pad@(972.2049999999999,278.06600000000003)mil | Safe Spacing[copperThickness1oz] SMD Pad↔TH Pad@(1237.2617592981846,161.934)mil | Safe Spacing[copperThickness1oz] SMD Pad↔Hole@(1248.0705,155)mil | No Connection[Common] TH Pad@(1170,155)mil（仅显示前 5 项，共 20 项）
- **修改建议**：V0.6.1 仅提供 PCB 规则审查建议（不自动推挤高速/阻抗/铜皮/走线），请在嘉立创EDA PCB 编辑器中人工调整线距、线宽或板框间距并重新运行完整 DRC。
- **受控自动修复**：需人工设计决策

### 5. [HIGH] `DS-LDO-INPUT-CAP-INSUFFICIENT` — 规格书约束违规：LDO 输入端退耦总容值不足（200nF < 1µF）
- **涉事器件**：`U3, C2, C7`
- **涉事网络/引脚**：`+5V`
- **判定依据**：[AMS1117 Datasheet §Thermal Considerations (SOT-223 RθJA≈90°C/W)] U3(AMS1117-3.3) 输入电源轨 +5V 对地总电容仅 200nF（C2(100nF) + C7(100nF)），低于芯片规格书推荐最小输入电容 ≥1µF，负载阶跃或长走线供电时易引发输入跌落或稳压振荡。
- **修改建议**：请在 U3 的 VIN 与 GND 之间就近放置至少一颗 ≥1µF 低 ESR 陶瓷电容（X5R/X7R，耐压满足 ≥1.5x 降额）。
- **器件规格书**：[查看立创/官方 Datasheet](https://item.szlcsc.com/datasheet/AMS1117-3.3/6652.html)
- **受控自动修复**：需人工设计决策

### 6. [HIGH] `DS-CH340-V3-DECOUPLE` — 规格书约束违规：CH340 在 5V 供电下 V3 内部稳压输出脚悬空
- **涉事器件**：`U2`
- **涉事网络/引脚**：`U2.V3(#4)`
- **判定依据**：[WCH CH340 Datasheet §5 Power Supply (V3 Pin)] U2(CH340C) 的 V3(#4) 引脚悬空。当 VCC 接 5V 时，芯片内部 3.3V LDO 通过 V3 引脚供电给 USB 收发器，V3 悬空会导致枚举失败，误接 5V 可能损坏内部稳压器。
- **修改建议**：在 CH340 的 V3 引脚与 GND 之间就近连接一颗 100nF (0.1uF) 退耦电容。
- **器件规格书**：[查看立创/官方 Datasheet](https://item.szlcsc.com/datasheet/CH340C/85852.html)
- **受控自动修复**：需人工设计决策

### 7. [HIGH] `DS-STM32-BOOT0-FLOAT` — 规格书约束违规：STM32 BOOT0 启动模式选择脚悬空
- **涉事器件**：`U1`
- **涉事网络/引脚**：`U1.BOOT0(#44)`
- **判定依据**：[ST AN2586 §4.1 Boot Configuration (BOOT0)] U1(STM32F103C8T6) 的 BOOT0(#44) 引脚悬空。上电复位第 4 个 SYSCLK 上升沿锁存 BOOT0 电平，引脚高阻悬空会导致随机进入内置 Bootloader 无法运行用户固件。
- **修改建议**：将 BOOT0 串联 10kΩ 下拉电阻至 GND（若需 ISP 升级可预留跳线至 3V3）。
- **器件规格书**：[查看立创/官方 Datasheet](https://item.szlcsc.com/datasheet/STM32F103C8T6/9243.html)
- **受控自动修复**：需人工设计决策

### 8. [MEDIUM] `PROTO-I2C-MISSING-PULLUP` — I2C 总线网络未检测到上拉电阻
- **涉事器件**：`U1, J2`
- **涉事网络/引脚**：`I2C1_SCL`
- **判定依据**：检测到 I2C 信号网络 I2C1_SCL，但未发现两端分别连接该信号与合法 I/O 正电源轨的上拉电阻。
- **修改建议**：请确认总线 I/O 电压域、速率模式与总线电容 Cb 后，按 NXP UM10204 公式 Rp_min=(Vpullup-VOLmax)/IOL、Rp_max=tr/(0.8473*Cb) 选型上拉电阻（未知电源域切勿盲目接 3.3V）。
- **受控自动修复**：需人工设计决策

### 9. [MEDIUM] `PROTO-I2C-MISSING-PULLUP` — I2C 总线网络未检测到上拉电阻
- **涉事器件**：`U1, J2`
- **涉事网络/引脚**：`I2C1_SDA`
- **判定依据**：检测到 I2C 信号网络 I2C1_SDA，但未发现两端分别连接该信号与合法 I/O 正电源轨的上拉电阻。
- **修改建议**：请确认总线 I/O 电压域、速率模式与总线电容 Cb 后，按 NXP UM10204 公式 Rp_min=(Vpullup-VOLmax)/IOL、Rp_max=tr/(0.8473*Cb) 选型上拉电阻（未知电源域切勿盲目接 3.3V）。
- **受控自动修复**：需人工设计决策
