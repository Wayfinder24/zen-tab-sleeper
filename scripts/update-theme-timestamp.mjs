/*
 * Copyright (c) 2026 Wayfinder24
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const THEME_PATH = path.join(ROOT, "theme.json");
const UPDATED_AT_PATTERN = /^([ \t]*"updatedAt"\s*:\s*")([^"]*)(")/m;

function runGit(args) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function normalizeRelPath(relPath) {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function getModFiles(theme) {
  const files = new Set(["theme.json"]);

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

function getStagedFiles() {
  const output = runGit(["diff", "--cached", "--name-only", "-z"]);
  return output
    .split("\0")
    .filter(Boolean)
    .map(normalizeRelPath);
}

function hasUnstagedThemeChanges() {
  const output = runGit(["diff", "--name-only", "-z", "--", "theme.json"]);
  return output.split("\0").some(Boolean);
}

function formatUtcIsoSecond(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function updateThemeTimestamp({ stagedOnly = false } = {}) {
  const raw = fs.readFileSync(THEME_PATH, "utf8");
  const theme = JSON.parse(raw);

  if (stagedOnly) {
    const modFiles = getModFiles(theme);
    const stagedFiles = getStagedFiles();
    const touchedModFiles = stagedFiles.filter(file => modFiles.has(file));

    if (touchedModFiles.length === 0) {
      return;
    }

    if (hasUnstagedThemeChanges()) {
      console.error(
        "[pre-commit] theme.json has unstaged working-tree changes.\n" +
          "Stage or stash your theme.json edits before committing so the hook does not stage unintended changes."
      );
      process.exit(1);
    }
  }

  if (!UPDATED_AT_PATTERN.test(raw)) {
    throw new Error('Could not find an "updatedAt" string field in theme.json');
  }

  const prevUpdatedMs = Date.parse(theme.updatedAt);
  const nowSecMs = Math.floor(Date.now() / 1000) * 1000;
  const nextMs = Number.isNaN(prevUpdatedMs)
    ? nowSecMs
    : Math.max(nowSecMs, prevUpdatedMs + 1000);
  const nextTimestamp = formatUtcIsoSecond(new Date(nextMs));
  const createdMs = Date.parse(theme.createdAt);

  if (!Number.isNaN(createdMs) && nextMs < createdMs) {
    throw new Error(
      `System clock (${nextTimestamp}) is earlier than theme.json createdAt (${theme.createdAt})`
    );
  }

  const nextRaw = raw.replace(UPDATED_AT_PATTERN, `$1${nextTimestamp}$3`);
  const parsedNext = JSON.parse(nextRaw);
  if (parsedNext.updatedAt !== nextTimestamp) {
    throw new Error("Failed to verify updatedAt replacement in theme.json");
  }

  if (nextRaw !== raw) {
    fs.writeFileSync(THEME_PATH, nextRaw, "utf8");
  }

  if (stagedOnly) {
    runGit(["add", "--", "theme.json"]);
  }

  console.log(`Updated theme.json updatedAt -> ${nextTimestamp}`);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    console.log("Usage: node scripts/update-theme-timestamp.mjs [--staged]");
    process.exit(0);
  }

  try {
    updateThemeTimestamp({ stagedOnly: args.has("--staged") });
  } catch (error) {
    console.error(
      `[update-theme-timestamp] ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
}
