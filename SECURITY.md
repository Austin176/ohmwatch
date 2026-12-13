# Security Policy

OhmWatch is designed with a **Safety-First** hardware engineering posture: it inspects untrusted third-party schematics/PCBs, optionally interacts with external LLM endpoints, and supports strictly gated Tier-1 schematic edits.

---

## Supported Versions

| Version / Branch | Supported | Notes |
|---|:---:|---|
| `v1.0.x` (`main`) | Yes | Current stable release with SCH/PCB/Gerber/SYNC audit & desktop workbench |
| `v0.6.1` | Yes | Hardened read-only + controlled `plan → approve → apply → verify` architecture |
| `<= v0.6.0` | No | Legacy unapproved `fix` path removed in `v0.6.1`; please upgrade |

---

## Security & Threat Model Scope

### In Scope (Actively Defended)

- **Untrusted Project Inputs:** Path traversal, symlink / Windows junction escape, oversized `.epro`/`.epro2` archives (`> 32 MiB`), and prompt injection embedded in component names, net names, or project datasheets.
- **Unapproved Writes & Source Mutation:** Any code path that modifies a user's source `.eprj3`/`.epro2` in-place, bypasses real-TTY human approval, replays an approval token, or exposes `approve`/`apply` through MCP.
- **LLM Output & Network Boundaries:** Fabricated evidence bypassing `Evidence Validator`, SSRF or unexpected outbound traffic bypassing `ControlledLLMGateway`, or API key leakage into logs, reports, prompts, or packaged artifacts.
- **State Directory Hardening:** Unauthorized approval tampering or weak permissions on OhmWatch workflow state and HMAC signing material.

### Out of Scope (Explicit Threat Model Boundary)

- Callers that already possess arbitrary code execution inside the same Node.js process (e.g., monkey-patching `process.*` or internal module prototypes).
- Local OS administrators or users who already hold direct filesystem permissions to modify local state directories and HMAC keys.
- Upstream OS, Node.js runtime, or EasyEDA Pro desktop application vulnerabilities outside OhmWatch's CLI invocation boundary.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities in public GitHub Issues.**

1. Use **GitHub Private Vulnerability Reporting** (`Security` tab → `Report a vulnerability` on [Austin176/ohmwatch](https://github.com/Austin176/ohmwatch/security)) if enabled.
2. If private advisories are not yet enabled, open a minimal contact issue titled `[Security Contact Request]` without disclosing exploit details, and the maintainer will arrange a private channel.

When reporting, please include:
- Affected version / commit hash and OS (`Windows` / `Linux` / `macOS`).
- Clear reproduction steps or a minimal proof-of-concept input.
- Which threat-model invariant is violated (e.g., `PathGuard` escape, approval replay, SSRF, secret leak).

We aim to acknowledge reports within **72 hours** and coordinate disclosure once a fix and regression test are verified.

---

## Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

For team roles, GitHub-hosted build provenance, artifact scope, and privacy guarantees, see [CODE_SIGNING_POLICY.md](./CODE_SIGNING_POLICY.md).
