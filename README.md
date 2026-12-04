# OhmWatch — 面向嘉立创EDA的跨手册电气安全与 DFM 联合审查及自动修复 Agent

> 参赛话题：#嘉立创EDA AI生态热身赛 · [完整更新记录 (CHANGELOG.md)](./CHANGELOG.md)

**OhmWatch** 是一个深度接入 **嘉立创EDA专业版内置 CLI (`lceda-pro` V4.1.70+)** 与 **`.eprj3` 文件夹工程格式** 的 AI Agent 硬件审查与自动修复系统。它结合器件规格书（Datasheet）参数与热阻模型、电气安全降额边界及嘉立创 PCB/SMT 工艺规则定位隐蔽隐患，支持**通过 CLI 自动放置立创基础库阻容、推挤违规 PCB 走线并独立二次扫描复验闭环**，同时支持作为标准 **MCP Server** 或 **Agent Skill** 接入主流 AI 宿主。

## 核心能力

1. **双通道无副作用工程采集（CLI + `.eprj3` 源码）**：
   - **`.eprj3` 无头只读副本模式（推荐，`--project <dir>`）**：解析 `.eprj3` 清单与 `.esch2` 源码记录流（捕获原始空/`?` 位号并执行 `lceda-pro format validate` 校验真实格式错误），通过隔离副本调用 `lceda-pro open --headless true` 提取全工程 `JLCEDA` v2 网表、`SCH_Drc` 与非空版图 `PCB_Drc.checkDetailed`，**原 `.eprj3` 文件 100% 字节级零改动**。
   - **活跃窗口直连模式**：自动过滤已关闭会话，直连当前打开的嘉立创EDA专业版窗口。
2. **三层联合审查引擎（确定性规则 + 跨规格书约束模型 + 大模型语义推理）**：
   - **第一层（10 大电气安全与 DFM 确定性规则族）**：Type-C CC 5.1kΩ 下拉、器件供电过压/欠压（区分连续区间、离散多档位与仅上限规格，不将离散档位误扩为连续区间）、跨电压域 IO 直连、电容两端电势差 1.5x 耐压降额（支持负压轨）、LED 缺限流电阻、I2C 缺上拉、芯片电源/散热焊盘悬空、孤立元件、未编号位号、立创 SMT 扩展库换料提示及 `SCH_Drc` / `PCB_Drc` 物理违规。
   - **第 1.5 层（跨规格书引脚与热降额核验，`src/datasheet/specs.ts`）**：内置并支持扩展器件规格书约束配置（如 `TP4056.PROG`、`NE555.RESET`、`STM32F103.BOOT0`、`CH340C.V3` 退耦及 `AMS1117` SOT-223 压差热耗散模型），报告直接附带官方/立创 Datasheet 链接。
   - **第二层（大模型跨手册深度语义引擎，`--ai`）**：融合规格书摘要与网表拓扑推理复杂外围隐患，内置**反幻觉校验器**（禁止型号冒充位号、校验真实网络与引脚归属，并自动去重 Layer 1/1.5 已检出项）。
3. **安全隔离 CLI 自动修复与幂等复验闭环（`npm run fix`）**：
   - 强制在程序 `mkdtemp` 创建的唯一隔离副本中执行修复（禁用 `--in-place` 原地写入与任意覆盖目录，自动拦截软链接/junction 与重叠路径），修复前后对原 `.eprj3` 目录执行 **SHA-256 字节级完整性校验**。
   - 支持 **6 类带前置条件守卫的原理图与 PCB 缺陷**无头自动修复：未编号元件分配位号、Type-C `CC1/CC2` 补齐独立立创基础库 `5.1kΩ (C23186)` 下拉（检测到 USB-PD 控制器时自动跳过）、I2C `SDA/SCL` 补齐 `4.7kΩ (C23162)` 上拉（按总线器件一致的数字 IO 电源域决定，冲突则跳过）、芯片悬空散热焊盘（`EP/PAD`）接地（仅对规格书明确接地的白名单型号生效）、LED 直连电源自动破线串联 `1kΩ (C21190)` 限流电阻、以及 **PCB 平行走线间距不足与贴近板框违规自动推挤**；落盘后独立重跑扫描输出前后对比报告，且二次执行满足 **100% 幂等性**。
4. **主流 Agent 生态兼容（MCP Server + `SKILL.md` + 独立语义 `bench`）**：
   - 内置零依赖标准 stdio **MCP Server**（`node src/index.ts mcp`，严格参数白名单校验，强制隔离副本修复）与仓库级 [SKILL.md](./SKILL.md)，可直接挂载至 Claude Code、Codex、Trae、Google Antigravity、DSH、QoderWork 等宿主。
   - 支持 `--out-md <report.md>` 导出带规格书链接的工程审图报告，以及 `npm run bench` 独立语义层 1 对 1 匹配的多厂商去重横向评测。

## 目标验收表

| 编号 | 验收维度 | 目标指标 | 当前状态 |
| --- | --- | --- | --- |
| G1 | CLI 与 `.eprj3` 连通 | 支持 `.eprj3` 无头只读副本扫描（含 `SCH_Drc`、`PCB_Drc` 与格式错误核验） | 已完成（SHA-256 校验零改动） |
| G2 | 跨手册安全与 DFM 引擎 | >= 10 类规则 + 规格书引脚/热阻模型 + AI 反幻觉语义引擎 + Markdown 报告 | 已完成（全部经真实 `.eprj3` 实测） |
| G3 | CLI 自动修复闭环 | >= 3 类缺陷通过 CLI 自动打补丁修复并独立复验通过 | 已完成（实测覆盖 **6 类原理图+PCB 修复** 且满足幂等性） |
| G4 | 可运行测试案例 | 仓库内置 >= 3 个含真实工程暗雷的 `.eprj3` 案例及预期结果 | 已完成（Case 1 ~ Case 3 共 3 套 `.eprj3`） |
| G5 | 多模型横向兼容性 | 同一版本和同一组样例实测通过 >= 1 家（目标 >= 3 家）模型厂商 | `bench` 与 MCP 已就绪，待最后填入 API Key 实测落盘 |

## 迭代开发历程（Milestones）

> 完整版本更新日志见 [CHANGELOG.md](./CHANGELOG.md)（含每版 Added / Changed / Fixed / Verified 详情）。

| 迭代阶段 | 版本 | 关键 Commit | 核心交付与解决的问题 | 实测验证结果 |
| --- | --- | --- | --- | --- |
| 起步立项 | `v0.1.0` | `d016fe7` | 搭建 TypeScript 零依赖工程骨架、`lceda-pro` CLI 桥接层、基础规则引擎与 `doctor`/`scan` 命令 | `npm run doctor` 连通 V4.1.123；3 项初版规则与 1 组单测通过 |
| 迭代 1 | `v0.2.1` | `4b64570` / `2c74817` / `26cda9a` | 扩充至 10 类电气安全与 DFM 规则；复查修复 `getState_Net` 不存在、切换 `JLCEDA` v2 全工程网表、对齐 `IPCB_DrcResult` / `ISCH_DrcError` 类型、用 `uniqueId` 消除未编号 `U?` 冲突，并补齐 `LICENSE` | 3 组单测通过；首次在实景连线 555 工程检出 `U1` 欠压、`LED1` 无限流与 `U2.EP` 悬空；[迭代1记录](./docs/iteration-1-review.md) |
| 迭代 2 | `v0.3.0` | `720aeda` | 攻克 `getNetlist` 改工程副作用：实现 `.eprj3` 隔离副本无头加载器与 `.esch2` 源码未编号扫描；内置 OpenAI 兼容 / Anthropic / Gemini 三协议适配、反幻觉过滤器与 `bench` 运行器；交付 Case 1 | SHA-256 校验原工程 100% 零改动；`scan:case1` 无头复现成功；5 组单测通过；[迭代2记录](./docs/iteration-2-review.md) |
| 迭代 3 | `v0.4.0` | `af6ee64` | 补齐 Case 2（跨电压域/I2C）与 Case 3（降额 + 真实 PCB 间距/板框违规）凑齐 3 套 `.eprj3`；实测打通非空版图 `PCB_Drc.checkDetailed`；实现 `ohmwatch fix` 自动修复与独立二次扫描闭环 | Case 1~3 全部实测命中；`fix:case1`（5→3）、`fix:case2`（5→2）自动修复复验通过；6 组单测通过；[迭代3记录](./docs/iteration-3-review.md) |
| 迭代 4 | `v0.5.0` | `6162bd5` | 新增跨规格书引脚与热阻约束引擎（`specs.ts`）、补全 LED 破线串联 `1kΩ` 限流与 PCB 走线推挤修复、验证二次执行幂等性；修正 `format validate` 计数与多格式电压解析；新增标准 stdio MCP Server、`SKILL.md` 与 `--out-md` 报告导出 | 9 组单测通过；`fix:case1`（7→4，二次 0 动作幂等）、`fix:case3`（PCB 违规 6→4，Safe Spacing 清零）；[迭代4记录](./docs/iteration-4-review.md) |
| 迭代 5 | `v0.6.0` | `4d47ea9` | 新增安全隔离工作区与 symlink/路径越界护栏（`src/security/workspace.ts`）、离散电压轨与电容差分耐压校验、跨层语义去重与严格一对一基准评测 | 14 组单测全过（含沙箱安全与严格评测回归）；[迭代5记录](./docs/iteration-5-review.md) |

## 快速开始

### 环境要求
- **Node.js >= 22.18**（推荐 Node 24/26，原生直接运行 TypeScript，零外部依赖、无需编译与 `npm install`）
- **嘉立创EDA专业版 V4.1.70 及以上**

### 安装与运行命令
```bash
# 1. 克隆仓库并自检嘉立创EDA CLI 环境
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch
npm run doctor

# 2. 运行全部单元测试（14 组测试：规则、规格书模型、沙箱安全、案例清单、反幻觉、MCP 协议）
npm test

# 3. 无头只读扫描仓库内置的 3 套真实 .eprj3 测试案例（可加 --out-md report.md 导出报告）
npm run scan:case1
npm run scan:case2
npm run scan:case3

# 4. 执行原理图与 PCB 自动修复及独立二次扫描复验闭环
npm run fix:case1
npm run fix:case2
npm run fix:case3

# 5. 启动标准 stdio MCP Server（供 Claude Code / Cursor / Trae / Antigravity 挂载）
npm run mcp

# 6. 开启大模型跨手册深度语义审查或多厂商横向评测（配置 API Key 后执行）
node src/index.ts scan --project examples/case1-555-charger --ai --provider deepseek --model deepseek-chat
npm run bench
```

## 仓库内置可运行测试案例（3 套 `.eprj3` 实测真值）

| 案例目录 | 工程场景 | 扫描命令与实测检出结果 | 自动修复闭环命令与实测结果 |
| --- | --- | --- | --- |
| [examples/case1-555-charger](./examples/case1-555-charger) | Type-C + TP4056 + NE555 呼吸灯充电板 | `npm run scan:case1`：检出 **7 项**（`U2.EP` 悬空、`USBC1.CC1/CC2` 缺 5.1kΩ 下拉、`U1` 接 `3V3` 欠压、`LED1` 直连电源地缺限流电阻、`R1` 孤立，以及规格书约束 `DS-TP4056-PROG-OPEN`、`DS-NE555-RESET-FLOAT`） | `npm run fix:case1`：自动执行 **4 项补丁**（两颗 `C23186` 5.1kΩ 下拉、`U2.EP` 接地、破线串联 `C21190` 1kΩ LED 限流电阻），复验缺陷 **7 → 4（Critical 归零，二次运行 0 动作幂等）** |
| [examples/case2-mcu-board](./examples/case2-mcu-board) | STM32F103 + CH340C + AT24C256 跨电压域与 I2C 板 | `npm run scan:case2`：检出 **7 项**（`U1.VDDA` 接 `5V` 过压、`UART_5V_TX` 3.3V↔5V 跨电压域直连、`I2C_SCL/SDA` 缺上拉、`.esch2` 未编号电容，以及规格书约束 `DS-STM32-BOOT0-FLOAT`、`DS-CH340-V3-DECOUPLE`） | `npm run fix:case2`：自动执行 **3 项补丁**（`C? → C1` 编号 + 两颗 `C23162` 4.7kΩ I2C 上拉至 `3V3`），复验缺陷 **7 → 4** |
| [examples/case3-buck-power](./examples/case3-buck-power) | 12V转3.3V 电源降额 + 真实 PCB 间距/板框违规板 | `npm run scan:case3`：检出 **4 项**（`C1(10V)` 接 `12V` 降额违规、真实版图 `PCB_Drc` **6 处违规**、`R1` 立创扩展库提示，以及规格书热阻预警 `DS-LDO-THERMAL-DISSIPATION` ΔV=8.7V） | `npm run fix:case3`：自动执行 **2 项 PCB 走线推挤补丁**（分离异网平行铜线 + 内移贴边铜线），复验 PCB 违规 **6 → 4（Safe Spacing 间距与板框违规 100% 清零）** |

## 多模型兼容性验证记录

> 计分规则对齐赛事要求：使用同一作品版本与同一组 `.eprj3` 测试样例验证不同厂商，只统计实测通过的厂商，同一厂商只计一次。

| 模型厂商 | 模型名称及版本 | 运行命令 | 测试样例 | 状态 |
| --- | --- | --- | --- | --- |
| 待实测 | - | `npm run bench` | `case1` ~ `case3` | 待配置有效 API Key 执行最终落盘 |

## 开源协议

[MIT License](./LICENSE)
