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
const PAGE = "data-zen-sleeper-page";
const DECLINE_BACKOFF_MS = 15 * 60_000;
const SPLIT_UNLOAD_GRACE_MS = 60_000;
const FLUSH_TIMEOUT_MS = 10_000;
const PAUSE_CLEAR_DELAY_MS = 2_000;
const STARTUP_TIMEOUT_MS = 10_000;
const RELOAD_STATE_PROP = "_zenTabSleeperReloadState";
const MEDIA_ATTRS = new Set(["soundplaying", "pictureinpicture", "sharing"]);
const MENU_IDS = ["zen-sleeper-separator", "zen-sleeper-menu"];

const lastActive = new WeakMap();
const declinedUntil = new WeakMap();
const splitUnloadStarted = new WeakMap();
const reported = new Set();

let timer;
let startupTimer;
let started = false;
let stopped = false;
let startupSettled = false;
let workspaceListenerAttached = false;
let previousTab = null;
let workspaceManager = null;
let tabContextMenu = null;
let submenuPopup = null;
let tabIdObserver = null;
let waitingForStartup = false;
let sweeping = false;
let pendingManualSweeps = [];
let lastTickAt = 0;
let activeIntervalMs = 0;
let gapIntervalMs = 0;
let hadOtherWindows = false;
let whitelistCache = null;
let debugEnabled = null;
let prefVersion = 0;
let cachedDevToolsShim;
let cachedPrivateBrowsingUtils;
let cachedSessionStore;
let cachedWebRTCUI;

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

function parseNumberPref(raw, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const value = String(raw ?? "").trim();
  if (!value) {
    return { value: fallback, valid: true };
  }
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum) {
    return { value: parsed, valid: true };
  }
  return { value: fallback, valid: false };
}

function numberPref(name, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const raw = stringPref(name, String(fallback));
  const result = parseNumberPref(raw, fallback, minimum, maximum);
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
        "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs"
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

function getWebRTCUI() {
  if (cachedWebRTCUI !== undefined) return cachedWebRTCUI;
  if (typeof window !== "undefined" && window.webrtcUI) {
    cachedWebRTCUI = window.webrtcUI;
    return cachedWebRTCUI;
  }
  try {
    if (typeof ChromeUtils !== "undefined" && ChromeUtils.importESModule) {
      cachedWebRTCUI = ChromeUtils.importESModule(
        "resource:///modules/webrtcUI.sys.mjs"
      ).webrtcUI;
      return cachedWebRTCUI;
    }
  } catch {
    // Ignore if webrtcUI is unavailable in this build.
  }
  cachedWebRTCUI = null;
  return null;
}

function getPrivateWindowState() {
  try {
    const utils = getPrivateBrowsingUtils();
    if (typeof utils?.isWindowPrivate !== "function") return null;
    return Boolean(utils.isWindowPrivate(window));
  } catch {
    return null;
  }
}

function hasDevToolsOpen(tab) {
  try {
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

// Catches calls and data transfers that show no sharing or audio indicator.
function hasActiveWebRTC(tab) {
  try {
    const browser = tab.linkedBrowser;
    return Boolean(
      browser?.browsingContext?.currentWindowGlobal?.hasActivePeerConnections?.() ||
        getWebRTCUI()?.browserHasStreams?.(browser)
    );
  } catch {
    return false;
  }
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

// Zen's window sync gives each synced window its own copy of every tab, under
// the same id. Only one copy holds the page at a time.
function otherWindows() {
  try {
    return Array.from(Services.wm.getEnumerator("navigator:browser")).filter(
      win => win !== window && !win.closed && !win._zenClosingWindow
    );
  } catch (error) {
    debug("Could not list other browser windows:", error);
    return [];
  }
}

function tabCopies(tab, windows = null) {
  if (!tab?.id) return [];
  const others = windows ?? otherWindows();
  if (!others.length) return [];
  const copies = [];
  for (const win of others) {
    const copy = win.document?.getElementById(tab.id);
    if (copy && copy !== tab) copies.push(copy);
  }
  return copies;
}

function getTabCopies(tab, windows = null, copyCache = null) {
  if (!tab?.id) return [];
  if (copyCache?.has(tab)) return copyCache.get(tab);
  const copies = tabCopies(tab, windows);
  copyCache?.set(tab, copies);
  return copies;
}

function isUnloadedAttr(tab) {
  return Boolean(tab?.hasAttribute?.("pending") || tab?.hasAttribute?.("discarded"));
}

// Whether this window's copy is the one with the live page.
function holdsPage(tab) {
  if (!tab.linkedPanel || isUnloadedAttr(tab)) return false;
  const spec = currentSpec(tab);
  return Boolean(spec) && spec !== "about:blank";
}

// True when this copy holds a live page or is actively selected/loading (not unloaded).
function isCopyLoadedOrLoading(tab) {
  if (holdsPage(tab)) return true;
  if (!tab.linkedPanel || isUnloadedAttr(tab)) return false;
  return Boolean(tab.selected || tab.hasAttribute("busy"));
}

function findPageHolder(tab, windows = null) {
  if (!tab?.id) return null;
  const others = windows ?? otherWindows();
  for (const win of others) {
    const copy = win.document?.getElementById(tab.id);
    if (copy && holdsPage(copy)) return { win, tab: copy };
  }
  return null;
}

// The tab's address, from whichever copy knows it.
function tabSpec(tab, windows = null) {
  const all = [tab, ...tabCopies(tab, windows)];
  const source =
    all.find(holdsPage) ?? all.find(copy => !["", "about:blank"].includes(currentSpec(copy)));
  return currentSpec(source ?? tab);
}

// Unloading and reloading do not reach the copies in other windows, so tell
// each one whether any window holds the page. The dimming follows this mark.
function markPageState(tab, windows = null, copyCache = null) {
  if (!tab) return;
  const copies = getTabCopies(tab, windows, copyCache);
  if (!copies.length) {
    if (tab.hasAttribute(PAGE)) tab.removeAttribute(PAGE);
    return;
  }
  const all = [tab, ...copies];
  let state = null;
  if (all.some(isCopyLoadedOrLoading)) state = "loaded";
  else if (all.some(isUnloadedAttr)) state = "unloaded";
  for (const copy of all) {
    if (state) {
      if (copy.getAttribute(PAGE) !== state) copy.setAttribute(PAGE, state);
    } else if (copy.hasAttribute(PAGE)) {
      copy.removeAttribute(PAGE);
    }
  }
}

// Pause covers every window. Each window object carries the flag, so it holds
// after the window that set it closes.
function isPaused() {
  return Boolean(window.zenTabSleeperPaused);
}

function setPaused(value) {
  const paused = Boolean(value);
  for (const win of [window, ...otherWindows()]) {
    if (win.zenTabSleeperPauseClearTimer !== undefined) {
      win.clearTimeout?.(win.zenTabSleeperPauseClearTimer);
      delete win.zenTabSleeperPauseClearTimer;
    }
    win.zenTabSleeperPaused = paused;
    win.zenTabSleeperUpdateMenuLabel?.();
  }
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
  return Boolean(
    tab?.hasAttribute?.("zen-empty-tab") ||
      tab?.hasAttribute?.("glance-id") ||
      tab?.hasAttribute?.("zen-glance-tab")
  );
}

// Zen unloads the other panes of a split view a little after the first one.
// Treat them as unloaded meanwhile, so the minimum-loaded floor holds.
function isAwaitingSplitUnload(tab) {
  const startedAt = splitUnloadStarted.get(tab);
  if (startedAt === undefined) return false;
  if (Date.now() - startedAt < SPLIT_UNLOAD_GRACE_MS) return true;
  splitUnloadStarted.delete(tab);
  return false;
}

function isLoaded(tab) {
  return (
    Boolean(tab) &&
    !isPlaceholderOrGlance(tab) &&
    !isUnloadedAttr(tab) &&
    !!tab.linkedPanel &&
    !isAwaitingSplitUnload(tab)
  );
}

// Zen also pins every Essential; those follow the Essentials preference.
function isPlainPinned(tab) {
  return Boolean(tab.pinned) && !tab.hasAttribute("zen-essential");
}

function isCountedForMinimum(tab, config, windows = null, copyCache = null) {
  if (!isLoaded(tab) || tab.hasAttribute("crashed")) return false;
  // Window sync leaves an unselected blank browser where a page moved to another window.
  if (currentSpec(tab) === "about:blank" && !tab.selected && getTabCopies(tab, windows, copyCache).length) {
    return false;
  }
  const protectEssentials = config ? config.protectEssentials : boolPref("protect-essentials", true);
  if (protectEssentials && tab.hasAttribute("zen-essential")) return false;
  const protectPinned = config ? config.protectPinned : boolPref("protect-pinned", true);
  if (protectPinned && isPlainPinned(tab)) return false;
  return true;
}

function countLoadedForMinimum(tabs, config, windows = null, copyCache = null) {
  let count = 0;
  for (const tab of tabs) {
    if (isCountedForMinimum(tab, config, windows, copyCache)) count++;
  }
  return count;
}

function touchTab(tab, now, windows = null, copyCache = null) {
  lastActive.set(tab, now);
  for (const copy of getTabCopies(tab, windows, copyCache)) {
    copy.zenTabSleeperLastActive = now;
  }
}

function stampTabAndSplit(tab, now, windows = null) {
  if (!tab) return;
  const others = windows ?? otherWindows();
  for (const member of splitGroupTabs(tab)) {
    lastActive.set(member, now);
    declinedUntil.delete(member);
    splitUnloadStarted.delete(member);
    // The page can move to another window's copy, and its idle time with it.
    for (const copy of tabCopies(member, others)) {
      copy.zenTabSleeperLastActive = now;
    }
  }
}

function rememberSelection() {
  try {
    const now = Date.now();
    const others = otherWindows();
    if (previousTab) {
      stampTabAndSplit(previousTab, now, others);
    }
    previousTab = gBrowser.selectedTab;
    if (previousTab) {
      hydrateProtectedTab(previousTab);
      stampTabAndSplit(previousTab, now, others);
      markPageState(previousTab, others);
    }
  } catch (error) {
    reportOnce("Workspace selection listener failed:", error);
  }
}

// Zen does not copy the mark to the tab copies it makes for a new window, so
// take it over from another window's copy. Also fall back to SessionStore when
// DOM hydration has not yet completed for restored lazy tabs.
function isProtectedTab(
  tab,
  { mutate = true, windows = null, copies = null, copyCache = null, persistProtection = null } = {}
) {
  if (!tab?.getAttribute) return false;
  if (tab.getAttribute(PROTECTED) === "true") return true;
  const shouldPersist =
    persistProtection !== null ? persistProtection : boolPref("persist-protection", true);
  if (shouldPersist) {
    try {
      const ss = getSessionStore();
      if (ss?.getCustomTabValue?.(tab, PROTECTED_SS_KEY) === "true") {
        if (mutate) {
          tab.setAttribute(PROTECTED, "true");
        }
        return true;
      }
    } catch (error) {
      debug("Could not read persisted tab protection state:", error);
    }
  }
  const tabCopyList = copies ?? getTabCopies(tab, windows, copyCache);
  if (!tabCopyList.some(copy => copy.getAttribute(PROTECTED) === "true")) return false;
  if (mutate) {
    markProtected(tab, true);
  }
  return true;
}

function setTabProtected(tab, protect) {
  if (!tab) return;
  for (const copy of [tab, ...tabCopies(tab)]) {
    markProtected(copy, protect);
  }
}

function markProtected(tab, protect) {
  if (protect) {
    tab.setAttribute(PROTECTED, "true");
  } else {
    tab.removeAttribute(PROTECTED);
  }
  try {
    const ss = getSessionStore();
    if (!ss) return;
    if (protect) {
      if (!boolPref("persist-protection", true)) return;
      ss.setCustomTabValue?.(tab, PROTECTED_SS_KEY, "true");
    } else {
      // Always clear stored protection on unprotect so re-enabling persistence cannot resurrect it.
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

// Zen moves a closing window's pages to the copies in another window, which
// may not have this window's protection marks or know what it was showing.
function handOverToOtherWindows(tabs, others) {
  if (!others.length) return;
  try {
    for (const tab of tabs) {
      const copies = tabCopies(tab, others);
      if (!copies.length) continue;
      if (tab.getAttribute(PROTECTED) === "true") {
        for (const copy of copies) {
          markProtected(copy, true);
        }
      }
      // Refresh surviving windows' page marks without counting the closing window.
      if (copies.length === 1) {
        if (copies[0].hasAttribute(PAGE)) copies[0].removeAttribute(PAGE);
      } else {
        let state = null;
        if (copies.some(isCopyLoadedOrLoading)) state = "loaded";
        else if (copies.some(isUnloadedAttr)) state = "unloaded";
        for (const copy of copies) {
          if (state) {
            if (copy.getAttribute(PAGE) !== state) copy.setAttribute(PAGE, state);
          } else if (copy.hasAttribute(PAGE)) {
            copy.removeAttribute(PAGE);
          }
        }
      }
    }
    stampTabAndSplit(gBrowser.selectedTab, Date.now(), others);
  } catch (error) {
    debug("Could not hand tab state to other windows:", error);
  }
}

function syncTabFromOtherWindows(tab, others = null) {
  if (!tab || stopped) return false;
  const windows = others ?? otherWindows();
  if (!windows.length) return false;
  if (!tabCopies(tab, windows).length) return false;
  isProtectedTab(tab, { mutate: true, windows });
  markPageState(tab, windows);
  return true;
}

function onTabOpen(event) {
  const tab = event.target;
  if (!tab) return;
  lastActive.set(tab, Date.now());
  hydrateProtectedTab(tab);
  const others = otherWindows();
  const synced = others.length ? syncTabFromOtherWindows(tab, others) : false;
  if (!synced && typeof queueMicrotask === "function") {
    // SessionStore swaps adopted tab values and Zen assigns synced tab IDs after TabOpen fires.
    queueMicrotask(() => {
      if (stopped || tab.closing || tab.isConnected === false) return;
      hydrateProtectedTab(tab);
      syncTabFromOtherWindows(tab);
    });
  }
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
  const others = changed.includes("busy") || changed.some(attr => MEDIA_ATTRS.has(attr))
    ? otherWindows()
    : null;
  if (changed.includes("busy")) {
    markPageState(tab, others);
  }
  const now = Date.now();
  for (const attr of changed) {
    if (MEDIA_ATTRS.has(attr) && !tab.hasAttribute(attr)) {
      // Restart idle timer when playback, PiP, or sharing stops.
      touchTab(tab, now, others);
    }
  }
}

function onTabBrowserDiscarded(event) {
  const tab = event.target;
  if (!tab) return;
  lastActive.delete(tab);
  declinedUntil.delete(tab);
  splitUnloadStarted.delete(tab);
  delete tab.zenTabSleeperLastActive;
  markPageState(tab);
}

function onTabRestored(event) {
  const tab = event.target;
  if (!tab) return;
  const now = Date.now();
  const others = otherWindows();
  lastActive.set(tab, now);
  declinedUntil.delete(tab);
  splitUnloadStarted.delete(tab);
  for (const copy of tabCopies(tab, others)) {
    copy.zenTabSleeperLastActive = now;
  }
  hydrateProtectedTab(tab);
  markPageState(tab, others);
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
    if (!spec) return null;
    const url = new URL(spec);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.hostname.toLowerCase().replace(/\.$/, "") || null;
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
  let isWildcard = false;
  if (rule.startsWith("*://")) {
    rule = "http://" + rule.slice(4);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rule)) {
    try {
      rule = new URL(rule).hostname.toLowerCase();
    } catch {
      return null;
    }
    if (rule.startsWith("*.")) {
      isWildcard = true;
      rule = rule.slice(2);
    }
  } else {
    if (rule.startsWith("*.")) {
      isWildcard = true;
      rule = rule.slice(2);
    }
    if (!rule || rule.includes("*")) return null;
    // Bare IPv6 literals (e.g. ::1, fe80::1) contain multiple colons and need brackets for URL().
    const colonCount = (rule.match(/:/g) || []).length;
    const candidate =
      !rule.startsWith("[") && colonCount >= 2 ? `[${rule.split(/[/?#]/)[0]}]` : rule;
    try {
      rule = new URL("http://" + candidate).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  rule = rule.replace(/\.$/, "");
  if (!rule || rule.includes("*")) return null;
  return isWildcard
    ? { raw: `*.${rule}`, isWildcard: true, base: rule }
    : { raw: rule, isWildcard: false, base: rule };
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
    protectSynced: boolPref("protect-synced", false),
    persistProtection: boolPref("persist-protection", true),
    backgroundEnabled: boolPref("background-enabled", true),
    activeTimeout: numberPref("active-timeout", 30, 0, 525_600),
    backgroundTimeout: numberPref("background-timeout", 10, 0, 525_600),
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

function isLocalBackgroundWorkspace(tab) {
  const workspace = workspaceIdFor(tab);
  const activeWorkspace = window.gZenWorkspaces?.activeWorkspace;
  if (workspace && activeWorkspace) {
    return workspace !== activeWorkspace;
  }
  return Boolean(tab.hidden);
}

function isBackgroundWorkspace(tab, windows = null) {
  const workspace = workspaceIdFor(tab);
  const activeWorkspace = window.gZenWorkspaces?.activeWorkspace;
  if (workspace && activeWorkspace) {
    if (workspace === activeWorkspace) return false;
    const others = windows ?? otherWindows();
    return !others.some(win => win.gZenWorkspaces?.activeWorkspace === workspace);
  }
  return Boolean(tab.hidden);
}

function getLastActiveTimestamp(tab, now, mutate = true) {
  let last = lastActive.get(tab);
  // Set when another window showed this tab; see stampTabAndSplit.
  if (tab.zenTabSleeperLastActive) {
    last = Math.max(last || 0, tab.zenTabSleeperLastActive);
  }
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
  if (!Number.isFinite(ms)) return "∞";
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
        const shifted = Math.min(now, prior + sleepDelta);
        lastActive.set(tab, shifted);
        if (tab.zenTabSleeperLastActive) {
          tab.zenTabSleeperLastActive = Math.min(now, tab.zenTabSleeperLastActive + sleepDelta);
        }
      }
      debug("Detected OS sleep/clock jump of", Math.round(sleepDelta / 1000), "s; shifted idle timestamps");
    }
  }
  lastTickAt = now;
  gapIntervalMs = activeIntervalMs;
}

function evaluateTab(tab, now, options = {}, config = readEvalConfig()) {
  const {
    ignoreTimeout = false,
    ignoreDeclineBackoff = false,
    activeWorkspaceOnly = false,
    mutate = true,
    windows = null,
    copyCache = null,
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
  const copies = getTabCopies(tab, windows, copyCache);
  if (copies.some(copy => copy.selected)) {
    return reject("selected in another window", "Selected in another window");
  }
  if (isPlaceholderOrGlance(tab)) {
    return reject("placeholder or glance", "Placeholder or Glance");
  }
  if (!isLoaded(tab)) {
    return reject("already unloaded", "Already unloaded");
  }
  if (tab.hasAttribute("crashed") || tab.linkedBrowser?.isRemoteBrowser === false) {
    return reject("not discardable", "Not discardable (non-remote or crashed)");
  }
  // Zen sets zenModeActive on every tab shown in the current split or Glance.
  if (tab.linkedBrowser?.zenModeActive) {
    if (mutate) touchTab(tab, now, windows, copyCache);
    return reject("visible on screen", "Visible on screen");
  }
  if (tab.hasAttribute("has-active-glance")) {
    if (mutate) touchTab(tab, now, windows, copyCache);
    return reject("active glance parent", "Visible behind Glance");
  }
  if (tab.hasAttribute("busy")) {
    return reject("loading", "Currently loading");
  }
  if (isProtectedTab(tab, { mutate, windows, copies, persistProtection: config.persistProtection })) {
    return reject("protected", "Protected by Tab Sleeper");
  }
  // Set by extensions through tabs.update({ autoDiscardable: false }).
  if (tab.undiscardable) {
    return reject("not discardable", "Protected (Not discardable)");
  }
  if (config.protectEssentials && tab.hasAttribute("zen-essential")) {
    return reject("essential", "Protected (Essential)");
  }
  if (config.protectPinned && isPlainPinned(tab)) {
    return reject("pinned", "Protected (Pinned)");
  }
  if (tab.hasAttribute?.("split-view") && !splitGroup(tab)) {
    return reject("split view group unavailable", "Protected (Split view)");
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
      tab.hasAttribute("sharing"))
  ) {
    return reject("media or sharing", "Protected (Media/Sharing)");
  }
  if (config.protectMedia && hasActiveWebRTC(tab)) {
    // Closing a connection fires no tab event, so keep the idle clock fresh.
    if (mutate) touchTab(tab, now, windows, copyCache);
    return reject("media or sharing", "Protected (Media/Sharing)");
  }
  if (config.protectDevtools && hasDevToolsOpen(tab)) {
    return reject("devtools open", "Protected (DevTools)");
  }
  // Opt-in workaround for Zen #17633: discarding a tab synced with another open window can revert history.
  if (config.protectSynced && copies.length > 0) {
    return reject("synced across windows", "Protected (Synced across windows)");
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

  if (activeWorkspaceOnly && isLocalBackgroundWorkspace(tab)) {
    return reject("other workspace", "In another workspace", { background: true });
  }
  const background = isBackgroundWorkspace(tab, windows);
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

  const windows = options.windows ?? null;
  const copyCache = options.copyCache ?? null;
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
      countedSize: countLoadedForMinimum(members, config, windows, copyCache),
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
        countedSize: countLoadedForMinimum(members, config, windows, copyCache),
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
    countedSize: countLoadedForMinimum(members, config, windows, copyCache),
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

function inspectDialogManager(manager) {
  if (!manager || typeof manager !== "object") {
    return { recognized: false, open: false };
  }
  if (typeof manager.hasDialogs === "boolean") {
    return { recognized: true, open: manager.hasDialogs };
  }
  if (Array.isArray(manager._dialogs)) {
    return { recognized: true, open: manager._dialogs.length > 0 };
  }
  return { recognized: false, open: false };
}

function hasOpenTabDialogs(browser) {
  if (!browser) return false;
  let box;
  try {
    box = browser.tabDialogBox;
  } catch (error) {
    reportOnce("Could not inspect tab dialog box; keeping tab loaded to be safe:", error);
    return true;
  }
  if (!box) return false;
  try {
    const tabMgr = inspectDialogManager(box._tabDialogManager);
    const contentMgr = inspectDialogManager(box._contentDialogManager);
    if (tabMgr.open || contentMgr.open) return true;
    if (!tabMgr.recognized && !contentMgr.recognized) {
      reportOnce(
        "Unrecognized TabDialogBox structure; keeping tabs with dialog boxes loaded to be safe"
      );
      return true;
    }
    return false;
  } catch (error) {
    reportOnce("Could not inspect open tab dialogs; keeping tab loaded to be safe:", error);
    return true;
  }
}

const TIMEOUT_SENTINEL = Symbol("timeout");

function withTimeout(promise, ms) {
  let timeoutId;
  const timeoutPromise = new Promise(resolve => {
    timeoutId = window.setTimeout(() => resolve(TIMEOUT_SENTINEL), ms);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    window.clearTimeout(timeoutId);
  });
}

// Check leave-page handlers before discarding: Zen force-discards split siblings,
// and Firefox's discardBrowser({ forceDiscard: true }) calls permitUnload("unload").
async function canUnloadQuietly(tabs) {
  for (const tab of tabs) {
    try {
      const browser = tab.linkedBrowser;
      if (!browser?.hasBeforeUnload) continue;
      if (typeof browser.asyncPermitUnload !== "function") return false;
      const result = await withTimeout(browser.asyncPermitUnload("dontUnload"), FLUSH_TIMEOUT_MS);
      if (result === TIMEOUT_SENTINEL) {
        debug("Timed out querying beforeunload state; cooling down:", tab);
        return false;
      }
      if (!result?.permitUnload) return false;
    } catch (error) {
      debug("Could not query beforeunload state; cooling down:", tab, error);
      return false;
    }
  }
  return true;
}

function backOff(tabs) {
  const until = Date.now() + DECLINE_BACKOFF_MS;
  for (const tab of tabs) {
    declinedUntil.set(tab, { until, spec: currentSpec(tab) });
  }
}

async function discardUnit(unit, evalOptions, floorTarget, config = readEvalConfig()) {
  // Check open dialogs before flushing to avoid unnecessary SessionStore IPC.
  if (!config.forceDiscard && unit.tabs.some(tab => hasOpenTabDialogs(tab.linkedBrowser))) {
    backOff(unit.tabs);
    debug("Tab has an open dialog; cooling down:", unit.primaryTab);
    return { aborted: false, discarded: false };
  }

  for (const tab of unit.tabs) {
    const flushResult = await withTimeout(gBrowser.prepareDiscardBrowser(tab), FLUSH_TIMEOUT_MS);
    if (stopped) return { aborted: true, discarded: false };
    if (flushResult === TIMEOUT_SENTINEL) {
      backOff(unit.tabs);
      reportOnce("Timed out waiting for a tab to flush state; skipping it for now", tab);
      return { aborted: false, discarded: false };
    }
  }

  if (config.prefVersion !== prefVersion) {
    config = readEvalConfig();
  }

  const quiet = await canUnloadQuietly(unit.tabs);
  if (stopped) return { aborted: true, discarded: false };
  if (!quiet) {
    backOff(unit.tabs);
    debug("Tab would prompt on unload; cooling down:", unit.primaryTab);
    return { aborted: false, discarded: false };
  }
  if (config.prefVersion !== prefVersion) {
    config = readEvalConfig();
  }

  // Firefox's discardBrowser checks tab-modal dialogs, not content-modal alert/confirm/prompt.
  if (!config.forceDiscard && unit.tabs.some(tab => hasOpenTabDialogs(tab.linkedBrowser))) {
    backOff(unit.tabs);
    debug("Tab has an open dialog; cooling down:", unit.primaryTab);
    return { aborted: false, discarded: false };
  }

  const flushedAt = Date.now();
  const others = otherWindows();
  const recheckCopyCache = new WeakMap();
  const recheckOptions = { ...evalOptions, windows: others, copyCache: recheckCopyCache };
  let currentTabs = null;
  let loadedNow = null;

  if (floorTarget > 0) {
    currentTabs = allTabs();
    loadedNow = countLoadedForMinimum(currentTabs, config, others, recheckCopyCache);
  }

  for (const tab of unit.tabs) {
    const tabGlobal = tab.documentGlobal ?? tab.ownerGlobal;
    const open = currentTabs
      ? currentTabs.includes(tab)
      : typeof tab.isConnected === "boolean"
        ? tab.isConnected && !tab.closing && (!tabGlobal || tabGlobal === window)
        : (currentTabs = allTabs()).includes(tab);
    if (!open) {
      debug("Tab closed during state flush; skipping", tab);
      return loadedNow === null
        ? { aborted: false, discarded: false, discardedCount: 0 }
        : { aborted: false, discarded: false, loaded: loadedNow };
    }
  }

  const recheck = evaluateUnit(unit.primaryTab, flushedAt, recheckOptions, config);
  if (recheck.tabs.some(tab => !unit.tabs.includes(tab))) {
    debug("Split view membership grew during state flush; skipping", unit.primaryTab);
    return loadedNow === null
      ? { aborted: false, discarded: false, discardedCount: 0 }
      : { aborted: false, discarded: false, loaded: loadedNow };
  }
  if (!recheck.eligible || (loadedNow !== null && loadedNow - recheck.countedSize < floorTarget)) {
    debug("Tab or window changed during state flush; skipping", unit.primaryTab);
    return loadedNow === null
      ? { aborted: false, discarded: false, discardedCount: 0 }
      : { aborted: false, discarded: false, loaded: loadedNow };
  }

  const recheckIsSplit = recheck.tabs.length > 1;
  const discarded = gBrowser.discardBrowser(unit.primaryTab, {
    forceDiscard: config.forceDiscard,
    skipOnClose: true,
  });
  if (discarded) {
    if (recheckIsSplit) {
      const startedAt = Date.now();
      for (const tab of recheck.tabs) {
        if (tab.linkedPanel && !isUnloadedAttr(tab)) splitUnloadStarted.set(tab, startedAt);
      }
    }
    debug("Unloaded tab(s):", recheck.tabs);
  } else {
    backOff(recheck.tabs);
    debug("Browser declined to unload tab; cooling down:", unit.primaryTab);
  }

  const discardedCount = discarded
    ? Math.max(0, recheck.countedSize - countLoadedForMinimum(recheck.tabs, config, others, recheckCopyCache))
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
  if (stopped) return;
  if (sweeping) {
    if (manual) {
      const intent = {
        manual: true,
        ignoreTimeout: Boolean(ignoreTimeout),
        activeWorkspaceOnly: Boolean(activeWorkspaceOnly),
      };
      const exists = pendingManualSweeps.some(
        queued =>
          queued.ignoreTimeout === intent.ignoreTimeout &&
          queued.activeWorkspaceOnly === intent.activeWorkspaceOnly
      );
      if (!exists) {
        pendingManualSweeps.push(intent);
      }
      debug("Queued manual sweep until in-flight sweep completes");
    } else {
      lastTickAt = Date.now();
      gapIntervalMs = activeIntervalMs;
    }
    return;
  }
  if (!manual && isPaused()) {
    lastTickAt = Date.now();
    const others = otherWindows();
    if (others.length) {
      for (const tab of allTabs()) markPageState(tab, others);
    }
    debug("Sweep skipped: auto-unloading is paused");
    return;
  }
  if (!manual && boolPref("ignore-private", true)) {
    const privateState = getPrivateWindowState();
    if (privateState === true) {
      lastTickAt = Date.now();
      debug("Sweep skipped: private browsing window");
      return;
    }
    if (privateState === null) {
      lastTickAt = Date.now();
      reportOnce(
        "Could not determine whether this window is private; skipping automatic sweeps while ignore-private is enabled"
      );
      return;
    }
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
    const others = otherWindows();
    const tabs = allTabs();
    const copyCache = new WeakMap();
    // Catches copies that no event reached, such as those in a new window.
    if (others.length > 0 || hadOtherWindows) {
      for (const tab of tabs) markPageState(tab, others, copyCache);
      hadOtherWindows = others.length > 0;
    }
    const now = Date.now();
    const intervalMs =
      Math.max(gapIntervalMs, activeIntervalMs) ||
      Math.min(numberPref("sweep-interval", 60, 1, 86_400) * 1000, 2147483647);
    if (!ignoreTimeout) {
      adjustTimestampsForSleepGap(tabs, now, intervalMs);
    }

    let config = readEvalConfig();
    let loaded = countLoadedForMinimum(tabs, config, others, copyCache);
    const minimum =
      manual && ignoreTimeout && activeWorkspaceOnly
        ? 0
        : Math.floor(numberPref("minimum-loaded", 5, 0, 100_000));
    debug("Sweep started:", loaded, "counted loaded tabs (minimum:", minimum, ")");

    const evalOptions = {
      ignoreTimeout,
      ignoreDeclineBackoff: manual,
      activeWorkspaceOnly,
      mutate: true,
      windows: others,
      copyCache,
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
    const maxLoaded = Math.floor(numberPref("max-loaded", 0, 0, 100_000));
    if (!ignoreTimeout && !activeWorkspaceOnly && maxLoaded > 0) {
      const capTarget = Math.max(maxLoaded, minimum);
      if (config.prefVersion !== prefVersion) {
        config = readEvalConfig();
      }
      const capOthers = otherWindows();
      const capCopyCache = new WeakMap();
      const currentTabs = allTabs();
      loaded = countLoadedForMinimum(currentTabs, config, capOthers, capCopyCache);
      if (loaded > capTarget) {
        const capOptions = {
          ...evalOptions,
          ignoreTimeout: true,
          windows: capOthers,
          copyCache: capCopyCache,
        };
        const capUnits = buildSortedCandidateUnits(currentTabs, Date.now(), capOptions, config);
        debug("Max-loaded cap active:", loaded, ">", capTarget);
        await runPass(capUnits, capOptions, capTarget);
      }
    }
  } catch (error) {
    reportOnce(`Sweep failed: ${error}`, error);
  } finally {
    sweeping = false;
    if (pendingManualSweeps.length > 0 && !stopped) {
      const next = pendingManualSweeps.shift();
      void sweep(next);
    }
  }
}

function resetTimer() {
  window.clearInterval(timer);
  const seconds = numberPref("sweep-interval", 60, 1, 86_400);
  const nextMs = Math.min(seconds * 1000, 2147483647);
  gapIntervalMs = Math.max(gapIntervalMs, activeIntervalMs, nextMs);
  activeIntervalMs = nextMs;
  timer = window.setInterval(() => sweep(), activeIntervalMs);
}

function updateDimming() {
  const dim = boolPref("dim-unloaded", true);
  document.documentElement.toggleAttribute(DIM, dim);
  if (dim) {
    try {
      const fadePending = Services.prefs.getBoolPref("browser.tabs.fadeOutUnloadedTabs", false);
      const fadeDiscarded = Services.prefs.getBoolPref(
        "browser.tabs.fadeOutExplicitlyUnloadedTabs",
        false
      );
      if (fadePending || fadeDiscarded) {
        debug(
          "Both zen-tab-sleeper.dim-unloaded and a native Firefox fade-out pref (browser.tabs.fadeOutUnloadedTabs / browser.tabs.fadeOutExplicitlyUnloadedTabs) are enabled; tabs may appear extra dim."
        );
      }
    } catch {
      // Ignore if pref is absent.
    }
  }
}

function onPrefChanged(_subject, _topic, name) {
  prefVersion++;
  if (name === PREF + "sweep-interval" && startupSettled) resetTimer();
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
  return window.TabContextMenu?.contextTab ?? null;
}

function getTabStatusLabel(tab, windows = null) {
  if (isPaused()) return "Status: Auto-unloading paused";
  if (boolPref("ignore-private", true)) {
    const privateState = getPrivateWindowState();
    if (privateState === true) {
      return "Status: Disabled in Private Window";
    }
    if (privateState === null) {
      return "Status: Disabled (Private Window check unavailable)";
    }
  }
  if (!tab) return "Status: No tab selected";
  if (tab.selected || tab === gBrowser.selectedTab) {
    return "Status: Selected tab";
  }
  if (isPlaceholderOrGlance(tab)) {
    return "Status: Placeholder or Glance";
  }
  if (tab.hasAttribute("busy")) {
    return "Status: Currently loading";
  }
  const others = windows ?? otherWindows();
  if (!holdsPage(tab) && others.length) {
    // The window that holds the page knows the tab's real state.
    const holder = findPageHolder(tab, others);
    if (holder) {
      if (holder.tab.selected) return "Status: Selected in another window";
      return holder.win.zenTabSleeperStatus?.(holder.tab) ?? "Status: Loaded in another window";
    }
    const copies = tabCopies(tab, others);
    if (copies.some(copy => copy.selected)) {
      return "Status: Selected in another window";
    }
    if (copies.some(copy => copy.hasAttribute?.("busy"))) {
      return "Status: Currently loading";
    }
    if (copies.some(isCopyLoadedOrLoading)) {
      return "Status: Loaded in another window";
    }
    if (copies.some(isUnloadedAttr)) {
      return "Status: Already unloaded";
    }
  }
  const config = readEvalConfig();
  const copyCache = new WeakMap();
  const unit = evaluateUnit(tab, Date.now(), { mutate: false, windows: others, copyCache }, config);
  if (unit.eligible) {
    const minimum = Math.floor(numberPref("minimum-loaded", 5, 0, 100_000));
    if (minimum > 0) {
      const loaded = countLoadedForMinimum(allTabs(), config, others, copyCache);
      if (loaded <= minimum || loaded - unit.countedSize < minimum) {
        return `Status: Idle, kept by minimum loaded (${minimum})`;
      }
    }
  } else if (unit.reason === "not idle long enough" || unit.reason === "timeout disabled") {
    const maxLoaded = Math.floor(numberPref("max-loaded", 0, 0, 100_000));
    if (maxLoaded > 0) {
      const minimum = Math.floor(numberPref("minimum-loaded", 5, 0, 100_000));
      const capTarget = Math.max(maxLoaded, minimum);
      const loaded = countLoadedForMinimum(allTabs(), config, others, copyCache);
      if (loaded > capTarget) {
        const capUnit = evaluateUnit(
          tab,
          Date.now(),
          { mutate: false, windows: others, copyCache, ignoreTimeout: true },
          config
        );
        if (capUnit.eligible && loaded - capUnit.countedSize >= capTarget) {
          return `Status: May trim on next sweep (max loaded: ${capTarget})`;
        }
      }
    }
  }
  return `Status: ${unit.label}`;
}

function updateMenuLabel() {
  const menuEl = document.getElementById(MENU_IDS[1]);
  if (!menuEl) return;
  menuEl.setAttribute("label", isPaused() ? "Tab Sleeper (Paused)" : "Tab Sleeper");
}

function onTabContextMenuShowing(event) {
  if (event.target !== tabContextMenu) return;
  updateMenuLabel();
}

function onSubmenuShowing(event) {
  if (event.target !== submenuPopup) return;
  const tab = contextTab();
  const others = otherWindows();
  const statusItem = document.getElementById("zen-sleeper-status");
  const protectItem = document.getElementById("zen-sleeper-protect");
  const whitelistItem = document.getElementById("zen-sleeper-whitelist");
  const pauseItem = document.getElementById("zen-sleeper-pause");

  if (statusItem) {
    statusItem.setAttribute("label", getTabStatusLabel(tab, others));
  }
  if (protectItem) {
    protectItem.disabled = !tab || isPlaceholderOrGlance(tab);
    // Presence, not value: menuitem[checked] > .menu-icon draws the tick for checked="false" too.
    protectItem.toggleAttribute("checked", isProtectedTab(tab, { mutate: false, windows: others }));
  }
  if (pauseItem) {
    pauseItem.toggleAttribute("checked", isPaused());
  }
  if (whitelistItem) {
    const hostname = tab ? hostnameFromSpec(tabSpec(tab, others)) : null;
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
      const hostname = tab && hostnameFromSpec(tabSpec(tab));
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
        setPaused(!isPaused());
        debug(isPaused() ? "Auto-unloading paused" : "Auto-unloading resumed");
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
  tabContextMenu.addEventListener("popupshowing", onTabContextMenuShowing);
  menuEl.appendChild(submenuPopup);
  tabContextMenu.appendChild(separator);
  tabContextMenu.appendChild(menuEl);
  updateMenuLabel();
}

function hydrateAllTabs() {
  try {
    const others = otherWindows();
    for (const tab of allTabs()) {
      hydrateProtectedTab(tab);
      if (others.length) {
        isProtectedTab(tab, { mutate: true, windows: others });
        markPageState(tab, others);
      }
    }
  } catch (error) {
    reportOnce("Could not hydrate tab state:", error);
  }
}

function saveReloadState(tabs) {
  const now = Date.now();
  const savedTabs = [];
  for (const tab of tabs) {
    if (!tab) continue;
    const state = {};
    const last = lastActive.get(tab);
    if (last !== undefined) state.lastActive = last;
    const declined = declinedUntil.get(tab);
    if (declined && declined.until > now) state.declinedUntil = declined;
    const splitStarted = splitUnloadStarted.get(tab);
    if (splitStarted !== undefined && now - splitStarted < SPLIT_UNLOAD_GRACE_MS) {
      state.splitUnloadStarted = splitStarted;
    }
    if (Object.keys(state).length > 0) {
      tab[RELOAD_STATE_PROP] = state;
      savedTabs.push(tab);
    }
  }
  return savedTabs;
}

function restoreReloadState(tabs) {
  const now = Date.now();
  for (const tab of tabs) {
    const state = tab?.[RELOAD_STATE_PROP];
    if (!state || typeof state !== "object") continue;
    if (typeof state.lastActive === "number" && Number.isFinite(state.lastActive)) {
      lastActive.set(tab, state.lastActive);
    }
    if (
      state.declinedUntil &&
      typeof state.declinedUntil.until === "number" &&
      state.declinedUntil.until > now
    ) {
      declinedUntil.set(tab, state.declinedUntil);
    }
    if (
      typeof state.splitUnloadStarted === "number" &&
      now - state.splitUnloadStarted < SPLIT_UNLOAD_GRACE_MS
    ) {
      splitUnloadStarted.set(tab, state.splitUnloadStarted);
    }
    delete tab[RELOAD_STATE_PROP];
  }
}

function attachWorkspaceListener() {
  if (stopped || workspaceListenerAttached) return;
  const manager = window.gZenWorkspaces;
  if (!manager?.addChangeListeners) return;
  workspaceManager = manager;
  workspaceManager.addChangeListeners(rememberSelection);
  workspaceListenerAttached = true;
}

function finishStartup({ fromPromise = false } = {}) {
  if (stopped) return;
  if (startupTimer !== undefined) {
    window.clearTimeout(startupTimer);
    startupTimer = undefined;
  }
  if (fromPromise) {
    const now = Date.now();
    previousTab = gBrowser.selectedTab;
    if (previousTab) {
      stampTabAndSplit(previousTab, now, otherWindows());
    }
    attachWorkspaceListener();
    hydrateAllTabs();
  }
  if (!startupSettled) {
    startupSettled = true;
    lastTickAt = Date.now();
    resetTimer();
  }
}

function onSessionRestoreReady() {
  if (stopped) return;
  attachWorkspaceListener();
  hydrateAllTabs();
}

function start() {
  if (started || stopped || !window.gBrowser?.tabContainer) return;
  if (typeof window.zenTabSleeperCleanup === "function" && window.zenTabSleeperCleanup !== cleanup) {
    window.zenTabSleeperCleanup({ windowClosing: false });
  }
  if (window.zenTabSleeperPauseClearTimer !== undefined) {
    window.clearTimeout(window.zenTabSleeperPauseClearTimer);
    delete window.zenTabSleeperPauseClearTimer;
  }
  started = true;
  window.zenTabSleeperCleanup = cleanup;
  if (waitingForStartup) {
    Services.obs.removeObserver(onStartup, "browser-delayed-startup-finished");
    waitingForStartup = false;
  }
  window.removeEventListener("load", start);

  const now = Date.now();
  const others = otherWindows();
  lastTickAt = now;
  restoreReloadState(allTabs());
  previousTab = gBrowser.selectedTab;
  if (previousTab) {
    stampTabAndSplit(previousTab, now, others);
  }
  hydrateAllTabs();
  if (others.some(win => win.zenTabSleeperPaused)) {
    window.zenTabSleeperPaused = true;
  }

  gBrowser.tabContainer.addEventListener("TabSelect", rememberSelection);
  gBrowser.tabContainer.addEventListener("TabOpen", onTabOpen);
  gBrowser.tabContainer.addEventListener("TabClose", onTabClose);
  gBrowser.tabContainer.addEventListener("TabAttrModified", onTabAttrModified);
  gBrowser.tabContainer.addEventListener("TabBrowserDiscarded", onTabBrowserDiscarded);
  gBrowser.tabContainer.addEventListener("SSTabRestored", onTabRestored);
  window.addEventListener("SSWindowStateReady", onSessionRestoreReady);
  window.addEventListener("SSWindowRestored", onSessionRestoreReady);

  const startupPromises = [];
  const ssRestored = getSessionStore()?.promiseAllWindowsRestored;
  if (typeof ssRestored?.then === "function") {
    startupPromises.push(ssRestored);
    ssRestored
      .then(() => {
        if (!stopped) {
          attachWorkspaceListener();
          hydrateAllTabs();
        }
      })
      .catch(() => {});
  }
  const wsInitialized = window.gZenWorkspaces?.promiseInitialized;
  if (typeof wsInitialized?.then === "function") {
    startupPromises.push(wsInitialized);
    wsInitialized
      .then(() => {
        if (!stopped) {
          attachWorkspaceListener();
          hydrateAllTabs();
        }
      })
      .catch(() => {});
  }

  // Zen assigns synced tab IDs after TabOpen, and TabAttrModified does not observe "id".
  if (typeof MutationObserver === "function") {
    try {
      tabIdObserver = new MutationObserver(records => {
        if (stopped) return;
        const updated = new Set();
        for (const record of records) {
          const target = record.target;
          if (
            target?.id &&
            (target.localName === "tab" || target.tagName?.toLowerCase?.() === "tab")
          ) {
            updated.add(target);
          }
        }
        if (!updated.size) return;
        const others = otherWindows();
        if (!others.length) return;
        for (const tab of updated) {
          if (tab.closing || tab.isConnected === false) continue;
          syncTabFromOtherWindows(tab, others);
        }
      });
      tabIdObserver.observe(gBrowser.tabContainer, {
        subtree: true,
        attributes: true,
        attributeFilter: ["id"],
      });
    } catch (error) {
      debug("Could not observe synced tab ID assignments:", error);
      tabIdObserver = null;
    }
  }

  attachWorkspaceListener();
  Services.prefs.addObserver(PREF, onPrefChanged);
  Services.prefs.addObserver(ZEN_EXCLUDED_PREF, onZenExcludedPrefChanged);

  window.zenTabSleeperStatus = getTabStatusLabel;
  window.zenTabSleeperUpdateMenuLabel = updateMenuLabel;
  installMenu();
  updateDimming();
  if (startupPromises.length === 0) {
    finishStartup({ fromPromise: false });
  } else {
    startupTimer = window.setTimeout(() => {
      startupTimer = undefined;
      finishStartup({ fromPromise: false });
    }, STARTUP_TIMEOUT_MS);
    Promise.allSettled(startupPromises).then(() => finishStartup({ fromPromise: true }));
  }
}

function onStartup(subject) {
  if (subject === window) start();
}

function onModUnload() {
  cleanup({ windowClosing: false });
}

function onWindowUnload() {
  cleanup({ windowClosing: true });
}

function cleanup({ windowClosing = true } = {}) {
  if (stopped) return;
  stopped = true;
  pendingManualSweeps = [];
  window.removeEventListener("load", start);
  window.removeEventListener("unload", onWindowUnload);
  if (waitingForStartup) {
    Services.obs.removeObserver(onStartup, "browser-delayed-startup-finished");
    waitingForStartup = false;
  }
  if (startupTimer !== undefined) {
    window.clearTimeout(startupTimer);
    startupTimer = undefined;
  }
  startupSettled = false;
  if (!started) return;
  let tabs = [];
  try {
    tabs = allTabs();
  } catch (error) {
    debug("Could not list tabs during cleanup:", error);
  }
  if (windowClosing) {
    handOverToOtherWindows(tabs, otherWindows());
  }
  debugEnabled = null;
  window.clearInterval(timer);
  activeIntervalMs = 0;
  gapIntervalMs = 0;
  hadOtherWindows = false;
  Services.prefs.removeObserver(PREF, onPrefChanged);
  Services.prefs.removeObserver(ZEN_EXCLUDED_PREF, onZenExcludedPrefChanged);
  gBrowser.tabContainer?.removeEventListener("TabSelect", rememberSelection);
  gBrowser.tabContainer?.removeEventListener("TabOpen", onTabOpen);
  gBrowser.tabContainer?.removeEventListener("TabClose", onTabClose);
  gBrowser.tabContainer?.removeEventListener("TabAttrModified", onTabAttrModified);
  gBrowser.tabContainer?.removeEventListener("TabBrowserDiscarded", onTabBrowserDiscarded);
  gBrowser.tabContainer?.removeEventListener("SSTabRestored", onTabRestored);
  window.removeEventListener("SSWindowStateReady", onSessionRestoreReady);
  window.removeEventListener("SSWindowRestored", onSessionRestoreReady);
  tabIdObserver?.disconnect();
  tabIdObserver = null;
  if (workspaceListenerAttached) {
    workspaceManager?.removeChangeListeners?.(rememberSelection);
    workspaceListenerAttached = false;
  }
  submenuPopup?.removeEventListener("popupshowing", onSubmenuShowing);
  tabContextMenu?.removeEventListener("popupshowing", onTabContextMenuShowing);
  previousTab = null;
  submenuPopup = null;
  tabContextMenu = null;
  workspaceManager = null;
  whitelistCache = null;
  for (const id of MENU_IDS) {
    document.getElementById(id)?.remove();
  }
  document.documentElement?.removeAttribute(DIM);
  if (window.zenTabSleeperPauseClearTimer !== undefined) {
    window.clearTimeout(window.zenTabSleeperPauseClearTimer);
    delete window.zenTabSleeperPauseClearTimer;
  }
  const savedReloadTabs = windowClosing ? [] : saveReloadState(tabs);
  if (windowClosing) {
    delete window.zenTabSleeperPaused;
  } else if (window.zenTabSleeperPaused || savedReloadTabs.length > 0) {
    // Keep Pause and per-tab runtime state alive across a Sine reload; if no new instance cancels this timer, the mod was disabled.
    window.zenTabSleeperPauseClearTimer = window.setTimeout(() => {
      delete window.zenTabSleeperPaused;
      for (const tab of savedReloadTabs) {
        delete tab[RELOAD_STATE_PROP];
      }
      delete window.zenTabSleeperPauseClearTimer;
    }, PAUSE_CLEAR_DELAY_MS);
  }
  if (window.zenTabSleeperCleanup === cleanup) {
    delete window.zenTabSleeperCleanup;
  }
  delete window.zenTabSleeperStatus;
  delete window.zenTabSleeperUpdateMenuLabel;
  for (const tab of tabs) {
    tab.removeAttribute(PAGE);
    delete tab.zenTabSleeperLastActive;
    if (windowClosing) {
      delete tab[RELOAD_STATE_PROP];
    }
  }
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
    setPaused,
    isPaused,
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
  window.addUnloadListener?.(onModUnload);
  window.addEventListener("unload", onWindowUnload, { once: true });
  if (window.gBrowserInit && !window.gBrowserInit.delayedStartupFinished) {
    Services.obs.addObserver(onStartup, "browser-delayed-startup-finished");
    waitingForStartup = true;
  } else if (window.gBrowser?.tabContainer) {
    start();
  } else {
    window.addEventListener("load", start, { once: true });
  }
}
