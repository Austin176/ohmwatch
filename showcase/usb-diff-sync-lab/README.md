# USB-C 转接与监测板 · 四项审查练习

打开 [Rev1 故障工程](rev1/USB_Lab_Rev1.eprj3) 或 [Rev2 修复工程](rev2/USB_Lab_Rev2.eprj3) 时，请保留同目录的 sch 和 pcb 文件夹。两版共用同一电路，均为 14 个器件、11 个网络。先检查 PCB 上的 J3、C1 和 R6，再对比 USB_DP 与 USB_DM 的布线长度。

[Rev1 原理图](images/rev1.png) · [Rev2 原理图](images/rev2.png) · [Rev1 扫描](reports/rev1.json) · [Rev2 扫描](reports/rev2.json) · [格式校验](reports/format.json)

两张 4096 × 2792 PNG 分别由工程导出，内容相同。所有教学差异都在 PCB。J1 经 22 Ω 串阻 R3、R4 引出 USB 数据至 J2。J3 为四位直插排母 C2718488，依次引出 VBUS、SENSE、CC1、GND。R5、R6 对 VBUS 二分压，C3 滤波。TP1、TP2 分别用于观察 SBU1、SBU2。所有网络名均由水平导线显示，包括 VBUS 与 GND。

## 对照结果

| 检查 | Rev1 | Rev2 |
| --- | --- | --- |
| PCB-DIFF-PAIR-LENGTH-MISMATCH | RISK，DP 1784.6 mil、DM 1115.5 mil，差约 17.0 mm | PASS，DP 1058.3 mil、DM 1115.5 mil，差约 1.45 mm |
| SYNC-SCH-PCB-COMPONENT · C1 | FAIL，原理图 C0603、PCB C0402，均为 100 nF | PASS，两侧均为 C0603 |
| SYNC-SCH-PCB-COMPONENT · 位号 | FAIL，缺 R6，多 R16 | PASS，恢复 R6 |
| PCB-BOTTOM-CONNECTOR | RISK，J3 本体位于底层，另有 13 个顶层器件 | PASS，J3 回到顶层 |
| DFM-PCB-DRC-VIOLATION | FAIL，原生 Import Changes 报告网表差异 | PASS，原生 PCB DRC 无违规 |
| SYNC-SCH-PCB-NETLIST | PASS | PASS |
| PCB-HIGH-SPEED-RETURN-PATH | UNKNOWN | UNKNOWN |

Rev1 共 6 条发现。位号差异产生缺件与多件两条，封装差异产生一条，另有差分、底装和原生 DRC 各一条。两版均无飞线，原理图 ERC 均无条目。直插焊盘贯穿铜层，判断插接面须看器件本体层。本例预期从顶面插接，其他工程需结合结构要求判断底装是否合理。

Rev2 共 0 条发现。SCH、SYNC 为 PASS。缺少足够的高速回流参考铜证据，PCB 为 UNKNOWN。未运行 GBR，状态为 UNKNOWN。样板只用于规则教学，未验证阻抗、信号完整性、机械配合或量产条件。自制样板不计入外部精度评测。

## 复现

扫描使用含底层接插件规则的 OhmWatch 提交 11e386c、Node.js 26.14.0 和嘉立创 EDA Pro CLI 4.1.128。在仓库根目录运行以下 PowerShell 命令，确保 lceda-pro 在 PATH 中。

~~~powershell
foreach ($i in 1,2) {
  $dir = "showcase/usb-diff-sync-lab/rev$i"
  node src/index.ts scan --project "$dir/USB_Lab_Rev$i.eprj3" --stage SCH,PCB,SYNC
  foreach ($file in "$dir/sch/Schematic1/p1.esch2","$dir/pcb/pcb1.epcb2") {
    lceda-pro format validate --file $file --lenient false | Out-String
    lceda-pro format validate --file $file --lenient true | Out-String
  }
}
~~~

两版校验结果一致。严格模式下 SCH 缺 5 个文本 strikeout 字段，PCB 缺 1 个 preferenceConfig 和 3 个 display 字段，均为 FAIL。宽松模式下两份 SCH 各有 6 个警告，两份 PCB 各有 4 个警告，均为 PASS。SCH 另有 CANVAS 缺失提示，单文件检查无法完整验证跨文件引用。以返回结果中的 value.ok 判断，不能只看进程退出码。

工程使用 case2-mcu-board 的隔离副本作为容器。CLI 已清空原有器件与导线并重新放置和布线。文件夹工程的改名与描述接口返回 false，清单内 name 和 content 仍保留模板文字。以工程入口文件名、实际电路和扫描报告为准。原理图和 PCB 均由官方 CLI 保存，未手改源文件。
