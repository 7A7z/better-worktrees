import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export type EnvMode = "auto" | "all" | "local" | "env" | "none";

type CliOptions = {
  showHelp: boolean;
  branch?: string;
  targetPath?: string;
  baseRef: string;
  envMode: EnvMode;
  cwd: string;
};

type GitContext = {
  cwd: string;
  currentWorktreeRoot: string;
  mainWorktreeRoot: string;
  repoName: string;
};

type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

type CopiedEnvFile = {
  name: string;
  source: string;
  target: string;
};

const HELP_TEXT = `better-worktrees

Create a git worktree from any directory inside a repository and copy env files from the main worktree.

Usage:
  better-worktrees <branch> [target-path] [--base <ref>] [--env <mode>]
  better-worktrees create <branch> [target-path] [--base <ref>] [--env <mode>]
  better-worktrees --help

Options:
  --base <ref>   Base ref used when creating a new branch. Defaults to HEAD.
  --env <mode>   Env copy mode: auto, all, local, env, none. Defaults to auto.
  --help, -h     Show this help text.

Env modes:
  auto           Copy .env.local if it exists, otherwise .env.
  all            Copy both .env.local and .env when they exist.
  local          Copy only .env.local.
  env            Copy only .env.
  none           Skip env file copying.

Examples:
  better-worktrees feature/login
  better-worktrees create feature/login ../login-worktree
  better-worktrees fix/api ../wt/api-fix --base main --env all
`;

export class BetterWorktreesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BetterWorktreesError";
  }
}

export async function runCli(argv = process.argv.slice(2), cwd = process.cwd()): Promise<void> {
  const options = parseArgs(argv, cwd);

  if (options.showHelp) {
    console.log(HELP_TEXT.trim());
    return;
  }

  if (!options.branch) {
    throw new BetterWorktreesError("A branch name is required.");
  }

  const context = await getGitContext(options.cwd);
  const targetPath = resolveTargetPath(
    context.mainWorktreeRoot,
    options.branch,
    options.targetPath,
    options.cwd,
  );

  await ensureTargetAvailable(targetPath);
  await mkdir(path.dirname(targetPath), { recursive: true });

  const branchExists = await localBranchExists(context.currentWorktreeRoot, options.branch);
  const args = branchExists
    ? ["worktree", "add", targetPath, options.branch]
    : ["worktree", "add", "-b", options.branch, targetPath, options.baseRef];

  await runCommand("git", args, context.currentWorktreeRoot);

  const copiedFiles = await copyEnvFiles(context.mainWorktreeRoot, targetPath, options.envMode);

  const branchMessage = branchExists
    ? `attached existing branch ${options.branch}`
    : `created branch ${options.branch} from ${options.baseRef}`;

  console.log(`Created worktree at ${targetPath}`);
  console.log(`- repo: ${context.repoName}`);
  console.log(`- source: ${context.mainWorktreeRoot}`);
  console.log(`- branch: ${branchMessage}`);

  if (options.envMode === "none") {
    console.log("- env: skipped");
    return;
  }

  if (copiedFiles.length === 0) {
    console.log("- env: no matching env file found in the main worktree");
    return;
  }

  console.log(`- env: copied ${copiedFiles.map((file) => file.name).join(", ")}`);
}

function parseArgs(argv: string[], cwd: string): CliOptions {
  if (argv.length === 0) {
    return {
      showHelp: true,
      baseRef: "HEAD",
      envMode: "auto",
      cwd,
    };
  }

  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    return {
      showHelp: true,
      baseRef: "HEAD",
      envMode: "auto",
      cwd,
    };
  }

  const args = argv[0] === "create" ? argv.slice(1) : [...argv];
  let branch: string | undefined;
  let targetPath: string | undefined;
  let baseRef = "HEAD";
  let envMode: EnvMode = "auto";

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];

    if (token === "--base") {
      const value = args[index + 1];

      if (!value || value.startsWith("-")) {
        throw new BetterWorktreesError("Missing value for --base.");
      }

      baseRef = value;
      index += 1;
      continue;
    }

    if (token === "--env") {
      const value = args[index + 1];

      if (!value || value.startsWith("-")) {
        throw new BetterWorktreesError("Missing value for --env.");
      }

      envMode = parseEnvMode(value);
      index += 1;
      continue;
    }

    if (token.startsWith("-")) {
      throw new BetterWorktreesError(`Unknown option: ${token}`);
    }

    if (!branch) {
      branch = token;
      continue;
    }

    if (!targetPath) {
      targetPath = token;
      continue;
    }

    throw new BetterWorktreesError("Too many arguments. Use --help to see the supported syntax.");
  }

  return {
    showHelp: false,
    branch,
    targetPath,
    baseRef,
    envMode,
    cwd,
  };
}

function parseEnvMode(value: string): EnvMode {
  if (value === "auto" || value === "all" || value === "local" || value === "env" || value === "none") {
    return value;
  }

  throw new BetterWorktreesError(`Unsupported env mode: ${value}`);
}

async function getGitContext(cwd: string): Promise<GitContext> {
  try {
    const [topLevelResult, worktreeListResult] = await Promise.all([
      runCommand("git", ["rev-parse", "--show-toplevel"], cwd),
      runCommand("git", ["worktree", "list", "--porcelain"], cwd),
    ]);

    const currentWorktreeRoot = topLevelResult.stdout.trim();
    const mainWorktreeRoot = parseMainWorktreeRoot(worktreeListResult.stdout) ?? currentWorktreeRoot;

    return {
      cwd,
      currentWorktreeRoot,
      mainWorktreeRoot,
      repoName: path.basename(mainWorktreeRoot),
    };
  } catch (error) {
    if (error instanceof BetterWorktreesError) {
      throw new BetterWorktreesError(`Run this command inside a git repository. ${error.message}`);
    }

    throw error;
  }
}

function parseMainWorktreeRoot(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      return line.slice("worktree ".length).trim();
    }
  }

  return undefined;
}

function resolveTargetPath(
  mainWorktreeRoot: string,
  branch: string,
  explicitTargetPath: string | undefined,
  cwd: string,
): string {
  if (explicitTargetPath) {
    return path.resolve(cwd, explicitTargetPath);
  }

  const parentDirectory = path.dirname(mainWorktreeRoot);
  const repoName = path.basename(mainWorktreeRoot);
  const safeBranchName = sanitizeBranchName(branch);

  return path.join(parentDirectory, `${repoName}-${safeBranchName}`);
}

function sanitizeBranchName(branch: string): string {
  const sanitized = branch
    .replace(/^refs\/heads\//, "")
    .replace(/[\\/:\s]+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return sanitized || "worktree";
}

async function ensureTargetAvailable(targetPath: string): Promise<void> {
  if (await pathExists(targetPath)) {
    throw new BetterWorktreesError(`Target path already exists: ${targetPath}`);
  }
}

async function localBranchExists(cwd: string, branch: string): Promise<boolean> {
  const result = await runCommand(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    cwd,
    true,
  );

  return result.exitCode === 0;
}

async function copyEnvFiles(
  mainWorktreeRoot: string,
  targetPath: string,
  envMode: EnvMode,
): Promise<CopiedEnvFile[]> {
  if (envMode === "none") {
    return [];
  }

  const localEnvPath = path.join(mainWorktreeRoot, ".env.local");
  const envPath = path.join(mainWorktreeRoot, ".env");
  const hasLocalEnv = await pathExists(localEnvPath);
  const hasEnv = await pathExists(envPath);
  const filesToCopy: string[] = [];

  switch (envMode) {
    case "auto":
      if (hasLocalEnv) {
        filesToCopy.push(localEnvPath);
      } else if (hasEnv) {
        filesToCopy.push(envPath);
      }
      break;
    case "all":
      if (hasLocalEnv) {
        filesToCopy.push(localEnvPath);
      }
      if (hasEnv) {
        filesToCopy.push(envPath);
      }
      break;
    case "local":
      if (hasLocalEnv) {
        filesToCopy.push(localEnvPath);
      }
      break;
    case "env":
      if (hasEnv) {
        filesToCopy.push(envPath);
      }
      break;
  }

  const copiedFiles: CopiedEnvFile[] = [];

  for (const source of filesToCopy) {
    const name = path.basename(source);
    const target = path.join(targetPath, name);

    await copyFile(source, target);
    copiedFiles.push({ name, source, target });
  }

  return copiedFiles;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  allowFailure = false,
): Promise<CommandResult> {
  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (error) => {
      reject(new BetterWorktreesError(`Failed to start ${command}: ${error.message}`));
    });

    child.once("close", (code) => {
      const exitCode = code ?? 1;

      if (!allowFailure && exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim() || `${command} exited with code ${exitCode}.`;
        reject(new BetterWorktreesError(detail));
        return;
      }

      resolve({ stdout, stderr, exitCode });
    });
  });
}
