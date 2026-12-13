# OhmWatch Release Artifacts

This orphan branch stores pre-built release binaries separately from the \main\ source tree so source clones stay lightweight.

## v1.0.0 (Windows x64)

| File | Type | Size | SHA-256 |
|---|---|---:|---|
| [\OhmWatch-Setup.exe\](v1.0.0/windows-x64/OhmWatch-Setup.exe) | NSIS Installer | 28.68 MiB | \AA0FFC780727AC4DAFE9F94A865137FECC6D7006AC0EDB46C274F94CD380525E\ |
| [\OhmWatch_1.0.0_x64_en-US.msi\](v1.0.0/windows-x64/OhmWatch_1.0.0_x64_en-US.msi) | MSI Installer | 41.70 MiB | \C997C81578BA4E666150D42D1E34401B6DFBA1575F8EDC19C7433E50818016B9\ |
| [\OhmWatch-Portable.zip\](v1.0.0/windows-x64/OhmWatch-Portable.zip) | Portable Archive | 41.59 MiB | \C282DC7089D9F1D0D59CD95C3DC84AD58B32BB7580508C2C644BBEC8A81BAC0F\ |

- Release Notes: [\1.0.0/RELEASE_NOTES.md\](v1.0.0/RELEASE_NOTES.md)
- Checksums: [\1.0.0/windows-x64/SHA256SUMS.txt\](v1.0.0/windows-x64/SHA256SUMS.txt)
- Manifest: [\1.0.0/windows-x64/release-manifest.json\](v1.0.0/windows-x64/release-manifest.json)

### Verify SHA-256 on Windows PowerShell

\\\powershell
Get-FileHash .\OhmWatch-Setup.exe -Algorithm SHA256
\\\

Source code & documentation live on the [\main\ branch](https://github.com/Austin176/ohmwatch/tree/main).