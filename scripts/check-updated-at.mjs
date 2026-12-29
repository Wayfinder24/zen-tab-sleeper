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
import { isDeepStrictEqual } from "node:util";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ZERO_SHA = /^0+$/;

function normalizeRelPath(relPath) {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function getWatchedModFiles(theme) {
  const files = new Set();
  if (!theme || typeof theme !== "object") return files;
  if (typeof theme.preferences === "string" && theme.preferences.trim()) {
    files.add(normalizeRelPath(theme.preferences));
  }
  if (theme.style && typeof theme.style === "object") {
    for (const stylePath of Object.values(theme.style)) {
      if (typeof stylePath === "string" && stylePath.trim()) {
        files.add(normalizeRelPath(stylePath));
      }
    }
  }
  if (theme.scripts && typeof theme.scripts === "object") {
    for (const scriptPath of Object.keys(theme.scripts)) {
      if (scriptPath.trim()) {
        files.add(normalizeRelPath(scriptPath));
      }
    }
  }
  return files;
}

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

  let compareBase = base;
  try {
    const mergeBase = runGit(["merge-base", base, head], cwd);
    if (mergeBase) compareBase = mergeBase;
  } catch {
    // Fall back to base if no common ancestor is available locally.
  }

  const baseTheme = JSON.parse(runGit(["show", `${compareBase}:theme.json`], cwd));
  const headTheme = JSON.parse(runGit(["show", `${head}:theme.json`], cwd));
  const watchedFiles = [
    ...new Set([...getWatchedModFiles(baseTheme), ...getWatchedModFiles(headTheme)]),
  ];

  const changedList = watchedFiles.length
    ? runGit(["diff", "--name-only", compareBase, head, "--", ...watchedFiles], cwd)
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
    : [];

  const { updatedAt: _baseUpdatedAt, ...baseRest } = baseTheme;
  const { updatedAt: _headUpdatedAt, ...headRest } = headTheme;
  const themeMetadataChanged = !isDeepStrictEqual(baseRest, headRest);

  const touched = [...changedList, ...(themeMetadataChanged ? ["theme.json"] : [])];
  if (touched.length === 0) {
    console.log("Skipping updatedAt check: no mod files changed.");
    return { skipped: true, ok: true };
  }

  const baseMs = Date.parse(baseTheme.updatedAt);
  const headMs = Date.parse(headTheme.updatedAt);

  if (Number.isNaN(baseMs) || Number.isNaN(headMs)) {
    throw new Error(
      `Invalid updatedAt timestamp (base="${baseTheme.updatedAt}", head="${headTheme.updatedAt}")`
    );
  }
  if (headMs <= baseMs) {
    throw new Error(
      `Mod file(s) changed (${touched.join(", ")}) but theme.json updatedAt did not increase ` +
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
