# ReproKit

ReproKit turns a repository, GitHub pull request, GitHub issue, or local Git checkout into a reproducible Daytona sandbox.

It creates an isolated Daytona environment, clones the target, checks out the requested PR or branch, installs dependencies, runs your repro command, collects diagnostics, and writes Markdown and JSON reports.

## Why It Exists

Developers waste time turning "it fails in CI" or "this PR looks risky" into a real environment they can inspect. ReproKit makes that environment disposable, shareable, and safe to hand to humans or AI agents.

## Setup

```bash
npm install
export DAYTONA_API_KEY=your_daytona_api_key
```

For private GitHub repositories, also set:

```bash
export GITHUB_TOKEN=ghp_your_token_here
```

## Usage

During development:

```bash
npm run dev -- run https://github.com/org/repo/pull/123
npm run dev -- run https://github.com/org/repo --cmd "npm test"
npm run dev -- run . --cmd "pnpm test" --snapshot
```

After building:

```bash
npm run build
node dist/cli.js run https://github.com/org/repo --cmd "npm test"
```

## Options

- `--cmd "<command>"` runs a specific command after install. Repeat it to run multiple commands.
- `--install "<command>"` overrides dependency installation.
- `--no-install` skips dependency installation.
- `--timeout <seconds>` sets a per-command timeout.
- `--image <image>` uses a custom Daytona base image.
- `--daytona-target <id>` chooses a Daytona target or region.
- `--api-url <url>` points at a custom Daytona API URL.
- `--snapshot` creates a Daytona snapshot after the repro run.
- `--delete` deletes the sandbox after the report is written.
- `--json` prints the final report JSON.
- `--report-dir <path>` changes where reports are written.

## Output

ReproKit writes reports to `reprokit-reports/` by default:

- A Markdown report for humans.
- A JSON report for agents, scripts, or follow-up automation.

Reports include clone/install/run steps, exit codes, command output, runtime versions, Git status, diff stats, and a lightweight failure diagnosis with suggested next commands.

## Safety Notes

By default, ReproKit keeps the Daytona sandbox available for inspection, with auto-stop after 30 minutes and auto-delete after 24 hours. Add `--delete` when you want one-shot cleanup.

Secrets from `DAYTONA_API_KEY` and `GITHUB_TOKEN` are redacted from command output and reports.
