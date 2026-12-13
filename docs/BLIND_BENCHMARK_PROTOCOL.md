# 独立真实板卡盲测协议 / Independent hardware benchmark protocol

本文件是尚未执行的验收方案，不是实测成绩。This protocol is proposed, not an executed benchmark.

## 目标 / Objective
在未参与规则开发的板卡上评估可复现的缺陷检出能力、误报、漏报、证据正确性与覆盖边界。软件界面只展示当前工程的审查结果，研发评测数据只进入 GitHub 文档和证据目录。

## 样本与难度 / Corpus
建议冻结 12–24 块独立开源设计（数量为计划，不是已有样本），覆盖至少以下 6 类，每类同时包含有独立证据的缺陷设计与经人工审核的正常设计。

| 类别 | 高难度检查点 | 正常反例 |
|---|---|---|
| USB-C PD | CC 角色、VBUS 供电路径与反灌 | 合规 DRP、外部控制器 |
| CAN / 隔离 RS485 | 端接、隔离边界、供电电平 | 外部终端与可选偏置 |
| Buck / Boost | 反馈、续流路径、使能条件 | 多种正常拓扑与不同芯片 |
| H 桥及电机驱动 | 栅压、体二极管、保护器件 | 集成驱动、外部保护 |
| 多电压域 MCU | IO 容限、启动脚、上拉和时序 | 官方 FT 引脚、开漏、移位器 |
| 模拟及工业多电源 | 输入共模、输出摆幅、耐压、热设计 | 不同负载、温度和设计意图 |

不要直接改写原始 EDA 文件；需要构建缺陷变体时只通过官方 `lceda-pro` CLI，在独立副本上操作并保留来源、变更差异与实际截图。人工植入的变体不得计为独立真实缺陷。优先使用官方 errata、已知修订前后的工程与可追溯失效记录；来源许可不允许再分发时仅记录合法出处与 hash。

## Freeze manifest / 冻结清单
每个案例先记录以下字段再运行工具：case ID、来源 URL、commit/revision、许可、工程 SHA-256、板型、采集工具版本、数据完整性、独立标注的缺陷 ID、器件/引脚/网络、手册页码、实际与允许值、设计意图、是否适用、独立审核人、审核日期。开发集和 holdout 不得交叉；同设计家族变体应处于同一数据划分。缺少真实标注的对象不得当作负例。

## Scoring / 计分
- TP：预先冻结且经人工确认的缺陷与一条预测匹配，规则/对象/网络一致；一对一匹配。
- FP：经独立审核明确不存在的预测缺陷。无法验证的预测单列 unknown，不计作 TP。
- FN：预标注且适用的缺陷未被发现；采集失败或证据缺失单独报告，不得从整体流程失败中隐去。
- Precision = TP/(TP+FP)，Recall = TP/(TP+FN)，F1 = 2PR/(P+R)。分母为零时记 N/A；如两项有效且皆为零，F1 为 0。
- 证据准确率只计算独立审核的证据条目；报告覆盖率、未知项、豁免、采集失败与耗时（中位数、P95）。每个数值公布分子分母与版本，不将生成变体、开发集、历史回归与 holdout 混合。

## Run / 执行与发布
1. 冻结样本、标注、阈值和规则版本；计算 SHA-256，发布公开可复核的清单。
2. 在支持的 Node 与真实 EDA CLI 环境先运行工具原样，不按结果调参。
3. 由独立审核人审核匹配、证据、缺陷严重度与豁免；保留原始 JSON、Markdown、工具日志与耗时。
4. 将失败反馈到开发集，修改规则后对新冻结 holdout 再评估。
5. 将结果、局限、复现命令与原始证据链接放入 `docs/BENCHMARK.md`，不在软件中展示营销性正确率。

Suggested acceptance, not measured: no unresolved source mutation; zero unsupported safety-certification claims; every enabled new rule includes provenance and positive/negative/boundary/missing-fact regression cases. Independent benchmark thresholds should be selected before scoring.
