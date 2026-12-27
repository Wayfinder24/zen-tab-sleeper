/*
 * Copyright (c) 2026 Wayfinder24
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const SCRIPT_PATH = path.resolve(import.meta.dirname, "..", "zen-tab-sleeper.uc.mjs");
const SCRIPT_SOURCE = fs.readFileSync(SCRIPT_PATH, "utf8");

function createMockElement(tagName, registry) {
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const el = {
    tagName,
    disabled: false,
    parentNode: null,
    get id() {
      return attrs.get("id") || "";
    },
    set id(val) {
      if (attrs.get("id")) registry.delete(attrs.get("id"));
      attrs.set("id", val);
      if (val) registry.set(val, el);
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
      if (name === "id") registry.set(String(value), el);
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    removeAttribute(name) {
      if (name === "id" && attrs.has("id")) registry.delete(attrs.get("id"));
      attrs.delete(name);
    },
    toggleAttribute(name, force) {
      const next = force === undefined ? !attrs.has(name) : Boolean(force);
      if (next) attrs.set(name, "");
      else attrs.delete(name);
      return next;
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    remove() {
      if (el.id) registry.delete(el.id);
      for (const child of children) {
        if (child.id) registry.delete(child.id);
      }
      if (el.parentNode) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      }
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type, event = {}) {
      const evt = { target: el, ...event };
      for (const fn of listeners.get(type) ?? []) {
        fn(evt);
      }
    },
    children,
    listeners,
  };
  return el;
}

function createMockTab(opts = {}) {
  const attrs = new Map();
  if (opts.pending) attrs.set("pending", "true");
  if (opts.busy) attrs.set("busy", "true");
  if (opts.essential) attrs.set("zen-essential", "true");
  if (opts.empty) attrs.set("zen-empty-tab", "true");
  if (opts.glance) attrs.set("glance-id", "g1");
  if (opts.splitView) attrs.set("split-view", "true");
  if (opts.soundPlaying) attrs.set("soundplaying", "true");
  if (opts.pip) attrs.set("pictureinpicture", "true");
  if (opts.sharing) attrs.set("sharing", "true");
  if (opts.workspaceId) attrs.set("zen-workspace-id", opts.workspaceId);
  if (opts.protected) attrs.set("data-zen-sleeper-protected", "true");
  if (opts.devtoolsAttr) attrs.set("devtools-open", "true");

  const tab = {
    label: opts.label || opts.url || "tab",
    selected: Boolean(opts.selected),
    pinned: Boolean(opts.pinned),
    hidden: Boolean(opts.hidden),
    multiselected: Boolean(opts.multiselected),
    soundPlaying: Boolean(opts.soundPlaying),
    pictureinpicture: Boolean(opts.pip),
    linkedPanel: opts.linkedPanel === undefined ? (opts.pending ? "" : "panel-1") : opts.linkedPanel,
    lastAccessed: opts.lastAccessed ?? 0,
    group: opts.group ?? null,
    linkedBrowser: {
      currentURI: opts.url ? { spec: opts.url } : null,
      zenModeActive: Boolean(opts.zenModeActive),
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    closest(selector) {
      if (selector === "[zen-workspace-id]" && opts.ancestorWorkspaceId) {
        return { getAttribute: () => opts.ancestorWorkspaceId };
      }
      return null;
    },
  };
  return tab;
}

function createSplitGroup(tabs) {
  const group = {
    tabs,
    hasAttribute(name) {
      return name === "split-view-group";
    },
  };
  for (const t of tabs) {
    t.group = group;
    t.setAttribute("split-view", "true");
  }
  return group;
}

function createHarness(options = {}) {
  let now = options.startTime ?? 1_700_000_000_000;
  const prefs = new Map(Object.entries(options.prefs ?? {}));
  const prefObservers = new Map();
  const obsObservers = new Map();
  const registry = new Map();
  const customTabValues = new WeakMap();
  const preparedTabs = [];
  const discardedTabs = [];
  const consoleErrors = [];
  const consoleLogs = [];
  let intervalIdCounter = 1;
  const activeIntervals = new Map();
  const unloadListeners = [];
  let isPrivate = Boolean(options.isPrivate);
  const devToolsTabs = new Set(options.devToolsTabs ?? []);
  let devToolsInitialized = Boolean(options.devToolsInitialized);

  const documentElement = createMockElement("window", registry);
  const tabContextMenu = createMockElement("menupopup", registry);
  tabContextMenu.id = "tabContextMenu";
  const tabContainer = createMockElement("tabs", registry);

  const storedTabs = options.tabs ? [...options.tabs] : [];
  const activeWorkspace = options.activeWorkspace ?? "ws-1";

  const gBrowser = {
    get tabs() {
      return storedTabs.filter(
        t => !t.hidden && (!t.getAttribute("zen-workspace-id") || t.getAttribute("zen-workspace-id") === activeWorkspace)
      );
    },
    selectedTab: storedTabs.find(t => t.selected) || storedTabs[0] || null,
    contextTab: null,
    tabContainer,
    async prepareDiscardBrowser(tab) {
      preparedTabs.push(tab);
      if (options.onPrepareDiscard) {
        await options.onPrepareDiscard(tab);
      }
    },
    discardBrowser(tab, discardOpts) {
      if (options.declineTabs?.has(tab)) {
        return false;
      }
      discardedTabs.push({ tab, discardOpts });
      // Mirror Zen behavior: discarding one tab in a split group discards the whole split.
      const toDiscard = tab.group?.hasAttribute?.("split-view-group") ? tab.group.tabs : [tab];
      for (const member of toDiscard) {
        member.setAttribute("pending", "true");
        member.linkedPanel = "";
        tabContainer.dispatchEvent("TabBrowserDiscarded", { target: member });
      }
      return true;
    },
  };

  const gZenWorkspaces =
    options.disableZenWorkspaces
      ? undefined
      : {
          activeWorkspace,
          get allStoredTabs() {
            return storedTabs;
          },
          changeListeners: new Set(),
          addChangeListeners(fn) {
            this.changeListeners.add(fn);
          },
          removeChangeListeners(fn) {
            this.changeListeners.delete(fn);
          },
        };

  const SessionStore = {
    setCustomTabValue(tab, key, val) {
      if (!customTabValues.has(tab)) customTabValues.set(tab, new Map());
      customTabValues.get(tab).set(key, String(val));
    },
    getCustomTabValue(tab, key) {
      return customTabValues.get(tab)?.get(key) || "";
    },
    deleteCustomTabValue(tab, key) {
      customTabValues.get(tab)?.delete(key);
    },
  };

  const DevToolsShim = {
    isInitialized() {
      return devToolsInitialized;
    },
    hasToolboxForTab(tab) {
      return devToolsTabs.has(tab);
    },
  };

  const PrivateBrowsingUtils = {
    isWindowPrivate() {
      return isPrivate;
    },
  };

  const Services = {
    prefs: {
      getBoolPref(name, fallback) {
        return prefs.has(name) ? Boolean(prefs.get(name)) : fallback;
      },
      getStringPref(name, fallback = "") {
        return prefs.has(name) ? String(prefs.get(name)) : fallback;
      },
      setStringPref(name, value) {
        prefs.set(name, String(value));
        for (const [prefix, set] of prefObservers.entries()) {
          if (name.startsWith(prefix)) {
            for (const fn of set) fn(null, "nsPref:changed", name);
          }
        }
      },
      setBoolPref(name, value) {
        prefs.set(name, Boolean(value));
        for (const [prefix, set] of prefObservers.entries()) {
          if (name.startsWith(prefix)) {
            for (const fn of set) fn(null, "nsPref:changed", name);
          }
        }
      },
      addObserver(prefix, fn) {
        if (!prefObservers.has(prefix)) prefObservers.set(prefix, new Set());
        prefObservers.get(prefix).add(fn);
      },
      removeObserver(prefix, fn) {
        prefObservers.get(prefix)?.delete(fn);
      },
    },
    obs: {
      addObserver(fn, topic) {
        if (!obsObservers.has(topic)) obsObservers.set(topic, new Set());
        obsObservers.get(topic).add(fn);
      },
      removeObserver(fn, topic) {
        obsObservers.get(topic)?.delete(fn);
      },
    },
  };

  const document = {
    documentElement,
    getElementById(id) {
      return registry.get(id) || null;
    },
    createXULElement(tag) {
      return createMockElement(tag, registry);
    },
  };

  const windowListeners = new Map();
  const windowObj = {
    gBrowser,
    gZenWorkspaces,
    SessionStore,
    DevToolsShim,
    PrivateBrowsingUtils,
    TabContextMenu: { contextTab: null },
    gBrowserInit: { delayedStartupFinished: true },
    setInterval(fn, ms) {
      const id = intervalIdCounter++;
      activeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      activeIntervals.delete(id);
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
  };
  if (!options.omitAddUnloadListener) {
    windowObj.addUnloadListener = fn => unloadListeners.push(fn);
  }

  let api = null;
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  };

  const sandbox = {
    window: windowObj,
    document,
    gBrowser,
    Services,
    Date: FakeDate,
    URL,
    Set,
    Map,
    WeakMap,
    Array,
    Number,
    String,
    Boolean,
    Math,
    console: {
      log: (...args) => consoleLogs.push(args),
      error: (...args) => consoleErrors.push(args),
    },
    __ZEN_TAB_SLEEPER_TEST_HOOK__(exported) {
      api = exported;
    },
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(SCRIPT_SOURCE, sandbox, { filename: "zen-tab-sleeper.uc.mjs" });

  return {
    api,
    window: windowObj,
    document,
    gBrowser,
    gZenWorkspaces,
    Services,
    SessionStore,
    prefs,
    storedTabs,
    preparedTabs,
    discardedTabs,
    consoleErrors,
    consoleLogs,
    activeIntervals,
    unloadListeners,
    devToolsTabs,
    setDevToolsInitialized(v) {
      devToolsInitialized = v;
    },
    setPrivate(v) {
      isPrivate = v;
    },
    getNow: () => now,
    advanceTime(ms) {
      now += ms;
    },
    setNow(ts) {
      now = ts;
    },
  };
}

test("evicts background workspaces first and oldest-idle first (LRU)", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://active.example/", selected: true, workspaceId: "ws-1" });
  const activeNewer = createMockTab({ url: "https://a-new.example/", workspaceId: "ws-1", lastAccessed: start - 35 * min });
  const activeOlder = createMockTab({ url: "https://a-old.example/", workspaceId: "ws-1", lastAccessed: start - 90 * min });
  const bgNewer = createMockTab({ url: "https://b-new.example/", workspaceId: "ws-2", hidden: true, lastAccessed: start - 15 * min });
  const bgOlder = createMockTab({ url: "https://b-old.example/", workspaceId: "ws-2", hidden: true, lastAccessed: start - 45 * min });

  const h = createHarness({
    startTime: start,
    tabs: [selected, activeNewer, activeOlder, bgNewer, bgOlder],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "2",
      "zen-tab-sleeper.active-timeout": "30",
      "zen-tab-sleeper.background-timeout": "10",
    },
  });

  await h.api.sweep({ manual: true });

  // 5 loaded -> minimum 2 => should unload 3 tabs in exact order: bgOlder, bgNewer, activeOlder
  assert.deepEqual(
    h.discardedTabs.map(d => d.tab.linkedBrowser.currentURI.spec),
    [
      "https://b-old.example/",
      "https://b-new.example/",
      "https://a-old.example/",
    ]
  );
  assert.equal(activeNewer.hasAttribute("pending"), false);
  assert.equal(selected.hasAttribute("pending"), false);
});

test("Essentials and pinned tabs do not starve minimum-loaded regular tabs", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const ess1 = createMockTab({ url: "https://e1.example/", essential: true, lastAccessed: start - 60 * min });
  const ess2 = createMockTab({ url: "https://e2.example/", essential: true, lastAccessed: start - 60 * min });
  const pinned = createMockTab({ url: "https://p1.example/", pinned: true, lastAccessed: start - 60 * min });
  const empty = createMockTab({ url: "about:blank", empty: true });
  const reg1 = createMockTab({ url: "https://r1.example/", workspaceId: "ws-1", lastAccessed: start - 60 * min });
  const reg2 = createMockTab({ url: "https://r2.example/", workspaceId: "ws-1", lastAccessed: start - 50 * min });

  const h = createHarness({
    startTime: start,
    tabs: [selected, ess1, ess2, pinned, empty, reg1, reg2],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "2",
    },
  });

  await h.api.sweep({ manual: true });

  // Regular loaded tabs = 3 (selected, reg1, reg2). Minimum = 2 -> only reg1 (oldest) unloads.
  assert.equal(h.discardedTabs.length, 1);
  assert.equal(h.discardedTabs[0].tab, reg1);
  assert.equal(reg2.hasAttribute("pending"), false);
});

test("split view is flushed on all panes and never drops below minimum-loaded", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const splitA = createMockTab({ url: "https://split-a.example/", workspaceId: "ws-1", lastAccessed: start - 90 * min });
  const splitB = createMockTab({ url: "https://split-b.example/", workspaceId: "ws-1", lastAccessed: start - 80 * min });
  createSplitGroup([splitA, splitB]);
  const single = createMockTab({ url: "https://single.example/", workspaceId: "ws-1", lastAccessed: start - 40 * min });

  // 4 regular loaded tabs, minimum = 3:
  // Split group (size 2) would drop loaded to 2 (< 3), so it must be skipped and single (size 1) unloaded instead.
  const h = createHarness({
    startTime: start,
    tabs: [selected, splitA, splitB, single],
    prefs: {
      "zen-tab-sleeper.protect-multiselected": false,
      "zen-tab-sleeper.minimum-loaded": "3",
    },
  });

  await h.api.sweep({ manual: true });

  assert.equal(h.discardedTabs.length, 1);
  assert.equal(h.discardedTabs[0].tab, single);
  assert.equal(splitA.hasAttribute("pending"), false);
  assert.equal(splitB.hasAttribute("pending"), false);

  // Now lower minimum to 1: split group can unload, and BOTH panes must be flushed via prepareDiscardBrowser.
  h.Services.prefs.setStringPref("zen-tab-sleeper.minimum-loaded", "1");
  h.preparedTabs.length = 0;
  h.discardedTabs.length = 0;
  await h.api.sweep({ manual: true });

  assert.equal(h.preparedTabs.includes(splitA), true);
  assert.equal(h.preparedTabs.includes(splitB), true);
  assert.equal(h.discardedTabs.length, 1);
  assert.equal(splitA.hasAttribute("pending"), true);
  assert.equal(splitB.hasAttribute("pending"), true);
});

test("OS sleep/hibernate clock jump shifts idle timestamps so wake does not nuke tabs", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const working = createMockTab({ url: "https://work.example/", workspaceId: "ws-1", lastAccessed: start - 5 * min });

  const h = createHarness({
    startTime: start,
    tabs: [selected, working],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "1",
      "zen-tab-sleeper.active-timeout": "30",
      "zen-tab-sleeper.sweep-interval": "60",
    },
  });

  // Simulate PC sleeping for 2 hours, then waking and running a sweep.
  h.advanceTime(120 * min);
  await h.api.sweep();

  assert.equal(h.discardedTabs.length, 0);
  assert.equal(working.hasAttribute("pending"), false);

  // Now simulate normal awake time passing (26 more minutes -> total awake idle = 5 + 1 + 26 = 32m > 30m).
  for (let i = 0; i < 26; i++) {
    h.advanceTime(min);
    await h.api.sweep();
  }
  assert.equal(h.discardedTabs.length, 1);
  assert.equal(h.discardedTabs[0].tab, working);
});

test("declined discard applies cooldown backoff and clears on URL change", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const dirty = createMockTab({ url: "https://form.example/draft", workspaceId: "ws-1", lastAccessed: start - 60 * min });
  const declineTabs = new Set([dirty]);

  const h = createHarness({
    startTime: start,
    tabs: [selected, dirty],
    declineTabs,
    prefs: { "zen-tab-sleeper.minimum-loaded": "1" },
  });

  await h.api.sweep();
  assert.equal(h.preparedTabs.length, 1);
  assert.equal(h.discardedTabs.length, 0);

  // Next sweep 1 minute later should skip without calling prepareDiscardBrowser again.
  h.advanceTime(min);
  await h.api.sweep();
  assert.equal(h.preparedTabs.length, 1);

  // Changing URL clears cooldown and allows unloading once browser stops declining.
  dirty.linkedBrowser.currentURI.spec = "https://form.example/submitted";
  declineTabs.delete(dirty);
  h.advanceTime(min);
  await h.api.sweep();
  assert.equal(h.preparedTabs.length, 2);
  assert.equal(h.discardedTabs.length, 1);
});

test("media stop restarts idle timer via TabAttrModified grace period", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const video = createMockTab({
    url: "https://video.example/",
    workspaceId: "ws-1",
    soundPlaying: true,
    lastAccessed: start - 45 * min,
  });

  const h = createHarness({
    startTime: start,
    tabs: [selected, video],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "1",
      "zen-tab-sleeper.active-timeout": "30",
    },
  });

  // Playback pauses: soundplaying attribute removed.
  video.soundPlaying = false;
  video.removeAttribute("soundplaying");
  h.gBrowser.tabContainer.dispatchEvent("TabAttrModified", {
    target: video,
    detail: { changed: ["soundplaying"] },
  });

  h.advanceTime(min);
  await h.api.sweep();
  assert.equal(h.discardedTabs.length, 0);
});

test("0-minute timeout disables unloading for that scope instead of instant wipe", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const activeTab = createMockTab({ url: "https://a.example/", workspaceId: "ws-1", lastAccessed: start - 120 * min });
  const bgTab = createMockTab({ url: "https://b.example/", workspaceId: "ws-2", hidden: true, lastAccessed: start - 120 * min });

  const h = createHarness({
    startTime: start,
    tabs: [selected, activeTab, bgTab],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "1",
      "zen-tab-sleeper.active-timeout": "0",
      "zen-tab-sleeper.background-timeout": "10",
    },
  });

  await h.api.sweep({ manual: true });
  assert.equal(h.discardedTabs.length, 1);
  assert.equal(h.discardedTabs[0].tab, bgTab);
  assert.equal(activeTab.hasAttribute("pending"), false);
});

test("max-loaded cap trims oldest eligible tabs before timeout while respecting protections", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const t1 = createMockTab({ url: "https://t1.example/", workspaceId: "ws-1", lastAccessed: start - 5 * min });
  const t2 = createMockTab({ url: "https://t2.example/", workspaceId: "ws-1", lastAccessed: start - 3 * min });
  const t3 = createMockTab({ url: "https://t3.example/", workspaceId: "ws-1", lastAccessed: start - 1 * min });

  const h = createHarness({
    startTime: start,
    tabs: [selected, t1, t2, t3],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "1",
      "zen-tab-sleeper.max-loaded": "2",
      "zen-tab-sleeper.active-timeout": "60",
    },
  });

  await h.api.sweep();
  assert.deepEqual(
    h.discardedTabs.map(d => d.tab.linkedBrowser.currentURI.spec),
    ["https://t1.example/", "https://t2.example/"]
  );
  assert.equal(t3.hasAttribute("pending"), false);
});

test("protects DevTools tabs, Private windows, Zen excluded URLs, and nested folder workspace IDs", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const debugged = createMockTab({ url: "https://app.example/", workspaceId: "ws-1", lastAccessed: start - 60 * min });
  const zenExcluded = createMockTab({ url: "https://mail.proton.me/", workspaceId: "ws-1", lastAccessed: start - 60 * min });
  const folderBg = createMockTab({
    url: "https://folder.example/",
    ancestorWorkspaceId: "ws-2",
    lastAccessed: start - 15 * min,
  });

  const h = createHarness({
    startTime: start,
    tabs: [selected, debugged, zenExcluded, folderBg],
    devToolsInitialized: true,
    devToolsTabs: [debugged],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "1",
      "zen-tab-sleeper.active-timeout": "30",
      "zen-tab-sleeper.background-timeout": "10",
      "zen.tab-unloader.excluded-urls": "https://mail.proton.me/u/0/inbox",
    },
  });

  await h.api.sweep();
  assert.equal(h.discardedTabs.length, 1);
  assert.equal(h.discardedTabs[0].tab, folderBg);
  assert.equal(debugged.hasAttribute("pending"), false);
  assert.equal(zenExcluded.hasAttribute("pending"), false);

  // Private window skips automatic sweeps when ignore-private is true.
  const privTab = createMockTab({ url: "https://priv.example/", workspaceId: "ws-1", lastAccessed: start - 60 * min });
  const hPriv = createHarness({
    startTime: start,
    tabs: [selected, privTab],
    isPrivate: true,
    prefs: { "zen-tab-sleeper.minimum-loaded": "1" },
  });
  await hPriv.api.sweep();
  assert.equal(hPriv.discardedTabs.length, 0);
});

test("persists per-tab protection via SessionStore and restores on SSTabRestored", () => {
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const tab = createMockTab({ url: "https://keep.example/", workspaceId: "ws-1" });

  const h = createHarness({ tabs: [selected, tab] });
  h.api.setTabProtected(tab, true);
  assert.equal(tab.getAttribute("data-zen-sleeper-protected"), "true");
  assert.equal(h.SessionStore.getCustomTabValue(tab, "zen-tab-sleeper-protected"), "true");

  // Simulate attribute loss on restore, then SSTabRestored rehydrating it.
  tab.removeAttribute("data-zen-sleeper-protected");
  h.gBrowser.tabContainer.dispatchEvent("SSTabRestored", { target: tab });
  assert.equal(tab.getAttribute("data-zen-sleeper-protected"), "true");

  h.api.setTabProtected(tab, false);
  assert.equal(tab.hasAttribute("data-zen-sleeper-protected"), false);
  assert.equal(h.SessionStore.getCustomTabValue(tab, "zen-tab-sleeper-protected"), "");
});

test("submenu shows live status, toggles whitelist, toggles pause, and cleans up cleanly without addUnloadListener", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const tab = createMockTab({ url: "https://github.com/Wayfinder24/zen-tab-sleeper", workspaceId: "ws-1", lastAccessed: start - 10 * min });

  const h = createHarness({
    startTime: start,
    tabs: [selected, tab],
    omitAddUnloadListener: true,
    prefs: {
      "zen-tab-sleeper.active-timeout": "30",
      "zen-tab-sleeper.minimum-loaded": "1",
    },
  });

  const popup = h.document.getElementById("zen-sleeper-popup");
  assert.ok(popup);

  h.window.TabContextMenu.contextTab = tab;
  popup.dispatchEvent("popupshowing", { target: popup });

  const statusItem = h.document.getElementById("zen-sleeper-status");
  const whitelistItem = h.document.getElementById("zen-sleeper-whitelist");
  const pauseItem = h.document.getElementById("zen-sleeper-pause");

  assert.equal(statusItem.getAttribute("label"), "Status: Sleeps in ~20m");
  assert.equal(whitelistItem.getAttribute("label"), "Whitelist github.com");
  assert.equal(whitelistItem.disabled, false);

  // Click whitelist -> adds github.com
  whitelistItem.dispatchEvent("command");
  assert.equal(h.Services.prefs.getStringPref("zen-tab-sleeper.whitelist"), "github.com");

  popup.dispatchEvent("popupshowing", { target: popup });
  assert.equal(statusItem.getAttribute("label"), "Status: Whitelisted (github.com)");
  assert.equal(whitelistItem.getAttribute("label"), "Remove github.com from Whitelist");

  // Click again -> removes github.com
  whitelistItem.dispatchEvent("command");
  assert.equal(h.Services.prefs.getStringPref("zen-tab-sleeper.whitelist"), "");

  // Toggle pause -> skips automatic sweeps
  pauseItem.dispatchEvent("command");
  assert.equal(h.api.isPaused(), true);
  h.advanceTime(60 * min);
  await h.api.sweep();
  assert.equal(h.discardedTabs.length, 0);

  // Cleanup removes menu, separator, intervals, and dim attribute
  h.api.cleanup();
  assert.equal(h.document.getElementById("zen-sleeper-menu"), null);
  assert.equal(h.document.getElementById("zen-sleeper-separator"), null);
  assert.equal(h.activeIntervals.size, 0);
});

test("submenu checkmarks follow state by attribute presence, never checked=\"false\"", () => {
  const start = 1_700_000_000_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const tab = createMockTab({ url: "https://example.org/", workspaceId: "ws-1", lastAccessed: start - 1000 });

  const h = createHarness({
    startTime: start,
    tabs: [selected, tab],
    prefs: { "zen-tab-sleeper.minimum-loaded": "1" },
  });

  const popup = h.document.getElementById("zen-sleeper-popup");
  const protectItem = h.document.getElementById("zen-sleeper-protect");
  const pauseItem = h.document.getElementById("zen-sleeper-pause");

  h.window.TabContextMenu.contextTab = tab;
  popup.dispatchEvent("popupshowing", { target: popup });

  // Firefox draws the tick on [checked] presence (toolkit menu.css: menuitem[checked] > .menu-icon),
  // so an unchecked item must not carry the attribute at all — checked="false" still shows a tick.
  assert.equal(protectItem.hasAttribute("checked"), false);
  assert.equal(pauseItem.hasAttribute("checked"), false);

  protectItem.dispatchEvent("command");
  popup.dispatchEvent("popupshowing", { target: popup });
  assert.equal(protectItem.hasAttribute("checked"), true);
  assert.equal(pauseItem.hasAttribute("checked"), false);

  pauseItem.dispatchEvent("command");
  popup.dispatchEvent("popupshowing", { target: popup });
  assert.equal(pauseItem.hasAttribute("checked"), true);
  assert.equal(protectItem.hasAttribute("checked"), true);

  pauseItem.dispatchEvent("command");
  popup.dispatchEvent("popupshowing", { target: popup });
  assert.equal(pauseItem.hasAttribute("checked"), false);

  protectItem.dispatchEvent("command");
  popup.dispatchEvent("popupshowing", { target: popup });
  assert.equal(protectItem.hasAttribute("checked"), false);
});

test("whitelist normalizes URLs, supports wildcards and IPv6, and updates cleanly", () => {
  const h = createHarness();
  const rules = h.api.parseWhitelistRules(
    "https://GitHub.com/foo/bar, *.notion.so\nlocalhost:3000, [::1]:8080"
  );
  assert.equal(h.api.matchWhitelistRules("github.com", rules)?.raw, "github.com");
  assert.equal(h.api.matchWhitelistRules("docs.notion.so", rules)?.raw, "*.notion.so");
  assert.equal(h.api.matchWhitelistRules("notion.so", rules), null);
  assert.equal(h.api.matchWhitelistRules("localhost", rules)?.raw, "localhost");
  assert.equal(h.api.matchWhitelistRules("[::1]", rules)?.raw, "[::1]");
});

test("manual 'Unload Other Tabs in Workspace' ignores timeout and minimum-loaded while respecting protections", async () => {
  const start = 1_700_000_000_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const otherActive = createMockTab({ url: "https://other.example/", workspaceId: "ws-1", lastAccessed: start - 1000 });
  const pinnedActive = createMockTab({ url: "https://pin.example/", workspaceId: "ws-1", pinned: true, lastAccessed: start - 1000 });
  const otherWs = createMockTab({ url: "https://bg.example/", workspaceId: "ws-2", hidden: true, lastAccessed: start - 1000 });

  const h = createHarness({
    startTime: start,
    tabs: [selected, otherActive, pinnedActive, otherWs],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "5",
      "zen-tab-sleeper.active-timeout": "30",
    },
  });

  const unloadWorkspaceItem = h.document.getElementById("zen-sleeper-unload-workspace");
  unloadWorkspaceItem.dispatchEvent("command");
  // Wait a microtask tick for async sweep triggered by command listener.
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(h.discardedTabs.length, 1);
  assert.equal(h.discardedTabs[0].tab, otherActive);
  assert.equal(pinnedActive.hasAttribute("pending"), false);
  assert.equal(otherWs.hasAttribute("pending"), false);
  assert.equal(selected.hasAttribute("pending"), false);
});

test("invalid numeric preference reports error once per window and falls back safely", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const tab = createMockTab({ url: "https://a.example/", workspaceId: "ws-1", lastAccessed: start - 20 * min });

  const h = createHarness({
    startTime: start,
    tabs: [selected, tab],
    prefs: {
      "zen-tab-sleeper.active-timeout": "not-a-number",
      "zen-tab-sleeper.minimum-loaded": "1",
    },
  });

  await h.api.sweep({ manual: true });
  await h.api.sweep({ manual: true });

  // Fell back to default 30m -> tab at 20m idle is not unloaded; error logged only once.
  assert.equal(h.discardedTabs.length, 0);
  assert.equal(h.consoleErrors.length, 1);
});

test("switching away from a split view stamps all sibling panes", () => {
  const start = 1_700_000_000_000;
  const splitA = createMockTab({ url: "https://a.example/", selected: true, workspaceId: "ws-1" });
  const splitB = createMockTab({ url: "https://b.example/", workspaceId: "ws-1" });
  createSplitGroup([splitA, splitB]);
  const other = createMockTab({ url: "https://other.example/", workspaceId: "ws-1" });

  const h = createHarness({ startTime: start, tabs: [splitA, splitB, other] });
  h.advanceTime(120_000);

  splitA.selected = false;
  other.selected = true;
  h.gBrowser.selectedTab = other;
  h.gBrowser.tabContainer.dispatchEvent("TabSelect");

  assert.equal(h.api.getLastActive(splitA), start + 120_000);
  assert.equal(h.api.getLastActive(splitB), start + 120_000);
  assert.equal(h.api.getLastActive(other), start + 120_000);
});

test("dim-unloaded attribute is enabled by default, responds to pref toggles, and clears on cleanup", () => {
  const h = createHarness();

  assert.equal(h.document.documentElement.hasAttribute("data-zen-sleeper-dim"), true);

  h.Services.prefs.setBoolPref("zen-tab-sleeper.dim-unloaded", false);
  assert.equal(h.document.documentElement.hasAttribute("data-zen-sleeper-dim"), false);

  h.Services.prefs.setBoolPref("zen-tab-sleeper.dim-unloaded", true);
  assert.equal(h.document.documentElement.hasAttribute("data-zen-sleeper-dim"), true);

  h.api.cleanup();
  assert.equal(h.document.documentElement.hasAttribute("data-zen-sleeper-dim"), false);
});

test("sweep snapshots prefs and caches debug flag instead of reading prefs per tab", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;
  const selected = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const tabs = [selected];
  for (let i = 0; i < 40; i++) {
    tabs.push(
      createMockTab({
        url: `https://loaded-${i}.example/`,
        workspaceId: "ws-1",
        lastAccessed: start - 5 * min,
      })
    );
    tabs.push(
      createMockTab({
        url: `https://sleeping-${i}.example/`,
        workspaceId: "ws-1",
        pending: true,
      })
    );
  }

  const h = createHarness({
    startTime: start,
    tabs,
    prefs: {
      "zen-tab-sleeper.debug": false,
      "zen-tab-sleeper.active-timeout": "30",
      "zen-tab-sleeper.minimum-loaded": "5",
    },
  });

  // Prime debug cache, then instrument pref reads during a full 81-tab sweep.
  await h.api.sweep();

  let boolReads = 0;
  let stringReads = 0;
  const origBool = h.Services.prefs.getBoolPref;
  const origString = h.Services.prefs.getStringPref;
  h.Services.prefs.getBoolPref = (...args) => {
    boolReads++;
    return origBool(...args);
  };
  h.Services.prefs.getStringPref = (...args) => {
    stringReads++;
    return origString(...args);
  };

  await h.api.sweep();

  // Pref reads should be O(1) per sweep, nowhere near O(N) for 81 tabs.
  assert.ok(boolReads <= 15, `expected <= 15 bool pref reads, got ${boolReads}`);
  assert.ok(stringReads <= 10, `expected <= 10 string pref reads, got ${stringReads}`);
  assert.equal(h.consoleLogs.length, 0);

  // Toggling debug pref invalidates the cache immediately.
  h.Services.prefs.setBoolPref("zen-tab-sleeper.debug", true);
  await h.api.sweep();
  assert.ok(h.consoleLogs.length > 0);

  const logsAfterEnable = h.consoleLogs.length;
  h.Services.prefs.setBoolPref("zen-tab-sleeper.debug", false);
  await h.api.sweep();
  assert.equal(h.consoleLogs.length, logsAfterEnable);
});

test("discardUnit avoids redundant post-discard scans, skips recounting at floor 0, and refreshes prefs mid-sweep", async () => {
  const start = 1_700_000_000_000;
  const min = 60_000;

  // Case A: floorTarget > 0 scans allStoredTabs once per sweep + once per candidate (not twice).
  const selA = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const a1 = createMockTab({ url: "https://a1.example/", workspaceId: "ws-1", lastAccessed: start - 90 * min });
  const a2 = createMockTab({ url: "https://a2.example/", workspaceId: "ws-1", lastAccessed: start - 80 * min });
  const a3 = createMockTab({ url: "https://a3.example/", workspaceId: "ws-1", lastAccessed: start - 70 * min });

  const hA = createHarness({
    startTime: start,
    tabs: [selA, a1, a2, a3],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "2",
      "zen-tab-sleeper.active-timeout": "30",
    },
  });

  let storedTabsReadsA = 0;
  Object.defineProperty(hA.gZenWorkspaces, "allStoredTabs", {
    get() {
      storedTabsReadsA++;
      return hA.storedTabs;
    },
  });

  await hA.api.sweep({ manual: true });
  assert.deepEqual(
    hA.discardedTabs.map(d => d.tab),
    [a1, a2]
  );
  // 1 initial sweep read + 1 pre-discard check per unloaded unit (2) = 3 (previously 5).
  assert.equal(storedTabsReadsA, 3);

  // Case B: floorTarget === 0 ("Unload Other Tabs in Workspace") with connected DOM tabs does 0 per-unit recounts
  // and still aborts safely if a tab closes or gets whitelisted during prepareDiscardBrowser.
  const selB = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const b1 = createMockTab({ url: "https://b1.example/", workspaceId: "ws-1", lastAccessed: start - 5 * min });
  const b2 = createMockTab({ url: "https://b2.example/", workspaceId: "ws-1", lastAccessed: start - 4 * min });
  const b3 = createMockTab({ url: "https://b3.example/", workspaceId: "ws-1", lastAccessed: start - 3 * min });
  for (const t of [selB, b1, b2, b3]) {
    t.isConnected = true;
  }

  let hB;
  hB = createHarness({
    startTime: start,
    tabs: [selB, b1, b2, b3],
    onPrepareDiscard(tab) {
      if (tab === b2) {
        // Simulate tab closing during async state flush.
        b2.isConnected = false;
      }
      if (tab === b3) {
        // Simulate user whitelisting domain during async state flush.
        hB.Services.prefs.setStringPref("zen-tab-sleeper.whitelist", "b3.example");
      }
    },
  });

  let storedTabsReadsB = 0;
  Object.defineProperty(hB.gZenWorkspaces, "allStoredTabs", {
    get() {
      storedTabsReadsB++;
      return hB.storedTabs;
    },
  });

  await hB.api.sweep({ manual: true, ignoreTimeout: true, activeWorkspaceOnly: true });
  assert.deepEqual(
    hB.discardedTabs.map(d => d.tab),
    [b1]
  );
  assert.equal(storedTabsReadsB, 1);

  // Case C: minimum-loaded = 0 with max-loaded > 0 still enforces the cap after the primary pass.
  const selC = createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
  const cOld = createMockTab({ url: "https://old.example/", workspaceId: "ws-1", lastAccessed: start - 60 * min });
  const cFresh1 = createMockTab({ url: "https://f1.example/", workspaceId: "ws-1", lastAccessed: start - 5 * min });
  const cFresh2 = createMockTab({ url: "https://f2.example/", workspaceId: "ws-1", lastAccessed: start - 2 * min });
  for (const t of [selC, cOld, cFresh1, cFresh2]) {
    t.isConnected = true;
  }

  const hC = createHarness({
    startTime: start,
    tabs: [selC, cOld, cFresh1, cFresh2],
    prefs: {
      "zen-tab-sleeper.minimum-loaded": "0",
      "zen-tab-sleeper.max-loaded": "2",
      "zen-tab-sleeper.active-timeout": "30",
    },
  });

  await hC.api.sweep();
  assert.deepEqual(
    hC.discardedTabs.map(d => d.tab),
    [cOld, cFresh1]
  );
  assert.equal(cFresh2.hasAttribute("pending"), false);
});
