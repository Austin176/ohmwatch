# OhmWatch

**English** · [简体中文](README.zh-CN.md) · [Published releases](https://github.com/Austin176/ohmwatch/releases) · [Example project](showcase/stm32f103-minidev/STM32F103_MiniDev_Rev1.epro2)

**Find the questions worth taking back to your schematic before you order a board.** OhmWatch reviews EasyEDA Pro projects and Gerber files offline. Pick a finding to see the components, nets and design evidence behind it. Then decide whether to change the design, supply missing data or plan a measurement. Basic scans need no AI account.

> This guide covers **OhmWatch v1.3.1**. The examples and screenshots were prepared during release testing. Check [GitHub Releases](https://github.com/Austin176/ohmwatch/releases) for available downloads and version numbers. The EDA extension has a separate marketplace release process.

![A BOOT0 finding for U1 alongside the schematic connections and the highlighted PCB component](docs/assets/v1.3.1-cross-probe-dark.png)

*The MiniDev Rev1 finding points to BOOT0 on pin 44 of U1. The PCB highlight locates U1, while the status bar shows U1.1 (+3V3) selected. Check the pin number and net before probing a pad.*

## Review your first board

1. **Choose your inputs.** Open the MiniDev tutorial board in the desktop app or drop in an `.epro2` or `.eprj3` project. A standalone Gerber ZIP works for manufacturing checks. To compare design and manufacturing data, use files exported from the same revision.
2. **Follow one finding.** Start with blockers, then check where evidence is missing. Note the reference designator, pin, net and reason. Follow the location link when one is available.
3. **Compare revisions.** Keep the original, edit a copy and scan again. Check that both runs used comparable inputs and coverage. Omitting a Gerber file can lower the finding count, too.

| What you see | What to check first | What remains uncertain |
|---|---|---|
| A chip uses `VCC` and the voltage reads `UNKNOWN` | Trace the rail to its regulator or connector. Compare the configured output with the chip’s recommended operating range. | A net name alone cannot tell you whether the rail is 3.3 V or 5 V. |
| A trace changes layers and the report flags a possible open | Inspect the via, pads and copper on both layers. Compare the drill file and run the editor’s DRC. | Segments with the same net name can still be physically disconnected. Missing layer, drill or geometry data needs further review. |

### Read the fabrication summary

`BLOCKED` means a blocker remains. `NEEDS_VERIFICATION` means evidence is outstanding. `FAB_READY_CANDIDATE` means the board can move to human review. Include the fabricator’s process limits, native design checks and test results in your decision.

![Fabrication review showing blockers, assembly checks and staged bring-up tasks](docs/assets/v1.3.1-fab-ready-sheet-dark.png)

*This example remains BLOCKED. Check the footprint, ratings and availability of each proposed substitute.*

![Light theme comparing fixed findings with new or regressed findings across Rev1 and Rev2](docs/assets/v1.3.1-revision-diff-light.png)

*This comparison shows 2 fixed and 7 new or regressed findings. Gerber still reads FAIL. Where a component or net has a location link, follow it to investigate the change.*

## Work alongside your editor

### EasyEDA Pro extension

Open a test copy before scanning in the extension. A full check may cause the host to save the project. Use the guided review to locate available component, pin or net targets. For deeper inspection, start and pair the desktop app and open the same project on both sides. Scan again after switching projects before exporting a report.

![Light and dark views of the extension with review results and navigation controls](docs/assets/v1.3.1-plugin-copilot-dual.png)

*The production-channel panel is shown with a simulated host and a Rev1 snapshot. The desktop button is visible. Capturing this image did not exercise a live editor jump.*

The extension rechecks the active project before export and handoff. Desktop and MCP paths can also check a scan-session proof, project identifier or board digest when available. For projects with identical names, confirm the directory and revision as well.

### A narrow window for repeat scans

Place the desktop window alongside your editor. Live Watch periodically checks for file changes and can rerun the offline scan after a save.

<img src="docs/assets/v1.3.1-halfscreen-sidekick-dark.png" width="420" alt="A 640 × 860 window with eight findings visible and Live Watch enabled" />

*The capture shows the toggle and eight findings. No project file was changed during capture.*

### Share a review

Export a **single-file HTML report** for one scan. Review project names, nets and component details before sharing. The image below shows a separate **four-file interactive demo**. Keep its files together and open `index.html`.

![Interactive demo home page with examples of different review workflows](docs/assets/v1.3.1-showroom-zero-install.png)

## Ask AI to review the evidence

**Without an API key**, generate a diagnostic brief. Inspect it first, then copy only the portions you can share into your assistant. Cloud services receive the content you send. For confidential work, you can stay with offline checks.

> Trace U1’s VCC rail back to its source. Separate what the schematic shows from what you need me to supply. Include components, pins and supporting evidence. If the output voltage is unknown, tell me which sheet or parameter is missing. Leave the project unchanged.

**With an MCP client**, install the source dependencies below, run `node src/index.ts mcp --print-config` and add the printed configuration to your client. Connect and run `ohmwatch_doctor`. OhmWatch v1.3.1 exposes 25 tools, including these common choices.

| Task | Tools |
|---|---|
| Scan and inspect a subcircuit | `ohmwatch_scan`, `ohmwatch_query_circuit` |
| Find missing chip data and examine AI suggestions | `ohmwatch_datasheet_gaps`, `ohmwatch_verify_candidates` |
| Prepare a diagnostic brief and summarize blockers | `ohmwatch_build_diagnostic_brief`, `ohmwatch_fab_readiness_summary` |
| Compare revisions and focus the paired desktop app | `ohmwatch_diff_revisions`, `ohmwatch_focus_desktop_target` |

MCP supports review and change planning. Approval and application of edits stay in the local CLI. See the [assistant guide](SKILL.md).

## Run from source

Use Node.js 22.18 or later in the root of the matching source checkout. Initial dependency installation usually requires network access. Check the environment, then run an offline scan of the included example.

```sh
npm ci
npm ci --prefix ui
npm run doctor
node src/index.ts scan --offline --project examples/case1-555-charger --json
```

**Start the workbench.** From the repository root, build the web interface before the first launch and after changes to the UI source. Once the build succeeds, start the local server and open the URL it prints.

```sh
npm run build --prefix ui
npm run ui
```

If the server starts but the home page returns 404, check that the build created `ui/dist/index.html`. If it is missing, stop the server, rebuild the interface and start the server again.

**Review your own board.** In another terminal at the repository root, substitute your own project paths and choose fresh output filenames for the local DC preflight, report export and revision comparison.

```sh
node src/index.ts scan --offline --sim-preflight --project ./my_board.epro2 --out-md review.md --out-html review.html
node src/index.ts diff --base ./rev1.epro2 --head ./rev2.epro2 --offline --out-md changes.md
```

## Coverage and validation

| Stage | Active checks | Example evidence |
|---|---:|---|
| Schematic | 87 | Supply ranges, voltage domains, feedback dividers, pin connections |
| PCB | 27 | Layer transitions, footprints, pads, vias, component positions |
| Gerber | 10 | Copper layers, annular rings, mask, silkscreen, drills |
| Cross-file consistency | 5 | Components, nets, outline, layer count, drill locations |

Which of the 129 checks run depends on the inputs and applicability. Of **224 built-in IC family profiles**, 133 passed source metadata and hash-format checks. The other 91 lack a hash. This review did not download and compare every manufacturer PDF again. Confirm the exact part, package and datasheet revision before relying on an operating limit.

- **Regression runs.** Two runs at development baseline `429fb22d` each passed 1,832 tests. Two passes over a fixed set of 21 boards reproduced 519 findings with no crashes. This measures repeatability. The findings were not individually adjudicated again.
- **UI and host checks.** The screenshots show the web interface. During development, a separate hidden-host test on a Rev1 copy passed eight selection checks across both channels for C2.2 and U1.1. The scan read 27 components and zero nets, leaving full connectivity unverified.
- **Network observations on the development baseline.** Starting with fresh state, the monitored page and service processes made no observed external requests over 16.5 seconds at idle and another 1.6 seconds after opening model settings. Manual update checks, model catalog refreshes and online AI requests can use the network.

Local SPICE preflight covers only the models that can be constructed from the inputs. Complete the applicable ERC, DRC, fabrication checks and physical validation before ordering or powering a board.

<details>
<summary>Historical streaming model tests · 26 December 2026</summary>

The fixtures were capacitor v2 and MiniDev Rev1. Direct used Alibaba Cloud DashScope. Relay used an HTTPS intermediary. Model names identify the requests. Valid responses count structurally valid returns. Independent matches cover just four targets on this board, LED1, U1, U2 and U3.

| Route | Requested Model | Protocol | Reasoning | Capacitor | Board · Valid / Requests | Independent Matches |
|---|---|---|---|---|---|---|
| Relay | `claude-opus-5-5` | Anthropic Messages SSE | budget 2048 | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `claude-fable-5-1` | Anthropic Messages SSE | budget 2048 | UNKNOWN | UNKNOWN 3/3 | — |
| Relay | `gemini-4-neon` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **4/4** · LED1, U1, U2, U3 |
| Relay | `gemini-4-carbon` | Gemini GenerateContent SSE | medium | PASS | UNKNOWN 0/1 | — |
| Relay | `gemini-4-helium` | Gemini GenerateContent SSE | medium | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `gpt-6.3-astra` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **2/4** · LED1, U1 |
| Relay | `gpt-6.2-sol` | OpenAI Responses SSE | medium | PASS | PASS 3/3 | **1/4** · U1 |
| Relay | `deepseek-v4.1-flash-1214` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Relay | `minimax-m4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **2/4** · U1, U2 |
| Relay | `glm-5.4` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **3/4** · LED1, U1, U2 |
| Direct (DashScope) | `glm-5.4` | OpenAI Chat SSE | default | UNKNOWN | UNKNOWN — | — |
| Relay | `grok-4.6` | OpenAI Chat SSE | default | PASS | PASS 3/3 | **1/4** · LED1 |
| Relay | `kimi-k3.2-flash` | OpenAI Chat SSE | default | PASS | PASS 2/2 | **2/4** · LED1, U2 |
| Direct (DashScope) | `qwen4-max` | OpenAI Chat SSE | thinking_budget 2048 | PASS | UNKNOWN 3/3 | — |

Fable returned a different model identifier and was left unscored. Direct GLM failed schema validation on the capacitor task. Carbon timed out on the board. Qwen returned three valid structures without completing the board review. These results apply only to the tested fixtures and routes. See [protocol and test settings](docs/MODEL_COMPATIBILITY.md#native-streaming-retest).

</details>

## Documentation and license

[Engineering rules](docs/ENGINEERING.md) · [Hardware rules](docs/HARDWARE_DESIGN.md) · [Interface checks](docs/INTERFACE_RULES.md) · [PR check template](templates/lceda-pr/README.md) · [Contributing](CONTRIBUTING.md) · [Security reports](SECURITY.md)

The community edition uses [AGPL-3.0-only](LICENSE). See [commercial licensing](COMMERCIAL-LICENSING.md), [third-party notices](THIRD_PARTY_NOTICES.md) and the [licensing FAQ](docs/legal/LICENSING_FAQ.md).
