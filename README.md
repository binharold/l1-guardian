# L1 Guardian

[![CI](https://github.com/binharold/l1-guardian/actions/workflows/ci.yml/badge.svg)](https://github.com/binharold/l1-guardian/actions/workflows/ci.yml)

**Deliberation is the lock. L1 Guardian is the alarm system.**

L1 Guardian watches the outgoing transfers of a timelocked Starknet vault, scores each one with
transparent rules, alerts the owner on Telegram while the transfer is still waiting, and lets the
owner cancel it with one tap. If the owner opts in, a cancel-only guardian key cancels high-risk
transfers automatically.

> **Status:** prototype on Starknet Sepolia. Not audited. Do not use it with mainnet funds.

## The problem

Self-custody usually fails in a single moment: a key leaks through malware, a phishing page or a
careless backup, and the funds leave in the next block.

Starknet L1, announced on 3 December 2026, makes *Deliberation* a protocol rule: the user chooses a
delay, and transfers wait that long before they execute. A delay is a window to react, but only if
someone is watching it. A theft requested at 03:00 with a six-hour delay is complete before its
victim wakes up.

## The solution

| L1 security rule | What it means | What L1 Guardian adds |
|---|---|---|
| Simplicity | L1 only holds and transfers assets; STRK is the native token. | One job: watch transfers. A small contract and a small service. |
| Deliberation | Transfers wait for a delay the user chooses. | Watches the window: risk score, Telegram alert, one-tap cancel, optional auto-cancel. |
| Agility | Hash-based signatures first. | Chain access and signing sit behind interfaces, so a new signature scheme is a local change. |
| Vigilance | Security teams broadcast alerts, users opt in, teams can signal further delays. | Verifies signed alerts from the teams a user trusts, re-scores pending transfers, forwards the alert. |

How a transfer is handled:

1. **Watch by public address.** The watcher reads the vault's events and views over JSON-RPC. It
   never needs a seed phrase or the owner's key.
2. **Score with rules.** A pure rule engine scores each transfer from 0 to 100 and records every
   reason: new recipient, amount far above the usual, most of the vault balance, unusual local
   hour, many requests within an hour, a recipient or token flagged by a trusted security team, a
   recent settings change.
3. **Protect first.** With auto-cancel on and a score at or above the threshold (default 75), the
   guardian's cancel transaction is sent *before* the Telegram message.
4. **Alert.** The Telegram message shows the amount, recipient, time left, score and reasons, with
   two buttons: **It was me** and **Cancel**.
5. **Explain (optional).** With an Anthropic API key, Claude rewrites the summary paragraph from
   structured facts. Its text is sanitized and labelled, arrives later as an edit, and never
   triggers anything.
6. **Settings attacks.** Proposals to shorten the delay or replace the guardian are alerted and can
   be cancelled by the guardian. A guardian escape (the owner's way out of a bad guardian) is
   alerted with owner-only instructions.

## Architecture

```mermaid
flowchart LR
  subgraph chain["Starknet Sepolia today, Starknet L1 later"]
    vault["DelayedVault<br/>request, wait, execute"]
  end
  subgraph watcher["Watcher (Node.js)"]
    adapter["ChainAdapter<br/>events and views"]
    risk["Risk engine<br/>pure rules"]
    policy["Auto-cancel policy"]
    guardian["Guardian signer<br/>cancel only"]
    render["Alert renderer"]
    feed["Signed team alerts<br/>ed25519, opt-in"]
    llm["Explainer<br/>Claude, optional"]
  end
  user(("Owner"))
  tg["Telegram bot"]
  vault -->|"events, views"| adapter
  adapter --> risk
  feed --> risk
  risk --> policy
  policy -->|"score at or above threshold"| guardian
  risk --> render
  llm -.->|"display text only"| render
  render --> tg
  tg <--> user
  tg -->|"Cancel button"| guardian
  guardian -->|"cancel(id)"| vault
```

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Security model

These rules are not configurable:

1. **No seed phrase, no spending key.** L1 Guardian never asks for or stores a seed phrase or any
   key that can move funds. Monitoring uses the vault's public address only. The watcher refuses
   to start if its guardian key belongs to the vault owner.
2. **The guardian can only cancel.** On the vault, the guardian can cancel transfers and pending
   setting changes, nothing else. If its key is stolen, the worst case is a cancelled transfer
   (plus the gas money held by the guardian account).
3. **The AI never spends.** The language model reads, explains and suggests. Automatic cancels are
   decided by the rule engine, never by the model.
4. **Untrusted input stays text.** Chain data and alert texts are untrusted (prompt injection).
   Model output is display text only and triggers nothing.
5. **Secrets live in environment variables.** `.env` is git-ignored, logs redact secrets, and no
   secret is committed.

Attacks, mitigations and residual risks: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Demo

A simulated theft, end to end, in your terminal. No keys, no network, no configuration: the real
watcher code runs against an in-memory vault with the contract's rules.

```bash
cd watcher && npm ci && npm run demo
```

It shows a normal payment, a 118,000 STRK theft at 03:12 cancelled with one tap, a second attempt
auto-cancelled after a signed security-team alert (a forged one is ignored), and a blocked attempt
to shorten the delay. Add `-- --lang tr` for Turkish alerts, or `-- --ai` with
`ANTHROPIC_API_KEY` set for Claude-written summaries.

## Quick start

Requirements: Scarb 2.22.0 and Starknet Foundry 0.65.0 (see `contracts/.tool-versions`),
Node.js 22 or newer, a Starknet Sepolia RPC endpoint and a Telegram account.

### 1. Test the contract

```bash
cd contracts && scarb build && snforge test
```

### 2. Create two Sepolia accounts

Use fresh test accounts, never keys that hold real funds. The guardian must be a separate account.

```bash
sncast account create --network sepolia --name owner
```

```bash
sncast account create --network sepolia --name guardian
```

Fund both addresses from a Starknet Sepolia faucet (the guardian only needs a little STRK for
gas), then deploy them:

```bash
sncast account deploy --network sepolia --name owner
```

```bash
sncast account deploy --network sepolia --name guardian
```

### 3. Deploy the vault

From `contracts/`, declare and deploy with the owner account. The constructor takes the owner, the
guardian and the delay in seconds (60 to 2,592,000).

```bash
sncast --account owner declare --network sepolia --contract-name DelayedVault
```

```bash
sncast --account owner deploy --network sepolia --class-hash <CLASS_HASH> --constructor-calldata <OWNER_ADDRESS> <GUARDIAN_ADDRESS> 3600
```

Fund the vault with Sepolia STRK (10 STRK below; the amount is a u256, so low and high parts):

```bash
sncast --account owner invoke --network sepolia --contract-address 0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d --function transfer --calldata <VAULT_ADDRESS> 10000000000000000000 0
```

### 4. Run the watcher

```bash
cd watcher && npm ci && npm run build
```

```bash
cp .env.example .env
```

Fill in `.env`:

- `STARKNET_RPC_URL`, `VAULT_ADDRESS`, `USER_TZ`
- `GUARDIAN_ADDRESS` and `GUARDIAN_PRIVATE_KEY`: the **guardian** account from step 2, never the
  owner (`sncast account list --display-private-keys` shows the key)
- `TELEGRAM_BOT_TOKEN`: create a bot with @BotFather

Send `/start` to your bot, print the chat id, put it in `TELEGRAM_CHAT_ID`, then start:

```bash
npm run chat-id
```

```bash
npm start
```

Try it by requesting a transfer from the owner account. The alert arrives within one poll:

```bash
sncast --account owner invoke --network sepolia --contract-address <VAULT_ADDRESS> --function request_transfer --calldata 0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d <RECIPIENT> 1000000000000000000 0
```

Optional: `AUTO_CANCEL=true` with `RISK_THRESHOLD`, `ANTHROPIC_API_KEY` for AI explanations, and
`ALERT_FEED_FILE` with `SECURITY_TEAM_KEYS` for security-team alerts
(`npm run sign-alert -- --help`). Every variable is documented in
[watcher/.env.example](watcher/.env.example).

## Repository layout

```
contracts/   Cairo: DelayedVault (Deliberation emulation), MockERC20, snforge tests
watcher/     TypeScript: watcher service, Telegram bot, risk engine, tests, scripts
docs/        ARCHITECTURE, THREAT_MODEL, GRANT_APPLICATION
.github/     CI: Cairo (fmt, build, test) and watcher (Node 22 and 24)
```

## Tests

- **Contract:** 39 snforge tests: access control, delays, settings changes, the escape hatch, the
  raw event layout the watcher decodes, and a fuzz test of the delay.
- **Watcher:** 97 node:test tests: risk rules, the prompt-injection sanitizer, Telegram
  authorization, state persistence, the Starknet adapter against a local JSON-RPC server, and
  end-to-end scenarios against an in-memory copy of the vault.
- CI runs both on every push.

Not yet verified against live services: a Sepolia deployment, the Telegram Bot API and the Claude
API. The tests use local fakes of all three.

## Roadmap

| Milestone | Scope |
|---|---|
| M1 | Sepolia prototype and Telegram alerts: public deployment, hosted beta. |
| M2 | AI explanations, security alert feed, web dashboard. |
| M3 | Starknet L1 testnet integration, open-source wallet SDK, audit preparation. |

L1 Guardian is meant to be infrastructure that wallets such as Ready (formerly Argent) and Braavos
can embed, not another wallet. Details: [docs/GRANT_APPLICATION.md](docs/GRANT_APPLICATION.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
