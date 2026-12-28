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
const PREF_PREFIX = "zen-tab-sleeper.";

const failures = [];
const passed = [];

function check(name, fn) {
  try {
    fn();
    passed.push(name);
  } catch (error) {
    failures.push({ name, message: error instanceof Error ? error.message : String(error) });
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function readUtf8(relPath) {
  const fullPath = path.join(ROOT, relPath);
  assert(fs.existsSync(fullPath), `Missing required file: ${relPath}`);
  return fs.readFileSync(fullPath, "utf8");
}

function stripJsComments(source) {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, literal) => (literal ? literal : " ")
  );
}

function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ");
}

// 1. JS syntax checks
for (const jsFile of [
  "zen-tab-sleeper.uc.mjs",
  "tests/zen-tab-sleeper.test.mjs",
  "scripts/check.mjs",
  "scripts/update-theme-timestamp.mjs",
]) {
  check(`JS syntax (${jsFile})`, () => {
    const fullPath = path.join(ROOT, jsFile);
    assert(fs.existsSync(fullPath), `Missing file: ${jsFile}`);
    execFileSync(process.execPath, ["--check", fullPath], { stdio: "pipe" });
  });
}

// 2. Manifest validation (theme.json)
let theme;
check("Manifest validity (theme.json)", () => {
  theme = JSON.parse(readUtf8("theme.json"));
  assert(theme && typeof theme === "object" && !Array.isArray(theme), "theme.json must be an object");

  for (const field of [
    "id",
    "name",
    "description",
    "version",
    "author",
    "homepage",
    "readme",
    "preferences",
    "createdAt",
    "updatedAt",
  ]) {
    assert(
      typeof theme[field] === "string" && theme[field].trim().length > 0,
      `theme.json missing non-empty string field "${field}"`
    );
  }

  assert(
    theme.name.length <= 25,
    `theme.json name "${theme.name}" exceeds 25 characters (${theme.name.length})`
  );
  assert(
    theme.description.length <= 100,
    `theme.json description exceeds 100 characters (${theme.description.length})`
  );
  assert(
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(theme.version),
    `theme.json version "${theme.version}" is not valid SemVer`
  );
  if (theme.fork !== undefined) {
    assert(
      Array.isArray(theme.fork) &&
        theme.fork.length > 0 &&
        theme.fork.every(item => typeof item === "string" && item.trim().length > 0),
      "theme.json fork must be a non-empty array of non-empty strings"
    );
  }
  if (theme.supportsUnload !== undefined) {
    assert(typeof theme.supportsUnload === "boolean", "theme.json supportsUnload must be a boolean");
  }
  if (theme.ai !== undefined) {
    assert(
      theme.ai === "yes" || theme.ai === "no" || typeof theme.ai === "boolean",
      `theme.json ai must be "yes", "no", or boolean (got ${JSON.stringify(theme.ai)})`
    );
  }
  if (theme.scripts !== undefined) {
    assert(
      theme.scripts && typeof theme.scripts === "object" && !Array.isArray(theme.scripts),
      "theme.json scripts must be an object"
    );
    for (const [scriptPath, config] of Object.entries(theme.scripts)) {
      assert(
        config &&
          typeof config === "object" &&
          Array.isArray(config.include) &&
          config.include.length > 0 &&
          config.include.every(item => typeof item === "string" && item.trim().length > 0),
        `theme.json scripts["${scriptPath}"].include must be a non-empty array of strings`
      );
    }
  }

  const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
  for (const field of ["createdAt", "updatedAt"]) {
    assert(
      isoUtc.test(theme[field]) && !Number.isNaN(Date.parse(theme[field])),
      `theme.json ${field} "${theme[field]}" must be a valid ISO 8601 UTC timestamp`
    );
  }
  assert(
    Date.parse(theme.updatedAt) >= Date.parse(theme.createdAt),
    "theme.json updatedAt cannot be earlier than createdAt"
  );

  const referencedFiles = [theme.readme, theme.preferences];
  if (theme.style && typeof theme.style === "object") {
    for (const stylePath of Object.values(theme.style)) {
      if (typeof stylePath === "string") referencedFiles.push(stylePath);
    }
  }
  if (theme.scripts && typeof theme.scripts === "object") {
    for (const scriptPath of Object.keys(theme.scripts)) {
      referencedFiles.push(scriptPath);
    }
  }

  for (const relPath of referencedFiles) {
    assert(
      fs.existsSync(path.join(ROOT, relPath)),
      `theme.json references missing file "${relPath}"`
    );
  }
  assert(fs.existsSync(path.join(ROOT, "LICENSE")), "Missing LICENSE file");
});

// 3. Preferences validation & script drift check
check("Preferences schema & drift (preferences.json <-> zen-tab-sleeper.uc.mjs)", () => {
  const prefs = JSON.parse(readUtf8("preferences.json"));
  assert(Array.isArray(prefs), "preferences.json must be an array");

  const allowedPrefTypes = new Set(["checkbox", "dropdown", "string", "separator", "text"]);
  const declared = new Set();
  for (const [index, entry] of prefs.entries()) {
    assert(entry && typeof entry === "object", `preferences.json[${index}] must be an object`);
    assert(typeof entry.label === "string" && entry.label.trim().length > 0, `preferences.json[${index}] missing label`);
    assert(
      allowedPrefTypes.has(entry.type),
      `preferences.json[${index}] has unsupported type "${entry.type}"`
    );
    if (entry.type === "separator" || entry.type === "text") continue;

    assert(
      typeof entry.property === "string" && entry.property.startsWith(PREF_PREFIX),
      `preferences.json[${index}] property "${entry.property}" must start with "${PREF_PREFIX}"`
    );
    const shortName = entry.property.slice(PREF_PREFIX.length);
    assert(!declared.has(shortName), `Duplicate preference property: ${entry.property}`);
    declared.add(shortName);
    assert(
      Object.prototype.hasOwnProperty.call(entry, "defaultValue"),
      `preferences.json[${index}] (${entry.property}) missing defaultValue`
    );
    if (entry.type === "checkbox") {
      assert(
        typeof entry.defaultValue === "boolean",
        `preferences.json[${index}] (${entry.property}) checkbox defaultValue must be a boolean`
      );
    } else if (entry.type === "string") {
      assert(
        typeof entry.defaultValue === "string",
        `preferences.json[${index}] (${entry.property}) string defaultValue must be a string`
      );
    } else if (entry.type === "dropdown") {
      assert(
        Array.isArray(entry.options) &&
          entry.options.length > 0 &&
          entry.options.every(opt => opt && typeof opt.label === "string" && opt.value !== undefined),
        `preferences.json[${index}] (${entry.property}) dropdown must define valid options`
      );
    }
    if (entry.placeholder !== undefined) {
      assert(
        typeof entry.placeholder === "string",
        `preferences.json[${index}] (${entry.property}) placeholder must be a string`
      );
    }
  }

  const script = stripJsComments(readUtf8("zen-tab-sleeper.uc.mjs"));
  const used = new Set();
  const patterns = [
    /\b(?:boolPref|stringPref|numberPref)\(\s*"([^"]+)"/g,
    /\bPREF\s*\+\s*"([^"]+)"/g,
    /\bServices\.prefs\.(?:get|set)(?:Bool|String|Int)Pref\(\s*"zen-tab-sleeper\.([^"]+)"/g,
  ];
  for (const pattern of patterns) {
    for (const match of script.matchAll(pattern)) {
      used.add(match[1]);
    }
  }

  const undeclared = [...used].filter(key => !declared.has(key));
  const unused = [...declared].filter(key => !used.has(key));
  assert(
    undeclared.length === 0,
    `Script references preferences missing from preferences.json: ${undeclared.join(", ")}`
  );
  assert(
    unused.length === 0,
    `preferences.json declares preferences unused by script: ${unused.join(", ")}`
  );
});

// 4. Chrome-context security guardrails
check("Chrome-context security guardrails (zen-tab-sleeper.uc.mjs)", () => {
  const code = stripJsComments(readUtf8("zen-tab-sleeper.uc.mjs"));
  const forbidden = [
    {
      label: "unsafe HTML/DOM injection sink",
      regex: /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write(?:ln)?|createContextualFragment)\b/,
    },
    {
      label: "dynamic code evaluation",
      regex: /\beval\s*\(|\bnew\s+Function\s*\(|\b(?:setTimeout|setInterval)\s*\(\s*["'`]/,
    },
    {
      label: "network API",
      regex: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\bNetUtil\b|\bnsIXMLHttpRequest\b/,
    },
    {
      label: "filesystem or process execution API",
      regex: /\bIOUtils\b|\bPathUtils\b|\bOS\.File\b|\bSubprocess\b|\bnsIProcess\b|\bnsILocalFile\b|\bnsIFile\b/,
    },
    {
      label: "dynamic script loader",
      regex: /\bServices\.scriptloader\b|\bloadSubScript\b/,
    },
  ];

  const hits = [];
  for (const rule of forbidden) {
    const match = code.match(rule.regex);
    if (match) {
      hits.push(`${rule.label} ("${match[0]}")`);
    }
  }
  assert(hits.length === 0, `Forbidden chrome-context patterns detected: ${hits.join("; ")}`);
});

// 5. CSS external-resource guardrail
check("Offline CSS guardrail (userChrome.css)", () => {
  const css = stripCssComments(readUtf8("userChrome.css"));
  const externalUrl = css.match(/url\(\s*["']?https?:|@import\s+["']?https?:/i);
  assert(!externalUrl, `userChrome.css must not load remote URLs (found "${externalUrl?.[0]}")`);
});

// 6. CSS <-> script attribute contract
// The script and userChrome.css only meet through these data-zen-sleeper-* attributes.
// Rename one side and nothing fails: the tests pass, CI is green, the styling just never applies.
check("CSS attribute contract (userChrome.css <-> zen-tab-sleeper.uc.mjs)", () => {
  const attrPattern = /data-zen-sleeper-[a-z0-9-]+/g;
  const scriptCode = stripJsComments(readUtf8("zen-tab-sleeper.uc.mjs"));
  const cssCode = stripCssComments(readUtf8("userChrome.css"));

  const scriptAttrs = new Set(scriptCode.match(attrPattern) ?? []);
  const cssAttrs = new Set(cssCode.match(attrPattern) ?? []);

  assert(scriptAttrs.size > 0, "No data-zen-sleeper-* attributes found in zen-tab-sleeper.uc.mjs");
  assert(cssAttrs.size > 0, "No data-zen-sleeper-* attributes found in userChrome.css");

  const unstyled = [...scriptAttrs].filter(attr => !cssAttrs.has(attr));
  const neverSet = [...cssAttrs].filter(attr => !scriptAttrs.has(attr));

  assert(
    unstyled.length === 0,
    `Script sets attributes userChrome.css never styles: ${unstyled.join(", ")}`
  );
  assert(
    neverSet.length === 0,
    `userChrome.css styles attributes the script never sets: ${neverSet.join(", ")}`
  );

  // Also verify any explicit attribute values matched in CSS appear as string literals in the script.
  const cssValuePattern = /\[(data-zen-sleeper-[a-z0-9-]+)="([^"]+)"\]/g;
  const missingValues = [];
  for (const match of cssCode.matchAll(cssValuePattern)) {
    const [, attr, val] = match;
    if (!scriptCode.includes(`"${val}"`) && !scriptCode.includes(`'${val}'`)) {
      missingValues.push(`${attr}="${val}"`);
    }
  }
  assert(
    missingValues.length === 0,
    `userChrome.css matches attribute values not found in script: ${missingValues.join(", ")}`
  );
});

// 7. MPL-2.0 header check
check("MPL-2.0 source headers", () => {
  const missing = [];
  for (const file of [
    "zen-tab-sleeper.uc.mjs",
    "userChrome.css",
    "tests/zen-tab-sleeper.test.mjs",
    "scripts/check.mjs",
    "scripts/update-theme-timestamp.mjs",
  ]) {
    const content = readUtf8(file);
    const hasHeader =
      /Mozilla Public[\s*]+License, v\. 2\.0/.test(content) &&
      content.includes("https://mozilla.org/MPL/2.0/");
    if (!hasHeader) {
      missing.push(file);
    }
  }
  assert(missing.length === 0, `Missing MPL-2.0 header in: ${missing.join(", ")}`);
});

for (const item of passed) {
  console.log(`✔ ${item}`);
}
for (const failure of failures) {
  console.error(`✖ ${failure.name}: ${failure.message}`);
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}

console.log(`\nAll ${passed.length} checks passed.`);
