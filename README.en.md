<div align="center">

<img src="docs/assets/banner-dsh-deepseek-web-login.jpg" alt="dsh-deepseek-web-login — drive DSH agents with a chat.deepseek.com web login" width="900">

[中文](README.md) · [**English**](README.en.md)

[![License](https://img.shields.io/badge/license-Apache--2.0-263146?style=flat-square&labelColor=0b1220)](LICENSE)
[![DSH Plugin](https://img.shields.io/badge/DSH-plugin-4f46e5?style=flat-square&labelColor=0b1220)](https://github.com/deepseek-ai/deepseek-harness)
[![Provider](https://img.shields.io/badge/provider-deepseek--web-06b6d4?style=flat-square&labelColor=0b1220)](#models)
[![Tests](https://img.shields.io/badge/tests-80%20test%20files-10b981?style=flat-square&labelColor=0b1220)](#testing)
[![CI](https://github.com/cv-superding/dsh-deepseek-web-login/actions/workflows/ci.yml/badge.svg)](https://github.com/cv-superding/dsh-deepseek-web-login/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/cv-superding/dsh-deepseek-web-login?style=flat-square&labelColor=0b1220&color=f59e0b)](https://github.com/cv-superding/dsh-deepseek-web-login/releases)
[![Status](https://img.shields.io/badge/status-unofficial%20%C2%B7%20use%20at%20your%20own%20risk-ef4444?style=flat-square&labelColor=0b1220)](#disclaimer)
[![PRs](https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat-square&labelColor=0b1220)](#contributing)

**Unofficial DSH plugin: use the chat.deepseek.com web models as a DSH LLM provider — browser-login capture, PoW solving, SSE streaming, prompting-based tool calls, and image input. No API key.**

</div>

---

## What it is

DSH (DeepSeek Harness) reaches models through **provider adapters** on `ctx.llm`. This project implements the
`deepseek-web` provider — it does not call the official API. It reuses your **already logged-in web session**:
proof-of-work challenges, chat sessions, SSE streaming and file upload all go through the web client's
private endpoints.

So you can pick `DeepSeek 网页 · 快速模式` (web fast mode) in the model picker and run DSH agents on the
free web quota.

<img src="docs/assets/architecture.svg" alt="Architecture and data flow" width="1000">

### Diagnostics

The settings panel includes transport and login checks to help identify local network or credential problems.
A connectivity check is not a safety guarantee; generation probes may consume quota. Do not use transport
settings or diagnostics to imitate a browser or work around service restrictions.

## How it works (and why it is not a "reverse proxy")

The two questions we get most: **does it drive the DOM, or intercept the page's requests? Is it a reverse
proxy?** Neither. It builds the requests itself and sends them straight to the web app's private endpoints.
The accurate label is an **unofficial client for the web app's private API**.

| Stage | What happens | How |
| --- | --- | --- |
| **① Login capture** (once) | Signs in through an **isolated browser profile** and reads the authorization information and cookies required by the web provider; credentials are stored locally | CDP or Electron login-window API, depending on the DSH host |
| **② Request building** (every call) | Builds requests for the private web protocol and handles PoW / SSE | the plugin's request code |
| **③ Sending** | Uses the system browser's network capability by default; Node fetch is also available. Transport choice does not mean safer access or immunity from restrictions | see "Transport" below |
| **④ Parsing and bridging** | Decodes the `response/fragments` SSE frames itself and splits thinking from answer text; tool calls use a **prompt-based protocol** (the web app has no native function calling) | in-house parser |

**Step ① reads the authorization information needed by the provider from its isolated login window.** It does
not modify traffic from your everyday browser or act as a forwarding proxy. After capture, the window can close;
the plugin still calls the web app's private endpoints directly, with the account and terms risks described above.

### Why it is not a "reverse proxy"

A reverse proxy is an **intermediary**: the client believes it is talking to the origin server while the
request is forwarded through another hop. There is no intermediary here — **the plugin is the client**,
talking to DeepSeek as the web app does. No forwarding layer, and no extra local service to run.

### How it differs from the two common alternatives

| | DOM automation (e.g. cuckoo-code) | Request hooking (browser extension, e.g. deepseek-pp) | This plugin |
| --- | --- | --- | --- |
| **Who sends the request** | **The page** | **The page** | **The plugin itself** |
| Where the session comes from | You sign in inside its window | Your everyday browser's session | Captured once, stored locally |
| When the site is redesigned | Selectors break | Only depends on endpoint paths | Only depends on endpoints, never touches the DOM |
| Browser must stay open | Yes | Yes | **No** |

Both alternatives share one property: **the browser sends the requests**. This plugin is the sender instead.
The trade-off is that endpoint changes require updates; what you get is independence from the DOM and
unattended background operation.

## Screenshots

The settings panel is split into **7 tabs** (one page at a time): **Account** (login status /
current account / **account library** / manual token) · **Models** (available models /
connectivity test) · **Request control** (request pacing / session cleanup with three ranges / **call ledger**) ·
**Transport** (connectivity diagnostics) · **Context** (full resend / chained incremental) ·
**About** (version & updates / data locations / risks).
The action-feedback strip sits above the tab bar, so it stays visible from any tab.

Settings panel (real screenshot, taken before the tab split): current account / login status (adapter registration, credential source, PoW WASM, server-side verification) / three login paths (Microsoft Edge · default browser · recover from a logged-in window) / manual token.

<img src="docs/assets/screenshot-settings.png" alt="DSH settings panel · DeepSeek web login (real screenshot)" width="820">

DSH's usage-stats page on the free web channel — 10.4M tokens / 164 calls in a single day:

<img src="docs/assets/screenshot-usage-stats.png" alt="DSH usage stats · deepseek-web free channel" width="820">

## Features

| | |
|---|---|
| 🔐 **Unofficial web-session provider** | Captures the web login state in an isolated local browser profile and stores credentials on this machine; this is not an official API connection |
| 🧩 **Web protocol compatibility** | Implements the web endpoint's current request and response flow; upstream changes may break it without notice |
| 🌊 **Streaming** | Handles both the `response/fragments` format (THINK/RESPONSE) and the direct `thinking_content`/`content` paths, including `{o:"APPEND"}` and bare `{v}` continuations; logical-stream dedup so snapshots never double-emit |
| 🛠 **Tool calling** | The web endpoint has no native function calling → a prompting JSON protocol plus a streaming filter (cross-chunk markers, fenced blocks, multiple calls, false-positive fallback) that synthesizes `tool-call` blocks and `finish: tool-calls`; tool definitions are emitted under a 56k-character budget, and when that is exceeded the **names of the omitted tools are listed** with an instruction not to guess their parameters |
| 🛡 **Drift covered twice** | The instructions explicitly forbid XML/DSML markup (the model then refuses that format by itself), and the parser accepts both the JSON and XML/DSML families (`\|DSML\|` prefix, hyphenated `dsml-` tags, bare `<invoke>`, CDATA) |
| 🩹 **Lenient JSON repair** | Models write Windows paths with single backslashes: `\A` is an illegal escape while `\r` is legal and would silently turn `\resources` into a carriage return. A chain of repair candidates restores paths literally; if nothing parses, the text is passed through — **content is never silently dropped** |
| 🖼 **Image input** | Not native multimodal input: images are uploaded via `/api/v0/file/upload_file` and referenced with `ref_file_ids`. The same image appearing more than once in history is deduplicated (the server rejects duplicate ids). Verified against a generated left-red/right-blue PNG — the model answered "left=red, right=blue" |
| 🧹 **Session hygiene** | One temporary chat session per call, deleted afterwards. Verified: the web chat list is byte-identical before and after |
| 🎛 **Settings panel** | Status, browser login, recover-from-window, manual token, connectivity test (host API at `/deepseek-web-login/api/*`) |
| 🔓 **Logout / switch account** | A dedicated "current account" card: **log out** — also clears the chat.deepseek.com storage inside the Electron partition, so the session is really gone and you can log in as somebody else — plus "log out and sign in as another account". Two-step confirmation, so no accidental logout |

<img src="docs/assets/tool-bridge.svg" alt="Tool-calling protocol bridge" width="1000">

## Quick start

```bash
# A: from the release tarball (recommended, no build step)
dsh plugin --profile desktop add ./dsh-deepseek-web-login-2.4.1.tgz

# B: git install (requires github.com reachability)
dsh plugin --profile desktop add github:cv-superding/dsh-deepseek-web-login

# C: install from npm (no git, no build step)
#   confirm it is published first: npm view dsh-deepseek-web-login version  (else use A/B)
dsh plugin --profile desktop add dsh-deepseek-web-login
```

> ⚠️ **If "Update" in the DSH plugin market fails** (reporting `update failed and restoration of the
> previous build could not be verified`, with a parenthetical about "the exact GitHub commit before
> the update"), that parenthetical only explains **why automatic rollback was unavailable** — it is not
> the cause. If the current installation source is Git, the market fetches updates from GitHub, and
> the host may be unable to restore the previous commit after a failure. You can pin or reinstall using:

```bash
# 1) Pin to the current version (example; replace with the latest tag when upgrading)
dsh plugin --profile desktop add github:cv-superding/dsh-deepseek-web-login#v2.4.1

# 2) Use the release tarball (no git; download the matching version from Releases)
dsh plugin --profile desktop add ./dsh-deepseek-web-login-2.4.1.tgz

# 3) Install from npm (no git, no build step; check `npm view dsh-deepseek-web-login version` first)
dsh plugin --profile desktop add dsh-deepseek-web-login
```

> Check whether npm installation is available with `npm view dsh-deepseek-web-login version`; if no
> version is returned, use option A or B. Plugin-market metadata may be cached, so the Releases page
> is the direct source for the tarball.

### 2. Log in once
`--profile desktop` is the profile used by DSH Desktop (the Electron app); use `--profile web` for a web profile.
Restart DSH — the plugin is assembled as a bundle and loads automatically.

Then: **Settings → DeepSeek 网页登录 → 浏览器窗口登录**, log in normally in the window that opens
(phone / email / verification code all work). The window closes itself once the credentials are captured.
Finally pick provider **`DeepSeek 网页版（免费）`** → `DeepSeek 网页 · 快速模式` in the model picker.

> ⚠️ **Do not run concurrent chat windows on one web account.** Users have reported temporary restrictions after concurrent use. For additional windows, use another DSH-supported provider; do not switch accounts to bypass a restriction. See [Known limitations](#known-limitations).

Web-session tokens and cookies live only in the local account store (`~/.dsh/web-login/accounts/acc_*.json`, indexed by `accounts.json`), never in this repository. The old single-account `deepseek-auth.json` is migration-only, not the current primary store. **Current account → log out** removes that account's credentials and browser partition storage.

The optional **Remember password** checkbox stores the email and password separately, in **plaintext** at `~/.dsh/web-login/credentials.json` (0600 on POSIX). These passwords are excluded from account backups. There is currently no clear-password button in the panel; to erase them, quit DSH and delete that one local file.

Manual-token mode stores the token you provide and may lack optional web-session metadata. Browser login can
capture additional session information, but neither path guarantees that the service will accept requests.
> 💡 **The browser-login button clears the previous login state first** — it drives a dedicated
> profile (`~/.dsh/web-login/browser-profile`, which never reads or writes your everyday Edge cookies
> or history), so the window always opens on a clean sign-in page. If you would rather reuse a session
> that is still valid, use **Re-login** on the account row instead — that path deliberately keeps it.

If they are lost, **Recover from the logged-in window** reuses the persistent partition — no re-login needed.

## Models

Taken from the account's own server config (`GET /api/v0/client/settings?scope=model` → `model_configs`,
configVersion 81 at the time of writing): only `default` (fast mode) is enabled and switchable; `expert` and
`vision` are **disabled server-side and merged into fast mode**.

The plugin therefore exposes two entries — which are **not two models** but two presets of the same
`thinking_enabled` switch:

| model id | thinking | Best for |
|---|---|---|
| `deepseek-chat` | off | tool calls, rewriting, retrieval — fastest, cheapest |
| `deepseek-reasoner` | on | math, multi-step debugging, planning — reasons first (streamed as thinking blocks) |

Context (verified field by field on 2026-09-11 via `GET /api/v0/client/settings?scope=model`, configVersion 81):

- Hard per-request input cap: `input_character_limit = 2621440` characters (≈2.5 MiB)
- Attachment (`file_feature`) token budget: `token_limit = 890880` — **this is not the context window**.
  It was once mistaken for one (890880 = 870×1024, so a ÷1024 display reads "870K"). The server exposes no
  total-context field, so `contextWindow` is set to the advertised 1M (`1048576`).

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxPromptChars` | `400000` | Prompt character budget (excess is middle-truncated, keeping the system prompt, tool protocol and most recent turns). Larger values increase request size; range `[120000, 1500000]`, with the default leaving resource headroom |
| `maxRefImages` | `24` | How many images one request may carry (`ref_file_ids` length). The web endpoint caps that batch (measured: 40 pass, 52 rejected); going over rejects the **whole turn**, and then **every later turn in that conversation fails** because the images stay in the history. So only the most recent N are sent; skipped ones are marked `[earlier image omitted]` in the prompt. `0` = unlimited (**not recommended**). ⚠️ That "N images" is really **N image-content entries**: every `read_image` by the model, and every re-render / crop that changes the bytes, adds one — so it is usually far more than the number of images you pasted yourself. Since 0.1.79 the notice says "N image-content entries". Since 0.1.81 it is shown on a **ladder** instead: always the first time, then only once the number of skipped entries has doubled (and grown by at least 10) — 0.1.79's "only once per identical trim size" was not enough, because that signature contained the growing total. So it is O(log n) notices per conversation rather than one per turn |
| `idleTimeoutMs` | `120000` | SSE idle timeout |
| `deleteWebSessions` | `true` | Delete the temporary web chat session after each call |
| `autoContinue` | `true` | Auto-continue when an answer is cut mid-sentence (seamlessly appended to the same answer). The tail character decides: `，` `、` `；` `：` (and their ASCII forms) mean "clearly unfinished" and trigger a continuation; sentence-ending punctuation (`。` `！` `？` `）` …) counts as complete — including `…`, since an ellipsis may be a deliberate ending. It also gates the corrective round used when the model writes a tool program into the visible text instead of emitting a tool call |
| `maxContinuations` | `2` | Max auto-continuation rounds (each round is a new web request, so it spends more of the free quota) |
| `minRequestIntervalMs` | **`2000`** | Lower bound of the gap between two web calls, measured from when the previous one **finished** |
| `maxRequestIntervalMs` | **`4000`** | Upper bound; the actual wait is picked **randomly** inside the range (equal bounds = fixed interval) |
| `allowConcurrent` | **`false`** | Allow concurrent requests on one account. Off by default: calls queue (FIFO) |
| `sessionCleanup` | **`deferred`** | Temp-session cleanup: `immediate` (delete 1.5s after each call) / `deferred` (batched, default) / `keep` (never delete) |
| `sessionCleanupDelayMs` | `90000` | deferred: max wait before flushing the queue (scalar fallback when no range is set) |
| `sessionCleanupBatchSize` | `8` | deferred: flush as soon as this many sessions are queued (scalar fallback) |
| `cleanupBatch` | `6~10` | deferred: allowed batch-size range for queued cleanup |
| `cleanupDelayMs` | `60000~120000` | deferred: maximum wait range before queued cleanup |
| `cleanupGapMs` | `800~2500` | allowed spacing range for individual cleanup requests |
| `transport` | **`chromium`** | Transport: `chromium` = system browser network via CDP / `node` = Node fetch; neither is a safety guarantee |
| `contextMode` | **`full`** | Context feeding: `full` = resend the whole prompt every turn / `chained` = send only the delta and hang it off the previous answer (see below) |
| `probeIntervalMs` | `1800000` | Read-only login-state probe interval (ms); `0` disables. Uses `users/current`, zero quota |

`maxPromptChars` caps the amount of transcript text this plugin sends in one request. A larger value can
increase request size and token use. This local cap does not define or override the provider's limits, and
changing it does not guarantee that requests will be accepted.

### Context feeding: full resend vs chained incremental

The default **full** mode sends the transcript to the web endpoint with `parent_message_id: null`. The **Context**
tab can enable **chained** mode: later requests send only the new portion and use the previous answer's message id
as the parent. This relies on the service retaining the prior chain; if the chain is missing, stale, or larger than
the configured budget, the plugin falls back to a full request. Chained mode is a protocol and bandwidth option,
not a way to avoid moderation or service limits.

So `full` stays the default (identical to 0.1.61 and earlier), while `chained` follows a "save when safe, fall back
on any doubt" policy — any of these restarts the chain (full prompt + `parent=null`; it only costs a few tokens):

| Falls back to full when | Why |
| --- | --- |
| New session / session rotated / account switched | a chain belongs to one specific session |
| The fixed head (system prompt + tool catalogue) changed | the chain head is stale |
| History is not a **strict append** (compacted, rewritten, rolled back) | the delta cannot be computed |
| Nothing new this turn / the delta itself exceeds budget | nothing worth saving, or the risk outweighs it |
| Previous stream failed, was cancelled, or no `message_id` arrived | the parent may not exist any more |

The decision logic is a pure function (`src/context-feed.ts`), covered by `tests/check-context-feed.mjs`
(the rules) and `tests/check-context-chain.mjs` (wiring and lifecycle, fake transport + fake SSE).

### Request controls

The plugin serializes provider calls by default and applies a minimum interval to reduce accidental overlap
inside DSH. These controls are not an account-safety feature and do not override provider policy. Do not
increase concurrency or rotate accounts in response to a restriction; stop requests and follow the service's
instructions.

The settings panel exposes the call interval and concurrency switch. Changes are stored locally at
`${DSH_HOME:-~/.dsh}/web-login/gate.json`; settings-panel values take precedence over plugin entry config.

### Transport layer: Chromium network stack by default

By default, requests use Electron's Chromium-backed network transport; the settings page can switch to
Node fetch. This is a transport compatibility option, not a promise of matching a consumer browser or
avoiding service restrictions. It adds no transport dependency.

### Session cleanup and diagnostics

The plugin tracks temporary web sessions and queues their cleanup, with bounded batch and wait settings
in the panel. This is resource management only; it is not a way to imitate a person or bypass service
controls. The transport diagnostics can help distinguish network setup from login failures; generation
probes may consume quota, so check the panel's prompt before running them.

⚠️ The Chromium stack **follows the system proxy** (Node ignores it entirely). If your proxy still
points at `127.0.0.1:7897` while the VPN is off, requests will fail — switch back to `node`.

### Account library, call ledger, login probe

**When credentials die, the panel tells you what to do.** An account that fails the probe is
flagged **"needs re-login"** and gets a **"re-login this account"** button on its own row. Unlike
"add new account", re-login by default **does not clear the browser session**: adding must
clear it (otherwise the window opens already logged in as the old account and you capture that one
again), whereas repairing the *same* account is the opposite — keeping it means the window may reuse
it immediately with no password at all.
**An account already known to be dead will not have requests sent for it.** A failing probe writes
the reason onto the account record, and since 0.1.80 the adapter **reads that record before sending
anything**: if the failure is an **authorization** one (`Authorization Failed` / `invalid token` /
`HTTP 401` or an `HTTP 403` with explicit authorization-failure text), it returns "this account's login state is invalid (…), the request was not sent"
instead of burning a whole round. Before this, the probe's verdict was used **for display only**
(red flag + log) — a token declared dead at 22:42 was still used at 22:50 to retry the upload of
14 images one by one.
⚠️ **Network failures (offline, timeouts, 5xx, 429) never block** — the credentials are fine there,
and blocking on them would lock a healthy account out. So if an account is blocked but you are sure
it still works, run **"verify all"** once (read-only probe, zero quota) to clear the flag.

⚠️ The exception is an account that is **already flagged as failed**: there the browser session is
cleared first, because that session is exactly what went bad — reusing it would capture the same
dead credential over and over (you would click re-login any number of times and it would never work).
The record is updated **in place**, so whichever account you
are currently using does not change.

**Cookie expiry composition is recorded at capture time** — per cookie, whether it is session-scoped
or persistent, and when the latest one expires; shown as
`5 items · 1 session · 4 persistent · smidV2 399 days left`.
⚠️ This is **not** the lifetime of your login. Measured: the real credential is the `token`
(token alone works; token-less requests are rejected with `40002 Missing Token`), so cookie expiry is
only an **upper bound on the browser side**. Older records and manually pasted tokens have no such
info and the panel says "not recorded (will be filled in on your next login)".

- **Account library** (`~/.dsh/web-login/accounts/`): keep several DeepSeek web accounts, switch with
  one click, add a **note** (the per-account label), remove, export/import backups (export writes locally and shows its path; import opens a **native OS dialog**). Switching takes effect on the **next** request.
- **Groups**: create / rename / delete groups, assign an account with the per-row dropdown, sections
  collapse (state is local only), and the group holding the **current account is pinned to the top** so the
  account you are using never sinks. Inside a group the order is still newest-captured-first.
  Group definitions live in `~/.dsh/web-login/groups.json` and an account only stores a pointer, so
  **deleting a group never deletes accounts** — orphans fall back into "Ungrouped".
  Groups affect **display only**: switching, session reuse and cleanup ignore them.
- **Verify all**: one read-only `users/current` probe per account (**zero quota**, run serially) to refresh
  login state, fill in account names and clear recovered failure marks. Not the same as the per-account
  "refresh" button, which re-reads `/status`.
  **Switching accounts does not lose your conversation** — the transcript lives locally in DSH and
  every request re-sends the whole history; the account is just a pass and a quota owner.
- **Call ledger**: per-day JSONL (metadata only, no conversation content or credentials) showing
  local spacing between chat calls (p50/p90/min) for troubleshooting accidental overlap, plus the
  **failure breakdown** (throttled / account muted / auth / network). These timings do not reveal the
  provider's enforcement criteria or define a safe interval.
- **Login probe**: a read-only `users/current` check 20s after startup and every 30 minutes
  (`probeIntervalMs`, zero quota, can be disabled) so an expired login is discovered *before* a long
  task fails midway.
- **Mute countdown**: when an account is temporarily limited, the panel can show the remaining time.
  The state can come from a rejected generation or from `chat.is_muted / mute_until` in
  `users/current`. If that response omits `chat`, the probe does not guess or overwrite the stored state.

> ⚠️ **Automatic account switching exists but is disabled by default.** Do not enable it to bypass
> throttling, a temporary restriction, or a ban. Switching accounts does not clear a service-side restriction,
> and the provider may associate accounts. When a restriction occurs, stop requests and follow the provider's
> guidance. Account backups contain complete login credentials; never share them or commit them.

**"Sign in a new account" vs "Sign out" — the difference matters:**

- **Sign in a new account (add)** clears the browser-side login state only, then **adds the new
  account to the library without switching to it**. The account you are using is untouched; click
  *Switch* in the list to start using the new one. This is how you keep several accounts side by side.
- **Sign out** **removes that account from the library** — both the local credentials and the browser
  login state are cleared. It is not "just log out". Export a backup first if you want to keep it.

The **Account** tab is also split into two sub-pages (**Login status** / **Account library**) so you
never have to scroll through both halves at once.

**Export and import use different file flows.** Export writes a complete credential backup on the host at
`~/.dsh/web-login/exports/` and returns only the path and account count to the panel; it does not offer a
Save As dialog. Import opens the native **Open** dialog and passes the selected file path to the host for
reading. Backup files contain login-capable credentials—store them securely and do not share them.

## Known limitations

- **Avoid concurrent chat windows on one web account**: the provider may reject or temporarily restrict concurrent generations. Stop and wait if this occurs; for additional concurrent work use another DSH-supported provider, not another web account.
- **Account display names are the server's masked values**: the web API only returns forms like `192******27` or `lidi*********+mn1@gmail.com`, so the raw email / phone number never reaches the plugin — showing the full identifier is **not possible**. Since 0.1.69 that value is no longer masked a **second** time: before, two Gmail accounts both rendered as `lid***@gmail.com` and looked like the same account
- **The account library refreshes itself**: the settings panel re-reads it every **3 seconds** while a login flow is in progress (so a captured account shows up on its own — before 0.1.67 you had to close and reopen the panel) and every **30 seconds** when idle (so the account name / limit / failure mark that the probe fills in appear by themselves). The list is only rebuilt when its content actually changed, so it will not steal a click from you.
- **No native tools**: tool calling is prompting-based. Drift is covered by both the instructions and the parser, but it remains model behaviour
- **The tool catalog has a budget**: the plugin tries to emit every tool definition DSH sends (before 0.1.33 the budget was 24k characters, which silently dropped 26 of 61 real tools). If the catalog still does not fit, the **names of the undescribed tools are listed** so the model asks the user for their parameters instead of guessing
- **60s per-request cap** (`completion_request_timeout_ms`): the web client resumes streams via `sse_auto_resume`; this plugin does not implement resumption and reports `max-tokens` when a stream ends without a `FINISHED` marker instead of pretending it completed
- **Images**: uploaded through the web file channel (`/api/v0/file/upload_file` → `ref_file_ids`). If an upload fails the plugin degrades to the `[image attached]` text marker **and says so at the top of the answer** ("N image(s) could not be sent to the model, ...") — before 0.1.66 the image was dropped silently and the log was the only trace. The same image appearing several times in history (user message plus an embedded `read_image` tool result) is deduplicated, because the server rejects duplicate ids (`biz_code 9 / invalid ref file id`) and a rejected session keeps failing on every later turn. **The upload filename must carry a supported image suffix** (png / jpg / jpeg / webp / gif): the server decides the type from the filename suffix, not from the multipart `content-type` — and the host gives `read_image`-style tool results a `name` that is **a bare sha256 with no suffix**. Since 0.1.68 `imageUploadName()` normalises it to `image.<ext>` (0.1.67 and earlier: every image coming back from a tool was rejected). **A rejected image reference (`code 9 / invalid ref file id`) is now self-healing**: the plugin drops those cache entries, re-uploads, and retries the turn — and if that is rejected too, it resends **without any images** so the session can never get stuck in a fail-on-every-turn loop (0.1.78; the retry only ever happens when nothing has been shown to the user yet, so no duplicated output). **An authorization failure while uploading aborts the remaining images** (the same token would be rejected for those too, so retrying them is pure waste) and the notice says how many were never attempted — 0.1.80; only `AUTH` short-circuits, a stray 5xx still lets the rest try. **Since 0.1.83 the later turns of a chained feed no longer re-reference earlier images**: when the server walks back the `parentMessageId` chain, the attachments of those messages are already in its context (measured: two differently laid-out images, neither carried on turn 2, both answered 4/4) — so the old "re-send the most recent 24 on every turn" was pure redundancy, and it made the web UI show the same batch under every new message. References are now sent only on a **full resend** (new session / account switch / system-prompt change) or when the turn carries a **newly pasted** image
- **The DSH renderer treats a single `$` as inline math (not this plugin's doing)**: DSH's frontend markdown enables `singleDollarTextMath`, so any text containing `$` is rendered as math — **the `$` disappears, `-` becomes `−` (U+2212), `|` becomes `∣` (U+2223), letters get split one per line while digit runs such as `256` stay together**. PowerShell / bash commands are hit hardest and it looks a lot like "the model produced garbage". Rule of thumb: **if the original text can be reconstructed verbatim, it is not model degradation** (degradation loses information; an encoding/rendering fault only re-encodes it). Workaround: wrap commands in fenced code blocks or backticks — code constructs do not run the math extension.
- **An answer that "stops halfway"** has two causes and since 0.1.70 both are visible instead of silent: (a) the model produced **thinking only** — no text, no tool call — which the adapter used to report as a normal `stop`, so the turn simply ended (it now reports a retryable `EMPTY_RESPONSE` and DSH resends automatically); or (b) the transcript-echo guard fired and **dropped everything from the matching line to the end of the answer**. The guard used to trigger on a *single* inline `[Tool Result for …]` — which is exactly how a model cites a tool result as evidence — so it could swallow the rest of a perfectly good answer. Inline markers are now split into **strong** (prompt truncation placeholders such as `truncated]` / `[N chars omitted]`; still dropped immediately) and **weak** (`[Tool Result` / `[status:` / `[System]`; held, and released as normal prose unless echo markers follow within the next two lines). When content really is dropped you get an explicit line at the end of the answer. **Limitation**: a citation sitting alone at the *start* of a line is byte-identical to a real replay and is still dropped — but you will see the notice. To avoid it entirely, tell the model not to paste raw tool output.
- Reasoning blocks are not replayed into history (token saving)
- `temperature` / `stop` / `max_tokens` have no web equivalent and are ignored; usage is estimated
- Free-tier rate limits apply; `429` carries `providerRetryAfterMs` for DSH's retry policy

## Testing

```bash
node tests/logic-test.mjs            # 81 logic checks (serialization / tool filtering / JSON repair / SSE / token decode / masking)
node tests/probe-live.mjs            # raw SSE event stream + timings (--big=N for long prompts)
node tests/probe-xml-live.mjs        # XML-marker scenario against the live model
node tests/probe-vision.mjs          # image channel (generates a red/blue PNG, uploads it, asks)
node tests/probe-batch-live.mjs     # live repro of incident #4 (deep thinking + a batch of 3 commands with $env:/Windows paths)
node tools/changelog-section.mjs 0.1.3  # print one CHANGELOG section (reused by the release workflow)
node tests/check-bundle.mjs          # verify every fix made it into lib/
node tests/check-image-refs.mjs     # image reference assembly (dedup + "the image was dropped" notice)
node tests/check-image-chain-send.mjs # chained feed sends only images the server has not seen (a newly pasted one must still go)
node tests/probe-upload-name.mjs    # live A/B: how the filename suffix affects upload (needs a logged-in account)
node tests/check-account-sync.mjs   # account library auto-sync (cadence + change signature)
node tests/check-account-groups.mjs # account groups (storage tolerance / CRUD / section ordering)
node tests/check-accounts-view.mjs  # /accounts sections must carry renderable views (title must not fall back to the id)
node tests/check-login-fresh.mjs    # optional login-state wipe before sign-in (profile + partition, idempotent)
```

Two assertions are frozen from a real incident: a tool call containing an unescaped Windows path once failed
to parse and leaked into the answer as text. It must now parse, with the path restored verbatim.

CI (`.github/workflows/ci.yml`) runs both commands on every push to `main` and every PR; pushing a `v*` tag
makes `.github/workflows/release.yml` create the GitHub Release and attach the tarball, using the repository token
(so a maintainer never needs a personal token).

Another real incident: the model omitted the closing brace of each call object in a batch of three, so the
whole `{"tool_calls":[…]}` block leaked into the answer. The filter now closes such braces structurally —
but only when the array itself is closed (a truncated stream must never be repaired into a half command) —
and an unparsable protocol block is never emitted as answer text again: with no other text in the step it
reports a retryable `EMPTY_RESPONSE`, otherwise it appends a one-line notice and logs the raw block.

## Safety and account risk

This plugin uses **undocumented private web endpoints** from chat.deepseek.com; it is not the official API. The service can change its interfaces or terms at any time, and accounts may be throttled, temporarily restricted, or banned. Browser login, request pacing, session reuse, or a particular transport do **not** guarantee protection from enforcement. Do not rotate accounts, run concurrent windows, or disguise clients to bypass service limits; stop retrying when the service refuses requests and follow its guidance.

For account safety and stability, prefer an official API provider supported by DSH or a local model. Upstream DSH has an official DeepSeek provider, but the version checked for this guide is still prerelease `0.3.0-rc.4` and requires Node `^24.22.3 || >=26.13.1`. Check the DSH version, Node requirement, and upstream documentation first; it is not a drop-in replacement for older DSH installations.

This package retains the web-login provider for compatibility with existing users. Offline tests cannot verify whether the service will accept a request or guarantee that an account will not be restricted. When reporting a problem, include plugin/DSH versions, time, and redacted error codes only—**never send tokens, cookies, passwords, or complete request headers**.

**Past successful use is not evidence of safety**

Restriction behavior can vary by account and over time. Do not assume a rate limit is temporary or that a
backoff will make retries appropriate. If the service refuses or limits requests, stop and follow its guidance.

**Local request-size diagnostics (only when no restriction is active)**

1. Count configured MCP servers and skills — entries are visible in `~/.dsh/profiles/desktop/cordis.patch.yml`
2. Check the sizes of `~/.dsh/prompt-inject.md` and `~/.dsh/AGENTS.md`
3. Review per-turn input under the "Token usage" tab
4. Disable MCP servers or plugin lines you no longer use; this only reduces local request size and is not a way to bypass a service restriction

These local controls can reduce accidental overlap and unnecessary requests; they do not change server-side
policy, prevent restrictions, or make a private web API connection compliant. Prefer an official DSH provider
or a local model when account safety and service support matter.

## Disclaimer

> ⚠️ **Unofficial.** Not affiliated with, endorsed by, or sponsored by DeepSeek. "DeepSeek" is a trademark of its owner.
>
> ⚠️ **Use at your own risk.** This plugin talks to a **private web endpoint** (not the official API). That may
> violate the service terms and may get your account rate-limited or banned. Evaluate it yourself; intended for
> learning, research and personal use only.
>
> ⚠️ **No credentials in this repo.** The web session is captured locally and stored in `~/.dsh/web-login/`.
>
> ⚠️ **Provided as is**, without warranty of any kind (Apache-2.0 §7). The endpoints can change at any time.

## Acknowledgements

The implementation is original work, but the behaviour of the web endpoints (PoW/WASM convention, SSE patch
stream, file upload with `ref_file_ids`, DSML/XML tool-marker variants) was informed by and verified against
these public projects. **None of their source code is included here.**

- [LLM-Red-Team/deepseek-free-api](https://github.com/LLM-Red-Team/deepseek-free-api)
- [Fly143/deepseek-free-api](https://github.com/Fly143/deepseek-free-api)
- [ForgetMeAI/FreeDeepseekAPI](https://github.com/ForgetMeAI/FreeDeepseekAPI)

## License

[Apache License 2.0](LICENSE) — includes a patent grant and patent retaliation; does **not** grant trademark
rights (§6). See [NOTICE](NOTICE).

## Community

Questions, updates and general chat — join the QQ group (Chinese):

<p align="center">
  <img src="docs/assets/qq-group.jpg" alt="QQ group QR code" width="300">
  <br>
  <sub>QQ group: <strong>1124773537</strong></sub>
</p>
