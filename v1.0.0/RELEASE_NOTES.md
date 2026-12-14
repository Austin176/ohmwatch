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
- `OhmWatch_1.0.0_x64_en-US.msi` (42.65 MiB, signed=`false`) — SHA-256: `FB037044B3DFFC6BAFD83F68CDE87B298C11F127278327D9FDDF9CF84E35186E`
- `OhmWatch-Portable.zip` (42.55 MiB, signed=`false`) — SHA-256: `536DB4B256797208871C87E62FB43D6CFFE903C42D83262F20B4F91FE528EA61`

- These local artifacts are unsigned. Run `.github/workflows/release-windows.yml` with SignPath Foundation / Azure Trusted Signing / OV-EV PFX secrets to publish signed builds without SmartScreen warnings.
