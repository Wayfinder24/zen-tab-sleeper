/*
 * Copyright (c) 2026 Wayfinder24
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkUpdatedAt } from "../scripts/check-updated-at.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPDATE_SCRIPT = path.join(REPO_ROOT, "scripts", "update-theme-timestamp.mjs");

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zts-scripts-"));
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Test"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "commit.gpgsign", "false"], dir);

  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(UPDATE_SCRIPT, path.join(dir, "scripts", "update-theme-timestamp.mjs"));
  fs.writeFileSync(
    path.join(dir, "theme.json"),
    JSON.stringify(
      {
        id: "zen-tab-sleeper",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        preferences: "preferences.json",
        style: { chrome: "userChrome.css" },
        scripts: { "zen-tab-sleeper.uc.mjs": { include: ["chrome://browser/content/browser.xhtml"] } },
      },
      null,
      2
    ) + "\n"
  );
  fs.writeFileSync(path.join(dir, "zen-tab-sleeper.uc.mjs"), "// v1\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# docs\n");
  git(["add", "."], dir);
  git(["commit", "-m", "init"], dir);
  return dir;
}

test("check-updated-at skips when base is empty, zero SHA, or script did not change", () => {
  const dir = makeTempRepo();
  try {
    const base = git(["rev-parse", "HEAD"], dir);
    assert.equal(checkUpdatedAt({ base: "", head: base, cwd: dir }).skipped, true);
    assert.equal(checkUpdatedAt({ base: "0".repeat(40), head: base, cwd: dir }).skipped, true);

    fs.writeFileSync(path.join(dir, "README.md"), "# docs updated\n");
    git(["add", "README.md"], dir);
    git(["commit", "-m", "docs"], dir);
    const head = git(["rev-parse", "HEAD"], dir);
    assert.equal(checkUpdatedAt({ base, head, cwd: dir }).skipped, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-updated-at fails when zen-tab-sleeper.uc.mjs changes without bumping updatedAt and passes when bumped", () => {
  const dir = makeTempRepo();
  try {
    const base = git(["rev-parse", "HEAD"], dir);
    fs.writeFileSync(path.join(dir, "zen-tab-sleeper.uc.mjs"), "// v2\n");
    git(["add", "zen-tab-sleeper.uc.mjs"], dir);
    git(["commit", "-m", "script change without bump"], dir);
    const badHead = git(["rev-parse", "HEAD"], dir);

    assert.throws(
      () => checkUpdatedAt({ base, head: badHead, cwd: dir }),
      /updatedAt did not increase/
    );

    const theme = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
    theme.updatedAt = "2026-01-02T00:00:00Z";
    fs.writeFileSync(path.join(dir, "theme.json"), JSON.stringify(theme, null, 2) + "\n");
    git(["add", "theme.json"], dir);
    git(["commit", "-m", "bump updatedAt"], dir);
    const goodHead = git(["rev-parse", "HEAD"], dir);

    assert.equal(checkUpdatedAt({ base, head: goodHead, cwd: dir }).skipped, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("update-theme-timestamp --staged updates and stages theme.json only when mod files are staged", () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, "README.md"), "# docs change\n");
    git(["add", "README.md"], dir);
    execFileSync(process.execPath, ["scripts/update-theme-timestamp.mjs", "--staged"], {
      cwd: dir,
      stdio: "pipe",
    });
    const unchangedTheme = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
    assert.equal(unchangedTheme.updatedAt, "2026-01-01T00:00:00Z");

    fs.writeFileSync(path.join(dir, "zen-tab-sleeper.uc.mjs"), "// v2\n");
    git(["add", "zen-tab-sleeper.uc.mjs"], dir);
    execFileSync(process.execPath, ["scripts/update-theme-timestamp.mjs", "--staged"], {
      cwd: dir,
      stdio: "pipe",
    });
    const updatedTheme = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
    assert.notEqual(updatedTheme.updatedAt, "2026-01-01T00:00:00Z");
    assert.ok(git(["diff", "--cached", "--name-only"], dir).includes("theme.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
