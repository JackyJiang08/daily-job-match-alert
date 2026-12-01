<div align="center">

# Daily Job Match Alert

Every evening it finds new internship and new-grad postings, scores them
against your resumes with the Claude or ChatGPT plan you already have, and
drafts cover letters, all on your Mac.

[![CI](https://github.com/JackyJiang08/daily-job-match-alert/actions/workflows/ci.yml/badge.svg)](https://github.com/JackyJiang08/daily-job-match-alert/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)
![macOS](https://img.shields.io/badge/macOS-launchd-000000?logo=apple&logoColor=white)

</div>

## How It Works

```mermaid
flowchart LR
  A["Collect<br/>public job lists"] --> B["Filter<br/>US, level, date"]
  B --> C["Score<br/>your subscription CLI"]
  C --> D["Report<br/>hub and Desktop"]
  D --> E["CoverLetter<br/>one-page PDF"]
  E --> F["Message<br/>recruiter notes"]
```

## Requirements

- macOS (the nightly run and the hub use launchd)
- Node.js 20 or later
- Claude Code or the Codex CLI, at least one installed and signed in
- poppler for `pdftotext`: `brew install poppler`

## Quick Start

```bash
git clone https://github.com/JackyJiang08/daily-job-match-alert.git \
  && cd daily-job-match-alert
npm ci
npm run setup   # then answer Y to install the nightly run and the hub
```

`npm run setup` asks about you, your roles, your resumes and sample letters,
then writes `config.json` and your letter material. At the end it offers to
install the nightly run and to keep the hub running in the background; say
no and it prints the commands instead. It never overwrites a file and ends
with a checklist. `npm run doctor` checks the rest. The built-in lists are
mostly tech, data and product roles; for marketing, finance or sales, setup
shows how to add web search.

## Make It Yours

| What     | Where to change it                                  |
| -------- | --------------------------------------------------- |
| Resumes  | Hub → Resumes (one PDF per track)                   |
| Roles    | Hub → Settings → Pipeline → Role Scope              |
| Schedule | `zsh scripts/install-launchd.sh <hour> <minute>`    |

## What You Get

- A shortlist each evening, one card per match, scored per resume.
- A local hub to filter, read the full description, and browse past days.
- One-click cover letters as one-page PDFs, written from your playbook.
- Recruiter notes and follow-ups ready to paste.
- A self-contained HTML file and an XLSX on your Desktop.

## Privacy

- Runs on the Claude Code or Codex CLI you are signed in to; no API keys.
  Settings → Engine Mode → ChatGPT Only moves every task to Codex.
- Resumes, letters, reports and state stay on your Mac, outside Git.
- Never applies, never sends a message, never logs in to a job site.

## Docs

- [Pipeline](docs/pipeline.md): what one run does, and how it recovers
- [Sources](docs/sources.md): where postings come from, the roles they cover
- [Hub](docs/hub.md): the pages, the report view, the first-run steps
- [Cover Letters](docs/cover-letters.md): drafting, rules, storage
- [Message to Recruiters](docs/outreach.md): the people panel
- [Configuration](docs/configuration.md): every key, engines, commands
- [Troubleshooting](docs/troubleshooting.md): `npm run doctor`, fixes
