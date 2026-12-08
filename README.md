# LLMSwitch — One Endpoint, Every AI

> Point any OpenAI-compatible client at `http://localhost:8080/v1` and route
> across 256 providers with auto-fallback, cost controls, and a dashboard —
> all running locally on your machine. Free and open source (MIT).

[![GitHub stars](https://img.shields.io/github/stars/iamShimanto/llmswitch?style=social)](https://github.com/iamShimanto/llmswitch)
[![CI](https://github.com/iamShimanto/llmswitch/actions/workflows/ci.yml/badge.svg)](https://github.com/iamShimanto/llmswitch/actions/workflows/ci.yml)
[![Docker Pulls](https://img.shields.io/docker/pulls/iamshimanto/llmswitch)](https://hub.docker.com/r/iamshimanto/llmswitch)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**Who it's for**

- **Developers** who want one API key and one base URL for every model, with fallback when a provider goes down.
- **AI-tool users** (Cline, Cursor, Continue) who want to mix paid and free providers behind a single endpoint.
- **Self-hosters** who want usage logs, budgets, and PII redaction without sending data to a third-party gateway.

![LLMSwitch dashboard](screenshots/01-home.png)

## Contents

- [Try it in 2 minutes](#try-it-in-2-minutes)
- [Your first request](#your-first-request)
- [Connect it to your tools](#connect-it-to-your-tools)
- [Add a provider](#add-a-provider)
- [What you get](#what-you-get)
- [Know before you run it](#know-before-you-run-it)
- [Need more?](#need-more)

## Try it in 2 minutes

### Prerequisites

| You need | Notes |
|---|---|
| **Docker** (easiest path) | Docker Desktop (Windows/macOS) or Docker Engine (Linux). |
| **or Node.js 22+ and git** | For running from source. `node --version` should print v22 or newer. npm workspaces only — no pnpm/yarn. |

### Option A — Docker (fastest)

```bash
docker run -d --name llmswitch --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v llmswitch-data:/app/data \
  iamshimanto/llmswitch:latest
```

The `-v llmswitch-data:/app/data` volume is what keeps your keys, settings,
and usage history — without it, everything is lost when the container is
removed. Also published on GHCR as `ghcr.io/iamshimanto/llmswitch:latest`.

Then open **http://localhost:8080**. Your first-run gateway API key is
printed in the logs:

```bash
docker logs llmswitch
```

The dashboard password is `llmswitch` — change it right after you log in
(a change box appears on first login).

### Option B — run from source

```bash
git clone https://github.com/iamShimanto/llmswitch.git
cd llmswitch
npm install
npm run build     # do not skip: the gateway needs the built output
npm run dev
```

Open **http://localhost:8080**. The console prints your first-run API key
once — copy it; if you miss it, create a new key in the dashboard under
**API Keys**.

> On Windows, clone outside OneDrive (it locks files during builds) and use
> PowerShell. Full Windows notes:
> [User Manual §2](USER_MANUAL.md#2-install-from-source--the-way-to-run-it).

## Your first request

Replace `<your-key>` with the gateway API key from the first run:

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer <your-key>" \
  -H "Content-Type: application/json" \
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Say hello in one sentence."}]}'
```

Success looks like a normal OpenAI-style JSON reply with a
`choices[0].message.content` field. The model `auto` lets the router pick
the best connected provider; you can also pin one, e.g.
`groq:openai/gpt-oss-120b`, or address a combo name (a pre-made
`free-pool` combo ships with the gateway).

Or from Python, with the official OpenAI client:

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8080/v1", api_key="<your-key>")
resp = client.chat.completions.create(model="auto", messages=[{"role": "user", "content": "Say hello in one sentence."}])
print(resp.choices[0].message.content)
```

If the keyless providers are your only connection, the request still works
— they answer with no key at all (strict anonymous rate limits apply).

## Connect it to your tools

Every tool below needs the same three values: Base URL
`http://localhost:8080/v1`, your gateway API key, and model `auto` (or
`provider:model`, or a combo name).

| Tool | How to point it at LLMSwitch |
|---|---|
| **Cline** (VS Code) | Settings → API Provider → **OpenAI Compatible** → Base URL + key + model `auto`. |
| **Cursor** | Settings → Models → set OpenAI API key, enable **Override OpenAI Base URL** → `http://localhost:8080/v1`. |
| **Continue** (VS Code) | `~/.continue/config.json` → add a model with `provider: "openai"`, `model: "auto"`, `apiBase: "http://localhost:8080/v1"`. |
| **Any OpenAI-compatible client** | Same three values above. If it speaks the OpenAI API, it works. |
| **CLI wizard** | `node packages/cli/bin/llmswitch.js setup --tool <cline\|cursor\|vscode\|continue>` writes the config for you. |

Full steps: [User Manual §6](USER_MANUAL.md#6-everyday-tasks).

## Add a provider

1. Open the dashboard → **Providers**, search for the provider (e.g. Groq).
2. Paste its API key and click **Save & connect** — or put
   `GROQ_API_KEY=<key>` in a `.env` file (copy `.env.example`) and restart.
3. Click **Test**. Green means the provider answers.

No key yet? These providers work with no key at all: **Pollinations, Kilo,
OVHcloud, llm7, DuckDuckGo web** — they answer out of the box, with strict
anonymous rate limits. (Adding a free key usually raises the limit.)

OAuth and cookie providers (Google Antigravity, Claude, Codex, Gemini Web)
connect from the same Providers page — see
[User Manual §5](USER_MANUAL.md#5-connecting-providers).

## What you get

| Area | What it does |
|---|---|
| **Routing & fallback** | 256 providers (22 built-in + 234 catalog; Ollama/LM Studio auto-detected locally), 20 routing strategies, named combos (ordered provider chains with fallback), `auto` model. |
| **APIs** | OpenAI-compatible chat, completions, responses, embeddings, images, audio, video, rerank, files, batches — plus Anthropic-compatible `/v1/messages` (including Claude Code Auto Mode safeguards review), search, web fetch, and MCP. |
| **Cost control** | Per-key budgets (warn or block), monthly forecasts, CSV export, live quota display. |
| **Dashboard** | Providers, models, Playground (compare models side by side), Usage log, Routing explainer, Costs, API keys, audit logs — 48 pages. |
| **Privacy** | Everything local: one SQLite file, no cloud account, no telemetry. PII redaction on by default. |

## Know before you run it

- **On npm.** Install the CLI with `npm install -g @llmswitch/cli`, or run it directly with `npx @llmswitch/cli`. Clone + build also works.
- **DuckDuckGo web** answers HTTP 418 anti-bot challenges from many datacenter IPs; it works best from a residential connection.
- **OAuth providers (Antigravity, Claude, Codex)** use unofficial flows ported from their CLIs — they can break or be revoked, and may violate the provider's ToS.
- **Keyless tiers are shared and rate-limited.** For steady use, add a (usually free) provider key.
- **Local by default.** Binds localhost only; `/v1/*` needs a gateway API key; set `ADMIN_KEY` to gate the `/api/*` management endpoints.

## Need more?

- 📖 **[User Manual](USER_MANUAL.md)** — install, providers, everyday use, Docker, and troubleshooting, step by step.
- 🏃 **[RUN.md](RUN.md)** — the quick run reference.
- 🧩 **[Providers](PROVIDERS.md)** — the provider catalog. **[Features](FEATURES.md)** — the full feature list.
- 🤝 **[Contributing](CONTRIBUTING.md)** — how to help build it.
- 🐛 **Found a bug?** Open an issue on [GitHub Issues](https://github.com/iamShimanto/llmswitch/issues) — include your startup log and the exact command you ran.

### Troubleshooting (the first 3 things that go wrong)

1. **`npm run dev` crashes with `ERR_MODULE_NOT_FOUND`** — run `npm run build` once first.
2. **Dashboard blank / `Cannot GET /`** — the dashboard wasn't built; run `npm run build`, then restart.
3. **`npx llmswitch` → 404** — the unscoped `llmswitch` name belongs to a different package. Use `npx @llmswitch/cli` instead.
4. **Dashboard blank in desktop Chrome even though `curl` works (`ERR_UNSAFE_PORT`)** — you are running on a port from Chromium's unsafe-ports list (e.g. the old default 6000). The default port is now 8080, which Chrome accepts; if you overrode it to an unsafe port, start Chrome with `--explicitly-allowed-ports=<port>`, or run the gateway on a safe port: `PORT=8080 npm run dev`. API clients (curl, Cursor, Continue) are unaffected.

Full table: [User Manual §8](USER_MANUAL.md#8-troubleshooting).

## License

MIT — see [LICENSE](LICENSE).
