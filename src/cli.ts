#!/usr/bin/env bun

import process from "node:process";

import { BetterWorktreesError, runCli } from "./worktree.ts";

try {
  await runCli();
} catch (error) {
  const message =
    error instanceof BetterWorktreesError
      ? error.message
      : error instanceof Error
        ? error.message
        : "Unknown error.";

  console.error(`Error: ${message}`);
  process.exit(1);
}
