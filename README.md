# Zen Tab Sleeper

[![CI](https://github.com/Wayfinder24/zen-tab-sleeper/actions/workflows/ci.yml/badge.svg)](https://github.com/Wayfinder24/zen-tab-sleeper/actions/workflows/ci.yml)

A lightweight [Sine](https://github.com/CosmoCreeper/Sine) mod for **Zen Browser** and **Zen Twilight** that automatically unloads inactive tabs across all Zen workspaces using the browser's native tab discard pipeline (`prepareDiscardBrowser` + `discardBrowser`).

No WebExtension overhead, no build step, no runtime dependencies, and full support for clean live unloading when disabled or uninstalled in Sine.

> **AI Disclosure:** AI was used to assist in creating this mod, including its code, tests, and documentation.

---

## Highlights

- **Cross-workspace LRU eviction** — Sweeps every Zen workspace, unloading background workspaces first and oldest-idle tabs first (note: Zen pins tabs inside Zen Folders, so **Protect pinned tabs** keeps them loaded by default unless turned off).
- **Zen-aware protections** — Respects Essentials, pinned tabs, Glance, placeholders, atomic split views, media/sharing grace periods, tabs marked not discardable, DevTools, Private Windows, and Zen's native exclusion list.
- **Sleep & dialog safe** — Shifts idle timers across OS sleep/hibernate clock jumps and backs off for 15 minutes when the browser declines to unload a tab.
- **Right-click control** — Adds a **Tab Sleeper** submenu to the tab context menu with live status, per-tab protection, one-click domain whitelisting, session pause, and manual sweeps.

---

## Install

1. Install [Sine](https://github.com/CosmoCreeper/Sine) in Zen and restart the browser as instructed.
2. In **Settings → Sine Mods**, enable **Enable installing JS from unofficial sources** (`sine.allow-unsafe-js` in `about:config`).
   > **Security note:** Only enable this for repositories you trust—JS mods run with browser privileges.
3. Choose **Add from GitHub repository**, enter `https://github.com/Wayfinder24/zen-tab-sleeper`, then install and enable **Zen Tab Sleeper**.
4. Adjust settings in Sine's mod preferences. Changes apply immediately.

---

## How It Works

### Timers, Ordering & Limits

- **Sweep cycle:** Inspects loaded tabs across all Zen workspaces (`gZenWorkspaces.allStoredTabs`, including Zen Folders) every **60 seconds** by default.
- **Workspace timeouts:** Tabs idle for **30 minutes** (active workspace) or **10 minutes** (background workspaces) become eligible to unload. Set either timeout to `0` to disable timeout-based unloading for that scope; background workspace unloading also has its own toggle.
- **Eviction order:** Eligible tabs are unloaded **background workspaces first, then oldest-idle first (LRU)** instead of arbitrary tab-strip order.
- **Minimum loaded floor:** During Tab Sleeper's own sweeps, keeps at least **5 loaded regular tabs** across all workspaces by default. Protected Essentials, protected pinned tabs, placeholders, Glance tabs, and the blank copies that window sync keeps for tabs shown in another window do not count toward this floor, so they cannot starve regular working tabs. With window sync and several windows open, each window keeps its own floor for the pages it holds.
- **Optional loaded-tab cap:** **Maximum loaded regular tabs** (`0 = unlimited`) trims the oldest eligible tabs even before their idle timeout expires during Tab Sleeper's own sweeps, while still respecting every protection and never dropping below the minimum-loaded floor. Under Zen's window sync, both the minimum floor and maximum cap apply per window for the pages that window holds. Neither the floor nor the cap constrains Firefox's independent low-memory tab unloader, which can still unload tabs below those counts under OS memory pressure and does not honor Tab Sleeper's per-tab protection or domain whitelist.
- **OS sleep/hibernate protection:** When the system clock jumps forward while asleep, tracked idle timestamps shift forward by the sleep duration so waking your machine does not immediately unload active tabs.
- **Declined-unload backoff:** If the browser declines to discard a tab (for example, due to a `beforeunload` handler or open dialog when force-discard is off), that tab enters a **15-minute cooldown** instead of being flushed every sweep. Selecting or restoring the tab, changing its URL, or running a manual sweep clears the cooldown.

### Protections & Exceptions

- **Always protected:** The selected tab, any tab visible on screen in the active split view or Glance (`zenModeActive`), already-unloaded or loading tabs, tabs marked not discardable (for example by an extension using `autoDiscardable: false`), Zen placeholders and Glance tabs, and internal/unsupported URLs (`about:`, `chrome:`, `moz-extension:`, `view-source:`, `file:`, `data:`, `blob:`, `javascript:`).
- **Protected by default (configurable):** Essentials, pinned tabs, split-view and multi-selected tabs, audible/PiP/sharing tabs, tabs with an open WebRTC connection or stream, tabs with DevTools open, and Private Browsing windows. Tabs synced across multiple open windows are protected only when the opt-in workaround below is enabled.
- **Media grace period:** When audio, Picture-in-Picture, screen/camera sharing, or a WebRTC connection stops, the tab's idle timer restarts from that moment so pausing playback never triggers an immediate unload.
- **Atomic split views:** Because Zen unloads an entire split view when any pane is discarded, disabling split-view protection only unloads a split when *every* loaded pane is eligible, flushes `SessionStore` state on all panes before discarding, and ensures the group will not drop loaded tabs below the floor. Because Zen force-discards the other panes itself, a split is left loaded when any pane would show a leave-page prompt (even with force discard on) or has a dialog open (unless force discard is on). Switching away from a split view stamps all sibling panes.
- **Per-tab protection:** Right-click any tab → **Tab Sleeper → Protect Tab from Auto-Unload**. Protected tabs show a small amber dot on the favicon (anchored to `.tab-icon-stack`, keeping collapsed sidebars centered) and persist across restarts via `SessionStore` by default. With Zen's window sync, protecting a tab in one window protects it in every synced window.
- **Domain whitelist:** Comma- or newline-separated hostnames, IPv6 literals, or subdomain wildcards using `*.` (e.g., `github.com, *.notion.so, localhost`). Pasted URLs and IDNs are normalized to their hostname. Wildcards match subdomains only, not the apex domain. Zen's legacy `zen.tab-unloader.excluded-urls` list is also respected by default when present (matched by hostname).
- **Dim and desaturate unloaded tabs (on by default):** Makes unloaded background tabs colorless (grayscale) and semi-transparent (30% opacity, lifting slightly to 55% on hover for legibility) so they stand out clearly from loaded tabs while keeping the amber protection badge in color. With window sync, every synced window dims a tab according to whether its page is loaded in any of them. If `browser.tabs.fadeOutUnloadedTabs` or `browser.tabs.fadeOutExplicitlyUnloadedTabs` is also enabled, tabs may appear extra dim depending on theme overrides.
- **Force discard (off by default):** Overrides Firefox's open-dialog block (dismissing open dialogs and potentially losing unsaved work). It does not bypass `beforeunload` / `permitUnload` refusals.

> **Zen Window Sync workaround ([zen-browser/desktop#17633](https://github.com/zen-browser/desktop/issues/17633)):** Unloading a synced tab in one window via `gBrowser.discardBrowser` and later navigating it in another synced window can cause Zen's docshell swap to revert the tab's session history to the pre-unload page. **Protect tabs synced across multiple windows** is an opt-in workaround (off by default) for builds that still have the bug—single-window users and unsynced tabs are unaffected. The fix is upstream in [zen-browser/desktop#17635](https://github.com/zen-browser/desktop/pull/17635) (commit `74c6c8f`), so enable it only on Zen builds older than the one that includes it, and drop it once you're past.

### Context Menu (**Tab Sleeper**)

Right-click any tab and open **Tab Sleeper**:

| Action | Behavior |
| --- | --- |
| **Status** | Live status for the clicked tab (e.g. `Sleeps in ~14m`, `Protected (Pinned)`, `Whitelisted (*.notion.so)`). |
| **Protect Tab from Auto-Unload** | Toggles per-tab protection (persisted across restarts by default). |
| **Whitelist / Remove `<domain>`** | Adds or removes the tab's exact hostname, or shows the matching wildcard / Zen rule. |
| **Pause Auto-Unloading** | Pauses automatic sweeps in every window until you resume or close the browser. |
| **Sweep Idle Tabs Now** | Runs an immediate sweep respecting timeouts, protections, and the minimum-loaded floor (bypasses pause, Private Window skipping, and decline cooldowns). |
| **Unload Other Tabs in Workspace** | Immediately unloads eligible tabs in the active workspace, bypassing timeouts and the minimum-loaded floor while still respecting all protections. |

---

## Preferences

All preferences live under Sine's mod settings (`zen-tab-sleeper.*` in `about:config`):

| Preference | Default | Description |
| --- | --- | --- |
| Active workspace idle timeout | `30` min | Minutes before active-workspace tabs sleep (`0` = disabled). |
| Unload tabs in background workspaces | `On` | Enable automatic unloading in non-active workspaces. |
| Background workspace idle timeout | `10` min | Minutes before background-workspace tabs sleep (`0` = disabled). |
| Sweep interval | `60` sec | How often the mod checks for idle tabs (minimum `1` sec). |
| Minimum loaded regular tabs | `5` | Minimum regular tabs kept loaded across all workspaces during Tab Sleeper sweeps (does not constrain Firefox's low-memory unloader). |
| Maximum loaded regular tabs | `0` | Optional cap before trimming oldest eligible tabs during Tab Sleeper sweeps (`0` = unlimited). |
| Protect Essentials | `On` | Keep Zen Essentials loaded. |
| Protect pinned tabs | `On` | Keep pinned tabs loaded. Essentials follow their own setting. |
| Protect split-view and multi-selected tabs | `On` | Keep split views and multi-selected tabs loaded. |
| Protect audible, PiP, sharing, and WebRTC tabs | `On` | Keep media, screen/camera-sharing, and WebRTC tabs loaded (with post-stop grace period). |
| Protect tabs with DevTools open | `On` | Keep tabs with an active DevTools toolbox loaded. |
| Protect tabs synced across multiple windows | `Off` | Opt-in workaround: skip unloading tabs that have a synced copy in another open window (Zen `#17633`, fixed upstream in `74c6c8f`). |
| Ignore Private Browsing windows | `On` | Skip automatic unloading in Private Windows. |
| Remember per-tab protection across restarts | `On` | Persist per-tab protection via `SessionStore`. |
| Domain whitelist | *(empty)* | Comma- or newline-separated domains or `*.domain` wildcards. |
| Respect Zen's legacy excluded URLs | `On` | Also honor `zen.tab-unloader.excluded-urls` when present (matched by hostname). |
| Dim and desaturate unloaded tabs | `On` | Make unloaded background tabs grayscale and semi-transparent (30% opacity, 55% on hover). |
| Force discard tabs with open dialogs | `Off` | Override Firefox's open-dialog block (may lose unsaved work; does not bypass `beforeunload` refusals). |
| Log sweep decisions to Browser Console | `Off` | Verbose `[Zen Tab Sleeper]` logging for troubleshooting. |

---

## Development & Debugging

### Automated Checks & Tests

Run the zero-dependency validation checks (syntax, manifest/preference integrity, and chrome-context security guardrails) and unit test suite (requires Node 22+):

```bash
node scripts/check.mjs
node --test
```

### Live Browser Debugging

1. Temporarily lower the timeouts and minimum loaded tab count in Sine's preferences, open pages across multiple workspaces, and wait for a sweep or trigger one from the context menu.
2. Enable **Log sweep decisions to the Browser Console**, open the Browser Console (**Ctrl+Shift+J**), and filter for `[Zen Tab Sleeper]`. Errors and invalid numeric preferences are always logged once per window even with debug logging off.
3. **Maintainers:** Enable the tracked pre-commit hook once per clone so `updatedAt` in `theme.json` updates automatically whenever mod files (`zen-tab-sleeper.uc.mjs`, `userChrome.css`, `preferences.json`, `theme.json`) are committed:

   ```bash
   git config core.hooksPath .githooks
   ```

   Sine detects updates by comparing `updatedAt` in `theme.json` (not `version`). Bump `version` on each release for clarity, and let the pre-commit hook update `updatedAt` (or run `node scripts/update-theme-timestamp.mjs` manually at any time).

---

## License

Copyright © 2026 Wayfinder24. Licensed under the [Mozilla Public License 2.0](LICENSE).
