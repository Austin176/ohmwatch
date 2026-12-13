# OhmWatch v1.0.0 Release Notes

- **Version**: `v1.0.0`
- **License**: `AGPL-3.0-only`
- **Platform**: Windows x64

## Highlights
- Three-stage hardware engineering review (**SCH -> PCB -> Gerber/CAM**) plus cross-stage **SYNC** (`SCH<->PCB`, `PCB<->GBR`).
- Deterministic rules first with explicit `PASS / FAIL / UNKNOWN` separation; negative-polarity Gerber layers (`%LPC*%`) and incomplete inputs stay `UNKNOWN` rather than falsely passing.
- Controlled isolated fix & re-scan verification loop (original project files remain SHA-256 unchanged).
- Bundled desktop backend (`ohmwatch-server.mjs` + embedded Node runtime) with CLI and 9-tool MCP stdio server.

## Windows x64 Artifacts (`windows-x64/`)
- `OhmWatch-Setup.exe` (28.68 MiB) — SHA-256: `AA0FFC780727AC4DAFE9F94A865137FECC6D7006AC0EDB46C274F94CD380525E`
- `OhmWatch_1.0.0_x64_en-US.msi` (41.70 MiB) — SHA-256: `C997C81578BA4E666150D42D1E34401B6DFBA1575F8EDC19C7433E50818016B9`
- `OhmWatch-Portable.zip` (41.59 MiB) — SHA-256: `C282DC7089D9F1D0D59CD95C3DC84AD58B32BB7580508C2C644BBEC8A81BAC0F`

## Notes
- These installers are unsigned local release builds; Windows SmartScreen may display a prompt on first launch.
