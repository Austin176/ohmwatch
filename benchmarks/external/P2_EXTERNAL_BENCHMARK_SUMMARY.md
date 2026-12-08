# OhmWatch P2 外部第三方开源工程实测汇总（6 块跨板型真板）

> **评测原则**：全部 6 块工程均来自 GitHub 第三方作者（非 OhmWatch 作者设计），经本机 `lceda-pro.exe` 无头导入转换为 `.eprj3` 存放于本地 gitignored 目录 `benchmarks/external/<case-id>/source/`。
> **核心目标（P2）**：持续压低真实工程误报率、把高频致命硬件缺陷沉淀为确定性规则与受控规格书约束。

---

## 一、6 块外部开源工程实测总表（P2-3 终态）

| Case ID | 来源仓库（非本人） | 板型 | 元件 / 网络 | 内置规格书命中 IC | 可操作告警（TP / FP） | 确定性命中的真实独立缺陷 |
| --- | --- | --- | :---: | :---: | :---: | --- |
| `ext-01-mppt-charger` | `keith06388/mpptcharger2` | 太阳能 MPPT 充电板（BQ25622E + ATtiny1616 + XC6206 + OLED） | `30 / 22` | `3` | **`4 TP / 0 FP`** | `EXT01-ERR-01`（`C1` 单端悬空）、`EXT01-ERR-02`（`BQ25622 ILIM` 悬空）、**`EXT01-ERR-03`（`BQ25622.REGN` 违规给 `XC6206` 供电）** |
| `ext-02-usbhub` | `FrankYanhanSun/USBhub` | SL2.1A 4 口 USB 2.0 Hub（Clean 基线） | `29 / 20` | `1` | **`0 TP / 0 FP`**（0 告警） | —（Clean 板，验证零误报） |
| `ext-03-dsp-power` | `Epiphany-Leave/Switching-power-experimental-platform` | TI C2000 F280039C 开关电源实验平台 | `62 / 65` | `4` | **`6 TP / 0 FP`** | `EXT03-ERR-01`（`U6 TLV75733` 输入电容 `200nF < 1µF`）、**`EXT03-ERR-02`（`C29`/`C30` 1nF 超 DAC `100pF` 上限）**、**`EXT03-ERR-03`（`C16` 钽电容误用于内核 `VDD` 稳压轨）** |
| `ext-04-mindpaw` | `ace-trump-tech/MindPaw`（2830⭐） | ESP-12F 机器人主控板（双 AMS1117 + 舵机接口） | `40 / 19` | `2` | **`5 TP / 0 FP`** | `EXT04-ERR-01`（`U4`/`U5`/`SPK1` 留在 BOM 中但全部引脚未连线） |
| `ext-05-f4-fc` | `0xC0FFEE-ZY/Hardware-F4_Flight-Controller-ESC` | STM32F405 无人机飞控（TPS5450 Buck + 3×SC662K + MPU-6500 + BMP280 + W25Q128） | `92 / 85` | `8` | **`3 TP / 0 FP`** | `EXT05-ERR-01`（**CRITICAL**：TPS5450 续流二极管 `D2 SS56` 正负极反接 `A->PH, K->GND`） |
| `ext-06-flarm-usb` | `rikvdb229/FLARM-USB-Updater`（CERN-OHL-S-2.0） | FT232RL + MAX3232 + MT3608 12V 升压 USB 适配器（Clean 基线） | `35 / 29` | `4` | **`1 TP / 0 FP`**（仅 3 颗扩展库电阻降本提示） | —（Clean 板，验证零误报） |
| **合计（6 块外部板）** | **6 个独立开源作者** | **电源 / Hub / DSP / IoT / 飞控 / 升压接口** | **`288 / 240`** | **`22` 颗 IC** | **`19 TP / 0 FP`（精确率 `100.0%`）** | **`8 / 8 (100.0%)` 独立审图缺陷确定性命中** |

> 注：表格中「可操作告警」统计不含 `low` 级别的信息性盲区声明 `ELEC-POWER-COVERAGE-NOTICE`（该条按诚实原则主动披露不含电压数值的网络如 `VBAT`/`VDD` 未被过压检查覆盖）。

---

## 二、阶段演进对比

| 阶段 | 外部样本数 | 外部确定性精确率 | 外部独立缺陷确定性召回 | 内置验证规格书数 | 累计消灭的真实工程误报类型 |
| --- | :---: | :---: | :---: | :---: | --- |
| P1 基线（P2 前） | 3 | `2 / 7 (28.6%)` | `0 / 6 (0.0%)` | 5 | — |
| P2-1 | 3 | `5 / 5 (100.0%)` | `2 / 6 (33.3%)` | 17 | 5 类（`.esch2` 图框/电源符号、`VCC+5V`/`A3V3`/`D3V3`、I2C `VDD` 上拉、晶振误判电容、基准源 `VREF` 跨电压域） |
| P2-2 | 6 | `15 / 15 (100.0%)` | `5 / 8 (62.5%)` | 27 | 8 类（再增 3 类：机械螺丝/安装孔孤立件、多脚/「不带LED」连接器误判 LED、`+3V3_MCU`/`FT_3V3`/`V3V3`/`VUSB`/`V12_OUT` 电源轨命名） |
| **P2-3** | **6** | **`19 / 19 (100.0%)`** | **`8 / 8 (100.0%)`** | **27** | **9 类**（再修复 1 类隐蔽误分类：带 `@100kHz`/`@100MHz` ESR/阻抗测试频率描述的电容与磁珠误判晶振；新增 3 类跨芯片家族通用规格书规则 `DS-INTERNAL-LDO-EXTERNAL-LOAD`、`DS-PIN-CAP-LOAD-EXCEEDED`、`DS-VREG-CAP-DIELECTRIC-ESR`） |

---

## 三、P2-3 攻克的最后 3 条外部独立缺陷（及下一阶段外推方向）

1. ~~`EXT01-ERR-03`（`ext-01`）~~ → **已通用化覆盖（`DS-INTERNAL-LDO-EXTERNAL-LOAD`）**：覆盖 BQ25622 `REGN`、CH340(5V) `V3`、SL2.1A `VDD33/VDD18`、MPU6500 `REGOUT`、STM32F4 `VCAP` 五大芯片家族，检出内部自用稳压引脚违规为外部 IC/LDO 供电。
2. ~~`EXT03-ERR-02`（`ext-03`）~~ → **已通用化覆盖（`DS-PIN-CAP-LOAD-EXCEEDED`）**：覆盖 TI F280039C 缓冲 DAC（`100pF` 上限）与 STM32F4 DAC（`50pF` 上限），检出模拟输出引脚直挂过大容性负载。
3. ~~`EXT03-ERR-03`（`ext-03`）~~ → **已通用化覆盖（`DS-VREG-CAP-DIELECTRIC-ESR`）**：覆盖 TI F280039C `VDD`、STM32F4 `VCAP`、RP2040 `VREG_VOUT` 三大 MCU/DSP 家族，检出内核内部 VREG 稳压轨误用高 ESR 钽/电解电容（并顺带修复立创库 `ESR:3Ω@100kHz` 描述被误判晶振的隐蔽缺陷）。

> **防过拟合提示**：当前 6 块外部板上的 8 条已知独立缺陷已全部确定性召回；下一阶段如需继续验证 P2 规则泛化能力，应优先引入**全新的第三方外部开源工程**（如 CAN 总线、电机驱动/H 桥、多路开关电源板）建立新盲测集，而非仅在现有 6 板上复测。
