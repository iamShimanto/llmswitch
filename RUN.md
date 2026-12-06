# LLMSwitch — Run It (OmniRoute-style startup)

Goal: **clone/download kore 2 minute e running** — kono external DB, kono complex setup na.

> Full step-by-step guide: [USER_MANUAL.md](USER_MANUAL.md).

## 3 ways to run

### 1) From source — clone & build (recommended)

```bash
git clone https://github.com/iamShimanto/llmswitch.git
cd llmswitch
npm install
npm run build
npm run dev
```

`npm run dev` builds the web-session pack first, then starts the gateway on
port 6000. Do not skip `npm run build` — the gateway imports the pack's
built output, and starting without it crashes on first load.

> Install from npm: `npm install -g @llmswitch/cli`, or run it with
> `npx @llmswitch/cli`. Clone + build (above) also works.

### 2) Docker

```bash
docker run -d --name llmswitch --restart unless-stopped \
  -p 127.0.0.1:6000:6000 \
  -v llmswitch-data:/app/data \
  iamshimanto/llmswitch:latest
```

Also on GHCR: `ghcr.io/iamshimanto/llmswitch:latest`. The `-v
llmswitch-data:/app/data` volume keeps your keys and history when the
container is removed — without it, all data is lost with the container.

### 3) docker-compose

```bash
git clone https://github.com/iamShimanto/llmswitch.git
cd llmswitch
docker compose up -d
```

This also starts the `browser-bridge` helper service the gateway uses for
some web-session providers.

## First run (sob method e same)

1. Dashboard kholo: **http://localhost:6000**
2. First visit e dashboard password diye login koro — default password
   **`llmswitch`** (change it in the dashboard right away; it will prompt
   you). First-run gateway API key console e print hoy (ekbar-i dekhay).
3. **Providers** → provider choose koro → API key add koro (free-tier key diye shuru kora jay).
   Key `.env` file eo dite paro (`GROQ_API_KEY=...`, `.env.example` dekho) —
   source run eo `.env` kaj kore.
4. **API Endpoint** page theke gateway API key copy koro (or **API Keys** page
   theke notun key banao).
5. Tomar coding tool e boshao:

```txt
Base URL: http://localhost:6000/v1
API Key:  [dashboard → API Endpoint / API Keys theke copy]
Model:    auto
```

## Local DB

- **SQLite**, zero config. First run e auto-create hoy:
  - source: `<repo-root>/data/llmswitch.db` — start korar directory jai hok
    na keno, ektai DB (repo root er `data/` folder).
  - global install (`npm install -g @llmswitch/cli`): `~/.llmswitch/data/llmswitch.db`
    — home directory te, start korar directory er upor nirvor kore na.
  - docker: `/app/data/llmswitch.db` (volume e persist)
- Keys, provider config, usage logs, quotas — sob local DB te. Bahirer kichu lagbe na.
- Scale lagle `DATABASE_URL=postgres://...` dile Postgres e switch (P1).

## Verify

```bash
curl http://localhost:6000/v1/models -H "Authorization: Bearer <tomar-key>"
```

Connected model list dekhalei done 🎉 — ekhon tool theke request pathao, LLMSwitch auto route + fallback korbe.

## Notes

- Port default **`6000`** (mone rakha easy). Busy thakle auto next free port nebe (6001, 6002…) ar console e print korbe — Vite er moto behavior.
- Pin korte chaile: `PORT=4001 npm run dev` (source) or `PORT=4001 llmswitch`
- Data backup = `data/` folder copy korlei hoy
- Dashboard + API ekoi port e (OmniRoute er moto alada port na)
- Windows e PowerShell use koro, ar OneDrive-synced folder e clone koro na
  (OneDrive file lock e build/start fail korte pare) — details
  [USER_MANUAL.md](USER_MANUAL.md#windows-notes).
