# 迭代 1 复查与问题修复记录（Iteration 1 Review & Bugfix Log）

- **审查日期**：2026-12-04
- **对应版本**：`v0.2.1`
- **验证环境**：Windows x64 + Node.js v26.14.0 + 嘉立创EDA专业版 V4.1.123（内置 `lceda-pro` CLI）

---

## 一、 复查背景

在完成迭代 1 初版（`4b64570`）后，针对 API 真实行为、已连线工程实测表现、本机文件规范与同类开源项目边界进行了逐项深度复查，共定位并修复了 **4 项代码与数据接口缺陷**，同时记录了 **开源生态差异化边界**。

---

## 二、 发现并解决的技术问题清单

### 问题 1（致命）：引脚图元不存在 `getState_Net()` 导致真实连线工程网络恒为空

- **根因定位**：初版采集器在遍历 `ISCH_PrimitiveComponentPin` 时调用了 `p.getState_Net?.()`。经 CLI 原型链反射实测，`ISCH_PrimitiveComponentPin` 实例上**不存在 `getState_Net` 方法**（`typeof p.getState_Net === "undefined"`）。初版之所以未报错，是因为使用了可选链 `?.()` 且首次测试工程未连导线，一旦扫描真实连线工程，所有引脚的 `net` 仍返回空串 `""`，导致所有网络拓扑规则失效并将全板器件误判为孤立器件。
- **修复方案**：将主数据源切换为 `eda.sch_Netlist.getNetlist(ESYS_NetlistType.JLCEDA_PRO)`（实测耗时 ~13ms）。该接口返回跨全工程多图页的 JSON v2.0.0 网表，直接提供自动剔除图框后的 `components`、`Unique ID`（如 `gge1`）、完整立创商城参数以及包含真实连接网络的 `pinInfoMap`；同时保留画布预读映射以捕获尚未自动编号的 `?` 位号（注：实景验证时位号已从 `U?` 变为 `U1` 等，触发编号的具体操作未查明，见第五节）。
- **文件路径**：`src/collector/lcedaCollector.ts`

### 问题 2（严重）：`PCB_Drc` 返回值结构不匹配导致 PCB 违规被静默吞掉

- **根因定位**：初版代码假定 `eda.pcb_Drc.getDrcResult()` 返回数组（`Array.isArray(pcbRes)`）并读取 `item.message`。经 `lceda-pro doc api --class-name IPCB_DrcResult` 与 `IPCB_DrcViolation` 核实，真实返回类型为对象 `{ state, totalCount, failedItems, violations: IPCB_DrcViolation[] }`，且违规说明字段名为 `explanation` 而非 `message`。
- **修复方案**：按 `IPCB_DrcResult` / `IPCB_DrcViolation` 官方类型重构解析逻辑，优先读取 `getDrcResult()`，在 `notChecked` 时按需触发 `checkDetailed({ includeGroups: false })`，准确提取 `ruleName`、`errorType`、`explanation`、`obj1/obj2` 与坐标信息。
- **文件路径**：`src/collector/lcedaCollector.ts`、`src/analyzer/rules.ts`

### 问题 3（中度）：跨电压域检查使用 `designator` 作索引，多个未编号 `U?` 会互相覆盖

- **根因定位**：初版 `ELEC-CROSS-VOLTAGE-DOMAIN` 规则以 `c.designator` 作为电压域 `Map` 的键。当原理图中存在多个未编号芯片（均为 `U?`）且处于不同供电电压域（如一个 3.3V、一个 5V）时，后者会覆盖前者导致漏报或误报。
- **修复方案**：引入器件实例级 `uniqueId`（对应网表键如 `gge1`）作为电压域索引键，并在报告输出中对未编号器件格式化为 `U?[型号]`，彻底消除同名未编号冲突。
- **文件路径**：`src/analyzer/rules.ts`、`tests/rules.test.ts`

### 问题 4（中度）：采样网络与编码料号在电源/电容耐压规则中的潜在误报 + 原理图 DRC 明细缺失

- **根因定位**：
  1. 类似 `ADC_5V_SENSE`、`5V_PG` 的逻辑采样/状态信号含 `5V` 字样，宽松子串正则可能将其误判为 5V 供电轨；
  2. 类似 `0603B104K500CT` 的阻容型号含数字，拼接全文匹配 `(\d+)V` 存在误提取隐患；
  3. 初版 `sch_Drc.check(false, false, false)` 仅返回布尔值，丢失了 `ISCH_DrcError[]` 中的 `OUT-OUT` 等硬错误明细。
- **修复方案**：
  1. 在 `parseVoltageFromNetName()` 中显式排除 `SENSE / ADC / EN / PG / PGOOD / FAULT / FB / CTRL / PWM / DET` 后缀信号网，并收紧电源轨正则边界；
  2. 新增 `extractCapacitorRatedVoltage()`，优先解析立创属性 `Voltage Rated`，兜底文本匹配要求明确的词边界与 `V/VDC/VAC` 单位；
  3. 切换为 `eda.sch_Drc.check(true, false, true)` 采集完整 `ISCH_DrcError[]`，将 `fatalError` / `error` 级原生电气冲突升级为 `ELEC-SCH-DRC-ERROR` 输出。
- **文件路径**：`src/collector/lcedaCollector.ts`、`src/analyzer/rules.ts`

---

## 三、 实景连线工程与单测核验结果

1. **单元测试回归**（`npm test`）：覆盖 3 大测试套件（含多未编号 `U?` 跨电压域回归、`ADC_5V_SENSE` 与 `0603B104K500CT` 防误报回归、`ISCH_DrcError` / `IPCB_DrcViolation` 映射测试），全部通过（0 失败）。
2. **嘉立创EDA V4.1.123 实景连线验证**（`npm run scan`）：
   在 `555呼吸灯CLI验证` 工程中通过 `sch_PrimitiveWire.create` 实际绘制 `3V3`、`VBUS`、`GND` 导线后执行扫描：
   - 原生 `SCH DRC` 结果：`PASS`（仅 3 条常规悬空/出界 `warn`）
   - `OhmWatch` 扫描结果（`Source: jlceda_netlist_v2 | Components: 5 | Nets: 3`）：
     - `[CRITICAL] ELEC-IC-UNCONNECTED-POWER`：精准定位 `U2 (TP4056)` 已接 `VCC/GND` 但遗漏散热焊盘 `EP(#9)`
     - `[HIGH] PROTO-USBC-CC-PULLDOWN`：精准定位 `USBC1` 的 `CC1, CC2` 悬空
     - `[HIGH] ELEC-POWER-VOLTAGE-RANGE`：精准定位 `U1 (NE555P, 4.5V~16V)` 的 `VCC` 误接 `3V3 (3.3V)` 欠压风险
     - `[HIGH] ELEC-LED-CURRENT-LIMIT`：精准定位 `LED1` 直连 `VBUS` 与 `GND` 缺少串联限流电阻
     - `[HIGH] ELEC-ISOLATED-COMPONENT`：仅标记唯一未连线的 `R1`（已连线器件不再误报）

---

## 四、 开源生态查重与合规边界说明

经检索核对社区现有项目（如 `oaslananka/easyeda-mcp-pro` [AGPL-3.0] 与 `zhoushoujianwork/easyeda-agent`）：
1. **许可证与原创隔离**：本项目采用 MIT 协议独立编写，不引用、不依赖任何 AGPL/GPL 第三方代码。
2. **技术代差定位**：现有工具多基于旧版 `.eext` WebSocket 插件桥接；`OhmWatch` 直接基于嘉立创 EDA V4.1.70+ 原生内置 `lceda-pro` CLI 与 `JLCEDA` v2 网表，后续迭代聚焦于**跨器件规格书语义核验 + CLI 原子补丁自动修复与复验闭环 + 多厂商大模型定量 Benchmark**。

---

## 五、 复查后保留的未验证项（诚实记录）

1. **扫描会修改工程（已实测确认）**：在新建工程放置 `U?`、`R?` 后逐个调用只读类 API：`getNetlist` 之后 `R?` 变为 `R1`（`U?` 未变，原因不明）；`sch_Drc.check` 详细/布尔两种模式均未改动位号。结论：`scan` 目前不是只读，后续需改用不触发编号的取数方式或在报告中说明。
2. **PCB 路径未实测**：实景扫描时 PCB 状态为 `notChecked`，`IPCB_DrcResult` 解析仅按文档编写，未在含违规的真实 PCB 上验证。
3. **规则 2/3/4/6 仅有合成数据单测**，尚未在真实连线工程触发（实景仅命中 USB-C CC、电压范围、LED、EP 悬空、孤立器件）。
4. **未实现 `.eprj3` 磁盘文件直读**：README 中“双通道”目前只有 CLI 通道；`autoFixable` 仅为标记，修复闭环尚未实现。
5. **未运行 TypeScript 类型检查**（项目靠 Node 原生剥离类型运行）。
