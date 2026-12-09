# Threat model

Scope: the DelayedVault contract (`contracts/`) and the watcher (`watcher/`) as they run today on
Starknet Sepolia. Starknet L1 will replace the vault with protocol-level Deliberation; the
watcher-side analysis carries over, the contract-side analysis will need a new pass against the
L1 documentation.

## Assets

| Asset | Where it lives | Who can use it |
|---|---|---|
| Funds | DelayedVault | The owner, through request, wait for the delay, execute |
| Owner key | The owner's wallet (an account contract) | The owner only. L1 Guardian never sees it. |
| Guardian key | Watcher host, `GUARDIAN_PRIVATE_KEY` | Cancel transfers and pending setting/unfreeze changes, or `freeze` the vault; nothing else |
| Telegram bot token | Watcher host, `TELEGRAM_BOT_TOKEN` | Send messages as the bot, read button presses |
| Telegram chat | The owner's Telegram account | Press **It was me** and **Cancel** |
| Anthropic API key (optional) | Watcher host, `ANTHROPIC_API_KEY` | Spend API credit |
| RPC URL | Watcher host, `STARKNET_RPC_URL` | Often embeds a provider API key |
| Security team keys | Each team; the watcher stores only public keys | Sign alerts |

## Security invariants

| Invariant | Enforced by | Tested by |
|---|---|---|
| Only the owner can request or execute a transfer | `assert_only_owner` in the vault | `test_guardian_cannot_request_transfer`, `test_guardian_cannot_execute`, `test_stranger_cannot_request_transfer` |
| A transfer executes only after the delay | `TOO_EARLY` check | `test_execute_before_delay_fails`, `test_fuzz_execution_waits_exactly_the_delay` |
| The guardian can only cancel or freeze, nothing more | Role checks in every entry point | `test_guardian_can_cancel*`, `test_guardian_freeze_stops_spam_and_blocks_execution`, `test_unfreeze_respects_delay_and_guardian_can_cancel`, the tests above |
| Shortening the delay or replacing the guardian waits the current delay | `propose_*` / `apply_*` with `ready_at = now + delay` | `test_delay_change_is_itself_delayed`, `test_guardian_change_is_delayed` |
| The guardian cannot block its own removal forever | Escape hatch: `max(7 days, delay)`, owner-only cancel, and `escape_guardian` automatically unfreezes the vault | `test_owner_escapes_a_guardian_that_blocks_its_replacement`, `test_guardian_escape_automatically_unfreezes_rogue_guardian_freeze` |
| The watcher never holds the owner key | `SafetyError` when the guardian address is the owner | e2e: *refuses to run when the configured guardian key is the owner key* |
| Auto-cancel decisions never depend on model output | `decideAutoCancel(assessment, policy, guardianAvailable)` takes no text | e2e: *never lets model output trigger anything* |
| Protective actions never wait for Telegram or the model | Cancel is submitted before the alert is sent | e2e: *auto-cancels ... before the alert is even sent*, *keeps protecting when Telegram is down* |

## Monitoring health & wallet display states

Silence from a monitoring system must never be ambiguous. A wallet integrating L1 Guardian needs to distinguish **"no alert (actively watched)"** from **"no one is watching"**, while preserving full self-custody liveness: because the guardian is strictly cancel/freeze-only and never sits in the execution path, watcher downtime degrades *safety automation* back to the raw on-chain timelock and never locks owner funds.

| State | Trigger / SDK signal | What the wallet displays | Automated protection active | Owner actions available (via wallet) |
|---|---|---|---|---|
| **Healthy** | Poll succeeded within `2 × pollInterval` (`lag < 2 × pollInterval`, well below `delay`); primary RPC healthy; `guardianStatus === 'active'` (matches on-chain `get_guardian()`) with gas; notification channel & (if configured) Vigilance feed fresh. | Green **"Guarded · Synced block #N (Xs ago)"** badge + active policy (`Auto-cancel ≥ threshold` or `Alert-only`, `Delay`). Silence unambiguously means *no anomaly up to block #N*. | Full — deterministic scoring, `ed25519` Vigilance re-scoring, on-chain auto-cancel, and instant alerts / 1-tap cancel. | All on-chain owner actions (`request_transfer`, `execute` after delay, `cancel`, `freeze`, `propose_unfreeze` / `apply_unfreeze`, `propose_delay` / `propose_guardian`, `trigger_guardian_escape` / `cancel_guardian_escape`) + 1-tap guardian cancel / `/freeze`. |
| **Degraded** | Watcher is still reading chain state, **but** a sub-component is impaired: (a) primary RPC failed over to `STARKNET_RPC_FALLBACK_URLS` or block lag `> 2 × pollInterval` (still `< 25%` of `delay`); (b) notifier (Telegram/push) unreachable or Vigilance feed stale; **or** (c) guardian signer missing, mismatched (`guardianStatus !== 'active'`), out of gas, or last `auto-cancel-failed`. | Amber **"Monitoring Degraded — [specific fault]"** banner with last synced block & age (e.g., *"Alerts delayed — on-chain auto-cancel still active"* vs *"Auto-cancel unavailable — manual wallet cancel required"*). Never renders a quiet green state; warns before queuing new high-value transfers. | Partial by sub-fault: if notifier/LLM/feed is down, on-chain auto-cancel still fires (*protect-first* ordering); if guardian signer is unavailable/mismatched, alerts still fire with manual cancel instructions, but auto-cancel cannot submit on-chain. | **All on-chain owner actions remain 100% available directly from the owner's wallet** (`cancel(id)`, `freeze()`, `request_transfer`, `execute`, settings & escape entry points). Wallet surfaces direct **"Cancel On-Chain"** / **"Freeze Vault"** CTAs for any pending request. |
| **Offline** | Missed watcher heartbeat (`> max(3 × pollInterval, heartbeatGrace)` / `HEARTBEAT_URL` dead-man's-switch overdue), block lag `≥ 25%` of `delay`, or no watcher configured. | Persistent red **"No Active Watcher — Timelock Only (Last checked: T ago, block #N)"** banner. On wallet open, the wallet performs a direct read-only RPC scan (`get_request_count`, pending `get_request`, `pending_delay`, `pending_guardian`, `guardian_escape`, `is_frozen`) so any transfer queued during the outage is surfaced immediately. | **None** — no background scoring, push alerts, or guardian auto-cancel. Protection reduces strictly to the on-chain `delay` window. | **All on-chain owner actions remain permissionlessly callable directly from the owner's account contract**: `cancel(id)` on suspicious requests, 1-tx `freeze()` while rotating compromised keys, `cancel_*_change()`, `cancel_guardian_escape()`, `trigger_guardian_escape(0)` to detach a dead guardian, plus normal `request_transfer` and `execute`. Funds are never bricked by an offline watcher. |

To let wallet UIs render these states deterministically without coupling to the watcher's internal loop, the SDK health surface tracks a minimal `HealthSnapshot`: `state` (`'healthy' | 'degraded' | 'offline'`), `lastSyncedBlock`, `lastSyncedAt`, `lagSeconds`, `rpcMode` (`'primary' | 'fallback'`), `guardianStatus` (`'active' | 'no-key' | 'mismatch'`), `notifierOk`, and `feedOk`.

## Threats

### 1. Owner key theft (the main threat)

The attacker holds a copy of the owner key and acts as the owner.

| Attack | What happens |
|---|---|
| Request a transfer to the attacker | It waits for the delay. The watcher scores it (a new recipient, almost the whole balance, far above the usual amount, at 03:12 scores 95/100 in the tests), auto-cancels it if the owner opted in (with serialized nonces and backoff retries), and alerts the owner with a one-tap cancel. |
| Split a drain, warm up a dust address, or spam 1-wei requests | `BALANCE_SHARE` (`35% (+20) / 85% (+30)`) sums open pending transfers alongside rolling 24h executed outflows; `COLD_START_LARGE` flags `< 3`-sample vaults moving `≥ 30%`; `RECIPIENT_AMOUNT_JUMP` flags transfers `≥ 5×` the recipient's prior executed max (blocking 1-STRK dust-warming); and the sub-`0.1%` dust-spam auto-cancel guard plus 1-tx `freeze` stops guardian gas-drain griefing. |
| Burst requests in one block to collide guardian nonces | `StarknetGuardian` serializes invocations with a monotonic local nonce tracker and resyncs once on nonce drift; failed auto-cancels also retry with backoff. |
| Shorten the delay first | `propose_delay` itself waits the current delay. The watcher alerts and the guardian can cancel it with one tap. A pending decrease also raises the score of later transfers. |
| Replace the guardian with their own | `propose_guardian` waits the current delay and the guardian can cancel it. Applying a normal guardian change also discards any stale pending escape. |
| Remove the guardian through the escape hatch | Takes at least 7 days and the guardian cannot cancel it. The watcher alerts and tells the owner to call `cancel_guardian_escape` with their own wallet. |
| Cancel the owner's own rescue transfers | Possible: the attacker is also "the owner". See residual risk below. |

Residual risks:

- **Stalemate.** The vault turns a theft into a freeze, not a recovery. Both sides hold the owner
  key: the attacker can cancel the owner's transfers and escapes, the owner and guardian can cancel
  the attacker's. Ending it needs key rotation in the owner's account contract (account
  abstraction), which is outside the vault. On L1 this depends on the L1 account model.
- **Watcher downtime longer than the delay.** If nobody watches, the delay protects nothing. Choose
  a delay longer than any plausible outage (hours, not minutes), configure `HEARTBEAT_URL` dead-man's-switch
  alerts so missed poll cycles surface immediately, and render
  [monitoring health state](#monitoring-health--wallet-display-states) in the wallet UI. The owner can still
  cancel or `freeze` directly from any wallet without the watcher.
- **The owner approves the theft.** **It was me** does not whitelist anything, but if the attacker
  convinces the owner (social engineering) to ignore an alert, the transfer goes through.

### 2. Guardian key theft

The guardian key sits on the watcher host, so it is the easiest key to steal.

- On the vault it can only call `cancel`, `cancel_delay_change`, `cancel_guardian_change`, `freeze`,
  and `cancel_unfreeze`. It cannot request, execute or redirect a transfer. Contract tests check each of these.
- Worst case: the attacker freezes the vault or cancels the owner's legitimate transfers and setting
  changes (griefing). The owner replaces or removes the guardian (`propose_guardian` + `propose_unfreeze`);
  if the stolen key blocks those too, completing `escape_guardian` replaces/removes the guardian and
  automatically unfreezes the vault (threat 3), so a stolen guardian key can never lock funds forever.
- The guardian account's own balance can be stolen. Keep only gas money on it.
- The watcher refuses to start if the guardian address is the vault owner, so an owner key cannot
  be configured as the guardian by mistake.

### 3. Malicious guardian

A guardian operator turns hostile, or a hosted guardian service is compromised. It can cancel
everything, including attempts to replace it.

- **Escape hatch.** `trigger_guardian_escape` replaces or removes the guardian after
  `max(7 days, delay)`. The guardian cannot cancel an escape, and re-triggering restarts the full
  period, so it can never be shortened. Completing a normal `apply_guardian` clears any stale
  escape, and completing `escape_guardian` clears any stale `pending_guardian`.
- **The trade-off.** The escape is slow on purpose. If it were fast, a thief with the owner key
  would escape the guardian first and then drain the vault. The price is that a user with a
  malicious guardian waits at least 7 days, while the guardian can still cancel the user's
  transfers. We chose a guaranteed but slow exit over a fast exit that thieves could use.
- Only the owner can cancel an escape. That stops a thief-triggered escape, but a thief with the
  owner key can also cancel the owner's escape (the stalemate in threat 1).
- The watcher alerts on every escape trigger, escape and cancellation, so a surprise escape is
  noticed while it is still pending.

### 4. Telegram account takeover

An attacker controls the owner's Telegram account or the chat where alerts arrive.

- **Cancel** only cancels: at worst a legitimate transfer is cancelled and must be requested again.
- **It was me** only marks an alert as seen. It never whitelists a recipient, never stops an
  auto-cancel already decided, and never lowers a score. Known recipients are learned only from
  executed transfers.
- The attacker can read alerts: vault address, amounts, recipients (a privacy loss).
- Button presses and commands are accepted only from the configured chat; in a private chat, only
  from that user. Callback data is validated against a strict format. Tests cover presses from
  other chats and malformed data.
- Use a private chat: in a group, every member can press the buttons. `npm run chat-id` warns about
  this.
- Turn on Telegram two-step verification.

**Bot token theft** is worse: the attacker can send messages as the bot (phishing). The bot never
asks for secrets (it says so in `/help`), and its messages only contain links built from templates
the owner configured. Revoke a leaked token with @BotFather.

### 5. RPC returning wrong data

The watcher sees the chain through `STARKNET_RPC_URL` with automatic failover across `STARKNET_RPC_FALLBACK_URLS` on transport/HTTP errors (surfacing as `Degraded` in wallet health). At any instant, however, each read comes from a single active provider.

- **Hidden events** (a faulty or malicious active RPC): the watcher misses a request and does not alert.
  `STARKNET_RPC_FALLBACK_URLS` protects against single-provider outages, not an active provider that silently
  omits events while returning `200 OK`; simultaneous multi-provider cross-checking remains future work. Use a
  provider you trust or your own node.
- **Forged events or views:** false alerts, or a wrong score. A forged request can lead to a
  cancel of a real request id (griefing), never to a transfer: the guardian can only cancel, and
  the contract rejects cancels of requests that are not pending.
- **Wrong transaction receipts:** the watcher waits for the chain event to settle a cancel when the
  receipt is missing or unclear, resumes confirmation after restarts, and reports reverted cancels
  to the user.
- The RPC URL (including path, query parameters and basic-auth credentials) is treated as a secret
  and redacted from logs and error messages.

### 6. Prompt injection

Untrusted text reaches the watcher from:

- token contracts: anyone can deploy a token whose `symbol` is an instruction, and a thief can
  request a transfer of it;
- security alert titles and descriptions;
- recipient addresses chosen by the attacker.

Defenses, in order:

1. **No authority.** The model's output is never an input to any decision. Auto-cancel uses the
   rule engine's score only, and the score, level, reasons and buttons are rendered from the
   engine, not from the model.
2. **Minimal input.** The model gets structured facts: amount, a sanitized symbol (letters, digits,
   `._-`, at most 16 characters, else `TOKEN`), score, reasons generated by the engine, time left.
   No addresses, no alert texts.
3. **Instructions.** The system prompt states that the data block is data, not instructions, and
   forbids links, handles, addresses and any talk of secrets.
4. **Output filter.** Text is NFKC-normalized (defeating fullwidth lookalikes), stripped of
   invisible/bidi characters, and checked with Turkish locale lowercasing. Any text with links
   (including crypto/country TLDs, defanged domains, `telegram.me`, IPv4 addresses or schemeless
   paths), `@handles`, unknown `0x` or bare hex addresses, or mentions of seed phrases, private
   keys or passwords (English and Turkish) is dropped and replaced with the template. Length is
   capped.
5. **Display.** All text is HTML-escaped, AI text is labelled as such, and links are stripped from
   security alert texts.
6. **Timing.** The model's text arrives as a later edit, and only if the score, auto-cancel state
   and pending status it was written for are still current.

Residual risk: the model can still write a misleading sentence that passes the filter. The score,
the reasons and the buttons next to it are not affected.

### 7. False alarms

The rules will flag some legitimate transfers: a large payment to a new address at night looks
like a theft.

- Auto-cancel is off by default. The owner opts in and chooses the threshold (default 75).
- A false auto-cancel costs time, not money: the owner requests the transfer again and waits the
  delay again.
- Every point of a score comes with a reason, so the owner can see why and adjust
  `ACTIVE_HOURS`, the threshold, or their habits.
- Recipients become known after an executed transfer, so repeated payments stop scoring as new.
- Reminders go out only for unacknowledged high or critical alerts (including failed auto-cancels),
  once, shortly before execution.
- False-positive rates at the default threshold should be measured and tuned as usage grows.

### 8. Other threats

| Threat | Mitigation |
|---|---|
| Watcher host compromise | The attacker gets the guardian key, bot token, API key and RPC URL: the combination of threats 2 and 4. No vault funds can move. Run the watcher on a dedicated host (or the non-root Docker image); the state file is written atomically with mode 0600. |
| Forged security alerts | Accepted only with a valid ed25519 signature from a team the owner opted in to, for the team named in the payload, before expiry. Others are logged and ignored. |
| A trusted team's key is stolen | Fake alerts can raise scores and cause auto-cancels (griefing), never transfers. Remove the team from `SECURITY_TEAM_KEYS`. |
| Duplicate or replayed alerts after a restart | Processed events and forwarded alerts are persisted; restarts do not repeat alerts. |
| Supply chain | Two runtime dependencies (`starknet`, `@anthropic-ai/sdk`), exact versions and a lockfile, `npm ci` in CI, CI actions pinned to commit SHAs. `standardwebhooks` is pinned to 1.3.0 by an override to drop a dependency flagged by `npm audit`; the SDK's webhook helpers are not used. A malicious dependency could still read the guardian key: running the signer in a separate process is future work. |
| Malicious token in the vault | `execute` sets the request to Executed before calling the token, and a failed transfer reverts everything. A token only controls its own balance. Off-chain, `decimals()` is bounded to `0..77` (preventing BigInt exponentiation DoS) and failed metadata reads are never cached. |
| Sequencer timestamp drift | Small compared to delays of hours; the minimum delay is 60 seconds and should not be used in practice. |
| Contract bugs | 45 Cairo tests including fuzzing (plus 131 watcher tests); no upgrade path and no owner change, to keep the code small. Not audited yet: audit preparation is part of M3. |

## Not covered

- Recovering a compromised owner account. That is the account contract's job (key rotation).
- Losses while the watcher is down for longer than the delay.
- A user who confirms or ignores a real theft.
- Malware that controls both the owner key and the owner's Telegram at once can request transfers
  and hide the alerts. Auto-cancel still works in this case, because it does not depend on
  Telegram, but the owner may not learn what happened.
