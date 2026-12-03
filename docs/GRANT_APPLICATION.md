# L1 Guardian: Starknet Foundation Seed Grant application

> Draft. Every `[DOLDUR]` marker is information only the team can provide: fill each one in, or
> delete the line, before submitting.

| | |
|---|---|
| Program | [Starknet Foundation Seed Grants](https://www.starknet.io/grants/seed-grants/): up to $25,000, paid in STRK, rolling (no deadline) |
| Requested amount | $25,000 in STRK |
| Duration | 3 months (the program asks for a three-month plan and checks in after three months) |
| Repository | https://github.com/binharold/l1-guardian (Apache-2.0) `[DOLDUR: make the repository public before submitting]` |
| Demo video | `[DOLDUR: link]` |
| Contact | `[DOLDUR: name, email, Telegram, X]` |
| KYC/KYB | The team will complete it before funds are released, as the program requires. |

## Summary

Starknet L1 makes *Deliberation* (a user-chosen delay on every transfer) and *Vigilance* (opt-in
security alerts from security teams) protocol rules. A delay only protects users if someone
notices a bad transfer before it executes. L1 Guardian is that someone: an open-source watcher that
scores every pending transfer with transparent rules, alerts the owner on Telegram, and cancels
with one tap. If the owner opts in, a cancel-only guardian key cancels high-risk transfers
automatically. It never holds a key that can move funds, and its AI explanations can never trigger
an action.

We are building it as infrastructure that wallets such as Ready (formerly Argent) and Braavos can
embed, not as a competing wallet.

## Problem

- Self-custody losses usually come from a single leaked key or one signed malicious transaction.
  Once the transaction is in, the funds are gone.
- Starknet L1, announced on 3 December 2026 `[DOLDUR: link to the announcement]`, answers with
  four security rules: Simplicity, Deliberation, Agility and Vigilance. Deliberation turns every
  transfer into a request that waits for a delay set by the user.
- A delay is only a window. If nobody watches it, a theft requested at 03:00 completes while the
  owner sleeps. Watching a window around the clock, deciding what looks wrong, and cancelling in
  time is not something users can do by hand.
- Every wallet will need this capability when L1 launches. Building it separately in each wallet
  wastes effort and leaves users of smaller wallets unprotected.

## Solution

L1 Guardian is two pieces, both in the repository and tested today:

1. **DelayedVault** (Cairo). Emulates Deliberation on today's Starknet: an ERC-20 vault where
   every transfer is requested, waits a delay, then executes. The owner or a guardian can cancel
   it while it waits. The guardian can only cancel. Shortening the delay or replacing the guardian
   waits the current delay too, and an escape hatch (at least 7 days, not cancellable by the
   guardian) protects the owner from a bad guardian.
2. **The watcher** (TypeScript, Node.js). Follows the vault by its public address. For every
   request it:
   - scores the risk with a pure, deterministic rule engine (new recipient, unusual amount, share
     of the balance, unusual hour, velocity, security-team flags, recent settings changes), with
     a typed reason for every point;
   - if the owner enabled auto-cancel and the score reaches the threshold, sends the guardian's
     cancel transaction *before* anything else;
   - sends a Telegram alert with **It was me** and **Cancel** buttons;
   - optionally asks Claude for a plain-language explanation, built from structured facts,
     sanitized, shown as a labelled message edit, never used for a decision;
   - verifies ed25519-signed alerts from security teams the owner opted in to, re-scores pending
     transfers, and forwards the alert (our MVP of Vigilance).

Security rules that are not configurable:

- No seed phrase or spending key is ever requested or stored. Monitoring uses public addresses.
- The guardian key can only cancel. If it is stolen, the worst case is a cancelled transfer.
- The AI never gets spending power. Automatic cancels come from the rule engine, not the model.
- Chain data and alert texts are untrusted input. Model output is display text only.
- Secrets live in environment variables and never in the repository.

**Positioning.** The core (risk engine, alert rendering, guardian policy, chain adapter) becomes
an open-source SDK that wallets can embed or run as a service for their users. Wallets keep the
user relationship and their keys; L1 Guardian supplies the watching, the scoring and the alerts.

## Why now

- Starknet L1 testnet is expected about 45 days after the announcement, and mainnet in Q1 2027.
  Users and wallets need monitoring on day one of Deliberation, not a year later.
- The watcher's chain layer is behind one interface (`ChainAdapter`), so moving from the Sepolia
  vault to L1 is a new adapter, not a rewrite. We will write it against the published L1 docs, not
  against guesses.
- Agility (hash-based signatures first) and Vigilance are new for wallets. A shared, audited
  component is cheaper and safer than many private ones.

## Current state (proof of concept)

What exists in the repository today:

- DelayedVault contract with 40 snforge tests (access control, delays, settings changes, escape
  hatch, event layout, fuzzing).
- Watcher with 123 tests: risk engine, split-drain detection, Telegram bot (authorization, one-tap
  cancel), cancel-only guardian with nonce serialization, signed security alerts, AI explainer with
  a hardened prompt-injection sanitizer, state persistence, end-to-end theft scenarios.
- CI on every push (Cairo format, build and tests; watcher on Node 22 and 24).
- `npm run demo`: a simulated theft, from request to cancel, for review without any setup.
- Architecture and threat model documents.

Not yet done: a public Sepolia deployment, a hosted beta, and an external review. These are part of
M1 and M3.

Traction: `[DOLDUR: users, testers, wallet conversations, community feedback; write "none yet" if so]`

## Team

`[DOLDUR: for each member: name, role, relevant experience, GitHub/X links]`

`[DOLDUR: Starknet involvement: hackathons, builder programs, earlier projects. The program
looks for applicants who are part of the Starknet community.]`

`[DOLDUR: time commitment: full-time or part-time during the grant]`

## Milestones

The grant covers three months. Each milestone ends with a public release, a short write-up and a
demo, so the Foundation can check progress at any point.

### M1 (month 1): Sepolia prototype and Telegram alerts

- DelayedVault deployed and verified on Starknet Sepolia, with its class hash published.
- Hosted watcher for beta testers, plus self-hosting instructions.
- Onboarding guide: create a vault, set a guardian, connect Telegram.
- Measured alert latency from the request block to the Telegram message.
- Demo video of a simulated theft cancelled on Sepolia.

Done when: `[DOLDUR: number]` beta testers run vaults on Sepolia and every request in the beta
produced an alert.

### M2 (month 2): AI explainer, security alert feed, web dashboard

- AI explanations enabled for beta testers, with a published prompt-injection test set run in CI.
- Signed security alert feed: publishing tool for teams, documented format, key rotation and
  expiry. Goal: at least one security team publishes test alerts `[DOLDUR: team, if any]`.
- Read-only web dashboard: vault status, pending transfers with scores and reasons, history.
  Cancels go through the user's own wallet; the dashboard holds no keys.
- Risk rule tuning from beta data, with a published false-positive rate.

### M3 (month 3): Starknet L1 testnet, wallet SDK, audit preparation

- An L1 testnet `ChainAdapter` built from the official L1 documentation, with the Sepolia adapter
  kept for comparison.
- Open-source wallet SDK (TypeScript): risk engine, alert model and guardian policy as a package
  with a stable API and examples. We will share it with Ready and Braavos for feedback
  `[DOLDUR: existing contacts, if any]`.
- Audit preparation: specification, invariants, threat model update, coverage report, and a
  scoped request for quotes from auditors.

## Budget

Draft split of $25,000 in STRK `[DOLDUR: adjust to the team's real rates and plan]`:

| Item | Amount | Notes |
|---|---|---|
| Engineering, M1 | $7,000 | deployment, hosted beta, onboarding, latency measurement |
| Engineering, M2 | $8,000 | AI explainer hardening, alert feed, dashboard |
| Engineering, M3 | $7,000 | L1 adapter, wallet SDK, audit preparation |
| Infrastructure | $2,000 | RPC provider, hosting, monitoring, LLM API usage during the beta |
| Design and docs | $1,000 | onboarding flow, dashboard design, demo video |
| **Total** | **$25,000** | |

A full external audit is out of scope for this grant; M3 prepares one so it can be funded later.

## KPIs

| KPI | Target at the end of the grant |
|---|---|
| Vaults watched on Sepolia or L1 testnet | `[DOLDUR: target]` |
| Beta users with Telegram alerts | `[DOLDUR: target]` |
| Alert latency (request block to Telegram), p95 | under 30 seconds |
| Requests that produced an alert (coverage) | 100% while the watcher is up |
| Watcher uptime during the beta | 99% or more |
| False-positive rate of auto-cancel at the default threshold | measured and published; goal under 5% |
| Wallet teams that reviewed the SDK | `[DOLDUR: target]` |
| Security teams publishing signed alerts | at least 1 |
| Test suite | contract and watcher tests run in CI on every change |

## Open source

- Everything is Apache-2.0: contract, watcher, tests, scripts, documentation.
- The risk rules are public and deterministic, so anyone can audit why a transfer was flagged.
- Development happens in the open with CI, pinned dependencies and pinned CI actions.
- After the grant, the SDK stays open source; wallets can embed it without permission or fees.
