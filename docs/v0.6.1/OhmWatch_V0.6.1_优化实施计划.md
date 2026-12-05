# OhmWatch V0.6.1 计划评审与优化实施计划（修订版）

- 评审日期：2026-12-05
- 评审基线：`main` @ `457b9b08921358106ea2ab170a9ce5e9eec2cd88`（本地 clone：`E:\antigravity\ohmwatch`）
- 实测基线：Windows + Node v26.14.0，`npm test` → **14/14 通过，退出码 0**；本机未安装 EDA，未跑任何真实 EDA/真实模型测试
- 本机 `tsc` 类型检查：**不能运行**（仓库未声明 `typescript` / `@types/node` 依赖，报错均为缺少 Node 类型声明，非业务代码错误）

> 下文【事实】= 我在代码里亲自核对过；【推测】= 合理推断但需在 EDA 实机验证；【建议】= 我的主观方案。

---

## 0. 一句话结论

原计划**方向对，安全意识很强**，但存在三类问题：

1. **基线过时**：以 `0.5.0` 为前提编写，而仓库已经是 `0.6.0`。阶段 A 约一半、阶段 C 第 1 步、阶段 D 大半已经实现，直接交给 Agent 会重复造轮子甚至新建重复模块。
2. **缺少真实缺陷清单**：原计划未发现代码中几个高危 bug——LED 修复用字符串包含匹配坐标会误删导线、PCB 推挤只挪单段走线可能拉断网络、位号分配只看当前页、扫描暂存区不拦截软链接、MCP 扫描接受任意路径等。
3. **架构与当前开发方式不匹配**：
   - 你日常使用 **Harness（Claude Code / Codex / Antigravity / Trae 等）**，手头几乎没有独立 API Key，且时间充裕到 **2 月份**。
   - 因此，**不需要**在 OhmWatch 里自研一套 Agent 运行时和原生 tool-calling 适配器，而是把 **MCP 作为一等公民**（新增上下文获取与反幻觉提交工具），让任意 Harness 都能直接接入；同时**保留并修好全部 6 类自动修复**（不砍掉 LED / I2C / PCB），全部纳入 `plan → 人工批准 → 隔离副本 → 独立复验` 闭环。

---

## 1. 计划 vs 代码：事实核对表

| # | 原计划的说法 | 代码真实情况【事实】 | 影响 |
|---|---|---|---|
| 1 | "当前公开版本为 0.5.0" | `package.json` 与 `src/index.ts:19` 都是 **0.6.0** | 基线描述错误 |
| 2 | 新增 `src/security/workspace.ts` | **已存在**（164 行）：`mkdtemp` 隔离副本、SHA-256 目录摘要、symlink/junction 拦截、重叠目录拦截 | A2/A3 已完成大半，只需补漏 |
| 3 | 禁止 `inPlace` / `outProjectDir` | [autoFixer.ts:46-55](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L46-L55)、[index.ts:239-244](file:///E:/antigravity/ohmwatch/src/index.ts#L239-L244) **已显式拒绝**，并有测试 | 已完成 |
| 4 | MCP 严格拒绝额外字段 | [server.ts:58-64](file:///E:/antigravity/ohmwatch/src/mcp/server.ts#L58-L64) `assertAllowedKeys` **已实现** | 已完成（需补类型与长度校验） |
| 5 | runner 用 combined 匹配、0 期望时召回为 1 | **已修复**：[runner.ts:125-136](file:///E:/antigravity/ohmwatch/src/bench/runner.ts#L125-L136) 只匹配 `sem.findings`，0 期望时为 `null` 且不通过；已有回归测试 | C 阶段第 1 步已完成 |
| 6 | 电压规格改为 discriminated union | [rules.ts:38-86](file:///E:/antigravity/ohmwatch/src/analyzer/rules.ts#L38-L86) **已有** `operatingRange/discreteRails/maxOnly/unknown` | D 阶段大半已完成 |
| 7 | 电容两端电势差 | [rules.ts:284-335](file:///E:/antigravity/ohmwatch/src/analyzer/rules.ts#L284-L335) **已按差分计算**，并支持负压轨 | 已完成，只差补测试 |
| 8 | spawn 参数数组、`shell:false` | [lceda.ts:78](file:///E:/antigravity/ohmwatch/src/cli/lceda.ts#L78) 用的是 `execFile`（默认不经过 shell）+ timeout | 已满足 |
| 9 | "准备有未编号器件的最小真实工程" | **case2 已经有** `C?` 未编号电容（ground-truth 中含 `DFM-UNANNOTATED-DESIGNATOR`） | 不需要新建工程 |

---

## 2. 原计划的问题清单与修订方案

### 2.1 事实错误或过时（必须改）
- 基线版本、已完成项见 §1。阶段 0 的 Agent 指令改为"**核对差异，列出剩余缺口**"，而不是"从零实现"。
- 规格书 §2 把 `workspace.ts` 当成新增，还要求拆出 `pathGuard/integrity/approval` 4 个文件。【建议】在现有 `workspace.ts` 上扩展，流程层统一放在 `src/workflow/`，不要拆碎。

### 2.2 六类自动修复的保留与修复方案（不砍功能，修好 bug + 严守条件）

G3 目标是你自己定的，且 2 月前时间充足，**6 类自动修复全部保留**，但必须修好现有隐患，并全部受 `plan → 人工批准 → 隔离副本 → 独立复验` 管控：

| 修复类别 | 现有隐患【事实】 | V0.6.1 整改与前置守卫方案 | 不满足守卫时 |
|---|---|---|---|
| **1. 未编号位号分配** (`assign_designator`) | [autoFixer.ts:97-112](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L97-L112) 只收集当前打开页的位号，多页原理图可能撞号 | 从 `ProjectSnapshot` 收集全工程已用位号；拿不到位号字母前缀时不猜 `U`；先限定单页原理图（多页降级） | 降级为 `suggestions` |
| **2. Type-C CC 下拉** (`add_cc_rd`) | 只查了 PD 控制器，未确认是否为纯 Sink | 保留无 PD/DRP 控制器检查，并新增检查：`VBUS` 上无稳压器输出或已知 Source 器件；各自独立 5.1kΩ (`C23186`) | 降级为 `suggestions` |
| **3. EP 散热焊盘接地** (`tie_ep_gnd`) | [autoFixer.ts:271](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L271) 用宽泛正则白名单，而 `specs.ts` 的 `epMustTieGnd` 没被使用 | 删除正则白名单，改由 `matchDatasheetProfile(c)?.epMustTieGnd === true` 驱动；且器件已有 GND 引脚接 `GND` | 降级为 `suggestions` |
| **4. LED 串联限流电阻** (`insert_led_resistor`) | [autoFixer.ts:318-326](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L318-L326) 用 `coords.includes(px+','+py)` 字符串包含匹配，会把 `1100,200` 误判为 `100,200` 删掉，且可能删掉共点其他导线 | **改成数值坐标精确比对端点**（`abs(x-px) < eps && abs(y-py) < eps`），且仅当该引脚**只连接了 1 根导线**时才允许破线；阻值按 `R = (Vdrive - Vf) / I` 计算（默认或从器件属性/配置获取，选最接近的基础库阻值；电源电压未知时不写） | 复杂拓扑或参数未知时降级为 `suggestions` |
| **5. I2C 缺失上拉** (`add_i2c_pullup`) | 固定插 `4.7kΩ (C23162)`，未校验总线电容与速率范围 | 保留"总线器件 I/O 电源域唯一且一致"守卫；新增参数计算 `Rp_min=(Vpullup-VOLmax)/IOL`、`Rp_max=tr/(0.8473*Cb)`，若工程/配置提供总线模式（Standard 100kHz / Fast 400kHz）与估算 `Cb` 且区间合法则选用匹配阻值（如 `4.7kΩ`/`2.2kΩ`） | 缺电源域、区间冲突或未声明总线参数时降级为 `suggestions`（附公式） |
| **6. PCB 平行/板框推挤** (`nudge_pcb_track`) | [autoFixer.ts:407-457](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L407-L457) 只挪单段水平走线，不处理相连走线/焊盘/过孔，**极易拉断网络**；复验只数 DRC 条目数 | **严格守卫**：仅对**独立单段水平走线**（起终点不与同网其他 `Track` 端点或 `Via/Pad` 重叠，或仅当 EDA `pcb_Net` / 连通性复验可用时）生成推挤；**复验阶段必须校验该网络 PCB 连通性未出现新增开路/断线，且 Safe Spacing 违规清零** | 非单段孤立走线或无法校验连通性时降级为 `suggestions` |

### 2.3 过度设计与 Harness 优先架构裁剪
| 原计划要求 | 问题 | 修订方案 |
|---|---|---|
| 14 个 `RunState` | 状态过多，测试组合爆炸 | 精简为 7 个：`PLANNED → APPROVED → APPLYING → VERIFIED_PASS / VERIFIED_FAIL / INCOMPLETE`，外加 `REJECTED / EXPIRED` |
| 高熵签名令牌、事务存储、OS 级用户隔离 | 本地单用户 CLI 撑不起，计划自己也承认"TTY 不是身份认证" | 批准绑定 `planHash + sourceHash + expiresAt`；用 `openSync(lockPath, 'wx')` 做原子一次性消费；README 写明威胁边界 |
| 硬链接防护 | 复制到隔离副本时 `cpSync` 生成新文件，硬链接不影响源 | 删除该项 |
| 最大二分匹配 + TP/FP/FN/F1 + 0.8/0.9 阈值 | 当前只有 4 条语义真值，算 F1 没统计意义 | 保留 Kuhn 最大一对一匹配；报告**原始计数**，不报 F1 |
| **自研 Agent 运行时（8 轮/120s/状态恢复）+ 原生 tool-calling** | **Harness（Claude Code/Codex/Antigravity/Trae）本身就是 Agent**，自研属于重复建设且与"无 API"冲突 | **彻底取消自研 Agent 运行时**；改为扩展 **MCP Server**（新增 `get_review_context` 与 `submit_findings`），让所有 Harness 通用 |

### 2.4 原计划遗漏的真实缺陷（按严重度排序）【事实】

| 级别 | 位置 | 问题 |
|---|---|---|
| **P0** | [server.ts:154-169](file:///E:/antigravity/ohmwatch/src/mcp/server.ts#L154-L169) | MCP `ohmwatch_fix` 可由模型直接触发全部 6 类写入，无任何人工批准 |
| **P0** | [server.ts:112-120](file:///E:/antigravity/ohmwatch/src/mcp/server.ts#L112-L120) + [eprj3Loader.ts:154-163](file:///E:/antigravity/ohmwatch/src/collector/eprj3Loader.ts#L154-L163) | MCP scan 接受**任意路径**并整目录 `cpSync`（传入 `C:\` 即整盘复制） |
| **P0** | [eprj3Loader.ts:163](file:///E:/antigravity/ohmwatch/src/collector/eprj3Loader.ts#L163) | 扫描暂存**不拦截 symlink/junction**。`getNetlist` 有写工程副作用，可能通过链接写回外部；且暂存目录用 `Date.now()+random` 而非 `mkdtemp`，无重叠检查 |
| **P0** | [autoFixer.ts:318-326](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L318-L326) | LED 破线用字符串包含匹配坐标，会误删无关导线 |
| **P0** | [autoFixer.ts:407-457](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L407-L457) | PCB 推挤只挪单段走线不检查连通性，可能拉断网络 |
| **P1** | [autoFixer.ts:97-112](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L97-L112) | 位号分配只看当前页，多页原理图会撞号 |
| **P1** | [autoFixer.ts:478-485](file:///E:/antigravity/ohmwatch/src/fixer/autoFixer.ts#L478-L485) | "已解决"用 `ruleId:nets` 判定，位号类 nets 为空，也不查新增违规与严重度升级 |
| **P1** | [workspace.ts:141-156](file:///E:/antigravity/ohmwatch/src/security/workspace.ts#L141-L156) | `cpSync` 后未在改名 `.eprj3` 前校验副本摘要 === `sourceHash` |
| **P1** | [lceda.ts:156-159](file:///E:/antigravity/ohmwatch/src/cli/lceda.ts#L156-L159) | 修复脚本约 **23K 字符**走 `--code` 命令行参数，接近 Windows 32767 字符上限【推测】 |
| **P1** | [semanticAudit.ts:218-239](file:///E:/antigravity/ohmwatch/src/analyzer/semanticAudit.ts#L218-L239) | 模型自报的 `severity` 被直接采信，可被抬高到 `critical` |
| **P1** | [runner.ts:75-90](file:///E:/antigravity/ohmwatch/src/bench/runner.ts#L75-L90) | 一对一匹配是**贪心**不是最大匹配；ground-truth 关键词过宽（如 `"电容"`、`"bat"`） |
| **P1** | [runner.ts:186](file:///E:/antigravity/ohmwatch/src/bench/runner.ts#L186) | 厂商计数直接信任配置里的 `vendor` 字符串 |
| **P2** | [provider.ts:200](file:///E:/antigravity/ohmwatch/src/llm/provider.ts#L200) | Gemini API Key 放在 URL query 中，应改用 `x-goog-api-key` 请求头 |
| **P2** | 无 `typecheck` & 版本双份 | 缺少 `tsc --noEmit`；`TOOL_VERSION` 与 `package.json` 分开维护易漂移 |

---

## 3. 优化后的排期（至 2 月初，时间充裕）

既然截止在二月份（约 8 周），不需要压缩成 7 天突击：

| 周期 | 阶段 | 核心产出 | 依赖真实 EDA |
|---|---|---|---|
| **第 1 周** | 阶段 0 + A | 基线核对；MCP 只读化、可信项目根白名单、扫描暂存加固、副本摘要校验 | 否 |
| **第 2–3 周** | 阶段 B | `plan → approve → apply → verify` 闭环，拆分 6 类操作脚本并修好 LED/I2C/PCB 缺陷与守卫 | **是**（apply/verify） |
| **第 4 周** | 阶段 C + D + E | 最大一对一匹配、Harness 回放评测、MCP `get_review_context`/`submit_findings`、规则容差来源、API 路径加固 | 否 |
| **第 5–6 周** | 阶段 F | `typecheck` + GitHub CI 矩阵；在真实 EDA 上跑通 Case 1–3 闭环；用 2–3 个常用 Harness 跑完回放评测并留档 | **是** |
| **第 7 周** | 阶段 G + 缓冲 | README/SKILL/CHANGELOG 同步、150 秒实机演示录制、核对官方最终规则与提交物 | **是** |

---

## 4. 分阶段实施细节

通用纪律（每阶段适用）：
- 分支：`git switch -c feat/v0.6.1-safe-agent`；**每阶段一个 commit**，`npm test` 全绿才进入下一阶段。
- 先写**会失败的测试**，再写实现。
- Node 原生跑 TS 限制：**禁止 `enum`、`namespace`、构造函数参数属性**；类型导入用 `import type`；相对导入必须带 `.ts` 后缀。
- 所有负向测试只在 `mkdtempSync(os.tmpdir())` 临时 fixture 里跑，不碰真实目录。

---

### 阶段 0：基线（半天，不改业务代码）

1. 在 `E:\antigravity\ohmwatch` 执行并留存 `evidence/baseline/`：
   ```powershell
   git status --short; git rev-parse HEAD; node --version; npm --version
   npm test *> evidence/baseline/npm-test.txt; $LASTEXITCODE
   npm run doctor *> evidence/baseline/doctor.txt; $LASTEXITCODE
   ```
2. 有 EDA 的机器上补跑 `npm run scan:case1/2/3 -- --json --out evidence/baseline/caseN.json`。
3. 把 §1、§2.4 存为 `docs/v0.6.1/gap-analysis.md`，逐条标明 `CONFIRMED` / `NOT_REPRODUCED`。
4. `.gitignore` 增加 `.ohmwatch-state/`、`reports/`。

---

### 阶段 A：先封堵（2–3 天）

#### A1. MCP 立即只读化
文件：`src/mcp/server.ts`
- `ohmwatch_fix` 禁止执行，返回 `isError: true`，文本为 `MIGRATION_REQUIRED: use ohmwatch_plan_fix + human approve (CLI) + ohmwatch_apply`。

#### A2. 可信项目根白名单 + 体积闸门
文件：`src/security/workspace.ts` 新增 `assertInsideTrustedRoots(p)`：
- 读取环境变量 `OHMWATCH_PROJECT_ROOTS`（按 `path.delimiter` 分隔）；未配置或 `realpathSync(p)` 不在任一白名单根内即拒绝。
- **MCP 入口强制调用**（`scan`、`plan_fix`、`get_review_context`）；CLI 默认由人工执行不强制，若配置了该环境变量或传 `--trusted-only` 则启用。
- 增加体积闸门：项目目录文件数 > 2000 或总大小 > 200MB 时拒绝扫描复制，防止恶意路径整盘拷贝。

#### A3. 扫描暂存加固
文件：`src/collector/eprj3Loader.ts`
- 把 `createIsolatedProjectCopy` 泛化为 `createOwnedCopy(source, purpose: 'stage' | 'fix')`，让扫描和修复共用同一套安全护栏：
  1. 复制前调用 `assertNoSymlinksRecursive(rootDir)`；
  2. 暂存目录用 `mkdtempSync`，做双向 `isSameOrInside` 重叠校验；
  3. **扫描前后各算一次源目录摘要**，不一致即抛 `Integrity error`；
  4. `finally` 仅清理本次创建的 `stage-*` 目录。

#### A4. 副本完整性校验
文件：`src/security/workspace.ts`
- `cpSync` 之后、改名 `.eprj3` **之前**，校验 `computeDirectoryHash(targetRoot) === sourceHash`；不一致则将容器改名为 `quarantine-*` 并抛错。
- 修复 `isSameOrInside` 对 `..foo` 子目录名的边界判断：`rel === '..' || rel.startsWith('..' + sep)`。

**测试（`tests/security.test.ts`）**：A-01 MCP `ohmwatch_fix` 返回 `MIGRATION_REQUIRED`；A-02 白名单外路径/未配置环境变量/`..` 越界拒绝；A-03 暂存拦截 junction（Windows 用 `'junction'`）；A-04 重叠路径拒绝；A-05 副本篡改抛错隔离；A-06 清理只删自有目录；A-07 超体积拒绝。

**commit**：`fix(security): read-only MCP, trusted roots, hardened staging and copy integrity`

---

### 阶段 B：6 类修复的计划、人工批准、隔离执行与独立复验（7–10 天）

#### B1. 稳定指纹锚点
文件：`src/analyzer/rules.ts`、`src/datasheet/specs.ts`
- `AuditFinding` 新增 `componentIds?: string[]`（填 `uniqueId`）与 `origin: 'deterministic' | 'datasheet' | 'model-grounded'`。
- 稳定指纹：`fp = ruleId + '|' + sorted(componentIds).join(',') + '|' + sorted(netsOrPins).join(',')`（不用位号，避免位号修复后指纹失效）。

#### B2. 计划结构与确定性 Planner
新文件：`src/workflow/plan.ts`、`src/workflow/planner.ts`
- `Operation` 联合类型覆盖 6 类操作：
  1. `assign_designator`（`componentId`, `expectedBefore`, `after`）
  2. `add_cc_rd`（`componentId`, `pinNumber`, `ccName`, `lcsc: 'C23186'`, `newDesignator`）
  3. `tie_ep_gnd`（`componentId`, `pinNumber`, `profileId`）
  4. `insert_led_resistor`（`componentId`, `pinNumber`, `powerNet`, `newDesignator`, `lcsc`, `ohms`, `calcBasis`）
  5. `add_i2c_pullup`（`netName`, `pullupRail`, `newDesignator`, `lcsc`, `ohms`, `calcBasis`）
  6. `nudge_pcb_track`（`trackId`, `mode: 'outline' | 'parallel'`, `expectedStartY`, `expectedEndY`, `newY`, `peerTrackId?`）
- `FixPlan` 包含 `planId`、`sourceRoot`、`sourceHash`、`toolVersion`、`operations`、`suggestions`、`createdAt`、`expiresAt`、`planHash`（对除自身外字段做 key 排序的 canonical JSON 的 SHA-256）。
- **守卫落地在 `planner.ts`**（详见 §2.2 表）：
  - `assign_designator`：全工程收集已用位号；多页原理图或无前缀降级为 `suggestions`。
  - `add_cc_rd`：无 PD/DRP 控制器 **且** VBUS 无稳压器输出/Source 器件。
  - `tie_ep_gnd`：仅依据 `specs.ts` 的 `epMustTieGnd === true` + 已有 GND 连接。
  - `insert_led_resistor`：仅当电源轨电压明确（如 5V/3.3V）且有计算依据时生成；默认仅支持简单单线连接。
  - `add_i2c_pullup`：仅当电源域唯一且总线速率/电容参数（可在工程 `datasheets/` 或配置中显式声明）给出合法 `[Rp_min, Rp_max]` 范围时生成；缺失参数只给建议。
  - `nudge_pcb_track`：由 `collectSnapshotFromEprj3` 附带或独立预检查确认该水平走线两端为独立过孔/焊盘端接或单段可控，否则仅给建议；详细设计见 B5 复验。

#### B3. 可信人工批准
新文件：`src/workflow/approval.ts`，持久化目录 `.ohmwatch-state/runs/<planId>/`：
- `approve --plan <planId>`：
  1. 校验 `process.stdin.isTTY && process.stdout.isTTY`，非交互环境拒绝；
  2. 逐条展示操作、料号、计算依据、源摘要前 12 位、过期时间（默认 10 分钟）；
  3. 要求人工**手动输入 `planHash` 前 8 位**；无 `--yes` 参数；MCP 不提供 approve。
- `apply` 检查链路：重算 `planHash` 一致 → `approval` 匹配且未过期 → 重算源目录 `sourceHash` 一致 → `openSync(consumed.lock, 'wx')` 原子占用 → 创建隔离副本 → 执行。
- 可选增强：若人类终端设置 `OHMWATCH_APPROVAL_KEY`（MCP 宿主不设），可额外对 `approval.json` 做 HMAC 校验。

#### B4. 执行器拆分（解决 23K 命令行长度 + 精确删线）
文件：重构 `src/fixer/autoFixer.ts`
- **废除** 23K 字符的 monolithic 脚本，改为按 `Operation` 类型分发的 **≤3KB 小脚本**，参数通过 `JSON.stringify(op)` 安全注入（不拼接字符串）。
- 执行前每条先校验 `expectedBefore` / 当前状态，不符则抛 `PRECONDITION_CHANGED`。
- **LED 破线修复**：读取每条 `sch_PrimitiveWire` 的点阵坐标数组，用数值坐标精确匹配 `(px, py)`；若命中导线数 `!== 1`，直接跳过并记录为需人工处理的异常，**绝不误删其他导线**。
- 失败立即中止，保留副本标为 `failed-*`，绝不写回源工程。

#### B5. 独立复验（含拓扑连通性与 PCB 断线检查）
新文件：`src/workflow/verify.ts`
- 重新调用 `collectSnapshotFromEprj3` 采集副本快照，验证：
  1. **源未变**：重算源目录摘要。
  2. **目标已解决**：按操作类型逐一断言（位号更新、CC 接 5.1kΩ 到 GND、EP 接 GND、LED 串联电阻两端分别接原电源网与 `*_LIM`、I2C 电阻接信号网与目标电源域、PCB 目标 Safe Spacing 违规消失）。
  3. **原理图拓扑未被意外改动**：比较忽略操作涉及引脚与新增器件后的**连通性集合**（用 `uniqueId:pinNumber` 划分集合，不依赖网络名）。
  4. **PCB 连通性未破坏（针对 `nudge_pcb_track`）**：对比修改前后 PCB 的网络开路/断线 DRC（如 `Unrouted` / `Open` / `Incomplete Net`）及总飞线数；若新增任何断线、开路或新的 DRC 违规，直接判 `VERIFIED_FAIL`。
  5. **无新增/升级违规**、**位号全局唯一**、**幂等性**（二次 `planner` 产出 0 条同类操作）。
  6. **EDA 真实执行**：`schDrcItems` 非空/可用，有 PCB 时 `pcbDrcState !== 'notChecked'`；否则标 `INCOMPLETE`。
- 若包含原理图修改，报告明确标注：**"本次修复仅更新原理图，未自动同步至 PCB，PCB DRC 不反映原理图变更。"**

#### B6. CLI 与 MCP 暴露
- CLI：`plan` / `approve` / `apply` / `verify`；旧 `fix` 返回 `MIGRATION_REQUIRED`。
- MCP：`ohmwatch_doctor`、`ohmwatch_scan`、`ohmwatch_plan_fix`、`ohmwatch_get_plan`、`ohmwatch_apply`（无有效批准时返回 `APPROVAL_REQUIRED` + 终端命令指引）、`ohmwatch_verify_report`。

**依赖注入改造**：将 `invokeCode`、`openProjectSession`、`closeSession`、`collectSnapshotFromEprj3` 作为可注入依赖，保证 B-01~B-14 全部可以在无 EDA 的 CI 环境中用 fake 跑通；有 EDA 时再跑真实闭环。

**commit**：`feat(workflow): plan/approve/apply/verify for 6 guarded repair operations`

---

### 阶段 C & E：Harness 优先的模型接入、反幻觉与回放评测（5 天）

> 由于你主要使用 Harness 且无多余 API，本阶段将**原 C（评测）与 E（Harness/Provider）合并设计**。

#### C1. MCP 新增 Harness 审图闭环工具（核心兼容性能力）
文件：`src/mcp/server.ts`、`src/analyzer/semanticAudit.ts`
1. **`ohmwatch_get_review_context({ projectPath })`**：
   - 受 `assertInsideTrustedRoots` 保护；
   - 执行只读扫描 + Layer 1/1.5 确定性检查；
   - 返回精简的器件、引脚、网络列表、匹配的规格书摘要以及 `alreadyDetectedByLayer1`（直接复用 `buildSemanticPrompt` 的结构化负载）。
2. **`ohmwatch_submit_findings({ projectPath, findings, modelMeta? })`**：
   - 接收 Harness 内宿主模型分析后提交的 JSON `findings`；
   - 调用加固后的 `verifyAndNormalizeSemanticFindings`：
     - 校验每个 `designator`、`pin`、`net` 必须真实存在于快照中（禁止型号冒充位号）；
     - 限制单次最多 20 条、字段 ≤500 字符、designators ≤10 个；
     - 自动去重与 Layer 1/1.5 重叠的项；
     - **严重度封顶 `medium`**，标记 `origin: 'model-grounded'`；
   - 返回过滤统计（`accepted`、`hallucinationDropped`、`duplicateDropped`）及可保存的 `harness-submission.json` 路径。

#### C2. 评测与 Harness 回放（`src/bench/runner.ts`）
1. **最大一对一匹配**：用 Kuhn 算法（~20 行）替换贪心，按 `(expId, findingIdx)` 稳定排序。
2. **结构化真值**：`GroundTruthExpectation` 增加 `pins?: string[]`，收窄过宽关键词（删掉 `"电容"`、`"bat"` 等泛词），改动原因记入 `docs/v0.6.1/ground-truth-migration.md`。
3. **报告原始计数**：每个案例输出 `matched / expected`、丢弃数、重复数，去掉无统计意义的百分比平均或仅作辅助。
4. **双轨记录**：
   - **API 轨道（可选）**：仅当 `transportMode === 'real'` 且 `baseUrl` 的 host 命中官方域名白名单（如 `api.deepseek.com`、`dashscope.aliyuncs.com`）时，才计入 `apiVerifiedVendors`。
   - **Harness 回放轨道（主力）**：新增 `node src/index.ts bench --from-harness <dir>`，读取各 Harness 跑三案例保存的 `harness-submission.json`，用同一套反幻觉校验与 Kuhn 匹配打分，输出独立榜单，明确标注 **`harness-reported`（宿主自报模型身份，非传输层验真）**。

#### C3. 保留的 API 路径最小加固（`src/llm/provider.ts`）
- 错误分类 `LlmError`（`AUTH / RATE_LIMIT / TIMEOUT / NETWORK / INVALID_RESPONSE / UPSTREAM`，**不用 enum**）；
- 仅对暂态错误重试最多 2 次（指数退避 + jitter），不静默换模型；
- Gemini Key 改放 `x-goog-api-key` 请求头；`baseUrl` 仅允许 `https:`（`127.0.0.1/localhost` 例外）；错误日志屏蔽 `apiKey`；`--ai` 运行前 stderr 提示上传范围。

**commit**：`feat(mcp,bench): harness review tools, maximum 1-to-1 matching, and provider hardening`

---

### 阶段 D：电气规则与规格书出处完善（2 天）

1. `discreteRails.toleranceRatio`（[rules.ts:77](file:///E:/antigravity/ohmwatch/src/analyzer/rules.ts#L77)）：支持从规格书 profile 读取，未指定时默认 `0.05` 并在 `evidence` 中注明为默认假设。
2. `parseSupplyRange`（[rules.ts:91](file:///E:/antigravity/ohmwatch/src/analyzer/rules.ts#L91)）：不再把 `maxOnly` 隐式转成 `min: 0`，对 `maxOnly` 返回 `null` 并标 `@deprecated`。
3. `specs.ts`：为内置 5 个 profile 补充 `source: { document, revision, url }` 字段；单值 `maxOnly` 的 evidence 注明"按最大额定值解读"。
4. 补充边界测试：电容 `12V/5V→7V`、`12V/-12V→24V`、离散档位中间值、单值规格、LED 计算公式边界、I2C 上下界冲突。

**commit**：`fix(rules): explicit tolerance provenance and remove implicit 0..max inference`

---

### 阶段 F：类型检查、CI 与真实 EDA / Harness 实测（1–2 周）

1. **依赖与类型检查**：
   - `npm i -D typescript@~5.8 @types/node@22` 并提交 `package-lock.json`；README 改称"**零运行时依赖**"。
   - `tsconfig.json` 开启 `"erasableSyntaxOnly": true` 和 `"verbatimModuleSyntax": true`，新增 `npm run typecheck`。
   - 抽取 `src/version.ts`（避免测试 import `index.ts` 触发 `main()`），加版本一致性单测。
2. **GitHub CI**：`.github/workflows/ci.yml`，矩阵 `ubuntu-latest / windows-latest × Node 22.18 / 24`，运行 `npm ci → npm run typecheck → npm test`。
3. **真实 EDA 闭环实测（Windows 本机）**：
   - 跑通 `case1`、`case2`、`case3` 的 `scan → plan → approve → apply → verify`；
   - 验证 Case 1（CC + EP + LED）、Case 2（位号 + I2C 若提供总线参数或标 `NO_SAFE_OPERATION`）、Case 3（PCB 推挤 + 连通性复验）；
   - 将脱敏后的 `plan.json`、`apply.json`、`verify.json` 与 `sourceHash` 存入 `evidence/<sha>/`。
4. **Harness 多宿主实测**：
   - 用你常用的 2–3 个 Harness（如 Claude Code、Codex、Antigravity）挂载本仓库 MCP Server，对 Case 1–3 调用 `ohmwatch_get_review_context` 与 `ohmwatch_submit_findings`，保存回放产物并跑 `bench --from-harness`。

**commit**：`test: add typecheck, CI matrix, and real EDA/Harness verification evidence`

---

### 阶段 G：文档同步、演示与发布（2–3 天）

1. **README 如实标注**：
   - 功能矩阵分档：`Verified（附证据路径）` / `Implemented-unverified` / `Suggestion-only` / `Requires LCEDA Pro`；
   - 明确写清安全模型与威胁边界（TTY+手输 hash 防误操作与非交互调用，不防同账户任意 shell）、PCB 未同步限制、Harness 自报模型说明；
   - 删除"100% 字节级零改动"等绝对化措辞，改为"每次扫描/修复前后均执行源目录 SHA-256 校验"。
2. **同步 `SKILL.md` 与 `CHANGELOG.md`**：移除 `fix` 旧命令，写入 `plan / approve / apply / verify` 与 MCP 新工具说明。
3. **版本号与发布门**：阻断条件清零后，将 `package.json` 与 `src/version.ts` 升至 `0.6.1`，运行 `npm run typecheck && npm test`，经你确认后再打 tag 与 push。
4. **150 秒实机演示**：真实 `.eprj3` → 只读扫描 → Harness 通过 MCP 提交审图结果（含拦截一条故意伪造的幻觉数据）→ 生成修复计划 → 尝试直接 `apply` 被拒 → 人工在终端输入 hash 批准 → 隔离副本修复 6 类中的典型项 → 独立复验（源 SHA-256 不变、连通性正常）。

---

## 5. 发布阻断条件（修订版）

以下任一项未清零则不发布：
1. 任何路径下源工程 SHA-256 摘要改变；
2. MCP 能在无人工批准时写工程；批准可重放或可并发消费；
3. LED 破线误删无关导线，或 PCB 推挤导致网络断线/新增违规却被标为通过；
4. 复验 `FAIL` 或 `INCOMPLETE` 的副本被标为"已修复"；
5. `harness-reported` 结果被伪装成 `api-verified` 厂商；
6. 证据目录含 API Key 或私有工程；
7. `TOOL_VERSION` 与 `package.json` 不一致，或 CI 离线测试/类型检查失败。

---

## 6. 交给 Harness / Codex / Claude Code 的提示词模板

**全局指令（每阶段都附上）**
> 你正在 OhmWatch 仓库实施 V0.6.1，基线 SHA `457b9b0`（当前版本 0.6.0）。先读 `docs/v0.6.1/优化实施计划.md` 的 §1、§2.2、§2.4 及当前阶段章节。**仓库已有 `workspace.ts`、`inPlace/outProjectDir` 拒绝、`runner` 独立匹配与 `specs.ts` 电压分类，禁止新建重复模块，只在现有文件上扩展。** Node 原生运行 TS：禁止 `enum`、`namespace`、构造函数参数属性，类型导入用 `import type`，相对导入带 `.ts`。先写失败测试再实现；禁止删测试、放宽断言、用 skip 代替依赖注入。无真实 EDA 时明确标 BLOCKED。每阶段结束输出：变更文件、测试明细（命令+退出码）、未运行项、风险、建议 commit message。不擅自 commit/push，不替用户执行 `approve`。

**单阶段调用示例**：`按全局指令，只执行《优化实施计划》§4 的阶段 A。`
