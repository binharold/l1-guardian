import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  canonicalJson,
  FileAlertFeed,
  matchAlerts,
  parseTrustedTeams,
  publicKeyFromRaw,
  rawPublicKey,
  signAlert,
  verifyAlert,
  type SecurityAlertPayload,
} from '../src/alerts/feed.js';
import { STRK_ADDRESS, THIEF } from './helpers.js';

const NOW = 1_765_000_000;
const argus = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const teams = new Map([['argus', argus.publicKey]]);

function payload(overrides: Partial<SecurityAlertPayload> = {}): SecurityAlertPayload {
  return {
    version: 1,
    id: 'drainer-2026-12-03',
    team: 'argus',
    severity: 'critical',
    title: 'Drainer wallet',
    description: 'Receives funds from compromised accounts.',
    addresses: [THIEF.toUpperCase().replace('0X', '0x')],
    issuedAt: NOW - 60,
    expiresAt: NOW + 86_400,
    ...overrides,
  };
}

describe('security alerts (Vigilance)', () => {
  it('verifies a correctly signed alert and normalizes its addresses', () => {
    const verdict = verifyAlert(signAlert(payload(), argus.privateKey), teams, NOW);
    assert.ok(verdict.ok);
    assert.deepEqual(verdict.alert.addresses, [THIEF]);
  });

  it('rejects a tampered payload', () => {
    const signed = signAlert(payload(), argus.privateKey);
    signed.payload.severity = 'low';
    assert.deepEqual(verifyAlert(signed, teams, NOW), { ok: false, reason: 'invalid signature' });
  });

  it("rejects an alert signed with another team's key", () => {
    const forged = signAlert(payload(), other.privateKey);
    assert.deepEqual(verifyAlert(forged, teams, NOW), { ok: false, reason: 'invalid signature' });
  });

  it('rejects teams the user did not opt in to', () => {
    const signed = signAlert(payload({ team: 'unknown-team' }), other.privateKey);
    assert.deepEqual(verifyAlert(signed, teams, NOW), { ok: false, reason: 'team not trusted' });
  });

  it('rejects expired and malformed alerts', () => {
    assert.deepEqual(verifyAlert(signAlert(payload({ expiresAt: NOW }), argus.privateKey), teams, NOW), {
      ok: false,
      reason: 'expired',
    });
    assert.equal(verifyAlert(null, teams, NOW).ok, false);
    assert.equal(verifyAlert({ payload: payload(), signature: 42 }, teams, NOW).ok, false);
    assert.equal(verifyAlert(signAlert(payload({ title: 'x'.repeat(141) }), argus.privateKey), teams, NOW).ok, false);
    assert.equal(verifyAlert(signAlert(payload({ addresses: ['not-an-address'] }), argus.privateKey), teams, NOW).ok, false);
    assert.equal(verifyAlert(signAlert(payload({ id: '../../etc' }), argus.privateKey), teams, NOW).ok, false);
  });

  it('signs canonical JSON, independent of key order', () => {
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
    const signed = signAlert(payload(), argus.privateKey);
    const reordered = { signature: signed.signature, payload: Object.fromEntries(Object.entries(signed.payload).reverse()) };
    assert.ok(verifyAlert(reordered, teams, NOW).ok);
  });

  it('matches recipients and tokens, most severe first', () => {
    const a = verifyAlert(signAlert(payload({ severity: 'medium', tokens: [STRK_ADDRESS], addresses: [] }), argus.privateKey), teams, NOW);
    const b = verifyAlert(signAlert(payload({ id: 'b', severity: 'critical' }), argus.privateKey), teams, NOW);
    assert.ok(a.ok && b.ok);
    const hits = matchAlerts([a.alert, b.alert], { token: STRK_ADDRESS, to: THIEF }, NOW);
    assert.deepEqual(
      hits.map((h) => [h.alertId, h.field, h.severity]),
      [
        ['b', 'recipient', 'critical'],
        ['drainer-2026-12-03', 'token', 'medium'],
      ],
    );
    assert.deepEqual(matchAlerts([b.alert], { token: STRK_ADDRESS, to: THIEF }, NOW + 86_400), []);
  });

  it('parses trusted team keys in base64 and hex', () => {
    const base64 = rawPublicKey(argus.publicKey);
    const hex = Buffer.from(base64, 'base64').toString('hex');
    const parsed = parseTrustedTeams(`argus=${base64}, sentinel=${hex}`);
    assert.deepEqual([...parsed.keys()], ['argus', 'sentinel']);
    assert.equal(rawPublicKey(publicKeyFromRaw(hex)), base64);
    assert.equal(parseTrustedTeams('').size, 0);
    assert.throws(() => parseTrustedTeams('Bad Team=abc'));
    assert.throws(() => parseTrustedTeams('argus=c2hvcnQ='));
    assert.throws(() => parseTrustedTeams(`argus=${base64},argus=${hex}`), /duplicate/);
    assert.throws(() => parseTrustedTeams(`argus=${base64.slice(0, 10)}!@#${base64.slice(13)}`));
  });

  it('reads a feed file and treats a missing file as empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'l1g-feed-'));
    assert.deepEqual(await new FileAlertFeed(join(dir, 'missing.json')).load(), []);
    const path = join(dir, 'alerts.json');
    await writeFile(path, JSON.stringify([signAlert(payload(), argus.privateKey)]));
    assert.equal((await new FileAlertFeed(path).load()).length, 1);
    await writeFile(path, '{"not":"an array"}');
    await assert.rejects(new FileAlertFeed(path).load());
  });
});
