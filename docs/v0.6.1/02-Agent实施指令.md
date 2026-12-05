# Codex / Claude Code 分阶段执行指令

## 全局指令（每阶段都附上）
你是 OhmWatch 仓库的实施工程师。阅读 docs/v0.6.1/01-开发规格书.md 和验收矩阵（若放在别处由用户提供路径）。以实际 Git SHA 和代码为准，不盲目创建重复模块。当前阶段只改必要文件；不重写历史、不删除用户文件、不把密钥提交、不执行原地修复、不将未运行测试记为通过。不使用任意 shell 作为 Agent 工具。先写能失败的回归测试，再实现，再运行全部现有测试；保留实际命令、退出码、结果。禁止通过删除测试、放宽断言或跳过负测来制造通过。对现有 API 变更给迁移说明。没有真实 EDA/API 时明确 BLOCKED，不能伪造。每阶段结束输出：基线 SHA、变更文件、实现说明、测试明细、失败/未运行项、风险、下一阶段依赖、建议 commit message。只在用户授权后 commit/push；不替用户审批。以下阶段逐个执行，不一次性吞掉全部任务。

## 阶段0：基线
执行规格书第1节，列出项目真实树、所有写入口、现有测试与 CLI 参数，记录 Node/EDA 版本、三个案例与 ground-truth 结构。报告已发现缺陷对应行号和 SHA，确认规格书与代码差异。此阶段不改业务代码；输出 evidence/baseline/，不能公开密钥或专有工程。验收：可定位每个 P0，测试状态真实。

## A：安全封堵
按规格书第3节实现。首先使旧 MCP/CLI fix 无法写入；新增 pathGuard/workspace/integrity，禁止调用者指定目标与覆盖；验证真实路径、链接、工程摘要、隔离目录。对所有写入口审计并加负测，使用临时 sentinel。运行 npm test。禁止在本阶段恢复无审批写入口。验收矩阵 A 项全部通过；真实 OS 隔离未满足要明确限制。建议提交 fix(security): isolate project writes and disable unsafe fix entrypoints。

## B：审批闭环
按第4节实现统一 use cases、计划结构、canonical hash、审批持久化/原子消费、可信人工渠道、状态机、仅 assign_designator 操作、独立复验。MCP 不提供 approve；若不能建立可信权限隔离则保持 MCP 只读。禁止恢复其他五类自动修复。新增 CLI/MCP 合同测试、并发和故障注入。真实 EDA 尚不可用则复验集成标 BLOCKED。建议提交 feat(workflow): add approved isolated repair and verification。

## C：可信评测与证据
先复现空模型在 runner.ts 被 combined 污染的缺陷；修正语义真值、独立结果匹配、去重、一对一匹配与零分母；验证器对组件、引脚、网络、连接、规格书及严重度执行策略；添加恶意/空响应、模型重复、无效 JSON 测试；真实模型与 mock 指标分开。不要修改 ground truth 来隐藏失败，保留迁移原因。建议提交 fix(audit): validate evidence and separate semantic benchmark metrics。

## D：电气规则
按第6节实现显式电压规格、Type-C 角色、I2C 电压域与条件计算、电容压差、LED/EP/热模型限定。缺信息输出 REVIEW_REQUIRED；不启用额外写入。每种规则有合法/非法/未知/边界样例；补充 specs 来源并保留原始参数。建议提交 fix(rules): model electrical constraints explicitly。

## E：Provider 与 Agent
按第7节实现 typed provider contract、能力声明、超时/取消/错误、一个真实适配器、有限步 Agent 与可恢复审批暂停。Provider conformance 使用 fake transport；真实 API 需用户授权，单独记录结果，禁止隐式 fallback。所有工具调用共享 Application 层。若没有 key 不宣称验证完成。建议提交 feat(agent): bounded tool orchestration and provider contract。

## F：集成和 CI
按第8节增加 Node 22/24 的 Linux/Windows 离线 CI 与真实 EDA 手动集成说明。执行三个案例、原始摘要、真实复验、幂等、失败回滚；Benchmark 对所有实际支持厂商同一 SHA/样例/配置测试，完整保存脱敏记录。不能通过的项目维持 FAIL/BLOCKED。建议提交 test: add reproducible integration and benchmark evidence。

## G：发布
按第9、10节逐条审查，更新 README、SKILL、docs、版本和演示材料；只有阻断项清零才建议发布/tag。输出最终验收矩阵、实际已支持功能及限制、复现命令与证据路径、尚未满足的赛事要求。不得自行发布或 push。建议提交 docs: document verified v0.6.1 capabilities and release evidence。
