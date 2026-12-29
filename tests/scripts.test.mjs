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
import { runChecks, stripJsComments } from "../scripts/check.mjs";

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
  fs.writeFileSync(path.join(dir, "userChrome.css"), "/* v1 */\n");
  fs.writeFileSync(path.join(dir, "preferences.json"), "[]\n");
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

function makeCheckFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zts-check-"));
  const files = [
    "theme.json",
    "preferences.json",
    "userChrome.css",
    "zen-tab-sleeper.uc.mjs",
    "README.md",
    "LICENSE",
    "scripts/check.mjs",
    "scripts/check-updated-at.mjs",
    "scripts/update-theme-timestamp.mjs",
    "tests/zen-tab-sleeper.test.mjs",
    "tests/scripts.test.mjs",
  ];
  for (const rel of files) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
  }
  return dir;
}

test("check-updated-at fails when userChrome.css, preferences.json, or theme.json metadata changes without bumping updatedAt", () => {
  const dir = makeTempRepo();
  try {
    const base = git(["rev-parse", "HEAD"], dir);
    let current = base;
    let bumpDay = 2;
    const cases = [
      {
        label: "userChrome.css",
        mutate: () => fs.writeFileSync(path.join(dir, "userChrome.css"), "/* v2 */\n"),
        stage: "userChrome.css",
      },
      {
        label: "preferences.json",
        mutate: () =>
          fs.writeFileSync(
            path.join(dir, "preferences.json"),
            JSON.stringify([{ type: "separator", label: "General" }]) + "\n"
          ),
        stage: "preferences.json",
      },
      {
        label: "theme.json",
        mutate: () => {
          const theme = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
          theme.version = "1.0.1";
          fs.writeFileSync(path.join(dir, "theme.json"), JSON.stringify(theme, null, 2) + "\n");
        },
        stage: "theme.json",
      },
    ];

    for (const c of cases) {
      c.mutate();
      git(["add", c.stage], dir);
      git(["commit", "-m", `${c.label} without bump`], dir);
      const badHead = git(["rev-parse", "HEAD"], dir);
      assert.throws(
        () => checkUpdatedAt({ base: current, head: badHead, cwd: dir }),
        new RegExp(c.label.replace(".", "\\."))
      );

      const theme = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
      theme.updatedAt = `2026-01-0${bumpDay++}T00:00:00Z`;
      fs.writeFileSync(path.join(dir, "theme.json"), JSON.stringify(theme, null, 2) + "\n");
      git(["add", "theme.json"], dir);
      git(["commit", "-m", `bump updatedAt for ${c.label}`], dir);
      const goodHead = git(["rev-parse", "HEAD"], dir);
      assert.equal(checkUpdatedAt({ base: current, head: goodHead, cwd: dir }).skipped, false);
      current = goodHead;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-updated-at compares against merge-base so behind-main docs PRs do not false-fail", () => {
  const dir = makeTempRepo();
  try {
    git(["checkout", "-b", "feat"], dir);
    fs.writeFileSync(path.join(dir, "README.md"), "# docs on feat\n");
    git(["add", "README.md"], dir);
    git(["commit", "-m", "docs on feat"], dir);
    const featHead = git(["rev-parse", "HEAD"], dir);

    git(["checkout", "main"], dir);
    fs.writeFileSync(path.join(dir, "zen-tab-sleeper.uc.mjs"), "// main v2\n");
    const theme = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
    theme.updatedAt = "2026-01-02T00:00:00Z";
    fs.writeFileSync(path.join(dir, "theme.json"), JSON.stringify(theme, null, 2) + "\n");
    git(["add", "zen-tab-sleeper.uc.mjs", "theme.json"], dir);
    git(["commit", "-m", "main script update"], dir);
    const mainHead = git(["rev-parse", "HEAD"], dir);

    assert.equal(checkUpdatedAt({ base: mainHead, head: featHead, cwd: dir }).skipped, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("update-theme-timestamp rejects unstaged theme.json edits with --staged and enforces strict monotonicity", () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, "zen-tab-sleeper.uc.mjs"), "// v2\n");
    git(["add", "zen-tab-sleeper.uc.mjs"], dir);
    const theme = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
    theme.version = "1.0.1";
    fs.writeFileSync(path.join(dir, "theme.json"), JSON.stringify(theme, null, 2) + "\n");

    assert.throws(() => {
      execFileSync(process.execPath, ["scripts/update-theme-timestamp.mjs", "--staged"], {
        cwd: dir,
        stdio: "pipe",
      });
    });

    // Future updatedAt still strictly advances by +1s.
    theme.updatedAt = "2099-01-01T00:00:00Z";
    fs.writeFileSync(path.join(dir, "theme.json"), JSON.stringify(theme, null, 2) + "\n");
    execFileSync(process.execPath, ["scripts/update-theme-timestamp.mjs"], {
      cwd: dir,
      stdio: "pipe",
    });
    const updated = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
    assert.equal(updated.updatedAt, "2099-01-01T00:00:01Z");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts/check.mjs runChecks passes on clean fixture and catches undeclared prefs, CSS drift, and forbidden sinks", () => {
  const dir = makeCheckFixture();
  try {
    assert.equal(runChecks(dir).failures.length, 0);

    const scriptPath = path.join(dir, "zen-tab-sleeper.uc.mjs");
    const origScript = fs.readFileSync(scriptPath, "utf8");
    const cssPath = path.join(dir, "userChrome.css");
    const origCss = fs.readFileSync(cssPath, "utf8");

    // 1. Undeclared preference
    fs.writeFileSync(scriptPath, origScript + '\nboolPref("ghost-pref", false);\n');
    let res = runChecks(dir);
    assert.ok(res.failures.some(f => f.name.includes("Preferences schema & drift")));

    // 2. Broken CSS attribute contract
    fs.writeFileSync(scriptPath, origScript);
    fs.writeFileSync(cssPath, origCss + "\n.tabbrowser-tab[data-zen-sleeper-ghost] { opacity: 1; }\n");
    res = runChecks(dir);
    assert.ok(res.failures.some(f => f.name.includes("CSS attribute contract")));

    // 3. Forbidden HTML injection / network sinks
    fs.writeFileSync(cssPath, origCss);
    fs.writeFileSync(scriptPath, origScript + '\nwindow.el.innerHTML = "";\nfetch("https://example.com");\n');
    res = runChecks(dir);
    assert.ok(res.failures.some(f => f.name.includes("Chrome-context security guardrails")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stripJsComments handles regex literals with quotes/slashes and template expressions safely", () => {
  const sample = [
    'const re = /["\']\\/\\//g; // trailing comment',
    'const msg = `keep ${/* block */ "/* not comment */"} end`;',
    "const ratio = a / b; /* remove */ const ok = boolPref(\"ghost\", true);",
  ].join("\n");
  const stripped = stripJsComments(sample);
  assert.equal(stripped.includes("trailing comment"), false);
  assert.equal(stripped.includes("/* block */"), false);
  assert.equal(stripped.includes("/* remove */"), false);
  assert.equal(stripped.includes('boolPref("ghost", true)'), true);
  assert.equal(stripped.includes("/* not comment */"), true);
});
