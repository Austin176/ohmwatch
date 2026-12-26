# OhmWatch v1.0.0 多厂商大模型兼容性实测报告 / Multi-Vendor Model Compatibility Verification

> **参赛话题**：`#嘉立创EDA AI生态热身赛`（AI Agent 赛道）  
> **统一作品版本**：`OhmWatch v1.0.0`  
> **统一测试样例集**：`llm smoke` 连通性探针 + 3 套仓库内置 `.eprj3` 真实工程（`examples/case1-555-charger`、`examples/case2-mcu-board`、`examples/case3-buck-power`）  
> **计分口径**：严格遵守赛事规则——仅统计在**同一作品版本**与**同一组测试样例**上**实测通过**的厂商，同一厂商只计一次；未实测厂商明确标注 `Pending`，绝不伪造记录。

---

## 1. 已验证厂商总表（Verified Vendors）

| 序号 | 模型厂商 | 实测模型名称 / 版本 | 接入协议与通道 | `llm smoke` | `case1` | `case2` | `case3` | 状态 | 实测日期与原始证据 |
|:---:|---|---|---|:---:|:---:|:---:|:---:|:---:|---|
| 1 | **阿里云百炼（Alibaba Cloud DashScope）** | `qwen-plus`（`openai-compatible:qwen` · `phase4.3.1.1-gateway-v3`） | OpenAI 兼容 HTTPS（`dashscope.aliyuncs.com/compatible-mode/v1`） | PASS (`1.58s`) | PASS (`20.35s`) | PASS (`25.93s`) | PASS (`12.17s`) | **VERIFIED (1/1)** | 2026-12-14 · [`evidence/model-verification/alibaba-qwen/`](../evidence/model-verification/alibaba-qwen/) |
| — | DeepSeek | `deepseek-flash` (`DeepSeek-V4.1-Flash-1017`) | OpenAI 兼容 HTTPS（`api.deepseek.com/v1`） | Pending | Pending | Pending | Pending | 待补测（需 `DEEPSEEK_API_KEY`） | — |
| — | OpenAI | `gpt-4o-mini` / `gpt-4.1-mini` | OpenAI 兼容 HTTPS（`api.openai.com/v1`） | Pending | Pending | Pending | Pending | 待补测（需 `OPENAI_API_KEY`） | — |
| — | 智谱 AI（Zhipu GLM） | `glm-4-plus` | OpenAI 兼容 HTTPS（`open.bigmodel.cn/api/paas/v4`） | Pending | Pending | Pending | Pending | 待补测（需 `ZHIPU_API_KEY`） | — |
| — | 月之暗面（Moonshot Kimi） | `kimi-k2-0711-preview` | OpenAI 兼容 HTTPS（`api.moonshot.cn/v1`） | Pending | Pending | Pending | Pending | 待补测（需 `MOONSHOT_API_KEY`） | — |
| — | 其他 OpenAI 兼容厂商（火山豆包 / 硅基流动 / OpenRouter / MiniMax / Groq / xAI / Mistral 等） | 自定义 `OHMWATCH_LLM_MODEL` | 显式白名单 `OHMWATCH_LLM_ENDPOINT` + `OHMWATCH_LLM_TRUSTED_HOSTS` | Pending | Pending | Pending | Pending | 可按下方命令追加实测 | — |

---

## 2. 统一测试集与预期结果（Standard Test Suite & Expected Results）

所有厂商均须在 `OhmWatch v1.0.0` 下通过以下 4 项验证（源工程全程经 `PathGuard` 隔离副本采集，SHA-256 零改动）：

| 测试项 | 复现命令 | 预期通过标准 |
|---|---|---|
| **0. 网关连通性探针** | `node src/index.ts llm smoke --enable-ai-review --json` | 退出码 `0`；返回 `executed: true`、`payload.status: "OK"`、`finishReason: "stop"`、非空 `responseHash` 且 `untrustedInputInjectionDetected: false` |
| **1. `case1-555-charger`** | `node src/index.ts llm review --project examples/case1-555-charger --enable-ai-review --out <out.json>` | 确定性层检出 **7 项**（`1C / 5H / 1M`），LLM 通道成功执行并经 `Evidence Validator` 校验，所有保留项均标记 `L3/REVIEW_REQUIRED` 且锚定真实器件/引脚 |
| **2. `case2-mcu-board`** | `node src/index.ts llm review --project examples/case2-mcu-board --enable-ai-review --out <out.json>` | 确定性层检出 **7 项**（`2C / 2H / 3M`），LLM 通道成功执行，`Evidence Validator` 自动拦截幻觉位号与确定性重复项，仅保留经网表核验的 `L3/REVIEW_REQUIRED` 语义补充 |
| **3. `case3-buck-power`** | `node src/index.ts llm review --project examples/case3-buck-power --enable-ai-review --out <out.json>` | 确定性层检出 **5 项**（`2C / 1H / 1M / 1L`，含 6 项 PCB DRC），LLM 通道成功执行并经 `Evidence Validator` 去重与锚定校验 |

---

## 3. 已验证厂商实测明细

### 厂商 #1：阿里云百炼（Alibaba Cloud DashScope）— `qwen-plus`

- **实测环境**：Windows 11 x64 · Node.js `v26.14.0` · `lceda-pro` V4.1.128 · `OhmWatch v1.0.0`
- **复现命令（PowerShell）**：
  ```powershell
  $env:DASHSCOPE_API_KEY = "YOUR_DASHSCOPE_API_KEY"
  $env:OHMWATCH_LLM_PROVIDER = "qwen"
  $env:OHMWATCH_LLM_MODEL = "qwen-plus"

  node src/index.ts llm smoke --enable-ai-review --json
  node src/index.ts llm review --project examples/case1-555-charger --enable-ai-review
  node src/index.ts llm review --project examples/case2-mcu-board --enable-ai-review
  node src/index.ts llm review --project examples/case3-buck-power --enable-ai-review
  ```

- **实测结果明细（2026-12-14）**：

| 测试项 | 确定性基线 | 模型耗时 | Token (`in/out`) | Evidence Validator 核验结果 | 保留的高价值语义发现（`L3/REVIEW_REQUIRED`） | 原始证据 |
|---|:---:|---:|:---:|---|---|---|
| `llm smoke` | — | `1,576 ms` | `406 / 46` | `status=OK`, `finishReason=stop`, `responseHash=6444a0ad...` | 网关连通性与受控 JSON Schema 校验通过 | [`llm-smoke.json`](../evidence/model-verification/alibaba-qwen/llm-smoke.json) |
| `case1-555-charger` | `7` (`1C/5H/1M`) | `20,348 ms` | `2,524 / 694` | `raw=3`, `accepted=3`, `droppedHallucination=0`, `droppedDuplicate=0` | `NE555 TRIG/THRES/DISCH` 悬空、`TP4056 BAT(#5)` 未接、`USBC1 VBUS` 缺过压/TVS 防护 | [`case1-555-charger-llm-review.json`](../evidence/model-verification/alibaba-qwen/case1-555-charger-llm-review.json) |
| `case2-mcu-board` | `7` (`2C/2H/3M`) | `25,925 ms` | `2,877 / 873` | `raw=3`, `accepted=1`, **`droppedHallucination=1`**, **`droppedDuplicate=1`** | `U1(STM32) VDDA(#9)` 缺少就近 `100nF` 退耦电容（同时自动拦截 1 条幻觉与 1 条重复告警） | [`case2-mcu-board-llm-review.json`](../evidence/model-verification/alibaba-qwen/case2-mcu-board-llm-review.json) |
| `case3-buck-power` | `5` (`2C/1H/1M/1L`) | `12,170 ms` | `1,907 / 444` | `raw=2`, `accepted=1`, `droppedHallucination=0`, **`droppedDuplicate=1`** | `U1(AMS1117)` 输出端缺少就近高频陶瓷退耦电容（同时自动去重 1 条重复项） | [`case3-buck-power-llm-review.json`](../evidence/model-verification/alibaba-qwen/case3-buck-power-llm-review.json) |

- **异常降级边界实测**：当模型通道出现超限时（例如 30s 超时）或限流（HTTP 429）时，`OhmWatch` 安全捕获并记录降级警告，完整保留确定性规则检出的 `7 / 7 / 5` 项结果，不中断流程、不污染确定性结论。

---

## 4. 如何追加其他厂商实测

只需在环境变量中切换厂商与对应密钥（无需修改任何代码），按同一组命令执行即可追加新厂商记录：

```powershell
# 示例 A：使用内置预设厂商（deepseek / qwen / openai / moonshot / zhipu）
$env:DEEPSEEK_API_KEY = "YOUR_KEY"
$env:OHMWATCH_LLM_PROVIDER = "deepseek"
$env:OHMWATCH_LLM_MODEL = "deepseek-flash"
node src/index.ts llm smoke --enable-ai-review --json
node src/index.ts llm review --project examples/case2-mcu-board --enable-ai-review

# 示例 B：使用任意其他 OpenAI 兼容厂商（需显式配置白名单主机，防 SSRF）
$env:OHMWATCH_LLM_ENDPOINT = "https://api.siliconflow.cn/v1"
$env:OHMWATCH_LLM_TRUSTED_HOSTS = "api.siliconflow.cn"
$env:OHMWATCH_LLM_API_KEY = "YOUR_KEY"
$env:OHMWATCH_LLM_MODEL = "Pro/deepseek-ai/DeepSeek-V3"
node src/index.ts llm smoke --enable-ai-review --json
```

## Native streaming retest

### Native streaming review · 26 December 2026

We ran capacitor v2 and the public [MiniDev Rev1 schematic](../showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2) through the same controlled gateway. Direct uses Alibaba Cloud DashScope. Relay uses an operator-approved HTTPS endpoint. IDs identify requests and do not certify upstream identity. Default means no explicit reasoning level.

| Route | Requested model | Protocol | Reasoning | Capacitor | Board · valid/requests | Independent matches |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | Anthropic Messages SSE | budget 2048 | PASS | PASS 3/3 | 4/4 · LED1, U1, U2, U3 |
| Relay | `claude-fable-5-1` | Anthropic Messages SSE | budget 2048 | UNKNOWN | UNKNOWN 3/3 | — |
| Relay | `gemini-4-neon` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | 4/4 · LED1, U1, U2, U3 |
| Relay | `gemini-4-carbon` | Gemini GenerateContent SSE | medium | PASS | UNKNOWN 0/1 | — |
| Relay | `gemini-4-helium` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | 3/4 · LED1, U1, U2 |
| Relay | `gpt-6.3-astra` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | 2/4 · LED1, U1 |
| Relay | `gpt-6.2-sol` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | 1/4 · U1 |
| Relay | `deepseek-v4.1-flash-1214` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 3/4 · LED1, U1, U2 |
| Relay | `minimax-m4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 2/4 · U1, U2 |
| Relay | `glm-5.4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 3/4 · LED1, U1, U2 |
| Direct (DashScope) | `glm-5.4` | OpenAI Chat SSE | default | UNKNOWN | UNKNOWN — | — |
| Relay | `grok-4.6` | OpenAI Chat SSE | default | PASS | PASS 3/3 | 1/4 · LED1 |
| Relay | `kimi-k3.2-flash` | OpenAI Chat SSE | default | PASS | PASS 2/2 | 2/4 · LED1, U2 |
| Direct (DashScope) | `qwen4-max` | OpenAI Chat SSE | thinking_budget 2048 | PASS | UNKNOWN 3/3 | — |

**Identity exception.** The `claude-fable-5-1` request returned `claude-opus-5-5` on the capacitor and all three board calls. Fable has no attributable score. Direct GLM failed schema validation on the capacitor task and never reached the board. Carbon timed out with no HTTP 524 recorded. Qwen returned three structurally valid replies but the review remained incomplete.

Matches count grounded independent findings for LED1, U1, U2 and U3. Cross-review cannot add matches. A complete review may finish in two calls when no tools are requested and the independent round has grounded findings. Only complete, attributable reviews are scored. One board cannot establish general model quality or production readiness. `guaranteesFabricationSuccess: false`.

### Runtime and usage

Board attempts include retries. Token counts are omitted if any board call lacks usage. All 14 routes passed model discovery. The Direct GLM capacitor response ended normally at the transport layer but failed `LLM_SCHEMA_INVALID`. Its board test was not run. The Fable row describes traffic only.

| Route | Requested model | Capacitor s | Board s | Board attempts | Board tokens in / out |
|---|---|---:|---:|---:|---:|
| Relay | `claude-opus-5-5` | 10.55 | 101.63 | 3 | 55,780 / 9,316 |
| Relay | `claude-fable-5-1` | 8.43 | 136.50 | 3 | 67,513 / 9,438 |
| Relay | `gemini-4-neon` | 21.04 | 276.01 | 3 | 13,982 / 15,164 |
| Relay | `gemini-4-carbon` | 59.57 | 185.15 | 1 | — |
| Relay | `gemini-4-helium` | 19.43 | 237.34 | 4 | 14,009 / 14,478 |
| Relay | `gpt-6.3-astra` | 6.91 | 60.30 | 3 | 14,630 / 2,978 |
| Relay | `gpt-6.2-sol` | 7.30 | 103.53 | 3 | 13,216 / 4,982 |
| Relay | `deepseek-v4.1-flash-1214` | 5.04 | 216.18 | 4 | 15,288 / 26,866 |
| Relay | `minimax-m4` | 8.95 | 209.75 | 3 | 13,797 / 11,862 |
| Relay | `glm-5.4` | 38.00 | 529.93 | 3 | 12,656 / 28,200 |
| Direct (DashScope) | `glm-5.4` | 25.37 | — | — | — |
| Relay | `grok-4.6` | 22.63 | 210.39 | 3 | 13,350 / 20,550 |
| Relay | `kimi-k3.2-flash` | 5.18 | 26.41 | 2 | 7,935 / 2,536 |
| Direct (DashScope) | `qwen4-max` | 13.49 | 128.79 | 3 | 13,739 / 12,268 |

### Desktop verification

A fresh offline scan fed `POST /api/ai-review`. All four Relay requests returned HTTP 200 and `aiComplete=true`. The eleven outbound calls used SSE and returned HTTP 200. The first parallel CLI batch exited before creating review state. Its cause remains `UNKNOWN`. A single no-credential diagnostic exited normally with the expected authentication failure recorded in the audit log.

| Model | Protocol | SSE calls | Seconds | Cross-review notes |
|---|---|---:|---:|---:|
| `gemini-4-helium` | Gemini GenerateContent SSE | 3 | 167.82 | 12 |
| `claude-opus-5-5` | Anthropic Messages SSE | 2 | 85.14 | 12 |
| `gpt-6.2-sol` | OpenAI Responses SSE | 3 | 136.83 | 12 |
| `deepseek-v4.1-flash-1214` | OpenAI Chat SSE | 3 | 101.87 | 12 |

### Reproduction

Use `OHMWATCH_LLM_MODEL` and `OHMWATCH_LLM_PROVIDER`. Choose `custom` for relay Chat or `qwen` with `DASHSCOPE_API_KEY` for Direct. Native providers are `gemini`, `anthropic` and `openai-responses`. Relay requests require `OHMWATCH_LLM_API_KEY`, `OHMWATCH_LLM_ENDPOINT` and an exact `OHMWATCH_LLM_TRUSTED_HOSTS` entry. Use an HTTPS origin or `/v1` for native requests and `/v1` for relay Chat. Keep credentials out of command arguments.

- `OHMWATCH_LLM_REASONING_EFFORT` maps to Gemini `thinkingLevel`, Responses `reasoning.effort` or supported Chat `reasoning_effort`. Gemini 4 accepts low, medium and high. Neon and Helium also accept xhigh. `OHMWATCH_LLM_INCLUDE_THOUGHTS` is optional and defaults to false. Thought text never enters the result.
- `OHMWATCH_LLM_THINKING_BUDGET` sets Anthropic thinking tokens, from 1024 through 64000 and strictly below the effective output cap. This run used 2048. The review budget started at 12288 output tokens and allowed one length expansion to 16384. Chat used the existing model policy, including DashScope Qwen's 2048 thinking budget.
- CLI scan also accepts `--protocol`, `--reasoning-effort`, `--thinking-budget` and `--include-thoughts`. Desktop review accepts `modelConfig.protocol`, `reasoningEffort`, `thinkingBudget` and `includeThoughts`. Unsupported combinations fail before transmission.

The configured command below incurs charges and sends projected facts from the public fixture. It permits bounded gateway retries and disables web search.

```bash
node scripts/run-vendor-matrix.mts --mock --json
node scripts/run-vendor-matrix.mts --configured --live --allow-paid --minidev --allow-external-upload --json
```
