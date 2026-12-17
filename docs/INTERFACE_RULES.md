# 接口兼容性检查

原理图扫描默认检查 I²C 上拉是否存在、CAN / RS‑485 端接和有手册数据支持的推挽电平裕量。I²C 阻值计算需要各信号线的工况。现有板型、CLI 和 MCP 调用仍然可用。以下案例用来验证计算，不能替代实板测试。

## 用仓库样板复现

在源码根目录用 Node.js 22.18 及以上运行。这个脚本调用项目内置离线解析器和同一个原理图规则引擎，仅列出四条接口规则的结果。它使用内置器件档案，不执行原生 ERC/DRC，也不创建修复计划。加 `--json` 可读取结构化数据。

```sh
node src/index.ts policy validate --file docs/ohmwatch.i2c.example.json
node scripts/check-interfaces.mjs --project showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2 --policy docs/ohmwatch.i2c.example.json
```

样板的 R7 和 R8 分别连接 SCL 和 SDA，各为 4.7 kΩ ±1%，两者不并联。示例假设上拉电源为 3.3 V，每线总电容为 100 pF。按最坏阻值 4747 Ω 计算，上升时间约 402.2 ns。

| 假设时钟频率 | 模式最大上升时间 | 允许 Rp 范围 | 两条线的计算结果 |
|---|---:|---:|---|
| 100 kHz | 1000 ns | 967–11802 Ω | 均在范围内 |
| 400 kHz | 300 ns | 967–3541 Ω | 均有上升时间风险 |

[示例策略](ohmwatch.i2c.example.json)里的速率和电容是演示值。请把策略中的网络名改为网表中的完整名称，大小写保持一致。若已有 `ohmwatch.policy.json`，合并其中的 `operatingConditions` 字段即可。已安装嘉立创专业版 CLI 的环境可运行项目原有的完整扫描。

```sh
node src/index.ts scan --project board.epro2 --policy ohmwatch.policy.json --force-rescan --out-md review.md
```

## I²C

- `PROTO-I2C-MISSING-PULLUP` 识别 `I2C1_SDA/PB7`、`I2C1-SCL` 等名字和已显式配置的信号。保留不超过 330 Ω 的串联路径搜索，排除不装电阻。该 330 Ω 是项目搜索上限。PCA9306、TCA9517、ISO1540/1、LTC4311 不再自动豁免。TXS0101/2/4/8 的内置上拉仍予以识别。主板已提供上拉时可用 `externalPullups` 或 `external-on-host`。
- `PROTO-I2C-PULLUP-RANGE` 对同一条线上、同一电源的直接上拉做并联计算。分别按公差上下界求等效阻值，缺少公差时采用标称值。最低允许阻值取 (Vpu,max − VOL,max) / IOL，最高允许阻值取 tr,max / (0.8473 × Cb)。速率分段为 ≤100、≤400、≤1000 kHz，相应上升时间上限为 1000、300、120 ns，常规每线电容筛查值为 400、400、550 pF。
- `i2cBusSpeedKhz` 和 `i2cBusCapPf` 都以网络名为键。总电容包括引脚、布线、连接器和外接负载。若器件保证条件不同，在 `operatingConditions` 里增加例如 `"i2cSinkLimits": { "I2C1_SDA": { "volMaxV": 0.4, "iolMa": 3 } }`，按最弱器件手册填写同一测试点的两个数值。电源名无数值时可配置 `"railVoltages": { "VDD": { "nom": 3.3, "min": 3.2, "max": 3.4 } }`。
- 未覆盖器件的默认值采用 UM10204 参考工况。超过 2 V 时取 0.4 V 和 3 mA，Fm+ 取 20 mA。2 V 及以下的 Fm/Fm+ 采用 VOL2 的 0.2 VDD 和 2 mA，标准模式须明确给出器件限制。这些参考值不证明每个器件都支持相应速率。
- 无配置时范围规则显示 `NOT_RUN`。只配置部分参数、速率超过 1 MHz、存在多电源、串联分段、主动上拉或外部上拉时，不能用单一 RC 模型断言通过，结果为 `UNKNOWN`。超限为 `RISK`。配置工况后，超出范围的预设阻值不会自动进入补上拉计划。未指定工况时保留原来的审批流程。
- `ohmwatch_compute_math` 仍支持 `fastMode`。新增 `speedKhz`、`volMaxV`、`iolMa`。给出 `speedKhz` 时优先使用它。独立计算器的默认演示参数不用于板级扫描。

## 数字输入输出

`ELEC-LOGIC-NOISE-MARGIN` 用输出保证值检查每个直连接收端。高电平裕量为 VOH,min − VIH,min，低电平裕量为 VIL,max − VOL,max。零裕量或负裕量报告风险。该检查不豁免原有的跨电压域或绝对最大额定值检查。

| 在 5 V 下的例子 | 高电平裕量 | 低电平裕量 | 解释 |
|---|---:|---:|---|
| SN74LS04 → CD4001B | 2.7 − 3.5 = −0.8 V | 1.5 − 0.5 = 1 V | 高电平没有保证 |
| SN74LS04 → SN74HCT04 | 2.7 − 2.0 = 0.7 V | 0.8 − 0.5 = 0.3 V | 在手册负载条件下有正裕量 |

该规则仅比较可信器件档案中已匹配的推挽输出和输入。CD4001B 仅收录 5 V 输入门限，不外推到 10 V 或 15 V。未匹配的器件、没有方向的数据和开漏输出不会按推挽计算。多个已知驱动器、参考地冲突、供电条件不适用或缺少部分门限时，不给出完整通过结论。正裕量只涉及已匹配端点，实际扇出、电流、温度、共地、上电时序和动态波形需另核。

扩展可信档案时可在 `digitalPinSpecs` 中为 `direction: "output"` 提供 `vohMinV`、`volMaxV`，为 `direction: "input"` 提供 `vihMinV`、`vilMaxV`。建议填写 `sectionRef` 和适用的 `supplyRangeV`。项目档案仍走原有信任流程。

## CAN、RS‑485 与元件标值

- `PROTO-CAN-RS485-TERMINATION` 计算直接端接和分裂端接的直流等效值。分裂端接的两臂需要共享独立中点，允许中点电容或收发器 SPLIT 引脚，不把两颗接同一电源的偏置电阻当成端接。0 Ω 跨接按短路处理，有未解析的阻值时不忽略该支路。
- 保留项目针对单个 120 Ω 端点的 90–150 Ω 筛查窗口及原有直接单电阻越界判定。这个窗口是项目经验值。完整总线两端各有 120 Ω 时会测到约 60 Ω，多个支路造成的偏离仅提示复核。线缆 Z0、节点位置、跳帽和外接终端需要人工确认。无收发器的板不会被计为端接通过。
- 支持 `4k7Ω`、`4.7kOhms`、`60R4Ω`、`2M2Ω`、`4n7`、`2u2F`、`100n` 等，区分 mΩ 与 MΩ。电容缩写限于数值字段。

## 可核对的资料

| 规则依据 | 章节或表格 |
|---|---|
| 并联电阻、RC 充电 | OpenStax, [University Physics Vol. 2, Ch. 10](https://openstax.org/books/university-physics-volume-2/pages/10-key-equations) |
| 逻辑兼容与噪声裕量 | [Lessons in Electric Circuits, Vol. IV, Ch. 3](https://www.allaboutcircuits.com/textbook/digital/chpt-3/logic-signal-voltage-levels/)，TI [SZZA036C 图 50](https://www.ti.com/lit/an/szza036c/szza036c.pdf) |
| 逻辑芯片保证值 | TI [SDLS029C 第 6 页](https://www.ti.com/lit/ds/symlink/sn74ls04.pdf)、[SCLS042F §5.2、§5.4](https://www.ti.com/lit/ds/symlink/sn74hct04.pdf)、[SCHS015C 第 1 页](https://www.ti.com/lit/ds/symlink/cd4001b.pdf)。各文档 SHA-256 已记录在器件档案中 |
| I²C 电气特性与时间常数 | NXP [UM10204 §6–7](https://www.nxp.com/docs/en/user-guide/UM10204.pdf)，TI [SLVA689A §2](https://www.ti.com/lit/an/slva689a/slva689a.pdf) |
| I²C 外部上拉 | TI [PCA9306 §9.2.2](https://www.ti.com/lit/ds/symlink/pca9306.pdf)、[TCA9517](https://www.ti.com/product/TCA9517)、[ISO1540/1 图 8-5](https://www.ti.com/lit/ds/symlink/iso1540.pdf)、[SCEA054](https://www.ti.com/lit/pdf/scea054)，ADI [LTC4311 第 7 页](https://www.analog.com/media/en/technical-documentation/data-sheets/4311fa.pdf) |
| 差分线端接 | TI [The RS-485 Design Guide §6](https://www.ti.com/lit/an/slla272d/slla272d.pdf)、[TCAN1043-Q1 §9.2.2.1](https://www.ti.com/lit/ds/symlink/tcan1043-q1.pdf) |
| 数值标记 | [KiCad Schematic Editor，Value notation](https://docs.kicad.org/10.0/en/eeschema/eeschema.html) |

上述资料用于提取公式、适用条件及参数。项目中没有打包教材或芯片手册原文。

## 回归

```sh
node --test tests/interface_compatibility.test.ts tests/board_policy.test.ts
node src/index.ts knowledge audit-builtin
npm run typecheck
npm run typecheck --prefix ui
npm run build --prefix ui
npm test
```

完整回归需要先在根目录及 ui 目录安装锁定依赖。只运行离线示例不需要额外 npm 包。
