# Contributing to OhmWatch

Thank you for helping make open-source hardware reviews safer, more verifiable, and free of false-positive noise!

---

## Welcomed Community Contributions

We warmly welcome community participation across all of the following areas:

1. **Bug Reports**: Report false positives, false negatives, EasyEDA Pro CLI compatibility issues, or crashes via our [Bug Report template](.github/ISSUE_TEMPLATE/bug_report.yml).
2. **Feature Requests**: Propose new deterministic rules, IC datasheet profiles, board presets, or UX improvements via our [Feature Request template](.github/ISSUE_TEMPLATE/feature_request.yml).
3. **Technical Discussions**: Share hardware failure modes, schematic review edge cases, and DFM best practices in GitHub Issues or Discussions.
4. **Documentation Improvements**: Improve guides, examples, bilingual READMEs, and technical explanations.
5. **Test Case Contributions**: Contribute anonymized regression tests in `tests/` or external open-source benchmark metadata (`manifest.json` + `ground-truth.json` only — **never commit third-party copyrighted `.eprj3`/`.epro2`/PDF files**).
6. **Code Pull Requests**:
   - **Verified IC Datasheet Profiles** (`src/datasheet/builtinProfiles.ts`) anchored to official manufacturer PDFs (`sectionRef`).
   - **Deterministic Electrical / DFM Rules** (`src/analyzer/`) with unit tests covering both positive detection and false-positive prevention.
   - **Bug Fixes & Tooling Polish** preserving all core safety invariants.

---

## Licensing & Contributor License Agreement (CLA) Rules

Starting from **`v0.7.0`**, OhmWatch is dual-licensed under **GNU AGPL-3.0-only** (Community Edition) and an optional **Commercial License** (see [`LICENSE`](LICENSE), [`COMMERCIAL-LICENSING.md`](COMMERCIAL-LICENSING.md), and [`docs/legal/LICENSING_FAQ.md`](docs/legal/LICENSING_FAQ.md)). Releases `v0.6.1` and earlier remain under the **MIT License** and are not retroactively revoked.

> **Important Note on Commercial Use:** `AGPL-3.0-only` does **not** prohibit commercial use; enterprises may use the Community Edition commercially as long as they comply with `AGPL-3.0-only` obligations.

### When a CLA Applies vs. When It Does NOT

- **No CLA Required**:
  - Opening Issues, Bug Reports, or Feature Requests.
  - Participating in general technical discussions, Q&A, or feedback threads.
- **CLA Required (For Copyrightable Pull Requests)**:
  - Pull Requests containing code, tests, documentation, or other copyrightable works are governed by the project's **Contributor License Agreement** (currently published as a draft for legal review at [`CLA-DRAFT.md`](CLA-DRAFT.md)).
  - **Key Principles**:
    1. **You retain your copyright** — the CLA does **not** transfer or assign your copyright ownership.
    2. **Dual-licensing permission** — you grant the project maintainer (`Austin176`) a non-exclusive, worldwide, perpetual, royalty-free license to use, modify, distribute, and sublicense your contribution under both **`AGPL-3.0-only`** and **independent Commercial Licenses**.
    3. **Third-party / Employer / Academic rights** — contributors must confirm they have full authority to submit the contribution (including any employer or university IP clearance).
    4. **Merge Gate**: Code contributions without an applicable executed CLA (once the CLA is formally finalized and activated after legal review) cannot be merged into the dual-licensed repository.
  - **Current Status**: [`CLA-DRAFT.md`](CLA-DRAFT.md) is **pending legal review**. No automated CLA bot is enabled, and existing PR merge rules remain unchanged until legal sign-off.

---

## Community Governance

- **Project Maintainer**: **`Austin176`** is the maintainer and copyright holder of OhmWatch.
- **Official Releases**: Official releases, version tags, and distribution packages are reviewed, approved, and published solely by the maintainer.
- **Open Participation**: Community members are encouraged to participate in technical discussions, issue triage, testing, and Pull Requests.
- **Review & Testing Gate**: All code and documentation contributions must pass code review and automated tests (`npm test` and `npm run typecheck`); direct unreviewed merges are not permitted.
- **Editorial Discretion**: Not every feature request or Pull Request can be accepted; proposals are evaluated against OhmWatch's hardware safety, determinism, and maintainability principles.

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
npm run typecheck --prefix ui
```

### Toolchain & Lockfile Boundaries

- **Dual TypeScript versions**: The root package uses `typescript ^7.0.2` for `src/` and `tests/`, while `ui/` intentionally stays on `typescript ^5.8.0` for Vite 6 / React 19 compatibility. Because `ui/` imports shared modules from `src/`, always run **both** `npm run typecheck` and `npm run typecheck --prefix ui` before committing.
- **`@o.z/ngspice-wasm: "0.0.0"` lockfile pin**: Both `package.json` and `ui/package.json` pin `"@o.z/ngspice-wasm": "0.0.0"` (the package's published version tag). Always install via `npm ci` / `npm ci --prefix ui` against the committed lockfiles (`package-lock.json` and `ui/package-lock.json`); do **not** run blanket `npm update` without re-verifying `ui/scripts/build-simulation-worker.mjs` and `tests/simulationPreflight.test.ts`.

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
