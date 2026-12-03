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
  processed events, every alert with its Telegram message id, the history the rules learn from,
  and the Telegram update offset. It is written atomically (temporary file, then rename) with
  mode 0600.
- On restart the watcher resumes from the cursor and skips processed events, so alerts are not
  repeated. During a catch-up, transfers that are already executed or cancelled get no alert.
- If Telegram is down, cancels still happen; undelivered alerts are retried for 24 hours.
- The chain loop backs off exponentially on errors, up to 5 minutes. The Telegram loop honors
  `retry_after` and stops on an invalid token.

### Guardian status

At start, and whenever the guardian changes on chain, the watcher compares its key's address with
the vault's guardian:

- equal: cancels are enabled;
- different (for example after `apply_guardian`): cancels are disabled, and buttons show manual
  instructions instead;
- equal to the **owner**: the watcher refuses to start.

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
is filtered and labelled, and nothing reads it except the message renderer. Details and the
injection analysis: [THREAT_MODEL.md](THREAT_MODEL.md#6-prompt-injection).

The call uses the official Anthropic SDK with `claude-opus-5-5`, low effort, a 30-second timeout
and one retry. Without `ANTHROPIC_API_KEY`, or on any error, refusal or rejected output, the
template summary stays.

## Testing

| Suite | What it covers |
|---|---|
| `contracts/tests` (snforge) | Access control, delays, settings changes, escape hatch, event layout, fuzzing |
| `watcher/test/risk.test.ts` | Every rule and its thresholds |
| `watcher/test/explainer.test.ts` | Prompt shape, fallbacks, the sanitizer against injection attempts |
| `watcher/test/telegram.test.ts` | Bot API client, callback authorization, the poller |
| `watcher/test/starknet-adapter.test.ts` | The real starknet.js code against a local JSON-RPC server |
| `watcher/test/e2e.test.ts` | Whole scenarios against the in-memory vault: theft, auto-cancel, restarts, Telegram outages, security alerts |

CI runs all of them on every push.
