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
recursive `.esch2` and `.epcb2` files. Edits to those files alone do not trigger
a scan. Git LFS pointers, symlinks and missing evidence may block review.
The gate limits each blob and combined sidecars to 64 MiB and each scan to 120 s.

Read the Markdown Job Summary for each board. FAIL, execution errors and
invalid reports block the job. RISK and UNKNOWN request manual review without
blocking. Zero findings do not certify fabrication readiness. To check an
existing UTF-8 JSON report locally, run
`node .github/ohmwatch-gate.mts --report report.json` with Node 24.
