import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { KeetaNetLib } from '@/utils/keetanet';
import { Network } from '@/lib/network';
import type { Explorer } from '@/lib/explorer';
import { encodeAddress } from '@/lib/contract/address';
import { testAccount } from '@/lib/contract/test-fixtures';
import { SHIELDED_POOL_CONFIG_ID, SHIELDED_POOL_LAYOUT, SHIELDED_POOL_TREE_ID } from '@/lib/contract/shielded-pool';
import { Contracts } from './contract';

type FakeState = { id: Buffer, version: bigint, data: Buffer };
type FakeEvent = { name: string | null, attributes: [string, string][], reporter?: string };

const POOL_CODE_HASH = 'aa'.repeat(32);
const pool = testAccount();
const token = testAccount();
const verifier = testAccount();
const admin = testAccount();
const otherContract = testAccount();

function u64(value: bigint): Buffer {
	const out = Buffer.alloc(8);
	out.writeBigUInt64LE(value);
	return(out);
}

function configState(): FakeState {
	const data = Buffer.concat([Buffer.from([1, 1, 9]), u64(1n), encodeAddress(token), encodeAddress(verifier), encodeAddress(admin), Buffer.alloc(32, 7), Buffer.alloc(32, 8)]);
	return({ id: Buffer.from(SHIELDED_POOL_CONFIG_ID, 'hex'), version: 1n, data });
}

function treeState(): FakeState {
	const data = Buffer.alloc(SHIELDED_POOL_LAYOUT.TREE_LENGTH);
	data.writeBigUInt64LE(5n, 0);
	data.writeBigUInt64LE(4n, 8);
	Buffer.alloc(32, 0x99).copy(data, 16 + 32 * 32 + 3 * 32);
	return({ id: Buffer.from(SHIELDED_POOL_TREE_ID, 'hex'), version: 4n, data });
}

const nullifierState: FakeState = { id: Buffer.alloc(32, 0x42), version: 1n, data: Buffer.from([1]) };

function account(publicKey: string) {
	return(KeetaNetLib.lib.Account.fromPublicKeyString(publicKey));
}

function fakeContracts(options: { codeHash?: string, states?: FakeState[], events?: FakeEvent[], withGetState?: boolean, poolCodeHashes?: string[] }) {
	const states = [...(options.states ?? [])].sort((left, right) => Buffer.compare(left.id, right.id));
	const events = options.events ?? [];
	const requests: string[] = [];
	const client = {
		async getContract() {
			return({ codeHash: options.codeHash ?? POOL_CODE_HASH, admin: account(admin), creator: account(admin), sequencer: account(admin) });
		},
		async getContractCode() {
			return(null);
		},
		async listContractState(_ignore_contract: string, query: { startAfter?: Buffer | string, limit?: number } = {}) {
			requests.push(`list ${String(query.startAfter ?? '')} ${query.limit ?? ''}`);
			const after = query.startAfter === undefined ? null : Buffer.from(String(query.startAfter), 'hex');
			return(states.filter(state => after === null || Buffer.compare(state.id, after) > 0).slice(0, query.limit ?? 25));
		},
		...(options.withGetState === false ? {} : {
			async getContractState(_ignore_contract: string, id: string) {
				requests.push(`get ${id}`);
				const found = states.find(state => state.id.toString('hex') === id);
				return({ version: found?.version ?? 0n, data: found?.data ?? null });
			}
		}),
		async listContractEvents(_ignore_contract: string, query: { after?: string | null, limit?: number } = {}) {
			const start = query.after ? Number(query.after) : 0;
			const page = events.slice(start, start + (query.limit ?? 100));
			return({
				events: page.map(event => ({ contract: account(pool), reporter: account(event.reporter ?? pool), name: event.name, attributes: event.attributes })),
				after: String(start + page.length)
			});
		},
		async getBalance() {
			return(123_000_000_000n);
		}
	};
	// The explorer instance is not used by the contract routes
	const network = new Network(client as unknown as ConstructorParameters<typeof Network>[0], 'test', '1', undefined as unknown as Explorer);
	return({ contracts: new Contracts(network, null, { shieldedPoolCodeHashes: options.poolCodeHashes ?? [POOL_CODE_HASH] }), requests });
}

describe('shielded pools on a network', () => {
	test('a pool with a configured code hash is recognized, and its state labelled', async () => {
		const { contracts } = fakeContracts({ states: [configState(), treeState(), nullifierState] });
		const recognized = await contracts.shieldedPool(pool);
		assert.equal(recognized?.recognizedBy, 'code-hash');
		assert.equal(recognized?.config?.token, token);

		const state = await contracts.state(pool);
		assert.ok(state);
		assert.equal(state.interfaceKnown, true);
		const kinds = Object.fromEntries(state.states.map(entry => [entry.id, [entry.kind, entry.matchedBy]]));
		assert.deepEqual(kinds, {
			[SHIELDED_POOL_CONFIG_ID]: ['config', 'layout'],
			[SHIELDED_POOL_TREE_ID]: ['tree', 'layout'],
			[nullifierState.id.toString('hex')]: ['nullifier', 'layout']
		});
	});

	test('without a configured code hash, a v1 config account marks a pool', async () => {
		const { contracts } = fakeContracts({ codeHash: 'bb'.repeat(32), states: [configState(), treeState()] });
		assert.equal((await contracts.shieldedPool(pool))?.recognizedBy, 'abi-marker');
		assert.equal(await contracts.shieldedPool(pool, false), null);
	});

	test('another contract is not a pool, and its state is not labelled', async () => {
		const { contracts } = fakeContracts({ codeHash: 'bb'.repeat(32), states: [nullifierState] });
		assert.equal(await contracts.shieldedPool(otherContract), null);
		assert.equal(await contracts.shieldedPoolSummary(otherContract), null);
		const state = await contracts.state(otherContract);
		assert.deepEqual(state?.states.map(entry => entry.kind), [null]);
	});

	test('a client without single state reads finds the config by listing', async () => {
		const { contracts, requests } = fakeContracts({ codeHash: 'bb'.repeat(32), states: [nullifierState, configState(), treeState()], withGetState: false });
		assert.equal((await contracts.shieldedPool(pool))?.recognizedBy, 'abi-marker');
		assert.ok(requests.includes(`list 32917eefba7be65b40d20b8680822f374ba2ad87c9d5be4e394bf7999aaac7c2 1`));
	});

	test('the summary gives the book, leaf count, latest root and totals in base units', async () => {
		const events: FakeEvent[] = [
			{ name: 'init', attributes: [['event', 'init']] },
			...Array.from({ length: 150 }, (): FakeEvent => ({ name: 'deposit', attributes: [['event', 'deposit'], ['amount', '2']] })),
			{ name: 'transfer', attributes: [['event', 'transfer'], ['fee', '1']] },
			{ name: 'withdraw', attributes: [['event', 'withdraw'], ['fee', '1'], ['amount', '10']] },
			{ name: 'deposit', attributes: [['event', 'deposit'], ['amount', '1000']], reporter: otherContract }
		];
		const { contracts } = fakeContracts({ states: [configState(), treeState()], events });
		const summary = await contracts.shieldedPoolSummary(pool);
		assert.deepEqual(summary, {
			recognizedBy: 'code-hash',
			config: (await contracts.shieldedPool(pool))?.config,
			tree: { leafCount: '5', rootCount: '4', latestRoot: '99'.repeat(32) },
			balance: '123000000000',
			totals: {
				deposits: '300000000000',
				withdrawals: '10000000000',
				fees: '2000000000',
				depositCount: 150,
				transferCount: 1,
				withdrawalCount: 1,
				complete: true
			}
		});
	});
});
