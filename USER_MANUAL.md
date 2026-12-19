# LLMSwitch — User Manual

One gateway, every AI: point any OpenAI-compatible client at
`http://localhost:8080/v1` and LLMSwitch routes the request across your
connected providers, with fallback, quotas and cost tracking. This manual
covers installing it, connecting providers, using it every day, and fixing
the things that go wrong. The short version lives in [README.md](README.md);
the run-it-quick version in [RUN.md](RUN.md).

> All commands below were run verbatim during a fresh-clone verification on
> 2026-12-03 (Node v24, npm 10, Linux). Windows differences are called out
> where they matter.

---

## 1. Prerequisites

| Need | Details |
|---|---|
| Node.js | **22 or newer** (`node --version`). The repo refuses older versions (`engines >= 22`). |
| npm | Ships with Node. No pnpm, no yarn — this repo uses npm workspaces. |
| git | To clone and to update later. |
| OS | Windows, macOS or Linux. |
| Ports | **8080** by default. If 8080 is busy, the gateway takes the next free port (8081, 8082…) and prints which one — that is normal, not an error. |
| Disk | ~500 MB for the checkout + `node_modules`; the SQLite database grows with usage logs (a few MB per month of normal use). |
| Docker (optional) | Only for the Docker path (§9). Docker Desktop on Windows/macOS, or the Docker Engine on Linux. |

Check Node before you start:

```bash
node --version   # want v22.x or newer
npm --version
git --version
```

## 2. Install (from source — the way to run it)

Install from npm: `npm install -g @llmswitch/cli`, or run it directly with
`npx @llmswitch/cli`. Clone + build is also available.

```bash
git clone https://github.com/iamShimanto/llmswitch.git
cd llmswitch
npm install
npm run build
npm run dev
```

What each step does:

- `npm install` — installs all workspace dependencies (~15 s on a fresh clone).
- `npm run build` — builds the web-session pack, then the gateway, then the
  dashboard. **Do not skip this step**: the gateway imports the pack's built
  output, and starting without a build crashes on first load.
- `npm run dev` — builds the pack again (fast, incremental) and starts the
  gateway. The dashboard and the API share one port.

When it is up you will see something like:

```text
LLMSwitch v0.1.2 listening on http://127.0.0.1:8080
API: http://127.0.0.1:8080/v1   Dashboard: http://127.0.0.1:8080/
```

Open **http://localhost:8080** in your browser.

> Starting from a different directory is fine: whether you run the gateway
> from the repo root or via `npm --workspace @llmswitch/core run dev`, it
> uses the same dashboard and the same database (`<repo>/data/llmswitch.db`).
> A global install (`npm install -g @llmswitch/cli`) keeps its database in
> `~/.llmswitch/data/llmswitch.db` instead, so it never depends on the
> directory you start it from.

### Windows notes

- Use **PowerShell** (or Windows Terminal). The commands above work as-is in
  PowerShell; separate chained commands with `;` if you put them on one line.
- Set a one-off variable with `$env:PORT=8080` (PowerShell syntax), not
  `PORT=8080 …` — that form is for macOS/Linux shells.
- **Do not clone into a OneDrive-synced folder** (e.g.
  `C:\Users\<you>\OneDrive\Desktop\llmswitch`). OneDrive locks files while it
  syncs them, and `npm install` / `npm run build` / the running gateway can
  fail with file-lock errors. Clone to a plain local folder instead, e.g.
  `C:\llmswitch` or `C:\Users\<you>\llmswitch`.
- **Long paths**: the checkout has deep `node_modules` paths. If git or npm
  complains about path length, enable long paths once:
  `git config --global core.longpaths true` (and, for the OS, enable long-path
  support in Windows Settings / Group Policy).
- Node 22+ for Windows is available from [nodejs.org](https://nodejs.org)
  (LTS) or `winget install OpenJS.NodeJS.LTS`.

## 3. First run

1. Start the gateway (`npm run dev`) and open **http://localhost:8080**.
2. **Log in to the dashboard.** The default password is:

   ```text
   llmswitch
   ```

   The login page shows the default-password hint on first run. After you
   log in, a **"Change the default password"** box appears — enter the
   current password (`llmswitch`), a new password (minimum 8 characters),
   repeat it, and click **Change password**. (You can click **Later**, but do
   not leave the default password in place on any machine that is reachable
   from the internet: anyone who knows it can sign in.) You can change the
   password again later in **Settings → Security**.
3. **Copy your first gateway API key.** On the very first run the console
   prints it once:

   ```text
   🔑 First run — your gateway API key (shown once):
        <your-key>
   ```

   Copy it now — it is not printed again. If you missed it, make a new key
   in the dashboard: **API Keys** page → create a key (or copy the one shown
   on the **API Endpoint** page).
4. **Connect your first provider** — see §5. Until at least one provider is
   connected you will see "No providers connected" in the console, and the
   keyless providers (llm7, Pollinations, DuckDuckGo web, …) are the only
   ones answering.
5. **Test it:**

   ```bash
   curl http://localhost:8080/v1/models -H "Authorization: Bearer <your-key>"
   ```

   A JSON list of models means the gateway is live.

### Where is my data?

Everything is local. One SQLite file holds keys, provider settings, usage
logs, quotas and combos:

| Run method | Database file |
|---|---|
| From source | `<repo>/data/llmswitch.db` (repo root's `data/` folder, whatever directory you start from) |
| Global install (`npm install -g @llmswitch/cli`) | `~/.llmswitch/data/llmswitch.db` (your home directory, whatever directory you start from) |
| Docker | `/app/data/llmswitch.db` inside the container (persisted via the `llmswitch-data` volume — see §9) |

Back up by copying the `data/` folder while the gateway is stopped. There is
no cloud account, no external database, and no telemetry leaving your machine
unless you configure a webhook yourself.

## 4. Dashboard tour

The sidebar is grouped into sections. The pages you will use most:

- **Overview** — the home page: connected-provider count, recent activity
  and health at a glance.
- **Providers** — the full catalog of 256 providers (22 built-in + 234 from
  the catalog; local Ollama/LM Studio add more when detected). Each provider
  has a detail page with its models, a connect form, and a **Test** button
  that pings that provider only. A "No key needed — ready" badge marks the
  keyless providers.
- **Models** — every model from every connected provider in one searchable
  list, filterable by provider. Copy a model id from here into a request or
  a combo.
- **Playground** — send one prompt to several models at once and compare the
  answers side by side ("Compare N models"). The fastest way to feel the
  difference between providers before you wire one into a tool.
- **API Keys** — your gateway keys: create, list and revoke them, with
  per-key RPM limits and monthly budgets. This is the key your tools send as
  `Authorization: Bearer <key>`.
- **API Endpoint** — the connection card for your tools: base URL
  (`http://localhost:8080/v1`), your gateway key, and the `auto` model.
- **Usage** — the request log: every routed request with provider, model,
  latency, tokens and cost.
- **Routing** — routing rules and the routing explainer: pin a model name or
  prefix (e.g. `gpt-*`) to an ordered provider chain, and see why a request
  went where it did.
- **Costs** — spend by provider / key / model over time, with monthly
  forecasts and CSV export.
- **Combos** — named virtual models: an ordered list of `provider:model`
  targets (or `auto`, or another combo) with a strategy (priority, weighted,
  round-robin, random, least-used, cost-optimized, fill-first). Address a
  request to the combo name and it falls through the targets on any failure.
  A `free-pool` combo ships pre-made.

The rest — Activity, Live, Inspector, Quotas, Limits, Cache, Sessions,
Audit, MCP, Settings, Health, Logs — is there when you need it; the names
mean what they say.

## 5. Connecting providers

Three kinds of connection exist. All of them take effect **immediately** —
no restart needed. Keys you paste in the dashboard are stored only in your
local database.

### 5.1 API key (most providers)

Example: Groq.

1. Get a key from the provider (Groq console → API Keys → Create).
2. Dashboard → **Providers** → search **Groq** → open it.
3. Paste the key into the API-key field and click **Save & connect**.
4. Click **Test** — a green result means the provider answers.

The same works from a file instead of the dashboard: copy `.env.example` to
`.env`, set `GROQ_API_KEY=<your-key>` (any provider key the same way), and
restart the gateway. `.env` is read on startup from the repo root (or the
directory you start from); real environment variables always win over `.env`
values. Keys added in the dashboard are stored in the database and survive
restarts; keys in `.env` are read at every startup.

> A key in `.env` that was never issued (e.g. a placeholder) does **not**
> make the provider "connected" in a useful sense — the Test button will
> fail with an auth error. That is the provider rejecting the key, not a
> gateway bug.

### 5.2 OAuth — Antigravity (paste flow)

Antigravity signs in with your own Google account (Gemini + Claude via
Google Cloud Code). It is an unofficial, reverse-engineered flow — Google
may restrict it at any time.

1. Dashboard → **Providers** → **Antigravity**.
2. Click **Connect Antigravity**. A Google sign-in tab opens.
3. Sign in and approve. Your browser may land on a `localhost` page that
   fails to load — **that is expected** when the gateway runs on another
   machine (or the callback port is not the browser's machine).
4. Copy the **full address-bar URL** from that tab and paste it into the
   "Complete sign-in" box back in the dashboard (the field's placeholder
   shows the shape: `http://localhost:8080/api/oauth/…/callback?code=…&state=…`).
   Optionally give the account a name, then click **Complete sign-in**.
5. The card shows a **Connected** badge with the account email. Address
   models as `antigravity:<model-id>`.

Claude and Codex work the same way (their own **Connect Claude** /
**Connect Codex** buttons, same paste-back step). Or from the terminal:
`llmswitch login antigravity` / `llmswitch login claude` /
`llmswitch login codex`.

### 5.3 Cookie + extension — Gemini Web

Some providers have no API key at all and are used through their website
session instead. Example: **Gemini Web** (`gemini-web`).

1. Sign in to [gemini.google.com](https://gemini.google.com) in your browser.
2. Dashboard → **Providers** → **Gemini Web**. The page explains the two
   ways to get the session credential:
   - **Fast path:** install a cookie-export extension (e.g. Cookie Editor),
     open it on the Gemini tab, export with the format set to **"Cookie
     header"**.
   - **Manual path:** open DevTools (F12 → Network), refresh, open any
     authenticated request, and copy the **Cookie** header value from Request
     Headers — without the `Cookie:` prefix.
3. Paste the value into the paste box on the provider page and check the
   connection. A cookie is a live login session: treat it like a password,
   and when it stops working, sign in again and paste a fresh value.

Notes that apply to cookie providers generally:

- The **Open login window** button opens the site through the gateway so
  you can log in there and have the session connect automatically — but
  **Google blocks sign-in through proxied windows**, so for Gemini Web this
  window cannot complete a Google login. Use the LLMSwitch Connect extension
  in Kiwi Browser instead (the provider page says so on the card).
- Unofficial sessions can break when the site changes its login flow.

### 5.4 Custom provider (any OpenAI/Anthropic-compatible endpoint)

Not in the catalog? Add it yourself — including local servers:

1. Dashboard → **Providers** → **+ Add custom provider**.
2. Fill **Display name** (the provider ID slug auto-fills, editable),
   **Base URL** (e.g. `https://api.example.com/v1`, or local
   `http://localhost:11434/v1` for Ollama), **Wire format**
   (OpenAI-compatible or Anthropic-compatible — for Anthropic, give the
   root URL without `/v1`), optional **API key** (leave empty for
   keyless/local), and **Models** (one per line). Models auto-load from
   the base URL once it looks complete (or click **Discover models**) —
   the typed key is used only for that lookup and is not stored until
   you save. Pick the default model.
3. **Add provider**, then **Test** on its card/detail page. Address models
   as `<provider-id>:<model-id>`; they appear in `/v1/models`, combos and
   usage like any built-in.
4. Edit or delete from the provider's detail page (**Edit provider** /
   **Delete provider**; deleting also removes the saved key). The
   **Discover models** button (add and edit forms) pulls the upstream
   `/models` list. Disabling (Enabled checkbox or the card toggle)
   removes it from routing without deleting it.

The key is stored only in your gateway database and is never shown back
in the dashboard. This is an admin feature: localhost/private base URLs
are allowed on purpose for local providers.

### 5.5 Per-model settings (system prompt + token limits)

Every model — built-in or custom — can have its own settings:
provider detail page → **Available Models** → **Edit settings** on the
model's row.

- **System prompt** — prepended to every request for that model only.
- **Max input tokens** — requests whose estimated input exceeds it are
  rejected with a clear 400 (nothing is silently truncated).
- **Max output tokens** — caps `max_tokens` for that model.
- **Context window size** — input filling the window is rejected;
  otherwise the output cap is reduced so input + output fits.

Empty fields mean "default / unchanged". **Reset to default** removes
all overrides for the model. Overridden models show a summary badge,
and `/v1/models` reports the effective `context_length`,
`max_input_tokens` and `max_output_tokens`.

## 6. Everyday tasks

### Point a coding tool at the gateway

Any OpenAI-compatible client works with three values:

```text
Base URL: http://localhost:8080/v1
API Key:  <your gateway key from §3 step 3>
Model:    auto
```

- **VS Code + Continue** (`~/.continue/config.json` → `models[]`):
  `{ "title": "LLMSwitch", "provider": "openai", "model": "auto", "apiKey": "<key>", "apiBase": "http://localhost:8080/v1" }`
- **Cursor**: Settings → Models → set OpenAI API Key, enable "Override OpenAI
  Base URL" to `http://localhost:8080/v1`.
- **Cline** (VS Code): settings → API Provider = "OpenAI Compatible",
  Base URL `http://localhost:8080/v1`, API Key `<key>`, Model `auto`.
- **Codex CLI** (`~/.codex/config.toml`): tool calling runs over the
  Responses API —

  ```toml
  model = "nvidia:nvidia/nemotron-3-ultra-550b-a55b"
  model_provider = "llmswitch"

  [model_providers.llmswitch]
  name = "LLMSwitch"
  base_url = "http://localhost:8080/v1"
  env_key = "LLMSWITCH_API_KEY"
  wire_api = "responses"
  ```

  Set `LLMSWITCH_API_KEY` to your gateway key in the environment.
  Any tool-capable model works; pin one with `provider:model` or use a
  combo name.

The CLI prints the same snippets for you (from the repo root, after a build):

```bash
node packages/cli/bin/llmswitch.js setup --tool cline
# (after a global install, simply: llmswitch setup --tool cline)
```

Available tools: `cursor`, `vscode`, `cline`, `continue`.

### Model names

- `auto` — let the router pick the best connected provider for the request.
- `provider:model` — pin one provider, e.g. `groq:openai/gpt-oss-120b`
  or `antigravity:gemini-2.5-pro`.
- A combo name — route through the combo's target list (§4, Combos).

### Playground compare

Playground → pick 2+ models → type one prompt → **Compare N models**.
Use it to check quality, speed and cost before committing a model to a tool
or a combo.

### Check what happened to a request

**Usage** shows the request log; **Inspector** shows the live request feed;
**Routing** (the explain view) shows why a request was routed to a
particular provider. If a request failed, the log row carries the provider's
own error — a Test failure never hides behind another provider's error.

### Usage numbers — what they mean (v0.1.5)

- **Tokens are real when the upstream reports them.** Streamed responses
  ask the upstream for a final usage chunk (`stream_options.include_usage`
  on OpenAI-wire streams; `message_delta` usage on Anthropic streams).
  When an upstream sends no usage — many NVIDIA streams don't — the
  gateway counts locally instead of logging 0/0: roughly **4 characters
  per token, plus 4 tokens of framing per message**; tool definitions count
  toward the prompt, tool-call arguments and reasoning text toward the
  completion. Such rows are flagged as estimates in the log
  (`usage_estimated`), so an estimate is never mistaken for a reported
  count. Web-chat providers (DuckDuckGo, Kiro, Prompt.ql, ChatGPT/Gemini
  web) never report tokens, so their rows are always estimates.
- **Reasoning tokens** are stored separately when the upstream reports
  `completion_tokens_details.reasoning_tokens`; otherwise they are
  estimated from the streamed reasoning text. Reasoning text itself is
  never stored or shown anywhere.
- **Pre-v0.1.5 rows are permanently 0.** Streamed calls before this
  release never captured tokens, and the tokens were never recorded
  anywhere — they cannot be backfilled. Old rows keep 0 by design; only
  new traffic carries real numbers.
- **Cached vs live.** Cache hits are logged with the real (tiny) latency
  and flagged `cached`; the dashboard splits cached/live counts on
  Analytics and Usage.
- **"Today" is the UTC day** on every page (Live, Overview, Analytics).
  Analytics ranges are labelled: 1D is a rolling 24 hours, 7D/30D/90D are
  UTC calendar days, All is all time. The Overview headline is the
  all-time total over **every** log row — including rows with no provider
  (`-`) — with the true error rate; rejected requests (bad input, budget
  exceeded) count as requests but not as upstream errors.
- **Requested vs served model.** Each row records both the model you asked
  for and the one that actually served it, so a fallback success is never
  misattributed to the fallback provider's default model.

### Claude Code Auto Mode safeguards (v0.1.7)

Claude Code's Auto Mode asks the server to safety-check pending tool
calls (shell commands, file writes, network actions) as part of each
`/v1/messages` request: it sends a `safeguards` field plus a
`dangerous-tool-use-…` value in the `anthropic-beta` header, and
expects `safeguard_results` back. LLMSwitch now answers that check:

- **Anthropic upstreams** (Anthropic API key, Claude OAuth): the
  `safeguards` field and your `anthropic-beta` header are forwarded
  unchanged and Anthropic's own verdicts are preserved.
- **Every other model** (NVIDIA, Groq, combos, …): the gateway runs a
  **classifier model** itself and returns real per-tool-call verdicts
  (`not_flagged`, or `flagged` with a one-sentence explanation).
  Verdicts are never faked — if the classifier times out or fails, the
  call is reported `unavailable` and Claude Code asks you instead.

Configure it in **Settings → Security**, or with
`LLMSWITCH_SAFEGUARDS_CLASSIFIER_MODEL`:

- `auto` (default): `groq:openai/gpt-oss-120b` when Groq is connected,
  otherwise the session model you are already using.
- `off`: report the check as `unsupported` (Claude Code falls back to
  its own classifier requests / approval prompts).
- An exact model or combo, e.g. `groq:openai/gpt-oss-120b`. If that
  model is not served, the check reports `unsupported` — it is never
  silently swapped for another model.

`LLMSWITCH_SAFEGUARDS_CLASSIFIER_TIMEOUT_MS` (default `30000`) caps how
long the gateway waits for a verdict; the same setting is on the
Settings page. Classifier calls are logged as their own usage rows
under your gateway key.

> **Privacy:** the classifier model sees a trimmed conversation (no
> system prompt, no thinking) plus the pending tool calls and recent
> tool results. Pick a classifier model/provider you trust with that
> content.

If you ever need to bypass server-side review temporarily on the
client, `CLAUDE_CODE_AUTO_MODE_SERVER=0` in Claude Code's environment
turns it off there — that is a client workaround, not a fix, and
Anthropic may remove the variable later.

### Long streams and the idle timeout (v0.1.9)

Streaming responses use an **idle timeout**, not a total-duration cap:
the gateway aborts a stream only after it has been completely silent
for the configured window (default **5 minutes**). Every upstream
chunk resets the timer, so a long reasoning/generation that keeps
producing data runs as long as it needs. While the model is silent,
the gateway sends SSE heartbeats (`event: ping` for Anthropic clients,
`: ping` comments for OpenAI-wire clients) every 15 seconds so
proxies such as Cloudflare do not drop the connection.

Configure it in **Settings → Routing** or with
`LLMSWITCH_STREAM_IDLE_TIMEOUT_MS` (milliseconds, clamped to
30000–1800000). Non-streaming requests keep a total timeout. A truly
silent upstream longer than the idle window still aborts, with a clear
`upstream stream idle timeout after Ns` error instead of a reset.

## 7. Updating

```bash
cd llmswitch
git pull
npm install
npm run build
```

Then restart the gateway (`Ctrl+C`, then `npm run dev` again). Your data
lives in `data/llmswitch.db`, which `git pull` never touches — but copy the
`data/` folder somewhere safe before a big update anyway.

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `npm run dev` crashes: `Cannot find package '…/@llmswitch/web-session/dist/…'` (`ERR_MODULE_NOT_FOUND`) | The web-session pack was never built; the gateway imports its built output. | Run `npm run build` once, then `npm run dev`. (`npm run dev` builds the pack first, so this should not happen from the root script — if you start the core directly with `npm --workspace @llmswitch/core run dev`, build first.) |
| Dashboard is blank / `Cannot GET /` but the API answers | The gateway was started before the dashboard was built, or from a directory where the dashboard build cannot be found. | Run `npm run build` (it builds the dashboard), then restart. If it still 404s, check `packages/dashboard/dist/index.html` exists. |
| Provider shows "not connected" after adding its key to `.env` | `.env` was not read (old versions ignored it) or the gateway was not restarted after editing it. | Restart the gateway after editing `.env`. Check the key is on its own line as `GROQ_API_KEY=…` with no quotes issues, and that the file is at the repo root (or the directory you start from). |
| Two different gateway keys / two dashboards depending on how you start | You are running an old version: the database directory used to be relative to the current directory, so starting from `packages/core` and from the repo root made two databases. | Update to a version with the fix (2026-12-03 or later), delete the stray `packages/core/data/` folder, and keep only the repo-root `data/`. |
| `npx llmswitch` → 404 | The unscoped `llmswitch` name belongs to a different package. | Use `npx @llmswitch/cli` (or `npm install -g @llmswitch/cli`). |
| `pnpm: command not found` | Old docs said pnpm; the repo is npm workspaces. | Use `npm install` / `npm run build` / `npm run dev`. |
| Port 8080 already in use | Another gateway (or another app) holds the port. | The gateway automatically takes the next free port (8081, 8082…) and prints it — just open that port. Or stop the other instance. |
| Dashboard never loads in desktop Chrome — blank page, `ERR_UNSAFE_PORT` (but `curl` answers) | You are running on a port from Chromium's unsafe-ports list (e.g. the old default 6000). The default port is now 8080, which Chrome accepts. | Run on the default port (no override), or start Chrome with `--explicitly-allowed-ports=<port>`. The startup log prints a warning whenever the gateway runs on an unsafe port. |
| Login fails with the default password | The password was already changed, or you are looking at a different database (see the two-databases row). | If the password was changed and forgotten, reset it (§10 FAQ). If you have two `data/` folders, keep the repo-root one. |
| "Change the default password" keeps appearing | You clicked **Later** (it reappears next session) or the password is still the default. | Set a new password (min 8 characters) in the box, or in **Settings → Security**. |
| Provider Test fails with an auth error (401/403) | The key is wrong, expired, or a placeholder. | Re-copy the key from the provider's console and re-save it on the provider page. A dummy key never connects. |
| Provider Test fails once with `fetch failed`, then passes | Transient network/DNS cold start (seen with llm7). | Retry once before concluding anything is broken. |
| `llmswitch doctor` says "dashboard built: ❌" | Dashboard not built, or the doctor was run from outside the checkout. | Run `npm run build` in the repo, then `llmswitch doctor` again from the repo. |
| Build/start fails in a OneDrive folder (Windows) | OneDrive locks files while syncing. | Move the clone out of OneDrive (§2 Windows notes). |
| `npm install` fails with a path-too-long error (Windows) | Windows MAX_PATH. | `git config --global core.longpaths true`, re-clone, and enable OS long-path support. |
| Chat replies come back with empty `text` on a tiny probe ("say ok") | Seen on some providers for very short probes; the request itself succeeds. | Send a real prompt; do not judge a provider by a 2-word probe. |
| Docker: dashboard loads but data is gone after `docker rm` | The container was run without a volume. | Always run with `-v llmswitch-data:/app/data` (§9). |

## 9. Docker

### Run the published image

```bash
docker run -d --name llmswitch --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v llmswitch-data:/app/data \
  iamshimanto/llmswitch:latest
```

Also on GHCR: `ghcr.io/iamshimanto/llmswitch:latest`. Open
http://localhost:8080. The first-run gateway key is printed in the
container logs (`docker logs llmswitch`); the dashboard password is
`llmswitch` (change it after login).

The `-v llmswitch-data:/app/data` volume is what persists your database.
Without it, removing the container deletes all keys, settings and history.

### docker compose (from a clone)

```bash
git clone https://github.com/iamShimanto/llmswitch.git
cd llmswitch
cp .env.example .env   # fill in the provider keys you have
docker compose up -d
```

Compose starts two services: `llmswitch` (the gateway, port 8080) and
`browser-bridge` (a helper the gateway uses for some web-session
providers; it is internal only and publishes no host port). The gateway's
data lives in the `llmswitch-data` volume (`/app/data` in the container).

Useful commands:

```bash
docker compose ps            # is it up?
docker compose logs -f llmswitch   # follow the gateway log (first-run key is here)
docker compose down          # stop (keeps the llmswitch-data volume)
docker compose down -v       # stop AND delete the volume — all data gone
```

### Build the image yourself

```bash
docker build -t llmswitch:local .
docker run -d --name llmswitch -p 127.0.0.1:8080:8080 -v llmswitch-data:/app/data llmswitch:local
```

The image is multi-stage (`node:22-alpine`): it installs dependencies,
builds the pack + gateway + dashboard, then copies only the built output
into a slim runtime image. Inside the container the gateway runs as
`node packages/cli/bin/llmswitch.js serve` with `DATA_DIR=/app/data` and
`HOST=0.0.0.0`.

### DuckDuckGo through a Tailscale exit node (optional, v0.1.12; login wait fixed v0.1.13)

Duck.ai can reject datacenter IPs with HTTP 418 `ERR_BN_LIMIT`, even when
the gateway and model catalog are correct. LLMSwitch includes an optional
Docker Compose profile that runs Tailscale in userspace mode as a sidecar
and exposes an HTTP proxy only inside the Compose network. Only
DuckDuckGo requests use that proxy; all other providers and VPS traffic
stay direct.

1. Install Tailscale on a home Windows or Android device and sign in to
   the same tailnet you will use for the server sidecar.
2. On that home device, enable **Run exit node**. In the Tailscale admin
   console, open **Machines**, choose the home device, open **Edit route
   settings**, and enable **Use as exit node**. Keep the device online and
   awake whenever DuckDuckGo should work.
3. Start only the sidecar:

   ```bash
   docker compose --profile ddg-tailscale up -d tailscale-ddg
   docker compose --profile ddg-tailscale logs -f tailscale-ddg
   ```

4. Open the login URL printed in the sidecar logs and approve the
   `llmswitch-ddg` device in the same tailnet. The sidecar waits up to
   24 hours for this approval; do not restart it while waiting, or a
   fresh login URL will be minted and the old one will stop working.
5. Put the approved home exit node's device name or Tailscale IP in
   `.env`, then recreate the sidecar so it selects that exit node:

   ```bash
   LLMSWITCH_DDG_EXIT_NODE=my-home-pc
   docker compose --profile ddg-tailscale up -d --force-recreate tailscale-ddg
   ```

6. Verify the sidecar is connected, then point only DuckDuckGo at its
   internal proxy and recreate the gateway:

   ```bash
   docker exec llmswitch-tailscale-ddg tailscale --socket=/tmp/tailscaled.sock status
   # .env:
   LLMSWITCH_DDG_PROXY=http://tailscale-ddg:1055
   docker compose up -d --force-recreate llmswitch
   ```

7. Run the DuckDuckGo provider **Test** in the dashboard. Do not treat
   setup as working until that real test passes.

If the home device goes offline, sleeps, or stops advertising the exit
node, DuckDuckGo will fail; other providers are unaffected. Removing
`LLMSWITCH_DDG_PROXY` returns DuckDuckGo to direct server egress.

### Docker notes

- Provider keys go in `.env` next to `docker-compose.yml` (compose reads it
  via `env_file`) — or add them in the dashboard after first run.
- To run on a different host port: change the `8080:8080` mapping
  (`-p 127.0.0.1:6101:8080`) — the container still listens on 8080 inside.
- The gateway binds `0.0.0.0` inside the container (so Docker can forward
  the port); the published port is bound to `127.0.0.1` on the host by the
  examples above, so it is localhost-only from the outside.

## 10. FAQ

**Is LLMSwitch free?**
Yes — it is MIT open source and free to run. You pay the providers you use,
at their own prices (many have free tiers). The keyless providers
(Pollinations, llm7, DuckDuckGo web, …) cost nothing but have strict
anonymous rate limits.

**Where is my data stored?**
Locally, in one SQLite file — `<repo>/data/llmswitch.db` for source runs,
`/app/data/llmswitch.db` in Docker (see §3). Nothing is sent to any LLMSwitch
server: there is none.

**How do I reset the dashboard password?**
There is no "forgot password" button (the gateway is local; the password
only guards the dashboard on your own machine). Stop the gateway, delete
the stored password hash from the database, and restart — the password is
back to the default `llmswitch`:

```bash
# stop the gateway first (Ctrl+C), then:
sqlite3 data/llmswitch.db "DELETE FROM settings WHERE key = 'dashboard_pw_hash';"
npm run dev
# log in with: llmswitch — then change it right away
```

(If you use Docker, run the same command inside the container, or against
the volume's database file while the container is stopped.)

**How do I back up / move to another machine?**
Stop the gateway, copy the whole `data/` folder, and put it in the new
checkout's `data/` (or the Docker volume). Start — keys, providers, usage,
combos and settings are all there.

**Can I expose the gateway on my LAN / the internet?**
It binds localhost (`127.0.0.1`) by default. Set `HOST=0.0.0.0` to expose it
on your LAN. If it is reachable from the internet, set a strong dashboard
password *and* set `ADMIN_KEY` (in `.env`) — without it, the management APIs
(`/api/*`) are open to anyone who can reach the port.

**Why does a request sometimes go to a different provider than I asked for?**
You asked for `auto`, or the pinned provider failed and the router fell back
to the next healthy provider. **Routing** (explain view) shows the decision
for any request; the Usage log shows which provider actually served it.

**How do I add a model that is not in the catalog?**
Provider page → **Custom Models** (add by id). Discovered models also appear
automatically after a provider's model discovery runs.

**The gateway says "No providers connected" — is it broken?**
No: it means no provider key/session is configured yet. The keyless
providers still work. Add a key (§5.1) or connect an OAuth/cookie provider
(§5.2/§5.3).

**Where do I report a bug?**
GitHub Issues on
[iamShimanto/llmswitch](https://github.com/iamShimanto/llmswitch) — include
the console log from startup and the exact command you ran.
