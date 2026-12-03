import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assessTransfer,
  DEFAULT_RISK_CONFIG,
  isActiveHour,
  levelForScore,
  localHour,
  medianOf,
  type RiskInput,
} from '../src/risk/engine.js';
import { EXCHANGE, istanbul, STRK, STRK_ADDRESS, THIEF, TZ } from './helpers.js';

type Overrides = Partial<Omit<RiskInput, 'transfer'>> & { transfer?: Partial<RiskInput['transfer']> };

function input(overrides: Overrides = {}): RiskInput {
  const { transfer, ...rest } = overrides;
  return {
    transfer: {
      id: 1n,
      token: STRK_ADDRESS,
      to: EXCHANGE,
      amount: 500n * STRK,
      requestedAt: istanbul('2026-12-02T14:00'),
      ...transfer,
    },
    vaultBalance: 100_000n * STRK,
    history: {
      knownRecipients: new Set([EXCHANGE]),
      pastAmounts: [450n * STRK, 500n * STRK, 550n * STRK],
      recentRequestTimes: [],
      settingsChanges: [],
    },
    alertHits: [],
    timeZone: TZ,
    activeHours: { start: 7, end: 23 },
    ...rest,
  };
}

const codes = (i: RiskInput) => assessTransfer(i).reasons.map((r) => r.code);

describe('risk engine', () => {
  it('scores a routine transfer as low with no reasons', () => {
    const result = assessTransfer(input());
    assert.equal(result.score, 0);
    assert.equal(result.level, 'low');
    assert.deepEqual(result.reasons, []);
  });

  it('flags a recipient that never received an executed transfer', () => {
    const result = assessTransfer(input({ transfer: { to: THIEF } }));
    assert.deepEqual(result.reasons, [{ code: 'NEW_RECIPIENT', points: 25 }]);
    assert.equal(result.level, 'medium');
  });

  it('flags amount spikes only with enough history', () => {
    assert.deepEqual(codes(input({ transfer: { amount: 1_600n * STRK } })), ['AMOUNT_SPIKE']);
    const spike = assessTransfer(input({ transfer: { amount: 1_600n * STRK } })).reasons[0];
    assert.equal(spike?.points, 20);
    assert.equal(spike?.code === 'AMOUNT_SPIKE' && spike.ratio, 3.2);

    const extreme = assessTransfer(input({ transfer: { amount: 6_000n * STRK } })).reasons[0];
    assert.equal(extreme?.points, 30);

    const noHistory = input({ transfer: { amount: 6_000n * STRK } });
    noHistory.history = { ...noHistory.history, pastAmounts: [500n * STRK, 500n * STRK] };
    assert.deepEqual(codes(noHistory), []);
  });

  it('flags transfers that take a large share of the vault balance', () => {
    const large = assessTransfer(input({ transfer: { amount: 600n * STRK }, vaultBalance: 1_000n * STRK }));
    assert.deepEqual(large.reasons, [{ code: 'BALANCE_SHARE', points: 20, percent: 60 }]);
    const all = assessTransfer(input({ transfer: { amount: 900n * STRK }, vaultBalance: 1_000n * STRK }));
    assert.equal(all.reasons.find((r) => r.code === 'BALANCE_SHARE')?.points, 30);
    assert.deepEqual(codes(input({ transfer: { amount: 950n * STRK }, vaultBalance: null })), []);
  });

  it('catches split-transfer drains via cumulative pending balance share', () => {
    // One 34% transfer alone is below the 35% threshold...
    const single = assessTransfer(input({ transfer: { amount: 340n * STRK }, vaultBalance: 1_000n * STRK }));
    assert.equal(single.reasons.find((r) => r.code === 'BALANCE_SHARE'), undefined);

    // ...but a second 34% transfer while the first is still pending totals 68% of the vault.
    const split = assessTransfer(
      input({
        transfer: { amount: 340n * STRK },
        vaultBalance: 1_000n * STRK,
        pendingSameTokenAmount: 340n * STRK,
      }),
    );
    assert.deepEqual(split.reasons, [{ code: 'BALANCE_SHARE', points: 20, percent: 68, cumulative: true }]);

    // Three 30% pending transfers hit 90% -> top tier (+30).
    const splitAll = assessTransfer(
      input({
        transfer: { amount: 300n * STRK },
        vaultBalance: 1_000n * STRK,
        pendingSameTokenAmount: 600n * STRK,
      }),
    );
    assert.deepEqual(splitAll.reasons, [{ code: 'BALANCE_SHARE', points: 30, percent: 90, cumulative: true }]);

    // When a single transfer already hits the top tier (90%), it reports its own share directly.
    const alreadyTop = assessTransfer(
      input({
        transfer: { amount: 900n * STRK },
        vaultBalance: 1_000n * STRK,
        pendingSameTokenAmount: 100n * STRK,
      }),
    );
    assert.deepEqual(alreadyTop.reasons, [{ code: 'BALANCE_SHARE', points: 30, percent: 90 }]);
  });

  it('blocks daytime 49% cold-start drain on a brand-new vault with zero transfer history', () => {
    const fresh = input({
      transfer: { to: THIEF, amount: 49_000n * STRK, requestedAt: istanbul('2026-12-02T14:00') },
      vaultBalance: 100_000n * STRK,
      history: {
        knownRecipients: new Set(),
        pastAmounts: [],
        recentRequestTimes: [],
        settingsChanges: [],
      },
    });
    const res = assessTransfer(fresh);
    assert.equal(res.score, 75);
    assert.equal(res.level, 'critical');
    assert.deepEqual(
      res.reasons.map((r) => [r.code, r.points]),
      [
        ['COLD_START_LARGE', 30],
        ['NEW_RECIPIENT', 25],
        ['BALANCE_SHARE', 20],
      ],
    );
  });

  it('blocks 1-STRK dust-probe recipient warming via RECIPIENT_AMOUNT_JUMP', () => {
    const warmed = input({
      transfer: { to: THIEF, amount: 49_000n * STRK, requestedAt: istanbul('2026-12-02T14:00') },
      vaultBalance: 100_000n * STRK,
      history: {
        knownRecipients: new Set([EXCHANGE, THIEF]),
        recipientMaxAmounts: new Map([
          [EXCHANGE, 500n * STRK],
          [THIEF, 1n * STRK],
        ]),
        pastAmounts: [450n * STRK, 500n * STRK, 550n * STRK, 1n * STRK],
        recentRequestTimes: [],
        settingsChanges: [],
      },
    });
    const res = assessTransfer(warmed);
    assert.equal(res.score, 75);
    assert.equal(res.level, 'critical');
    assert.ok(res.reasons.some((r) => r.code === 'RECIPIENT_AMOUNT_JUMP' && r.points === 25));
  });

  it('catches multi-wave slow drains via rolling 24h executed outflow', () => {
    // Vault started at 100k; 34k was executed 2h ago (balance now 66k); attacker now tries 34k more.
    // Effective starting balance = 66k + 34k = 100k; 24h outflow = 68k = 68% -> BALANCE_SHARE (+20) window24h.
    const secondWave = input({
      transfer: { to: EXCHANGE, amount: 34_000n * STRK, requestedAt: istanbul('2026-12-02T15:00') },
      vaultBalance: 66_000n * STRK,
      history: {
        knownRecipients: new Set([EXCHANGE]),
        pastAmounts: [30_000n * STRK, 30_000n * STRK, 34_000n * STRK],
        recentExecutedSameTokenAmount: 34_000n * STRK,
        recentRequestTimes: [],
        settingsChanges: [],
      },
    });
    const share = assessTransfer(secondWave).reasons.find((r) => r.code === 'BALANCE_SHARE');
    assert.deepEqual(share, { code: 'BALANCE_SHARE', points: 20, percent: 68, cumulative: true, window24h: true });
  });

  it('uses the user time zone for the unusual-hour signal', () => {
    // 03:12 in Istanbul is 00:12 UTC.
    const night = istanbul('2026-12-03T03:12');
    assert.equal(localHour(night, TZ), 3);
    assert.equal(localHour(night, 'UTC'), 0);
    assert.deepEqual(assessTransfer(input({ transfer: { requestedAt: night } })).reasons, [
      { code: 'UNUSUAL_HOUR', points: 10, hour: 3, timeZone: TZ },
    ]);
    assert.ok(isActiveHour(23, { start: 22, end: 6 }));
    assert.ok(isActiveHour(5, { start: 22, end: 6 }));
    assert.ok(!isActiveHour(12, { start: 22, end: 6 }));
    assert.ok(isActiveHour(4, { start: 0, end: 0 }), 'start == end disables the signal');
  });

  it('counts the current request towards velocity', () => {
    const at = istanbul('2026-12-02T14:00');
    const twoEarlier = input({ transfer: { requestedAt: at } });
    twoEarlier.history = { ...twoEarlier.history, recentRequestTimes: [at - 600, at - 1_200] };
    assert.deepEqual(assessTransfer(twoEarlier).reasons, [{ code: 'VELOCITY', points: 15, count: 3, windowMinutes: 60 }]);
    const old = input({ transfer: { requestedAt: at } });
    old.history = { ...old.history, recentRequestTimes: [at - 7_200, at - 600] };
    assert.deepEqual(codes(old), []);
  });

  it('adds security-team hits for recipient and token', () => {
    const result = assessTransfer(
      input({
        alertHits: [
          { team: 'argus', alertId: 'a-1', severity: 'critical', field: 'recipient' },
          { team: 'argus', alertId: 'a-2', severity: 'medium', field: 'token' },
        ],
      }),
    );
    assert.deepEqual(
      result.reasons.map((r) => [r.code, r.points]),
      [
        ['FLAGGED_RECIPIENT', 60],
        ['FLAGGED_TOKEN', 20],
      ],
    );
  });

  it('counts only the most alarming recent settings change', () => {
    const at = istanbul('2026-12-02T14:00');
    const recent = input({ transfer: { requestedAt: at } });
    recent.history = {
      ...recent.history,
      settingsChanges: [
        { kind: 'delay', at: at - 3_600 },
        { kind: 'guardian', at: at - 7_200 },
        { kind: 'escape', at: at - 80 * 3_600 },
      ],
    };
    assert.deepEqual(assessTransfer(recent).reasons, [
      { code: 'RECENT_SETTINGS_CHANGE', points: 30, change: 'guardian', hoursAgo: 2 },
    ]);
  });

  it('caps the score at 100, sorts reasons and is deterministic', () => {
    const theft = input({
      transfer: { to: THIEF, amount: 99_000n * STRK, requestedAt: istanbul('2026-12-03T03:12') },
      alertHits: [{ team: 'argus', alertId: 'drainer-1', severity: 'critical', field: 'recipient' }],
    });
    const first = assessTransfer(theft);
    assert.equal(first.score, 100);
    assert.equal(first.level, 'critical');
    const points = first.reasons.map((r) => r.points);
    assert.deepEqual(points, [...points].sort((a, b) => b - a));
    assert.deepEqual(assessTransfer(theft), first);
  });

  it('maps scores to levels', () => {
    assert.deepEqual([0, 24, 25, 49, 50, 74, 75, 100].map(levelForScore), [
      'low',
      'low',
      'medium',
      'medium',
      'high',
      'high',
      'critical',
      'critical',
    ]);
  });

  it('computes medians of big integers', () => {
    assert.equal(medianOf([5n, 1n, 3n]), 3n);
    assert.equal(medianOf([4n, 1n, 3n, 2n]), 2n);
    assert.throws(() => medianOf([]));
  });

  it('keeps every default weight within 0..100', () => {
    const { settingsChange, ...rest } = DEFAULT_RISK_CONFIG.points;
    for (const value of [...Object.values(rest), ...Object.values(settingsChange)]) {
      assert.ok(value > 0 && value <= 100);
    }
  });
});
