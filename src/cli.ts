#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { CodeLanguage, Daytona, type Sandbox } from "@daytonaio/sdk";

type PackageManager =
  | "npm-ci"
  | "npm"
  | "pnpm"
  | "yarn"
  | "bun"
  | "pip"
  | "python"
  | "none";

type TargetKind = "github-pr" | "github-issue" | "git-url" | "local-git";

interface CliOptions {
  command: "run";
  input: string;
  commands: string[];
  installCommand?: string;
  install: boolean;
  timeoutSeconds: number;
  image?: string;
  daytonaTarget?: string;
  apiUrl?: string;
  deleteSandbox: boolean;
  snapshot: boolean;
  json: boolean;
  reportDir: string;
}

interface TargetInfo {
  kind: TargetKind;
  input: string;
  cloneUrl: string;
  displayUrl: string;
  owner?: string;
  repo?: string;
  prNumber?: number;
  issueNumber?: number;
  branch?: string;
  localPath?: string;
  localDirty?: boolean;
  warnings: string[];
}

interface StepResult {
  name: string;
  command: string;
  cwd?: string;
  exitCode: number;
  output: string;
  durationMs: number;
  skipped?: boolean;
}

interface Diagnosis {
  summary: string;
  signals: string[];
  nextCommands: string[];
}

interface ReproReport {
  generatedAt: string;
  target: TargetInfo;
  sandbox: {
    id: string;
    name: string;
    target?: string;
    autoStopMinutes?: number;
    autoDeleteMinutes?: number;
    deleted: boolean;
    snapshotName?: string;
  };
  packageManager: PackageManager;
  installCommand?: string;
  userCommands: string[];
  steps: StepResult[];
  diagnosis: Diagnosis;
  failedStep?: string;
}

const DEFAULT_TIMEOUT_SECONDS = 900;
const REPORT_OUTPUT_LIMIT = 200_000;

function usage(): string {
  return `ReproKit for Daytona

Usage:
  reprokit run <github-url|git-url|local-path> [options]
  npm run dev -- run <github-url|git-url|local-path> [options]

Examples:
  npm run dev -- run https://github.com/org/repo/pull/123
  npm run dev -- run https://github.com/org/repo --cmd "npm test"
  npm run dev -- run . --cmd "pnpm test" --snapshot

Options:
  -c, --cmd <command>        Command to run after install. Repeatable.
      --install <command>    Override dependency install command.
      --no-install           Skip dependency installation.
      --timeout <seconds>    Per-command timeout. Default: ${DEFAULT_TIMEOUT_SECONDS}.
      --image <image>        Daytona base image. Default Daytona TypeScript sandbox.
      --daytona-target <id>  Daytona target/region.
      --api-url <url>        Daytona API URL.
      --snapshot             Create a Daytona snapshot after reproduction.
      --delete               Delete the sandbox after writing the report.
      --json                 Print the final report as JSON.
      --report-dir <path>    Local report directory. Default: reprokit-reports.
  -h, --help                 Show this help.

Environment:
  DAYTONA_API_KEY            Required by the Daytona SDK.
  GITHUB_TOKEN               Optional, used for private GitHub clones/fetches.
`;
}

function parseArgs(argv: string[]): CliOptions {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    process.exit(0);
  }

  const [command, input, ...rest] = argv;
  if (command !== "run" || !input) {
    throw new Error("Expected: reprokit run <github-url|git-url|local-path>");
  }

  const options: CliOptions = {
    command: "run",
    input,
    commands: [],
    install: true,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    deleteSandbox: false,
    snapshot: false,
    json: false,
    reportDir: "reprokit-reports",
  };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];

    if (arg === "--") {
      const commandTail = rest.slice(index + 1).join(" ").trim();
      if (commandTail) options.commands.push(commandTail);
      break;
    }

    switch (arg) {
      case "-c":
      case "--cmd":
        options.commands.push(readValue(rest, ++index, arg));
        break;
      case "--install":
        options.installCommand = readValue(rest, ++index, arg);
        options.install = true;
        break;
      case "--no-install":
        options.install = false;
        break;
      case "--timeout":
        options.timeoutSeconds = parsePositiveInt(readValue(rest, ++index, arg), arg);
        break;
      case "--image":
        options.image = readValue(rest, ++index, arg);
        break;
      case "--daytona-target":
        options.daytonaTarget = readValue(rest, ++index, arg);
        break;
      case "--api-url":
        options.apiUrl = readValue(rest, ++index, arg);
        break;
      case "--snapshot":
        options.snapshot = true;
        break;
      case "--delete":
        options.deleteSandbox = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--report-dir":
        options.reportDir = readValue(rest, ++index, arg);
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

function readValue(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function isLikelyGitUrl(input: string): boolean {
  return (
    /^https?:\/\//.test(input) ||
    /^git@/.test(input) ||
    /^ssh:\/\//.test(input) ||
    input.endsWith(".git")
  );
}

function parseGitHubUrl(input: string): TargetInfo | null {
  const normalized = normalizeGitRemote(input);

  try {
    const url = new URL(normalized);
    if (url.hostname !== "github.com") return null;

    const [owner, rawRepo, type, number] = url.pathname
      .split("/")
      .filter(Boolean);
    if (!owner || !rawRepo) return null;

    const repo = rawRepo.replace(/\.git$/, "");
    const base = `https://github.com/${owner}/${repo}`;
    const common = {
      input,
      cloneUrl: `${base}.git`,
      displayUrl: base,
      owner,
      repo,
      warnings: [] as string[],
    };

    if (type === "pull" && number) {
      return {
        ...common,
        kind: "github-pr",
        prNumber: Number.parseInt(number, 10),
        displayUrl: `${base}/pull/${number}`,
      };
    }

    if (type === "issues" && number) {
      return {
        ...common,
        kind: "github-issue",
        issueNumber: Number.parseInt(number, 10),
        displayUrl: `${base}/issues/${number}`,
      };
    }

    return { ...common, kind: "git-url" };
  } catch {
    return null;
  }
}

function normalizeGitRemote(remote: string): string {
  const sshMatch = remote.match(/^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/);
  if (sshMatch) {
    return `https://github.com/${sshMatch[1]}/${sshMatch[2].replace(/\.git$/, "")}.git`;
  }
  return remote;
}

function resolveTarget(input: string): TargetInfo {
  const github = parseGitHubUrl(input);
  if (github) return github;

  if (isLikelyGitUrl(input)) {
    return {
      kind: "git-url",
      input,
      cloneUrl: normalizeGitRemote(input),
      displayUrl: input,
      warnings: [],
    };
  }

  const localPath = path.resolve(input);
  if (!existsSync(localPath) || !statSync(localPath).isDirectory()) {
    throw new Error(`Target is not a URL or local directory: ${input}`);
  }

  const cloneUrl = git(localPath, ["remote", "get-url", "origin"]);
  const branch = git(localPath, ["branch", "--show-current"]) || undefined;
  const dirty = git(localPath, ["status", "--porcelain"]).length > 0;
  const githubLocal = parseGitHubUrl(cloneUrl);
  const warnings = dirty
    ? ["Local working tree has uncommitted changes; Daytona will clone the remote state only."]
    : [];

  return {
    ...(githubLocal ?? {
      kind: "local-git" as const,
      input,
      cloneUrl: normalizeGitRemote(cloneUrl),
      displayUrl: cloneUrl,
      warnings: [],
    }),
    kind: githubLocal?.kind === "github-pr" ? "github-pr" : "local-git",
    input,
    branch,
    localPath,
    localDirty: dirty,
    warnings: [...(githubLocal?.warnings ?? []), ...warnings],
  };
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error(`Could not read Git metadata from ${cwd}`);
  }
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function redactors(): string[] {
  return [process.env.GITHUB_TOKEN, process.env.DAYTONA_API_KEY].filter(
    (value): value is string => Boolean(value)
  );
}

function redact(value: string): string {
  return redactors().reduce(
    (text, secret) => text.split(secret).join("[redacted]"),
    value
  );
}

function truncateForReport(output: string): string {
  if (output.length <= REPORT_OUTPUT_LIMIT) return output;
  return `${output.slice(0, REPORT_OUTPUT_LIMIT)}\n\n[reprokit: output truncated]`;
}

function tailLines(output: string, lineCount = 24): string {
  const lines = output.trim().split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - lineCount)).join("\n");
}

async function runStep(
  sandbox: Sandbox,
  step: {
    name: string;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    timeoutSeconds: number;
  }
): Promise<StepResult> {
  const startedAt = Date.now();
  console.log(`\n> ${step.name}`);
  console.log(`  ${redact(step.command)}`);

  try {
    const response = await sandbox.process.executeCommand(
      step.command,
      step.cwd,
      step.env,
      step.timeoutSeconds
    );
    const output = truncateForReport(redact(response.result ?? ""));
    const result: StepResult = {
      name: step.name,
      command: redact(step.command),
      cwd: step.cwd,
      exitCode: response.exitCode,
      output,
      durationMs: Date.now() - startedAt,
    };

    console.log(`  exit ${response.exitCode} in ${Math.round(result.durationMs / 1000)}s`);
    const preview = tailLines(output);
    if (preview) console.log(preview);

    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`  failed: ${redact(message)}`);
    return {
      name: step.name,
      command: redact(step.command),
      cwd: step.cwd,
      exitCode: 1,
      output: redact(message),
      durationMs: Date.now() - startedAt,
    };
  }
}

function cloneCommand(target: TargetInfo): { command: string; env?: Record<string, string> } {
  const env = githubEnv();
  const authPrefix =
    target.cloneUrl.startsWith("https://github.com/") && env
      ? 'git -c http.https://github.com/.extraheader="AUTHORIZATION: bearer $GITHUB_TOKEN" clone'
      : "git clone";

  return {
    command: `rm -rf repo && ${authPrefix} ${shQuote(target.cloneUrl)} repo`,
    env,
  };
}

function githubEnv(): Record<string, string> | undefined {
  return process.env.GITHUB_TOKEN ? { GITHUB_TOKEN: process.env.GITHUB_TOKEN } : undefined;
}

function checkoutCommand(target: TargetInfo): string | null {
  if (target.kind === "github-pr" && target.prNumber) {
    return `git -c http.https://github.com/.extraheader="AUTHORIZATION: bearer $GITHUB_TOKEN" fetch origin pull/${target.prNumber}/head:reprokit-pr-${target.prNumber} && git checkout reprokit-pr-${target.prNumber}`;
  }

  if (target.branch) {
    return `git checkout ${shQuote(target.branch)}`;
  }

  return null;
}

async function detectPackageManager(
  sandbox: Sandbox,
  repoPath: string,
  timeoutSeconds: number
): Promise<PackageManager> {
  const command = [
    "if [ -f pnpm-lock.yaml ]; then echo pnpm;",
    "elif [ -f yarn.lock ]; then echo yarn;",
    "elif [ -f bun.lockb ] || [ -f bun.lock ]; then echo bun;",
    "elif [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then echo npm-ci;",
    "elif [ -f package.json ]; then echo npm;",
    "elif [ -f requirements.txt ]; then echo pip;",
    "elif [ -f pyproject.toml ]; then echo python;",
    "else echo none; fi",
  ].join(" ");

  const response = await sandbox.process.executeCommand(command, repoPath, undefined, timeoutSeconds);
  const detected = response.result.trim() as PackageManager;
  return [
    "npm-ci",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "pip",
    "python",
    "none",
  ].includes(detected)
    ? detected
    : "none";
}

function defaultInstallCommand(packageManager: PackageManager): string | null {
  switch (packageManager) {
    case "pnpm":
      return "corepack enable && pnpm install --frozen-lockfile";
    case "yarn":
      return "corepack enable && yarn install --frozen-lockfile";
    case "bun":
      return "bun install --frozen-lockfile";
    case "npm-ci":
      return "npm ci";
    case "npm":
      return "npm install";
    case "pip":
      return "python -m pip install -r requirements.txt";
    case "python":
      return "python -m pip install -e .";
    case "none":
      return null;
  }
}

async function inferDefaultCommands(
  sandbox: Sandbox,
  repoPath: string,
  packageManager: PackageManager,
  timeoutSeconds: number
): Promise<string[]> {
  if (["npm-ci", "npm", "pnpm", "yarn", "bun"].includes(packageManager)) {
    const scriptProbe =
      "node -e \"const fs=require('fs'); const p=JSON.parse(fs.readFileSync('package.json','utf8')); const s=p.scripts||{}; console.log(s.test?'test':s.build?'build':s.lint?'lint':'');\"";
    const response = await sandbox.process.executeCommand(
      scriptProbe,
      repoPath,
      undefined,
      timeoutSeconds
    );
    const script = response.result.trim();
    if (!script) return [];

    if (packageManager === "pnpm") return [`pnpm ${script}`];
    if (packageManager === "yarn") return [`yarn ${script}`];
    if (packageManager === "bun") return [`bun run ${script}`];
    return [`npm run ${script}`];
  }

  if (packageManager === "pip" || packageManager === "python") {
    return ["python -m pytest"];
  }

  return [];
}

function diagnose(steps: StepResult[]): Diagnosis {
  const failed = steps.find((step) => step.exitCode !== 0 && !step.skipped);
  if (!failed) {
    return {
      summary: "All ReproKit steps completed successfully.",
      signals: ["No failing step detected."],
      nextCommands: ["git status --short", "git log --oneline -5"],
    };
  }

  const output = failed.output;
  const signals: string[] = [`Failed step: ${failed.name}`];
  const nextCommands = new Set<string>([
    "git status --short",
    "git diff --stat",
  ]);

  const fileLineMatches = [...output.matchAll(/([\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|rb))[:(](\d+)/g)]
    .slice(0, 5)
    .map((match) => `${match[1]}:${match[2]}`);
  if (fileLineMatches.length > 0) {
    signals.push(`Likely files: ${[...new Set(fileLineMatches)].join(", ")}`);
  }

  if (/Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError/i.test(output)) {
    signals.push("Dependency or import resolution failure detected.");
    nextCommands.add("ls -la node_modules 2>/dev/null || true");
  }

  if (/command not found|not recognized as an internal/i.test(output)) {
    signals.push("Missing executable on PATH.");
    nextCommands.add("echo $PATH");
  }

  if (/EADDRINUSE|address already in use/i.test(output)) {
    signals.push("Port collision detected.");
    nextCommands.add("lsof -i -P -n | head");
  }

  if (/TypeError|ReferenceError|SyntaxError|TS\d{4}/.test(output)) {
    signals.push("Runtime, syntax, or TypeScript compiler error detected.");
  }

  if (/FAIL|failed|AssertionError|expected|Received/i.test(output)) {
    signals.push("Test assertion failure detected.");
    nextCommands.add("npm test -- --runInBand");
  }

  return {
    summary: `${failed.name} failed with exit code ${failed.exitCode}.`,
    signals,
    nextCommands: [...nextCommands],
  };
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
}

function markdownReport(report: ReproReport): string {
  const failedStep = report.failedStep ?? "none";
  const warnings = report.target.warnings.length
    ? report.target.warnings.map((warning) => `- ${warning}`).join("\n")
    : "- none";
  const steps = report.steps
    .map(
      (step) => `### ${step.name}

- Command: \`${step.command.replace(/`/g, "\\`")}\`
- Exit code: ${step.exitCode}
- Duration: ${Math.round(step.durationMs / 1000)}s

\`\`\`text
${step.output || "(no output)"}
\`\`\`
`
    )
    .join("\n");

  return `# ReproKit Report

- Generated: ${report.generatedAt}
- Target: ${report.target.displayUrl}
- Sandbox: ${report.sandbox.name} (${report.sandbox.id})
- Package manager: ${report.packageManager}
- Failed step: ${failedStep}
- Sandbox deleted: ${report.sandbox.deleted ? "yes" : "no"}
- Snapshot: ${report.sandbox.snapshotName ?? "none"}

## Warnings

${warnings}

## Diagnosis

${report.diagnosis.summary}

Signals:
${report.diagnosis.signals.map((signal) => `- ${signal}`).join("\n")}

Suggested next commands:
${report.diagnosis.nextCommands.map((command) => `- \`${command}\``).join("\n")}

## Steps

${steps}
`;
}

async function writeReports(report: ReproReport, reportDir: string): Promise<{ json: string; md: string }> {
  const directory = path.resolve(reportDir);
  await mkdir(directory, { recursive: true });
  const stamp = report.generatedAt.replace(/[:.]/g, "-");
  const name = `reprokit-${stamp}-${slug(report.target.displayUrl)}`;
  const jsonPath = path.join(directory, `${name}.json`);
  const mdPath = path.join(directory, `${name}.md`);

  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(mdPath, markdownReport(report), "utf8");

  return { json: jsonPath, md: mdPath };
}

async function collectDiagnostics(
  sandbox: Sandbox,
  repoPath: string,
  timeoutSeconds: number,
  steps: StepResult[]
): Promise<void> {
  const diagnostics = [
    ["Git status", "git status --short"],
    ["Git diff stat", "git diff --stat"],
    ["Current commit", "git rev-parse --short HEAD && git log --oneline -3"],
    ["Runtime versions", "node --version 2>/dev/null; npm --version 2>/dev/null; python --version 2>/dev/null"],
  ] as const;

  for (const [name, command] of diagnostics) {
    steps.push(
      await runStep(sandbox, {
        name,
        command,
        cwd: repoPath,
        timeoutSeconds,
      })
    );
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const target = resolveTarget(options.input);
  const daytona = new Daytona({
    apiUrl: options.apiUrl,
    target: options.daytonaTarget,
  });
  let sandbox: Sandbox | undefined;
  const steps: StepResult[] = [];
  let packageManager: PackageManager = "none";
  let installCommand: string | undefined;
  let snapshotName: string | undefined;
  let sandboxDeleted = false;

  for (const warning of target.warnings) {
    console.warn(`Warning: ${warning}`);
  }

  try {
    console.log("Creating Daytona sandbox...");
    sandbox = await daytona.create(
      {
        ...(options.image ? { image: options.image } : {}),
        language: CodeLanguage.TYPESCRIPT,
        labels: {
          tool: "reprokit",
        },
        autoStopInterval: 30,
        autoDeleteInterval: options.deleteSandbox ? 0 : 1440,
      },
      { timeout: 120 }
    );

    console.log(`Sandbox ready: ${sandbox.name} (${sandbox.id})`);
    const workDir = (await sandbox.getWorkDir()) ?? "/home/daytona";
    const repoPath = `${workDir.replace(/\/$/, "")}/repo`;

    const clone = cloneCommand(target);
    steps.push(
      await runStep(sandbox, {
        name: "Clone repository",
        command: clone.command,
        env: clone.env,
        timeoutSeconds: options.timeoutSeconds,
      })
    );
    if (steps.at(-1)?.exitCode !== 0) return await finish();

    const checkout = checkoutCommand(target);
    if (checkout) {
      steps.push(
        await runStep(sandbox, {
          name: "Checkout target",
          command: checkout,
          cwd: repoPath,
          env: githubEnv(),
          timeoutSeconds: options.timeoutSeconds,
        })
      );
      if (steps.at(-1)?.exitCode !== 0) return await finish();
    }

    packageManager = await detectPackageManager(sandbox, repoPath, options.timeoutSeconds);
    console.log(`Detected package manager: ${packageManager}`);

    installCommand = options.installCommand ?? defaultInstallCommand(packageManager) ?? undefined;
    if (options.install && installCommand) {
      steps.push(
        await runStep(sandbox, {
          name: "Install dependencies",
          command: installCommand,
          cwd: repoPath,
          timeoutSeconds: options.timeoutSeconds,
        })
      );
      if (steps.at(-1)?.exitCode !== 0) return await finish();
    } else {
      steps.push({
        name: "Install dependencies",
        command: installCommand ?? "(none)",
        cwd: repoPath,
        exitCode: 0,
        output: options.install ? "No install command inferred." : "Install skipped by --no-install.",
        durationMs: 0,
        skipped: true,
      });
    }

    const userCommands =
      options.commands.length > 0
        ? options.commands
        : await inferDefaultCommands(sandbox, repoPath, packageManager, options.timeoutSeconds);

    if (userCommands.length === 0) {
      steps.push({
        name: "Run reproduction command",
        command: "(none)",
        cwd: repoPath,
        exitCode: 0,
        output: "No command provided and no default package script was detected.",
        durationMs: 0,
        skipped: true,
      });
    }

    for (const [index, command] of userCommands.entries()) {
      steps.push(
        await runStep(sandbox, {
          name: `Run command ${index + 1}`,
          command,
          cwd: repoPath,
          timeoutSeconds: options.timeoutSeconds,
        })
      );
      if (steps.at(-1)?.exitCode !== 0) break;
    }

    await collectDiagnostics(sandbox, repoPath, options.timeoutSeconds, steps);

    if (options.snapshot && sandbox) {
      snapshotName = `reprokit-${slug(target.owner ? `${target.owner}-${target.repo}` : target.displayUrl)}-${Date.now()}`;
      console.log(`Creating Daytona snapshot: ${snapshotName}`);
      await sandbox._experimental_createSnapshot(snapshotName, 300);
    }

    return await finish();
  } finally {
    if (sandbox && options.deleteSandbox && !sandboxDeleted) {
      try {
        await daytona.delete(sandbox, 120);
        sandboxDeleted = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Could not delete sandbox: ${redact(message)}`);
      }
    }
  }

  async function finish(): Promise<void> {
    if (!sandbox) throw new Error("Sandbox was not created.");

    if (options.snapshot && !snapshotName) {
      console.warn("Snapshot was requested but not created because the workflow stopped early.");
    }

    if (options.deleteSandbox && !sandboxDeleted) {
      try {
        await daytona.delete(sandbox, 120);
        sandboxDeleted = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Could not delete sandbox: ${redact(message)}`);
      }
    }

    const failedStep = steps.find((step) => step.exitCode !== 0 && !step.skipped);
    const report: ReproReport = {
      generatedAt: new Date().toISOString(),
      target,
      sandbox: {
        id: sandbox.id,
        name: sandbox.name,
        target: sandbox.target,
        autoStopMinutes: sandbox.autoStopInterval,
        autoDeleteMinutes: sandbox.autoDeleteInterval,
        deleted: sandboxDeleted,
        snapshotName,
      },
      packageManager,
      installCommand,
      userCommands: options.commands,
      steps,
      diagnosis: diagnose(steps),
      failedStep: failedStep?.name,
    };

    const paths = await writeReports(report, options.reportDir);
    console.log(`\nReport written: ${paths.md}`);
    console.log(`JSON written: ${paths.json}`);

    if (!sandboxDeleted) {
      console.log(
        "Sandbox kept for inspection. It will auto-stop after 30 minutes and auto-delete after 24 hours."
      );
    }

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    }

    process.exitCode = failedStep?.exitCode ?? 0;
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`ReproKit failed: ${redact(message)}`);
  process.exitCode = 1;
});
