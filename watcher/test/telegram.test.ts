import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ZERO_ADDRESS } from '../src/chain/encoding.js';
import { silentLogger } from '../src/log.js';
import {
  escapeHtml,
  renderManualCancel,
  renderSecurityAlert,
  renderStatus,
  renderTransferAlert,
  toPlainText,
  type TransferAlertView,
} from '../src/notify/messages.js';
import { callbackData, parseCallbackData, type CallbackPress } from '../src/notify/notifier.js';
import {
  authorizeCallback,
  authorizeCommand,
  TelegramApiError,
  TelegramClient,
  TelegramNotifier,
  TelegramPoller,
} from '../src/notify/telegram.js';
import { buttonTexts, istanbul, STRK_ADDRESS, THIEF, TZ, VAULT_ADDRESS } from './helpers.js';

const CHAT = '424242';
const TOKEN = '123456:AAAA-bbbbCCCCddddEEEEffffGGGGhhhh';

const view: TransferAlertView = {
  kind: 'transfer',
  alertId: 'tx-7',
  requestId: '7',
  vault: VAULT_ADDRESS,
  token: STRK_ADDRESS,
  symbol: 'STRK',
  decimals: 18,
  amount: (119_000n * 10n ** 18n).toString(),
  to: THIEF,
  requestedAt: istanbul('2026-12-03T03:12'),
  executableAt: istanbul('2026-12-03T04:12'),
  score: 65,
  level: 'high',
  reasons: [
    { points: 30, text: "Moves 99.16% of the vault's STRK balance." },
    { points: 25, text: 'No transfer has ever been made to this recipient.' },
  ],
  summary: { source: 'template', text: 'This transfer looks suspicious. <b>Cancel</b> it.' },
  status: 'pending',
  acknowledged: false,
};
const ctx = { lang: 'en' as const, timeZone: TZ, now: istanbul('2026-12-03T03:13') };

describe('telegram message format', () => {
  it('renders facts, reasons and both buttons for a pending transfer', () => {
    const message = renderTransferAlert(view, ctx);
    const text = toPlainText(message.html);
    assert.match(text, /^🟠 Transfer #7 · high risk \(65\/100\)/);
    assert.match(text, /Amount: 119,000 STRK/);
    assert.ok(text.includes(`To: ${THIEF}`), 'the full recipient address is shown');
    assert.match(text, /Executable: 04:12 \(Europe\/Istanbul\) · in 59 min/);
    assert.match(text, /• \+30 Moves 99\.16% of the vault's STRK balance\./);
    assert.deepEqual(buttonTexts(message), ['✅ It was me', '🛑 Cancel']);
    assert.deepEqual(message.buttons.flat().map((b) => b.data), ['ack:tx-7', 'cancel:tx-7']);
  });

  it('uses the Turkish button labels', () => {
    const message = renderTransferAlert(view, { ...ctx, lang: 'tr' });
    assert.deepEqual(buttonTexts(message), ['✅ Bendim', '🛑 İptal et']);
    assert.match(toPlainText(message.html), /yüksek risk/);
  });

  it('escapes every dynamic value', () => {
    const message = renderTransferAlert(view, ctx);
    assert.ok(!message.html.includes('<b>Cancel</b>'));
    assert.ok(message.html.includes('&lt;b&gt;Cancel&lt;/b&gt;'));
    assert.equal(escapeHtml('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  });

  it('labels model text as an AI summary', () => {
    const html = renderTransferAlert({ ...view, summary: { source: 'ai', text: 'Looks like theft.' } }, ctx).html;
    assert.match(html, /🤖 AI summary/);
  });

  it('drops buttons once a transfer is final, keeps cancel after "it was me"', () => {
    assert.deepEqual(renderTransferAlert({ ...view, status: 'cancelled', cancelledBy: 'guardian' }, ctx).buttons, []);
    assert.deepEqual(renderTransferAlert({ ...view, status: 'executed' }, ctx).buttons, []);
    assert.deepEqual(buttonTexts(renderTransferAlert({ ...view, acknowledged: true }, ctx)), ['🛑 Cancel']);
    assert.match(toPlainText(renderTransferAlert({ ...view, status: 'cancelled', cancelledBy: 'guardian' }, ctx).html), /CANCELLED — by guardian/);
  });

  it('explains how to cancel from a wallet when the watcher has no key', () => {
    const message = renderManualCancel(
      {
        vault: VAULT_ADDRESS,
        call: 'cancel',
        requestId: '7',
        sncastNetwork: 'sepolia',
        cancelUrlTemplate: 'https://signer.example/cancel?vault={vault}&id={id}',
        why: 'no-guardian-key',
      },
      'en',
    );
    const text = toPlainText(message.html);
    assert.ok(
      text.includes(
        `sncast --account <account> invoke --network sepolia --contract-address ${VAULT_ADDRESS} --function cancel --arguments '7'`,
      ),
    );
    assert.ok(message.html.includes(`href="https://signer.example/cancel?vault=${VAULT_ADDRESS}&amp;id=7"`));
  });

  it('removes links and markup from forwarded security alerts', () => {
    const html = renderSecurityAlert(
      {
        team: 'argus',
        alertId: 'a-1',
        severity: 'critical',
        title: '<b>Drainer</b> see https://phish.example',
        description: 'Claim your refund at t.me/refund_bot',
        addressCount: 1,
        tokenCount: 0,
        expiresAt: ctx.now + 86_400,
        matches: ['7'],
      },
      ctx,
    ).html;
    assert.ok(!html.includes('https://'));
    assert.ok(!html.includes('t.me'));
    assert.ok(html.includes('&lt;b&gt;Drainer&lt;/b&gt;'));
    assert.match(toPlainText(html), /Matches your pending transfer: #7/);
  });
});

describe('callback data and authorization', () => {
  const query = (overrides: Record<string, unknown> = {}) => ({
    id: 'cb-1',
    from: { id: Number(CHAT), is_bot: false },
    message: { message_id: 10, chat: { id: Number(CHAT), type: 'private' } },
    data: 'cancel:tx-7',
    ...overrides,
  });

  it('round-trips callback payloads and rejects anything else', () => {
    assert.deepEqual(parseCallbackData(callbackData('cancel', 'tx-7')), { action: 'cancel', alertId: 'tx-7' });
    for (const bad of ['cancel:../x', 'drop:tx-1', 'cancel:', `ack:${'a'.repeat(41)}`, 'cancel:tx-1 ', 42, undefined]) {
      assert.equal(parseCallbackData(bad), null, String(bad));
    }
    assert.throws(() => callbackData('ack', 'has space'));
  });

  it('accepts a press from the registered private chat', () => {
    const verdict = authorizeCallback(query(), CHAT);
    assert.ok(verdict.ok);
    assert.deepEqual(verdict.press, {
      callbackId: 'cb-1',
      action: 'cancel',
      alertId: 'tx-7',
      message: { chatId: CHAT, messageId: 10 },
    });
  });

  it('rejects presses from other chats, other users, bots and with bad data', () => {
    const reason = (q: unknown) => {
      const verdict = authorizeCallback(q, CHAT);
      return verdict.ok ? 'ok' : verdict.reason;
    };
    assert.equal(reason(query({ message: { message_id: 10, chat: { id: 999, type: 'private' } } })), 'wrong-chat');
    assert.equal(reason(query({ from: { id: 31337 } })), 'wrong-user');
    assert.equal(reason(query({ from: { id: Number(CHAT), is_bot: true } })), 'from-bot');
    assert.equal(reason(query({ message: undefined })), 'no-message');
    assert.equal(reason(query({ data: 'cancel:tx-7;drop' })), 'bad-data');
    assert.equal(reason({ id: 1 }), 'malformed');
    assert.equal(reason(null), 'malformed');
  });

  it('accepts any member in a registered group chat', () => {
    const verdict = authorizeCallback(
      query({ from: { id: 5 }, message: { message_id: 3, chat: { id: -100123, type: 'supergroup' } } }),
      '-100123',
    );
    assert.ok(verdict.ok);
  });

  it('parses commands only from the registered chat', () => {
    const message = (text: string, chatId = Number(CHAT)) => ({
      message_id: 4,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId },
      text,
    });
    const ok = authorizeCommand(message('/status@l1_guardian_bot'), CHAT);
    assert.ok(ok.ok && ok.command === 'status');
    const history = authorizeCommand(message('/history'), CHAT);
    assert.ok(history.ok && history.command === 'history');
    const alerts = authorizeCommand(message('/alerts'), CHAT);
    assert.ok(alerts.ok && alerts.command === 'alerts');
    const start = authorizeCommand(message('/start'), CHAT);
    assert.ok(start.ok && start.command === 'help');
    assert.deepEqual(authorizeCommand(message('/status', 7), CHAT), { ok: false, reason: 'wrong-chat' });
    assert.deepEqual(authorizeCommand(message('hello'), CHAT), { ok: false, reason: 'not-a-command' });
  });
});

/** A fake Bot API: records requests and answers from a queue. */
function fakeBotApi(responses: Record<string, unknown[]> = {}) {
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split('/').pop() as string;
    requests.push({ method, url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const queue = responses[method];
    const next = queue && queue.length > 0 ? queue.shift() : { ok: true, result: method === 'sendMessage' ? { message_id: 99 } : true };
    return new Response(JSON.stringify(next), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { requests, client: new TelegramClient(TOKEN, { fetch: fetchImpl, apiBase: 'https://bot.test' }) };
}

describe('telegram client', () => {
  it('sends HTML messages with inline keyboards', async () => {
    const api = fakeBotApi();
    const notifier = new TelegramNotifier(api.client, CHAT);
    const ref = await notifier.send(renderTransferAlert(view, ctx));
    assert.deepEqual(ref, { chatId: CHAT, messageId: 99 });
    const request = api.requests[0];
    assert.equal(request?.method, 'sendMessage');
    assert.equal(request?.url, `https://bot.test/bot${TOKEN}/sendMessage`);
    assert.equal(request?.body.parse_mode, 'HTML');
    assert.equal(request?.body.chat_id, CHAT);
    assert.deepEqual(request?.body.reply_markup, {
      inline_keyboard: [
        [
          { text: '✅ It was me', callback_data: 'ack:tx-7' },
          { text: '🛑 Cancel', callback_data: 'cancel:tx-7' },
        ],
      ],
    });
  });

  it('removes buttons on edit and ignores "message is not modified"', async () => {
    const api = fakeBotApi({
      editMessageText: [
        { ok: true, result: true },
        { ok: false, error_code: 400, description: 'Bad Request: message is not modified' },
        { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' },
      ],
    });
    const notifier = new TelegramNotifier(api.client, CHAT);
    const final = renderTransferAlert({ ...view, status: 'cancelled', cancelledBy: 'guardian' }, ctx);
    await notifier.edit({ chatId: CHAT, messageId: 5 }, final);
    assert.deepEqual(api.requests[0]?.body.reply_markup, { inline_keyboard: [] });
    await notifier.edit({ chatId: CHAT, messageId: 5 }, final);
    await assert.rejects(notifier.edit({ chatId: CHAT, messageId: 5 }, final), TelegramApiError);
  });

  it('never puts the bot token in error messages', async () => {
    const failing = new TelegramClient(TOKEN, {
      fetch: (async () => {
        throw new TypeError(`fetch failed for https://api.telegram.org/bot${TOKEN}/sendMessage`);
      }) as typeof fetch,
    });
    await assert.rejects(failing.call('sendMessage', {}), (error: Error) => {
      assert.ok(!error.message.includes(TOKEN));
      return true;
    });
    assert.throws(() => new TelegramClient('not-a-token'));
  });
});

describe('telegram long polling', () => {
  it('dispatches authorized presses, rejects others and advances the offset', async () => {
    const press = (id: number, chatId: number, data: string) => ({
      update_id: id,
      callback_query: {
        id: `cb-${id}`,
        from: { id: chatId, is_bot: false },
        message: { message_id: 10, chat: { id: chatId, type: 'private' } },
        data,
      },
    });
    const api = fakeBotApi({
      getUpdates: [
        {
          ok: true,
          result: [
            press(100, 999, 'cancel:tx-7'),
            press(101, Number(CHAT), 'cancel:tx-7'),
            press(102, Number(CHAT), 'ack:tx-8'),
            { update_id: 103, message: { message_id: 4, chat: { id: Number(CHAT), type: 'private' }, from: { id: Number(CHAT) }, text: '/status' } },
          ],
        },
      ],
    });
    const received: CallbackPress[] = [];
    const commands: string[] = [];
    const offsets: number[] = [];
    let calls = 0;
    const poller = new TelegramPoller(
      api.client,
      CHAT,
      {
        onCallback: async (p) => {
          calls += 1;
          if (calls === 2) throw new Error('handler bug');
          received.push(p);
        },
        onCommand: async (command) => {
          commands.push(command);
        },
      },
      { log: silentLogger, offset: 100, onOffset: (o) => offsets.push(o), rejectedText: 'Not authorized.' },
    );
    assert.equal(await poller.pollOnce(0), 4);

    assert.deepEqual(received.map((p) => p.callbackId), ['cb-101']);
    assert.deepEqual(commands, ['status']);
    assert.deepEqual(offsets, [101, 102, 103, 104]);
    const getUpdates = api.requests.find((r) => r.method === 'getUpdates');
    assert.equal(getUpdates?.body.offset, 100);
    const rejected = api.requests.find((r) => r.method === 'answerCallbackQuery');
    assert.deepEqual(rejected?.body, { callback_query_id: 'cb-100', text: 'Not authorized.' });
  });

  it('aborts an in-flight long poll immediately on shutdown signal', async () => {
    let sawSignal: AbortSignal | undefined;
    const client = new TelegramClient(TOKEN, {
      fetch: ((_url, init) => {
        sawSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          sawSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }) as typeof fetch,
      apiBase: 'https://bot.test',
    });
    const poller = new TelegramPoller(
      client,
      CHAT,
      { onCallback: async () => {}, onCommand: async () => {} },
      { log: silentLogger, timeoutSeconds: 30 },
    );
    const controller = new AbortController();
    const running = poller.run(controller.signal);
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    await running;
    assert.equal(sawSignal?.aborted, true);
  });

  it('caps pending transfers in /status and labels zero-address guardian removal clearly', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...view, alertId: `tx-${i + 1}`, requestId: String(i + 1) }));
    const out = renderStatus(
      {
        vault: VAULT_ADDRESS,
        delay: 3_600,
        guardian: VAULT_ADDRESS,
        guardianActive: true,
        pendingDelay: null,
        pendingGuardian: { value: ZERO_ADDRESS, readyAt: ctx.now + 3_600 },
        guardianEscape: { value: ZERO_ADDRESS, readyAt: ctx.now + 86_400 },
        transfers: many,
        stale: false,
      },
      ctx,
    );
    const text = toPlainText(out.html);
    assert.match(text, /Guardian change → none \(remove guardian\)/);
    assert.match(text, /Guardian escape → none \(remove guardian\)/);
    assert.match(text, /…and 5 more pending transfer\(s\)\./);
    assert.ok(out.html.length < 4_096);
  });
});
