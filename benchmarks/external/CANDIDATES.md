# 第三方开源 LCEDA Pro 候选工程清单（P1-B）

> 目标：挑选 **3–5 块** 覆盖不同板型（电源/PD、MCU/调试器、模拟/采样子系统、电机/驱动）的非本人设计开源工程，重点考察 OhmWatch 确定性规则覆盖缺口与真实 LLM 语义审查的增量价值。
>
> 注：下载/克隆外部工程前请核对上游最新 `LICENSE` 文件；所有原始 `.eprj3` 文件仅保存在本地 `benchmarks/external/<case-id>/source/`（已被 `.gitignore` 忽略），不随 OhmWatch 仓库分发。

---

## 一、优先推荐的 5 个跨品类候选方向与公开仓库

| 编号 | 建议 Case ID | 板型分类 | 公开候选来源（核验协议后导出 `.eprj3`） | 典型器件组合 | 重点验证的「规则盲区」方向 |
| --- | --- | --- | --- | --- | --- |
| 1 | `ext-01-daplink` | MCU / USB 调试器 | GitHub `rymcu/DAPLinkCBT6`（含嘉立创 EDA 专业版导入工程） | STM32F103CBT6、USB-C/Micro-USB、3.3V LDO、晶振、SWD | 已覆盖 STM32F103 内置规格书；重点看 USB 上拉/ESD、BOOT0/NRST RC 电路、晶振负载电容匹配、退耦电容完整性 |
| 2 | `ext-02-pd-psu` | USB-C PD + 可调电源 | GitHub `makediy/PPPS` 或 `BaiHengRui/PD_Power`（或 OSHWHub 专业版 CH224K + DC-DC 项目） | ESP32-S3、CH224K、SC8721A / INA226、DC-DC | 跨芯片 PD 诱骗配置电阻（CFG1/CFG2/CFG3）、采样电阻功率/布线、反馈分压比、高压入口耐压降额、ESP32 Strapping 引脚默认电平 |
| 3 | `ext-03-electronic-load` | 功率 / 模拟采样与控制 | GitHub `skyswordx/ESP32-S3-ELECTRONIC-LOAD`（或 OSHWHub 专业版恒流电子负载） | ESP32-S3、INA226、运放、MOSFET、栅极驱动 | 运放反馈/补偿稳定性、MOSFET 栅极下拉电阻与驱动电阻、高电流路径保护、模拟/数字供电隔离 |
| 4 | `ext-04-mppt-charger` | 电源管理 / 锂电充电 | GitHub `keith06388/mpptcharger2`（EasyEDA 设计）或 OSHWHub 专业版同步降压充电板 | BQ25622E / CN3791 / IP5328、电感、防反接 MOS | 充电截止电压/电流设定网络、防倒灌/防反接回路、NTC 温度检测分压、热耗散与耐压余量 |
| 5 | `ext-05-foc-or-stm32-course` | 电机驱动 / 综合控制板 | GitHub `physicsexpert/Master-chapter-EasyEDA-Professional-Edition-course-open-source-materials` 或 OSHWHub 专业版 SimpleFOC 驱动板 | STM32/ESP32、DRV8301/DRV8833/EG2133、Buck、CAN/RS485 | 半桥驱动自举电容与死区/使能默认电平、电流采样偏置、CAN 终端电阻与共模保护、上电瞬态冲击 |

---

## 二、在立创开源广场（OSHWHub）补充“带真实 v1→v2 硬件修 Bug 记录”的板子

若上述 GitHub 仓库中个别项目仅有 `.epro` 或未附带历史 Bug 版本，建议在 **[OSHWHub 嘉立创开源广场](https://oshwhub.com)** 按以下条件补充 1–2 个带**真实硬件勘误**的工程（这是最有说服力的非自证 Ground Truth）：

1. 筛选标签：**嘉立创 EDA 专业版**。
2. 优先找工程说明或评论区明确写过 **“v1.0 已知问题 / 飞线修复 / v1.1 修复了 XX 接错或漏接上拉”** 的项目，关键词示例：
   - `专业版 ESP32-S3 修复` / `专业版 CH224K 飞线` / `专业版 SimpleFOC v1 v2` / `专业版 电源 修正`
3. 导出方式：
   - 在嘉立创 EDA 专业版客户端中打开该开源工程（优先取 **修复前的 v1.0** 作为带真实缺陷样本，**修复后的 v2.0** 作为对照基线）；
   - 点击「文件 → 另存为工程文件夹（`.eprj3`）」，保存到 `benchmarks/external/<case-id>/source/`。

---

## 三、每块板子入场验收清单

把 `.eprj3` 放到 `benchmarks/external/<case-id>/source/` 后，先用确定性命令确认 LCEDA Pro 能无头采集完整快照：

```powershell
node src/index.ts scan --project benchmarks/external/<case-id>/source --json --out .ohmwatch-tmp/<case-id>-det.json
```

核对 4 项基本指标通过后，即可登记 `manifest.json` 进入 P1 正式评测：
- `project.componentCount > 0` 且 `project.netCount > 0`；
- `project.netlistSource` 非空（优先 `jlceda_netlist_v2`）；
- `formatValidationProblems === 0`（或已记录原始工程自带的格式告警）；
- 原始目录 SHA-256 已登记到 `manifest.json`，扫描前后保持 100% 不变。
