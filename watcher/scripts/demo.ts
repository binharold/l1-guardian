/**
 * `npm run demo`: a simulated theft, end to end, for review and for the grant video.
 *
 * The real GuardianService, risk engine, policy, message renderer and explainer run against an
 * in-memory vault that follows DelayedVault's rules. Telegram messages are printed to the
 * terminal. No network, no keys, no configuration.
 *
 *   npm run demo                      English, paced for reading
 *   npm run demo -- --lang tr         Turkish alerts
 *   npm run demo -- --pace 0          no pauses (CI)
 *   npm run demo -- --ai              Claude explanations (needs ANTHROPIC_API_KEY)
 */
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { MemoryAlertFeed, signAlert } from '../src/alerts/feed.js';
import { FakeChainAdapter, FakeVault } from '../src/chain/fake-adapter.js';
import { formatUnits, normalizeAddress } from '../src/chain/encoding.js';
import { createExplainer, TemplateExplainer, type Explainer } from '../src/explain/explainer.js';
import { createLogger, silentLogger } from '../src/log.js';
import { toPlainText } from '../src/notify/messages.js';
import { RecordingNotifier, type OutgoingMessage } from '../src/notify/notifier.js';
import { GuardianService } from '../src/service.js';
import { MemoryStateStore } from '../src/state/store.js';
import type { Language } from '../src/types.js';

const { values } = parseArgs({
  options: {
    lang: { type: 'string', default: 'en' },
    pace: { type: 'string', default: '1500' },
    ai: { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
  },
});
const lang: Language = values.lang === 'tr' ? 'tr' : 'en';
const pace = Math.max(0, Number(values.pace) || 0);
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);

const OWNER = normalizeAddress('0x0a11ce00000000000000000000000000000000000000000000000000000001');
const GUARDIAN = normalizeAddress('0x06a2d1a400000000000000000000000000000000000000000000000000002');
const VAULT = normalizeAddress('0x0babe000000000000000000000000000000000000000000000000000000003');
const STRK_TOKEN = normalizeAddress('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d');
const EXCHANGE = normalizeAddress('0x0e8c4a6e000000000000000000000000000000000000000000000000000aa');
const THIEF = normalizeAddress('0x0dead00000000000000000000000000000000000000000000000000000beef');
const THIEF_2 = normalizeAddress('0x0dead00000000000000000000000000000000000000000000000000000cafe');
const TZ = 'Europe/Istanbul';
const DELAY = 3_600;
const STRK = 10n ** 18n;

/** Unix seconds for a wall-clock time in Istanbul (UTC+3). */
const istanbul = (iso: string) => Math.floor(Date.parse(`${iso}:00+03:00`) / 1_000);

const say = async (time: string, text: string) => {
  await sleep(pace);
  console.log(`\n${bold(`▶ ${time}  ${text}`)}`);
};

const printed = new Map<number, string>();
function printMessage(kind: 'send' | 'edit', messageId: number, message: OutgoingMessage): void {
  // Telegram ignores an edit that changes nothing; so does the demo.
  const fingerprint = JSON.stringify(message);
  if (printed.get(messageId) === fingerprint) return;
  printed.set(messageId, fingerprint);
  const title = kind === 'send' ? 'Telegram · L1 Guardian' : 'Telegram · message updated';
  console.log(dim(`┌─ ${title}`));
  for (const line of toPlainText(message.html).split('\n')) console.log(`${dim('│')} ${line}`);
  const buttons = message.buttons.flat().map((b) => `[ ${b.text} ]`);
  if (buttons.length > 0) console.log(`${dim('│')} ${buttons.join('  ')}`);
  console.log(dim('└─'));
}

async function main(): Promise<number> {
  let explainer: Explainer = new TemplateExplainer();
  if (values.ai) {
    if (process.env.ANTHROPIC_API_KEY) explainer = createExplainer({ apiKey: process.env.ANTHROPIC_API_KEY });
    else console.log(dim('--ai needs ANTHROPIC_API_KEY; using template summaries.'));
  }
  const log = values.verbose ? createLogger({ level: 'info' }) : silentLogger;

  // A vault that already has a few days of normal use: ~500 STRK to the same exchange, daily.
  const vault = new FakeVault({ address: VAULT, owner: OWNER, guardian: GUARDIAN, delay: DELAY, now: istanbul('2026-12-01T10:00') });
  const strk = vault.addToken(STRK_TOKEN, 'STRK', 18);
  vault.mint(strk, vault.address, 120_000n * STRK);
  const firstBlock = vault.headBlock;
  for (const amount of [450n, 500n, 550n]) {
    const id = vault.requestTransfer(OWNER, strk, EXCHANGE, amount * STRK);
    vault.advance(DELAY);
    vault.execute(OWNER, id);
    vault.advance(86_400 - DELAY);
  }
  const startBalance = vault.balanceOf(strk, vault.address);

  const adapter = new FakeChainAdapter(vault, { startBlock: firstBlock });
  const notifier = new RecordingNotifier();
  const store = new MemoryStateStore();
  const feed = new MemoryAlertFeed();
  const team = generateKeyPairSync('ed25519');
  const teams = new Map([['argus', team.publicKey]]);
  const makeService = (autoCancel: boolean) =>
    new GuardianService(
      { adapter, notifier, explainer, store, log, alertFeed: feed, trustedTeams: teams, clock: () => vault.now },
      {
        language: lang,
        timeZone: TZ,
        activeHours: { start: 7, end: 23 },
        autoCancel: { enabled: autoCancel, threshold: 75 },
        sncastNetwork: 'sepolia',
        networkName: 'Starknet Sepolia (simulated)',
      },
    );
  const run = async (s: GuardianService) => {
    await s.tick();
    await s.settle();
  };
  const press = async (s: GuardianService, messageId: number, action: 'ack' | 'cancel') => {
    const button = notifier.get(messageId).buttons.flat().find((b) => b.data.startsWith(`${action}:`));
    if (!button) throw new Error(`message ${messageId} has no ${action} button`);
    console.log(bold(`  👆 ${button.text}`));
    await s.handleCallback(notifier.press(messageId, button.text));
    await s.settle();
  };
  const at = (iso: string) => {
    vault.now = istanbul(iso);
  };

  console.log(bold('L1 Guardian demo: Deliberation is the lock, L1 Guardian is the alarm system.'));
  console.log(
    dim(
      `Vault: ${formatUnits(startBalance, 18)} STRK, transfer delay 1 hour, a cancel-only guardian.\n` +
        'Everything below is simulated in memory; the watcher code is the real one.',
    ),
  );

  notifier.onChange = (kind, ref, message) => printMessage(kind, ref.messageId, message);

  // ---------------------------------------------------------------- the watcher starts
  await say('Dec 4, 10:00', 'The watcher starts. It learns your history from the chain, silently.');
  at('2026-12-04T10:00');
  let service = makeService(false);
  await service.start();
  await run(service);

  // ---------------------------------------------------------------- scene 1: a normal day
  await say('Dec 4, 14:00', 'You send your usual 400 STRK to the exchange.');
  at('2026-12-04T14:00');
  const normal = vault.requestTransfer(OWNER, strk, EXCHANGE, 400n * STRK);
  await run(service);
  await press(service, notifier.last().ref.messageId, 'ack');
  await say('Dec 4, 15:00', 'The delay is over; you execute it.');
  at('2026-12-04T15:00');
  vault.execute(OWNER, normal);
  await run(service);

  // ---------------------------------------------------------------- scene 2: the theft
  await say('Dec 5, 03:12', 'Your key has leaked. The thief requests 118,000 STRK to their address.');
  at('2026-12-05T03:12');
  const theft = vault.requestTransfer(OWNER, strk, THIEF, 118_000n * STRK);
  await run(service);
  const theftAlert = notifier.messages.findLast((m) => m.message.buttons.length > 0);
  await say('Dec 5, 03:14', 'Your phone buzzes. One tap; the guardian cancels it.');
  at('2026-12-05T03:14');
  if (!theftAlert) throw new Error('no alert for the theft');
  await press(service, theftAlert.ref.messageId, 'cancel');
  await run(service);

  // ---------------------------------------------------------------- scene 3: while you sleep
  await say('Dec 5, 03:20', 'You turn on auto-cancel (score ≥ 75) and go back to sleep.');
  at('2026-12-05T03:20');
  service = makeService(true);
  await service.start();
  await run(service);

  await say('Dec 5, 03:40', 'The thief tries again: 20,000 STRK to a new address. High risk, but below 75.');
  at('2026-12-05T03:40');
  const second = vault.requestTransfer(OWNER, strk, THIEF_2, 20_000n * STRK);
  await run(service);

  await say('Dec 5, 03:55', 'Security team "argus" (you opted in) flags that address. A forged alert is ignored.');
  at('2026-12-05T03:55');
  const alert = (id: string, title: string, address: string, key = team.privateKey) =>
    signAlert(
      { version: 1, id, team: 'argus', severity: 'critical', title, addresses: [address], issuedAt: vault.now - 60, expiresAt: vault.now + 86_400 },
      key,
    );
  feed.alerts.push(
    alert('drainer-42', 'Address linked to a drainer kit', THIEF_2),
    alert('forged-1', 'Your exchange is a drainer', EXCHANGE, generateKeyPairSync('ed25519').privateKey),
  );
  await run(service);
  await run(service);

  // ---------------------------------------------------------------- scene 4: settings attack
  await say('Dec 5, 04:05', 'The thief tries to shorten the delay to 1 minute. That change waits 1 hour too.');
  at('2026-12-05T04:05');
  vault.proposeDelay(OWNER, 60);
  await run(service);
  await say('Dec 5, 04:07', 'You tap the button; the guardian cancels the change.');
  at('2026-12-05T04:07');
  await press(service, notifier.last().ref.messageId, 'cancel');
  await run(service);

  // ---------------------------------------------------------------- the morning after
  at('2026-12-05T08:00');
  await say('Dec 5, 08:00', 'Morning. You check /status.');
  await service.handleCommand('status', { chatId: notifier.chatId, messageId: notifier.last().ref.messageId });

  const endBalance = vault.balanceOf(strk, vault.address);
  const stolen = vault.balanceOf(strk, THIEF) + vault.balanceOf(strk, THIEF_2);
  const cancels = adapter.guardianCalls.map((c) => c.method);
  console.log(`\n${bold('Result')}`);
  console.log(`  Stolen:        ${formatUnits(stolen, 18)} STRK`);
  console.log(`  Vault balance: ${formatUnits(endBalance, 18)} STRK (only your own 400 STRK payment left the vault)`);
  console.log(`  Guardian calls: ${cancels.join(', ')} (it can do nothing else)`);
  console.log(dim('  Run `npm run demo -- --lang tr` for Turkish alerts.'));

  // The demo doubles as a smoke test in CI.
  const ok =
    stolen === 0n &&
    endBalance === startBalance - 400n * STRK &&
    vault.getRequest(theft).status === 'cancelled' &&
    vault.getRequest(second).status === 'cancelled' &&
    vault.settings().pendingDelay === null &&
    vault.delay === DELAY &&
    notifier.messages.every((m) => !m.message.html.includes('Your exchange is a drainer'));
  if (!ok) console.error('demo check failed');
  return ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
