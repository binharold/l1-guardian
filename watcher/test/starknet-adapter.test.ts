/**
 * StarknetVaultAdapter against a local JSON-RPC server that answers like a Starknet node, so the
 * real starknet.js provider code runs (request shapes, paging, decoding) without a network.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { hash } from 'starknet';
import { normalizeAddress } from '../src/chain/encoding.js';
import { selectorOf } from '../src/chain/events.js';
import { StarknetVaultAdapter } from '../src/chain/starknet-adapter.js';
import { EXCHANGE, OWNER, STRK_ADDRESS, THIEF, VAULT_ADDRESS } from './helpers.js';

type RpcRequest = { id: number; method: string; params?: Record<string, unknown> };
type Handler = (params: Record<string, unknown>) => unknown;

const calls: RpcRequest[] = [];
const handlers = new Map<string, Handler>();
let server: Server;
let url: string;

function felt(n: bigint | number): string {
  return `0x${BigInt(n).toString(16)}`;
}

const contractCalls = new Map<string, (calldata: string[]) => string[]>();
function onCall(contract: string, entrypoint: string, fn: (calldata: string[]) => string[]) {
  contractCalls.set(`${BigInt(contract)}:${BigInt(hash.getSelectorFromName(entrypoint))}`, fn);
}

before(async () => {
  handlers.set('starknet_blockNumber', () => 120);
  handlers.set('starknet_call', (params) => {
    const request = params.request as { contract_address: string; entry_point_selector: string; calldata: string[] };
    const fn = contractCalls.get(`${BigInt(request.contract_address)}:${BigInt(request.entry_point_selector)}`);
    if (!fn) throw { code: 40, message: 'Contract error' };
    return fn(request.calldata);
  });
  handlers.set('starknet_getBlockWithTxHashes', () => ({
    status: 'ACCEPTED_ON_L2',
    block_hash: '0x1',
    parent_hash: '0x0',
    block_number: 5,
    new_root: '0x0',
    timestamp: 1_765_000_000,
    sequencer_address: '0x1',
    l1_gas_price: { price_in_fri: '0x1', price_in_wei: '0x1' },
    l2_gas_price: { price_in_fri: '0x1', price_in_wei: '0x1' },
    l1_data_gas_price: { price_in_fri: '0x1', price_in_wei: '0x1' },
    l1_da_mode: 'BLOB',
    starknet_version: '0.14.0',
    transactions: [],
  }));

  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const request = JSON.parse(body) as RpcRequest;
      calls.push(request);
      let reply: unknown;
      try {
        const handler = handlers.get(request.method);
        if (!handler) throw { code: -32601, message: `unknown method ${request.method}` };
        reply = { jsonrpc: '2.0', id: request.id, result: handler(request.params ?? {}) };
      } catch (error) {
        reply = { jsonrpc: '2.0', id: request.id, error };
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

function adapter(options: Partial<ConstructorParameters<typeof StarknetVaultAdapter>[0]> = {}) {
  return new StarknetVaultAdapter({ rpcUrl: url, vaultAddress: VAULT_ADDRESS, ...options });
}

describe('StarknetVaultAdapter', () => {
  it('pages through events with continuation tokens and decodes them', async () => {
    const requested = {
      from_address: VAULT_ADDRESS,
      keys: [selectorOf('TransferRequested'), '0x7'],
      data: [STRK_ADDRESS, THIEF, felt(5n * 10n ** 18n), '0x0', felt(1_765_003_600)],
      block_number: 101,
      block_hash: '0xb',
      transaction_hash: '0xaa',
      transaction_index: 0,
    };
    const foreign = { ...requested, keys: [hash.getSelectorFromName('Transfer'), '0x1'], data: [] };
    const malformed = { ...requested, data: ['0x1'], transaction_hash: '0xbb' };
    const executed = {
      ...requested,
      keys: [selectorOf('TransferExecuted'), '0x6'],
      data: [STRK_ADDRESS, EXCHANGE, '0x10', '0x0'],
      block_number: 103,
      transaction_hash: '0xcc',
      event_index: 4,
    };
    const filters: Array<Record<string, unknown>> = [];
    handlers.set('starknet_getEvents', (params) => {
      const filter = params.filter as Record<string, unknown>;
      filters.push(filter);
      return filter.continuation_token === 'page-2'
        ? { events: [malformed, executed] }
        : { events: [requested, foreign], continuation_token: 'page-2' };
    });

    const errors: Error[] = [];
    const batch = await adapter({ startBlock: 100, maxBlockRange: 10, chunkSize: 2, onDecodeError: (e) => errors.push(e) })
      .fetchEvents(null);

    assert.deepEqual(batch.cursor, { lastBlock: 109 });
    assert.equal(batch.caughtUp, false);
    assert.deepEqual(
      batch.events.map((e) => [e.kind, e.meta.key]),
      [
        ['TransferRequested', '0xaa:0'],
        ['TransferExecuted', '0xcc:4'],
      ],
    );
    const first = batch.events[0];
    assert.ok(first?.kind === 'TransferRequested');
    assert.equal(first.amount, 5n * 10n ** 18n);
    assert.equal(first.to, THIEF);
    assert.equal(errors.length, 1, 'a malformed known event is reported, not thrown');

    assert.equal(filters.length, 2);
    assert.equal(BigInt(filters[0]?.address as string), BigInt(VAULT_ADDRESS));
    assert.deepEqual(filters[0]?.from_block, { block_number: 100 });
    assert.deepEqual(filters[0]?.to_block, { block_number: 109 });
    assert.equal(filters[0]?.chunk_size, 2);
    assert.equal(filters[1]?.continuation_token, 'page-2');
  });

  it('resumes after the cursor and reports when it has caught up', async () => {
    handlers.set('starknet_getEvents', () => ({ events: [] }));
    const a = adapter({ maxBlockRange: 50 });
    assert.deepEqual(await a.fetchEvents({ lastBlock: 100 }), { events: [], cursor: { lastBlock: 120 }, caughtUp: true });
    assert.deepEqual(await a.fetchEvents({ lastBlock: 120 }), { events: [], cursor: { lastBlock: 120 }, caughtUp: true });
    // Without a cursor or start block it starts at the head: no backfill.
    assert.deepEqual((await a.fetchEvents(null)).cursor, { lastBlock: 120 });
  });

  it('preserves a configured future start block across polling rounds', async () => {
    const a = adapter({ startBlock: 125 });
    let filter: Record<string, unknown> | undefined;
    handlers.set('starknet_getEvents', (params) => {
      filter = params.filter as Record<string, unknown>;
      return { events: [] };
    });

    try {
      const initial = await a.fetchEvents(null);
      assert.equal(initial.caughtUp, true);
      handlers.set('starknet_blockNumber', () => 126);
      await a.fetchEvents(initial.cursor);
      assert.deepEqual(filter?.from_block, { block_number: 125 });
    } finally {
      handlers.set('starknet_blockNumber', () => 120);
    }
  });

  it('reads settings, requests and balances through the vault views', async () => {
    onCall(VAULT_ADDRESS, 'get_owner', () => [OWNER]);
    onCall(VAULT_ADDRESS, 'get_guardian', () => ['0x0']);
    onCall(VAULT_ADDRESS, 'get_delay', () => ['0xe10']);
    onCall(VAULT_ADDRESS, 'get_pending_delay', () => ['0x3c', felt(1_765_003_600)]);
    onCall(VAULT_ADDRESS, 'get_pending_guardian', () => ['0x0', '0x0']);
    onCall(VAULT_ADDRESS, 'get_guardian_escape', () => ['0x0', '0x0']);
    onCall(VAULT_ADDRESS, 'get_request', (calldata) => {
      assert.deepEqual(calldata, ['0x7']);
      return [STRK_ADDRESS, THIEF, '0x10', '0x0', felt(1_765_000_000), felt(1_765_003_600), '0x1'];
    });
    onCall(STRK_ADDRESS, 'balance_of', (calldata) => {
      assert.equal(BigInt(calldata[0] as string), BigInt(VAULT_ADDRESS));
      return ['0x5', '0x1'];
    });

    const a = adapter();
    assert.deepEqual(await a.getSettings(), {
      owner: OWNER,
      guardian: normalizeAddress('0x0'),
      delay: 3_600,
      pendingDelay: { value: 60, readyAt: 1_765_003_600 },
      pendingGuardian: null,
      guardianEscape: null,
    });
    const request = await a.getRequest(7n);
    assert.equal(request.status, 'pending');
    assert.equal(request.to, THIEF);
    assert.equal(await a.getTokenBalance(STRK_ADDRESS, VAULT_ADDRESS), (1n << 128n) + 5n);
    assert.equal(await a.getBlockTimestamp(5), 1_765_000_000);
  });

  it('reads token metadata (short string or ByteArray) and caches it', async () => {
    const short = normalizeAddress('0x5701');
    const byteArray = normalizeAddress('0x5702');
    const broken = normalizeAddress('0x5703');
    onCall(short, 'symbol', () => ['0x5354524b']);
    onCall(short, 'decimals', () => ['0x12']);
    onCall(byteArray, 'symbol', () => ['0x0', '0x55534443', '0x4']);
    onCall(byteArray, 'decimals', () => ['0x6']);

    const a = adapter();
    assert.deepEqual(await a.getTokenInfo(short), { address: short, symbol: 'STRK', decimals: 18 });
    assert.deepEqual(await a.getTokenInfo(byteArray), { address: byteArray, symbol: 'USDC', decimals: 6 });
    assert.deepEqual(await a.getTokenInfo(broken), { address: broken, symbol: 'UNKNOWN', decimals: 0 });
    const before = calls.length;
    await a.getTokenInfo(short);
    assert.equal(calls.length, before, 'cached');
  });

  it('builds explorer links only from the configured template', () => {
    assert.equal(adapter().txUrl('0xabc'), undefined);
    assert.equal(adapter({ txUrlTemplate: 'https://explorer.example/tx/{tx}' }).txUrl('0xabc'), 'https://explorer.example/tx/0xabc');
  });
});
