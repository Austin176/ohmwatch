# Third-Party Notices

OhmWatch (`v0.7.0+`) is dual-licensed under **GNU AGPL-3.0-only** and an optional **Commercial License**.  
Third-party components, development dependencies, and external tools referenced or used during development remain subject to their own respective licenses and copyrights, and are **not** relicensed under OhmWatch's commercial license.

---

## 1. Runtime Dependencies & Embedded Open-Source Assets

OhmWatch's core engine runs directly on **Node.js `>= 22.18.0`** using native TypeScript execution and has **zero third-party runtime npm dependencies**.

The desktop UI (`ui/`) embeds the following open-source static asset:

| Component | Source | License | Location | AGPL-3.0-only Compatibility | Retain Notice Required |
|---|---|---|---|---|---|
| `easyeda/easyeda-viewer` | `https://github.com/easyeda/easyeda-viewer` | `Apache-2.0` | `ui/viewer/easyeda-viewer.html` | Compatible | Yes (Apache-2.0 license and copyright notice retained) |

---

## 2. Development Dependencies (`package.json` / `package-lock.json`)

| Package | Version | License | Usage Location | AGPL-3.0-only Compatibility | Retain Notice Required |
|---|---:|---|---|---|---|
| `typescript` | `7.0.2` | `Apache-2.0` | `devDependencies` (`npm run typecheck`, static type checking only; not bundled at runtime) | Compatible | Yes (Apache-2.0 notice if redistributed) |
| `@typescript/typescript-*` (platform binaries) | `7.0.2` | `Apache-2.0` | Transitive dependency of `typescript` (`devDependencies`) | Compatible | Yes (if redistributed) |
| `@types/node` | `26.6.11` | `MIT` | `devDependencies` (Node.js TypeScript type definitions) | Compatible | Yes (MIT copyright notice if redistributed) |
| `undici-types` | `8.9.0` | `MIT` | Transitive dependency of `@types/node` (`devDependencies`) | Compatible | Yes (MIT copyright notice if redistributed) |

---

## 3. External System Tools (Not Bundled or Distributed)

OhmWatch interacts with the following external tools installed separately in the user's environment:

| Tool | Relationship | License / Ownership | Notes |
|---|---|---|---|
| **Node.js** (`>= 22.18.0`) | Host runtime environment | MIT / OpenJS Foundation | Installed by user; not bundled in repository |
| **EasyEDA Pro / 嘉立创 EDA 专业版 CLI (`lceda-pro`)** | External process invoked via CLI (`src/cli/lceda.ts`) | Proprietary (JLCPCB / EasyEDA) | Invoked out-of-process only; no proprietary binaries or libraries are included in this repository |

---

## 4. Third-Party Open-Source Benchmark References

- `benchmarks/external/` contains **only** OhmWatch-authored metadata (`manifest.json`, `ground-truth.json`, and benchmark reports) pointing to third-party open-source hardware repositories on GitHub.
- Source schematic/PCB files under `benchmarks/external/*/source/` are **excluded via `.gitignore`**, are not distributed with OhmWatch, and remain the copyrighted work of their respective hardware authors under their original licenses.
