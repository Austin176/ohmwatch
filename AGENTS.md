# OhmWatch Workspace Rules

在 `E:\antigravity\ohmwatch` 工作区开展开发或画板任务前，请先阅读并遵守 [README.md](./README.md)、[ROADMAP.md](./docs/ROADMAP.md) 与 [BENCHMARK.md](./docs/BENCHMARK.md)。

## 嘉立创 EDA 画板与赛事合规硬约束（每次画图必守）

1. **强制通过 `lceda-pro` CLI 调用（赛事要求）**
   - 所有嘉立创 EDA 专业版画板与工程操作（启动会话、查询内置文档、原理图与 PCB 绘制/布局/布线/覆铜/导图/导出 `.epro2`、格式校验、关闭会话）必须通过本机 `lceda-pro` CLI 完成：`lceda-pro open` → `lceda-pro invoke --session <sid> --ext-uuid eda --code-file <script.js>` → `lceda-pro format validate` → `lceda-pro session close --destroy`。
   - 禁止绕过 CLI 使用网页版或非官方外部 API，禁止手工拼写或硬改 `.esch2`/`.epcb2` 源码绕过 CLI 绘图。
   - 调用任何 `eda.*` API 前先用 `lceda-pro doc api` 核实当前安装版本的真实签名与参数约定。
   - Windows PowerShell 下捕获 `lceda-pro` 输出必须使用 Node `execFileSync`、管道 `| Out-String` 或 `Start-Process -RedirectStandardOutput`（直接赋值或重定向为空）。

2. **原理图网络标签 / 网络端口 / 电源地标识必须顺着走线方向向外延伸**
   - **`createNetPort`（网络端口）旋转硬规则（已实图核实）**：
     - `rotation = 0`：连接锚点在左，**主体向右（`+X`）延伸** → 仅用于**走线向右引出**的末端。
     - `rotation = 180`：连接锚点在右，**主体向左（`-X`）延伸** → 仅用于**走线向左引出**的末端。
     - 严禁把端口倒插回走线上；竖直走线末端禁止直接横放水平端口（优先折出水平短线再配 `180`/`0` 端口，或旋转顺着竖直走线向外延伸并避让器件）。
   - **`createNetLabel`（网络标签）与导线 `netName`**：
     - 文字方向必须与所附着走线方向严格一致（水平 `0°`、竖直 `90°`），远离器件与参数丝印；末端已有 `createNetPort` 时不要在短线上重复叠字。
   - **`createNetFlag`（电源 / 地标识）**：
     - 官方约定：`rotation = 0` 时 `Power` 朝上（引脚在下）、`Ground` 朝下（引脚在上）；反向时设 `rotation = 180`。必须先引出与朝向一致的短线再顺着走线向外放置，禁止侧贴横切邻近引脚。
   - **交付前强制看图自检**：
     - 每次生成或修改原理图后，必须导出高清 PNG 并实际检查图像，确认所有网络端口、网络标签与电源/地符号 100% 顺着走线向外延伸、零倒插、零叠字，不合格必须修正后重出图。
