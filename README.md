<div align="center">

<img src="docs/assets/banner.jpg" alt="L1 Guardian — Deliberation is the lock. L1 Guardian is the alarm system." width="100%" />

<p>An open-source, cancel-only security watcher and timelocked Cairo vault for <strong>Starknet</strong> — built for <strong>Starknet L1 Deliberation &amp; Vigilance</strong>.</p>

[![Live Demo](https://img.shields.io/badge/Live%20Demo-Theft%20Simulator-2563EB?style=flat)](https://binharold.github.io/l1-guardian/)
[![CI](https://github.com/binharold/l1-guardian/actions/workflows/ci.yml/badge.svg)](https://github.com/binharold/l1-guardian/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Cairo](https://img.shields.io/badge/Cairo-Scarb%202.22.0-orange.svg)](contracts/Scarb.toml)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](watcher/package.json)

[Live Simulator](https://binharold.github.io/l1-guardian/) · [CLI Demo](#-try-the-zero-setup-demo) · [How It Works](#-how-it-works) · [Risk Engine](#-transparent-risk-scoring) · [Security Model](#-security-model) · [Web Showcase](#-web-showcase--netlify-deploy) · [Quick Start](#-quick-start) · [Architecture](docs/ARCHITECTURE.md) · [Threat Model](docs/THREAT_MODEL.md)

</div>

---

> [!WARNING]
> **Prototype on Starknet Sepolia.** Not yet externally audited. Do **not** use with mainnet funds.

---

## 🎯 Why L1 Guardian?

Self-custody usually fails in a single second: a key leaks through malware, phishing, or a compromised backup, and funds vanish in the very next block.

Starknet L1 introduces **Deliberation** as a protocol rule — every outgoing transfer waits for a user-chosen delay before it executes. **A delay buys time, but only if someone is watching the clock.** A theft requested at `03:12` with a 1-hour or 6-hour delay still finishes before the victim wakes up.

L1 Guardian watches your vault 24/7 by its **public address**, scores every pending transfer with deterministic rules, alerts you on Telegram in **English or Turkish**, lets you cancel with **one tap**, and — if you opt in — automatically stops critical-risk transfers using a **cancel-only guardian key**.

<p align="center">
  <img src="docs/assets/scenario.jpg" alt="How L1 Guardian stops a 03:12 vault drain: 118,000 STRK requested, scored 95/100, cancelled by guardian with 0 STRK stolen" width="100%" />
</p>

### Mapping to Starknet L1's Four Security Rules

| L1 Security Rule | What It Means | What L1 Guardian Adds |
|---|---|---|
| **Simplicity** | L1 focuses on holding and transferring assets safely; STRK is native. | One job, small attack surface: a non-upgradeable Cairo vault + a two-dependency TypeScript watcher. |
| **Deliberation** | Outgoing transfers wait for a user-chosen delay before executing. | Continuous monitoring, transparent 0–100 risk scoring, Telegram alerts, one-tap cancel, and opt-in auto-cancel. |
| **Agility** | Hash-based & future signature schemes. | Chain reads and guardian signing sit behind clean interfaces (`ChainAdapter`, `GuardianActions`), isolating signature changes. |
| **Vigilance** | Opt-in security alerts broadcast by trusted security teams. | Verifies `ed25519`-signed security alerts, re-scores open transfers in real time, and escalates/auto-cancels immediately. |

---

## ⚡ Try the Zero-Setup Demo

Watch a full simulated theft — from normal daily payments to a `03:12` drain attempt, a Vigilance drainer alert (with a forged alert rejected), and a blocked delay-shortening attack — right in your terminal. **No keys, no RPC, no Telegram setup required:**

```bash
cd watcher && npm ci && npm run demo
```

```bash
# Turkish alerts (Türkçe uyarılar)
npm run demo -- --lang tr

# With Claude AI-written summary paragraphs (optional)
ANTHROPIC_API_KEY=sk-ant-... npm run demo -- --ai
```

### What an Alert Looks Like in Telegram

```text
🔴 Transfer #5 · critical risk (95/100)

Amount: 118,000 STRK 0x0471…938d
To: 0x000dead00000000000000000000000000000000000000000000000000000beef
Vault: 0x000b…0003
Executable: 04:12 (Europe/Istanbul) · in 1 h 0 min

Summary
This looks like a theft attempt. If you did not request this transfer,
cancel it now. It becomes executable in 1 h 0 min.

Why
• +30 Amount is 248.42× the usual (median 475 STRK).
• +30 Moves 99.91% of the vault's STRK balance.
• +25 No transfer has ever been made to this recipient.
• +10 Requested around 03:00 your time (Europe/Istanbul), outside your usual hours.

[ ✅ It was me ]   [ 🛑 Cancel ]
```

---

## ⚙️ How It Works

**Design rule: Protect first, talk second, explain last.**

1. **Watch by public address** — Polls vault events and view calls over Starknet JSON-RPC (supports both `balance_of` and legacy Cairo 0 `balanceOf`). Never touches a seed phrase or owner key.
2. **Score deterministically** — Pure rule engine assigns a `0–100` score with typed, human-readable reasons for every point — including cumulative balance-share checks against split-transfer drains.
3. **Protect before talking** — If `AUTO_CANCEL=true` and `score >= RISK_THRESHOLD`, the cancel-only guardian submits `cancel(id)` **before** waiting on Telegram (with serialized monotonic nonces and backoff retries on transient RPC/gas failures).
4. **Alert & one-tap response** — Sends an HTML-escaped Telegram alert with **It was me** (acknowledges only — never whitelists!) and **Cancel** buttons, plus a pre-execution reminder for unacknowledged high/critical transfers.
5. **Optional AI explanation** — With `ANTHROPIC_API_KEY`, Claude rewrites only the summary paragraph from structured facts (no raw addresses or alert text). Output is NFKC-normalized, filtered against links/handles/secret-talk/unknown-hex, labelled `🤖 AI summary`, and applied later as an edit — never on the critical path.
6. **Protect vault settings** — Delay decreases and guardian changes wait the *current* delay and can be cancelled by the guardian. A guardian escape takes `max(7 days, delay)`, cannot be cancelled by the guardian, and sends owner-only manual cancel instructions.

### Architecture

```mermaid
flowchart LR
  subgraph chain["Starknet Sepolia today · Starknet L1 later"]
    vault["DelayedVault<br/>request → wait → execute / cancel"]
  end
  subgraph watcher["Watcher (Node.js 22+)"]
    adapter["ChainAdapter<br/>events & views"]
    feed["Vigilance Feed<br/>ed25519 signed alerts"]
    risk["Risk Engine<br/>pure rules (0–100)"]
    policy["Auto-Cancel Policy<br/>deterministic gate"]
    guardian["Guardian Signer<br/>cancel-only · nonce queue"]
    render["Message Renderer<br/>EN & TR · HTML-escaped"]
    llm["Explainer<br/>Claude (optional)"]
  end
  tg["Telegram Bot API"]
  owner(("Vault Owner"))

  vault -->|"events & views"| adapter
  adapter --> risk
  feed --> risk
  risk --> policy
  policy -->|"score ≥ threshold"| guardian
  risk --> render
  llm -.->|"sanitized display text only"| render
  render --> tg
  tg <--> owner
  tg -->|"Cancel / commands"| guardian
  guardian -->|"cancel*(id)"| vault
```

Deep dive: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## 📊 Transparent Risk Scoring

Every risk point comes from a pure function in [`watcher/src/risk/engine.ts`](watcher/src/risk/engine.ts) — same inputs always yield the exact same score and reasons:

| Signal | Condition (Defaults) | Points |
|---|---|---:|
| **Flagged recipient** | Recipient matches a verified, unexpired Vigilance security alert | `+60` |
| **Recent escape / guardian / delay change** | Escape (`+35`), guardian change (`+30`), or delay decrease (`+25`) within 72 h | `+25` – `+35` |
| **Cold-start large transfer** | Brand-new vault (`< 3` executed samples) moving ≥ `30%` of balance (single, pending, or 24h) | `+30` |
| **Extreme amount spike** | Amount ≥ `10×` median of past executed transfers (≥ 3 samples) | `+30` |
| **Nearly all balance (single / split / 24h)** | Single transfer, cumulative pending, **or rolling 24h outflows** ≥ `85%` of balance | `+30` |
| **New recipient / 24h cooldown** | Unseen recipient, or `< 24h`-old recipient driving ≥ `35%` outflow | `+25` |
| **Recipient amount jump (anti dust-warming)** | Known recipient receiving ≥ `5×` its largest previously executed transfer | `+25` |
| **Large balance share (single / split / 24h)** | Single transfer, cumulative pending, **or rolling 24h outflows** ≥ `35%` of balance | `+20` |
| **Amount spike** | Amount ≥ `3×` median of past executed transfers | `+20` |
| **Flagged token** | Token appears in a verified Vigilance security alert | `+20` |
| **High velocity** | `3+` transfer requests within 60 minutes | `+15` |
| **Unusual local hour** | Requested outside `ACTIVE_HOURS` (default `07-23`) in `USER_TZ` | `+10` |

> Scores are capped at `100` (`0–24` 🟢 low · `25–49` 🟡 medium · `50–74` 🟠 high · `75–100` 🔴 critical). Auto-cancel defaults to **off** (`AUTO_CANCEL=false`, `RISK_THRESHOLD=75`) and includes a **dust-spam gas guard** so 1-wei griefing floods cannot drain the guardian's gas STRK.

---

## 🔐 Security Model

These invariants are enforced in code and verified by automated tests — none of them can be weakened by configuration:

| # | Invariant | How It's Enforced |
|---|---|---|
| **1** | **No seed phrase, no spending key** | Monitoring uses public addresses only. The watcher raises `SafetyError` and refuses to start if `GUARDIAN_ADDRESS === vault.owner`. |
| **2** | **Cancel-only & emergency-freeze guardian** | On `DelayedVault`, the guardian can only call `cancel`, `cancel_delay_change`, `cancel_guardian_change`, `freeze`, and `cancel_unfreeze`. One `/freeze` tx halts spam/executions immediately; a stolen guardian key can still never move funds. |
| **3** | **Escape hatch & auto-unfreeze** | `trigger_guardian_escape` removes a rogue guardian after `max(7 days, delay)` (not cancellable by the guardian) and **automatically unfreezes** the vault so a rogue guardian cannot DoS forever. |
| **4** | **AI never decides or acts** | `decideAutoCancel` takes only the rule engine's numeric score, dust guard, and user policy — never LLM text. Untrusted chain/alert inputs and model outputs are strictly sanitized. |
| **5** | **Multi-RPC failover & dead-man's-switch** | Configure backup RPCs via `STARKNET_RPC_FALLBACK_URLS` and an external liveness monitor (`HEARTBEAT_URL`, e.g. Healthchecks.io) that alerts you immediately if the watcher crashes or loses chain access. |
| **6** | **Secrets stay out of git & logs** | `.env` is git-ignored, state files are written atomically with mode `0600`, and logs redact tokens, keys, RPC/heartbeat URLs (including paths, query params, and passwords), and encoded/hex variants. |

Full attack matrix & residual risks: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

---

## 🤖 Telegram Bot Commands

Commands and inline button presses are authorized strictly against `TELEGRAM_CHAT_ID` (and the exact user ID in private chats):

| Command / Button | Description |
|---|---|
| `/status` | Live vault settings, delay, guardian status, pending settings/escape, and open transfers |
| `/history` | Recent executed and cancelled transfers plus known recipient count |
| `/alerts` | Currently active verified Vigilance security-team alerts and trusted teams |
| `/help` (`/start`) | Command list and anti-phishing reminder |
| `✅ It was me` | Marks alert as seen & suppresses reminders (never whitelists the recipient) |
| `🛑 Cancel` | Submits on-chain cancel via guardian (or sends `sncast` / wallet instructions if no guardian key) |

---

## 🚀 Quick Start

### Prerequisites

- **Contracts:** Scarb `2.22.0` & Starknet Foundry `0.65.0` (see [`contracts/.tool-versions`](contracts/.tool-versions))
- **Watcher:** Node.js `22+` (or Docker)
- **Live testnet:** A Starknet Sepolia JSON-RPC endpoint and a Telegram bot token from [@BotFather](https://t.me/BotFather)

### 1. Build & Test the Cairo Contract

```bash
cd contracts
scarb fmt --check && scarb build && snforge test
```

### 2. Create Separate Owner & Guardian Sepolia Accounts

> Use fresh testnet accounts — never keys holding real funds. The guardian **must** be a separate account holding only gas STRK.

```bash
sncast account create --network sepolia --name owner
sncast account create --network sepolia --name guardian
# Fund both from a Starknet Sepolia faucet, then deploy:
sncast account deploy --network sepolia --name owner
sncast account deploy --network sepolia --name guardian
```

### 3. Declare, Deploy & Fund `DelayedVault`

From `contracts/` (constructor args: `<OWNER_ADDRESS> <GUARDIAN_ADDRESS> <DELAY_SECONDS>`, between `60` and `2,592,000`):

```bash
sncast --account owner declare --network sepolia --contract-name DelayedVault
sncast --account owner deploy --network sepolia \
  --class-hash <CLASS_HASH> \
  --constructor-calldata <OWNER_ADDRESS> <GUARDIAN_ADDRESS> 3600
```

Fund the vault with 10 Sepolia STRK (`u256` = `<low> <high>`):

```bash
sncast --account owner invoke --network sepolia \
  --contract-address 0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d \
  --function transfer \
  --calldata <VAULT_ADDRESS> 10000000000000000000 0
```

### 4. Configure & Run the Watcher

<details open>
<summary><b>Option A — Run with Node.js</b></summary>

```bash
cd watcher
npm ci && npm run build
cp .env.example .env
```

Edit `.env` with `STARKNET_RPC_URL`, `VAULT_ADDRESS`, `USER_TZ`, `TELEGRAM_BOT_TOKEN`, and (optionally) `GUARDIAN_ADDRESS` + `GUARDIAN_PRIVATE_KEY` (the **guardian** account from step 2, never the owner).

Send `/start` to your Telegram bot, discover your `TELEGRAM_CHAT_ID`, add it to `.env`, and start:

```bash
npm run chat-id
npm start
```

</details>

<details>
<summary><b>Option B — Self-host with Docker</b></summary>

```bash
docker build -t l1-guardian-watcher ./watcher
docker run -d --name l1-guardian --restart unless-stopped \
  --env-file ./watcher/.env \
  -v l1-guardian-data:/data \
  l1-guardian-watcher
```

</details>

### 5. Trigger a Test Transfer

```bash
sncast --account owner invoke --network sepolia \
  --contract-address <VAULT_ADDRESS> \
  --function request_transfer \
  --calldata 0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d <RECIPIENT> 1000000000000000000 0
```

Your Telegram alert arrives within one poll interval!

Optional features (all documented in [`watcher/.env.example`](watcher/.env.example)):
- **Auto-cancel:** `AUTO_CANCEL=true` and `RISK_THRESHOLD=75`
- **AI summaries:** `ANTHROPIC_API_KEY` (and optional `ANTHROPIC_MODEL`)
- **Vigilance alerts:** `ALERT_FEED_FILE` and `SECURITY_TEAM_KEYS` (`npm run sign-alert -- --help`)

---

## 🌐 Web Showcase & Netlify Deploy

**Live demo:** **[https://binharold.github.io/l1-guardian/](https://binharold.github.io/l1-guardian/)** (deployed automatically from [`web/`](web/) via GitHub Pages)

The [`web/`](web/) directory contains a zero-build, strict-CSP static site with:
- **Interactive Theft & Risk Simulator** (EN/TR) running the exact deterministic rule weights in the browser
- **Read-Only Starknet Sepolia Vault Inspector** querying any `DelayedVault` over JSON-RPC (no keys, no wallet)

<p align="center">
  <img src="docs/assets/simulator-ui.png" alt="L1 Guardian interactive web theft simulator showing 03:12 Vault Drain scored 95/100 and live Telegram alert preview" width="100%" />
</p>

Want to self-host on Netlify?

[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/binharold/l1-guardian)

Or connect this repository directly in [Netlify](https://app.netlify.com/) — [`netlify.toml`](netlify.toml) automatically publishes `web/` with strict security headers.

> **Note:** The static web app runs on GitHub Pages or Netlify; the 24/7 watcher service (`watcher/`) runs on Node.js or Docker so it can maintain a persistent Telegram long-poll loop and local `0600` state.

---

## 📁 Repository Layout

```text
l1-guardian/
├── contracts/          Cairo DelayedVault (Deliberation emulation), MockERC20, snforge tests
├── watcher/            TypeScript watcher service, risk engine, Telegram bot, scripts, Dockerfile
│   ├── src/
│   │   ├── chain/      ChainAdapter interface, Starknet JSON-RPC adapter, in-memory fake vault
│   │   ├── risk/       Pure deterministic risk engine (0–100 + typed reasons)
│   │   ├── policy/     Auto-cancel policy gate (rules only, never AI)
│   │   ├── alerts/     ed25519-signed Vigilance security alert verification
│   │   ├── explain/    Optional Claude explainer + hardened prompt-injection sanitizer
│   │   ├── notify/     EN/TR message rendering, Telegram client & abortable long poller
│   │   └── state/      Atomic 0600 JSON state persistence & history tracking
│   ├── scripts/        demo, sign-alert, telegram-chat-id
│   └── test/           Unit, JSON-RPC integration, and end-to-end test suites
├── web/                Netlify-ready showcase, interactive theft simulator & read-only vault inspector
├── docs/               ARCHITECTURE.md, THREAT_MODEL.md, visual assets (banner, scenario, UI preview)
├── netlify.toml        Static deploy & CSP security headers for Netlify
└── .github/workflows/  CI for Cairo (fmt, build, test) and watcher (Node 22 & 24 + demo smoke)
```

---

## 🧪 Tests & Verification

| Suite | Count | What It Covers |
|---|---:|---|
| **Cairo contracts** (`snforge test`) | **45 tests** | Access control, transfer delays, settings changes, emergency freeze/unfreeze & rogue-guardian auto-unfreeze, guardian escape & mutual cleanup, raw RPC event layouts, delay fuzzing |
| **Watcher** (`npm test`) | **131 tests** | Risk rules (cold-start, dust-probe warming, rolling 24h & split-drain), dust-spam gas guard, `/freeze` command, multi-RPC failover, heartbeat/secret redaction, prompt-injection sanitizer, Telegram auth & abortable polling, atomic state persistence, Starknet JSON-RPC adapter, and full E2E theft scenarios |
| **Demo smoke test** | CI | Runs `npm run demo -- --pace 0` on every push (Node 22 & 24) asserting `0 STRK` stolen |
| **Live Starknet Sepolia E2E** | Verified on-chain | Real `DelayedVault` declared & deployed on Sepolia; live `49.5 / 50 STRK` theft request detected, scored `95/100 CRITICAL`, and auto-cancelled on-chain by the separate cancel-only guardian (`0 STRK` stolen) |

### 🔗 Verified Live on Starknet Sepolia

You can inspect this live deployment directly on [Voyager](https://sepolia.voyager.online/contract/0x0603370b47109ae8b61a69ba1cc0405ae98907261d2d016013577b1213bb1323) or with one click in the [Web Vault Inspector](https://binharold.github.io/l1-guardian/#inspector):

| Artifact | Starknet Sepolia Link |
|---|---|
| **Deployed `DelayedVault`** (`delay = 3600s`, `50 STRK` balance) | [`0x0603370b…13bb1323`](https://sepolia.voyager.online/contract/0x0603370b47109ae8b61a69ba1cc0405ae98907261d2d016013577b1213bb1323) |
| **Declared `DelayedVault` Class** (Sierra `1.10.0`) | [`0x0690503e…265b392`](https://sepolia.voyager.online/class/0x0690503e083ed83f9fc81acd36b8c54fb535a124177921eea6d7bb6c5265b392) |
| **Cancel-Only Guardian Account** (separate from owner) | [`0x03775d0d…02a64ce1`](https://sepolia.voyager.online/contract/0x03775d0d729b04900e381581a8b6ee24ed7fef687694ec917e6c703602a64ce1) |
| **Theft Request (`49.5 STRK` → `0x000dead…beef`, block `19098175`)** | [`0x053f546d…896ecb0b`](https://sepolia.voyager.online/tx/0x053f546d3d1e407b7751aa669763111bddf7853aacb70dfbaa166c4a896ecb0b) |
| **Watcher Auto-Cancel (`95/100 CRITICAL`, block `19098200`, `0 STRK` stolen)** | [`0x001ba054…26b6d4db1`](https://sepolia.voyager.online/tx/0x001ba05424112db82c9eb202506619dcef6e1411a25b2d10bfaf22bf26b6d4db1) |

> **Verification scope:** Contract deployment, live JSON-RPC event polling, risk scoring, and real guardian auto-cancel are verified on Starknet Sepolia above. Live Telegram Bot API and live Claude API calls remain verified against local test doubles in CI.

---

## 🗺️ Roadmap

| Milestone | Scope |
|---|---|
| **M1** | Public Starknet Sepolia deployment, hosted beta watcher, onboarding guide, measured alert latency |
| **M2** | Beta AI explanations with CI injection test set, live Vigilance alert feed, expanded web dashboard |
| **M3** | Native Starknet L1 testnet `ChainAdapter`, open-source wallet SDK (for wallets like Ready / Braavos), audit preparation |

L1 Guardian is built as **shared open-source security infrastructure** that wallets can embed — not another competing wallet.

---

## 📄 License

Licensed under the [Apache-2.0 License](LICENSE).
