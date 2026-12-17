# OhmWatch 工程规则使用与来源

本次变更基于 [463d317](https://github.com/Austin176/ohmwatch/tree/463d3175c49738fee538e668f266904ca5e552fd)。保留 v1.1.0 版本号，未发版。软件负责核对工程证据与给定工况，最终放行仍需设计者结合生产资料、原生 ERC/DRC 和实测判断。

## 使用方式

Node.js 22.18 或更高。在仓库根目录安装锁定依赖。离线命令仅使用已有工程解析器及本地知识库。默认扫描、动态资料查询和已有策略接口保留。

```bash
npm ci
npm ci --prefix ui
node src/index.ts scan --offline --project showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2 --json
node src/index.ts policy validate --file docs/engineering.example.json
node src/index.ts scan --offline --project sensor.epro2 --policy docs/engineering.example.json --verbose --json --out-md audit.md
```

最后一条命令使用外部语料中的 sensor.epro2，须在扫描许可目录中放置同名工程。策略示例只适用于该板的 U3 / AHT20 SDA，所有电气工况均为演示假设。请按实际项目更换位号、网络、手册出处及参数。MCP 的 `ohmwatch_scan` 传入 `projectPath`、可选 `policyPath`、`offline: true` 和 `scanMode: "quick"`。CLI 的 `--offline` 与在线动态扫描、深度语义审查分开使用。离线采集不运行原生 ERC、DRC，也不复用旧的原生扫描。UI 展开“工况与拓扑核验”查看逐项记录。读取工程不会替换板文件，会保存本地扫描记录。

## 与原版对照

| 方向 | 既有能力举例 | 本次变化 |
|---|---|---|
| 电源 | 供电范围、LDO 压差与热耗散、Buck 反馈和缺电感、倒灌 | 5 个精密器件档案核对声明区间，区分测量端与供电端。增加线性启动、连续降压峰值、容性及 ESR 纹波、卸载容量 |
| 数字接口 | 电压域、I²C 缺上拉及阻值计算、UART、SPI、CAN/RS-485 端接、USB | 复用上拉公式增加并联与公差窗口、直流保证裕量、同总线地址比较、ADS 地址脚开路。未证实输入耐压时跨域上拉仅作风险提示 |
| 模拟和时钟 | 电源去耦、晶体缺电容 | ADS 单端电压与旁路候选、运放共模和摆幅、正弦压摆率、输入偏置直流回路、SAR 建立时间、Pierce 负载 |
| 功率开关 | VGS、VDS、驱动不足、体二极管、热风险 | 给定工作点的栅极平均电流与功耗、平台电流和开通过渡损耗 |
| PCB、EMC | 差分线长、回流、中断与噪声邻近、USB 保护距离、过孔及工艺 | 逐段追踪指定焊盘间路径，核对边沿相对传播延时、RS-485 独立短支线与 TVS 入口折角 |
| 制造及同步 | Gerber 解析、加工尺寸、钻孔、层和 SCH/PCB 对照 | 保留原算法，在规则结论中区分不适用、未知、已评估和豁免。不宣称新增 IPC 认证或 BOM 全量比对 |
| 证据 | 以告警输出为主，阶段已完成时无输出可能计 PASS | 单项记录保留来源、工况、位号、网络及结论。未运行、报错、静默或豁免不再自动记为通过 |

静态注册表从 77 增至 103 项。其中 24 项有独立工况或拓扑结果，另有 1 个新增 ADS 地址脚检测和 1 个原有 INA 地址脚 ID 补登记。动态引脚规则和注册项不是一一对应关系，不能将注册表增量解释为 26 个新算法。原有 83 个内置档案中，用 5 个按型号分开的档案替换 1 个合并档案，现为 87 个。其余旧档案未逐本重审。

## 输入、判据与状态

在板级策略的 `operatingConditions.engineering` 数组中按工况填写对象。相同规则可对多个对象、多个温度或负载重复执行。从厂家规格或板级预算提取值时，在 `source` 写入器件完整型号、订货后缀、文档版本及页码、引脚、温度、负载与依据。程序只校验绑定关系和数值，不能自动鉴别文字来源的真伪。典型值或推测值不得作为硬性保证。没有明确拓扑和有效参数时不要启用该模型。

| 字段 | 约定 |
|---|---|
| `ruleId`、`designator`、`net` | 规则 ID、主器件位号及精确网络名。按实际网表检查，支持自定义网名。非法字段或参数名在策略载入时拒绝 |
| `partNumber`、`footprint` | 可选，主器件完整料号和封装，忽略大小写。指定后换料或换封装导致 UNKNOWN，未填时器件身份由使用者核对 |
| `peer` | 推挽接收器或 PCB 另一端的位号。依靠设计者确认收发方向、TVS、支线端点等角色 |
| `rail` | I²C 上拉电源、Buck 电感的开关侧、充电或输出电容另一端、仪放偏置或晶体参考网。与主网分开填写 |
| `values` | 下表所列数值。后缀 V、Mv、A、Ma、Mw、Ohm、Mohm、Uf、Pf、Uh、Nc、Khz、Us、Ns、PsPerMm、VPerUs、Pct 分别为 V、mV、A、mA、mW、Ω、mΩ、µF、pF、µH、nC、kHz、µs、ns、ps/mm、V/µs、百分数。duty 是 0 到 1 之间的占空比，bits 为整数。零个参数时填空对象 |
| `operatingConditions.railVoltages` | 各网相对同一参考的 nom 及可选 min、max，单位 V。未给极值时只核对指定点值。不能用空值替代 0。I²C 电源与 ADS 输入需要相应电压证据 |

有效电容与电感应采用相应偏压、温度、频率和电流下的值。启动电流采用最大有效容量，纹波和卸载采用最小有效容量。晶体检查取实际连接的标称值。电阻取已装配支路的并联值，输入公差应覆盖所有上拉。连续导通、正弦波、无内部偏置、单极栅驱等适用条件由策略声明，未自动识别整个电路的工作模式。

| 结论 | 含义 |
|---|---|
| PASS | 明确的目标在所列条件下满足该判据。旁路候选通过仅说明存在符合标称容量的候选 |
| FAIL | 明确开路、违反已核实的额定或工作限制，或违反显式的直流保证约束。负噪声裕量表示保证不足 |
| RISK | 估算超出预算、触及工程经验边界、地址可能重合等，需人工复核 |
| UNKNOWN | 已有目标但关键信息、拓扑、装配或解析证据不足，或执行异常 |
| NOT_APPLICABLE | 已确认无适用对象，如明确不装配或没有可比较的已建模地址对 |
| NOT_RUN | 规则禁用、未选择该阶段或未提供目标工况。无工况时 21 项定向模型不会自动代入典型值 |

`coverage.engineeringResults` 是逐目标记录，`coverage.ruleEvaluations` 是规则级汇总。兼容原来的五个计数桶，NOT_RUN 由 runState 和新增 conclusion 表示，未请求阶段的旧汇总仍为 runState=NOT_RUN 且 conclusion=UNKNOWN。旧式仅发告警的检查若无确证，则可能显示 UNKNOWN 且计数全零。豁免或影子保留原始结果，另标 WAIVED 或 SHADOW，实际告警列表遵从原有过滤。工况检查不启用自动修复。快照里的 addIntoBom=false 按不装配标记处理，未建立物理装配实证。

## 核实的器件档案

表中电压为供电工作范围和绝对最大上限。INA 的 VS 与分流输入、VBUS 分开核对。ADS101x 与 ADS111x 在此仅含尾数 3、4、5。只支持已确认的内置身份，不将名称相近的模块视为同一器件。SHA-256 记录本次核对字节，原厂稳定链接可能后来更新。

| 档案及原文 | 版本及工作条件位置 | 工作范围 | 绝对上限 | 地址出处 |
|---|---|---|---|---|
| [INA219-CURRENT](https://www.ti.com/lit/ds/symlink/ina219.pdf) | TI SBOS448G pp.3,4,6 | 3–5.5 V | 6 V | TI SBOS448G p.14 Table 1 |
| [INA226-CURRENT](https://www.ti.com/lit/ds/symlink/ina226.pdf) | TI SBOS547C pp.3,4,6 | 2.7–5.5 V | 6 V | TI SBOS547C p.18 Table 6-2 |
| [INA228-CURRENT](https://www.ti.com/lit/ds/symlink/ina228.pdf) | TI SLYS021A pp.3–4 | 2.7–5.5 V | 6 V | TI SLYS021A p.19 Table 7-2 |
| [ADS101x-ADC](https://www.ti.com/lit/ds/symlink/ads1015.pdf) | TI SBAS473F p.4 §6.1/6.3 | 2–5.5 V | 7 V | TI SBAS473F p.16 Table 7-2 |
| [ADS111x-ADC](https://www.ti.com/lit/ds/symlink/ads1115.pdf) | TI SBAS444E p.4 §5.1/5.3 | 2–5.5 V | 7 V | TI SBAS444E p.20 Table 7-2 |


地址引脚使用现有 `pinRules` 执行，检测阶段 SCH，版本均为 1.0.0，离散连接判据无物理单位。已装配器件的目标引脚明确无网时 FAIL。离线解析歧义、网表不全、引脚缺失不能断言开路，分区网名与未识别内部连接可能干扰判定。应按上表地址表接至有效参考并确认时序。两项测试均见 `tests/engineering.test.ts` 的 “certain open vs unparsed and DNP”。

| ID | 名称和对象 | 变更 |
|---|---|---|
| DS-ADS-ADDR-FLOAT | ADS101x / ADS111x 的 ADDR 开路 | 增加 |
| DS-INA226-ADDR-FLOAT | INA219 / INA226 / INA228 的 A0、A1 开路 | 保留已有 ID，细分原厂表及供电范围，补登合约 |

物料核对采用 [INA219AIDCNR C87469](https://www.lcsc.com/product-detail/C87469.html) 与 [INA226AIDGSR C49851](https://www.lcsc.com/product-detail/C49851.html)。旧映射 [C48914](https://www.lcsc.com/product-detail/C48914.html) 对应 AT24C02C-XHM-T。经销商条目仅用于型号对应，不用于电气限值。

## 逐项规则卡

以下版本均为 1.0.0。每项的 ID 同时对应 `tests/engineering.test.ts` 中的用例名或参数化用例。公式按统一 SI 量纲书写，程序按字段后缀换算。资料原文链接见后文。板级保证值与原厂推荐、经验筛查分别列出，未引入没有原文依据的行业强制阈值。

### 1. ADC 引脚直流输入范围 · `DS-ADC-AIN-WINDOW`

SCH · 器件专属，自动核对 · 越界 RISK

- 适用范围为ADS101x / ADS111x 直流引脚，采用同一参考下已声明的电源和输入范围。
- 输入为读取器件及连线证据。
- 核对 `每个 AINx 的正常工作范围为 GND 至 VDD (V)，不能用 PGA 差分满量程代替`。
- 依据为 TI SBAS444E p.4 §5.3, SBAS473F p.4 §6.3。
- 例外与误报因素包括独立极值不一定同时出现。电源斜坡、保护钳位和瞬态需另查。
- 建议限制输入范围，核查最小 VDD、单端电压、差分信号和缓冲驱动。

### 2. ADC 直接旁路标称容量 · `DS-ADC-BYPASS`

SCH · 器件专属，自动核对 · 越界 RISK

- 适用范围为ADS101x / ADS111x，逐个查 VDD 与本地 GND 之间直连的已装配电容。
- 输入为读取器件及连线证据。
- 核对 `至少一个已解析标称容量 ≥ 0.1 µF 的直接旁路候选，仅验证原理图候选`。
- 依据为 TI SBAS444E §10.2 p.37, SBAS473F §9.3.2 p.33。
- 例外与误报因素包括共享电源、并联小电容、模块外置旁路、DC 偏压和物理距离需复核。
- 建议按原厂要求在电源引脚附近配置低阻抗旁路，核对实际偏压下有效容量。

### 3. I²C 硬件地址重合 · `PROTO-I2C-STRAP-COLLISION`

SCH · 器件专属，自动核对 · 越界 RISK

- 适用范围为同一 SDA/SCL 上有多个已建模的装配器件。
- 输入为读取器件及连线证据。
- 核对 `GND/电源/SDA/SCL 编码 0..3。ADS 地址=0x48+ADDR，INA 地址=0x40+4×A1+A0，比较七位地址`。
- 依据为 TI SBAS444E p.20, SBAS473F p.16, SLYS021A p.19 表7-2, SBOS448G p.14 表1, SBOS547C p.18 表6-2。
- 例外与误报因素包括互斥上电、隔离开关或只写广播可有意复用地址。未覆盖其它从机和跨缓冲段。
- 建议改变地址接线或分离总线，复核 SDA 绑带的保持时间。

### 4. I²C 并联上拉窗口 · `PROTO-I2C-PULLUP-WINDOW`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为直接接至同一 rail 的无源开漏上拉，modeKhz 为 100、400 或 1000。另需 rail。
- 输入为`modeKhz`、`busPf`、`volMaxV`、`iolMa`、`tolerancePct`。
- 核对 `Rmin=(Vmax−VOL)/IOL，Rmax=tr/(0.8473 Cb)，并联 Rp 的公差范围须在窗口内 (Ω)`。
- 依据为 NXP UM10204 §7.1, TI SLVA689A p.3 (1),(5),(6), 表2-1。
- 例外与误报因素包括加速器、主板上拉、电平转换、分段总线不适用此单段模型。
- 建议检查总线总电容与最弱灌电流，调整并联上拉或降速，在远端测量上升时间。

### 5. 推挽接口直流噪声裕量 · `PROTO-DC-NOISE-MARGIN`

SCH · 确定性，按板级保证条件核对 · 越界 FAIL

- 适用范围为同网推挽输出至 peer 输入，阈值适用于实际供电、温度和电流。另需 peer。
- 输入为`vohMinV`、`volMaxV`、`vihMinV`、`vilMaxV`、`requiredMarginV`。
- 核对 `min(VOHmin−VIHmin, VILmax−VOLmax) ≥ 板级裕量 (V)`。
- 依据为 TI SZZA036C pp.56–57。
- 例外与误报因素包括禁止套用到开漏、三态未使能或电流型接口。负裕量表示设计保证不足。
- 建议选择满足两端门限的缓冲器或电平转换器，复核负载。

### 6. 启动充电电流 · `ELEC-STARTUP-INRUSH`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为线性电压斜坡，目标为电源网上的已装配电容，输入整网有效电容上界。另需 rail。
- 输入为`effectiveUf`、`swingV`、`rampUs`、`budgetA`。
- 核对 `I=Ceff×ΔV/Δt (µF·V/µs=A) ≤ 扣除负载后的电流预算`。
- 依据为 TI SLVA670A p.2 (1)。
- 例外与误报因素包括非线性软启动、电容偏压与限流会改变峰值。
- 建议延长斜坡或分批打开负载，验证电源跌落。

### 7. 降压电感峰值与饱和 · `ELEC-BUCK-PEAK-CURRENT`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为连续导通降压，net 为输出，rail 为开关节点，目标为电感。另需 rail。
- 输入为`vinV`、`voutV`、`duty`、`fsKhz`、`inductanceUh`、`loadA`、`isatA`。
- 核对 `ΔI=(Vin−Vo)D/(fL)，Ipk=Io+ΔI/2 ≤ Isat (A)`。
- 依据为 TI SLVA477C pp.2–3,5–6 (2),(4)。
- 例外与误报因素包括跳脉冲、非连续导通、启动及短路须另算。Isat 取工作温度和指定降感比。
- 建议增大饱和电流余量，复核峰值限流和热额定。

### 8. 输出电容与 ESR 纹波 · `ELEC-BUCK-RIPPLE`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为外部补偿连续降压，指定输出电容组与最坏纹波。另需 rail。
- 输入为`rippleA`、`fsKhz`、`effectiveUf`、`esrMohm`、`budgetMv`。
- 核对 `ΔVpp 上界估算=ΔI/(8 f Ceff)+ESR×ΔI (mV) ≤ 预算`。
- 依据为 TI SLVA477C pp.2–3,5–6 (12),(13), TI SLUP346 fig.15。
- 例外与误报因素包括两项峰值可错相，未模拟 ESL、环路和高频振铃。
- 建议按直流偏压与温度校正电容，核对 ESR、稳定性与实测纹波。

### 9. 降压卸载过冲 · `ELEC-BUCK-UNLOAD`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为连续降压正输出电容组，负载电流下降。另需 rail。
- 输入为`stepA`、`inductanceUh`、`voutV`、`allowedMv`、`effectiveUf`。
- 核对 `Ceff ≥ ΔI² L/(2 Vo Vos) (µF)`。
- 依据为 TI SLVA477C pp.2–3,5–6 (14)。
- 例外与误报因素包括仅作卸载筛查，主动泄放或特殊控制器需实测。
- 建议复核有效容量、允许过冲和环路补偿，用电子负载验证。

### 10. 运放共模与摆幅 · `ELEC-OPAMP-WINDOW`

SCH · 确定性，按板级保证条件核对 · 越界 FAIL

- 适用范围为给出实际负载、供电与温度下保证的共模和输出区间。
- 输入为`cmMinV`、`cmMaxV`、`outMinV`、`outMaxV`、`cmLowV`、`cmHighV`、`swingLowV`、`swingHighV`。
- 核对 `[cmMin,cmMax] ⊆ [cmLow,cmHigh] 且 [outMin,outMax] ⊆ [swingLow,swingHigh] (V)`。
- 依据为 TI TLV900x SBOS833R p.26 §8.3.2–3 (方法示例，限值取目标器件)。
- 例外与误报因素包括典型值不能代替保证值，轨到轨仍受负载限制。
- 建议调整偏置、增益或电源，复核全温区保证的摆幅。

### 11. 正弦全功率压摆率 · `ELEC-OPAMP-SLEW`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为线性运放的正弦输出。
- 输入为`vppV`、`frequencyKhz`、`slewVPerUs`。
- 核对 `SR > π Vpp f (V/µs)`。
- 依据为 TI Op Amps for Everyone SLOD006B ch.16 表16-3 前, ADI Basic Linear Design ch.1 PDF p.70。
- 例外与误报因素包括非正弦波要按最大斜率核算，恰好相等不留余量。
- 建议降低输出幅度或频率，选择更高全功率带宽的放大器。

### 12. 交流耦合输入偏置回路 · `ELEC-INAMP-BIAS-RETURN`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为无内部偏置的仪放输入，rail 为已确认的直流参考。另需 rail。
- 输入为无需额外数值。
- 核对 `信号线上除目标输入仅见串联电容且无到参考的直流通道时提示风险`。
- 依据为 ADI A Designer’s Guide to Instrumentation Amplifiers 3rd ed. ch.5 figs.5-3A,5-4。
- 例外与误报因素包括内部偏置、变压器中心抽头、多级反馈需复核。
- 建议为每个输入提供合适的直流偏置回路，检查偏置误差和共模范围。

### 13. 采样保持建立时间 · `ELEC-ADC-ACQUISITION`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为一阶 SAR 采样模型，满幅跳变，半 LSB 误差。
- 输入为`bits`、`sourceOhm`、`switchOhm`、`internalOhm`、`holdPf`、`amplifierUs`、`temperatureUs`、`acquisitionUs`。
- 核对 `tacq ≥ tamp + (Rs+Rss+Ric) Chold ln(2^(n+1)−1) + ttemp (µs)`。
- 依据为 Microchip ADC Acquisition Requirements §43.3 eq.43-1。
- 例外与误报因素包括不适用于 ΣΔ、主动驱动多极点或储能电容网络。
- 建议增加采样窗、降低源阻抗或加缓冲，再核对切换通道后的建立误差。

### 14. 晶体实际负载电容 · `ELEC-XTAL-LOAD-VALUE`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为双端无源 Pierce 晶体直接对 rail 接两组负载电容，允许两个接到同一参考的外壳地焊盘。另需 rail。
- 输入为`strayPf`、`targetPf`、`tolerancePf`。
- 核对 `|C1 C2/(C1+C2)+Cs−CL| ≤ 设计容差 (pF)`。
- 依据为 ST AN2867 Rev 24 §3.3 p.12。
- 例外与误报因素包括片内可调电容、串联阻尼或多支路需提取等效参数。
- 建议调整负载电容，并实测频偏和启动裕量。

### 15. 栅极平均驱动预算 · `ELEC-GATE-CHARGE`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为常规单极驱动，目标 MOSFET 的 G 极，Qg 与工作点相符。
- 输入为`chargeNc`、`driveV`、`fsKhz`、`budgetMa`、`budgetMw`。
- 核对 `Iavg=Qg f (mA)，Pgate=Vdrive Iavg (mW)，分别核对预算`。
- 依据为 TI SLUA618A pp.12–14 (9)。
- 例外与误报因素包括此功耗分布在整个栅极回路，不能全部计入驱动芯片。
- 建议复核驱动供电与损耗分配，降低开关频率或选用较低 Qg 器件。

### 16. 米勒平台与开通损耗 · `ELEC-MILLER-TURNON`

SCH · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为硬开通 N 沟道 MOSFET，给出相应工况下的等效电容和阻抗。
- 输入为`driveV`、`plateauV`、`thresholdV`、`driverOhm`、`gateOhm`、`internalOhm`、`cissPf`、`crssPf`、`vdsV`、`loadA`、`fsKhz`、`budgetMw`。
- 核对 `I2,3=(Vdrv−{(Vpl+Vth)/2,Vpl})/ΣR，t2=Ciss(Vpl−Vth)/I2，t3=Crss Vds/I3，Pon=Vds IL(t2+t3) f/2 (mW)`。
- 依据为 TI SLUA618A pp.12–14 (11)–(14)。
- 例外与误报因素包括不包括关断、反向恢复、寄生振铃或软开关。Crss 非线性。
- 建议复核平台电流与栅阻，用双脉冲测试测量开通能量。

### 17. 边沿与传播延时 · `PCB-EDGE-DELAY`

PCB · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为单层、无过孔、两个端点之间的连续无分支走线，未按传输线处理的点对点数字信号。另需 peer。
- 输入为`riseNs`、`fallNs`、`delayPsPerMm`。
- 核对 `td=长度×单位延时，td ≥ min(tr,tf)/2 时复核端接`。
- 依据为 ADI MT-097 p.1, High Speed System Applications §4 slides 4.35–4.37。
- 例外与误报因素包括已仿真端接、损耗线和慢边沿源需按实际波形判定。
- 建议用叠层传播参数和 IBIS 模型复核阻抗、反射与端接。

### 18. RS-485 分支电长度 · `PCB-RS485-STUB`

PCB · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为单层、无过孔、两个端点之间的连续无分支走线，收发器到干线接点的独立支线。另需 peer。
- 输入为`riseNs`、`delayPsPerMm`。
- 核对 `td=长度×单位延时，td > tr/10 时复核 (ns)`。
- 依据为 TI SLLA272D §6 p.3 (1)。
- 例外与误报因素包括不能以整条干线代替支线，电缆段须单独考虑。
- 建议缩短支线或选择较慢边沿的驱动器，验证远端波形。

### 19. 静电入口至 TVS 折角 · `PCB-ESD-BEND`

PCB · 条件模型，超界人工复核 · 越界 RISK

- 适用范围为单层、无过孔、两个端点之间的连续无分支走线，入口至 TVS 焊盘的直线段布线。另需 peer。
- 输入为无需额外数值。
- 核对 `任一相邻线段方向改变超过 45° 时复核`。
- 依据为 TI SLVA680A §2.2 p.5 fig.2-3。
- 例外与误报因素包括圆弧离散、焊盘内折线和特殊回流方案需人工判断。
- 建议缩短入口至 TVS 路径，优先直线或大半径圆弧，检查泄放回流。


五项新增模型均需指定工况和来源。Ua 表示 µA，KPerW 表示 K/W，C 表示 °C，W 表示瓦，sharedZMohm 表示 mΩ。ADJ 与 CCM 检查需指定 rail，前者为输出参考网，后者为开关节点。结温检查需填 footprint。共阻抗与首次到达检查需填 peer。按实际板级预算设置数值。示例策略只用于演示和复现。

### 20. 可调线性稳压器输出范围 · `ELEC-ADJ-OUTPUT`

SCH · v1.0.0 · 板级工况模型 · 越界 RISK

- 适用条件为OUT 与 ADJ 间为 R1，ADJ 与 rail 间为 R2，ADJ 向外供电流，已满足最小负载及压差。
- 参数为 `refMinV`, `refMaxV`, `adjMinUa`, `adjMaxUa`, `tolerancePct`, `allowedMinV`, `allowedMaxV`。
- 核对 `Vo=Vref(1+R2/R1)+Iadj R2 (V)，以独立极值计算上下界，超出板级区间时复核`。
- 依据为 Horowitz & Hill, The Art of Electronics 3e p.605 (9.1), TI LM317 Rev Z p.8。
- 负向调整电流、远程取样、电位器和主动设定网络需另算。电阻公差按共同上界输入。
- 核实引脚电流方向及全温范围，调整两电阻和精度，确认最小负载。
- 测试见 `tests/engineering.test.ts#ELEC-ADJ-OUTPUT`。

### 21. 独立散热器稳态结温 · `ELEC-HEATSINK-JUNCTION`

SCH · v1.0.0 · 板级工况模型 · 越界 RISK

- 适用条件为单热源经外壳、界面和独立散热器散热，必须绑定目标封装。
- 参数为 `ambientC`, `powerW`, `jcKPerW`, `csKPerW`, `saKPerW`, `limitC`。
- 核对 `Tj=Ta+P(θJC+θCS+θSA) (°C)，高于设计上限时复核`。
- 依据为 Horowitz & Hill, The Art of Electronics 3e §9.4.1 p.624 (9.2)。
- 共享散热器、并联热路和瞬态需独立模型。θJA 不能作为 θJC 使用。
- 按安装方向、风速和界面材料重核热阻，实测壳温。
- 测试见 `tests/engineering.test.ts#ELEC-HEATSINK-JUNCTION`。

### 22. 降压连续导通边界 · `ELEC-BUCK-CCM-BOUNDARY`

SCH · v1.0.0 · 板级工况模型 · 越界 RISK

- 适用条件为要求正电流连续导通的理想固定频率降压，电感在 rail 开关节点与 net 输出之间。
- 参数为 `vinMaxV`, `voutV`, `fsMinKhz`, `inductanceMinUh`, `loadMinA`。
- 核对 `Icrit=Vo(1−Vo/Vin,max)/(2 fmin Lmin) (A)，Iload,min ≤ Icrit 时复核`。
- 依据为 Horowitz & Hill, The Art of Electronics 3e §9.6 pp.643–644 (9.3c,e,h), Ex.9.8。
- 允许断续、跳脉冲或强制反向电流的设计无需套用此约束。轻载边界与饱和上限分别检查。
- 验证轻载模式与环路稳定性，按偏压和温度核实有效电感。
- 测试见 `tests/engineering.test.ts#ELEC-BUCK-CCM-BOUNDARY`。

### 23. 共阻抗耦合噪声 · `ELEC-COMMON-IMPEDANCE`

SCH · v1.0.0 · 板级工况模型 · 越界 RISK

- 适用条件为主器件与 peer 共用指定电源或回流网，已确认同一频点的共享路径与电流分量幅值。
- 参数为 `frequencyKhz`, `sharedZMohm`, `currentMa`, `budgetMv`。
- 核对 `Vnoise=|Zshared| × |I| (mV)，单频噪声幅值超过接收端预算时复核`。
- 依据为 Henry W. Ott, Electromagnetic Compatibility Engineering §1.13.2 Figs.1-9,1-10，按共用阻抗压降换算。
- 同网只表明连通。需给出共享段的实测或提取阻抗及实际流经该段的干扰电流，不能代入整网直流电阻或负载总电流。
- 降低公共回路阻抗，缩短共享路径，测量接收端参考电位。
- 测试见 `tests/engineering.test.ts#ELEC-COMMON-IMPEDANCE`。

### 24. 传输线首次到达电压 · `PCB-FIRST-ARRIVAL`

PCB · v1.0.0 · 板级工况模型 · 越界 RISK

- 适用条件为单层、无过孔、两个端点之间的连续无分支走线，零初始电压、正向阶跃、均匀低损耗单端线、等效纯电阻源与负载。
- 参数为 `sourceV`, `sourceOhm`, `z0Ohm`, `loadOhm`, `riseNs`, `delayPsPerMm`, `allowedMinV`, `allowedMaxV`。
- 核对 `Vi=Vs Z0/(Rs+Z0)，ΓL=(RL−Z0)/(RL+Z0)，V1=Vi(1+ΓL) (V)，首次平台超出指定区间时复核`。
- 依据为 Eric Bogatin, Signal and Power Integrity – Simplified 3e §7.12 Fig.7-17, ADI TNJ-039 (13) Figs.9–11。
- 需上升时间短于往返延时以区分首个平台。钳位、容性输入、分支及后续反射须仿真。
- 核对阻抗、驱动与端接，结合 IBIS 和实际采样时刻检查接收波形。
- 测试见 `tests/engineering.test.ts#PCB-FIRST-ARRIVAL`。

## 资料阅读记录

仅将取得并核查的具体段落纳入依据。技术图表按原文版本定位，手册与应用笔记分别使用。未附第三方书籍、数据手册全文或外部工程文件。

| 已查阅的书籍或专题 | 阅读位置及用途 |
|---|---|
| [TI Op Amps for Everyone](https://e2echina.ti.com/cfs-file/__key/telligent-evolution-components-attachments/00-52-01-00-00-04-59-46/OP-amp-for-everyone.pdf) | SLOD006B 第 16 章表 16-3 前，正弦输出峰值斜率 |
| [ADI Basic Linear Design](https://www.analog.com/media/en/training-seminars/design-handbooks/basic-linear-design/chapter1.pdf) | 第 1 章 PDF 第 70 页，全功率带宽和压摆率 |
| [ADI High Speed System Applications](https://www.analog.com/media/en/training-seminars/design-handbooks/High-Speed-System-Applications/Section4.pdf) | 第 4 节投影片 4.35–4.37，边沿和传输线，结合 MT-097 |
| [ADI A Designer’s Guide to Instrumentation Amplifiers](https://www.analog.com/media/en/training-seminars/design-handbooks/designers-guide-instrument-amps-complete.pdf#page=114) | 第三版第 5 章图 5-3A、5-4，偏置回流 |
| [TI Fundamentals of MOSFET and IGBT Gate Driver Circuits](https://www.ti.com/lit/ml/slua618a/slua618a.pdf) | SLUA618A 第 12–14 页，栅极充电、平台和过渡损耗 |
| [TI Power Supply Design Seminar 2016/17](https://www.ti.com/seclit/ml/slup346/slup346.pdf#page=13) | SLUP346 第 12–13 页图 15，四开关示例中容性与 ESR 分量的关系。降压公式取 SLVA477C |
| [Horowitz 与 Hill，The Art of Electronics 第三版](https://artofelectronics.net/wp-content/uploads/2016/02/AoE3_chapter9.pdf) | 第 9 章印刷页 605 式 9.1，624 式 9.2，643–644 式 9.3 和练习 9.8。调整电流误差、稳态热路及临界导通 |
| [Bogatin，Signal and Power Integrity – Simplified 第三版](https://www.informit.com/articles/article.aspx?p=2916283&seqNum=12) | §7.12 源端分压与图 7-17，[§7.14 参考面切换](https://www.informit.com/articles/article.aspx?p=2916283&seqNum=14) 用于人工复核 |
| [Henry W. Ott，Electromagnetic Compatibility Engineering](https://catalogimages.wiley.com/images/db/pdf/9780470189306.excerpt.pdf#page=3) | §1.13.2 图 1-9 和 1-10，公共地和电源阻抗引起的耦合 |
| [ADI TNJ-039](https://www.analog.com/media/jp/landing-pages/WEB_Lab/TNJ-039.pdf#page=5) | 式 13、图 9–11，阻性负载反射系数和到达电压 |
| [TI LM317 Rev Z](https://www.ti.com/lit/ds/symlink/lm317.pdf) | 第 8 页调整引脚电流的典型与最大值。实际输入需用目标订货型号的范围 |

**待研究，未取得可核验正文或未完成指定章节核查。** 《高速数字设计：黑魔书》、Printed Circuits Handbook、Switching Power Supply Design、Fundamentals of Power Electronics。IPC-2221、IPC-2152、IPC-7351、IPC-6012 的具体版本与条款也待取得授权正文后核验。Infineon、Espressif 的专项扩展与更多完整参考板资料留待后续。未根据书名、目录或旧代码倒推上述资料的条款。

| 原厂文档 | 实际使用的内容 |
|---|---|
| [NXP UM10204](https://www.nxp.com/docs/en/user-guide/UM10204.pdf) 与 [TI SLVA689A](https://www.ti.com/lit/an/slva689a/slva689a.pdf) | §7.1 和第 3 页式 1、5、6 及表 2-1。Standard、Fast、Fast-mode Plus 上升时间上限分别为 1000、300、120 ns，代码复用原有 computeI2cPullupBounds |
| [TI SZZA036C](https://www.ti.com/lit/an/szza036c/szza036c.pdf) | 第 56–57 页的输入输出门限，板级裕量由项目给出 |
| [TI SLVA670A](https://www.ti.com/lit/an/slva670a/slva670a.pdf) 与 [SLVA477C](https://www.ti.com/lit/an/slva477c/slva477c.pdf) | 浪涌式 1，降压式 2、4、12–14 |
| [TI TLV900x](https://www.ti.com/lit/ds/symlink/tlv9002.pdf) | SBOS833R 第 26 页 §8.3.2–3，用于共模与摆幅的检查方法。未将此器件数值移植给其他运放 |
| [Microchip ADC Acquisition Requirements](https://onlinedocs.microchip.com/oxy/GUID-BA964748-63AC-4D4B-AD5F-E96EAA995DF8-en-US-22/GUID-27235A57-0619-428A-86DB-257BEE32FC2F.html) | §43.3 式 43-1，采样开关及保持电容模型，只适用于等效结构 |
| [ST AN2867](https://www.st.com/content/ccc/resource/technical/document/application_note/c6/eb/5e/11/e3/69/43/eb/CD00221665.pdf/files/CD00221665.pdf/jcr%3Acontent/translations/en.CD00221665.pdf) | Rev 24 第 12 页 §3.3，双侧负载及寄生 |
| [ADI MT-097](https://www.analog.com/media/en/training-seminars/tutorials/MT-097.pdf) | 第 1 页，较快边沿的一半为复核线，非通用强制指标 |
| [TI SLLA272D](https://www.ti.com/lit/an/slla272d/slla272d.pdf) 与 [SLVA680A](https://www.ti.com/lit/an/slva680a/slva680a.pdf) | §6 式 1 与 §2.2 图 2-3，分别用于独立支线和 ESD 入口折角复核 |
| [TI ADS111x](https://www.ti.com/lit/ds/symlink/ads1115.pdf) | SBAS444E §9.1.6 图 9-4 应用连接与 §10.2 布局示例。参考示例用于限定检查范围，不把整套设计视作所有应用的标准 |

## 复现与边界

```bash
npm run typecheck
npm run typecheck --prefix ui
npm run build --prefix ui
npm run build:server --prefix ui
npm test
node --test tests/engineering*.test.ts
node scripts/engineering-regression.mjs /path/to/boards /path/to/original-source
node scripts/engineering-regression.mjs /path/to/boards
```

回归清单见 `docs/engineering-boards.json`。按 repo、rev 和 path 取得获准使用的原始工程，以 file 命名，脚本逐件核对 SHA-256，扫描前后检查一致性。任一异常都会写入标准错误并令总退出码非零。该脚本汇报解析规模与告警差异，不生成通过率。没有真实固件、电流波形、受控阻抗参数或材料认证时，不能将估算升级成实测或合规结论。
