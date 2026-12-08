# Contributing to OhmWatch

Thank you for helping make open-source hardware reviews safer, more verifiable, and free of false-positive noise!

---

## High-Impact Ways to Contribute

1. **Add Verified IC Datasheet Profiles (`src/datasheet/builtinProfiles.ts`)**
   - Every electrical limit, pin rule, and thermal parameter **must** be anchored to an official manufacturer PDF datasheet with exact section citations (`sectionRef`).
   - Never rely on LLM memory for pin names, capacitance limits, or voltage ratings.
2. **Submit External Open-Source Benchmark Boards (`benchmarks/external/`)**
   - Real third-party open-source boards (with public errata, v1→v2 hardware bug fixes, or clean baselines) are our most valuable quality signal.
   - Only commit `manifest.json` (repo URL, commit hash, license, SHA-256) and `ground-truth.json` — **never commit third-party copyrighted `.eprj3`/`.epro2` files or PDFs**.
3. **Report & Fix False Positives**
   - If OhmWatch flags a valid circuit pattern, open a [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) with the rule ID, anonymized net/component snippet, and why the circuit is valid.
4. **Strengthen Deterministic Electrical / DFM Rules (`src/analyzer/`)**
   - New rules must include unit tests in `tests/` and must not regress existing fixtures or external benchmark precision.

---

## Development Setup

OhmWatch runs directly on **Node.js `>= 22.18.0`** using native TypeScript execution (zero runtime `npm install` dependencies required).

```bash
git clone https://github.com/Austin176/ohmwatch.git
cd ohmwatch

# 1. Check local Node.js and EasyEDA Pro CLI (lceda-pro) status
npm run doctor

# 2. Run the full offline test suite (no EasyEDA installation needed)
npm test

# 3. Run TypeScript static type checking (requires devDependencies if installed)
npm run typecheck
```

---

## Non-Negotiable Architecture & Safety Rules

Before opening a Pull Request, make sure your changes preserve every core invariant:

1. **Zero Source Mutation:** `scan` and `agent` must remain strictly read-only on user projects (`PathGuard` + isolated temp stage + SHA-256 unchanged). Never re-enable `--in-place`.
2. **Human Approval Gate:** Any schematic modification must stay inside the controlled `plan → real-TTY approve → isolated apply → verify` workflow. Never expose `approve`, `apply`, or `shell` in MCP tools or add `-y` auto-approval flags.
3. **Deterministic First, AI Guarded:** Bare LLM schematic review remains OFF by default. Any LLM output must pass through `ControlledLLMGateway` and the independent `Evidence Validator`.
4. **No Unverified Claims:** Keep `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, and `docs/BENCHMARK.md` strictly factual. Mark unmeasured metrics as `Pending`.
5. **No Secrets or Machine-Specific Artifacts:** Never commit API keys, `.env`, `.ohmwatch.models.json`, local temp directories, or machine-local absolute paths.
6. **File Size Discipline:** Keep source modules focused (avoid growing a single file past ~1,500 lines; split cleanly by responsibility).

---

## Pull Request Workflow

1. Fork the repository and create a feature branch from `main` (e.g., `feat/datasheet-can-transceivers` or `fix/fp-crystal-esr`).
2. Add or update unit tests covering both positive detection and false-positive prevention.
3. Run `npm test` (and `npm run test:integration` if you changed `lceda-pro` collector or Tier-1 fixer logic).
4. Open a PR using our [Pull Request Template](.github/PULL_REQUEST_TEMPLATE.md) and include test counts and real verification output.

---

## Code of Conduct

All contributors and maintainers agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
