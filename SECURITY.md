# Security Policy

## Security Model

Zen Tab Sleeper is a [Sine](https://github.com/CosmoCreeper/Sine) JavaScript mod loaded into Zen Browser's chrome context (`chrome://browser/content/browser.xhtml`), which requires enabling `sine.allow-unsafe-js`. Because chrome-context scripts run with browser privileges, this mod is intentionally minimal and auditable:

- **Zero external dependencies** and no build step.
- **Zero network requests** and no telemetry.
- **Zero filesystem or process execution APIs.**
- **Zero HTML injection or dynamic code evaluation sinks** (`innerHTML`, `eval`, `new Function`, etc.) — enforced automatically in CI via `scripts/check.mjs`.
- **Limited browser touchpoints:** reads/writes `zen-tab-sleeper.*` preferences, reads `zen.tab-unloader.excluded-urls`, `browser.tabs.fadeOutUnloadedTabs`, and `browser.tabs.fadeOutExplicitlyUnloadedTabs`, inspects open windows/dialogs/DevTools/WebRTC state read-only (`Services.wm`, `getTabDialogBox`, `DevToolsShim`, `webrtcUI`, `PrivateBrowsingUtils`), stores optional per-tab protection flags in `SessionStore`, and unloads tabs via Zen/Firefox's native `prepareDiscardBrowser` and `discardBrowser` APIs.

## Supported Versions

Only the latest release on the `main` branch is actively supported.

## Reporting a Vulnerability

If you find a security issue (for example, a chrome-context injection bug, privilege escalation vector, or data-loss edge case bypassing protections), please **do not** open a public issue.

Instead, report it privately through [GitHub Private Vulnerability Reporting](https://github.com/Wayfinder24/zen-tab-sleeper/security/advisories/new) and include:

- A clear description of the issue and potential impact
- Steps to reproduce (including Zen Browser version, Sine version, and relevant preferences)
- Any Browser Console (`[Zen Tab Sleeper]`) output if applicable
