# Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## Scope

This policy applies to official Windows x64 binary releases built from the public repository [Austin176/ohmwatch](https://github.com/Austin176/ohmwatch):

- `OhmWatch_<version>_x64_en-US.msi` (WiX MSI installer)
- `OhmWatch.exe` (desktop executable distributed inside `OhmWatch-Portable.zip`)

## Team Roles and Governance

- **Committers and Reviewers**: Repository maintainers with write access on GitHub who review pull requests and maintain the codebase.
- **Approvers**: Designated project maintainers authorized to approve release-signing requests in SignPath.
- **Multi-Factor Authentication (MFA)**: Mandatory for all committers, reviewers, and approvers on both GitHub and SignPath.

## Build and Provenance Policy

1. All signed Windows artifacts are built exclusively on **GitHub-hosted runners** (`windows-latest`) via [`.github/workflows/release-windows.yml`](./.github/workflows/release-windows.yml).
2. Releases are triggered only from version tags (`v*`) or explicit manual dispatches on `main`.
3. Every build runs release metadata verification, TypeScript type-checking (`core` + `ui`), and the full offline automated test suite before packaging or signing.
4. SHA-256 checksums (`SHA256SUMS.txt`) and verified Authenticode signature metadata (`release-manifest.json`) are published alongside each release.

## Privacy Policy

OhmWatch is designed as an **offline-first local hardware design review tool**:

- It collects **no telemetry, analytics, or crash reports** and does not transmit user schematics, PCBs, or Gerber files to any OhmWatch-operated server.
- Outbound network requests occur **only** when a user explicitly configures an external LLM API endpoint, runs datasheet lookup, or clicks an external link (such as manufacturer PDFs or GitHub).
- The software contains no malware, adware, backdoors, or potentially unwanted programs (PUPs).

## Security Vulnerabilities

See [`SECURITY.md`](./SECURITY.md) for reporting security issues and our threat-model boundaries.
