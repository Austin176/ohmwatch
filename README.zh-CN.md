# OhmWatch

[English](README.md) · **简体中文** · [已发布版本](https://github.com/Austin176/ohmwatch/releases) · [示例工程](showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2)

**打板前，先找出需要回到图纸上确认的地方。** OhmWatch 可以离线审查嘉立创 EDA 专业版工程和 Gerber 文件。选中一条发现，查看它涉及的器件、网络和图纸证据，再决定要改设计、补资料，还是做实测。基础扫描无需 AI 账号。

> 本页介绍 **OhmWatch v1.3.1**。示例和截图来自发布前测试。公开安装包和版本号以 [GitHub Releases](https://github.com/Austin176/ohmwatch/releases) 的实际列表为准，插件在扩展广场单独发布。

![选中 U1 的 BOOT0 提示后，左侧查看连接关系，右侧查看 PCB 上的器件](docs/assets/v1.3.1-cross-probe-dark.png)

*MiniDev Rev1 的 BOOT0 提示指向 U1 第 44 脚。右侧高亮能帮你找到 U1，但状态栏当前选中的是 U1.1（+3V3）。核对焊盘前，先看清脚号和网络。*

## 第一次审板

1. **选工程。** 在桌面工作台打开 MiniDev 教学板，或拖入自己的 `.epro2`、`.eprj3` 工程。只有生产文件时，也可以单独打开 Gerber ZIP。要核对设计和生产文件是否一致，请准备同一次导出的工程与 Gerber。
2. **找一条能追查的提示。** 先看阻断项，再看证据不足的项目。记录位号、引脚、网络名和判断依据。有定位入口时，点它查看相应图纸。
3. **改完再比。** 保留原版本，在副本上修改后重新扫描。比较新旧报告时，先确认输入文件和检查范围一致。少交一份 Gerber 也可能让告警数下降。

| 你看到的现象 | 先核对什么 | 什么时候还不能下结论 |
|---|---|---|
| 芯片接在 `VCC` 上，电压显示 `UNKNOWN` | 沿电源网回到稳压器或连接器，核对输出设定和芯片推荐工作电压 | 网络名没有说明电压，不能自行填成 3.3 V 或 5 V |
| 走线从顶层换到底层，报告提示可能开路 | 在换层点检查过孔、焊盘与两层铜线，再对照钻孔文件和 EDA 的 DRC | 两段线同名仍可能没有铜连接。缺层、缺钻孔或几何信息不足时需要进一步核实 |

### 读懂投板前的汇总

`BLOCKED` 表示还有阻断项。`NEEDS_VERIFICATION` 表示仍需核实。`FAB_READY_CANDIDATE` 表示可以进入人工复核。最终决定还要结合生产工艺、原生规则检查和实际测试。

![投板前检查单列出阻断项、贴装检查和分阶段上电核对项](docs/assets/v1.3.1-fab-ready-sheet-dark.png)

*示例停在 BLOCKED。替代料建议需要逐一核对封装、参数与供货情况。*

![浅色界面中的 Rev1 和 Rev2 对比，分别列出已修复和新增或回归项目](docs/assets/v1.3.1-revision-diff-light.png)

*这次对比确认修复 2 项，新增或回归 7 项，Gerber 仍为 FAIL。点开有位号或网络的可定位项目，逐项核查变化原因。*

## 在画图时使用

### 嘉立创 EDA 插件

在测试副本上打开插件并扫描。完整检查可能触发宿主保存。列表里有位号、引脚或网络时，使用导览找到目标。需要桌面深查时，先运行并配对工作台，确认两边打开的是同一个工程。切换工程后请重新扫描，再导出报告。

![正式插件面板的深浅两种主题，展示审查结果与导览入口](docs/assets/v1.3.1-plugin-copilot-dual.png)

*正式插件界面使用模拟宿主和 Rev1 快照演示。图中展示了桌面深查入口，此次截图未执行真实客户端跳转。*

插件会在导出和发送前复核活动工程。桌面与 MCP 在具备相应信息时，还会核对扫描会话证明、工程标识或板级摘要。遇到同名工程时，请同时核对目录和版本。

### 窄窗口与保存后复查

将工作台放在编辑器旁边。开启 Live Watch 后，工作台会定期检查文件变化，检测到保存后可重新执行离线扫描。

<img src="docs/assets/v1.3.1-halfscreen-sidekick-dark.png" width="420" alt="640 × 860 工作台内可见八条提示，Live Watch 已开启" />

*截图展示了开关状态和 8 条提示，采集时没有修改工程文件。*

### 给同事看报告

单次扫描可导出**单文件 HTML 报告**。分享前请检查工程名、网络和元件信息。下图是另一个用途的**四文件试玩展厅**，请将四个文件放在一起，从 `index.html` 打开。

![试玩展厅首页，可从示例进入不同审查场景](docs/assets/v1.3.1-showroom-zero-install.png)

## 请 AI 帮忙复核

**没有 API Key 时**，生成诊断简报，先检查其中的工程信息，再把允许分享的部分复制给 AI。向云端服务发送内容会把相应数据交给该服务。保密工程可以只使用离线扫描。

> 请沿 U1 的 VCC 网络查找供电来源。把能从图纸直接读出的事实和需要我补充的信息分开。列出相关器件、引脚和证据。如果输出电压未知，请告诉我还缺哪一页原理图或哪项参数。不要修改工程。

**使用支持 MCP 的助手时**，在安装源码依赖后运行 `node src/index.ts mcp --print-config`，将输出配置加入客户端，连接后用 `ohmwatch_doctor` 检查环境。OhmWatch v1.3.1 提供 25 个工具，包含以下常用操作。

| 任务 | 工具 |
|---|---|
| 扫描、查询局部电路 | `ohmwatch_scan`、`ohmwatch_query_circuit` |
| 查看芯片资料缺口、复核 AI 提出的风险 | `ohmwatch_datasheet_gaps`、`ohmwatch_verify_candidates` |
| 生成诊断简报、汇总阻断项 | `ohmwatch_build_diagnostic_brief`、`ohmwatch_fab_readiness_summary` |
| 比较版本、在已配对的工作台定位 | `ohmwatch_diff_revisions`、`ohmwatch_focus_desktop_target` |

MCP 可用于审查和制定修改计划。修改审批与执行留在本地命令行。详见 [助手使用说明](SKILL.md)。

## 从源码运行

在对应版本的源码根目录使用 Node.js 22.18 或更高版本。首次安装依赖通常需要联网。以下示例先检查环境，再离线扫描仓库里的示例。

```sh
npm ci
npm ci --prefix ui
npm run doctor
node src/index.ts scan --offline --project examples/case1-555-charger --json
```

**启动工作台。** 第一次运行或修改前端源码后，请在仓库根目录先构建界面。第一条命令成功后再运行第二条，随后在浏览器中打开终端显示的本机地址。

```sh
npm run build --prefix ui
npm run ui
```

如果服务已启动但首页返回 404，请检查是否生成了 `ui/dist/index.html`。如果缺少这个文件，请停止服务，重新构建界面，再启动服务。

**审查自己的工程。** 在仓库根目录另开一个终端，将以下路径替换为实际文件，并使用新的输出文件名。两条命令分别用于局部直流预检与报告导出、版本对比。

```sh
node src/index.ts scan --offline --sim-preflight --project ./my_board.epro2 --out-md review.md --out-html review.html
node src/index.ts diff --base ./rev1.epro2 --head ./rev2.epro2 --offline --out-md changes.md
```

## 检查范围和验证记录

| 阶段 | 启用的检查数 | 证据举例 |
|---|---:|---|
| 原理图 | 87 | 供电范围、跨电压接口、反馈分压、引脚连接 |
| PCB | 27 | 层间连接、封装与焊盘、过孔、器件位置 |
| Gerber | 10 | 铜层、孔环、阻焊、丝印、钻孔 |
| 跨文件核对 | 5 | 器件、网络、板框、层数、钻孔位置 |

这 129 项检查按输入和适用条件运行。内置 **224 份芯片系列档案**，其中 133 份通过来源元数据与哈希格式检查，91 份缺少哈希。本次未逐份重新下载原厂手册比对。涉及工作极限时，请核对具体料号、封装和手册修订版。

- **回归测试**。开发基线 `429fb22d` 两轮各通过 1,832 项。固定的 21 板样本两次均得到 519 条发现，未崩溃。该结果说明这批输出可重复，未重新裁定每条发现的真伪。
- **界面与宿主**。以上截图展示的是网页界面。开发期间另用隐藏的嘉立创客户端窗口，在 Rev1 副本上验证了 C2.2 和 U1.1 的选中操作，两渠道合计 8 次通过。该次扫描读到 27 个器件、0 条网络，无法据此判断完整电气连通性。
- **开发基线的联网观察**。在全新状态下，启动后静置 16.5 秒，再打开模型设置并观察 1.6 秒，所监测页面和服务进程均未观察到外部请求。手动检查更新、刷新模型目录和在线 AI 请求可能联网。

局部 SPICE 预检只覆盖能从输入建立的模型。投板和上电之前，仍需完成适用的 ERC、DRC、工艺确认与实物验证。

<details>
<summary>历史多模型流式测试 · 2026-12-26</summary>

使用电容 v2 和 MiniDev Rev1 测试。Direct 表示阿里云百炼直连，Relay 表示经 HTTPS 中转。型号为请求 ID。有效响应数只统计结构有效的返回，独立命中只对照这块板的 LED1、U1、U2、U3 四个目标。

| 线路 | 请求型号 | 协议 | 推理设置 | 电容 | 整板 · 有效响应/请求 | 独立命中 |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | Anthropic Messages SSE | budget 2048 | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `claude-fable-5-1` | Anthropic Messages SSE | budget 2048 | UNKNOWN | UNKNOWN 3/3 | — |
| Relay | `gemini-4-neon` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `gemini-4-carbon` | Gemini GenerateContent SSE | medium | PASS | UNKNOWN 0/1 | — |
| Relay | `gemini-4-helium` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `gpt-6.3-astra` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **2/4** · LED1, U1 |
| Relay | `gpt-6.2-sol` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **1/4** · U1 |
| Relay | `deepseek-v4.1-flash-1214` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `minimax-m4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **2/4** · U1, U2 |
| Relay | `glm-5.4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Direct (DashScope) | `glm-5.4` | OpenAI Chat SSE | default | UNKNOWN | UNKNOWN — | — |
| Relay | `grok-4.6` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **1/4** · LED1 |
| Relay | `kimi-k3.2-flash` | OpenAI Chat SSE | default | PASS | PASS 2/2 | **2/4** · LED1, U2 |
| Direct (DashScope) | `qwen4-max` | OpenAI Chat SSE | thinking_budget 2048 | PASS | UNKNOWN 3/3 | — |

Fable 返回了不同型号标识，未计分。直连 GLM 在电容任务中未通过格式校验，Carbon 整板请求超时，Qwen 返回三份有效结构但未完成整板审查。这些记录只适用于当次样本和线路。详见[协议和测试设置](docs/MODEL_COMPATIBILITY.md#native-streaming-retest)。

</details>

## 文档和许可

[工程规则](docs/ENGINEERING.md) · [硬件规则](docs/HARDWARE_DESIGN.md) · [接口检查](docs/INTERFACE_RULES.md) · [PR 检查模板](templates/lceda-pr/README.md) · [贡献指南](CONTRIBUTING.md) · [安全问题反馈](SECURITY.md)

社区版采用 [AGPL-3.0-only](LICENSE)。另见[商业授权](COMMERCIAL-LICENSING.md)、[第三方声明](THIRD_PARTY_NOTICES.md)与[授权常见问题](docs/legal/LICENSING_FAQ.md)。
