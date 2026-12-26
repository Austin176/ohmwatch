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

## 2026-12-26 Streaming Compatibility Retest

This retest used the capacitor v2 task and the public MiniDev Rev1 schematic on the final streaming adapter after fixing three live transport/parsing issues: ignoring trailing empty `finish_reason: ""` SSE chunks that previously overwrote `"stop"`, widening the bounded SSE wire envelope to `4 MiB` (while keeping final structured payload caps at `256 KiB` / `64 KiB`), and accepting a single exact ```` ```json ```` fence wrapper. The relay API key and HTTPS origin were read in memory only with `/v1` appended in memory (catalog HTTP 200, 437 entries). Because `glm-5.4` timed out on round 1 via Relay, a separate Alibaba Cloud DashScope direct comparison (`Direct (Alibaba Cloud)`, 197 entries) was run and labeled separately. Redacted evidence is archived outside the repository under `D:\Codex\outputs\ai-flagship-retest-1226\v3-final\`.

| Route | Requested model | Capacitor v2 | Board JSON | Independent hits (of 4) | Citations | Elapsed time · tokens in / out or observed cause |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | PASS · 10.06 s | PASS 3/3 | 4/4 · LED1, U1, U2, U3 | 6/6 | 169.93 s · 21,027 / 8,284 (8 provider attempts via bounded retries) |
| Relay | `claude-fable-5-1` | PASS · 12.19 s | PASS 3/3 | 4/4 · LED1, U1, U2, U3 | 6/6 | 157.88 s · 21,237 / 8,600 (4 provider attempts) |
| Relay | `gpt-6.2-sol` | PASS · 5.10 s | PASS 3/3 | 1/4 · U1 | 3/3 | 73.58 s · 23,559 / 3,802 |
| Relay | `deepseek-v4.1-flash-1214` | FAIL (`0 TP / 1 FP`) · 4.31 s | PASS 3/3 | 3/4 · LED1, U1, U2 | 5/6 | 146.35 s · 14,762 / 27,629 (20,626 reasoning) |
| Relay | `gemini-4-helium` | PASS · 6.77 s | UNKNOWN 2/2 | — | 4/4 | 20.08 s · 8,435 / 2,994 (no tools requested in round 1; 3/4 targets in 1 round) |
| Relay | `minimax-m4` | PASS · 11.12 s | UNKNOWN 1/2 | — | 0/0 | 159.79 s · 12,851 / 7,808 (4,031 reasoning; round 2 inner JSON incomplete) |
| Relay | `gemini-4-neon` | PASS · 17.16 s | UNKNOWN 1/2 | — | 0/0 | 135.24 s · 11,043 / 13,039 (9,236 reasoning; round 2 inner JSON incomplete) |
| Relay | `gemini-4-carbon` | PASS · 43.17 s | UNKNOWN 0/1 | — | 0/0 | 180.09 s · `LLM_TIMEOUT` on round 1 |
| Relay | `glm-5.4` | PASS · 30.14 s | UNKNOWN 0/1 | — | 0/0 | 180.12 s · `LLM_TIMEOUT` on round 1 |
| Direct (Alibaba Cloud) | `glm-5.4` | PASS · 32.26 s | UNKNOWN 2/3 | — | 5/5 | 443.91 s · `LLM_TIMEOUT` on round 2 (round 1 hit LED1/U1/U2 + cross-review valid) |

All ten runs completed SSE transport with zero framing or finish-reason validation errors (`guaranteesFabricationSuccess: false`). Only complete three-call reviews (`PASS 3/3`) count toward official independent hits. Prior to the final fence/4 MiB patch, `deepseek-v4.1-flash-1214` (cap PASS 4.28 s, board `PASS 3/3` 6/6 grounded), `gemini-4-helium` (`PASS 3/3` 32.20 s), and `minimax-m4` (`PASS 3/3` 229.08 s) also passed all three rounds. The four previously verified baselines (`qwen4-max`, `gpt-6.3-astra`, `grok-4.6`, `kimi-k3.2-flash`) remain separate and unchanged.
