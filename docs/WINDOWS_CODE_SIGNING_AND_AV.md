# Windows Code Signing & Antivirus False-Positive Guide

This document explains why unsigned Windows builds trigger Defender/SmartScreen/360/Huorong alerts, what engineering fixes are already applied in this repository, and how to enable free or commercial Authenticode signing for official releases.

## 1. Engineering Heuristic Fixes Already Applied

1. **Removed `rundll32.exe` external URL opener**: `ui/server/requestGuard.ts` now uses `explorer.exe` directly for allowlisted `https://github.com/...` URLs instead of invoking the LOLBin `rundll32.exe url.dll,FileProtocolHandler`.
2. **Removed single-line minified server bundle**: `ui/scripts/prepare-desktop-bundle.mjs` builds `ohmwatch-server.mjs` with `minify: false` so bundled backend code is inspectable rather than looking like an obfuscated JS dropper.
3. **Completed Windows PE / MSI metadata**: `ui/src-tauri/tauri.conf.json` now includes `publisher`, `copyright`, `category`, `shortDescription`, `longDescription`, SHA-256 digest algorithm, and RFC3161 timestamping configuration.
4. **Switched default installer from NSIS to WiX MSI**: NSIS self-extracting stubs frequently receive higher heuristic false positives when unsigned. Default builds now produce **MSI + Portable ZIP** (NSIS remains opt-in via `--bundles nsis` / `--include-nsis`).
5. **Honest signature inspection**: `scripts/export-release-artifacts.mjs` queries `Get-AuthenticodeSignature` and records the real `signed` status in `release-manifest.json` and `AV_SUBMISSION_CHECKLIST.md`.

## 2. Why SmartScreen / AV May Still Warn on Unsigned Builds

Even with clean heuristics, Windows SmartScreen, Microsoft Defender, 360, and Huorong flag **unknown, unsigned** executables that spawn a bundled `node.exe` process. Eliminating warnings on arbitrary third-party PCs requires **Authenticode code signing** (plus false-positive whitelisting when a new release hash first ships).

## 3. Enable Automatic Signing in GitHub Actions

`.github/workflows/release-windows.yml` supports three signing backends automatically:

### Option A (Recommended for AGPL-3.0 OSS): SignPath Foundation (Free)
1. Apply at https://signpath.org/ (OhmWatch qualifies as an open-source AGPL-3.0 repository on GitHub).
2. Configure a signing policy in SignPath tied to `Austin176/ohmwatch` and `.github/workflows/release-windows.yml`.
3. Add these GitHub Actions Secrets:
   - `SIGNPATH_API_TOKEN`
   - `SIGNPATH_ORGANIZATION_ID`
   - `SIGNPATH_PROJECT_SLUG`
   - `SIGNPATH_SIGNING_POLICY_SLUG`

### Option B: Microsoft Azure Trusted Signing
Add these GitHub Actions Secrets:
- `AZURE_TENANT_ID`
- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_ENDPOINT`
- `AZURE_SIGNING_ACCOUNT`
- `AZURE_CERT_PROFILE`

### Option C: OV / EV `.pfx` Certificate (CI or Local)
- In GitHub Actions, set `WINDOWS_CERT_BASE64` and `WINDOWS_CERT_PASSWORD`.
- Locally, run:
  ```powershell
  $env:OHMWATCH_SIGN_PFX = 'C:\path\to\cert.pfx'
  $env:OHMWATCH_SIGN_PASSWORD = '<password>'
  npm run release:export
  ```

## 4. Official Whitelist / False-Positive Submission Portals

Every run of `npm run release:export` generates `AV_SUBMISSION_CHECKLIST.md` with the exact SHA-256 hashes for submission:

- **Microsoft Defender / SmartScreen**: https://www.microsoft.com/en-us/wdsi/filesubmission
- **360安全卫士 / 软件安全中心**: https://open.soft.360.cn/
- **火绒安全误报反馈**: https://www.huorong.cn/ (`support@huorong.cn`)
- **腾讯电脑管家误报申诉**: https://guanjia.qq.com/online_server/complain_url.html
- **VirusTotal Scan**: https://www.virustotal.com/gui/home/upload

## In-app Windows update policy

The workbench resolves the selected version and its assets again from the official GitHub stable Release. Both MSI and Portable downloads require a matching SHA-256 entry in that release's `SHA256SUMS.txt`. For MSI, Windows must also report a valid embedded Authenticode signature from an approved signing certificate. The installer launch checks the download receipt, digest and signer again.

Set the repository Actions variable `OHMWATCH_UPDATE_SIGNER_SHA256` to the approved signers' certificate SHA-256 fingerprints (hex, comma-separated). Each fingerprint is the SHA-256 digest of a DER-encoded signing certificate. The desktop build embeds the approved list. For certificate rotation, ship the new fingerprint to clients before using the new certificate to sign future updates.

With no approved signer configured, the official Releases page remains available in the update dialog for manual installation of community packages. The same page remains available when the installed workbench cannot validate a release's signer.
