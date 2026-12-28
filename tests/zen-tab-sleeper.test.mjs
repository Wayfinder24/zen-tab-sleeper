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
  if (opts.undiscardable) attrs.set("undiscardable", "true");

  const tab = {
    localName: "tab",
    // Zen's window sync gives each window's copy of a tab the same id.
    id: opts.id ?? "",
    label: opts.label || opts.url || "tab",
    selected: Boolean(opts.selected),
    // Zen pins every Essential.
    pinned: Boolean(opts.pinned || opts.essential),
    get undiscardable() {
      return attrs.has("undiscardable");
    },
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
      // A leave-page handler: "prompts" would ask the user, "quiet" would not.
      beforeUnload: opts.beforeUnload ?? null,
      dialogs: opts.dialog ? [{}] : [],
      contentDialogs: opts.contentDialog ? [{}] : [],
      hasStreams: Boolean(opts.stream),
      peerConnection: Boolean(opts.peerConnection),
      get hasBeforeUnload() {
        return Boolean(this.beforeUnload);
      },
      ...(opts.omitAsyncPermitUnload
        ? {}
        : {
            async asyncPermitUnload() {
              if (opts.asyncPermitUnloadThrows) {
                throw new Error("IPC channel closed");
              }
              return { permitUnload: this.beforeUnload !== "prompts" };
            },
          }),
      get browsingContext() {
        return {
          currentWindowGlobal: { hasActivePeerConnections: () => this.peerConnection },
        };
      },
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
    toggleAttribute(name, force) {
      if (force ?? !attrs.has(name)) attrs.set(name, "");
      else attrs.delete(name);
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
  const forcedDiscards = [];
  const prompts = [];
  const consoleErrors = [];
  const consoleLogs = [];
  let intervalIdCounter = 1;
  const activeIntervals = new Map();
  const unloadListeners = [];
  const activeMutationObservers = new Set();
  let getTabDialogBoxCalls = 0;
  let wmEnumCount = 0;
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
    getTabDialogBox(browser) {
      getTabDialogBoxCalls++;
      return {
        _tabDialogManager: { _dialogs: browser.dialogs },
        _contentDialogManager: { _dialogs: browser.contentDialogs },
      };
    },
    discardBrowser(tab, discardOpts) {
      const browser = tab.linkedBrowser;
      if (options.declineTabs?.has(tab) || tab.hasAttribute("pending")) {
        return false;
      }
      if (!discardOpts?.forceDiscard && (browser.beforeUnload === "prompts" || browser.dialogs.length)) {
        return false;
      }
      discardedTabs.push({ tab, discardOpts });
      discardOne(tab);
      // Mirror Zen: discarding one pane makes Zen unload the whole split later.
      if (tab.group?.hasAttribute?.("split-view-group") && !options.zenKeepsSplitSiblings) {
        zenExplicitUnload(tab.group.tabs);
      }
      return true;
    },
  };

  function discardOne(tab) {
    tab.setAttribute("pending", "true");
    tab.linkedPanel = "";
    tabContainer.dispatchEvent("TabBrowserDiscarded", { target: tab });
  }

  // Like gBrowser.explicitUnloadTabs: run leave-page handlers (which can prompt
  // the user), then discard by force in a later turn.
  function zenExplicitUnload(tabs) {
    const loaded = tabs.filter(t => !t.hasAttribute("pending"));
    const prompting = loaded.filter(t => t.linkedBrowser.beforeUnload === "prompts");
    if (prompting.length) {
      prompts.push(...prompting);
      return;
    }
    setImmediate(() => {
      for (const t of loaded) {
        if (t.hasAttribute("pending")) continue;
        forcedDiscards.push(t);
        discardOne(t);
      }
    });
  }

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
        if (!prefs.has(name)) return fallback;
        const val = prefs.get(name);
        if (typeof val !== "boolean") {
          throw new TypeError(`Mock bool pref "${name}" must be boolean, got ${typeof val}`);
        }
        return val;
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
      return registry.get(id) || storedTabs.find(t => t.id === id) || null;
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
    webrtcUI: { browserHasStreams: browser => browser.hasStreams },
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

  // Harnesses given the same list act as windows of one browser.
  const windows = options.windows ?? [];
  windowObj.document = document;
  windows.push(windowObj);
  Services.wm = {
    getEnumerator() {
      wmEnumCount++;
      return windows.values();
    },
  };
  if (options.useTabDialogBoxMap) {
    gBrowser._tabDialogBoxMap = new WeakMap();
    for (const tab of storedTabs) {
      const b = tab.linkedBrowser;
      if (b?.dialogs?.length || b?.contentDialogs?.length) {
        gBrowser._tabDialogBoxMap.set(b, {
          _tabDialogManager: { _dialogs: b.dialogs },
          _contentDialogManager: { _dialogs: b.contentDialogs },
        });
      }
    }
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

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
      this.options = null;
    }
    observe(target, opts) {
      this.target = target;
      this.options = opts;
      activeMutationObservers.add(this);
    }
    disconnect() {
      activeMutationObservers.delete(this);
    }
  }

  const sandbox = {
    window: windowObj,
    document,
    gBrowser,
    Services,
    Date: FakeDate,
    MutationObserver: MockMutationObserver,
    queueMicrotask,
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
    close() {
      api.cleanup({ windowClosing: true });
      windows.splice(windows.indexOf(windowObj), 1);
    },
    modUnload() {
      for (const fn of [...unloadListeners]) fn();
    },
    getWmEnumCount: () => wmEnumCount,
    resetWmEnumCount() {
      wmEnumCount = 0;
    },
    getTabDialogBoxCalls: () => getTabDialogBoxCalls,
    getActiveMutationObservers: () => activeMutationObservers.size,
    emitTabIdMutation(tab) {
      for (const observer of [...activeMutationObservers]) {
        if (observer.options?.attributeFilter?.includes("id")) {
          observer.callback([{ target: tab, attributeName: "id" }]);
        }
      }
    },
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
    forcedDiscards,
    prompts,
    // Lets Zen's deferred split-view unload finish.
    settle: () => new Promise(resolve => setImmediate(resolve)),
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
  await h.settle();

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

const START = 1_700_000_000_000;
const MIN = 60_000;
const idleTab = (url, opts = {}) =>
  createMockTab({ url, workspaceId: "ws-1", lastAccessed: START - 60 * MIN, ...opts });
const selectedTab = () => createMockTab({ url: "https://sel.example/", selected: true, workspaceId: "ws-1" });
const harnessFor = (tabs, prefs = {}, options = {}) =>
  createHarness({
    startTime: START,
    tabs: [selectedTab(), ...tabs],
    prefs: { "zen-tab-sleeper.minimum-loaded": "1", ...prefs },
    ...options,
  });

test("keeps tabs that are marked not discardable loaded", async () => {
  const kept = idleTab("https://kept.example/", { undiscardable: true });
  const other = idleTab("https://other.example/");
  const h = harnessFor([kept, other]);

  await h.api.sweep({ manual: true });

  assert.deepEqual(h.discardedTabs.map(d => d.tab), [other]);
  assert.equal(h.api.evaluateTab(kept, START).label, "Protected (Not discardable)");
});

test("keeps tabs with a WebRTC connection or stream loaded, with a grace period afterwards", async () => {
  const peer = idleTab("https://peer.example/", { peerConnection: true });
  const stream = idleTab("https://stream.example/", { stream: true });
  const h = harnessFor([peer, stream]);

  await h.api.sweep();
  assert.equal(h.discardedTabs.length, 0);

  // The connection closes: the idle clock starts from the last sweep that saw it.
  peer.linkedBrowser.peerConnection = false;
  h.advanceTime(MIN);
  await h.api.sweep();
  assert.equal(h.discardedTabs.length, 0);

  for (let i = 0; i < 30; i++) {
    h.advanceTime(MIN);
    await h.api.sweep();
  }
  assert.deepEqual(h.discardedTabs.map(d => d.tab), [peer]);
});

test("unloads WebRTC tabs when media protection is off", async () => {
  const peer = idleTab("https://peer.example/", { peerConnection: true });
  const h = harnessFor([peer], { "zen-tab-sleeper.protect-media": false });

  await h.api.sweep();

  assert.deepEqual(h.discardedTabs.map(d => d.tab), [peer]);
});

function splitPair(optsB = {}) {
  const a = idleTab("https://split-a.example/", { lastAccessed: START - 90 * MIN });
  const b = idleTab("https://split-b.example/", { lastAccessed: START - 80 * MIN, ...optsB });
  createSplitGroup([a, b]);
  return [a, b];
}
const SPLIT_UNLOADABLE = { "zen-tab-sleeper.protect-multiselected": false };

for (const forceDiscard of [false, true]) {
  test(`leaves a split alone when a pane would prompt (force discard ${forceDiscard ? "on" : "off"})`, async () => {
    const [a, b] = splitPair({ beforeUnload: "prompts" });
    const h = harnessFor([a, b], { ...SPLIT_UNLOADABLE, "zen-tab-sleeper.force-discard": forceDiscard });

    await h.api.sweep();
    await h.settle();

    assert.equal(h.prompts.length, 0);
    assert.equal(h.discardedTabs.length, 0);
    assert.equal(a.hasAttribute("pending"), false);
    assert.equal(b.hasAttribute("pending"), false);

    // Backs off like any declined unload instead of asking again every sweep.
    h.preparedTabs.length = 0;
    h.advanceTime(MIN);
    await h.api.sweep();
    assert.equal(h.preparedTabs.length, 0);
  });
}

test("leaves a split alone when a pane has an open dialog, unless force discard is on", async () => {
  const [a, b] = splitPair({ dialog: true });
  const h = harnessFor([a, b], SPLIT_UNLOADABLE);

  await h.api.sweep({ manual: true });
  await h.settle();
  assert.equal(h.discardedTabs.length, 0);
  assert.equal(h.forcedDiscards.length, 0);

  h.Services.prefs.setBoolPref("zen-tab-sleeper.force-discard", true);
  await h.api.sweep({ manual: true });
  await h.settle();
  assert.equal(a.hasAttribute("pending"), true);
  assert.equal(b.hasAttribute("pending"), true);
});

test("unloads a split whose leave-page handler stays quiet", async () => {
  const [a, b] = splitPair({ beforeUnload: "quiet" });
  const h = harnessFor([a, b], SPLIT_UNLOADABLE);

  await h.api.sweep();
  await h.settle();

  assert.equal(h.prompts.length, 0);
  assert.equal(a.hasAttribute("pending"), true);
  assert.equal(b.hasAttribute("pending"), true);
});

test("counts split panes as unloaded before Zen has finished, so the floor holds", async () => {
  const [a, b] = splitPair();
  const one = idleTab("https://one.example/", { lastAccessed: START - 50 * MIN });
  const two = idleTab("https://two.example/", { lastAccessed: START - 40 * MIN });
  const h = harnessFor([a, b, one, two], { ...SPLIT_UNLOADABLE, "zen-tab-sleeper.minimum-loaded": "3" });

  await h.api.sweep({ manual: true });
  await h.settle();

  assert.deepEqual(h.discardedTabs.map(d => d.tab), [a]);
  assert.equal(one.hasAttribute("pending"), false);
  assert.equal(two.hasAttribute("pending"), false);
});

test("counts a split pane as loaded again if Zen never unloads it", async () => {
  const [a, b] = splitPair();
  const h = harnessFor([a, b], SPLIT_UNLOADABLE, { zenKeepsSplitSiblings: true });

  await h.api.sweep({ manual: true });
  assert.equal(h.api.isLoaded(b), false);
  h.advanceTime(2 * MIN);
  assert.equal(h.api.isLoaded(b), true);
});

test("turning off Protect Essentials unloads Essentials while pinned tabs stay protected", async () => {
  const essential = idleTab("https://essential.example/", { essential: true });
  const pinned = idleTab("https://pinned.example/", { pinned: true });
  const h = harnessFor([essential, pinned], { "zen-tab-sleeper.protect-essentials": false });

  assert.equal(h.api.isCountedForMinimum(essential), true);
  await h.api.sweep({ manual: true });

  assert.deepEqual(h.discardedTabs.map(d => d.tab), [essential]);
});

// One synced tab as two windows see it: the page is loaded in one of them, and
// the other holds a copy that has no browser yet.
function syncedTab(id, url, holderOpts = {}) {
  const opts = { id, url, workspaceId: "ws-1", lastAccessed: START - 60 * MIN };
  return [createMockTab({ ...opts, ...holderOpts }), createMockTab({ ...opts, linkedPanel: "" })];
}
const openWindow = (windows, tabs, prefs = {}) => harnessFor(tabs, prefs, { windows });

test("protecting a tab in one window protects the copy that holds the page", async () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://page.example/");
  const holder = openWindow(windows, [page], { "zen-tab-sleeper.protect-synced": false });
  const other = openWindow(windows, [copy], { "zen-tab-sleeper.protect-synced": false });

  other.api.setTabProtected(copy, true);
  assert.equal(page.getAttribute("data-zen-sleeper-protected"), "true");
  assert.equal(other.SessionStore.getCustomTabValue(page, "zen-tab-sleeper-protected"), "true");
  await holder.api.sweep({ manual: true });
  assert.equal(holder.discardedTabs.length, 0);

  holder.api.setTabProtected(page, false);
  assert.equal(copy.hasAttribute("data-zen-sleeper-protected"), false);
  await holder.api.sweep({ manual: true });
  assert.deepEqual(holder.discardedTabs.map(d => d.tab), [page]);
});

test("protection reaches a window opened later and outlives the first window", async () => {
  // With and without a sweep before the first window closes.
  for (const sweepFirst of [true, false]) {
    const windows = [];
    const prefs = { "zen-tab-sleeper.persist-protection": false };
    const [page, copy] = syncedTab("t1", "https://page.example/");
    const first = openWindow(windows, [copy], prefs);
    first.api.setTabProtected(copy, true);

    const later = openWindow(windows, [], prefs);
    later.storedTabs.push(page);
    if (sweepFirst) await later.api.sweep();
    first.close();
    await later.api.sweep();

    assert.equal(later.discardedTabs.length, 0, `sweepFirst: ${sweepFirst}`);
    assert.equal(page.getAttribute("data-zen-sleeper-protected"), "true");
  }
});

test("the menu shows protection that only another window's copy has", () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://page.example/");
  openWindow(windows, [page]).api.setTabProtected(page, true);
  const other = openWindow(windows, [copy]);
  copy.removeAttribute("data-zen-sleeper-protected");

  const popup = other.document.getElementById("zen-sleeper-popup");
  const protectItem = other.document.getElementById("zen-sleeper-protect");
  other.window.TabContextMenu.contextTab = copy;
  popup.dispatchEvent("popupshowing", { target: popup });
  assert.equal(protectItem.hasAttribute("checked"), true);

  protectItem.dispatchEvent("command");
  assert.equal(page.hasAttribute("data-zen-sleeper-protected"), false);
});

test("pausing applies to every window, including later ones", async () => {
  const windows = [];
  const first = openWindow(windows, []);
  const second = openWindow(windows, [idleTab("https://second.example/")]);

  first.document.getElementById("zen-sleeper-pause").dispatchEvent("command");
  await second.api.sweep();
  assert.equal(second.api.isPaused(), true);
  assert.equal(second.discardedTabs.length, 0);

  const third = openWindow(windows, [idleTab("https://third.example/")]);
  first.close();
  await third.api.sweep();
  assert.equal(third.discardedTabs.length, 0);

  // Resuming from any window resumes all of them.
  third.document.getElementById("zen-sleeper-pause").dispatchEvent("command");
  assert.equal(second.api.isPaused(), false);
});

test("closing a window restarts the idle clock of the tab it was showing", async () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://page.example/");
  const holder = openWindow(windows, [page]);
  const other = openWindow(windows, [copy]);
  other.gBrowser.selectedTab = copy;

  other.close();
  await holder.api.sweep();

  assert.equal(holder.discardedTabs.length, 0);
});

test("a tab viewed in a window that then closes keeps that idle time", async () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://page.example/");
  const holder = openWindow(windows, [page]);
  const other = openWindow(windows, [copy]);
  const elsewhere = createMockTab({ url: "https://elsewhere.example/" });
  other.storedTabs.push(elsewhere);
  for (const tab of [copy, elsewhere]) {
    other.gBrowser.selectedTab = tab;
    other.gBrowser.tabContainer.dispatchEvent("TabSelect");
  }

  other.close();
  await holder.api.sweep();

  assert.equal(holder.discardedTabs.length, 0);
});

test("blank copies left by window sync do not count toward minimum-loaded", async () => {
  const windows = [];
  const ids = ["a", "b", "c", "d"];
  openWindow(windows, ids.map(id => createMockTab({ id, url: `https://${id}.example/` })));
  const blanks = ids.map(id => createMockTab({ id, url: "about:blank", workspaceId: "ws-1" }));
  const newTab = createMockTab({ id: "new", url: "about:blank", workspaceId: "ws-1" });
  const real = idleTab("https://real.example/");
  const h = openWindow(windows, [...blanks, real], {
    "zen-tab-sleeper.minimum-loaded": "5",
    "zen-tab-sleeper.protect-synced": false,
  });

  await h.api.sweep({ manual: true });

  assert.equal(h.discardedTabs.length, 0);
  assert.equal(h.api.isCountedForMinimum(blanks[0]), false);
  // An ordinary blank tab, with no page elsewhere, still counts.
  assert.equal(h.api.isCountedForMinimum(newTab), true);
});

const PAGE = "data-zen-sleeper-page";
// The other window's copy as Zen leaves it once it has seen the tab: a blank page.
const blankCopy = id => createMockTab({ id, url: "about:blank", workspaceId: "ws-1" });
const openTabMenu = (h, tab) => {
  const popup = h.document.getElementById("zen-sleeper-popup");
  h.window.TabContextMenu.contextTab = tab;
  popup.dispatchEvent("popupshowing", { target: popup });
  return {
    status: h.document.getElementById("zen-sleeper-status").getAttribute("label"),
    whitelist: h.document.getElementById("zen-sleeper-whitelist"),
  };
};

test("unloading a tab marks the other window's copy, and reloading clears it", async () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://page.example/");
  const holder = openWindow(windows, [page], { "zen-tab-sleeper.protect-synced": false });
  const other = openWindow(windows, [copy], { "zen-tab-sleeper.protect-synced": false });

  await holder.api.sweep();
  assert.equal(holder.discardedTabs.length, 1);
  assert.equal(copy.getAttribute(PAGE), "unloaded");

  // The other window loads it; the first window's copy stays "pending".
  copy.linkedPanel = "panel-1";
  other.gBrowser.tabContainer.dispatchEvent("TabAttrModified", {
    target: copy,
    detail: { changed: ["busy"] },
  });
  assert.equal(page.hasAttribute("pending"), true);
  assert.equal(page.getAttribute(PAGE), "loaded");
  assert.equal(copy.getAttribute(PAGE), "loaded");
});

test("a sweep corrects what each window shows for a synced tab", async () => {
  const windows = [];
  const page = createMockTab({ id: "t1", url: "https://page.example/", workspaceId: "ws-1" });
  // A window opened later starts with "pending" copies of loaded tabs.
  const copy = createMockTab({ id: "t1", url: "https://page.example/", pending: true });
  openWindow(windows, [page]);
  const later = openWindow(windows, [copy]);

  await later.api.sweep();

  assert.equal(copy.getAttribute(PAGE), "loaded");
});

test("a tab with no copy in another window gets no page mark", async () => {
  const tab = idleTab("https://page.example/", { id: "t1" });
  const h = harnessFor([tab]);

  await h.api.sweep();

  assert.equal(h.discardedTabs.length, 1);
  assert.equal(tab.hasAttribute(PAGE), false);
});

test("the menu of a window without the page reports the real status", async () => {
  const windows = [];
  const page = idleTab("https://page.example/", { id: "t1", lastAccessed: START });
  const copy = blankCopy("t1");
  const holder = openWindow(windows, [page], { "zen-tab-sleeper.protect-synced": false });
  const other = openWindow(windows, [copy], { "zen-tab-sleeper.protect-synced": false });

  assert.match(openTabMenu(other, copy).status, /^Status: Sleeps in ~/);
  page.selected = true;
  assert.equal(openTabMenu(other, copy).status, "Status: Selected in another window");
  page.selected = false;

  await holder.api.sweep({ manual: true, ignoreTimeout: true });
  assert.equal(holder.discardedTabs.length, 1);
  assert.equal(openTabMenu(other, copy).status, "Status: Already unloaded");
});

test("a window without the page can whitelist its address", async () => {
  for (const unloaded of [false, true]) {
    const windows = [];
    const page = idleTab("http://192.168.1.1/login", { id: "t1" });
    const copy = blankCopy("t1");
    const holder = openWindow(windows, [page], { "zen-tab-sleeper.protect-synced": false });
    const other = openWindow(windows, [copy], { "zen-tab-sleeper.protect-synced": false });
    if (unloaded) await holder.api.sweep();

    const { whitelist } = openTabMenu(other, copy);
    assert.equal(whitelist.getAttribute("label"), "Whitelist 192.168.1.1", `unloaded: ${unloaded}`);
    whitelist.dispatchEvent("command");
    assert.equal(other.prefs.get("zen-tab-sleeper.whitelist"), "192.168.1.1");
  }
});

test("split-view guard blocks on content-modal dialogs, avoids lazy dialog-box creation, and cools down on asyncPermitUnload failure", async () => {
  // Content dialog (alert/confirm/prompt) blocks unload unless force-discard is on.
  const [a1, b1] = splitPair({ contentDialog: true });
  const h1 = harnessFor([a1, b1], SPLIT_UNLOADABLE, { useTabDialogBoxMap: true });

  await h1.api.sweep({ manual: true });
  await h1.settle();
  assert.equal(h1.discardedTabs.length, 0);
  assert.equal(h1.getTabDialogBoxCalls(), 0);

  h1.Services.prefs.setBoolPref("zen-tab-sleeper.force-discard", true);
  await h1.api.sweep({ manual: true });
  await h1.settle();
  assert.equal(a1.hasAttribute("pending"), true);
  assert.equal(b1.hasAttribute("pending"), true);

  // Missing or rejecting asyncPermitUnload cools down cleanly instead of throwing.
  for (const opts of [
    { beforeUnload: "quiet", omitAsyncPermitUnload: true },
    { beforeUnload: "quiet", asyncPermitUnloadThrows: true },
  ]) {
    const [a2, b2] = splitPair(opts);
    const h2 = harnessFor([a2, b2], SPLIT_UNLOADABLE);

    await h2.api.sweep();
    await h2.settle();
    assert.equal(h2.discardedTabs.length, 0);
    assert.equal(h2.consoleErrors.length, 0);

    // Must be on cooldown rather than flushing again next sweep.
    h2.preparedTabs.length = 0;
    h2.advanceTime(MIN);
    await h2.api.sweep();
    assert.equal(h2.preparedTabs.length, 0);
  }
});

test("new synced window and newly opened synced tabs immediately sync page state and protection", () => {
  const windows = [];
  const page = createMockTab({ id: "t1", url: "https://page.example/", workspaceId: "ws-1" });
  const first = openWindow(windows, [page], { "zen-tab-sleeper.persist-protection": false });
  first.api.setTabProtected(page, true);

  const copy = createMockTab({ id: "t1", url: "https://page.example/", pending: true });
  const second = openWindow(windows, [copy], { "zen-tab-sleeper.persist-protection": false });

  // Immediately synced in start() without waiting 60s for a sweep.
  assert.equal(copy.getAttribute(PAGE), "loaded");
  assert.equal(copy.getAttribute("data-zen-sleeper-protected"), "true");

  // Also synced immediately on TabOpen for tabs added later.
  const page2 = createMockTab({ id: "t2", url: "https://two.example/", workspaceId: "ws-1" });
  first.storedTabs.push(page2);
  first.api.setTabProtected(page2, true);
  const copy2 = createMockTab({ id: "t2", url: "https://two.example/", pending: true });
  second.storedTabs.push(copy2);
  second.gBrowser.tabContainer.dispatchEvent("TabOpen", { target: copy2 });

  assert.equal(copy2.getAttribute(PAGE), "loaded");
  assert.equal(copy2.getAttribute("data-zen-sleeper-protected"), "true");
});

test("closing a synced window clears stale page marks, while Sine live-unload skips handover and cleans expandos", () => {
  // Case A: Window close clears stale data-zen-sleeper-page on the sole surviving window.
  const windowsA = [];
  const [pageA, copyA] = syncedTab("t1", "https://page.example/");
  const w1 = openWindow(windowsA, [pageA]);
  const w2 = openWindow(windowsA, [copyA]);
  assert.equal(pageA.getAttribute(PAGE), "loaded");
  assert.equal(copyA.getAttribute(PAGE), "loaded");

  w2.close();
  assert.equal(pageA.hasAttribute(PAGE), false);
  assert.equal("zenTabSleeperLastActive" in copyA, false);

  // Case B: Sine mod unload does not write handover state to other windows and deletes expandos.
  const windowsB = [];
  const [pageB, copyB] = syncedTab("t2", "https://page.example/");
  const b1 = openWindow(windowsB, [pageB], { "zen-tab-sleeper.persist-protection": false });
  const b2 = openWindow(windowsB, [copyB], { "zen-tab-sleeper.persist-protection": false });
  pageB.setAttribute("data-zen-sleeper-protected", "true");
  copyB.removeAttribute("data-zen-sleeper-protected");
  delete copyB.zenTabSleeperLastActive;
  pageB.zenTabSleeperLastActive = START;

  b1.modUnload();

  assert.equal(copyB.hasAttribute("data-zen-sleeper-protected"), false);
  assert.equal("zenTabSleeperLastActive" in copyB, false);
  assert.equal("zenTabSleeperLastActive" in pageB, false);
  assert.equal(pageB.hasAttribute(PAGE), false);
});

test("selected about:blank and busy waking tabs are not misclassified as unloaded in synced windows", () => {
  const windows = [];
  const blankSelected = createMockTab({ id: "t1", url: "about:blank", selected: true, workspaceId: "ws-1" });
  const pendingCopy = createMockTab({ id: "t1", url: "about:blank", pending: true, workspaceId: "ws-1" });
  const w1 = openWindow(windows, [blankSelected]);
  const w2 = openWindow(windows, [pendingCopy]);

  assert.equal(openTabMenu(w1, blankSelected).status, "Status: Selected tab");
  assert.equal(blankSelected.getAttribute(PAGE), "loaded");
  assert.equal(pendingCopy.getAttribute(PAGE), "loaded");

  // Unloaded tab waking up (pending removed, busy set, URI still about:blank).
  const waking = createMockTab({ id: "t2", url: "about:blank", busy: true, workspaceId: "ws-1" });
  const otherPending = createMockTab({ id: "t2", url: "https://site.example/", pending: true, workspaceId: "ws-1" });
  w1.storedTabs.push(waking);
  w2.storedTabs.push(otherPending);
  w1.gBrowser.tabContainer.dispatchEvent("TabAttrModified", {
    target: waking,
    detail: { changed: ["pending", "busy"] },
  });

  assert.equal(waking.getAttribute(PAGE), "loaded");
  assert.equal(otherPending.getAttribute(PAGE), "loaded");
  assert.equal(openTabMenu(w1, waking).status, "Status: Currently loading");
});

test("read-only evaluation and submenu inspection never mutate DOM or SessionStore, and protect is disabled on placeholders", () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://page.example/");
  const holder = openWindow(windows, [page]);
  const other = openWindow(windows, [copy]);
  other.api.setTabProtected(copy, true);
  page.removeAttribute("data-zen-sleeper-protected");
  holder.SessionStore.deleteCustomTabValue(page, "zen-tab-sleeper-protected");

  const evalRes = holder.api.evaluateTab(page, START, { mutate: false });
  assert.equal(evalRes.reason, "protected");
  assert.equal(page.hasAttribute("data-zen-sleeper-protected"), false);
  assert.equal(holder.SessionStore.getCustomTabValue(page, "zen-tab-sleeper-protected"), "");

  // Opening the menu checks the protect box without mutating page.
  openTabMenu(holder, page);
  const protectItem = holder.document.getElementById("zen-sleeper-protect");
  assert.equal(protectItem.hasAttribute("checked"), true);
  assert.equal(page.hasAttribute("data-zen-sleeper-protected"), false);
  assert.equal(holder.SessionStore.getCustomTabValue(page, "zen-tab-sleeper-protected"), "");

  // Placeholder/Glance disables the Protect menu item.
  const empty = createMockTab({ url: "about:blank", empty: true });
  openTabMenu(holder, empty);
  assert.equal(protectItem.disabled, true);
});

test("sweep enumerates browser windows O(1) times rather than O(N) per tab", async () => {
  const tabs = [selectedTab()];
  for (let i = 0; i < 60; i++) {
    tabs.push(
      createMockTab({
        id: `t-${i}`,
        url: `https://tab-${i}.example/`,
        workspaceId: "ws-1",
        lastAccessed: START - 5 * MIN,
      })
    );
  }
  const h = createHarness({
    startTime: START,
    tabs,
    prefs: { "zen-tab-sleeper.active-timeout": "30", "zen-tab-sleeper.minimum-loaded": "5" },
  });

  h.resetWmEnumCount();
  await h.api.sweep();
  assert.ok(h.getWmEnumCount() <= 2, `expected <= 2 window enumerations, got ${h.getWmEnumCount()}`);

  // When paused with a single window, sweep skips allStoredTabs scans too.
  h.api.setPaused(true);
  let storedReads = 0;
  Object.defineProperty(h.gZenWorkspaces, "allStoredTabs", {
    get() {
      storedReads++;
      return h.storedTabs;
    },
  });
  h.resetWmEnumCount();
  await h.api.sweep();
  assert.equal(storedReads, 0);
  assert.equal(h.getWmEnumCount(), 1);
});

test("manual sweep triggered during an in-flight sweep is queued and executes afterwards", async () => {
  let releaseFlush;
  const t1 = idleTab("https://t1.example/", { lastAccessed: START - 60 * MIN });
  const t2 = createMockTab({ url: "https://t2.example/", workspaceId: "ws-1", lastAccessed: START - 2 * MIN });

  const h = harnessFor(
    [t1, t2],
    { "zen-tab-sleeper.active-timeout": "30", "zen-tab-sleeper.minimum-loaded": "1" },
    {
      onPrepareDiscard(tab) {
        if (tab === t1) {
          return new Promise(resolve => {
            releaseFlush = resolve;
          });
        }
      },
    }
  );

  const autoSweep = h.api.sweep();
  // While autoSweep is paused awaiting prepareDiscardBrowser(t1), user clicks "Unload Other Tabs in Workspace".
  await h.api.sweep({ manual: true, ignoreTimeout: true, activeWorkspaceOnly: true });
  assert.equal(t2.hasAttribute("pending"), false);

  releaseFlush();
  await autoSweep;
  await h.settle();

  assert.equal(t1.hasAttribute("pending"), true);
  assert.equal(t2.hasAttribute("pending"), true);
});

test("pausing does not falsely trigger OS sleep shifting on resume, while real OS sleep shifts synced copies", async () => {
  // Case A: Long pause while awake should NOT shift idle timers forward.
  const tab = idleTab("https://work.example/", { lastAccessed: START - 10 * MIN });
  const h = harnessFor([tab], {
    "zen-tab-sleeper.active-timeout": "30",
    "zen-tab-sleeper.sweep-interval": "60",
    "zen-tab-sleeper.debug": true,
  });

  h.api.setPaused(true);
  for (let i = 0; i < 25; i++) {
    h.advanceTime(MIN);
    await h.api.sweep();
  }
  h.api.setPaused(false);
  h.advanceTime(MIN);
  await h.api.sweep();

  // Tab was 10m idle + 26m paused = 36m > 30m -> should unload immediately without fake sleep shift.
  assert.equal(h.discardedTabs.length, 1);
  assert.equal(
    h.consoleLogs.some(args => String(args[1]).includes("Detected OS sleep/clock jump")),
    false
  );

  // Case B: Real OS sleep shifts copy.zenTabSleeperLastActive in synced windows too.
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://page.example/", { lastAccessed: START - 5 * MIN });
  const holder = openWindow(windows, [page], { "zen-tab-sleeper.sweep-interval": "60" });
  openWindow(windows, [copy], { "zen-tab-sleeper.sweep-interval": "60" });
  copy.zenTabSleeperLastActive = START - 5 * MIN;

  holder.advanceTime(120 * MIN);
  await holder.api.sweep();

  assert.ok(
    copy.zenTabSleeperLastActive > START + 100 * MIN,
    `expected synced copy timestamp to shift across sleep, got ${copy.zenTabSleeperLastActive}`
  );
});

test("onTabAttrModified processes batched media and pending removals and clears splitUnloadStarted", async () => {
  const [a, b] = splitPair();
  const h = harnessFor([a, b], SPLIT_UNLOADABLE, { zenKeepsSplitSiblings: true });

  // Discarding a marks sibling b in splitUnloadStarted until Zen unloads it.
  await h.api.sweep({ manual: true });
  assert.equal(h.api.isLoaded(b), false);

  h.advanceTime(5_000);
  b.removeAttribute("soundplaying");
  b.removeAttribute("pending");
  h.gBrowser.tabContainer.dispatchEvent("TabAttrModified", {
    target: b,
    detail: { changed: ["soundplaying", "pending"] },
  });

  assert.equal(h.api.isLoaded(b), true);
  assert.equal(h.api.getLastActive(b), START + 5_000);
});

test("whitelist handles bare IPv6, IDN/punycode domains, and rejects malformed wildcards", () => {
  const h = createHarness();
  const rules = h.api.parseWhitelistRules(
    "::1, fe80::1, münchen.de, *.münchen.de, *.*.bad.example, bad host.example"
  );

  assert.equal(h.api.matchWhitelistRules("[::1]", rules)?.raw, "[::1]");
  assert.equal(h.api.matchWhitelistRules("[fe80::1]", rules)?.raw, "[fe80::1]");
  assert.equal(h.api.matchWhitelistRules("xn--mnchen-3ya.de", rules)?.raw, "xn--mnchen-3ya.de");
  assert.equal(h.api.matchWhitelistRules("docs.xn--mnchen-3ya.de", rules)?.raw, "*.xn--mnchen-3ya.de");
  assert.equal(rules.some(r => r.raw.includes("bad")), false);
});

test("protects tabs synced across multiple open windows when the Zen #17633 workaround is enabled", async () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://synced.example/");
  const localOnly = idleTab("https://local.example/", { id: "local-1" });
  const holder = openWindow(windows, [page, localOnly], { "zen-tab-sleeper.protect-synced": true });
  const other = openWindow(windows, [copy], { "zen-tab-sleeper.protect-synced": true });

  // Both windows report the synced protection status, and sweeps only unload the unsynced tab.
  assert.equal(openTabMenu(holder, page).status, "Status: Protected (Synced across windows)");
  assert.equal(openTabMenu(other, copy).status, "Status: Protected (Synced across windows)");

  await holder.api.sweep({ manual: true });
  assert.deepEqual(holder.discardedTabs.map(d => d.tab), [localOnly]);
  assert.equal(page.hasAttribute("pending"), false);

  // Once the other window closes, the tab is no longer synced across open windows and unloads normally.
  other.close();
  holder.discardedTabs.length = 0;
  await holder.api.sweep({ manual: true });
  assert.deepEqual(holder.discardedTabs.map(d => d.tab), [page]);
});

test("leaves synced tabs alone by default (the Zen #17633 workaround is opt-in)", async () => {
  const windows = [];
  const [page, copy] = syncedTab("t1", "https://synced.example/");
  const holder = openWindow(windows, [page]);
  openWindow(windows, [copy]);

  assert.equal(openTabMenu(holder, page).status, "Status: Eligible to sleep on next sweep");

  await holder.api.sweep({ manual: true });
  assert.deepEqual(holder.discardedTabs.map(d => d.tab), [page]);
});

test("an unsplit tab with an open content dialog (alert/confirm/prompt) is kept loaded unless force-discard is on", async () => {
  const tab = idleTab("https://alert.example/", { contentDialog: true });
  const h = harnessFor([tab], {}, { useTabDialogBoxMap: true });

  await h.api.sweep();
  assert.equal(h.discardedTabs.length, 0);
  assert.equal(tab.hasAttribute("pending"), false);
  assert.equal(h.getTabDialogBoxCalls(), 0);

  // Enters cooldown instead of re-flushing every sweep.
  h.preparedTabs.length = 0;
  h.advanceTime(MIN);
  await h.api.sweep();
  assert.equal(h.preparedTabs.length, 0);

  // Force-discard overrides dialog protection when explicitly enabled.
  h.Services.prefs.setBoolPref("zen-tab-sleeper.force-discard", true);
  await h.api.sweep({ manual: true });
  assert.deepEqual(h.discardedTabs.map(d => d.tab), [tab]);
});

test("syncs tab state when Zen assigns a synced tab's id after TabOpen (microtask and MutationObserver)", async () => {
  const windows = [];
  const page1 = createMockTab({ id: "t1", url: "https://one.example/", workspaceId: "ws-1" });
  const page2 = createMockTab({ id: "t2", url: "https://two.example/", workspaceId: "ws-1" });
  const first = openWindow(windows, [page1, page2], { "zen-tab-sleeper.persist-protection": false });
  first.api.setTabProtected(page1, true);
  first.api.setTabProtected(page2, true);

  const second = openWindow(windows, [], { "zen-tab-sleeper.persist-protection": false });
  assert.equal(second.getActiveMutationObservers(), 1);

  // Case A: TabOpen fires before Zen assigns tab.id synchronously right after addTab() returns.
  const copy1 = createMockTab({ id: "", url: "https://one.example/", pending: true });
  second.storedTabs.push(copy1);
  second.gBrowser.tabContainer.dispatchEvent("TabOpen", { target: copy1 });
  assert.equal(copy1.hasAttribute(PAGE), false);
  copy1.id = "t1";
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(copy1.getAttribute(PAGE), "loaded");
  assert.equal(copy1.getAttribute("data-zen-sleeper-protected"), "true");

  // Case B: Zen assigns tab.id asynchronously later, observed via MutationObserver on attribute "id".
  const copy2 = createMockTab({ id: "", url: "https://two.example/", pending: true });
  second.storedTabs.push(copy2);
  copy2.id = "t2";
  second.emitTabIdMutation(copy2);
  assert.equal(copy2.getAttribute(PAGE), "loaded");
  assert.equal(copy2.getAttribute("data-zen-sleeper-protected"), "true");

  // Cleanup disconnects the MutationObserver cleanly.
  second.modUnload();
  assert.equal(second.getActiveMutationObservers(), 0);
});
