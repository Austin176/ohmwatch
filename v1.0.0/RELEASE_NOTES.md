# OhmWatch v1.0.0 Release Notes

- **Version**: `v1.0.0`
- **License**: `AGPL-3.0-only`
- **Platform**: Windows x64
- **Signed**: `false`

## Highlights
- Three-stage hardware engineering review (**SCH -> PCB -> Gerber/CAM**) plus cross-stage **SYNC** (`SCH<->PCB`, `PCB<->GBR`).
- Full-flow tutorial sample (`STM32F103 MiniDev Rev1 -> Rev2`) with real SCH + PCB + Gerber ZIPs, actionable fix instructions, and side-by-side comparison.
- Windows AV heuristic hygiene: removed `rundll32.exe` external opener, disabled server JS minification, added full Windows PE/MSI publisher metadata, switched default installer to WiX MSI.

## Windows x64 Artifacts (`windows-x64/`)
- `OhmWatch_1.0.0_x64_en-US.msi` (42.65 MiB, signed=`false`) — SHA-256: `CA778FC68F0CC2A37FE573A215678C09E6BEC90F088E205F0C9FA969F512530F`
- `OhmWatch-Portable.zip` (42.55 MiB, signed=`false`) — SHA-256: `4F57CD52FB3ACB4E7F271273FA256F1907011D2B4DC706BBB9503A3E989C9C3C`

- These local artifacts are unsigned. Run `.github/workflows/release-windows.yml` with SignPath Foundation / Azure Trusted Signing / OV-EV PFX secrets to publish signed builds without SmartScreen warnings.
