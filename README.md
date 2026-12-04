# OhmWatch — 面向嘉立创EDA的跨手册电气安全与 DFM 联合审查及自动修复 Agent

> 参赛话题：#嘉立创EDA AI生态热身赛

**OhmWatch** 是一个深度接入 **嘉立创EDA专业版内置 CLI (`lceda-pro` V4.1.70+)** 与 **`.eprj3` 文件夹工程格式** 的 AI Agent 硬件审查与自动修复系统。它弥补了传统 ERC/DRC 仅做连线语法与几何间距检查的盲区，结合器件规格书（Datasheet）参数语义、电气安全降额边界与嘉立创 PCB/SMT 工艺规则定位隐蔽隐患，并能**通过 CLI 自动放置立创基础库阻容、修复连接并二次扫描复验闭环**。

## 核心能力

1. **双通道无副作用工程采集（CLI + `.eprj3` 源码）**：
   - **`.eprj3` 无头只读副本模式（推荐，`--project <dir>`）**：直接解析 `.eprj3` 清单与 `.esch2` 源码记录流（捕获原始空/`?` 位号并执行 `lceda-pro format validate`），通过隔离临时副本调用 `lceda-pro open --headless true` 提取跨全工程 `JLCEDA` v2 网表、`SCH_Drc` 与非空版图 `PCB_Drc.checkDetailed` 违规明细，**保证原 `.eprj3` 工程文件 100% 字节级零改动**。
   - **活跃窗口直连模式**：自动过滤已关闭会话，直连当前打开的嘉立创EDA专业版窗口。
2. **双层联合审查引擎（10 类确定性规则 + 跨手册 AI 语义推理）**：
   - **第一层（确定性规则引擎）**：全量实测覆盖 10 大规则族——Type-C CC 5.1kΩ 下拉、器件供电过压/欠压、跨电压域 IO 直连（如 5V → 3.3V）、电容耐压 1.5x 降额、LED 缺少限流电阻、I2C 缺失上拉、芯片电源/散热焊盘（`EP`）悬空、孤立元件、未编号位号、立创 SMT 扩展库换料费提示与原生 `SCH_Drc` / `PCB_Drc` 物理间距及板框违规。
   - **第二层（跨手册大模型语义引擎，`--ai`）**：推理外围配置隐患（如 TP4056 `PROG` 电流设定电阻悬空、STM32 `BOOT0` 悬空、CH340C `V3` 退耦缺失、LDO 高压差热耗散等），内置**反幻觉位号锚定过滤器**拦截虚构位号。
3. **CLI 自动修复与独立复验闭环（`npm run fix`）**：
   - 支持对 **4 类高频工程缺陷**执行真实无头原理图自动打补丁：未编号元件自动分配唯一位号、Type-C 悬空 `CC1/CC2` 自动放置独立立创基础库 `5.1kΩ (C23186)` 下拉至 `GND`、I2C 总线缺失上拉自动放置 `4.7kΩ (C23162)` 上拉至逻辑电源轨、芯片悬空散热地焊盘（`EP/PAD`）自动接地；修复落盘后自动重跑无头扫描输出前后对比报告。
4. **多模型统一横向评测（`npm run bench`）**：零外部 npm 依赖，原生支持 OpenAI 兼容协议（DeepSeek / 通义千问 / Kimi / 智谱 / Ollama 等）、Anthropic Claude 与 Google Gemini，严格按赛事规则对实测通过厂商自动去重计数。

## 目标验收表

| 编号 | 验收维度 | 目标指标 | 当前状态 |
| --- | --- | --- | --- |
| G1 | CLI 与 `.eprj3` 连通 | 支持 `.eprj3` 无头只读副本扫描（含 `SCH_Drc` 与真实 `PCB_Drc`） | 已完成（SHA-256 校验零改动） |
| G2 | 电气安全与 DFM 引擎 | 覆盖 >= 10 类高危规则 + 大模型跨手册语义审查与反幻觉过滤 | 已完成（10/10 规则均经真实 `.eprj3` 实测） |
| G3 | CLI 自动修复闭环 | 支持 >= 3 类典型缺陷通过 CLI 自动打补丁修复并独立复验通过 | 已完成（实测覆盖 4 类缺陷修复闭环） |
| G4 | 可运行测试案例 | 仓库内置 >= 3 个含真实工程暗雷的 `.eprj3` 案例及预期结果 | 已完成（内置 Case 1 ~ Case 3 共 3 套 `.eprj3`） |
| G5 | 多模型横向兼容性 | 使用同一版本和同一组样例实测通过 >= 1 家（目标 >= 3 家）模型厂商 | `bench` 已就绪，待填入 API Key 跑最终实测 |

> 历次开发与复查详情：[迭代1记录](./docs/iteration-1-review.md) · [迭代2记录](./docs/iteration-2-review.md) · [迭代3记录](./docs/iteration-3-review.md)

## 快速开始

### 环境要求
- **Node.js >= 22.18**（推荐 Node 24/26，原生直接运行 TypeScript，无需编译与 `npm install`）
- **嘉立创EDA专业版 V4.1.70 及以上**（支持无头命令模式，无需手动点开工程界面）

### 安装与运行命令
```bash
# 1. 克隆仓库并检查本地嘉立创EDA CLI 环境
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm run doctor

# 2. 运行全部离线单元测试与工程清单校验
npm test

# 3. 无头只读扫描仓库内置的 3 个真实 .eprj3 测试案例
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 4. 执行 CLI 自动修复与独立二次扫描复验闭环（默认输出至 .ohmwatch-tmp/fixed-*，不污染原案例）
npm run fix:case1
npm run fix:case2

# 5. 开启第二层 AI 跨手册语义审查（配置对应环境变量 API Key 后运行）
node src/index.ts scan --project examples/case1-555-charger --ai --provider deepseek --model deepseek-chat

# 6. 多模型横向兼容性评测（复制 models.example.json 为 .ohmwatch.models.json 后运行）
npm run bench
```

## 仓库内置可运行测试案例（3 套 `.eprj3` 实测真值）

| 案例目录 | 工程场景 | 一键扫描命令 | 实测检出结果（可复现预期结果） | 自动修复闭环命令与实测结果 |
| --- | --- | --- | --- | --- |
| [examples/case1-555-charger](./examples/case1-555-charger) | Type-C + TP4056 + NE555 呼吸灯充电板 | `npm run scan:case1` | 检出 **5 项**：`U2.EP(#9)` 散热焊盘悬空（Critical）、`USBC1.CC1/CC2` 缺 5.1kΩ 下拉、`U1(NE555P)` 接 `3V3` 欠压、`LED1` 直连 `VBUS/GND` 缺限流电阻、`R1` 孤立 | `npm run fix:case1`：自动补齐两颗 `C23186 (5.1kΩ)` 下拉电阻并将 `U2.EP(#9)` 接地，复验缺陷 **5 → 3（Critical 清零）** |
| [examples/case2-mcu-board](./examples/case2-mcu-board) | STM32F103 + CH340C + AT24C256 跨电压域与 I2C 板 | `npm run scan:case2` | 检出 **5 项**：`U1.VDDA` 误接 `5V` 过压（Critical）、`UART_5V_TX` 3.3V↔5V 跨电压域直连（Critical）、`I2C_SCL/SDA` 缺上拉（2 项）、`?[CL05B104KO5NNNC]` 未编号 | `npm run fix:case2`：自动编号 `C? → C1` 并补齐两颗 `C23162 (4.7kΩ)` 上拉至 `3V3`，复验缺陷 **5 → 2** |
| [examples/case3-buck-power](./examples/case3-buck-power) | 12V转3.3V 电源降额 + 真实 PCB 间距/板框违规板 | `npm run scan:case3` | 检出 **3 项**：`C1(10V)` 接 `12V` 降额违规（Critical，对照组 `3V3` 上 `C2` 零误报）、真实版图 `PCB_Drc` 检出 **6 处间距与板框违规**（High）、`R1(C7463372)` 立创扩展库换料提示（Low） | 结构/选型/PCB 布线类违规交由工程师按建议调整 |

## 多模型兼容性验证记录

> 计分规则对齐赛事要求：使用同一作品版本与同一组 `.eprj3` 测试样例验证不同厂商，只统计实测通过的厂商，同一厂商只计一次。

| 模型厂商 | 模型名称及版本 | 运行命令 | 测试样例 | 状态 |
| --- | --- | --- | --- | --- |
| 待实测 | - | `npm run bench` | `case1` ~ `case3` | 待配置有效 API Key 执行最终落盘 |

## 开源协议

[MIT License](./LICENSE)
