# OhmWatch v0.7.0 Phase 1 Final Contract Check 验收报告

- **目标提交**：`63b8be3`（Phase 1 主体）+ `3b52b5e`（Round 2 + Round 3 + Final Contract Check）
- **历史基线测试结果**：`npm test` 66/66 全部通过（0 fail，0 skipped）
- **后续补齐**：在 `feat/v0.7.0-agent-core` 上补充了 Agent Runtime 行为兼容性测试（`tests/agent_provider.test.ts`）

---

## 1. 实际 `CandidateFinding` 与 `EvidenceDocumentRef` 类型

代码中 `validateSemanticCandidates(rawFindings: unknown[], snapshot)`（`src/evidence/validator.ts:127-249`）未声明独立的 `CandidateFinding` 命名接口，而是接收 `unknown[]` 并按运行时契约解析为 `VerifiedAuditFinding`（`src/evidence/schema.ts:23-27`）。其真实输入字段契约如下：

```ts
// 真实运行时输入契约（src/evidence/validator.ts:144-231）
interface CandidateFindingInput {
  title: string;                              // 必填，非空字符串
  evidence: string;                           // 必填，非空字符串
  designators: string[];                      // 必填，至少 1 个非空字符串
  nets?: string[];                            // 可选，非空字符串数组
  ruleId?: string;                            // 可选，默认 'AI-SEMANTIC-CHECK'
  category?: 'electrical' | 'protocol' | 'derating' | 'dfm';
  severity?: 'critical' | 'high' | 'medium' | 'low';
  suggestion?: string;                        // 可选，有兜底默认文案
  document?: {                                // 对应 EvidenceDocumentRef（src/evidence/schema.ts:3-9）
    partNumber: string;                       // 必填，非空字符串
    section: string;                          // 必填，非空字符串（非 sectionRef）
    revision?: string;                        // 可选
    url?: string;                             // 可选
    parameter?: string;                       // 可选
  };
}
```

---

## 2. `document` 字段契约核实结论

- **外部/候选输入侧**（`src/evidence/schema.ts:3-9` 与 `src/evidence/validator.ts:91-112`）：字段名为 **`document.partNumber`** 与 **`document.section`**（可选 `revision`、`url`、`parameter`）。
- **内部受控规格书注册表侧**（`src/datasheet/specs.ts` 的 `PinDatasheetRule.sectionRef`）：存储字段名为 `sectionRef`。
- **内部比对逻辑**（`src/evidence/validator.ts:105-107`）：`r.sectionRef.toLowerCase() === section.toLowerCase()`。
- **核查结论**：`src/agent/toolRegistry.ts` 中 `validate_findings` 的 `document` Schema（`partNumber` + `section` 必填，可选 `revision`/`url`/`parameter`，`additionalProperties: false`）与 `validateSemanticCandidates` / `verifyControlledDocumentRef` 100% 一致，不存在字段失配。

---

## 3. L4 受控规格书证据验证结果

测试用例：`Phase 1 Final Contract Check: real controlled datasheet ref achieves L4 with anchors.document, fabricated section stays L3, REVIEW_REQUIRED preserved`（`tests/agent_tool_registry.test.ts`）

| 场景 | 输入 `document` | 工具返回 `ok` | `validationLevel` | `evidenceStatus` | `severity` | `anchors[0].document` |
| --- | --- | --- | --- | --- | --- | --- |
| 受控注册表真实引用 | `partNumber: 'STM32F103C8T6'`, `section: 'ST AN2586 §4.1 Boot Configuration (BOOT0)'`, `revision`/`url`/`parameter` | `true` | **`L4`** | `REVIEW_REQUIRED` | `medium`（受策略封顶） | 完整保留全部 5 个字段 |
| 虚构不存在章节 | `partNumber: 'STM32F103C8T6'`, `section: '§99.9 Fabricated Non-Existent Section'` | `true` | **`L3`**（未获 L4） | `REVIEW_REQUIRED` | `medium` | `undefined` |
