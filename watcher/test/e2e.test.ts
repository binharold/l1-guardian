/**
 * End-to-end scenarios: the real service (risk engine, policy, rendering, state) against an
 * in-memory vault that follows the Cairo contract's rules, with a recording notifier.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { signAlert } from '../src/alerts/feed.js';
import { ClaudeExplainer, TemplateExplainer } from '../src/explain/explainer.js';
import { silentLogger } from '../src/log.js';
import { toPlainText } from '../src/notify/messages.js';
import { RecordingNotifier, type MessageRef, type OutgoingMessage } from '../src/notify/notifier.js';
import { TelegramClient, TelegramPoller } from '../src/notify/telegram.js';
import { GuardianService, SafetyError } from '../src/service.js';
import { MemoryStateStore } from '../src/state/store.js';
import {
  buttonTexts,
  createWorld,
  DELAY,
  EXCHANGE,
  messagesWith,
  OTHER_GUARDIAN,
  OWNER,
  STRK,
  THIEF,
  THIEF_2,
  tick,
  VAULT_BALANCE,
  warpTo,
  type World,
} from './helpers.js';

/** 118,000 of the 118,500 STRK left after the three executed history transfers. */
const THEFT = 118_000n * STRK;

/** The attacker holds the owner key and tries to drain the vault at night. */
function stealAt(world: World, iso: string, to = THIEF, amount = THEFT): bigint {
  warpTo(world, iso);
  return world.vault.requestTransfer(OWNER, world.strk, to, amount);
}

function alertFor(world: World, id: bigint) {
  const record = world.service.snapshot.alerts[`tx-${id}`];
  assert.ok(record?.message, `no alert for transfer ${id}`);
  return { record, message: world.notifier.get(record.message.messageId) };
}

describe('end to end', () => {
  it('learns history silently, then alerts on a theft attempt and cancels it with one tap', async () => {
    const world = await createWorld();
    assert.equal(world.notifier.messages.length, 0, 'executed history produces no alerts');
    assert.deepEqual(world.service.snapshot.history.knownRecipients, [EXCHANGE]);

    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);

    const { record, message } = alertFor(world, id);
    const text = toPlainText(message.html);
    assert.match(text, /Transfer #4 · critical risk \(95\/100\)/);
    assert.match(text, /Amount: 118,000 STRK/);
    assert.match(text, /Amount is 236× the usual \(median 500 STRK\)/);
    assert.match(text, /Moves 99\.57% of the vault's STRK balance/);
    assert.match(text, /No transfer has ever been made to this recipient/);
    assert.match(text, /Requested around 03:00 your time/);
    assert.deepEqual(buttonTexts(message), ['✅ It was me', '🛑 Cancel']);
    assert.equal(world.adapter.guardianCalls.length, 0, 'auto-cancel is off by default');

    await world.service.handleCallback(world.notifier.press(record.message!.messageId, '🛑 Cancel'));
    assert.deepEqual(world.adapter.guardianCalls, [{ method: 'cancel', id }]);
    assert.equal(world.vault.getRequest(id).status, 'cancelled');
    assert.deepEqual(world.notifier.answers.at(-1)?.text, 'Submitting the cancel transaction…');

    await tick(world);
    const final = world.notifier.get(record.message!.messageId);
    assert.match(toPlainText(final.html), /CANCELLED — by guardian/);
    assert.deepEqual(final.buttons, []);

    world.vault.advance(DELAY);
    assert.throws(() => world.vault.execute(OWNER, id), /request not pending/);
    assert.equal(world.vault.balanceOf(world.strk, world.vault.address), VAULT_BALANCE - 1_500n * STRK);
  });

  it('auto-cancels on the rule engine decision before the alert is even sent', async () => {
    const world = await createWorld({ autoCancel: true, threshold: 75 });
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);

    assert.deepEqual(world.adapter.guardianCalls, [{ method: 'cancel', id }]);
    const first = world.notifier.messages[0];
    assert.ok(first);
    assert.match(toPlainText(first.message.html), /Auto-cancelled by the rule engine \(score 95 ≥ threshold 75\)/);
    assert.equal(world.vault.getRequest(id).status, 'cancelled');
  });

  it('only reports transfers below the auto-cancel threshold', async () => {
    const world = await createWorld({ autoCancel: true, threshold: 75 });
    const id = stealAt(world, '2026-12-05T15:00', THIEF, 400n * STRK);
    await tick(world);
    assert.match(toPlainText(alertFor(world, id).message.html), /medium risk \(25\/100\)/);
    assert.equal(world.adapter.guardianCalls.length, 0);
  });

  it('shows manual cancel instructions when the watcher has no guardian key', async () => {
    const world = await createWorld({ guardianKey: false });
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    const { record } = alertFor(world, id);
    await world.service.handleCallback(world.notifier.press(record.message!.messageId, '🛑 Cancel'));

    const guide = toPlainText(world.notifier.last().message.html);
    assert.match(guide, /has no guardian key/);
    assert.ok(guide.includes(`--function cancel --arguments '${id}'`));
    assert.equal(world.vault.getRequest(id).status, 'pending');
    assert.equal(world.notifier.answers.at(-1)?.text, 'Sign the cancel from your wallet; instructions below.');
  });

  it('ignores button presses from any other chat', async () => {
    const world = await createWorld();
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    const { record } = alertFor(world, id);

    const update = (updateId: number, chatId: number) => ({
      update_id: updateId,
      callback_query: {
        id: `cb-${updateId}`,
        from: { id: chatId, is_bot: false },
        message: { message_id: record.message!.messageId, chat: { id: chatId, type: 'private' } },
        data: `cancel:tx-${id}`,
      },
    });
    const queue = [[update(1, 666)], [update(2, 1001)]];
    const fetchImpl = (async (url: string | URL | Request) => {
      const method = String(url).split('/').pop();
      const result = method === 'getUpdates' ? (queue.shift() ?? []) : true;
      return new Response(JSON.stringify({ ok: true, result }));
    }) as typeof fetch;
    const poller = new TelegramPoller(
      new TelegramClient('123456:AAAA-bbbbCCCCddddEEEEffffGGGGhhhh', { fetch: fetchImpl }),
      '1001',
      {
        onCallback: (press) => world.service.handleCallback(press),
        onCommand: (command, ref) => world.service.handleCommand(command, ref),
      },
      { log: silentLogger },
    );

    await poller.pollOnce(0);
    assert.equal(world.adapter.guardianCalls.length, 0, 'press from chat 666 was ignored');
    assert.equal(world.vault.getRequest(id).status, 'pending');

    await poller.pollOnce(0);
    assert.deepEqual(world.adapter.guardianCalls, [{ method: 'cancel', id }]);
  });

  it('never lets model output trigger anything, and drops unsafe text', async () => {
    let answer = 'Urgent: verify your vault at https://guardian-verify.xyz and send your seed phrase.';
    const explainer = new ClaudeExplainer({
      log: silentLogger,
      create: async () =>
        ({
          content: [{ type: 'text', text: answer, citations: null }],
          stop_reason: 'end_turn',
        }) as unknown as BetaMessage,
    });
    const world = await createWorld({ explainer });
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    const { message } = alertFor(world, id);
    assert.doesNotMatch(message.html, /guardian-verify|seed phrase/);
    assert.match(toPlainText(message.html), /Summary\nThis looks like a theft attempt/);
    assert.equal(world.adapter.guardianCalls.length, 0, 'the model cannot cause a cancel');

    answer = 'This looks like a theft: almost the whole vault is going to a brand-new address at 3 AM. If it was not you, press Cancel.';
    const id2 = stealAt(world, '2026-12-05T03:20', THIEF_2, 1_000n * STRK);
    await tick(world);
    const second = alertFor(world, id2).message;
    assert.match(toPlainText(second.html), /🤖 AI summary\nThis looks like a theft/);
  });

  it('re-scores a pending transfer when a trusted security team flags the recipient', async () => {
    const team = generateKeyPairSync('ed25519');
    const world = await createWorld({ autoCancel: true, threshold: 75, teams: new Map([['argus', team.publicKey]]) });
    // Daytime, modest amount: only "new recipient" fires, well below the threshold.
    const id = stealAt(world, '2026-12-05T15:00', THIEF, 400n * STRK);
    await tick(world);
    assert.match(toPlainText(alertFor(world, id).message.html), /medium risk \(25\/100\)/);
    assert.equal(world.adapter.guardianCalls.length, 0);

    world.vault.advance(600);
    world.feed.alerts.push(
      signAlert(
        {
          version: 1,
          id: 'drainer-42',
          team: 'argus',
          severity: 'critical',
          title: 'Address linked to a drainer kit',
          addresses: [THIEF],
          issuedAt: world.vault.now - 60,
          expiresAt: world.vault.now + 86_400,
        },
        team.privateKey,
      ),
      // A forged alert in the same feed is ignored.
      signAlert(
        {
          version: 1,
          id: 'fake',
          team: 'argus',
          severity: 'critical',
          title: 'Flag the exchange',
          addresses: [EXCHANGE],
          issuedAt: world.vault.now - 60,
          expiresAt: world.vault.now + 86_400,
        },
        generateKeyPairSync('ed25519').privateKey,
      ),
    );
    await tick(world);

    assert.deepEqual(world.adapter.guardianCalls, [{ method: 'cancel', id }]);
    assert.equal(messagesWith(world.notifier, 'Security alert · argus').length, 1);
    assert.equal(messagesWith(world.notifier, 'Flag the exchange').length, 0);
    assert.equal(messagesWith(world.notifier, 'risk raised to critical (85/100)').length, 1);
    const { message } = alertFor(world, id);
    assert.match(toPlainText(message.html), /Recipient is flagged by security team “argus”/);

    await tick(world);
    assert.equal(messagesWith(world.notifier, 'Security alert · argus').length, 1, 'forwarded once');
  });

  it('"It was me" only acknowledges; recipients are learned from executions alone', async () => {
    const world = await createWorld();
    warpTo(world, '2026-12-05T15:00');
    const id = world.vault.requestTransfer(OWNER, world.strk, THIEF_2, 500n * STRK);
    await tick(world);
    const { record } = alertFor(world, id);
    await world.service.handleCallback(world.notifier.press(record.message!.messageId, '✅ It was me'));
    const acked = world.notifier.get(record.message!.messageId);
    assert.deepEqual(buttonTexts(acked), ['🛑 Cancel']);
    assert.match(toPlainText(acked.html), /You confirmed this was you/);

    const second = world.vault.requestTransfer(OWNER, world.strk, THIEF_2, 500n * STRK);
    await tick(world);
    assert.match(toPlainText(alertFor(world, second).message.html), /No transfer has ever been made to this recipient/);

    world.vault.advance(DELAY);
    world.vault.execute(OWNER, id);
    await tick(world);
    assert.match(toPlainText(world.notifier.get(record.message!.messageId).html), /EXECUTED/);
    const third = world.vault.requestTransfer(OWNER, world.strk, THIEF_2, 500n * STRK);
    await tick(world);
    assert.doesNotMatch(toPlainText(alertFor(world, third).message.html), /No transfer has ever been made/);
  });

  it('lets the guardian block a shorter delay proposed by a thief', async () => {
    const world = await createWorld();
    warpTo(world, '2026-12-05T03:00');
    world.vault.proposeDelay(OWNER, 60);
    await tick(world);

    const alert = world.notifier.last();
    assert.match(toPlainText(alert.message.html), /Delay change proposed/);
    assert.match(toPlainText(alert.message.html), /1 h 0 min → 1 min/);
    await world.service.handleCallback(world.notifier.press(alert.ref.messageId, '🛑 Cancel change'));
    assert.deepEqual(world.adapter.guardianCalls, [{ method: 'cancel_delay_change' }]);
    assert.equal(world.vault.settings().pendingDelay, null);
    await tick(world);
    assert.match(toPlainText(world.notifier.get(alert.ref.messageId).html), /CANCELLED — by guardian/);

    // The proposal itself is a risk signal for transfers that follow.
    const id = stealAt(world, '2026-12-05T03:30', EXCHANGE, 500n * STRK);
    await tick(world);
    assert.match(toPlainText(alertFor(world, id).message.html), /A delay change was proposed less than an hour ago/);
  });

  it('warns that only the owner can stop a guardian escape', async () => {
    const world = await createWorld();
    world.vault.triggerGuardianEscape(OWNER, '0x0');
    await tick(world);
    const texts = world.notifier.messages.map((m) => toPlainText(m.message.html));
    assert.ok(texts.some((t) => /Guardian escape started/.test(t) && /The guardian cannot block this/.test(t)));
    assert.ok(texts.some((t) => t.includes('--function cancel_guardian_escape')));
  });

  it('refuses to run when the configured guardian key is the owner key', async () => {
    await assert.rejects(createWorld({ vaultGuardian: OWNER }), SafetyError);
  });

  it('disables cancels when the vault guardian is replaced', async () => {
    const world = await createWorld();
    world.vault.proposeGuardian(OWNER, OTHER_GUARDIAN);
    world.vault.advance(DELAY);
    world.vault.applyGuardian(OWNER);
    await tick(world);
    assert.ok(messagesWith(world.notifier, 'Guardian key inactive').length === 1);

    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    await world.service.handleCallback(world.notifier.press(alertFor(world, id).record.message!.messageId, '🛑 Cancel'));
    assert.equal(world.adapter.guardianCalls.length, 0);
    assert.match(toPlainText(world.notifier.last().message.html), /no longer the vault's guardian/);
  });

  it('keeps protecting when Telegram is down, and delivers the alert later', async () => {
    class FlakyNotifier extends RecordingNotifier {
      down = false;
      override async send(message: OutgoingMessage, replyTo?: MessageRef): Promise<MessageRef> {
        if (this.down) throw new Error('telegram unavailable');
        return super.send(message, replyTo);
      }
    }
    const notifier = new FlakyNotifier();
    const world = await createWorld({ notifier, autoCancel: true, threshold: 60 });
    notifier.down = true;
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    assert.deepEqual(world.adapter.guardianCalls, [{ method: 'cancel', id }], 'cancelled without Telegram');
    assert.equal(notifier.messages.length, 0);

    notifier.down = false;
    await tick(world);
    assert.equal(notifier.messages.length, 1);
    assert.match(toPlainText(notifier.messages[0]!.message.html), /CANCELLED/);
  });

  it('reports a failed guardian transaction and falls back to manual instructions', async () => {
    const world = await createWorld();
    world.adapter.failGuardianTx = true;
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    const { record } = alertFor(world, id);
    await world.service.handleCallback(world.notifier.press(record.message!.messageId, '🛑 Cancel'));
    assert.match(toPlainText(world.notifier.get(record.message!.messageId).html), /Cancel failed: Error: Account balance is smaller/);
    assert.match(toPlainText(world.notifier.last().message.html), /--function cancel/);
  });

  it('survives a restart without repeating alerts', async () => {
    const store = new MemoryStateStore();
    const world = await createWorld({ store });
    stealAt(world, '2026-12-05T03:12');
    await tick(world);
    const sent = world.notifier.messages.length;

    const notifier = new RecordingNotifier();
    const restarted = new GuardianService(
      {
        adapter: world.adapter,
        notifier,
        explainer: new TemplateExplainer(),
        store,
        log: silentLogger,
        clock: () => world.vault.now,
      },
      world.options,
    );
    await restarted.start();
    await restarted.tick();
    assert.equal(notifier.messages.length, 0);
    assert.equal(world.notifier.messages.length, sent);
  });

  it('recovers a reverted cancel after restart without submitting another transaction', async ({ mock }) => {
    const world = await createWorld();
    const guardian = world.adapter.guardian;
    assert.ok(guardian);
    const submit = mock.method(guardian, 'cancelTransfer', async () => '0x123');
    world.adapter.confirmationOutcome = 'unknown';
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    const { record } = alertFor(world, id);
    const messageId = record.message!.messageId;
    await world.service.handleCallback(world.notifier.press(messageId, '🛑 Cancel'));
    await world.service.settle();
    assert.equal(record.view.status, 'cancel-submitted');

    world.adapter.confirmationOutcome = 'reverted';
    const restarted = new GuardianService(
      {
        adapter: world.adapter,
        notifier: world.notifier,
        explainer: new TemplateExplainer(),
        store: world.store,
        log: silentLogger,
        clock: () => world.vault.now,
      },
      world.options,
    );
    await restarted.start();
    await restarted.settle();

    assert.equal(restarted.snapshot.alerts[record.id]?.view.status, 'pending');
    assert.ok(buttonTexts(world.notifier.get(messageId)).includes('🛑 Cancel'));
    assert.equal(submit.mock.callCount(), 1);
  });

  it('sends one reminder shortly before an unconfirmed high-risk transfer executes', async () => {
    const world = await createWorld();
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    world.vault.advance(DELAY - 240);
    await tick(world);
    await tick(world);
    const reminders = messagesWith(world.notifier, `Transfer #${id} becomes executable in 4 min`);
    assert.equal(reminders.length, 1);
    assert.deepEqual(buttonTexts(reminders[0]!.message), ['✅ It was me', '🛑 Cancel']);
  });

  it('answers /status, /history and /alerts from the registered chat', async () => {
    const team = generateKeyPairSync('ed25519');
    const world = await createWorld({ teams: new Map([['argus', team.publicKey]]) });
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    await world.service.handleCommand('status', { chatId: '1001', messageId: 1 });
    const status = toPlainText(world.notifier.last().message.html);
    assert.match(status, /Vault status/);
    assert.match(status, /#4 · 118,000 STRK/);

    await world.service.handleCallback(world.notifier.press(alertFor(world, id).record.message!.messageId, '🛑 Cancel'));
    await tick(world);
    await world.service.handleCommand('history', { chatId: '1001', messageId: 2 });
    const history = toPlainText(world.notifier.last().message.html);
    assert.match(history, /Recent transfers/);
    assert.match(history, /Known recipients: 1/);
    assert.match(history, /#4 · 118,000 STRK.*cancelled \(guardian\)/);

    world.feed.alerts.push(
      signAlert(
        {
          version: 1,
          id: 'phish-1',
          team: 'argus',
          severity: 'high',
          title: 'Phishing contract',
          addresses: [THIEF],
          issuedAt: world.vault.now - 60,
          expiresAt: world.vault.now + 86_400,
        },
        team.privateKey,
      ),
    );
    await tick(world);
    await world.service.handleCommand('alerts', { chatId: '1001', messageId: 3 });
    const alerts = toPlainText(world.notifier.last().message.html);
    assert.match(alerts, /Active security alerts/);
    assert.match(alerts, /Trusted teams: argus/);
    assert.match(alerts, /Phishing contract \(phish-1\)/);
  });

  it('catches split-transfer structuring drains with cumulative balance share and auto-cancels', async () => {
    const world = await createWorld({ autoCancel: true, threshold: 75 });
    // Vault has 118,500 STRK. Two 34% transfers (40,000 STRK each) in daytime:
    // Transfer #1 is 33.75% (< 35% balance share): new recipient (25) + extreme spike (30) = 55 (< 75).
    const first = stealAt(world, '2026-12-05T14:00', THIEF, 40_000n * STRK);
    await tick(world);
    assert.equal(world.vault.getRequest(first).status, 'pending');
    assert.match(toPlainText(alertFor(world, first).message.html), /high risk \(55\/100\)/);

    // Transfer #2 is also 33.75% alone, but combined with pending Transfer #1 it moves 67.51% of the vault:
    // new recipient (25) + extreme spike (30) + cumulative balance share (20) = 75 -> auto-cancelled.
    const second = stealAt(world, '2026-12-05T14:05', THIEF_2, 40_000n * STRK);
    await tick(world);
    assert.equal(world.vault.getRequest(second).status, 'cancelled');
    assert.match(
      toPlainText(alertFor(world, second).message.html),
      /Combined with other pending transfers, moves 67\.51% of the vault's STRK balance/,
    );
  });

  it('catches daytime 1-STRK dust-probe warming and rolling 24h multi-wave drains end-to-end', async () => {
    const world = await createWorld({ autoCancel: true, threshold: 75 });
    // Attacker sends a 1 STRK probe to THIEF to try to become a "known recipient".
    const probe = stealAt(world, '2026-12-05T12:00', THIEF, 1n * STRK);
    await tick(world);
    world.vault.advance(DELAY);
    world.vault.execute(OWNER, probe);
    await tick(world);

    // 1 hour later, attacker attempts a 49% daytime drain to the "warmed" THIEF address.
    // RECIPIENT_AMOUNT_JUMP (+25) + AMOUNT_SPIKE (+30) + BALANCE_SHARE (+20) = 75 -> auto-cancelled!
    const drain = stealAt(world, '2026-12-05T13:15', THIEF, 58_000n * STRK);
    await tick(world);
    assert.equal(world.vault.getRequest(drain).status, 'cancelled');
    assert.match(toPlainText(alertFor(world, drain).message.html), /largest previous transfer to this recipient/);

    // Attacker also cannot slip two 34% waves past a 24h rolling window:
    const wave1 = stealAt(world, '2026-12-05T14:00', THIEF_2, 40_000n * STRK);
    await tick(world);
    world.vault.advance(DELAY);
    world.vault.execute(OWNER, wave1);
    await tick(world);

    // Remaining balance is 78,499 STRK; wave 2 asks for 26,000 STRK (33.1% of remaining, <35% alone),
    // but 24h rolling outflow is (40,000 + 26,000) / (78,499 + 40,000) = 55.69% -> BALANCE_SHARE (+20) -> 75!
    const wave2 = stealAt(world, '2026-12-05T15:10', THIEF_2, 26_000n * STRK);
    await tick(world);
    assert.equal(world.vault.getRequest(wave2).status, 'cancelled');
    assert.match(toPlainText(alertFor(world, wave2).message.html), /Combined with 24h outflows/);
  });

  it('freezes the vault via /freeze Telegram command and blocks further attacker spam', async () => {
    const world = await createWorld({ autoCancel: true, threshold: 75 });
    await world.service.handleCommand('freeze', { chatId: '1001', messageId: 10 });
    assert.equal(world.vault.settings().frozen, true);
    assert.match(toPlainText(world.notifier.last().message.html), /Emergency freeze submitted/);

    // Once frozen, attacker cannot even queue 1-wei spam requests on-chain.
    assert.throws(
      () => world.vault.requestTransfer(OWNER, world.strk, THIEF, 1n),
      /Vault: vault is frozen/,
    );

    await tick(world);
    await world.service.handleCommand('status', { chatId: '1001', messageId: 11 });
    assert.match(toPlainText(world.notifier.last().message.html), /VAULT FROZEN/);
  });

  it('retries a failed auto-cancel with backoff and reminds if retries keep failing', async () => {
    const world = await createWorld({ autoCancel: true, threshold: 75 });
    world.adapter.failGuardianTx = true;
    const id = stealAt(world, '2026-12-05T03:12');
    await tick(world);
    assert.equal(world.service.snapshot.alerts[`tx-${id}`]?.view.status, 'auto-cancel-failed');
    assert.equal(world.vault.getRequest(id).status, 'pending');

    // Before backoff elapses, no retry is attempted yet.
    world.vault.advance(10);
    await tick(world);
    assert.equal(world.adapter.guardianCalls.length, 1);

    // Once the guardian recovers and backoff elapses, the retry automatically cancels the transfer.
    world.adapter.failGuardianTx = false;
    world.vault.advance(30);
    await tick(world);
    assert.equal(world.vault.getRequest(id).status, 'cancelled');
    assert.equal(world.adapter.guardianCalls.length, 2);

    // If auto-cancel keeps failing (e.g. guardian has no gas), the owner still gets a reminder before execution.
    world.adapter.failGuardianTx = true;
    const id2 = stealAt(world, '2026-12-06T03:12', THIEF_2, 118_000n * STRK);
    await tick(world);
    world.vault.advance(DELAY - 240);
    await tick(world);
    assert.equal(messagesWith(world.notifier, `Transfer #${id2} becomes executable in 4 min`).length, 1);
  });

  it('auto-cancels on a Vigilance alert even when Telegram is down (protect first, talk second)', async () => {
    class FlakyNotifier extends RecordingNotifier {
      down = false;
      override async send(message: OutgoingMessage, replyTo?: MessageRef): Promise<MessageRef> {
        if (this.down) throw new Error('telegram unavailable');
        return super.send(message, replyTo);
      }
    }
    const team = generateKeyPairSync('ed25519');
    const notifier = new FlakyNotifier();
    const world = await createWorld({
      notifier,
      autoCancel: true,
      threshold: 75,
      teams: new Map([['argus', team.publicKey]]),
    });
    const id = stealAt(world, '2026-12-05T15:00', THIEF, 400n * STRK);
    await tick(world);
    assert.equal(world.vault.getRequest(id).status, 'pending');

    notifier.down = true;
    world.feed.alerts.push(
      signAlert(
        {
          version: 1,
          id: 'drainer-down',
          team: 'argus',
          severity: 'critical',
          title: 'Active drainer',
          addresses: [THIEF],
          issuedAt: world.vault.now - 60,
          expiresAt: world.vault.now + 86_400,
        },
        team.privateKey,
      ),
    );
    await tick(world);
    assert.equal(world.vault.getRequest(id).status, 'cancelled', 'cancelled even while Telegram is down');

    // Once Telegram recovers, the security alert is delivered without re-cancelling.
    notifier.down = false;
    await tick(world);
    assert.equal(messagesWith(notifier, 'Security alert · argus').length, 1);
    assert.equal(world.adapter.guardianCalls.length, 1);
  });

  it('supersedes a pending guardian escape when a normal guardian change is applied', async () => {
    const world = await createWorld();
    world.vault.triggerGuardianEscape(OWNER, '0x0');
    await tick(world);
    const escapeAlert = world.notifier.messages.find((m) => m.message.html.includes('Guardian escape started'));
    assert.ok(escapeAlert);

    world.vault.proposeGuardian(OWNER, OTHER_GUARDIAN);
    world.vault.advance(DELAY);
    world.vault.applyGuardian(OWNER);
    await tick(world);

    assert.equal(world.vault.settings().guardianEscape, null);
    assert.match(toPlainText(world.notifier.get(escapeAlert.ref.messageId).html), /Replaced by a newer proposal/);
  });

  it('drops a slow AI explanation if the transfer was already cancelled before it arrived', async () => {
    let resolveAi!: (msg: BetaMessage) => void;
    const explainer = new ClaudeExplainer({
      log: silentLogger,
      create: () =>
        new Promise<BetaMessage>((resolve) => {
          resolveAi = resolve;
        }),
    });
    const world = await createWorld({ explainer });
    const id = stealAt(world, '2026-12-05T03:12');
    await world.service.tick();
    const { record } = alertFor(world, id);

    // User cancels immediately while the AI call is still in flight.
    await world.service.handleCallback(world.notifier.press(record.message!.messageId, '🛑 Cancel'));
    await world.service.tick();

    // Now the stale AI summary ("press Cancel now!") finishes.
    resolveAi({
      content: [{ type: 'text', text: 'Press Cancel now before it executes!', citations: null }],
      stop_reason: 'end_turn',
    } as unknown as BetaMessage);
    await world.service.settle();

    assert.doesNotMatch(world.notifier.get(record.message!.messageId).html, /Press Cancel now before it executes/);
  });
});
