import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hash } from 'starknet';
import {
  decodeByteArray,
  decodeShortString,
  formatUnits,
  isAddress,
  normalizeAddress,
  shortAddress,
  toFelt,
  u256FromParts,
} from '../src/chain/encoding.js';
import { decodeTransferRequest, decodeVaultEvent, EventDecodeError, selectorOf } from '../src/chain/events.js';

const TX = '0xabc';

describe('event decoding', () => {
  it('uses the sn_keccak selector of the event name', () => {
    assert.equal(selectorOf('TransferRequested'), hash.getSelectorFromName('TransferRequested'));
    assert.equal(
      BigInt(selectorOf('TransferRequested')),
      0x3f909b287a50a4a64af94109d4c74359493284345e206dca35cb81b92b56b2fn,
    );
  });

  it('decodes TransferRequested, including the u256 high limb', () => {
    const event = decodeVaultEvent({
      keys: [selectorOf('TransferRequested'), '0x7'],
      data: ['0x4718', '0xbeef', '0x5', '0x1', '1765000000'],
      blockNumber: 12,
      txHash: TX,
      eventIndex: 2,
    });
    assert.deepEqual(event, {
      kind: 'TransferRequested',
      id: 7n,
      token: normalizeAddress('0x4718'),
      to: normalizeAddress('0xbeef'),
      amount: (1n << 128n) + 5n,
      executableAt: 1_765_000_000,
      meta: { blockNumber: 12, txHash: TX, key: `${TX}:2` },
    });
  });

  it('decodes settings events', () => {
    const proposed = decodeVaultEvent({
      keys: [selectorOf('GuardianChangeProposed')],
      data: ['0x0', '1765003600'],
      blockNumber: 1,
      txHash: TX,
      eventIndex: 0,
    });
    assert.equal(proposed?.kind, 'GuardianChangeProposed');
    const cancelled = decodeVaultEvent({
      keys: [selectorOf('TransferCancelled'), '0x2'],
      data: ['0x99'],
      blockNumber: 1,
      txHash: TX,
      eventIndex: 1,
    });
    assert.deepEqual(cancelled && cancelled.kind === 'TransferCancelled' && [cancelled.id, cancelled.by], [2n, normalizeAddress('0x99')]);
  });

  it('ignores unknown events and rejects malformed known ones', () => {
    const base = { blockNumber: 1, txHash: TX, eventIndex: 0 };
    assert.equal(decodeVaultEvent({ ...base, keys: [hash.getSelectorFromName('Transfer')], data: [] }), null);
    assert.equal(decodeVaultEvent({ ...base, keys: [], data: [] }), null);
    assert.throws(
      () => decodeVaultEvent({ ...base, keys: [selectorOf('TransferRequested'), '0x1'], data: ['0x1'] }),
      EventDecodeError,
    );
    assert.throws(() =>
      decodeVaultEvent({ ...base, keys: [selectorOf('TransferRequested'), '0x1'], data: ['0x1', '0x2', '0x3', '0x0', 'nope'] }),
    );
  });

  it('decodes get_request results', () => {
    const request = decodeTransferRequest(3n, ['0x47', '0xbe', '0x10', '0x0', '100', '3700', '0x2']);
    assert.equal(request.status, 'executed');
    assert.equal(request.amount, 16n);
    assert.throws(() => decodeTransferRequest(3n, ['0x1']), EventDecodeError);
    assert.throws(() => decodeTransferRequest(3n, ['0x47', '0xbe', '0x10', '0x0', '100', '3700', '0x9']), EventDecodeError);
  });
});

describe('felt encoding', () => {
  it('normalizes addresses for safe comparison', () => {
    assert.equal(normalizeAddress('0xABC'), `0x${'0'.repeat(61)}abc`);
    assert.equal(normalizeAddress(10n), normalizeAddress('0xa'));
    assert.equal(shortAddress(normalizeAddress('0x1234')), '0x0000…1234');
    assert.ok(isAddress('0x1'));
    assert.ok(!isAddress('1'));
    assert.ok(!isAddress('0x'));
    assert.throws(() => toFelt(-1n));
    assert.throws(() => toFelt(2n ** 252n));
  });

  it('rebuilds u256 values from limbs', () => {
    assert.equal(u256FromParts('0xffffffffffffffffffffffffffffffff', '0x0'), 2n ** 128n - 1n);
    assert.throws(() => u256FromParts(`0x1${'0'.repeat(32)}`, '0x0'));
  });

  it('decodes short strings and ByteArrays', () => {
    assert.equal(decodeShortString('0x5354524b'), 'STRK');
    // "STRK" as a ByteArray: no full words, pending word "STRK", length 4.
    assert.equal(decodeByteArray(['0x0', '0x5354524b', '0x4']), 'STRK');
    assert.throws(() => decodeByteArray(['0x2', '0x1', '0x4']));
  });

  it('formats token amounts', () => {
    assert.equal(formatUnits(119_000n * 10n ** 18n, 18), '119,000');
    assert.equal(formatUnits(1_234_567_890_000_000_000n, 18), '1.234567');
    assert.equal(formatUnits(1_500_000n, 6), '1.5');
    assert.equal(formatUnits(1n, 18), '<0.000001');
    assert.equal(formatUnits(0n, 18), '0');
    assert.equal(formatUnits(42n, 0), '42');
    assert.throws(() => formatUnits(1n, -1), RangeError);
    assert.throws(() => formatUnits(1n, 1.5), RangeError);
    assert.throws(() => formatUnits(1n, 100_000_000), RangeError);
  });
});
