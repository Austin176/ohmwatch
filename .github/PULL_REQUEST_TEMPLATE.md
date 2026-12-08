## Summary / 变更摘要

- Problem solved or target milestone / 解决的问题或目标阶段:
- Key modules changed / 主要修改模块:
- Hardware value (how this catches more real bugs or reduces false positives) / 工程价值说明:

## Testing & Verification / 测试与验证

- [ ] `npm test` passes (record pass count and duration / 记录通过数与耗时)
- [ ] `npm run typecheck` passes with 0 errors
- [ ] If touching `lceda-pro` collector, `.epro2` import, or Tier-1 fixer logic, ran real EDA verification (`npm run test:integration` or `scan:case1~3`) and attached evidence

## Safety & Accuracy Checklist / 安全与合规自查

- [ ] No real API keys, `.env`, `.ohmwatch.models.json`, secrets, or third-party copyrighted `.eprj3`/`.epro2`/PDF files included
- [ ] No machine-specific absolute paths or large temporary build/cache artifacts
- [ ] Preserves zero-mutation read-only boundary (`PathGuard` + SHA-256 unchanged) and human-approved Tier-1 loop (`plan -> approve -> apply -> verify`)
- [ ] Does not expose `approve`, `apply`, or `shell` in MCP tools and keeps bare LLM review OFF by default
- [ ] Documentation (`README.md`, `README.zh-CN.md`, `CHANGELOG.md`, `docs/BENCHMARK.md`) reflects only verified behavior with zero fabricated metrics
