import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ConfigError, DEFAULT_RISK_THRESHOLD, describeConfig, loadConfig, secretsOf } from '../src/config.js';
import { createLogger, errorMessage, redact } from '../src/log.js';
import { decideAutoCancel } from '../src/policy/auto-cancel.js';
import { markProcessed, recordExecution, toRiskHistory } from '../src/state/history.js';
import { emptyState, JsonStateStore, StateError } from '../src/state/store.js';
import { EXCHANGE, GUARDIAN, STRK, STRK_ADDRESS, VAULT_ADDRESS } from './helpers.js';

describe('state store', () => {
  it('starts empty, round-trips and writes owner-only files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'l1g-state-'));
    const store = new JsonStateStore(join(dir, 'nested', 'state.json'));
    const state = await store.load(VAULT_ADDRESS);
    assert.deepEqual(state, emptyState(VAULT_ADDRESS));

    state.cursor = { lastBlock: 42 };
    recordExecution(state.history, STRK_ADDRESS, EXCHANGE, 500n * STRK);
    await store.save(state);
    assert.deepEqual(await store.load(VAULT_ADDRESS), state);
    if (process.platform !== 'win32') {
      assert.equal((await stat(store.path)).mode & 0o777, 0o600);
    }
  });

  it('serializes concurrent saves', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'l1g-state-'));
    const store = new JsonStateStore(join(dir, 'state.json'));
    const saves = [1, 2, 3, 4, 5].map((n) => store.save({ ...emptyState(VAULT_ADDRESS), telegramOffset: n }));
    await Promise.all(saves);
    assert.equal(JSON.parse(await readFile(store.path, 'utf8')).telegramOffset, 5);
  });

  it('refuses corrupted files and files of another vault', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'l1g-state-'));
    const path = join(dir, 'state.json');
    await writeFile(path, '{ not json');
    await assert.rejects(new JsonStateStore(path).load(VAULT_ADDRESS), StateError);
    await writeFile(path, JSON.stringify(emptyState(GUARDIAN)));
    await assert.rejects(new JsonStateStore(path).load(VAULT_ADDRESS), /belongs to vault/);
    await writeFile(path, JSON.stringify({ version: 1, vault: VAULT_ADDRESS }));
    await assert.rejects(new JsonStateStore(path).load(VAULT_ADDRESS), /missing fields/);
    await writeFile(
      path,
      JSON.stringify({ ...emptyState(VAULT_ADDRESS), history: { ...emptyState(VAULT_ADDRESS).history, pastAmounts: null } }),
    );
    await assert.rejects(new JsonStateStore(path).load(VAULT_ADDRESS), /missing fields/);
    await writeFile(path, JSON.stringify({ ...emptyState(VAULT_ADDRESS), alerts: [] }));
    await assert.rejects(new JsonStateStore(path).load(VAULT_ADDRESS), /missing fields/);
    await writeFile(path, JSON.stringify({ ...emptyState(VAULT_ADDRESS), cursor: { lastBlock: -1 } }));
    await assert.rejects(new JsonStateStore(path).load(VAULT_ADDRESS), /missing fields/);
  });

  it('learns recipients only from executions and bounds its lists', () => {
    const state = emptyState(VAULT_ADDRESS);
    recordExecution(state.history, STRK_ADDRESS, EXCHANGE, 1n);
    recordExecution(state.history, STRK_ADDRESS, EXCHANGE, 2n);
    assert.deepEqual(state.history.knownRecipients, [EXCHANGE]);
    assert.deepEqual(toRiskHistory(state.history, STRK_ADDRESS).pastAmounts, [1n, 2n]);
    for (let i = 0; i < 5_100; i += 1) markProcessed(state.processedEvents, `k${i}`);
    assert.equal(state.processedEvents.length, 5_000);
    assert.equal(state.processedEvents[0], 'k100');
  });
});

describe('config', () => {
  const base = {
    STARKNET_RPC_URL: 'https://starknet-sepolia.example/rpc/v0_10/SECRET-API-KEY-123',
    VAULT_ADDRESS: '0xbabe',
    TELEGRAM_BOT_TOKEN: '123456:AAAA-bbbbCCCCddddEEEEffffGGGGhhhh',
    TELEGRAM_CHAT_ID: '424242',
  };

  it('applies safe defaults', () => {
    const config = loadConfig(base);
    assert.equal(config.autoCancel.enabled, false);
    assert.equal(config.autoCancel.threshold, DEFAULT_RISK_THRESHOLD);
    assert.equal(config.guardian, undefined);
    assert.equal(config.anthropicApiKey, undefined);
    assert.equal(config.anthropicModel, undefined);
    assert.equal(config.timeZone, 'UTC');
    assert.equal(config.language, 'tr');
    assert.deepEqual(config.activeHours, { start: 7, end: 23 });
    assert.equal(config.sncastNetwork, 'sepolia');
    assert.equal(config.vaultAddress, `0x${'0'.repeat(60)}babe`);
  });

  it('names the missing variable', () => {
    assert.throws(() => loadConfig({ ...base, VAULT_ADDRESS: '' }), /VAULT_ADDRESS is required/);
    assert.throws(() => loadConfig({ ...base, TELEGRAM_CHAT_ID: '@me' }), ConfigError);
    assert.throws(() => loadConfig({ ...base, STARKNET_RPC_URL: 'ftp://x' }), ConfigError);
    assert.throws(() => loadConfig({ ...base, STARKNET_RPC_URL: 'https://:bad-url' }), ConfigError);
  });

  it('refuses auto-cancel without a guardian key', () => {
    assert.throws(() => loadConfig({ ...base, AUTO_CANCEL: 'true' }), /AUTO_CANCEL=true needs a guardian key/);
    const config = loadConfig({
      ...base,
      AUTO_CANCEL: 'true',
      RISK_THRESHOLD: '60',
      GUARDIAN_ADDRESS: '0x6a2d1a4',
      GUARDIAN_PRIVATE_KEY: '0x1234abcd',
    });
    assert.deepEqual(config.autoCancel, { enabled: true, threshold: 60 });
  });

  it('validates guardian keys, time zones, hours and optional model', () => {
    assert.throws(() => loadConfig({ ...base, GUARDIAN_PRIVATE_KEY: '0x1' }), /GUARDIAN_ADDRESS is not/);
    assert.throws(() => loadConfig({ ...base, GUARDIAN_ADDRESS: '0x0', GUARDIAN_PRIVATE_KEY: '0x1234' }), /must not be zero/);
    assert.throws(() => loadConfig({ ...base, GUARDIAN_ADDRESS: '0x1', GUARDIAN_PRIVATE_KEY: '0x0' }), /must not be zero/);
    assert.throws(() => loadConfig({ ...base, GUARDIAN_ADDRESS: '0x1', GUARDIAN_PRIVATE_KEY: 'seed words here' }), ConfigError);
    assert.throws(() => loadConfig({ ...base, USER_TZ: 'Mars/Olympus' }), /IANA/);
    assert.throws(() => loadConfig({ ...base, ACTIVE_HOURS: '7am-11pm' }), /ACTIVE_HOURS/);
    assert.throws(() => loadConfig({ ...base, RISK_THRESHOLD: '0' }), /RISK_THRESHOLD/);
    assert.throws(() => loadConfig({ ...base, ANTHROPIC_MODEL: 'bad model!' }), /ANTHROPIC_MODEL/);
    assert.equal(loadConfig({ ...base, ANTHROPIC_MODEL: 'claude-opus-5-5' }).anthropicModel, 'claude-opus-5-5');
    assert.deepEqual(loadConfig({ ...base, ACTIVE_HOURS: '22-6' }).activeHours, { start: 22, end: 6 });
    assert.deepEqual(loadConfig({ ...base, ACTIVE_HOURS: '0-24' }).activeHours, { start: 0, end: 0 });
  });

  it('keeps secrets out of summaries and logs, including path/query/case/encoded variants', () => {
    const rpcWithQuery = 'https://user:basic-pass-99@starknet-sepolia.example/rpc/v0_10/SECRET-API-KEY-123?token=QUERY-SECRET-456';
    const config = loadConfig({
      ...base,
      STARKNET_RPC_URL: rpcWithQuery,
      GUARDIAN_ADDRESS: '0x6a2d1a4',
      GUARDIAN_PRIVATE_KEY: '0x001234ABCD5678',
      ANTHROPIC_API_KEY: 'sk-ant-test-key-000',
    });
    const summary = JSON.stringify(describeConfig(config));
    for (const secret of secretsOf(config)) assert.ok(!summary.includes(secret), 'summary leaks a secret');

    const lines: string[] = [];
    const log = createLogger({ secrets: secretsOf(config), sink: (line) => lines.push(line) });
    log.error('rpc failed', {
      error: `request to ${rpcWithQuery} failed on path /rpc/v0_10/SECRET-API-KEY-123?token=QUERY-SECRET-456 with pass basic-pass-99`,
    });
    log.info(
      `token ${base.TELEGRAM_BOT_TOKEN} encoded ${encodeURIComponent(base.TELEGRAM_BOT_TOKEN)} key 0x1234abcd5678 sk-ant-test-key-000`,
    );
    const output = lines.join('\n');
    assert.ok(!output.includes('SECRET-API-KEY-123'));
    assert.ok(!output.includes('QUERY-SECRET-456'));
    assert.ok(!output.includes('basic-pass-99'));
    assert.ok(!output.includes(base.TELEGRAM_BOT_TOKEN));
    assert.ok(!output.includes(encodeURIComponent(base.TELEGRAM_BOT_TOKEN)));
    assert.ok(!output.toLowerCase().includes('1234abcd5678'));
    assert.ok(!output.includes('sk-ant-test-key-000'));
    assert.ok(output.includes('https://starknet-sepolia.example/[redacted]'));
    assert.equal(redact('abc', ['abc']), 'abc', 'too-short values are not treated as secrets');
    assert.ok(!errorMessage(new Error(`boom ${base.TELEGRAM_BOT_TOKEN}`), secretsOf(config)).includes('AAAA'));
  });

  it('validates and redacts STARKNET_RPC_FALLBACK_URLS and HEARTBEAT_URL', () => {
    const cfg = loadConfig({
      ...base,
      STARKNET_RPC_FALLBACK_URLS: 'https://backup1.example/rpc/KEY-B1, https://backup2.example/rpc/KEY-B2',
      HEARTBEAT_URL: 'https://hc-ping.example/SECRET-PING-UUID',
      HEARTBEAT_INTERVAL_SEC: '120',
    });
    assert.equal(cfg.rpcFallbackUrls.length, 2);
    assert.equal(cfg.heartbeatIntervalSec, 120);
    const summary = JSON.stringify(describeConfig(cfg));
    assert.ok(!summary.includes('KEY-B1'));
    assert.ok(!summary.includes('SECRET-PING-UUID'));
    assert.ok(secretsOf(cfg).includes('https://hc-ping.example/SECRET-PING-UUID'));
    assert.throws(() => loadConfig({ ...base, HEARTBEAT_URL: 'ftp://bad.example' }), /HEARTBEAT_URL/);
    assert.throws(() => loadConfig({ ...base, STARKNET_RPC_FALLBACK_URLS: 'not-a-url' }), /STARKNET_RPC_FALLBACK_URLS/);
  });
});

describe('auto-cancel policy', () => {
  const assessment = (score: number, reasons: Parameters<typeof decideAutoCancel>[0]['reasons'] = []) => ({
    score,
    level: 'high' as const,
    reasons,
  });

  it('is off unless enabled, needs a guardian key and respects the threshold', () => {
    assert.equal(decideAutoCancel(assessment(100), { enabled: false, threshold: 75 }, true).why, 'disabled');
    assert.equal(decideAutoCancel(assessment(100), { enabled: true, threshold: 75 }, false).why, 'no-guardian-key');
    assert.equal(decideAutoCancel(assessment(74), { enabled: true, threshold: 75 }, true).why, 'below-threshold');
    const yes = decideAutoCancel(assessment(75), { enabled: true, threshold: 75 }, true);
    assert.deepEqual(yes, { cancel: true, why: 'score-at-or-above-threshold', score: 75, threshold: 75 });
  });

  it('skips auto-cancel on 1-wei dust spam to protect guardian gas, unless flagged by Vigilance', () => {
    const policy = { enabled: true, threshold: 75 };
    const dust = { amount: 1n, vaultBalance: 100_000n * 10n ** 18n };
    assert.equal(decideAutoCancel(assessment(80), policy, true, dust).why, 'dust-spam-guard');

    const flagged = assessment(85, [
      { code: 'FLAGGED_RECIPIENT', points: 60, team: 'argus', alertId: 'a-1', severity: 'critical' },
    ]);
    assert.equal(decideAutoCancel(flagged, policy, true, dust).cancel, true);
  });
});
