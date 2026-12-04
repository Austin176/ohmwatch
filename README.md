# OhmWatch — 面向嘉立创EDA的跨手册电气安全与 DFM 联合审查 Agent

> 参赛话题：#嘉立创EDA AI生态热身赛

**OhmWatch** 是一个接入 **嘉立创EDA专业版 CLI (`lceda-pro`)** 与 **`.eprj3` 工程文件** 的 AI Agent 审查系统。它弥补了传统 ERC/DRC 仅做连线语法与几何间距检查的盲区，结合器件规格书（Datasheet）参数语义、电气安全降额边界与嘉立创 PCB/SMT 工艺规则，定位隐蔽隐患，并提供多模型统一横向评测能力。

## 核心能力

1. **双通道无副作用工程采集**：
   - **`.eprj3` 无头只读副本模式（推荐，`--project <dir>`）**：直接解析 `.eprj3` 清单与 `.esch2` 源码（捕获原始空/`?` 位号并执行 `lceda-pro format validate`），通过隔离临时副本调用 `lceda-pro open --headless true` 提取全工程 `JLCEDA` v2 网表与 DRC 结果，**保证原 `.eprj3` 工程文件 100% 字节级零改动**。
   - **活跃窗口直连模式**：自动过滤已关闭会话，直连当前打开的嘉立创EDA专业版窗口（注：直连模式调用 `getNetlist` 可能触发编辑器自动编号）。
2. **双层联合审查引擎（确定性规则 + 跨手册 AI 语义推理）**：
   - **第一层（确定性规则引擎）**：覆盖 10 类电气安全、接口协议（Type-C CC 5.1kΩ 下拉、I2C 上拉）、电容耐压降额、IC 供电范围/悬空电源脚与嘉立创 SMT 扩展库提示。
   - **第二层（跨手册大模型语义引擎，`--ai`）**：基于器件型号、参数与引脚拓扑推理复杂外围隐患（如 TP4056 `PROG` 电流设定电阻悬空、NE555 控制引脚悬空等），内置**反幻觉位号锚定过滤器**，自动剔除编造的不存在位号。
3. **多模型统一横向评测（`npm run bench`）**：零外部 npm 依赖，原生支持 OpenAI 兼容协议（DeepSeek / 通义千问 / Kimi / 智谱 / Ollama 等）、Anthropic Claude 与 Google Gemini，按赛事规则对通过厂商自动去重计数并生成 Markdown/JSON 报告。

## 目标验收表

| 编号 | 验收维度 | 目标指标 | 当前状态 |
| --- | --- | --- | --- |
| G1 | CLI 与 `.eprj3` 连通 | 支持 `.eprj3` 离线副本无头只读扫描与活跃窗口扫描 | 已完成（SHA-256 校验零改动，见[迭代2记录](./docs/iteration-2-review.md)） |
| G2 | 电气安全与 DFM 引擎 | 覆盖 >= 10 类高危规则 + 大模型跨手册语义审查与反幻觉过滤 | 已完成（[迭代1记录](./docs/iteration-1-review.md) / [迭代2记录](./docs/iteration-2-review.md)） |
| G3 | CLI 自动修复闭环 | 支持至少 3 类典型缺陷通过 CLI 自动打补丁修复并复验通过 | 待实现（迭代 3） |
| G4 | 可运行测试案例 | 提供 >= 3 个含真实工程暗雷的 `.eprj3` 案例及预期结果与运行命令 | 已交付 Case 1（1/3），Case 2~3 待建 |
| G5 | 多模型横向兼容性 | 使用同一版本和同一组样例实测通过 >= 1 家（目标 >= 3 家）模型厂商 | `bench` 框架已就绪，待配置有效 API Key 实测落盘 |

## 快速开始

### 环境要求
- **Node.js >= 22.18**（推荐 Node 24/26，原生直接运行 TypeScript，无需编译与 `npm install`）
- **嘉立创EDA专业版 V4.1.70 及以上**

### 运行命令
```bash
# 1. 检查本地 lceda-pro CLI 路径与活跃会话
npm run doctor

# 2. 无头只读扫描仓库内置的 Case 1 (.eprj3 真实工程，不打开 GUI、不改动原文件)
npm run scan:case1

# 3. 开启第二层 AI 跨手册语义联合审查（需设置对应厂商 API Key 环境变量）
node src/index.ts scan --project examples/case1-555-charger --ai --provider deepseek --model deepseek-chat

# 4. 多模型横向兼容性评测（复制 models.example.json 为 .ohmwatch.models.json 后执行）
npm run bench

# 5. 运行全部单元测试
npm test
```

## 可运行测试案例

| 案例目录 | 工程场景 | 运行命令 | 预期检出结果（可复现） | 状态 |
| --- | --- | --- | --- | --- |
| [examples/case1-555-charger](./examples/case1-555-charger) | Type-C + TP4056 + NE555 呼吸灯充电板 | `npm run scan:case1` | 确定性层检出 5 项：`U2.EP(#9)` 悬空、`USBC1.CC1/CC2` 缺 5.1kΩ 下拉、`U1(NE555P)` 接 `3V3` 欠压、`LED1` 直连 `VBUS/GND` 缺限流电阻、`R1` 孤立；语义层预期追加检出 `U2.PROG` 与 `U1` 控制脚悬空 | 已实测 |
| `examples/case2-mcu-board`（待建） | MCU 跨电压域与总线板 | 规划中 | 5V UART 直连 3.3V IO、I2C 缺上拉、过压供电等 | 迭代 3 |
| `examples/case3-buck-power`（待建） | Buck DC-DC 电源与 PCB DFM 违规板 | 规划中 | 电容耐压降额不足 + 真实 PCB 板边/线距 DRC 违规 | 迭代 3 |

## 多模型兼容性验证记录

> 计分规则对齐赛事要求：同一作品版本 + 同一组 `.eprj3` 样例验证，仅统计实测通过厂商，同一厂商只计一次，剔除 `mock` 测试通道。

| 模型厂商 | 模型名称及版本 | 运行命令 | 测试样例 | 状态 |
| --- | --- | --- | --- | --- |
| 待实测 | - | `npm run bench` | `case1` ~ `case3` | 待配置有效 API Key 实测 |

## 开源协议

[MIT License](./LICENSE)
