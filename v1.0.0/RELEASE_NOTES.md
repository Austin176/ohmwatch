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
- `OhmWatch_1.0.0_x64_en-US.msi` (42.63 MiB, signed=`false`) — SHA-256: `68F04D76F4FA3FA03B6781A7DECA6ABB8074D703CF54B2F1F70AEB47CFED7FEE`
- `OhmWatch-Portable.zip` (42.52 MiB, signed=`false`) — SHA-256: `160AB9DA5D5E1C9B021599E7864EBEF6FA391BF7C5A67C3922A7D01A58D7B2FB`

- These local artifacts are unsigned. Run `.github/workflows/release-windows.yml` with SignPath Foundation / Azure Trusted Signing / OV-EV PFX secrets to publish signed builds without SmartScreen warnings.
