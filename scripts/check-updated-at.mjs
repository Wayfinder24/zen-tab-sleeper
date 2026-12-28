/*
 * Copyright (c) 2026 Wayfinder24
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ZERO_SHA = /^0+$/;

function parseArgs(argv) {
  let base = process.env.BASE_SHA || "";
  let head = process.env.HEAD_SHA || "HEAD";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base" && i + 1 < argv.length) {
      base = argv[++i];
    } else if (argv[i] === "--head" && i + 1 < argv.length) {
      head = argv[++i];
    }
  }
  return { base: base.trim(), head: head.trim() || "HEAD" };
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitExists(ref, cwd) {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function checkUpdatedAt({ base, head, cwd = ROOT }) {
  if (!base || ZERO_SHA.test(base)) {
    console.log("Skipping updatedAt check: no base commit to compare.");
    return { skipped: true, ok: true };
  }
  if (!commitExists(base, cwd)) {
    console.log(`Skipping updatedAt check: base commit "${base}" not found locally.`);
    return { skipped: true, ok: true };
  }

  const changed = runGit(["diff", "--name-only", base, head, "--", "zen-tab-sleeper.uc.mjs"], cwd);
  if (!changed) {
    console.log("Skipping updatedAt check: zen-tab-sleeper.uc.mjs did not change.");
    return { skipped: true, ok: true };
  }

  const baseTheme = JSON.parse(runGit(["show", `${base}:theme.json`], cwd));
  const headTheme = JSON.parse(runGit(["show", `${head}:theme.json`], cwd));
  const baseMs = Date.parse(baseTheme.updatedAt);
  const headMs = Date.parse(headTheme.updatedAt);

  if (Number.isNaN(baseMs) || Number.isNaN(headMs)) {
    throw new Error(
      `Invalid updatedAt timestamp (base="${baseTheme.updatedAt}", head="${headTheme.updatedAt}")`
    );
  }
  if (headMs <= baseMs) {
    throw new Error(
      `zen-tab-sleeper.uc.mjs changed but theme.json updatedAt did not increase ` +
        `(base="${baseTheme.updatedAt}", head="${headTheme.updatedAt}")`
    );
  }

  console.log(
    `✔ theme.json updatedAt increased (${baseTheme.updatedAt} -> ${headTheme.updatedAt})`
  );
  return { skipped: false, ok: true };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { base, head } = parseArgs(process.argv.slice(2));
    checkUpdatedAt({ base, head });
  } catch (error) {
    console.error(
      `✖ ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
}
