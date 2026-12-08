# OhmWatch P1 核心假设外部开源工程实证报告

> **核心假设**：AI 能否发现确定性规则发现不了的真实电路问题，且误报率可接受？
> **已对齐的 Go / No-Go 门槛**：在 3–5 块非本人设计的第三方开源工程上，AI 经独立 Evidence Validator 过滤后累计发现 **≥ 2 个确定性规则未覆盖的真实电路缺陷**，且 **AI 自身精确率 ≥ 60%**。
> **本轮实证结论（无真实规格书上下文的裸 LLM）**：**NO-GO（未达标）**——在 3 块真实第三方开源工程上，Prompt v1 返回 `0` 条输出；Prompt v2 经 Validator 放行 `8` 条候选，经逐条芯片手册核验后为 **`0 TP / 8 FP`（精确率 `0%`）**，且包含 2 条会破坏正常电路的错误修改建议。同时，本次外部实测直接暴露出确定性规则引擎在真实第三方工程上的 **4 类真实误报**，以及 2 类可直接沉淀为确定性规则的高价值电路检查。

---

## 一、外部第三方开源评测样本（非本人设计）

所有工程均来自 GitHub 公开仓库，通过本机嘉立创 EDA 专业版（LCEDA Pro v4.1.126）无头 API（`SYS_FileManager.importProjectByProjectFile`）转换为 `.eprj3` 存放于本地 gitignored 目录 `benchmarks/external/<case-id>/source/`。

| Case ID | 来源仓库（非本人） | 板型 | 元件数 / 网络数 | 网表来源 | 入场状态 |
| --- | --- | --- | :---: | --- | --- |
| `ext-01-mppt-charger` | `keith06388/mpptcharger2` (`c7ef67d4`) | 太阳能 MPPT 充电板（BQ25622E + ATtiny1616 + XC6206 + SSD1315 OLED） | `30 / 22` | `jlceda_netlist_v2` | **有效样本** |
| `ext-02-usbhub` | `FrankYanhanSun/USBhub` (`b6d9aa4f`) | SL2.1A 4 口 USB 2.0 Hub（Type-C 输入） | `29 / 20` | `jlceda_netlist_v2` | **有效样本（Clean 误报基线）** |
| `ext-03-dsp-power` | `Epiphany-Leave/Switching-power-experimental-platform` (`1e0df006`, GPL) | TI TMS320F280039C C2000 开关电源实验平台（CH340N + TLV75733 + REF2033） | `62 / 65` | `jlceda_netlist_v2` | **有效样本** |
| `ext-04-copilot-board` | `biosshot/easyeda-copilot` (`86a3d434`, MIT) | 空骨架示例工程 | `0 / 0` | `canvas_fallback` | **已剔除（空板）** |

---

## 二、确定性规则基线在真实外部板上的表现（暴露 4 类真实误报）

| 工程 | 确定性检出数 | 真实有效发现 | 真实误报（在自画板上从未暴露） |
| --- | :---: | --- | --- |
| `ext-01-mppt-charger` | `5` | `DFM-PCB-DRC-VIOLATION`（4 项真实间距/网表违规）；`ELEC-POWER-COVERAGE-NOTICE`（信息提示） | 1. **`PROTO-I2C-MISSING-PULLUP`（2 条误报）**：`R13(10k)` / `R14(10k)` 已真实将 `SCL`/`SDA` 上拉至 `VDD`，仅因规则未识别 `VDD` 为合法正电源轨导致误报。<br>2. **`DFM-UNANNOTATED-DESIGNATOR`（3 项误报）**：把原理图图框 `?[A_A4]` 和网络符号 `?[VDD]`、`?[VFB]` 误判为未编号元件。 |
| `ext-02-usbhub` | `1` | 0 错误告警（真实 Clean 板） | 3. **`parseVoltageFromNetName` 未识别 `VCC+5V`**：把明显含 `+5V` 的电源网络标记为未知电压。 |
| `ext-03-dsp-power` | `4` | `DFM-PCB-DRC-VIOLATION`（2 项网表不一致） | 1. **`DFM-UNANNOTATED-DESIGNATOR`（25 项误报）**：把图框 `?[NO_A4]` 与电源/网络符号 `?[GND]`、`?[+5V]`、`?[3V3]` 等全部误报为未编号元件。<br>2. **`parseVoltageFromNetName` 未识别 `A3V3`、`D3V3`**。<br>3. **`DFM-JLCPCB-SMT-EXTENDED` 误分类晶振**：把贴片晶振 `X1 (C3294348)` 归类为“常规阻容”。 |

---

## 三、真实 LLM（`qwen-plus`）A/B 实测汇总

测试配置：`ControlledLLMGateway` + `https://maas.qianwenaiapi.com/compatible-mode/v1`（显式 `OHMWATCH_LLM_TRUSTED_HOSTS` + DNS 抗 SSRF 预检）+ `qwen-plus` + 独立 Evidence Validator（`src/evidence/validator.ts`）。所有 3 块外部板均为 `truncated=false`（完整网表入参）。

### 3.1 外部开源板（核心验证集，非本人设计）

| 工程 | Prompt v1（原始 / Validator 通过） | Prompt v2（原始 / Validator 通过 / 拦截） | v2 延迟 / Tokens | 人工手册核验（针对 Validator 通过项） |
| --- | :---: | :---: | :---: | --- |
| `ext-01-mppt-charger` | `0 / 0` | `5 / 5 / 0` | `38.2s` / `5597 in, 1670 out` | **`0 TP / 5 FP`**（且漏检 `H1.1`/`C1.2` 悬空、`U6.ILIM` 悬空、`U2` 误挂 `REGN`） |
| `ext-02-usbhub` | `0 / 0` | `4 / 3 / 1` | `23.4s` / `4630 in, 1016 out` | **`0 TP / 3 FP`**（另 1 条被 Validator 拦截的 `SBU1/SBU2` 也是误报） |
| `ext-03-dsp-power` | `0 / 0` | `5 / 0 / 5` | `34.2s` / `11782 in, 1497 out` | Validator 通过 `0` 条（5 条均因 `nets[]` 写成 `X1.1(#1)->X1` 格式被拒；人工审阅这 5 条原始候选为 `4 FP + 1 半命中`） |
| **外部板合计** | **`0 TP / 0 FP`** | **原始 `14` / 通过 `8` / 拦截 `6`** | 平均 `31.9s` | **通过项精确率 = `0 / 8 (0.0%)`；新增盲区真缺陷 = `0`** |

### 3.2 外部板逐条人工硬件手册核验明细（Prompt v2 全部 8 条通过项 + `ext-03` 5 条拦截项）

#### `ext-01-mppt-charger`（通过 5 条，全部 FP）
1. `AI-SEMANTIC-RESET-NO-PULLUP`（`U3`, `OLED1`, `RES`）→ **FP**：误称 `OLED1.RES` 为开漏驱动；实际 `OLED1.RES` 是输入脚、由 `ATtiny1616` GPIO 推挽驱动。
2. `AI-SEMANTIC-OLED-VCC-DECAP-INSUFFICIENT`（`C11`, `C12`, `OLED1`）→ **FP（编造手册参数）**：`SSD1315` 参考电路 `VCC` 本就是 `2.2µF–4.7µF`（板上已有 `4.7µF + 100nF`），模型编造了 `≥10µF` 要求并误把 0603 `C11` 说成 0402。
3. `AI-SEMANTIC-OLED-VCOMH-NO-DECAP`（`C10`, `OLED1`）→ **FP（编造手册参数）**：`SSD1315` `VCOMH` 标准参考电路为单颗 `2.2µF–4.7µF`（板上已有 `C10=2.2µF`）。
4. `AI-SEMANTIC-U2-REGN-INPUT-UNDERDECOUPLED`（`U2`, `C6`, `C15`）→ **FP（编造手册参数 + 错过真 Bug）**：`XC6206` 手册仅要求 `≥1.0µF` 陶瓷电容（板上已有 `4.7µF + 1µF = 5.7µF`），模型编造了 `≥10µF` 要求，却漏掉了 `U2.Vin` 不该从 `BQ25622E.REGN` 取电这一真实缺陷。
5. `AI-SEMANTIC-TS-BIAS-RATIO-ERROR`（`U6`, `R16`, `R17`）→ **FP（危险错误建议）**：`BQ25622E` 的 `TS_BIAS(#5)` 本就是芯片内部偏置输出脚，配 `10k/15k` 分压把 `TS` 固定在正常工作区间；模型误判 `TS_BIAS` 悬空并建议删除 `R16`/`R17`，照做会破坏电池充电功能。

#### `ext-02-usbhub`（通过 3 条，全部 FP）
6. `AI-SEMANTIC-CRYSTAL_NO_LOAD_CAPS`（`X1`）→ **FP（未查手册）**：经核对 CoreChips `SL2.1A` 官方资料，芯片内部集成晶振负载电容，官方参考电路外接 12MHz 晶振时无需外置负载电容。
7. `AI-SEMANTIC-VDD33_VDD18_UNDERCAPACITANCE`（`U1`, `C1`, `C2`）→ **FP（编造手册参数）**：`SL2.1A` 官方参考电路 `VDD33`/`VDD18` 为 `4.7µF–10µF`（板上已是 `10µF`），模型编造了 `≥22µF`。
8. `AI-SEMANTIC-U1_VDD5_POWER_PATH_ERROR`（`U1`, `F1`）→ **FP（物理错误）**：在 `VBUS` 入口串 `1.5A` 自恢复保险丝 `F1` 是标准过流保护，模型称“串联保险丝违反 5.5V 最大耐压”属典型物理错误。

#### `ext-03-dsp-power`（5 条均因 `->NET` 引脚格式被 Validator 拦截；人工核查原始质量）
- `AI-SEMANTIC-CRYSTAL_NO_LOAD_CAPS` → **FP**：误判无极性陶瓷电容 `C3`（`1->GND, 2->X1`）接反。
- `AI-SEMANTIC-CH340N_RTS_FLOATING` → **FP（危险建议）**：`CH340N` `RTS#` 是输出引脚，未用时应悬空，强接电源/地会短路输出级。
- `AI-SEMANTIC-REF2033_VBIAS_UNDECOUPLED` → **FP（编造手册）**：`REF2033` `VBIAS` 手册允许 `0.1µF–10µF`（板上 `C5=100nF` 合规），模型编造必须 `1µF`。
- `AI-SEMANTIC-AGND_GND_SHORT_VIOLATION` → **FP**：用单颗 `0Ω` 电阻 `R7` 连接 `AGND↔GND` 是标准的单点星型接地做法。
- `AI-SEMANTIC-REF2033_INPUT_UNDERCAPACITATED` → **半命中**：指出 `+5V` 总电容仅 `200nF`（`C6=100nF, C7=100nF`）确实点中了整板 `+5V` 缺大容量输入电容的问题，但把报错主体归到了只需 `100nF` 的 `U5 (REF2033)` 而非要求 `≥1µF` 的 `U6 (TLV75733)`。

### 3.3 自画基线板补充对照（不用于自证，仅作行为参考）

- `case3-buck-power`：Prompt v1 与 v2 均命中 **1 条未标注的真实严重短路缺陷**（`R1=1.5mΩ` 直连 `3V3↔GND`），v2 另命中原 `expectedSemanticChecks`（`AMS1117` 输出电容 ESR/容值稳定风险），`2 TP / 0 FP`。
- `case2-mcu-board`（v2）：通过 3 条——`U1.VDD_1/2/3 OPEN`（真实严重缺陷）、`VDDA` 缺退耦（真实语义项），但 `CH340 V3` 属于与 Layer-1 `DS-CH340-V3-DECOUPLE` 语义重复的冗余提示（`2 TP / 1 冗余`）。
- `case1-555-charger`（v2）：`qwen-plus` 原始检出了 `NE555 TRIG/THRES/DISCH OPEN` 和 `TP4056 BAT OPEN` 两条真实缺陷，但均因 `nets[]` 写成 `U1.TRIG(#2)->OPEN` 格式被 Validator 误拦；放行的 `VBUS` 缺大容量电容（声称 USB-IF 强制 `≥120µF`）实际违反 USB 规范（USB Sink 入口电容上限为 `10µF` 以防浪涌，属 **FP**）。

---

## 四、根因剖析与下一步决策

### 为什么裸 LLM 在真实外部板上精确率为 `0%`？
1. **Evidence Validator（L1–L3）验证的是“拓扑真实性”，不是“芯片手册参数真实性”**：在外部板上，`qwen-plus` 几乎都能引用真实存在的位号和相连网络从而通过 L1–L3，但在**上下文中没有真实 Datasheet 文本**的情况下，模型会高频凭参数记忆**编造电容/电压/引脚方向规范**（`XC6206 10µF`、`SSD1315 10µF`、`SL2.1A 22µF`、`USB Sink 120µF`、`BQ25622 TS_BIAS 悬空`、`CH340N RTS# 强接电源/地`），导致误报率高到硬件工程师无法信任。
2. **反观真实价值最高的检出项，绝大多数其实是纯拓扑/纯电气参数规则就能 100% 稳定检出的问题**：
   - 电源轨直连超低阻值电阻短路（如 `case3` `R1=1.5mΩ` 跨 `3V3↔GND`）；
   - 两脚被动器件单端悬空（如 `ext-01` `C1.2->OPEN`）或电源网络缺少驱动源/连接器；
   - 芯片核心供电脚 `VDD_1/2/3` 悬空（如 `case2`）；
   - 真实外部板暴露出的 4 类确定性规则误报（图框/电源符号误报未编号、`VCC+5V`/`A3V3`/`D3V3` 电压解析缺失、`VDD` 导致 I2C 上拉误报、晶振误归入阻容扩展库）。

### 基于 Go/No-Go 门槛的明确决策
1. **暂停 Phase 4.3.2–4.3.4 重型 Agent LLM 集成（NO-GO）**：在未解决“编造手册参数导致高误报”这一根因前，继续在 `src/agent/` 上构建复杂 LLM 编排与融合属于在未验证的假设上盖楼。
2. **立刻转向最高用户价值工作（P2）**：
   - 修复外部板实测暴露的 **4 类确定性规则误报**，确保真实画板用户在第三方工程上误报显著下降；
   - 将本轮发现的高置信度规则盲区（低阻值电源死短路、两脚被动件单端悬空、多电源脚 IC 未接全电源）沉淀为确定性规则；
   - 扩充 `src/datasheet/specs.ts` 覆盖常见主流器件（ESP32-S3/C3、BQ25622、XC6206、TLV75733、SL2.1A 等）。
3. **保留 AI 的唯一合理再验证路径（P1-C，后续可选）**：若未来再次测试 AI 语义审查，必须先满足两条前提：(a) 仅基于**上下文中实际提供的真实 Datasheet 摘录**做判断、禁止凭记忆引用未提供手册数值；(b) 修复 `Evidence Validator` 对 `->OPEN` 格式或约束输出格式，并换更强推理模型在外部开源板上重新过 60% 精确率门槛。
