# Architecture

L1 Guardian has two parts:

- **DelayedVault** (`contracts/`, Cairo): emulates Starknet L1 *Deliberation* on today's Starknet,
  so the watcher can be built and tested before L1 exists.
- **The watcher** (`watcher/`, TypeScript on Node.js 22+): follows one vault, scores transfers,
  alerts on Telegram and cancels through a cancel-only guardian key.

The design rule behind both: **protect first, talk second, explain last.** Anything that protects
funds (a cancel) happens before anything that informs (Telegram), and the optional language model
only ever improves the wording of a message that has already been sent.

## DelayedVault

```mermaid
stateDiagram-v2
  [*] --> Pending: request_transfer (owner)
  Pending --> Executed: execute (owner, after the delay)
  Pending --> Cancelled: cancel (owner or guardian)
  Executed --> [*]
  Cancelled --> [*]
```

| Action | Who | Waits for |
|---|---|---|
| `request_transfer`, `execute` | owner | `execute` only after `executable_at = requested_at + delay` |
| `cancel` | owner or guardian | nothing; any time while pending, even after the delay |
| `propose_delay` then `apply_delay` | owner | the *current* delay |
| `propose_guardian` then `apply_guardian` | owner | the current delay |
| `cancel_delay_change`, `cancel_guardian_change` | owner or guardian | nothing |
| `trigger_guardian_escape` then `escape_guardian` | owner | `max(7 days, delay)`; re-triggering restarts it |
| `cancel_guardian_escape` | owner only | nothing |

Limits: the delay is 60 seconds to 30 days. There is no upgrade path and no owner change: the owner
is expected to be an account contract that rotates its own keys.

Events are part of the interface, because the watcher decodes them from raw keys and data. For
example `TransferRequested` is `keys = [selector, id]`,
`data = [token, to, amount.low, amount.high, executable_at]`. Tests pin the raw layout of every
event (`test_raw_layout_of_transfer_events`, `test_raw_layout_of_settings_events`).

## Watcher

```mermaid
flowchart TB
  subgraph loop["Chain loop, every POLL_INTERVAL_MS"]
    feed["alerts/feed.ts<br/>verify signed team alerts"] --> fetch
    fetch["chain/starknet-adapter.ts<br/>getEvents, paged, from the cursor"] --> decode["chain/events.ts<br/>decode raw events"]
    decode --> handle["service.ts<br/>handle each event under a lock"]
  end
  handle --> risk["risk/engine.ts<br/>pure rules, score 0-100"]
  risk --> policy["policy/auto-cancel.ts"]
  policy -->|"cancel"| guardian["GuardianActions<br/>cancel-only account"]
  handle --> render["notify/messages.ts<br/>render from facts"]
  render --> telegram["notify/telegram.ts<br/>Bot API"]
  explainer["explain/explainer.ts<br/>optional Claude"] --> sanitize["explain/sanitize.ts"]
  sanitize -.->|"later edit, text only"| render
  subgraph poll["Telegram loop, long polling"]
    updates["getUpdates"] --> auth["authorize chat, user, data"]
  end
  auth -->|"button press, /status"| handle
  handle --> store["state/store.ts<br/>JSON file, 0600"]
```

### Modules

| Module | Responsibility |
|---|---|
| `src/chain/adapter.ts` | `ChainAdapter` and `GuardianActions` interfaces: the only things the service knows about a chain |
| `src/chain/starknet-adapter.ts` | starknet.js implementation: event paging, view calls, token metadata, the guardian `Account` |
| `src/chain/events.ts`, `encoding.ts` | Event selectors and decoding, addresses, amounts |
| `src/chain/fake-adapter.ts` | In-memory vault with the contract's rules, used by tests and the demo |
| `src/risk/engine.ts` | Pure functions: same input, same score, a typed reason for every point |
| `src/policy/auto-cancel.ts` | The only place that decides an automatic cancel; inputs are the score and the user's policy |
| `src/service.ts` | The control loop: events, alerts, cancels, buttons, reminders, re-scoring |
| `src/notify/*` | Message rendering (Turkish and English), Telegram client, poller and authorization |
| `src/explain/*` | Optional Claude explainer, template fallback, output sanitizer |
| `src/alerts/feed.ts` | ed25519-signed security team alerts: verification and matching |
| `src/state/*` | Persistent state: cursor, processed events, alerts, history |
| `src/config.ts`, `src/log.ts`, `src/main.ts` | Environment configuration, redacting logger, entry point |

### What happens on a transfer request

```mermaid
sequenceDiagram
  participant V as DelayedVault
  participant W as Watcher
  participant G as Guardian account
  participant T as Telegram
  participant C as Claude (optional)
  V->>W: TransferRequested(id, token, to, amount, executable_at)
  W->>V: views: request status, balance, token metadata
  W->>W: score with rules, decide auto-cancel
  opt score at or above the threshold and auto-cancel on
    W->>G: cancel(id)
    G->>V: cancel transaction
  end
  W->>T: alert with the template summary and buttons
  W-->>C: structured facts, no addresses
  C-->>W: summary text
  W->>W: sanitize, check that score and state are unchanged
  W->>T: edit the alert with the labelled AI summary
  T->>W: owner presses Cancel
  W->>G: cancel(id)
  V->>W: TransferCancelled(id, by)
  W->>T: edit the alert: cancelled by the guardian
```

### State and restarts

- The state file (`DATA_DIR/state-<vault prefix>.json`) holds the event cursor, the keys of
  processed events, alerts with their Telegram message ids, the history the rules learn from,
  and the Telegram update offset. It is written atomically (unique temporary file, explicit mode
  0600, then rename) and skipped on idle polls to avoid disk churn. Terminal alerts are pruned
  after 30 days (keeping up to 500 recent closed alerts).
- On restart the watcher resumes from the cursor, skips processed events so alerts are not
  repeated, and resumes receipt confirmation for any persisted `cancel-submitted` transactions.
  During a catch-up, transfers that are already executed or cancelled get no alert.
- Guardian transactions are serialized through a local monotonic nonce tracker with one automatic
  resync retry on nonce drift, preventing concurrent bursts from colliding. Failed auto-cancels
  retry with exponential backoff (up to 6 attempts) after verifying on-chain request status, and
  still trigger pre-execution reminders if retries keep failing.
- If Telegram is down, cancels (including Vigilance security-alert escalations) still happen
  first; undelivered alerts are retried for 24 hours.
- The chain loop backs off exponentially on errors, up to 5 minutes. The Telegram loop honors
  `retry_after`, stops on an invalid token, and aborts in-flight long polls immediately on
  `SIGINT`/`SIGTERM`.

### Bot commands

- `/status`: live vault settings (or cached if RPC is unreachable), pending changes/escape, and
  pending transfers (capped to fit Telegram's message limit).
- `/history`: recent executed and cancelled transfers plus known recipient count.
- `/alerts`: active verified security-team alerts and trusted team list.
- `/help` / `/start`: summary of commands and anti-phishing reminder.

### Guardian status

At start, and whenever the guardian changes on chain, the watcher compares its key's address with
the vault's guardian:

- equal: cancels are enabled;
- different (for example after `apply_guardian`): cancels are disabled, and buttons show manual
  instructions instead;
- equal to the **owner**: the watcher refuses to start.

Applying a normal guardian change (`apply_guardian`) also discards any pending `guardian_escape`,
mirroring how `escape_guardian` discards any pending `pending_guardian`.

## Starknet L1

The watcher depends on the chain only through `ChainAdapter` and `GuardianActions`. Moving to L1
means writing a new adapter. The L1 documentation is not published yet, so this table lists what
the watcher needs, not how L1 will provide it:

| The watcher needs | Sepolia today | Starknet L1 |
|---|---|---|
| A stream of new transfer requests with id, token, recipient, amount and execution time | `TransferRequested` events of DelayedVault | Unknown until the L1 docs are published |
| The current status of a request | `get_request` | Unknown |
| A way for a second key to cancel a pending transfer without spending power | The vault's guardian role | Unknown; if L1 has no such role, auto-cancel is not possible and the watcher alerts only |
| Events for delay changes | `DelayChangeProposed` and friends | Unknown |
| Signing the cancel | Stark-curve ECDSA through a starknet.js `Account` | Agility: hash-based signatures first. The signer sits behind `GuardianActions`. |
| Security team alerts and extra delays (Vigilance) | Signed JSON feed; teams can raise risk scores | Unknown. The MVP does not emulate team-requested extra delays. |

## AI boundary

The explainer is optional and sits off the critical path. It receives structured facts only
(amount, a sanitized token symbol, score, the engine's reasons, time left; no addresses), its output
is NFKC-normalized, filtered and labelled, and nothing reads it except the message renderer.
Details and the injection analysis: [THREAT_MODEL.md](THREAT_MODEL.md#6-prompt-injection).

The call uses the official Anthropic SDK with `claude-opus-5-5` (overridable via
`ANTHROPIC_MODEL`), low effort, a 30-second timeout and one retry. Without `ANTHROPIC_API_KEY`, or
on any error, refusal or rejected output, the template summary stays.

## Testing

| Suite | What it covers |
|---|---|
| `contracts/tests` (snforge) | Access control, delays, settings changes, escape hatch & mutual cleanup, event layout, fuzzing |
| `watcher/test/risk.test.ts` | Every rule, thresholds, and cumulative split-drain balance share |
| `watcher/test/explainer.test.ts` | Prompt shape, fallbacks, NFKC/TLD/Turkish/bare-hex injection filter tests |
| `watcher/test/telegram.test.ts` | Bot API client, callback & command authorization, abortable polling, message limits |
| `watcher/test/starknet-adapter.test.ts` | Real starknet.js provider against a local JSON-RPC server: events, `balanceOf` fallback, safe decimals, guardian nonces & confirmations |
| `watcher/test/e2e.test.ts` | Whole scenarios against the in-memory vault: theft, split drains, auto-cancel & retries, restarts, Telegram outages, security alerts, commands |

CI runs all of them on every push.
