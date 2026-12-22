# STM32F103 MiniDev 双版原理图复核

使用 OhmWatch 1.1.0（eba26a5）对四个 .eprj3 重新采集并审查。下表各列均按原版 → 新版排列。Rev2 的原理图审查保持 0 项。包含 PCB 的默认审查仍有 7 项，其中去耦回路距离 1 项、高速回流路径 6 项。两版 PCB 文件均与各自原版逐字节一致。

| 指标 | Rev1 教学版 | Rev2 修复版 |
| --- | --- | --- |
| 器件 / 网络 | 27 / 23 → 27 / 23 | 33 / 25 → 33 / 25 |
| SCH 问题 | 8 → 8 | 0 → 0 |
| 默认审查问题（含 PCB） | 12 → 12 | 7 → 7 |
| BOM、网络连接、SCH 和默认审查指纹一致性 | PASS | PASS |
| 水平端口倒插 | 24 → 0 | 24 → 0 |
| 竖线末端横放端口 | 0 → 0 | 2 → 0 |
| 电源地侧贴水平线 | 4 → 0 | 4 → 0 |
| CLI 兼容格式门禁 | PASS → PASS | PASS → PASS |
| 严格格式错误 | 398 → 398 | 398 → 398 |
| 严格 ERC 警告 | 9 → 7 | 7 → 5 |

## 核验方法和限制

- 本机 lceda-pro 通过 headless 会话预检 P1 UUID，打开图页并等待就绪，通过 invoke 的 eda 扩展修改图元、保存和导出 PNG。图页通过 format validate --lenient true，两个会话均已 close --destroy。严格格式仍为 FAIL，逐项比较文档、图元、字段与错误代码均无新增。原有 13 个 TEXT 缺 strikeout，35 个 ATTR 各缺 11 个字段。
- sch_Drc.check(true, false, true) 将警告计入失败。严格 ERC 两版仍为 FAIL。USB_DP 和 USB_DM 的重复命名警告消除。两版均保留 VBUS_5V、+3V3、HSE_IN、HSE_OUT、NRST 的同名属性警告，图上已隐藏冗余文字。Rev1 另保留 J1/J2 属性匹配和 U2.4、U1.44 悬空警告。
- 根据 CLI 回读的线段端点与旋转角核对全部 50 个端口和 96 个电源地符号。新版无脱离导线的锚点。检查两张 4096 × 2635 全图及 MCU、晶振、复位、USB、串口、I2C 和稳压区原分辨率裁剪，未见叠字或位号遮挡。左右使用相同分区基准，右栏分列 SWD、I2C 和 GPIO，Rev1 保留缺少上拉的教学差异。
- [Rev1 高清图](../images_v2/01_rev1_v2_schematic.png) · [Rev2 高清图](../images_v2/05_rev2_v2_schematic.png)

## 对比数据

[Rev1 明细](comparison1.json) 和 [Rev2 明细](comparison2.json) 依次记录原版、新版。使用 collectOfflineSnapshotFromProject 采集，runDeterministicAuditWithCoverage 分别使用默认选项和仅 SCH 阶段。BOM 比较排除 pins 的器件记录，网络比较网络名与排序后的位号和引脚号。故障指纹按规则 ID、findingKey、evidenceHash 排序，使用 JSON 序列化后计算 SHA-256。零条 SCH 发现仅描述规则引擎结果，不能据此认定整板可投产。

## 回归测试

当前工作树缺少 UI 依赖，首次直接运行未通过。在 D 盘从暂存区导出隔离副本，按根目录及 UI 的锁文件执行 npm ci 并构建 UI 后，引用该案例的 10 个测试文件共 91 项全部通过。npm test 共 1,115 项，1,112 项通过，0 项失败，3 项因缺少可选 PDN 依赖跳过。
