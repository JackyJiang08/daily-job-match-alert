# Verification

The maintainer's sign-off checklist for a release: what to run, what each step must show, and which
steps touch a real configuration. Record the date and commit next to each item when it passes.

## Automated (Safe Anywhere)

These run on fixtures and temporary folders only. They never call a subscription CLI, a search
API or a job site, never write to the Desktop or the real `state/`, and never touch launchd.

- [ ] **A fresh clone installs, audits clean and tests green**

  ```bash
  git clone https://github.com/JackyJiang08/daily-job-match-alert.git verify-clone
  cd verify-clone
  npm ci
  npm audit
  npm test
  ```

  Expected: `npm audit` reports 0 vulnerabilities and `npm test` reports 0 failures.
  `tests/first-run.test.mjs` already covers a clone in a temporary folder end to end: the setup
  wizard with scripted answers and a stand-in installer, then the clone's hub on every page.

- [ ] **The demo writes the HTML and the xlsx with one score column per track**

  ```bash
  npm run demo
  ```

  Expected: `tests/fixtures/demo-output/2026-08-27/` holds
  `Daily Job Match Alert - 2026-08-27.html` and `Daily Job Match Alert - 2026-08-27.xlsx`.
  The `Matches` sheet has nine fixed headers plus one `<Track> Score` column per enabled track, in
  this order: Company, Title, Location, Role Type, Posted At, Freshness, the track scores,
  Recommended Resume, Gaps / Verify, Posting Link. The demo config has three tracks, so the
  sheet has 12 headers. Posting Link is a clickable hyperlink. Run Summary lists the enabled
  tracks by label, `Scoring model: local_only`, and the warning count, which matches the lines
  in `warnings.txt` (the file is absent when there are none). A fresh demo has no warnings. The
  demo writes only under `tests/fixtures/` (its state, its output and, through `backup.directory`,
  its backups in `demo-output/backups`), never under your home folder; `tests/demo-home.test.mjs`
  checks that with a temporary HOME.

- [ ] **The demo HTML reads correctly in a browser**

  Open the demo HTML. Expected: one top row (the date and job count, then search, sort, Track,
  Role Type and the Filters popover) that stays at the top while scrolling; each card shows
  `company · title` with one score line per track (the highest marked) and the score ring,
  `location · role type · Posted …`, Gaps / Verify, the folded description with its copy icon, and
  Open Posting. Run Details at the bottom is collapsed and lists the tracks, the scoring model and
  the status. Switching macOS to dark mode restyles the page without a reload.

- [ ] **Track layouts are covered by tests**

  `tests/resume-tracks.test.mjs` runs the pipeline with several tracks, one track, a disabled
  track (never read, never shown), the legacy `resumes: { data, ai }` layout (migrated in memory
  with a notice) and an all-disabled list (fatal before any report). `tests/config.test.mjs`
  covers the normalization rules.

- [ ] **The chaos suite passes every scenario**

  ```bash
  npm run chaos
  ```

  Expected: `16 passed, 0 failed` for baseline, offline, llm-down, bad-input, xlsx-recovery,
  ats-500, network-drop, review-cap, fable-weekly-limit, fable-unnamed-limit, account-limit,
  signed-out, backlog-priority, prescreen-unavailable, state-corrupt and people-search-down. Each
  scenario runs on a temporary config, state and output folder and still leaves a dated folder
  with its HTML. `npm run chaos -- --keep` keeps the generated reports for inspection.

## Owner Only (Real Configuration)

These read the real `config.json`, write to the real Desktop folder, or change launchd, so only the
owner of the installation runs them.

- [ ] **`npm run doctor` shows no required failure**

  Every line is ✓, or a ✗ that is not required (a missing optional CLI, a list season, role
  coverage) and that the owner has read.

- [ ] **A manual run produces the nightly files**

  ```bash
  npm run run
  ```

  Expected: the configured output folder holds the HTML and the xlsx for today's run date; Run
  Details and the xlsx Run Summary name the model the configured engine actually used; there is
  no `MODEL MISMATCH` warning and no `XLSX-FAILED.txt`.

- [ ] **The nightly schedule and the hub run from launchd**

  ```bash
  zsh scripts/install-launchd.sh 18 0
  zsh scripts/install-hub-launchd.sh
  npm run hub:restart
  ```

  The next day, `state/logs/daily-YYYY-MM-DD.log` contains `launchd trigger: scheduled`,
  `state/state.json` has a fresh `lastSuccessfulRun`, and the hub's sidebar shows the run under
  Last Run.
