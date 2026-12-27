/*
 * Copyright (c) 2026 Wayfinder24
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

const PREF = "zen-tab-sleeper.";
const ZEN_EXCLUDED_PREF = "zen.tab-unloader.excluded-urls";
const PROTECTED = "data-zen-sleeper-protected";
const PROTECTED_SS_KEY = "zen-tab-sleeper-protected";
const DIM = "data-zen-sleeper-dim";
const DECLINE_BACKOFF_MS = 15 * 60_000;
const MEDIA_ATTRS = new Set(["soundplaying", "pictureinpicture", "sharing", "webrtc"]);
const MENU_IDS = ["zen-sleeper-separator", "zen-sleeper-menu"];

const lastActive = new WeakMap();
const declinedUntil = new WeakMap();
const reported = new Set();

let timer;
let started = false;
let stopped = false;
let paused = false;
let previousTab = null;
let workspaceManager = null;
let tabContextMenu = null;
let submenuPopup = null;
let waitingForStartup = false;
let sweeping = false;
let lastTickAt = 0;
let whitelistCache = null;
let debugEnabled = null;
let prefVersion = 0;
let cachedDevToolsShim;
let cachedPrivateBrowsingUtils;
let cachedSessionStore;

function boolPref(name, fallback) {
  try {
    return Services.prefs.getBoolPref(PREF + name, fallback);
  } catch {
    return fallback;
  }
}

function stringPref(name, fallback = "") {
  try {
    return Services.prefs.getStringPref(PREF + name, fallback);
  } catch {
    return fallback;
  }
}

function rawStringPref(fullName, fallback = "") {
  try {
    return Services.prefs.getStringPref(fullName, fallback);
  } catch {
    return fallback;
  }
}

function parseNumberPref(raw, fallback, minimum) {
  const value = String(raw ?? "").trim();
  if (!value) {
    return { value: fallback, valid: true };
  }
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= minimum) {
    return { value: parsed, valid: true };
  }
  return { value: fallback, valid: false };
}

function numberPref(name, fallback, minimum) {
  const raw = stringPref(name, String(fallback));
  const result = parseNumberPref(raw, fallback, minimum);
  if (!result.valid) {
    reportOnce(
      `Invalid numeric preference "${PREF + name}" ("${raw}"); falling back to ${fallback}`
    );
  }
  return result.value;
}

function isDebugEnabled() {
  if (debugEnabled === null) {
    const value = boolPref("debug", false);
    if (started && !stopped) {
      debugEnabled = value;
    }
    return value;
  }
  return debugEnabled;
}

function debug(...args) {
  if (isDebugEnabled()) {
    console.log("[Zen Tab Sleeper]", ...args);
  }
}

// Reports each distinct problem once per window, so that a sweep that keeps
// failing does not flood the Browser Console.
function reportOnce(message, ...details) {
  if (reported.has(message)) {
    debug(message, ...details);
    return;
  }
  reported.add(message);
  console.error("[Zen Tab Sleeper]", message, ...details);
}

function getSessionStore() {
  if (cachedSessionStore !== undefined) return cachedSessionStore;
  if (typeof window !== "undefined" && window.SessionStore) {
    cachedSessionStore = window.SessionStore;
    return cachedSessionStore;
  }
  try {
    if (typeof ChromeUtils !== "undefined" && ChromeUtils.importESModule) {
      cachedSessionStore = ChromeUtils.importESModule(
        "resource:///modules/sessionstore/SessionStore.sys.mjs"
      ).SessionStore;
      return cachedSessionStore;
    }
  } catch {
    // Fall back to DOM-only protection if SessionStore cannot be imported.
  }
  cachedSessionStore = null;
  return null;
}

function getDevToolsShim() {
  if (cachedDevToolsShim !== undefined) return cachedDevToolsShim;
  if (typeof window !== "undefined" && window.DevToolsShim) {
    cachedDevToolsShim = window.DevToolsShim;
    return cachedDevToolsShim;
  }
  try {
    if (typeof ChromeUtils !== "undefined" && ChromeUtils.importESModule) {
      cachedDevToolsShim = ChromeUtils.importESModule(
        "chrome://devtools-startup/content/DevToolsShim.sys.mjs"
      ).DevToolsShim;
      return cachedDevToolsShim;
    }
  } catch {
    // Ignore if DevToolsShim is unavailable in this build.
  }
  cachedDevToolsShim = null;
  return null;
}

function getPrivateBrowsingUtils() {
  if (cachedPrivateBrowsingUtils !== undefined) return cachedPrivateBrowsingUtils;
  if (typeof window !== "undefined" && window.PrivateBrowsingUtils) {
    cachedPrivateBrowsingUtils = window.PrivateBrowsingUtils;
    return cachedPrivateBrowsingUtils;
  }
  try {
    if (typeof ChromeUtils !== "undefined" && ChromeUtils.importESModule) {
      cachedPrivateBrowsingUtils = ChromeUtils.importESModule(
        "resource://gre/modules/PrivateBrowsingUtils.sys.mjs"
      ).PrivateBrowsingUtils;
      return cachedPrivateBrowsingUtils;
    }
  } catch {
    // Ignore if PrivateBrowsingUtils cannot be loaded.
  }
  cachedPrivateBrowsingUtils = null;
  return null;
}

function isPrivateWindow() {
  try {
    const utils = getPrivateBrowsingUtils();
    return Boolean(utils?.isWindowPrivate?.(window));
  } catch {
    return false;
  }
}

function hasDevToolsOpen(tab) {
  try {
    if (tab.hasAttribute?.("devtools-open")) return true;
    const shim = getDevToolsShim();
    if (!shim || !shim.isInitialized?.()) return false;
    if (typeof shim.hasToolboxForTab === "function") {
      return Boolean(shim.hasToolboxForTab(tab));
    }
    if (typeof shim.gDevTools?.getToolboxForTab === "function") {
      return Boolean(shim.gDevTools.getToolboxForTab(tab));
    }
    if (typeof shim.getToolboxForTab === "function") {
      return Boolean(shim.getToolboxForTab(tab));
    }
  } catch {
    // Never break sweeps if DevTools internals change.
  }
  return false;
}

// In Zen, gBrowser.tabs only covers the active workspace and its Essentials.
function allTabs() {
  const stored = window.gZenWorkspaces?.allStoredTabs;
  if (stored) {
    return Array.from(new Set(stored));
  }
  if (window.gZenWorkspaces) {
    reportOnce("Cannot list tabs in other workspaces; only the active workspace is swept");
  }
  return Array.from(gBrowser.tabs);
}

function splitGroup(tab) {
  return tab?.group?.hasAttribute?.("split-view-group") ? tab.group : null;
}

function splitGroupTabs(tab) {
  const group = splitGroup(tab);
  if (!group) return [tab];
  const members = Array.from(group.tabs ?? []);
  return members.length ? members : [tab];
}

function isPlaceholderOrGlance(tab) {
  return Boolean(tab?.hasAttribute?.("zen-empty-tab") || tab?.hasAttribute?.("glance-id"));
}

function isLoaded(tab) {
  return Boolean(tab) && !isPlaceholderOrGlance(tab) && !tab.hasAttribute("pending") && !!tab.linkedPanel;
}

function isCountedForMinimum(tab, config) {
  if (!isLoaded(tab)) return false;
  const protectEssentials = config ? config.protectEssentials : boolPref("protect-essentials", true);
  if (protectEssentials && tab.hasAttribute("zen-essential")) return false;
  const protectPinned = config ? config.protectPinned : boolPref("protect-pinned", true);
  if (protectPinned && tab.pinned) return false;
  return true;
}

function countLoadedForMinimum(tabs, config) {
  let count = 0;
  for (const tab of tabs) {
    if (isCountedForMinimum(tab, config)) count++;
  }
  return count;
}

function stampTabAndSplit(tab, now) {
  if (!tab) return;
  for (const member of splitGroupTabs(tab)) {
    lastActive.set(member, now);
    declinedUntil.delete(member);
  }
}

function rememberSelection() {
  const now = Date.now();
  if (previousTab) {
    stampTabAndSplit(previousTab, now);
  }
  previousTab = gBrowser.selectedTab;
  if (previousTab) {
    stampTabAndSplit(previousTab, now);
  }
}

function isProtectedTab(tab) {
  return tab?.getAttribute?.(PROTECTED) === "true";
}

function setTabProtected(tab, protect) {
  if (!tab) return;
  if (protect) {
    tab.setAttribute(PROTECTED, "true");
  } else {
    tab.removeAttribute(PROTECTED);
  }
  if (!boolPref("persist-protection", true)) return;
  try {
    const ss = getSessionStore();
    if (!ss) return;
    if (protect) {
      ss.setCustomTabValue?.(tab, PROTECTED_SS_KEY, "true");
    } else {
      ss.deleteCustomTabValue?.(tab, PROTECTED_SS_KEY);
    }
  } catch (error) {
    debug("Could not persist tab protection state:", error);
  }
}

function hydrateProtectedTab(tab) {
  if (!tab || !boolPref("persist-protection", true)) return;
  try {
    const ss = getSessionStore();
    if (ss?.getCustomTabValue?.(tab, PROTECTED_SS_KEY) === "true") {
      tab.setAttribute(PROTECTED, "true");
    }
  } catch (error) {
    debug("Could not restore persisted tab protection state:", error);
  }
}

function onTabOpen(event) {
  const tab = event.target;
  if (!tab) return;
  lastActive.set(tab, Date.now());
  hydrateProtectedTab(tab);
}

function onTabClose(event) {
  if (event.target === previousTab) {
    previousTab = null;
  }
}

function onTabAttrModified(event) {
  const tab = event.target;
  const changed = event.detail?.changed;
  if (!tab || !Array.isArray(changed)) return;
  const now = Date.now();
  for (const attr of changed) {
    if (MEDIA_ATTRS.has(attr) && !tab.hasAttribute(attr)) {
      // Restart idle timer when playback, PiP, or sharing stops.
      lastActive.set(tab, now);
      return;
    }
    if (attr === "pending" && !tab.hasAttribute("pending")) {
      // Tab was restored from unloaded state; start fresh idle clock.
      lastActive.set(tab, now);
      declinedUntil.delete(tab);
      return;
    }
  }
}

function onTabBrowserDiscarded(event) {
  const tab = event.target;
  if (!tab) return;
  lastActive.delete(tab);
  declinedUntil.delete(tab);
}

function onTabRestored(event) {
  const tab = event.target;
  if (!tab) return;
  lastActive.set(tab, Date.now());
  declinedUntil.delete(tab);
  hydrateProtectedTab(tab);
}

function currentSpec(tab) {
  try {
    return tab?.linkedBrowser?.currentURI?.spec || "";
  } catch {
    return "";
  }
}

function hostnameFromSpec(spec) {
  try {
    if (!spec || /^(about|chrome|moz-extension|view-source|file|data|blob|javascript):/i.test(spec)) {
      return null;
    }
    return new URL(spec).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

function hostnameFor(tab) {
  return hostnameFromSpec(currentSpec(tab));
}

function normalizeWhitelistRule(entry) {
  let rule = String(entry ?? "").trim().toLowerCase();
  if (!rule) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rule)) {
    try {
      rule = new URL(rule).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else if (rule.startsWith("*.")) {
    const rest = rule.slice(2).split(/[/?#:]/)[0].replace(/\.$/, "");
    return rest ? { raw: `*.${rest}`, isWildcard: true, base: rest } : null;
  } else if (rule.startsWith("[")) {
    try {
      rule = new URL("http://" + rule).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    rule = rule.split(/[/?#:]/)[0];
  }
  rule = rule.replace(/\.$/, "");
  if (!rule) return null;
  return { raw: rule, isWildcard: false, base: rule };
}

function parseWhitelistRules(raw) {
  const rules = [];
  const seen = new Set();
  for (const entry of String(raw ?? "").split(/[,\n]+/)) {
    const normalized = normalizeWhitelistRule(entry);
    if (!normalized || seen.has(normalized.raw)) continue;
    seen.add(normalized.raw);
    rules.push(normalized);
  }
  return rules;
}

function matchWhitelistRules(hostname, rules) {
  if (!hostname) return null;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  for (const rule of rules) {
    if (rule.isWildcard) {
      if (host.endsWith("." + rule.base) && host !== rule.base) {
        return rule;
      }
    } else if (host === rule.base) {
      return rule;
    }
  }
  return null;
}

function getCompiledWhitelist() {
  const ownRaw = stringPref("whitelist");
  const respectZen = boolPref("respect-zen-excluded", true);
  const zenRaw = respectZen ? rawStringPref(ZEN_EXCLUDED_PREF) : "";
  if (
    whitelistCache &&
    whitelistCache.ownRaw === ownRaw &&
    whitelistCache.respectZen === respectZen &&
    whitelistCache.zenRaw === zenRaw
  ) {
    return whitelistCache;
  }
  whitelistCache = {
    ownRaw,
    respectZen,
    zenRaw,
    ownRules: parseWhitelistRules(ownRaw),
    zenRules: respectZen ? parseWhitelistRules(zenRaw) : [],
  };
  return whitelistCache;
}

function findWhitelistMatch(hostname, compiled = getCompiledWhitelist()) {
  const own = matchWhitelistRules(hostname, compiled.ownRules);
  if (own) return { source: "own", rule: own };
  const zen = matchWhitelistRules(hostname, compiled.zenRules);
  if (zen) return { source: "zen", rule: zen };
  return null;
}

function readEvalConfig() {
  return {
    prefVersion,
    protectEssentials: boolPref("protect-essentials", true),
    protectPinned: boolPref("protect-pinned", true),
    protectMultiselected: boolPref("protect-multiselected", true),
    protectMedia: boolPref("protect-media", true),
    protectDevtools: boolPref("protect-devtools", true),
    backgroundEnabled: boolPref("background-enabled", true),
    activeTimeout: numberPref("active-timeout", 30, 0),
    backgroundTimeout: numberPref("background-timeout", 10, 0),
    forceDiscard: boolPref("force-discard", false),
    whitelist: getCompiledWhitelist(),
  };
}

function updateWhitelistString(currentRaw, hostname, action) {
  const target = hostname.toLowerCase().replace(/\.$/, "");
  const entries = String(currentRaw ?? "")
    .split(/[,\n]+/)
    .map(entry => entry.trim())
    .filter(Boolean);
  if (action === "add") {
    const exists = entries.some(entry => {
      const normalized = normalizeWhitelistRule(entry);
      return normalized && !normalized.isWildcard && normalized.base === target;
    });
    if (!exists) entries.push(target);
  } else if (action === "remove") {
    return entries
      .filter(entry => {
        const normalized = normalizeWhitelistRule(entry);
        return !(normalized && !normalized.isWildcard && normalized.base === target);
      })
      .join(", ");
  }
  return entries.join(", ");
}

function workspaceIdFor(tab) {
  return (
    tab?.getAttribute?.("zen-workspace-id") ||
    tab?.closest?.("[zen-workspace-id]")?.getAttribute?.("zen-workspace-id") ||
    null
  );
}

function isBackgroundWorkspace(tab) {
  const workspace = workspaceIdFor(tab);
  const activeWorkspace = window.gZenWorkspaces?.activeWorkspace;
  return Boolean(tab.hidden || (workspace && activeWorkspace && workspace !== activeWorkspace));
}

function getLastActiveTimestamp(tab, now, mutate = true) {
  let last = lastActive.get(tab);
  const accessed = Number(tab.lastAccessed);
  if (Number.isFinite(accessed) && accessed > 0) {
    last = Math.max(last || 0, accessed);
  }
  if (!last || last > now) {
    last = now;
    if (mutate) {
      lastActive.set(tab, last);
    }
  }
  return last;
}

function isDeclinedOnCooldown(tab, now) {
  const entry = declinedUntil.get(tab);
  if (!entry) return false;
  if (entry.until <= now || entry.spec !== currentSpec(tab)) {
    declinedUntil.delete(tab);
    return false;
  }
  return true;
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  if (totalSeconds < 60) return "<1m";
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

function adjustTimestampsForSleepGap(tabs, now, intervalMs) {
  if (lastTickAt > 0) {
    const elapsed = now - lastTickAt;
    const threshold = Math.max(intervalMs * 2, 120_000);
    if (elapsed > threshold) {
      const sleepDelta = elapsed - intervalMs;
      for (const tab of tabs) {
        if (!isLoaded(tab)) continue;
        const prior = getLastActiveTimestamp(tab, lastTickAt, false);
        lastActive.set(tab, Math.min(now, prior + sleepDelta));
      }
      debug("Detected OS sleep/clock jump of", Math.round(sleepDelta / 1000), "s; shifted idle timestamps");
    }
  }
  lastTickAt = now;
}

function evaluateTab(tab, now, options = {}, config = readEvalConfig()) {
  const {
    ignoreTimeout = false,
    ignoreDeclineBackoff = false,
    activeWorkspaceOnly = false,
    mutate = true,
  } = options;

  const reject = (reason, label, extra = {}) => ({
    eligible: false,
    reason,
    label,
    lastActive: extra.lastActive ?? now,
    idleMs: extra.idleMs ?? 0,
    remainingMs: extra.remainingMs ?? 0,
    background: extra.background ?? false,
    whitelistMatch: extra.whitelistMatch ?? null,
  });

  if (tab.selected || tab === gBrowser.selectedTab) {
    return reject("selected", "Selected tab");
  }
  if (isPlaceholderOrGlance(tab)) {
    return reject("placeholder or glance", "Placeholder or Glance");
  }
  if (!isLoaded(tab)) {
    return reject("already unloaded", "Already unloaded");
  }
  // Zen sets zenModeActive on every tab shown in the current split or Glance.
  if (tab.linkedBrowser?.zenModeActive) {
    if (mutate) lastActive.set(tab, now);
    return reject("visible on screen", "Visible on screen");
  }
  if (tab.hasAttribute("busy")) {
    return reject("loading", "Currently loading");
  }
  if (isProtectedTab(tab)) {
    return reject("protected", "Protected by Tab Sleeper");
  }
  if (config.protectEssentials && tab.hasAttribute("zen-essential")) {
    return reject("essential", "Protected (Essential)");
  }
  if (config.protectPinned && tab.pinned) {
    return reject("pinned", "Protected (Pinned)");
  }
  if (
    config.protectMultiselected &&
    (tab.multiselected ||
      tab.hasAttribute("multiselected") ||
      tab.hasAttribute("split-view") ||
      splitGroup(tab))
  ) {
    return reject("split or multi-selected", "Protected (Split/Multi-selected)");
  }
  if (
    config.protectMedia &&
    (tab.soundPlaying ||
      tab.pictureinpicture ||
      tab.hasAttribute("soundplaying") ||
      tab.hasAttribute("pictureinpicture") ||
      tab.hasAttribute("sharing") ||
      tab.hasAttribute("webrtc"))
  ) {
    return reject("media or sharing", "Protected (Media/Sharing)");
  }
  if (config.protectDevtools && hasDevToolsOpen(tab)) {
    return reject("devtools open", "Protected (DevTools)");
  }

  const hostname = hostnameFor(tab);
  if (!hostname) {
    return reject("internal or unsupported URL", "Internal or unsupported URL");
  }

  const match = findWhitelistMatch(hostname, config.whitelist);
  if (match) {
    const label =
      match.source === "zen"
        ? `Excluded by Zen (${match.rule.raw})`
        : `Whitelisted (${match.rule.raw})`;
    return reject("whitelisted", label, { whitelistMatch: match });
  }

  if (!ignoreDeclineBackoff && isDeclinedOnCooldown(tab, now)) {
    return reject("recently declined", "Browser declined unload (cooling down)");
  }

  const background = isBackgroundWorkspace(tab);
  if (activeWorkspaceOnly && background) {
    return reject("other workspace", "In another workspace", { background });
  }
  if (background && !config.backgroundEnabled) {
    return reject("background workspaces disabled", "Background workspaces disabled", {
      background,
    });
  }

  const last = getLastActiveTimestamp(tab, now, mutate);
  const idleMs = Math.max(0, now - last);
  const timeout = background ? config.backgroundTimeout : config.activeTimeout;

  if (!ignoreTimeout) {
    if (timeout === 0) {
      return reject(
        "timeout disabled",
        background ? "Background timeout disabled (0m)" : "Active timeout disabled (0m)",
        { lastActive: last, idleMs, background }
      );
    }
    const remainingMs = timeout * 60_000 - idleMs;
    if (remainingMs > 0) {
      return reject("not idle long enough", `Sleeps in ~${formatDuration(remainingMs)}`, {
        lastActive: last,
        idleMs,
        remainingMs,
        background,
      });
    }
  }

  return {
    eligible: true,
    reason: null,
    label: "Eligible to sleep on next sweep",
    lastActive: last,
    idleMs,
    remainingMs: 0,
    background,
    whitelistMatch: null,
  };
}

// Zen unloads a whole split view as soon as one of its tabs is unloaded, so
// every loaded tab in a split is evaluated and flushed as a single atomic unit.
function evaluateUnit(tab, now, options = {}, config = readEvalConfig()) {
  const members = splitGroupTabs(tab).filter(isLoaded);
  if (!members.length) {
    return {
      eligible: false,
      reason: "already unloaded",
      label: "Already unloaded",
      tabs: [tab],
      primaryTab: tab,
      lastActive: now,
      allBackground: false,
      countedSize: 0,
    };
  }

  const selfEval = evaluateTab(tab, now, options, config);
  if (!selfEval.eligible) {
    return {
      eligible: false,
      reason: selfEval.reason,
      label: selfEval.label,
      tabs: members,
      primaryTab: tab,
      lastActive: selfEval.lastActive,
      allBackground: selfEval.background,
      countedSize: countLoadedForMinimum(members, config),
      whitelistMatch: selfEval.whitelistMatch,
    };
  }

  let newestActive = selfEval.lastActive;
  let allBackground = selfEval.background;

  for (const other of members) {
    if (other === tab) continue;
    const otherEval = evaluateTab(other, now, options, config);
    if (!otherEval.eligible) {
      return {
        eligible: false,
        reason: `split with a tab that must stay loaded (${otherEval.reason})`,
        label: `Split pane protected (${otherEval.label})`,
        tabs: members,
        primaryTab: tab,
        lastActive: Math.max(newestActive, otherEval.lastActive),
        allBackground: allBackground && otherEval.background,
        countedSize: countLoadedForMinimum(members, config),
      };
    }
    newestActive = Math.max(newestActive, otherEval.lastActive);
    allBackground = allBackground && otherEval.background;
  }

  return {
    eligible: true,
    reason: null,
    label: selfEval.label,
    tabs: members,
    primaryTab: tab,
    lastActive: newestActive,
    allBackground,
    countedSize: countLoadedForMinimum(members, config),
  };
}

function buildSortedCandidateUnits(tabs, now, options = {}, config = readEvalConfig()) {
  const seenGroups = new Set();
  const units = [];
  const logDebug = isDebugEnabled();
  for (const tab of tabs) {
    if (!isLoaded(tab)) continue;
    const group = splitGroup(tab);
    if (group) {
      if (seenGroups.has(group)) continue;
      seenGroups.add(group);
    }
    const unit = evaluateUnit(tab, now, options, config);
    if (!unit.eligible) {
      if (logDebug) debug("Skipped tab:", unit.reason, tab);
      continue;
    }
    units.push(unit);
  }
  // Evict background workspace tabs before active workspace tabs, and oldest-idle first.
  units.sort((a, b) => {
    if (a.allBackground !== b.allBackground) {
      return a.allBackground ? -1 : 1;
    }
    return a.lastActive - b.lastActive;
  });
  return units;
}

async function discardUnit(unit, evalOptions, floorTarget, config = readEvalConfig()) {
  for (const tab of unit.tabs) {
    await gBrowser.prepareDiscardBrowser(tab);
    if (stopped) return { aborted: true, discarded: false };
  }

  if (config.prefVersion !== prefVersion) {
    config = readEvalConfig();
  }

  const flushedAt = Date.now();
  let currentTabs = null;
  let loadedNow = null;

  if (floorTarget > 0) {
    currentTabs = allTabs();
    loadedNow = countLoadedForMinimum(currentTabs, config);
  }

  for (const tab of unit.tabs) {
    const open = currentTabs
      ? currentTabs.includes(tab)
      : typeof tab.isConnected === "boolean"
        ? tab.isConnected && !tab.closing && (!tab.ownerGlobal || tab.ownerGlobal === window)
        : (currentTabs = allTabs()).includes(tab);
    if (!open) {
      debug("Tab closed during state flush; skipping", tab);
      return loadedNow === null
        ? { aborted: false, discarded: false, discardedCount: 0 }
        : { aborted: false, discarded: false, loaded: loadedNow };
    }
  }

  const recheck = evaluateUnit(unit.primaryTab, flushedAt, evalOptions, config);
  if (!recheck.eligible || (loadedNow !== null && loadedNow - recheck.countedSize < floorTarget)) {
    debug("Tab or window changed during state flush; skipping", unit.primaryTab);
    return loadedNow === null
      ? { aborted: false, discarded: false, discardedCount: 0 }
      : { aborted: false, discarded: false, loaded: loadedNow };
  }

  const discarded = gBrowser.discardBrowser(unit.primaryTab, {
    forceDiscard: config.forceDiscard,
  });
  if (discarded) {
    debug("Unloaded tab(s):", unit.tabs);
  } else {
    const until = Date.now() + DECLINE_BACKOFF_MS;
    for (const tab of unit.tabs) {
      declinedUntil.set(tab, { until, spec: currentSpec(tab) });
    }
    debug("Browser declined to unload tab; cooling down:", unit.primaryTab);
  }

  const discardedCount = discarded
    ? Math.max(0, recheck.countedSize - countLoadedForMinimum(recheck.tabs, config))
    : 0;

  if (loadedNow !== null) {
    return {
      aborted: false,
      discarded: Boolean(discarded),
      loaded: Math.max(0, loadedNow - discardedCount),
    };
  }
  return {
    aborted: false,
    discarded: Boolean(discarded),
    discardedCount,
  };
}

async function sweep(options = {}) {
  const { manual = false, ignoreTimeout = false, activeWorkspaceOnly = false } = options;
  if (sweeping || stopped) return;
  if (!manual && paused) {
    debug("Sweep skipped: auto-unloading is paused");
    return;
  }
  if (!manual && boolPref("ignore-private", true) && isPrivateWindow()) {
    debug("Sweep skipped: private browsing window");
    return;
  }
  if (
    typeof gBrowser.prepareDiscardBrowser !== "function" ||
    typeof gBrowser.discardBrowser !== "function"
  ) {
    reportOnce(
      "This browser version lacks the functions needed to unload tabs safely; nothing is unloaded"
    );
    return;
  }

  sweeping = true;
  try {
    const tabs = allTabs();
    const now = Date.now();
    const intervalMs = Math.min(numberPref("sweep-interval", 60, 1) * 1000, 2147483647);
    if (!ignoreTimeout) {
      adjustTimestampsForSleepGap(tabs, now, intervalMs);
    }

    let config = readEvalConfig();
    let loaded = countLoadedForMinimum(tabs, config);
    const minimum =
      manual && ignoreTimeout && activeWorkspaceOnly
        ? 0
        : Math.floor(numberPref("minimum-loaded", 5, 0));
    debug("Sweep started:", loaded, "counted loaded tabs (minimum:", minimum, ")");

    const evalOptions = {
      ignoreTimeout,
      ignoreDeclineBackoff: manual,
      activeWorkspaceOnly,
      mutate: true,
    };

    const runPass = async (units, passOptions, floorTarget) => {
      for (const unit of units) {
        if (floorTarget > 0 && loaded <= floorTarget) {
          debug("Loaded tab floor reached:", floorTarget);
          break;
        }
        if (floorTarget > 0 && loaded - unit.countedSize < floorTarget) {
          debug("Skipping split group that would drop below floor:", floorTarget, unit.primaryTab);
          continue;
        }
        try {
          if (config.prefVersion !== prefVersion) {
            config = readEvalConfig();
          }
          const result = await discardUnit(unit, passOptions, floorTarget, config);
          if (result.aborted) return true;
          if (typeof result.loaded === "number") {
            loaded = result.loaded;
          } else if (typeof result.discardedCount === "number") {
            loaded = Math.max(0, loaded - result.discardedCount);
          }
        } catch (error) {
          reportOnce(`Could not unload a tab: ${error}`, unit.primaryTab, error);
        }
      }
      return false;
    };

    const primaryUnits = buildSortedCandidateUnits(tabs, now, evalOptions, config);
    if (await runPass(primaryUnits, evalOptions, minimum)) return;

    // Optional hard cap: trim oldest eligible tabs when loaded count exceeds max-loaded.
    const maxLoaded = Math.floor(numberPref("max-loaded", 0, 0));
    if (!ignoreTimeout && !activeWorkspaceOnly && maxLoaded > 0) {
      const capTarget = Math.max(maxLoaded, minimum);
      if (config.prefVersion !== prefVersion) {
        config = readEvalConfig();
      }
      const refreshedTabs = minimum === 0 ? allTabs() : null;
      if (refreshedTabs) {
        loaded = countLoadedForMinimum(refreshedTabs, config);
      }
      if (loaded > capTarget) {
        const currentTabs = refreshedTabs || allTabs();
        const capOptions = { ...evalOptions, ignoreTimeout: true };
        const capUnits = buildSortedCandidateUnits(currentTabs, Date.now(), capOptions, config);
        debug("Max-loaded cap active:", loaded, ">", capTarget);
        await runPass(capUnits, capOptions, capTarget);
      }
    }
  } catch (error) {
    reportOnce(`Sweep failed: ${error}`, error);
  } finally {
    sweeping = false;
  }
}

function resetTimer() {
  window.clearInterval(timer);
  const seconds = numberPref("sweep-interval", 60, 1);
  timer = window.setInterval(() => sweep(), Math.min(seconds * 1000, 2147483647));
}

function updateDimming() {
  const dim = boolPref("dim-unloaded", true);
  document.documentElement.toggleAttribute(DIM, dim);
  if (dim) {
    try {
      if (Services.prefs.getBoolPref("browser.tabs.fadeOutUnloadedTabs", false)) {
        debug(
          "Both zen-tab-sleeper.dim-unloaded and browser.tabs.fadeOutUnloadedTabs are enabled; tabs may appear extra dim."
        );
      }
    } catch {
      // Ignore if pref is absent.
    }
  }
}

function onPrefChanged(_subject, _topic, name) {
  prefVersion++;
  if (name === PREF + "sweep-interval") resetTimer();
  if (name === PREF + "dim-unloaded") updateDimming();
  if (name === PREF + "debug") debugEnabled = null;
  if (name === PREF + "whitelist" || name === PREF + "respect-zen-excluded") {
    whitelistCache = null;
  }
}

function onZenExcludedPrefChanged() {
  prefVersion++;
  whitelistCache = null;
}

function contextTab() {
  return window.TabContextMenu?.contextTab || gBrowser.contextTab;
}

function getTabStatusLabel(tab) {
  if (paused) return "Status: Auto-unloading paused";
  if (boolPref("ignore-private", true) && isPrivateWindow()) {
    return "Status: Disabled in Private Window";
  }
  if (!tab) return "Status: No tab selected";
  const unit = evaluateUnit(tab, Date.now(), { mutate: false });
  return `Status: ${unit.label}`;
}

function onSubmenuShowing(event) {
  if (event.target !== submenuPopup) return;
  const tab = contextTab();
  const statusItem = document.getElementById("zen-sleeper-status");
  const protectItem = document.getElementById("zen-sleeper-protect");
  const whitelistItem = document.getElementById("zen-sleeper-whitelist");
  const pauseItem = document.getElementById("zen-sleeper-pause");

  if (statusItem) {
    statusItem.setAttribute("label", getTabStatusLabel(tab));
  }
  if (protectItem) {
    protectItem.disabled = !tab;
    // Presence, not value: menuitem[checked] > .menu-icon draws the tick for checked="false" too.
    protectItem.toggleAttribute("checked", isProtectedTab(tab));
  }
  if (pauseItem) {
    pauseItem.toggleAttribute("checked", paused);
  }
  if (whitelistItem) {
    const hostname = tab ? hostnameFor(tab) : null;
    if (!hostname) {
      whitelistItem.disabled = true;
      whitelistItem.setAttribute("label", "Whitelist Domain (unavailable)");
    } else {
      const match = findWhitelistMatch(hostname);
      if (match && match.source === "own" && !match.rule.isWildcard) {
        whitelistItem.disabled = false;
        whitelistItem.setAttribute("label", `Remove ${hostname} from Whitelist`);
      } else if (match) {
        whitelistItem.disabled = true;
        const prefix = match.source === "zen" ? "Excluded by Zen" : "Whitelisted by";
        whitelistItem.setAttribute("label", `${prefix} ${match.rule.raw}`);
      } else {
        whitelistItem.disabled = false;
        whitelistItem.setAttribute("label", `Whitelist ${hostname}`);
      }
    }
  }
}

function createMenuItem(id, label, command, options = {}) {
  const item = document.createXULElement("menuitem");
  item.id = id;
  item.setAttribute("label", label);
  if (options.type) item.setAttribute("type", options.type);
  if (options.disabled) item.disabled = true;
  if (command) item.addEventListener("command", command);
  return item;
}

function installMenu() {
  tabContextMenu = document.getElementById("tabContextMenu");
  if (!tabContextMenu) return;

  for (const id of MENU_IDS) {
    document.getElementById(id)?.remove();
  }

  const separator = document.createXULElement("menuseparator");
  separator.id = MENU_IDS[0];

  const menuEl = document.createXULElement("menu");
  menuEl.id = MENU_IDS[1];
  menuEl.setAttribute("label", "Tab Sleeper");

  submenuPopup = document.createXULElement("menupopup");
  submenuPopup.id = "zen-sleeper-popup";

  submenuPopup.appendChild(
    createMenuItem("zen-sleeper-status", "Status: Checking...", null, { disabled: true })
  );
  submenuPopup.appendChild(document.createXULElement("menuseparator"));
  submenuPopup.appendChild(
    createMenuItem(
      "zen-sleeper-protect",
      "Protect Tab from Auto-Unload",
      () => {
        const tab = contextTab();
        if (!tab) return;
        setTabProtected(tab, !isProtectedTab(tab));
      },
      { type: "checkbox" }
    )
  );
  submenuPopup.appendChild(
    createMenuItem("zen-sleeper-whitelist", "Whitelist Domain", () => {
      const tab = contextTab();
      const hostname = tab && hostnameFor(tab);
      if (!hostname) return;
      const match = findWhitelistMatch(hostname);
      const current = stringPref("whitelist");
      if (match && match.source === "own" && !match.rule.isWildcard) {
        Services.prefs.setStringPref(
          PREF + "whitelist",
          updateWhitelistString(current, hostname, "remove")
        );
      } else if (!match) {
        Services.prefs.setStringPref(
          PREF + "whitelist",
          updateWhitelistString(current, hostname, "add")
        );
      }
      whitelistCache = null;
    })
  );
  submenuPopup.appendChild(document.createXULElement("menuseparator"));
  submenuPopup.appendChild(
    createMenuItem(
      "zen-sleeper-pause",
      "Pause Auto-Unloading",
      () => {
        paused = !paused;
        debug(paused ? "Auto-unloading paused" : "Auto-unloading resumed");
      },
      { type: "checkbox" }
    )
  );
  submenuPopup.appendChild(
    createMenuItem("zen-sleeper-sweep", "Sweep Idle Tabs Now", () => {
      sweep({ manual: true });
    })
  );
  submenuPopup.appendChild(
    createMenuItem("zen-sleeper-unload-workspace", "Unload Other Tabs in Workspace", () => {
      sweep({ manual: true, ignoreTimeout: true, activeWorkspaceOnly: true });
    })
  );

  submenuPopup.addEventListener("popupshowing", onSubmenuShowing);
  menuEl.appendChild(submenuPopup);
  tabContextMenu.appendChild(separator);
  tabContextMenu.appendChild(menuEl);
}

function start() {
  if (started || stopped || !window.gBrowser?.tabContainer) return;
  started = true;
  if (waitingForStartup) {
    Services.obs.removeObserver(onStartup, "browser-delayed-startup-finished");
    waitingForStartup = false;
  }
  window.removeEventListener("load", start);

  const now = Date.now();
  lastTickAt = now;
  previousTab = gBrowser.selectedTab;
  if (previousTab) {
    stampTabAndSplit(previousTab, now);
  }
  for (const tab of allTabs()) {
    hydrateProtectedTab(tab);
  }

  gBrowser.tabContainer.addEventListener("TabSelect", rememberSelection);
  gBrowser.tabContainer.addEventListener("TabOpen", onTabOpen);
  gBrowser.tabContainer.addEventListener("TabClose", onTabClose);
  gBrowser.tabContainer.addEventListener("TabAttrModified", onTabAttrModified);
  gBrowser.tabContainer.addEventListener("TabBrowserDiscarded", onTabBrowserDiscarded);
  gBrowser.tabContainer.addEventListener("SSTabRestored", onTabRestored);

  workspaceManager = window.gZenWorkspaces;
  workspaceManager?.addChangeListeners?.(rememberSelection);
  Services.prefs.addObserver(PREF, onPrefChanged);
  Services.prefs.addObserver(ZEN_EXCLUDED_PREF, onZenExcludedPrefChanged);

  installMenu();
  updateDimming();
  resetTimer();
}

function onStartup(subject) {
  if (subject === window) start();
}

function cleanup() {
  if (stopped) return;
  stopped = true;
  window.removeEventListener("load", start);
  window.removeEventListener("unload", cleanup);
  if (waitingForStartup) {
    Services.obs.removeObserver(onStartup, "browser-delayed-startup-finished");
    waitingForStartup = false;
  }
  if (!started) return;
  debugEnabled = null;
  window.clearInterval(timer);
  Services.prefs.removeObserver(PREF, onPrefChanged);
  Services.prefs.removeObserver(ZEN_EXCLUDED_PREF, onZenExcludedPrefChanged);
  gBrowser.tabContainer?.removeEventListener("TabSelect", rememberSelection);
  gBrowser.tabContainer?.removeEventListener("TabOpen", onTabOpen);
  gBrowser.tabContainer?.removeEventListener("TabClose", onTabClose);
  gBrowser.tabContainer?.removeEventListener("TabAttrModified", onTabAttrModified);
  gBrowser.tabContainer?.removeEventListener("TabBrowserDiscarded", onTabBrowserDiscarded);
  gBrowser.tabContainer?.removeEventListener("SSTabRestored", onTabRestored);
  workspaceManager?.removeChangeListeners?.(rememberSelection);
  submenuPopup?.removeEventListener("popupshowing", onSubmenuShowing);
  for (const id of MENU_IDS) {
    document.getElementById(id)?.remove();
  }
  document.documentElement?.removeAttribute(DIM);
}

if (typeof globalThis.__ZEN_TAB_SLEEPER_TEST_HOOK__ === "function") {
  globalThis.__ZEN_TAB_SLEEPER_TEST_HOOK__({
    parseNumberPref,
    normalizeWhitelistRule,
    parseWhitelistRules,
    matchWhitelistRules,
    updateWhitelistString,
    hostnameFromSpec,
    formatDuration,
    adjustTimestampsForSleepGap,
    evaluateTab,
    evaluateUnit,
    buildSortedCandidateUnits,
    sweep,
    start,
    cleanup,
    onSubmenuShowing,
    setTabProtected,
    isProtectedTab,
    isLoaded,
    isCountedForMinimum,
    setPaused(value) {
      paused = Boolean(value);
    },
    isPaused() {
      return paused;
    },
    setLastTickAt(value) {
      lastTickAt = value;
    },
    getLastActive(tab) {
      return lastActive.get(tab);
    },
    setLastActive(tab, value) {
      lastActive.set(tab, value);
    },
  });
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.addUnloadListener?.(cleanup);
  window.addEventListener("unload", cleanup, { once: true });
  if (window.gBrowserInit && !window.gBrowserInit.delayedStartupFinished) {
    Services.obs.addObserver(onStartup, "browser-delayed-startup-finished");
    waitingForStartup = true;
  } else if (window.gBrowser?.tabContainer) {
    start();
  } else {
    window.addEventListener("load", start, { once: true });
  }
}
