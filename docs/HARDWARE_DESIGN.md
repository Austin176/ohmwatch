# OhmWatch 硬件设计读书笔记与规则对照

这份笔记按审板时要回答的问题组织。书中的原理、器件手册给出的工况、项目选择的复核条件分别记录。选读范围是下表列出的公开章节和应用资料。

## 先读哪几节

| 工程问题 | 推荐阅读位置 | 转成了什么检查 |
| --- | --- | --- |
| 运放输入串了电容，静态输出为何还会漂移？ | ADI《[A Designer’s Guide to Instrumentation Amplifiers，第 3 版](https://www.analog.com/en/resources/technical-books/dh-designers-guide-to-instrumentation-amps.html)》第 5 章，图 5-3、5-4，配合 [AN-937](https://www.analog.com/en/resources/app-notes/an-937.html) 的首个案例 | 输入偏置电流有没有直流通路 |
| 去耦电容离电源脚很近，回流端接对了吗？ | ADI《[High Speed System Applications](https://www.analog.com/en/resources/technical-books/high-speed-system-applications.html)》第 4 章，[图页 4.48](https://www.analog.com/media/en/training-seminars/design-handbooks/High-Speed-System-Applications/Section4.pdf#page=49) | 比对回流地网，筛选参与 PCB 距离检查的电容 |
| 负载突然增加，电容能撑到稳压器响应吗？ | TI《[2004/05 Power Supply Design Seminar Book](https://www.ti.com/lit/ml/slup224/slup224.pdf#page=67)》3-11 页 Capacitor Value，配合 ADI [LT1584/1585/1587 手册图 1](https://www.analog.com/media/en/technical-documentation/data-sheets/158457a.pdf#page=9) | 检查指定电容组的电荷项和等效串联电阻项 |
| 同一个驱动器带多只 MOS，平均充电负担多大？ | TI Laszlo Balogh《[Fundamentals of MOSFET and IGBT Gate Driver Circuits](https://www.ti.com/lit/ml/slua618a/slua618a.pdf#page=12)》第 12 页，图 6、式 9 | 核对并联器件及总栅极电荷，比较平均电流预算 |
| 时钟频率低，仍需检查反射吗？ | ADI《[Basic Linear Design](https://www.analog.com/media/en/training-seminars/design-handbooks/Basic-Linear-Design/Chapter12.pdf#page=45)》第 12 章 12-43 页。另读 Howard Johnson 的 [Line Length](https://www.sigcon.com/Pubs/news/3_14.htm) | 比较单程传播时间与最快的上升或下降边沿 |

延伸阅读可从 Howard Johnson 和 Martin Graham 的《High-Speed Digital Design: A Handbook of Black Magic》[公开目录](https://www.sigcon.com/vault/pdf/HSDD-TOC-full.pdf)定位第 6 章端接。这里的阈值取自 ADI 章节和作者公开答疑。没有把商业教材目录当作正文，也没有把原书打包进项目。

## 默认检查

### 1. 交流耦合输入的直流偏置回路

**ELEC-AMP-DC-RETURN** 沿已装、可识别阻值的电阻追踪输入节点。直流分析中，串联电容阻止稳定偏置电流流过。两个差分输入之间只接一只电阻，整个输入对仍可能一起漂移。对单电源放大器，合适的偏置点可能是中点参考。先查允许输入共模范围，再决定如何接。

- 初始覆盖 LM358、LM324、TLV9001/2/4、AD620、AD623、INA333 系列和明确的输入引脚名。单独的 V+、V− 视为供电标识。未识别的器件和仅有编号的输入暂不推断。
- 找到可识别直流参考、供电或反馈输出，只代表存在路径。电阻大小、失调、电流噪声、反馈稳定性和实际共模电压还需核对。
- 仅剩电容和悬浮电阻网络时提示风险。遇到可能由外部提供偏置的接口、阻值无法辨认等情况，记录为证据不足。仅对地的滤波电容不触发本检查。

### 2. 去耦回流地与布局

**ELEC-DECOUPLING-RETURN** 针对能明确识别一个回流地网的芯片。比如芯片 VDD 接 3V3，VSS 接 GND，现有电容却都接在 3V3 和 GND_ISO 之间。即使电容离芯片很近，也需要复核实际回流路径。原理图检测到两个地网经电阻、磁珠或 Net Tie 直接连接时，仍需要检查高频阻抗。请保留必要的电气隔离。

**PCB-DECOUPLING-LOOP-DISTANCE** 在 PCB 焊盘能确定单一地网时，优先条件为同轨且同地。相邻的其他地网电容和明确不贴装的电容不再掩盖远处的对应电容。无法区分多地时保留原先按电源轨的距离检查。通用距离提示不能代表真实环路电感，原有距离和容量筛选沿用项目设置。

## 需要声明工况的计算

以下对象放在板级策略的 operatingConditions 之下。网名和位号与工程精确匹配。示例数值为演示假设，不能直接当成任何一块板的额定值。

### 3. 电源负载阶跃

**ELEC-RAIL-TRANSIENT** 用恒定电流缺口近似稳压器跟上负载前的时间段。缺口可理解为负载需求减去电源已经提供的电流。按偏压、容差和温度折减后的有效容量逐只填写。仅计算明确列出的并联组，每个指定电容都必须唯一匹配、实际装配，并直接跨接指定电源和回流网络。

```json
{
  "railTransients": {
    "+3V3": {
      "returnNet": "GND",
      "stepA": 0.2,
      "holdUs": 5,
      "maxDroopMv": 100,
      "esrMohm": 20,
      "effectiveUf": { "C3": 6, "C4": 0.08, "C7": 0.08, "C8": 0.08 }
    }
  }
}
```

计算式为 ΔV[mV] = 1000 × I[A] × Δt[µs] / ΣC[µF] + I[A] × ESR[mΩ]。整组等效 ESR 只加一次。示例得到 160.256 + 4 = **164.256 mV**，超过分配的 100 mV。相同参数下，电流缺口只持续 2 µs 时为 **68.103 mV**。

先核对有效电容曲线与示波器波形。模型不含 ESL 尖峰、布线电感、复杂补偿和环路恢复波形，也不验证是否遗漏其他储能支路。更换输出电容前应检查稳压器稳定性要求。

### 4. MOS 栅极驱动预算

**ELEC-GATE-DRIVE-BUDGET** 适合 0 V 至正驱动电压、每个开关周期充放电一次、栅极直接并联的单栅器件。网名采用栅极电阻之后的实际节点。应根据对应 VGS、VDS 和负载下的曲线选择 Qg。maxAverageMa 是留给这些栅极的平均充电电流预算，已扣除其他负载。

```json
{
  "gateDrives": {
    "DRV": {
      "switchingKhz": 200,
      "driveV": 5,
      "maxAverageMa": 5,
      "gateChargeNc": { "Q1": 20, "Q2": 10 }
    }
  }
}
```

Iavg[mA] = ΣQg[nC] × f[kHz] / 1000。示例需要 **6 mA**，超过 5 mA。驱动回路总功耗约为 6 mA × 5 V = **30 mW**，功耗分布在驱动器、栅极电阻和器件内部。峰值电流、米勒平台、交越导通和开关损耗需要另外分析。多路独立栅极电阻后的共享驱动器预算需要人工汇总。

### 5. 走线与边沿速度

**PCB-EDGE-FLIGHT-TIME** 仅计算两个焊盘中心之间同层、连续、未分支的线段路径。过孔、同网覆铜、断线、交叉、折返或几何数据缺失会阻止直接计算。按焊盘中心取近似长度，未计封装、接插件和外接线缆。

```json
{
  "signalEdges": {
    "GPIO_PA2": { "riseNs": 0.14, "fallNs": 0.4, "delayPsPerMm": 6 }
  }
}
```

以实际板厂叠层给出的单位延时乘以路径长度。按 ADI 的经验，单程延时达到较快边沿的 0.5 倍时提示复核。Johnson 指出低阻驱动或大电容负载可能更早出现振铃，可选设 reviewFraction 为 0.2 等更严格的值，支持大于零且不超过 0.5 的比例。命中只提示检查波形和现有端接，不自动添加电阻。

STM32F103 Rev2 的 GPIO_PA2 解析长度约 12.18 mm，假设每毫米 6 ps 得到约 73.08 ps。上升沿 0.14 ns 时默认阈值为 70 ps。若实际两条边沿均为 1 ns，则阈值为 500 ps。演示刻意选在阈值附近，不代表该 MCU 的真实边沿。

## 离线复现与判读

在升级后的源码根目录用 Node.js 22.18 或更高版本运行。首次运行可先省略策略参数，观察自动检查的结果。

```powershell
node scripts/check-interfaces.mjs --hardware --project showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2 --policy docs/ohmwatch.hardware.example.json
node --test tests/hardware_design.test.ts tests/interface_compatibility.test.ts
```

在命令末尾加 --json 可查看结构化结果。--hardware 会同时列出上一版四项接口检查。正式工程可将策略合入 ohmwatch.policy.json，保留原有字段。未配置或没有匹配检查对象时通常显示 NOT_RUN。给了工况却找不到可靠的连接或几何证据时显示 UNKNOWN。缺项、量纲错误等格式问题会在策略校验时被拒绝。RISK 要求工程复核，PASS 只表示对应检查条件满足。本轮不自动修改电路，也未执行嘉立创 EDA 原生 ERC/DRC 或实板测试。
