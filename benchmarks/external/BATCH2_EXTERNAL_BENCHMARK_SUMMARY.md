# OhmWatch Batch 2 外部第三方开源工程盲测与双引擎实测报告（`v1.1.0`）

> **防过拟合与数据隔离声明**：
> 1. 本次 Batch 2 引入的 6 块工程均来自 GitHub 独立第三方开源作者（显式 SPDX 协议，与 Batch 1 `ext-01..06` 及 `corpus-p3` 零重叠），源工程文件存放在本地 `.gitignore` 忽略目录 `benchmarks/external/ext-07..12/source/` 中，**绝不入库**。
> 2. 6 块工程在冻结时即严格划分为 **Dev 调优集（`ext-07..09`，3 块）** 与 **Holdout 盲测集（`ext-10..12`，3 块）**。开封扫描 `ext-10..12` 后**严禁**回头修改任何确定性规则、分类器、解析器或内置器件规格书库；Dev 与 Holdout 指标**严格分表统计，绝不混算**。
> 3. 开封后所有 `src/` 变更仅限 AI 工具接口、网关信封与大模型预算兼容性（[`src/llm/schemas/llmResponseSchema.ts`](../../src/llm/schemas/llmResponseSchema.ts)、[`src/ai/hardwareTools.ts`](../../src/ai/hardwareTools.ts)、[`src/ai/dualEngineReview.ts`](../../src/ai/dualEngineReview.ts)、[`src/llm/controlledGateway.ts`](../../src/llm/controlledGateway.ts)、[`src/llm/providerConfig.ts`](../../src/llm/providerConfig.ts)、[`src/llm/providers/openaiCompatibleProvider.ts`](../../src/llm/providers/openaiCompatibleProvider.ts)），**未修改任何确定性审查规则、分类器、解析器或内置器件库**。

---

## 一、Batch 2 工程清单与 SHA-256 完整性校验

| Split | Case ID | 作者 / 仓库 | 协议 | Commit SHA | 目标领域 | 扫描前后 SHA-256 一致 |
|---|---|---|---|---|---| :---: |
| **Dev** | `ext-07-rs485-power-hat` | `bartei/drdro-powercom` | `GPL-3.0` | `a626332f47c26c204540ea5e357034641d7a4439` | RS-485 + 宽压 SMPS + RPi HAT | `TRUE` |
| **Dev** | `ext-08-bldc-single-esc` | `012345kxy/ch32v203-single-esc` | `CERN-OHL-P-2.0` | `b4a936a55d4166fb7bdf9a490850019078b9f746` | BLDC ESC + CH32V203 + FD6288Q | `TRUE` |
| **Dev** | `ext-09-usbc-pd-powerbank` | `Picomicro/Ultralight-...-power-bank...` | `CC-BY-SA-4.0` | `344dc7fea628b4d036c839a14c93fa43316d6e2d` | 双口 USB-C PD + IP5355 双向升降压 | `TRUE` |
| **Holdout** | `ext-10-usbpd-can-analyzer` | `AugetyYoYo/YoYo-USBPD-CAN-Analyzer` | `MIT` | `8d633838a82a52ebfe8ef3bf56a5cf0d83c056c5` | USB-PD + 隔离 CAN/CAN-FD + 电子负载 | `TRUE` |
| **Holdout** | `ext-11-attiny-rs485-encoder` | `NaohiroIIDA/ATtiny1616_RS485_Module` | `MIT` | `6877efa8dcc45efe2f28dd9774373532c362c929` | ATtiny1616 + H485EIDQ RS-485 编码器 | `TRUE` |
| **Holdout** | `ext-12-pwm-fan-power-ctrl` | `YUAXI/HomeAssistant-PWM-Fan-Controlx4` | `MIT` | `13a1422f20ddb5e96cdafb5e9264a4addbd5ed9a` | TPS5430 Buck + ESP32 + 4 路风扇负载开关 | `TRUE` |

---

## 二、Dev 调优集结果（`ext-07..09`，Phase 3 收口后）

运行环境：Windows，`lceda-pro` `4.1.128.eafc08c8`，`node src/index.ts scan --mode quick --force-rescan --json`（内置 **83** 款验证器件库）。

| Case ID | 器件 / 网络 / 页 | 未覆盖 IC | 可操作告警 (`TP / FP`) | 精确率 | 信息性盲区提示 | 耗时 (`ms`) | 关键命中与 Phase 3 修复说明 |
|---|:---:|:---:|:---:|:---:|:---:|---:|---|
| `ext-07-rs485-power-hat` | `48 / 27 / 1` | `0` | **`4 TP / 0 FP`** | `100.0%` | `1` (`VDC`) | `16,016 ms` (`16.02 s`) | `C13` 未知电位降额、2L/4L 叠层不一致、`U2(SP3485)` 无 120Ω 端接提示、16 颗扩展库降本；Phase 3 排除排针/PTC 与单脚配对插头误报并收录 `SCT2650` |
| `ext-08-bldc-single-esc` | `68 / 40 / 1` | `0` | **`2 TP / 0 FP`** | `100.0%` | `0` | `15,949 ms` (`15.95 s`) | `U27(ME6214)` 12V→3.3V 热耗散预警、`C4` 16V@12V 降额裕量不足；Phase 3 修复 `Device→Symbol` 继承找回 `CH32V203` 全部引脚并补充 `FD6288` `3.3/5V` IO 轨 |
| `ext-09-usbc-pd-powerbank` | `45 / 27 / 1` | `0` | **`4 TP / 0 FP`** | `100.0%` | `1`×3 nets | `15,375 ms` (`15.38 s`) | `SYNC-SCH-PCB-COMPONENT` (`CON1, C9`)、100 项 PCB DRC、`VBAT` 5mil 走线偏细与 20→5mil 缩颈；Phase 3 收录 `IP5355`/`XB8886` 并豁免双向 DRP VBUS 容值与副 `VIN` |
| **Dev 合计 (3 块)** | **`161 / 94`** | **`0` (100% 覆盖)** | **`10 TP / 0 FP`** | **`100.0%`** | `2` | **`15.78 s` avg** | 3 块 Dev 板实现 100% 器件覆盖且误报归零 |

---

## 三、Holdout 盲测集一次性开封结果（`ext-10..12`，严禁调参）

### 3.1 总体指标

| Case ID | 器件 / 网络 / 页 | 未覆盖 IC 数 | 可操作告警 (`TP / FP / UNK`) | 精确率 (`TP/(TP+FP)`) | PCB DRC | 耗时 (`ms`) | 源工程 SHA-256 未变 |
|---|:---:|:---:|:---:|:---:|:---:|---:|:---:|
| `ext-10-usbpd-can-analyzer` | `304 / 186 / 14` | `21` 条目 *(含多单元)* | **`11 TP / 8 FP / 0 UNK`** | **`57.9%`** (`11/19`) | `passed (0)` | `44,090 ms` (`44.09 s`) | `TRUE` |
| `ext-11-attiny-rs485-encoder` | `12 / 23 / 1` | `1` (`U10:H485EIDQ/TR`) | **`3 TP / 0 FP / 0 UNK`** | **`100.0%`** (`3/3`) | `failed (6)` | `14,662 ms` (`14.66 s`) | `TRUE` |
| `ext-12-pwm-fan-power-ctrl` | `64 / 43 / 1` | `8` (`TPS22810`×4, 风扇座×4) | **`10 TP / 0 FP / 0 UNK`** | **`100.0%`** (`10/10`) | `failed (3)` | `20,116 ms` (`20.12 s`) | `TRUE` |
| **Holdout 合计 (3 块)** | **`380 / 252 / 16`** | — | **`24 TP / 8 FP / 0 UNK`** | **`75.0%`** (`24/32`) | — | **`26.29 s` avg** | **`TRUE`** |

> 注：以上统计依 `docs/BENCHMARK.md` 口径不含 `ELEC-POWER-COVERAGE-NOTICE`（`ext-10` 1 条覆盖 7 个未定压网络、`ext-11` 1 条覆盖 `VCC`、`ext-12` 0 条）。

### 3.2 Holdout 逐条告警独立核验明细

1. **`ext-10-usbpd-can-analyzer`（19 条可操作告警：`11 TP / 8 FP`）**：
   - **`TP`（11 条）**：
     - `ELEC-PASSIVE-SINGLE-ENDED-OPEN` ×3（**真实硬件缺陷**）：`R36(5.1kΩ)`（`pin 2 -> USB2.CC1`, `pin 1 -> OPEN`）、`R35(5.1kΩ)`（`pin 2 -> USB2.CC2`, `pin 1 -> OPEN`）、`D5(B5819WS)`（`A -> U9.VDD`, `K -> OPEN`）。
     - `PROTO-CAN-RS485-TERMINATION` ×1：`U14(MCP2562FD)` 芯片侧 `CANH/CANL` 无 120Ω 端接电阻（合理 `low` 级提示）。
     - `DERATE-CAP-UNKNOWN-POTENTIAL` ×2：`C30(4.7pF, 50V)` 跨接 `VCC_3V3 ↔ U4.FB`、`C33(220pF, 50V)` 跨接 `VCC_5V ↔ U6.FB`（非对地节点，诚实标 `RISK`）。
     - `PCB-HIGH-SPEED-RETURN-PATH` ×4：`USBFS_DP`（4.98 mm）、`USBFS_DM`（6.30 mm）、`TF_CLK`（5.75 mm）、`SPI1_SCK`（6.39 mm）换层过孔 3.0 mm 内无 GND 回流过孔。
     - `DFM-JLCPCB-SMT-EXTENDED` ×1：80 颗阻容使用立创扩展库。
   - **`FP`（8 条，真实暴露 4 类 `v1.1.1+` 待修系统边界，本次未回改）**：
     - **跨子板重复位号未按 `uniqueId` 隔离（4 条 `ELEC-CROSS-VOLTAGE-DOMAIN` FP）**：工程合并子板后，`U1` 同时指向 `GD32F407VET6`（3.3V）与 `OPA2192IDR`（`VRAIL=12.06V`），`U5` 同时指向 `LM74700` 与 `LM393`（5V），导致 `$N_P2_122`、`ISENSE_J`、`nFAULT`、`VBUS_PD1_LOAD` 跨器件误拼供电域。
     - **非隔离降压 IC `GND1/GND2` 命名误触发（1 条 `ELEC-ISOLATION-GROUND-SHORT` FP）**：`U4(LT8641EUDC#TRPBF)` 为普通非隔离 65V Buck，因左右对称封装接地引脚命名为 `GND1(#6,#7)` 与 `GND2(#10,#11)` 被误判隔离栅短接。
     - **双电源芯片 `VIO` 引脚误套用核心 `VCC` 供电范围（2 条 `ELEC-POWER-VOLTAGE-RANGE` FP）**：`U12(ADM3053BRWZ)` 与 `U14(MCP2562FD)` 的器件 `supply` 属性为 `4.5V~5.5V`，但 `VCC_3V3` 接入的是逻辑电平引脚 `VIO`（总线主电源 `VCC/VDD` 正确接 `VCC_5V`）。
     - **多单元备用子单元与空排针合并误报（1 条 `ELEC-ISOLATED-COMPONENT` FP）**：将 `GD32F407` 第 1 个未用 GPIO 子单元 `U1` 与备用排针 `H6/H8/H13/CN1` 标为孤立器件。
   - **已核查的 Holdout 漏报（FN）**：`Q3 (S8050, uniqueId=gge229_1)` 发射极 `E(#2)` 为 `OPEN`，当前未触发单端/悬空发射极告警。

2. **`ext-11-attiny-rs485-encoder`（3 条可操作告警：`3 TP / 0 FP`）**：
   - `ELEC-IC-UNCONNECTED-POWER` (`critical`)：**`TP`** — `U4(ATTINY1616-MNR)` QFN 底部散热焊盘 `EP(#21)` 悬空，违反 Datasheet §Package Thermal Pad 接 GND 要求。
   - `DFM-PCB-DRC-VIOLATION` (`high`)：**`TP`** — 6 项 `Board Outline ↔ SMD Pad` 间距不足。
   - `ELEC-EP-CONNECTION-REVIEW` (`medium`)：**`TP`** — `U10(H485EIDQ/TR)` `EP(#9)` 悬空（不在内置库内，提示按规格书核实）。

3. **`ext-12-pwm-fan-power-ctrl`（10 条可操作告警：`10 TP / 0 FP`）**：
   - `ELEC-IC-UNCONNECTED-POWER` (`critical`)：**`TP`（致命缺陷）** — `U5(CH340C)` 引脚 1 `GND` 完全悬空（`OPEN`）。
   - `PROTO-USBC-CC-PULLDOWN` (`high`)：**`TP`（致命缺陷）** — `USB1(TYPE-C)` `CC1(#4)`、`CC2(#10)` 全悬空，C-to-C 线供电无法握手。
   - `ELEC-PASSIVE-SINGLE-ENDED-OPEN` (`high`)：**`TP`（致命缺陷）** — `TPS5430` Buck 续流二极管 `D1(SS34)` 阳极 `A(#2)` 悬空（仅 `K(#1)` 接 `PH` 节点 `$N_P1_480`）。
   - `DFM-PCB-DRC-VIOLATION` (`high`)：**`TP`** — 3 项板框 ↔ 槽孔区域间距违规。
   - `DFM-UNANNOTATED-DESIGNATOR` (`medium`)：**`TP`** — 3 颗未编号器件（`?[SS34_C8678]`、`?[CL10A106MA8NRNC]`、`?[DC-044A-A200]`）。
   - `PCB-STACKUP-LAYER-MISMATCH` (`medium`)：**`TP`** — 图层启用 2 层 vs 物理叠层 4 层。
   - `PCB-HIGH-SPEED-RETURN-PATH` ×2 (`medium`)：**`TP`** — `D-`（5.69 mm）、`D+`（5.75 mm）换层附近 3.0 mm 内无 GND 回流过孔。
   - `DERATE-CAP-VOLTAGE` (`low`)：**`TP`** — `C12(100uF 16V)` 接 `+12V ↔ GND` 低于 1.5× 降额建议。
   - `DFM-JLCPCB-SMT-EXTENDED` (`low`)：**`TP`** — `C12, C2` 为立创扩展库阻容。

---

## 四、`SHADOW` 规则专项评估（`PROTO-SPI-CS-CONFLICT`）

| 集合 | 工程 | 真实 SPI 总线存在情况 | `PROTO-SPI-CS-CONFLICT` 触发数 | 误报数 | 结论 |
|---|---|---|---:|---:|---|
| Dev | `ext-07`, `ext-08`, `ext-09` | 无 SPI 总线 | `0` | `0` | 无误触 |
| Holdout | `ext-10-usbpd-can-analyzer` | 存在 `SPI1`（`U1.GD32F407` ↔ `U15.MCP2518FD` + `H15`，单主单从 `CANFD_CS`） | `0` | `0` | 正确放行单从设备 |
| Holdout | `ext-11`, `ext-12` | 无扩展外部 SPI 从设备总线 | `0` | `0` | 无误触 |

**生命周期决策**：在全部 6 块 Batch 2 真板上保持 `0` 误报，但由于尚无“多从设备共用片选 CS”的真实缺陷正样本检验召回率，**继续保持 `SHADOW` 生命周期观察**，待后续补充多从 SPI 正样本板验证后再考虑转正为 `ACTIVE`。

---

## 五、线上受控双引擎 LLM 多模型横向实测（千问 AI 平台 / DashScope）

为验证“给定条件 + 只读搜索/反查工具 + 自主推理”对硬件审图的实际辅助价值，我们在保持 Holdout 确定性基线冻结的前提下，完成了如下实测演进：
1. **工具链与推理兼容升级**：补齐 `READ_ONLY_HARDWARE_TOOL_CATALOG` 参数说明（`argsHint`），支持 `query_pin_and_net` 按 `{ designator, pin }` 反查及 `query_component` 返回同位号多实例（`allInstances`），为 `AI_CROSS_REVIEW_AUDIT` 注入被引用器件的真实引脚/描述上下文（`citedComponents`），对 DashScope Qwen3.5+ 设置 `thinking_budget: 2048` 限幅并解除 `deepseek-v4*` 的 `enable_thinking: false` 损坏标记，将硬预算上限放宽至 `16,384` tokens / `180,000` ms（默认生产预算不变）。
2. **4 款指定旗舰模型横向评测**（`qwen3.8-max`、`deepseek-v4.1-flash`、`glm-5.4`、`qwen3.8-flash`，在 Holdout `ext-11 / ext-12 / ext-10` 上全量运行，另保留此前 `qwen-plus` 基线对照）。

### 5.1 4 款指定模型 + `qwen-plus` 基线横向榜单（Holdout `ext-10..12`）

| 模型 (DashScope) | 完成板数 | 平均耗时 | 累计 Token (In / Out) | 只读工具成功 | 独立审查 (原始 / 拦截 / 通过) | 独立精确率 (`TP/(TP+FP)`) | 确定性盲区命中 (`TP_RULE_BLINDSPOT`) | 交叉复核对 `ext-10` 8 条已知 FP 纠偏 | 综合评价 |
|---|:---:|---:|---:|:---:|:---:|:---:|:---:|:---:|---|
| **`deepseek-v4.1-flash`** | `2 / 3` *(`ext-10` 16k 截断)* | `135.3 s` | `51,604 / 76,217` | `7 / 8` (`87.5%`) | `12 / 3 (25.0%) / 9` | **`88.9%`** (`8 / 9`) | **`5`** 项 *(超越 Go 门槛)* | `N/A` *(`ext-10` 截断；`ext-12` 误标 6 条真缺陷)* | **独立深挖盲区最强**（独立算出力压全场的 `2.44V` 分压等致命缺陷） |
| **`qwen3.8-flash`** | **`3 / 3`** *(全完成)* | `145.6 s` | `84,751 / 40,489` | **`11 / 11`** (`100%`) | `17 / 8 (47.1%) / 9` | `44.4%` (`4 / 9`) | **`2`** 项 | **`3 / 8` 精准纠偏**（`VIO=3.3V`×2 + `LT8641`），**`0` 误杀真缺陷** | **工程综合最稳**：唯一兼顾 3/3 稳定性、100% 工具命中、盲区与零误杀纠偏 |
| **`qwen3.8-max`** | **`3 / 3`** *(全完成)* | `266.8 s` | `81,380 / 35,890` | **`7 / 7`** (`100%`) | `15 / 15 (100%) / 0` * | `N/A` (`0` 通过) | `0` 通过 *(因冒号格式被拒)* | **`7 / 8` 精准纠偏**（5 `possible_fp` + 2 `needs_more`），**几乎零误杀** | **交叉复核审校最强**；独立审查因引脚写 `U1:VSENSE`（非 `U1.VSENSE`）被校验器拦截 |
| **`glm-5.4`** | `1 / 3` *(`ext-12/10` 180s 超时)* | `241.9 s` | `4,952 / 10,898` | `4 / 4` (`100%`) | `4 / 3 (75.0%) / 1` | `100.0%` (`1 / 1`) | `1` 项 | `N/A` | 小板准确率高但不可限制思考长度，中/大图易 180s 超时 |
| `qwen-plus` *(前置对照)* | `1 / 3` (`ext-11`) | `152.3 s` | `15,664 / 10,648` | `4 / 4` (`ext-12` R1) | `6 / 1 (16.7%) / 5` | `0.0%` (`0 / 5`) | `0` 项 | 未传 `citedComponents` 前对 `U10` 混淆型号 | **NO-GO** |

### 5.2 AI 结合工具检索真实挖出的 Holdout 确定性规则盲区（已人工核对原图实证）

1. **`ext-12` `U1(TPS5430)` 反馈分压错配输出 `2.44V`（致命设计缺陷，`deepseek-v4.1-flash` 通过 `query_component` + 分压计算检出；`qwen3.8-max` 同样算出但因引脚冒号格式被拒）**：
   - 核验原网表：`R1(10kΩ)` 接 `+5V ↔ VSENSE`，`R4(10kΩ)` 接 `VSENSE ↔ GND`。按 `TPS5430` $V_{\text{ref}} = 1.221\text{ V}$ 计算，$V_{\text{out}} = 1.221 \times (1 + 10\text{k}/10\text{k}) = 2.442\text{ V}$（目标轨标称 `+5V` 且带载 `AMS1117-3.3`）。确定性规则尚未覆盖通用 Buck 分压公式，由 AI 自主推理命中。
2. **`ext-12` `U5(CH340C)` 3.3V 供电下 `V3(#4)` 未短接 `VCC=3V3`（致命供电缺陷，`deepseek-v4.1-flash` 检出）**：
   - 核验原网表：`U5.VCC(#16)` 接 `3V3`，而 `U5.V3(#4)` 仅接 `C9(10uF)` 到地，违反 CH340C 手册“3.3V 供电时 `V3` 必须短接 `VCC`”规范。
3. **`ext-11` `R6` RS-485 终端电阻阻值错误为 `10kΩ` 且料号为未解析模板 `"={Value}"`（`deepseek-v4.1-flash`、`qwen3.8-flash`、`glm-5.4` 均命中）**：
   - 确定性规则 `PROTO-CAN-RS485-TERMINATION` 仅检测 `A/B` 间是否存在电阻而未校验阻值，AI 核对属性后指出 `R6` 实为 `10K`（非 `120Ω`）且 `partNumber="={Value}"` 无法下单。
4. **`ext-10` 多子板拼板大面积重复位号碰撞（`qwen3.8-flash` 独立检出）**：
   - 精准识别 `U1/U2/U4/U5/U6/U7/U8/Q1..Q3/R1..R28` 等存在同位号不同料号的拼板冲突根因。
5. **`ext-12` `U14(+5V)` `TMP_DATA` 与 `R15(3V3)` 上拉至 `ESP32 IO14` 跨电压提示（`deepseek-v4.1-flash` 检出）**：
   - 准确识别 3-pin 端子 `U14` 供 `+5V` 而信号线经 `10kΩ R15` 上拉到 `3V3` 的混合电平边界。

### 5.3 关键工程结论与 Go / No-Go 评估
- **多模型组合能力明显优于单模型与旧版 `qwen-plus`**：
  - 若用于**独立发现隐蔽电路/分压公式/手册模式盲区**：**`deepseek-v4.1-flash`** 达到 **`88.9%` (`8/9`) 精确率与 `5` 项真实盲区命中**，在已完成的 Holdout 板卡上首次明确跨过 `≥ 2` 盲区 & `≥ 60%` 精确率门槛（唯一瓶颈是 304 器件大图需控制思考链不触发 16K 截断）；**`qwen3.8-flash`** 是唯一 `3/3` 全板稳定完赛且零误杀纠偏的均衡首选。
  - 若用于**交叉复核纠偏确定性规则误报**：**`qwen3.8-max`** 在 `ext-10` 精准捕获 **`7/8`** 误报（`qwen3.8-flash` `3/8`），且两者几乎零误杀真缺陷；而 `deepseek-v4.1-flash` 在 `ext-12` 出现 `6` 条假否定，证明**AI 复核结果绝不可自动覆盖确定性规则，只能作为参考提示或辅助分诊**。
- **下一版立即可落地的工具优化（`v1.1.1+`）**：`qwen3.8-max` 在独立审查中被拦截的 15 条候选中包含已算准的 `TPS5430 2.44V` 分压缺陷，根因仅在于其输出了 `"U1:VSENSE"` 冒号格式（`findingVerifier.ts` 当前仅按 `.` 分隔解析引脚）。兼容 `:` 引脚格式即可直接释放 `qwen3.8-max` 的独立审查召回率。

