# Review LCEDA boards on pull requests

Copy `ohmwatch.yml` to `.github/workflows/ohmwatch.yml` and
`ohmwatch-gate.mts` to `.github/ohmwatch-gate.mts` on the trusted base branch
before requiring the **review** check. Protect both paths with mandatory owner
review. Use GitHub-hosted runners, read-only permissions and no secrets.
The workflow itself can change in a PR, so enforce it through repository rules
when contributors can edit workflows.

The template checks out OhmWatch at the full commit in `ref` (offline support
postdates the v1.1.0 tag). Review that pin before updating it. Checkout and
Node setup require network access. The scanner uses `--offline --json` and
needs no EDA session, npm install or API key.

The merge-base diff selects added, renamed or modified `.epro2` and `.eprj3`
files. Only ordinary Git blobs are staged in fresh temporary directories.
Keep each unpacked project in its own directory. Its manifest needs the
recursive `.esch2` and `.epcb2` files. For each added, edited or deleted sidecar,
the gate walks up from its Git path in HEAD, even when the directory vanished.
The nearest directory with a manifest must have exactly one. Missing or
ambiguous owners block review. Renames check both paths. Each project is
scanned once, excluding sidecars owned by nested projects. Git LFS pointers,
symlinks and missing evidence may block review.
The gate limits each blob and combined sidecars to 64 MiB and each scan to 120 s.

The Job Summary counts rule rows by PASS, FAIL, RISK, UNKNOWN and N/A
(NOT_APPLICABLE), separately showing execution states NOT_RUN and UNSUPPORTED.
Stage labels show execution when incomplete. Missing layers remain unverified.
Offline scans skip native DRC and format validation and provide no sign-off.
Scanners supporting structured errors expose `error.code` on JSON stdout
(exit 1). The gate prints only the code, with a generic fallback for older
pins or malformed output. Update the trusted scanner pin to enable these codes.

Gate decisions include findings, rules, engineering checks and stages. FAIL, execution errors and
invalid reports block the job. RISK and UNKNOWN request manual review without
blocking. Zero findings do not certify fabrication readiness. To check an
existing UTF-8 JSON report locally, run
`node .github/ohmwatch-gate.mts --report report.json` with Node 24.
