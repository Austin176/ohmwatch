# OhmWatch 工程规则使用与来源

本次变更基于 [463d317](https://github.com/Austin176/ohmwatch/tree/463d3175c49738fee538e668f266904ca5e552fd)。保留 v1.1.0 版本号，未发版。软件负责核对工程证据与给定工况，最终放行仍需设计者结合生产资料、原生 ERC/DRC 和实测判断。

## 虚拟上电中的电源仿真（pdn-2）

单板扫描后打开“虚拟上电 → 电源仿真”，选择网络，填写或导入 JSON，运行后可导出带工况的结果。切换网络会清空当前编辑内容。不同项目、重新扫描或编辑工况后须重新计算。界面沿用当前扫描快照，未保存到磁盘的 EDA 改动不会进入计算。只在本地计算，不改变原工程和审核结果。

### 运行环境

主程序不依赖 Python。该页运行时需要独立 Python 环境和 `src/analyzer/pdn/requirements.txt` 中的 NumPy、SciPy、Shapely。推荐 Python 3.12 或更新版本。例如 Windows 在仓库根目录执行以下命令后再启动工作台。

```powershell
python -m venv <PDN_VENV_DIR>
$env:OHMWATCH_PYTHON = '<PDN_VENV_DIR>\Scripts\python.exe'
& $env:OHMWATCH_PYTHON -m pip install -r src/analyzer/pdn/requirements.txt
```

已激活的虚拟环境也可以直接提供 python（非 Windows 为 python3）。解析顺序为 OHMWATCH_PYTHON、开发目录 node_modules/.ohmwatch-pdn 内的解释器、系统命令。桌面打包携带求解脚本和依赖清单，解释器另装。求解超时 120 秒，每个服务一次运行一项。

### 工况样例

下例仅演示格式，请按实际板的焊盘、叠层和工况替换。电流是各焊盘分配值，不能把整轨电流重复填给每个球脚。多个源被视为等电位。可选 sense 是反馈采样焊盘。platedPads 用于明确确认本网络所有圆孔金属化通孔焊盘，按顶层注入或取流，槽孔及盲埋孔暂不支持。

```json
{
  "net": "VDD", "sources": ["L1.1"], "platedPads": [],
  "loadsA": {"U1.1": 1}, "limitsMv": {"U1.1": [750, 850]},
  "supplyMv": 800, "accuracyPct": 1, "returnMohm": 1,
  "copperC": 20, "zMm": [0, 1.5], "copperUm": [35, 35],
  "platingUm": 18, "meshMm": 0.1,
  "dynamic": {
    "fraction": 0.5, "slewAUs": 10, "delayUs": 0.5, "sourceUf": 40, "loadUf": 20,
    "pathNh": 1, "localNh": 0.2, "sourceEsrMohm": 2, "loadEsrMohm": 2, "inductorNh": 220, "vinMv": 4500
  },
  "thermal": {"ambientC": 25, "h": 25, "limitC": 80,
    "heatSources": [{"ref": "U1", "watts": 1, "sideMm": 5}]}
}
```

- 直流按层合并 PCB 焊盘、走线、过孔环和实铺多边形，三角形电阻网格通过孔铜桶连接。zMm 是各铜层中心距顶层中心的深度，copperUm 是对应厚度，platingUm 为镀铜厚度。70℃ 等铜温为输入假设。returnMohm 是外加等效回路电阻，未联立求解地网。结果给出逐引脚压降、稳压精度上下界、铜损及电压余量。以不同 meshMm 复核收敛性。
- 动态按各负载同比增减，fraction 表示阶跃幅度相对于总负载的比例。对每个引脚使用等效路径，从两组有效电容、ESR 和路径电感求升载下限及卸载上限。电感电流延迟后按输入输出压差限制爬升斜率。延迟、有效容量和寄生均需验证。未模拟控制器闭环、共用输入、开关纹波及长期恢复。波形保留极值点。
- 稳态板温按矩形板（忽略圆角）、六面体网格、铜 380 W/(m·K)、基材 0.30 W/(m·K)、双面等效散热系数 h（W/(m²·K)）估算。所选轨铜损按峰值板温修正；只计此轨及手填热源，其他铺铜参与导热。手填热源按单面器件焊盘中心附近的正方形区域分配入板热功率。最长边 80 格，最多 8 层，不能分辨微小缩颈内部热点或推断结温。每层色阶独立。
- SIM_PASS 仅对应给定条件，SIM_RISK 表示模型越界，UNKNOWN 表示缺参、几何不支持或求解失败。动态或温度缺参不会抹去直流结果。导出含扫描号、工程哈希、模型和工况几何摘要，若扫描带有 Gerber 则附包摘要。求解使用 PCB 几何，不能替代 Gerber 核对、量测与生产签核。

### 闭环开关工况

在“稳压模型”选择“闭环开关 · 恒导通时间”，并在工况里设置单个源焊盘及同轨的 `sense` 采样焊盘。旧工况没有 `dynamic.controller` 时仍使用延迟模型。切换时控制器参数恢复示例值。闭环参数可以在 JSON 中编辑。下例是行为模型假设，未拟合厂家环路。

```json
{
  "type":"cot-psm", "kpAPerMv":0.10, "kiAPerMvUs":0.024,
  "peakA":7.7, "valleyA":6.5, "highMohm":11, "lowMohm":10.5,
  "dcrMohm":5.8, "frequencyMHz":2.4, "latencyNs":30,
  "stepNs":2, "bandMv":8, "recoverUs":20, "phase":0,
  "steps":1, "pauseUs":8
}
```

- 正向与回流等效路径由直流压降相对于采样焊盘的差值折算。每个负载独立等效为总电流的单条路径。采样处电压误差驱动 PI 电流指令，电感谷值比较决定恒导通脉冲。用梯形积分更新电感电流、两组电容电压和走线电流，考虑通态电阻、DCR、ESR、比较器延迟、峰值关断和零电流钳位。模型不读取负载指令来直接调节脉宽。
- `frequencyMHz` 决定参考周期，恒导通时间为参考周期乘以设定电压与输入电压之比。实际触发由反馈决定。`phase` 为预运行时间增加的标称周期比例，不代表锁定开关相位。增益、延迟、限流点及电感参数要用实际器件和测量值校准。低负载零电流钳位近似 PSM，完全卸载且无泄放时可能不恢复。
- 加载和卸载各计算稳压精度上、下角。总变化量为满载电流乘 `fraction`，分成 `steps` 个相等斜坡，间隔 `pauseUs`。初稳偏差或恢复时间超限、触发峰值限流、任一方向超出任一引脚电压窗口均为 SIM_RISK。恢复从最后一段结束起算，要求余下观察窗内持续位于目标值 ±`bandMv`。波形显示最紧电压余量路径，峰值电流和恢复时间取全部等效路径最差值，可能来自不同引脚。
- 仅适用于正向单源降压电源的已启动工况。未实现 TI 专有 DCS-Control、软启动、打嗝保护、封装、共享输入或多路负载耦合。未覆盖强制 PWM 负电流模式。不得据此自动豁免细线、生产或实测要求。依据见 [TPS62867 数据手册](https://www.ti.com/lit/ds/symlink/tps62867.pdf) 第 7、8 节。厂家 [SLUM932](https://www.ti.com/lit/zip/slum932) 需要兼容的 PSpice 环境。

## 电源路径与制造复核

在策略的 `operatingConditions.engineering` 数组中加入下列工况对象。`designator` 指源端，`peer` 指负载。请替换测试位号、参数和出处，实际扫描不会自动套用样例电流。

```json
{
  "ruleId": "PCB-DC-PATH",
  "designator": "J1",
  "peer": "U1",
  "net": "3V3",
  "source": "示例工况，单源单负载试验板",
  "values": {
    "currentA": 1,
    "copperOz": 1,
    "ambientC": 25,
    "maxRiseC": 20,
    "maxDropMv": 50,
    "viaMohm": 0
  }
}
```

- `viaMohm` 是每个换层过孔的电阻，只有无过孔时可填 0。使用 [TI TIDUCS7 第 8–9 页](https://www.ti.com/lit/ug/tiducs7/tiducs7.pdf) 的铜电阻和温升模型。按温升上限估计导体电阻，再用节点电导解各支路电流。内外层使用不同温升系数。
- 仅支持单源单负载、中心端点相接、最多 256 段且铜厚一致的网络。按同网实铺轮廓到中心线的最小净距保守估算并联铜带，扣除孔洞，不重复叠加原线宽。只计算正向压降，不包含回路、焊点、热耦合与实际温度。断开、无法解析的分支、多端供电和缺参返回 `UNKNOWN`。未配置工况不会获得该项 `PASS`。
- 参考电位只根据两只已知阻值与精度的装配电阻、已知供电、地和兼容的高阻输入推导。区间按最坏阻差组合计算，缺少电源公差时只代表标称供电。显式工况优先。推导不包含上电过程、输入漏电及纹波。
- [嘉楠设计指南](https://www.kendryte.com/k230/en/v2.1-rc.1/00_hardware/K230_Hardware_Design_Guide.html) 提供 K230 和 LPDDR3 参考约束。[TPS62825](https://www.ti.com/lit/ds/symlink/tps62825.pdf) 按固定与可调后缀区分。[TPS62867 表 8-2](https://www.ti.com/lit/ds/symlink/tps62867.pdf) 给出选压电阻。保留每项资料的来源等级。
- 仅在同时完成 SYNC 配准和 GBR 检查时，才用同坐标、同层的实铺轮廓与唯一过孔核实铜线接触。异网接触报错，歧义保留 `UNKNOWN`。单独 Gerber 不推断 PCB 网络。钻孔图支持外多边形减去内部多边形、圆形镂空。涉及制造层的复杂减法仍需完整布尔间距复核。
- 过孔回流检查要求参考地过孔能连接换层所需的参考层。短线、局部避空和 3 mm 半径为几何筛查条件，详见 [TI SPRAAR7J §2.4](https://www.ti.com/lit/an/spraar7j/spraar7j.pdf)。高速和多负载电源网络仍需要完整叠层、实际负载和独立仿真。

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

## 通用电路仿真

左侧波形图标或工作台「电路仿真」可独立使用。选择 RC 低通示例，点击「运行仿真」，移动游标读取电压。点击读数切换信号，最多对比四条同单位曲线。工作点直接显示各节点电压及可用支路电流，正电流方向按网表引脚顺序。当前画布和网表分别自动保存一份本地草稿。

每行输入一个 SPICE 元件，节点 0 为参考地。支持 R、C、L，电压源和电流源，D、Q、M 及其内联 .model，受控源和互感。示例采用教学参数，跟随器采用无电源轨限制的理想受控源。输入 m 为毫、Meg 为兆。分析设置自动生成，勿粘贴标题、.end、控制命令或外部库。不执行文件引用。扫描工程后，可按位号或网络追加有明确数值、两个不同有效节点的 R/C/L，GND 转为 0。只导入所选元件，请检查并补齐其余边界条件。切换工程或板卡不会重写编辑区，同名节点会连接。

- 瞬态输入步长和截止时间，例如 10u 15m。求解器使用自适应时间点。
- 交流输入每十倍频点数、起止频率，例如 60 10 1Meg。信号源须指定 AC 幅度。电压、电流幅值分别相对 1 V、1 A，显示下限 −300 dB，零幅值相位无意义。输入为 AC 1 V 时输出电压的 dBV 数值可直接用于读增益。
- 直流扫描输入电源或电阻位号、起止值和步长，例如 V1 0 5 0.01。

使用 @o.z/ngspice-wasm，随 UI 构建，按需在本地 Worker 运行。限 500 行元件与模型、10000 个请求步长、500000 个原始标量或复数采样、15 秒。运行结果不修改原工程或审查结论。安装 UI 依赖后用 node --test tests/circuit.test.ts 验证。

### 图形化原理图仿真

从「电路仿真 → 原理图仿真」进入，默认显示 RC 低通。点击「新建」清空画布，也能通过「撤销」恢复。点击或拖入工具栏元件，选中后修改数值、信号源波形或旋转。依次点击两个圆形端子或从一个端子拖到另一个即可布线，同一个端子可接多根线。交叉或重叠不会自动连接。所有 GND 为公共参考地。选中导线或器件可删除。刷新后从当前浏览器或 WebView 的本地存储恢复元件、连接、探针、激励、分析设置、网表和载入的模型。清除站点数据会删除草稿。源工程与分析结果需要重新打开或计算，图形编辑不回写原图。

选择 CH1 或 CH2，再点引脚或导线放置对地电压探针。运行后，原理图上的读数跟随示波器游标，改接通道可直接查看当前仿真的其他节点。改接线路或修改元件参数后需重新运行。下方可展开检查自动生成的网表。二极管、NPN、NMOS 为通用示例模型，NMOS 衬底接源极。理想运放采用输出对地的电压控制电压源，无电源轨、带宽或饱和限制。图形模式的源参数 AC 指小信号分析幅度。

### 嘉立创原理图与模型匹配

在「电路仿真 → 嘉立创原理图」输入本地工程路径，或使用已有扫描。桌面端可以用文件选择器。原图由已有矢量查看器显示。选页、点击原图位号或按位号、料号、网络筛选，再勾选参与仿真的元件。可选择网络加一个对地直流源，幅度按伏填写。载入画布会按引脚网络重新排布仿真副本，最多 300 个选中器件（含附加激励）。同名网络相连，GND 与 0 共地。源图坐标和线条留在查看器。多板项目先选板，列表为该板的位号。选区外的器件和未匹配器件不参与计算，需检查电源、使能、偏置、负载等边界条件。示例验证见 tests/edaCircuit.test.ts。

自动识别数值与网络明确的双端 R、L、C。可以载入一份不超过 12 KB 的明文子电路库，按完整料号（忽略大小写）和物理引脚集合匹配。每个 .SUBCKT 的名字必须是料号，形参按实际 SPICE 次序填写封装脚号，2–16 脚，不能缺脚、重号或包含悬空引脚。下面是虚构三脚分压网络的格式示例，3 为输入，1 为输出，2 接地。

```spice
.SUBCKT IC100 3 1 2
R1 3 1 1k
R2 1 2 1k
.ENDS IC100
```

只接收基础元件及受限 .model，拒绝加密、文件指令、控制命令、嵌套子电路等。内容与方向由模型提供者负责。替换库不会修改已经提取的模型副本。对无法确认的 IC 不自动猜测其行为。

在「嘉立创原理图」勾选「PDN-C 历史夹具」后，K230-S6 单板可使用独立的闭环求解路径。在 TPS62867 料号和连接、设定电阻、电感、去耦组合及负载引脚匹配时显示电源入口，运行还需要完整 PCB 和可用的 PDN Python 环境。电流分配、叠层、控制及寄生参数是 PDN-C 验证工况，不能视作从原理图测得。修改工况前请核对板版本。该路径不调用 PSpice，不代表完整 SoC 或上电时序验证。

### 原图就地仿真

嘉立创原理图页直接点选元件，或在列表勾选。展开位号选择有效测量网络，设置一个激励和可选的第二路偏置，按「原图仿真」。读取当前板的引脚连接并直接编译仿真网表，无需调用自动排布。浏览器内的标注锚定在符号旁，文字对应所选网络，默认取首个非地端（稳压器取输出侧）。对应示波器游标位置，切页时只显示当前页。工作点、瞬态、交流、直流扫描的参数同普通仿真，主源名 Vdrive1，偏置 Vdrive2。「另建副本」只供基础和用户子电路模型转到编辑画布。电源闭环入口使用另一套 PDN 求解器，在稳压器旁显示受影响负载引脚及加负载极值。任何一种标注都不写入原始文件。

K230-S6 的 33 个补充位号只有局部模型。下列数值是近似输入或项目元件属性，不保证实物符合。源文件 ui/src/lib/originalCircuit.ts 记录参数和限制，用户提供的完整料号与管脚相符的本地子电路优先。

- U1–U3 和 J1–J4 仅提供端口边界。选择供电或接口网络，并自行给定等效对地阻值。缺少阻值时停止计算。无法推演芯片程序、DDR、Flash、USB 或连接器内部行为。
- U4 和 U7–U9 仅计算稳态输出，需 VIN 与 EN。Buck 还需外接电感和反馈。假设使能门限 1 V、串联 30 mΩ、LDO 压差 0.2 V、可调 Buck 增益 1000。未实现保护、开关过程、PG、效率、时序和输入电流。参考 https://www.ti.com/product/TPS62825 和 https://www.ti.com/product/TLV755P 。
- FB1–FB7 取 30 mΩ 和单频折算的 159 nH，不能拟合完整阻抗频谱。参考 https://product.tdk.com/en/search/emc/emc/beads/info?part_no=MPZ1608S101ATAH0 。F1 假设冷态 25 mΩ，不计算跳闸。SW1、SW2 为开合电阻。Y1、Y2 由标称频率与假设的动电容、损耗构造 BVD 模型，不能判断起振。
- D1–D6、U10–U13 使用近似钳位支路。参考 https://www.ti.com/product/ESD122 和 https://www.onsemi.com/pdf/datasheet/esd5b5.0st1-d.pdf 。不作浪涌、生存能力或 ESD 认证结论。只计算选中器件，不自动加入所有其他负载。

### 跨板原图仿真

在嘉立创原理图中展开位号，可将任意两个已连接引脚指定为 R、C、L 或恒流负载，使用 Ω、F、H、A 基本单位，可填 1e-3。电流从正端流向负端。载入受限明文 .SUBCKT 库后，可按模型端口顺序逐个指定物理脚，支持与物料名不同的模型。未映射的脚和未选中的器件不会参与求解。映射只对当次导入的当前板有效，切板或更换库时重置。

选区没有 GND 或 0 时需明确选择一个参考网，不自动合并不同地网。只对选区做电气分析，端口负载不代表芯片内部功能。例如 DuoRail 的 R1 为 20 mΩ，将 J2 从 OUT_A 到 GND 设为 1 A 负载，选择 R1 和 J2，VIN_A 加 5 V，工作点应为 4.98 V。

在展开的位号中点击「查立创器件」，通过已有 lceda-pro CLI 查询立创编号或料号，优先检查编号、完整型号、封装和原厂手册。CLI 可能使用缓存，查询结果不代表厂商提供了 SPICE 模型。编号或型号不符的候选不进入 AI 提示。

「AI 建模建议」单独调用设置中的模型，可能产生用量费用。输入包括本器件料号、编号、标称值、封装、已接引脚号与引脚名、匹配的目录摘要，以及本地库的子电路名称和端口名。不传工程路径、网络连接或子电路正文。AI 不读取链接内的 PDF，不直接执行生成的 SPICE。确认前需人工核对封装、脚序、模型适用工况。端口等效的数值由用户填写。无 AI 配置时仍可离线手动映射。

### 整板自动建模

在「电路仿真 → 嘉立创原理图」导入工程，展开「整板自动建模」。按编号、完整型号、封装、标称值和引脚签名分组，按当前板批量查询 lceda-pro 目录。可选开启 AI 后点击「批量查询并验证」。同时处理两组，停止后不再安排后续请求，服务端已开始的单项可能完成。目录与 PDF 可能命中缓存。目录匹配不担保封装、手册、模型完全对应。

- 固定厂商 HTTPS 路径逐跳检查并限制下载大小，其他公开手册沿用安全下载器。读取文字型 PDF，记录原始链接与 SHA-256。TI 产品页核对完整订货号和标题后下载 PSpice 包。加密、过大、脚号不一致、格式不兼容的模型不执行。可用明文子电路只做有限直流收敛检查。
- 标称 RLC 使用 1 kHz 交流分压校验。开启 AI 后，仅发送候选料号、引脚和少量手册文本至选定模型，可能计费。限制输出为结构化参数，校验物理引脚、原文、单位、表格数值后，由程序生成网表。静态电源负载做三点电流检查，寄生电容与最大直流电阻做 1 MHz 分压校验。静态电流测试的 2、3、4 V 是理想源测试激励，不是器件额定电压或上板建议。
- 通过后存到本机 OhmWatch 用户资料目录的 user-datasheets/simulation，产品资料缓存与已验证模型分开。再次导入时读取同签名模型，RLC 沿用原图参数，其余点「应用到本组」替换组内映射后选择测点仿真。模型只覆盖标注的工况，不代替开关稳压、温升、时序、保护、ESD 或硬件测试。没有可信证据时不生成模型，既有仿真模型与工程风险判定保持独立。

### 厂商模型与独立闭环测试

导入含 TPS62825DMQR 或 TLV75518PDBVR 的嘉立创原理图，展开整板自动建模，选择 TI 明文模型测试。无需 AI。测试按钮按器件显示。优先提取原图输出并联电容、Buck 输出电感、反馈上下臂及可选前馈电容。缺少数据或分支有歧义时整组使用参考外围，按钮明确区分。原图的普通负载映射与独立闭环测试分开。

- TI SLVMCL1 和 SBVM840 从官方 ZIP 在本机解包，校验库文件 SHA-256。启用 ngspice psa，VSWITCH 使用对数电阻平滑过渡，TABLE 使用端点限幅分段线性插值。仅识别已验证版本。转换后的模型未与 Cadence PSpice 逐点对照。
- 参考外围中，TPS62825 使用 470 nH、100 kΩ / 100 kΩ、120 pF 前馈、56 µF 输出。Gear、10 fF 节点并联电容、相对容差 0.003、瞬态迭代上限 100。TLV75518P 输入和使能一起上升、5 µF 输出。均为理想外围元件，外加 100 kΩ 泄放电阻。5 V 输入、50→200→50 mA，阶跃边沿 1 µs，间隔 100 µs。Worker 最长 12 分钟，可停止。统计基于全部样本，显示按时间顺序保留分段极值。
- ST STPS 系列与 onsemi 2N、BC、1N 系列尝试查找官方数值型 D、NPN、PNP 卡。仅当型号、引脚角色及 21 点直流检查均通过时应用。来源 https://www.st.com/resource/en/spice_model/st_power_schottky_diodes_pspice_models_v6.zip 和 https://www.onsemi.com/download/models/lib/2n3904.lib 。厂商许可仍适用，不随程序分发模型。
- TPS62867 的 SLUM932 为加密 PSpice 库，以上兼容转换不适用。0.8 V 的行为模型仍与官方仿真分开。

在 K230-S6 PDN-C 的两路 0.8 V 页面切换工况后，可展开「TI 加密模型 · 外部 PSpice」导出 .cir。需要自行安装兼容的 Cadence PSpice 并从 TI SLUM932 取得 TPS62867_TRANS.lib。仿真包含启动，负载在 2100 µs 上升、2200 µs 下降，截止 2300 µs。Rpath 为 PDN-C 的固定参考回路等效电阻，未加 ±2% 电压偏移。外部导出 CSV 至少包括 Time（秒）和 V(PIN)（伏），覆盖 2099–2300 µs，阶跃区域最大采样间隔 10 ns，文件上限 128 MiB。不核实 CSV 来源或是否对应当前工况，不据此自动关闭风险。


### 整板自动分析与局部仿真

在仓库的 ui 目录运行 npm run build 和 npm start，打开终端列出的本地地址。打开一个嘉立创工程，进入「电路仿真」→「嘉立创原理图」→「整板自动分析」。多板工程先选板。离线自动分析无需登录和 AI。搜索模块、网络或位号，选中后查看图面标记、依据、依赖、假设、缺口和模型来源。点「自动仿真」顺序执行当前板全部可生成的工况，或用「仅仿真选中区域」单独运行当前模块。停止会终止当前 Worker。再次运行替换上次结果，切换板卡、模式或修改激励前先导出数据。

默认激励是假设 1 V，无额外负载。激励以 V 输入，附加并联电阻以 Ω 输入，均需正数。OP 为工作点，DC 扫描输入，AC 以 dBV/dBA 和角度显示，TRAN 为脉冲响应。选择电压、电流或功率按钮后移动示波器光标，原图显示当前模块的选定读数。电流正方向按网表首端到次端，瞬时功率按该方向电流乘两端压差。多个标记可代表同一测点。CSV 导出全部通道，首列为秒、赫兹、扫描量或工作点标记。网表节点可对照波形通道及图上端口。需要自定义 .SUBCKT 或修改物理引脚时进入「手动模型与引脚映射」。自动模式不会静默执行未验证库文件。

- ui/src/lib/universalGraph.ts 接收当前板原始组件，按物理脚合并多单元，保留 units 与 endpoints。按 boardId、scope、netId 隔离，缺少显式作用域时依赖导入器提供的网名，无法从已扁平化网名还原层级。针脚角色来自符号、有限器件档案和邻接关系。公共参考网不直接合并模块。生产者索引连接模块输入与控制端，迭代强连通分量标示潜在反馈。置信度是启发式等级，未按概率校准。
- ui/src/lib/universalSimulation.ts 匹配标称 RLC 与本地模型候选，独立编译分压、RC、LC、π、RLC、旁路电容及有足够证据的线性运放。受控源开环增益假设为 10⁶，仅用于验证负反馈小信号关系。拓扑候选可重叠，激励方向和实际用途需核对。控制器、数字芯片、跨区负载、寄生及保护逻辑不会从额定电流或网名补齐。缺口进入 skipped，UNKNOWN 保留。
- ui/src/components/workspace/AutoLab.tsx 复用原图 Viewer、CircuitScope、spice.worker.ts 和 ngspice WASM。单模块上限 300 个器件，自动工况每项 30 秒，原始输出限制 24 MB 和 50 万变量样本，结果缓存约 150 万数值，较早波形被释放时可单独重跑。无 WASM 堆硬限。模型候选、工况返回测点和完整器件功能分别统计。仿真结果不改变工程风险或放行状态。
- ui/src/lib/tiPeriphery.ts 只对有明确物理引脚的已支持料号提取外围。独立 TI 测试使用固定输入和负载阶跃，参考输入来源见 [TPS62825](https://www.ti.com/product/TPS62825) 及原厂包 [SLVMCL1](https://www.ti.com/lit/zip/SLVMCL1)、[SBVM840](https://www.ti.com/lit/zip/SBVM840)。不支持任意加密模型、IBIS、Touchstone 或通用 LTspice 方言自动求解。
- 测试入口为 tests/universalGraph.test.ts、tests/universalSimulation.test.ts、tests/autoWorkbench.test.ts。历史夹具及 CSV 回归见 tests/edaCircuit.test.ts。现有虚拟上电、热分析、制造检查、AI 资料提取和 PDN 数值分析继续独立运行。

### 自动仿真第二轮扩展

在「电路仿真 → 嘉立创原理图 → 整板自动分析」里选板。输入框留空时以选中工况的假设说明为准。激励和负载用于适用的端口测试，采样/压降电流仅用于分流与磁珠扫描。使用模块依赖按钮追踪上游，「只看未生成工况的模块」展示跳过原因。上游元件可参与局部联合测试，未进入网表的芯片会标注未参与。电压、电流、功率只对相应求解通道可用。瞬时功率限有两端电压与支路电流的无源件。

- powerBench 按唯一、同参考网的供电链联合建模。多源、反馈环、缺少电感或缺必要电容时拒绝自动串接。E/F 受控源按工作点等效，开环固定变比不验证稳压、开关纹波或闭环稳定性。没有可信设定值时明确显示归一化假设。负载扫描不会把额定电流当作实测电流。stepMetrics 用阶跃前样本作为基线，按卸载后持续处于 ±2% 范围且留有足够观察时间计算恢复时间，不能确认时给出 UNKNOWN。
- devicePorts 中的器件知识独立于工程。依据 [TI SLUSDN8 §8.4.3 表 8-2](https://www.ti.com/lit/ds/symlink/tps62867.pdf) 核对 VSET/MODE、FB、VOS、回流脚、单支路及电阻精度。只接受明确的固定编码。实际寄生、采样漏电和启动状态仍需核实。其他分类证据见 [TPS7A20](https://www.ti.com/product/TPS7A20) 和 [IP5355](https://www.injoinic.com/api/static/uploads/20250528/20250528153342_6836bc564df3d.pdf)。
- senseBench 跟踪两侧 Kelvin 电阻、跨接电容和分流电阻，输出差分直流与交流结果。磁珠使用标注的 DCR 独立测试，不用高频阻抗替代 DCR。interfaceBench 在外围完整时测试 I²C 双线上拉、单端钳位、复位 RC、外部 DDR 端接和差分负载。没有协议、片上终端、隔离耐压或数字功能结论。
- semiconductorBench 对有明确极性和脚位的器件做独立特性、直流扫描及适用的 PWM 测试。只接受已核对的受限厂商数值卡，否则假设模型逐项列出。普通串联二极管在缺少输入语义时保留 Diode 类别。模型缓存记录版本、测试条件、输入与证据摘要。旧记录和摘要不符的记录需要重新验证，保留文件。一次队列中完全相同的网表和测点可复用无警告数据，不跨运行复用。


## 通用仿真调用链与诊断边界

原理图工作台按板建立 GraphSource。universalGraph 将已装配器件、物理脚号、角色证据和网络边界构造成图。反馈、储能、参考端、共享引脚和使能关系决定分区与依赖。板名、工程路径、目标电压和测试答案均不作为分区键。器件族规则提供候选，确切料号、引脚、封装与条件决定可否引用参数。无源件仍可能以位号和网名作辅助证据。

universalSimulation 将分区交给 powerBench、interfaceBench、senseBench 和 semiconductorBench。portBench 在缺少完整模型时提供受限的独立端口实验。SimulationJob 保存网表、测点、器件和节点映射、条件、场景与 diagnostic 标记。只有实际进入该网表的器件才计为参与。无工况、局部诊断、标称或等效求解、完整功能验证要分别统计。隔离侧归一化传递、跳线扫描和接口输入电容均不能证明原芯片可用。

AutoLab 提供工况选择、队列、停止、波形与导出。spiceEngine 和 spiceMemory 在实例化前检查 ngspice WASM 内存声明，线性内存最大 512 MiB。浏览器 DOM、JS 数组、绘图和其他进程另计。模型及输入证据变化会使原缓存失效。外部模型要核对方言、脚序和适用条件。IBIS、Touchstone 只识别格式，仍需专用求解器。运行 node --test tests/portDiagnostics.test.ts 可复查跳线双工况、差分输入、分裂地、隔离端口、多相电源、负载扫描和内存上限。

## 自动仿真、元件追踪和试算边界

从「电路仿真」打开「嘉立创原理图」，选中目标板后点击「自动仿真」。停止会终止当前求解，重新运行会重新建立队列。覆盖率与证据可按位号、型号、未参与、未分区或失败筛选，点击记录标记原图。有多个模块时默认转至第一个，需在模块列表中核对实际工况和器件。无工况的标记不产生测量值。

universalGraph 通过原理图属性、引脚及邻接关系分区。总线去重后保留已有编号，新模块从最大编号之后分配。Passive port 用假设 1 Ω 源阻测量接线完整的差分支路，Loaded link 将跳线或磁珠 DCR 与相邻对地 RC 放入同一网表。两者均为局部诊断。分区可以重叠，参与按板内位号去重，不能相加工况功率推断整板功耗。

在选中有数值 RLC 实例的工况后，展开「故障注入与容差扫描」。stressCases 只改写独立副本中可唯一反查的四字段支路。开路和短路分别用 1 TΩ 和 1 µΩ，失容保留 1%，饱和用原电感的 10% 线性近似。假设 ±5%，同时扫描 2 到 6 个器件的全部角点，另有种子 42 的 12 组均匀抽样。点击结果选择波形及导出网表。只比较同一测点和单位，AC 为幅值分贝。范围包含全轨迹，无法单凭极值判断可靠性。缺测点、有警告或非有限值均不作为有效范围。

模型库由 OHMWATCH_MODEL_DIR 指定，若未设置沿用本机目录。模型检索走 boardModels → tiReference → tiWorker。精确料号、厂家、封装、物理脚名与脚号匹配后才允许 TI 台架。工作线程最多两个并发，每次限 180 秒，忙时拒绝，未实现排队续跑。归档和库分开记录摘要。TPS61240 包中的高压缩比 DSN 仍被拒绝，仅允许已固定归档摘要及路径的单个 DSN 跳过，LIB 另校验摘要。LM5050-1 仅为静态栅极扫描。TPS61240 试算含插值、寄生假设与启动脉冲转换，须保留警告。台架结果不写入整板功能通过数。模型代码、适用条件或求解器改变时需更新缓存版本。

当前不提供经验证的整板联合启动、协议时序、SI/PI 或生产放行结论。


## 自动仿真与联合供电

在电路仿真中选择嘉立创原理图，按板建立 UniversalGraph。无有效网络的引脚不补地。原理图继承的全局标记仅在符号默认值、实例属性和覆盖关系明确时使用。contactNetwork 处理选定接触对及实际外围支路，measuredBench 处理限定脚位和偏置的输入电容等效，functionalBench 负责静态逻辑、键阵及音频工况。逻辑验证需要全部可达矢量的两种输出偏置，缺测保留 UNKNOWN。

boardPower 复用 powerBench 双端口，按共同输入和参考地分组。只有能确定目标电压的多级供电可建立联合网表。共享储能元件按位号去重，磁珠采用直流电阻，已映射芯片的供电端口按器件与网络去重。每域负载、每轨外接负载和同步上电是测试条件。联合工作点核算源、支路、负载和线性级功耗，额定检查独立执行。boardPeaks 检查瞬态采样点的正向峰值，仅以连续额定作复核提示。不得外推为短脉冲安全工作区。未建模闭环、真实时序、限流、协议、PCB 寄生或芯片内部功耗。联合上电按钮只运行该供电网络，其他模块仍按工况分开执行。

回归入口为 tests/boardPower.test.ts、tests/functionalBench.test.ts、tests/contactNetwork.test.ts、tests/powerBench.test.ts 等。工况参与、模型等效、厂家资格和完整功能验证分别统计。新器件档案需核对来源、脚序、封装、测试条件，并加入错误脚序或不适用条件的回归样本。

## 共线端口、模拟反馈与故障回传

拓扑识别在 universalGraph 中完成，工况由 universalSimulation 分派。图的原始分区和工况实际引用集合可能不同。AutoLab 按位号建立工况反向索引，优先定位已运行的网表。拓扑未分类或未分区器件仍可通过接入的外支路参与局部求解。

- boardPower 对已有直流馈电和返回路径的 RC 信号支路进行筛选，排除多源、多馈电、未知元件参数等不确定接线。信号端默认高阻。对地 10 Ω 故障在工作点持续施加，在瞬态中切入后撤除。功率收支独立计入故障耗散。spice 仅允许该固定开关模板。
- bridgeBench 依据驱动器、实际栅阻、六个开关管和焊盘接线组装星形阻性台架。verifyBridge 检查六个换相区间的相序、浮相和星点。differentialBench、busFunctional 和 i2cBench 负责差分夹具、位矢量和开漏地址应答。I²C 以实际 SCL、SDA 及预定采样窗锁存地址，多设备共用原图两只上拉。未知设备不推断为应答方。
- discreteBench、supplyFunctional、linkBench、accessBench、crystalBench 和 amplifierBench 分别处理分立件、供电状态、跳线、探针、晶体和双运放反馈台架。晶体反算所需杂散后扫描假设值，不能推断起振。端口行为、理想线性模型和原厂宏模型的证据分开保留。
- tiReference 按 TI 料号、封装、脚号及脚名匹配 TLV8542RUGR 与 OPA2192IDR，校验归档及库摘要后，通过 tiWorker 在 PSpice 兼容模式运行双通道跟随器。OPA 的两张表转为有边界的分段线性源，五个开关使用滞回近似。缓存复验不改变器件的完整功能验证状态。理想运放原图分析与厂家台架独立，原图替换宏模型的交叉验证由验收脚本单独重放。

## 供电与接口瞬态联解

离线导入先解析实例装配字段、符号原点与镜像旋转，再构造引脚网络。实例未装配标记优先于库默认值。同线异名保留冲突。universalGraph.ts 建立模块及依赖，按器件、脚号、封装和实际拓扑匹配。生产规则不以工程名或固定板卡位号选择模型。缺少封装、必要连接或唯一解时跳过特定模型。

universalSimulation.ts 从可用工况中选择。外围测量若只有诊断，尝试增加 modesBench.ts 的功能工况。原理图连通、模块成员、求解网表中的物理实例和完整功能验证分别统计。图内依赖不能单独证明联合求解。

boardPower.ts 建立上电网络，poweredSPI.ts 在同一瞬态网表复用供电、偏置、储能和复位节点。满足完整双端匹配时，ddrWindow.ts 附加 32 路交替数据及四对差分选通。共享电源负载反映到输入电流。完整积分从零开始，联算只记录 2.05–2.45 ms，故障从 2.12 ms 起保持 300 µs。单独的供电工况仍从 1.3 ms 起注入 200 µs。固定的低速测试序列不能代替启动固件、存储器阵列、DDR 训练、高速互连或实测电源完整性。

AutoLab.tsx 只核对当前计划的波形。独立 NAND、I²S、像素、显示、热偶、I²C 和探头工况分别检查命令、时钟、幅度或解除驱动后的电平。错误输入按预期被拒绝也可通过测试，不能据此判定设备正常。oringBench.ts 使用直流误差放大器与 MOS 管反馈进行假设工况敏感度分析。厂家加密模型保留来源和状态，禁止把行为替代件登记成厂家库验证。


## 功能核验及总线并发瞬态

导入阶段保留实装状态、库封装与实际引脚。universalGraph 构建拓扑后，portLoads 匹配端口及外接夹具，probeBench 处理一端只有信号名、另一端经电阻接 ADC 的支路。这些仅记诊断。advancedModes 对温度、保护、模式选择和次级负载构建受限功能等效。verifyAdvanced 读取测点判定预期，越限工况的预期符合不表示正常运行。

boardPower 构建共用供电、偏置和复位网络。poweredSPI 仅在供电网络、主机与存储器映射唯一且匹配时把 SPI 指令译码和读取负载并入 ddrWindow 的高速工况。供电网络只出现一次，译码锁存节点与 DDR 数据节点分开。验证器检查同窗的片选、译码、支路电流、时钟、四路差分选通和 32 路数据。独立 SPI 工况负责完整 ID 采样。未覆盖固件、阵列、训练、互连提取及实物时序。

完整自动运行结束前，modelProof 按精确料号、封装、厂家、装配、端子筛选，核对原图支路及另行求解的独立工况。ohmicSpecs 保存单料号规格和 PDF 指纹。原生温度系数电阻与等效跨导支路比较，逐点校核解析电流、电压、功率。gateProof 核验静态真值、双向拉载、动态状态和传播延迟。证据冻结并绑定图、计划、工况实例、网表及运行记录，导出的 JSON 不能直接改写计数。只有非诊断多元件工况出现有效压差和实测电流的合格电阻进入直流功能计数。仅诊断、门电路有限工况与全工作域验证分开。缺波形、被回收的曲线、取消和未知料号都不能据此推定通过。

工作台打开工程，进入电路仿真和嘉立创原理图，点击自动仿真。待核验结束，展开器件功能核验并导出依据。满足供电和引脚匹配的工程可单独执行联合上电、动态联算和 DDR 联算。重新运行选中模块会清除整轮核验结果。查看故障工况时先核对假设和阈值，再读原始曲线。

## 启动探针、时序扫描与降额域

原始网络解析保留异名冲突，schematicNetSolver 输出同一连续线片段证据。localWire 只对完整片段建立浮置局部网表。portLoads 在识别到充电器电池脚、同网电容与孤立回流端时引入高阻测量边界，禁止把孤网直接并到参考地。二者均仅计诊断。

ohmicDomain 将精确料号规格与系列功率降额组合，独立计算各角点的最大允许电压。modelProof 通过并行支路及解析解核对。125 °C 以上温漂外推单列，不将温度扫描等同实物全域签核。

工作台自动仿真统计与启动探针分开。可匹配同一组实物引用、SPI 识别与高速写窗口时，选择“固件探针”。bootProbe 先核对供电、复位和 9Fh，再构建 03h 读数据事务，锁存并译码实际 32 位 MOSI，按电压门限从 MISO 重建 44 字节。逐字节核对后，解释执行 firmware/probe/boot.S 编译出的有限指令子集，最多 64 步，仅开放测试邮箱与一个内存字。解释器不通用，不运行外部文件。训练请求触发 ddrTraining，对同一供电、复位和 SPI 负载下的 DQS 相位反复求解。选窗回放成功后读写选中的相位并写完成码。故障分支在交接前停止。停止按钮取消求解，导出记录包含字节、指令地址、各相位结果和复测值。

每个事务或相位单独从零积分。模拟器邮箱读写不连接真实 PHY 寄存器，数据通路为主机写向存储器的电气激励，未执行真实 DRAM 数组操作、读训练或目标固件启动。原工程、电源、布线和部件参数仍需独立审核。

## 接地焊盘、应力和双向训练

EdaImport 传入选中板的 pcbPads，groundContact 用同板唯一位号、脚号、网络、焊盘尺寸与钻孔筛选真实接触点。对独立的同地返回焊盘做双向电流扫描，理想地面不计算铜阻。接触电阻是假设参数。未装配、重号、缺焊盘、网络不符和无独立返回不生成该测试。

deviceDomain 在完整自动仿真后使用已核对身份与额定域的器件记录，按型号执行短时应力台架，校验五秒波形积分及功率。台架只证明刺激条件，必须有实测前后阻值才能评价漂移。工作台单列应力结果，可导出。

bootProbe 使用诊断固件触发写选窗和 ddrRead 反向读训练。写入八个字后根据实际电压采样构建有限存储状态，读方向切换端口驱动，四个字节分别选窗并在额外 300 mA 下复测。写训练、读训练、字数、读窗口数量或位比较不满足要求时阻止正常交接。各次 SPICE 从零积分，传递的是采样结果，未连续传递模拟状态。官方加载器的独立 CPU 实验不进入诊断固件通过率。

## 浮置端口、耐久电激励和连续写读验证

原理图解析保留冲突标签下的局部导线证据。universalGraph 和 openPorts 只在端点证据成立时生成隔离诊断。universalSimulation 以成功求解的实例去重计数。未连接、未装配和机械对象仍保留在原分母。

AutoLab 从器件证明和短时应力结果调用 signoff。每个器件核查对应的型号、时序和能量。全域状态单独保存。bootProbe 读取 SPI 镜像，经相位扫描选定写读位置，再由 ddrRoundTrip 在同一次暂态积分中切换总线驱动，复用存储节点的电荷。任何读写违例均阻止诊断程序报告交接。实板标识只用于实验夹具。

官方 USB 加载器与独立编译的 EVB 初始化程序放在外部验证目录。二者没有接入工作台的电气时钟。模拟指令访问数不作为芯片实时时间。详见 official 和 phy 目录。

## 同步翻转与 GPIO 负载

ddrRoundTrip 对同步、相邻反向翻转采用独立求解。局部供电 RLC 和数据线耦合为压力试验参数。gpioLoad 只把原图中能追溯到同一主控 GPIO 与供电引脚、尚未纳入网表的上拉电阻接入附加工况。其余端点按高阻假设，核验拉低时的分压和释放趋势。该工况失败会阻断诊断程序交接。无合适分支时不显示该项。

drift 绑定拓扑摘要、规格版本、位号与试验条件，比较输入记录中同件阻值变化与限值。模板无测量值时为未知。输入记录的来源真实性、实装热特性和高频行为需另外核实。零引脚对象缺乏独立装配证据时在诊断中单列。

## 外围动态工况与温漂证据

peripheralBurst 复用 DDR 反向翻转和 GPIO 上拉工况，在同一瞬态网表加入原图的标称无源器件、接触负载、关断保护和晶体小信号等效。只在可用的共用供电网及端点证据存在时建模，使用受控弱偏置测量新端口，不推断自然运行状态。大网表将探针分两组，保持电路和激励不变，核对时间轴和电源波形。简单支路直接读取元件电流，避免微弱漏电探针受旁路电流数值相消影响。新增支路以峰值绝对电流超过 1 pA 统计，不能由此推断整件功能。

temperatureEvidence 将三点温漂记录绑定到拓扑和订货规格，按阻值及温度测量误差区间核对冷、热端点。记录缺失或区间跨界保留未知，不外推连续温区表现。
