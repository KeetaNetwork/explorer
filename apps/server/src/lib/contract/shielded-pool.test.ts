import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeAddress } from './address';
import { testAccount } from './test-fixtures';
import {
	SHIELDED_POOL_CONFIG_ID,
	SHIELDED_POOL_LAYOUT,
	SHIELDED_POOL_TREE_ID,
	decodeShieldedPoolConfig,
	decodeShieldedPoolInstruction,
	decodeShieldedPoolTree,
	describeShieldedPoolCall,
	describeShieldedPoolState,
	latestShieldedPoolRoot,
	parseShieldedPoolCodeHashes,
	shieldedPoolAnchorAge,
	shieldedPoolCallOp,
	shieldedPoolTotals,
	type ShieldedPoolCallInput,
	type ShieldedPoolConfig
} from './shielded-pool';

const pool = testAccount();
const token = testAccount();
const verifier = testAccount();
const admin = testAccount();
const relayer = testAccount();
const depositor = testAccount();
const recipient = testAccount();

function u64(value: bigint): Buffer {
	const out = Buffer.alloc(8);
	out.writeBigUInt64LE(value);
	return(out);
}

function i64(value: bigint): Buffer {
	const out = Buffer.alloc(8);
	out.writeBigInt64LE(value);
	return(out);
}

function filled(length: number, byte: number): Buffer {
	return(Buffer.alloc(length, byte));
}

function root(index: number): Buffer {
	return(createHash('sha256').update(`root ${index}`).digest());
}

const ZERO_ADDRESS = Buffer.alloc(34);

function initData(): Buffer {
	return(Buffer.concat([Buffer.from([0]), encodeAddress(token), encodeAddress(verifier), u64(0x54455354n), filled(32, 7), Buffer.from([9])]));
}

function depositData(): Buffer {
	return(Buffer.concat([Buffer.from([1]), filled(32, 1), filled(SHIELDED_POOL_LAYOUT.CIPHERTEXT_LENGTH, 2)]));
}

function spendData(fields: { op: 2 | 3, anchor: Buffer, amount: bigint, fee: bigint, recipient: string | null, relayer: string | null, expiryMs: bigint, proofLength?: number }): Buffer {
	return(Buffer.concat([
		Buffer.from([fields.op]),
		fields.anchor,
		filled(32, 0x11),
		filled(32, 0x12),
		filled(32, 0x13),
		filled(32, 0x14),
		u64(fields.amount),
		u64(fields.fee),
		fields.recipient ? encodeAddress(fields.recipient) : ZERO_ADDRESS,
		fields.relayer ? encodeAddress(fields.relayer) : ZERO_ADDRESS,
		i64(fields.expiryMs),
		filled(SHIELDED_POOL_LAYOUT.CIPHERTEXT_LENGTH, 0x21),
		filled(SHIELDED_POOL_LAYOUT.CIPHERTEXT_LENGTH, 0x22),
		filled(fields.proofLength ?? 46_000, 0x33)
	]));
}

function configData(options: { depositsOpen?: boolean, unitExp?: number } = {}): Buffer {
	return(Buffer.concat([
		Buffer.from([1, options.depositsOpen === false ? 0 : 1, options.unitExp ?? 9]),
		u64(0x54455354n),
		encodeAddress(token),
		encodeAddress(verifier),
		encodeAddress(admin),
		filled(32, 7),
		filled(32, 8)
	]));
}

/** A tree whose ring holds root(i) at logical index i, for i < rootCount */
function treeData(leafCount: bigint, rootCount: number): Buffer {
	const data = Buffer.alloc(SHIELDED_POOL_LAYOUT.TREE_LENGTH);
	data.writeBigUInt64LE(leafCount, 0);
	data.writeBigUInt64LE(BigInt(rootCount), 8);
	const ringStart = 16 + 32 * 32;
	for (let index = Math.max(0, rootCount - 128); index < rootCount; index++) {
		root(index).copy(data, ringStart + (index % 128) * 32);
	}
	return(data);
}

const config: ShieldedPoolConfig = decodeShieldedPoolConfig(configData())!;

function callInput(overrides: Partial<ShieldedPoolCallInput> & Pick<ShieldedPoolCallInput, 'data'>): ShieldedPoolCallInput {
	return({ contract: pool, caller: relayer, funds: [], outcome: null, config, recognizedBy: 'code-hash', ...overrides });
}

function treeWrite(leafCount: bigint, rootCount: number) {
	return({ writes: [
		{ owner: pool, id: Buffer.from(SHIELDED_POOL_TREE_ID, 'hex'), data: treeData(leafCount, rootCount) },
		{ owner: pool, id: filled(32, 0x11), data: Buffer.from([1]) },
		{ owner: pool, id: filled(32, 0x12), data: Buffer.from([1]) }
	]});
}

/** Every keeta_ address anywhere in a value */
function accountsIn(value: unknown): Set<string> {
	return(new Set(JSON.stringify(value).match(/keeta_[a-z0-9]+/g) ?? []));
}

describe('shielded pool recognition', () => {
	test('the state ids are the hashes of their names', () => {
		assert.equal(SHIELDED_POOL_CONFIG_ID, createHash('sha256').update('keeta-shielded-pool/v1/config').digest('hex'));
		assert.equal(SHIELDED_POOL_TREE_ID, createHash('sha256').update('keeta-shielded-pool/v1/tree').digest('hex'));
	});

	test('a call naming the contract\'s own config account first is a pool call', () => {
		const accounts = [{ owner: pool, id: SHIELDED_POOL_CONFIG_ID.toUpperCase() }, { owner: pool, id: SHIELDED_POOL_TREE_ID }];
		assert.equal(shieldedPoolCallOp(pool, accounts, '02ab'), 'transfer');
		assert.equal(shieldedPoolCallOp(pool, accounts, '01'), 'deposit');
		assert.equal(shieldedPoolCallOp(pool, accounts, '09'), 'unknown');
		assert.equal(shieldedPoolCallOp(pool, accounts, ''), 'unknown');
	});

	test('another contract\'s config account, or another first account, is not', () => {
		assert.equal(shieldedPoolCallOp(pool, [{ owner: token, id: SHIELDED_POOL_CONFIG_ID }], '02'), null);
		assert.equal(shieldedPoolCallOp(pool, [{ owner: pool, id: SHIELDED_POOL_TREE_ID }], '02'), null);
		assert.equal(shieldedPoolCallOp(pool, [], '02'), null);
	});

	test('configured code hashes parse, and anything else is refused', () => {
		const hash = 'AB'.repeat(32);
		assert.deepEqual(parseShieldedPoolCodeHashes(`${hash}, ${'cd'.repeat(32)}\n${hash}`), ['ab'.repeat(32), 'cd'.repeat(32)]);
		assert.deepEqual(parseShieldedPoolCodeHashes(undefined), []);
		assert.deepEqual(parseShieldedPoolCodeHashes(''), []);
		assert.throws(() => parseShieldedPoolCodeHashes('abcd'));
	});
});

describe('shielded pool layouts', () => {
	test('every instruction decodes with its fixed layout', () => {
		assert.deepEqual(decodeShieldedPoolInstruction(initData()), { value: { op: 'init', token, verifier, networkId: String(0x54455354), salt: '07'.repeat(32), unitExp: 9 }});
		assert.deepEqual(decodeShieldedPoolInstruction(depositData()), { value: { op: 'deposit' }});
		assert.deepEqual(decodeShieldedPoolInstruction(Buffer.from([4, 1])), { value: { op: 'setDeposits', open: true }});

		const decoded = decodeShieldedPoolInstruction(spendData({ op: 3, anchor: root(5), amount: 12n, fee: 3n, recipient, relayer, expiryMs: 1_800_000_000_000n, proofLength: 45_417 }));
		assert.ok('value' in decoded && decoded.value.op === 'withdraw');
		assert.equal(decoded.value.recipient, recipient);
		assert.equal(decoded.value.relayer, relayer);
		assert.equal(decoded.value.amountUnits, 12n);
		assert.equal(decoded.value.feeUnits, 3n);
		assert.equal(decoded.value.expiryMs, 1_800_000_000_000n);
		assert.equal(decoded.value.proofLength, 45_417);
		assert.ok(decoded.value.anchor.equals(root(5)));

		const transfer = decodeShieldedPoolInstruction(spendData({ op: 2, anchor: root(5), amount: 0n, fee: 0n, recipient: null, relayer: null, expiryMs: 1n }));
		assert.ok('value' in transfer && transfer.value.op === 'transfer');
		assert.equal(transfer.value.recipient, null);
		assert.equal(transfer.value.relayer, null);
	});

	test('malformed instructions are refused, never thrown', () => {
		for (const data of [
			Buffer.alloc(0),
			Buffer.from([7]),
			initData().subarray(0, 109),
			depositData().subarray(1),
			Buffer.concat([depositData(), Buffer.from([0])]),
			spendData({ op: 2, anchor: root(0), amount: 0n, fee: 0n, recipient: null, relayer: null, expiryMs: 0n }).subarray(0, SHIELDED_POOL_LAYOUT.SPEND_HEADER_LENGTH),
			Buffer.from([4, 2]),
			Buffer.from([4]),
			Buffer.concat([Buffer.from([0]), ZERO_ADDRESS, encodeAddress(verifier), u64(1n), filled(32, 0), Buffer.from([9])]),
			Buffer.concat([Buffer.from([0]), filled(34, 0xff), encodeAddress(verifier), u64(1n), filled(32, 0), Buffer.from([9])])
		]) {
			const decoded = decodeShieldedPoolInstruction(data);
			assert.ok('error' in decoded, `refused: ${data.subarray(0, 4).toString('hex')} (${data.length} bytes)`);
		}
	});

	test('the config account decodes, and other data does not', () => {
		assert.deepEqual(decodeShieldedPoolConfig(configData({ depositsOpen: false, unitExp: 6 })), {
			version: 1,
			depositsOpen: false,
			unitExp: 6,
			networkId: String(0x54455354),
			token,
			verifier,
			admin,
			salt: '07'.repeat(32),
			poolId: '08'.repeat(32)
		});
		assert.equal(decodeShieldedPoolConfig(null), null);
		assert.equal(decodeShieldedPoolConfig(configData().subarray(1)), null);
		assert.equal(decodeShieldedPoolConfig(Buffer.concat([Buffer.from([2]), configData().subarray(1)])), null);
	});

	test('the tree gives its leaf count and latest root', () => {
		const tree = decodeShieldedPoolTree(treeData(5n, 4));
		assert.ok(tree);
		assert.equal(tree.leafCount, 5n);
		assert.equal(latestShieldedPoolRoot(tree), root(3).toString('hex'));
		assert.equal(latestShieldedPoolRoot(decodeShieldedPoolTree(treeData(400n, 300))!), root(299).toString('hex'));
		assert.equal(decodeShieldedPoolTree(treeData(5n, 0)), null);
		assert.equal(decodeShieldedPoolTree(Buffer.alloc(16)), null);
	});

	test('a spend\'s anchor age counts the roots pushed after it', () => {
		/* The spend pushed root 9: the latest before it was root 8 */
		const tree = decodeShieldedPoolTree(treeData(20n, 10))!;
		assert.equal(shieldedPoolAnchorAge(tree, root(8)), 0);
		assert.equal(shieldedPoolAnchorAge(tree, root(2)), 6);
		assert.equal(shieldedPoolAnchorAge(tree, root(9)), null);
		assert.equal(shieldedPoolAnchorAge(tree, filled(32, 0xee)), null);

		/* With a full ring, the oldest root was overwritten by the push */
		const full = decodeShieldedPoolTree(treeData(400n, 300))!;
		assert.equal(shieldedPoolAnchorAge(full, root(298)), 0);
		assert.equal(shieldedPoolAnchorAge(full, root(172)), 126);
		assert.equal(shieldedPoolAnchorAge(full, root(171)), 127);
	});

	test('state accounts are labelled config, tree and spent nullifier', () => {
		const configState = describeShieldedPoolState(Buffer.from(SHIELDED_POOL_CONFIG_ID, 'hex'), configData());
		assert.equal(configState.kind, 'config');
		assert.equal(configState.decoded?.kind, 'struct');

		const treeState = describeShieldedPoolState(Buffer.from(SHIELDED_POOL_TREE_ID, 'hex'), treeData(3n, 4));
		assert.equal(treeState.kind, 'tree');
		assert.deepEqual(treeState.decoded?.kind === 'struct' ? treeState.decoded.fields.map(field => field.name) : null, ['leaf_count', 'root_count', 'latest_root']);

		const nullifier = describeShieldedPoolState(filled(32, 0x42), Buffer.from([1]));
		assert.equal(nullifier.kind, 'nullifier');
		assert.deepEqual(nullifier.decoded, { kind: 'struct', type: 'Nullifier', fields: [{ name: 'spent', value: { kind: 'bool', value: true }}]});

		assert.equal(describeShieldedPoolState(filled(32, 0x42), Buffer.from([2])).kind, null);
		assert.equal(describeShieldedPoolState(Buffer.from(SHIELDED_POOL_CONFIG_ID, 'hex'), Buffer.from([1])).error, 'Not a v1 pool config');
	});
});

describe('what a pool call shows', () => {
	test('a deposit shows its depositor, amount and leaf', () => {
		const details = describeShieldedPoolCall(callInput({
			caller: depositor,
			data: depositData(),
			funds: [{ token, amount: 5_000_000_000n }],
			outcome: { writes: [{ owner: pool, id: Buffer.from(SHIELDED_POOL_TREE_ID, 'hex'), data: treeData(8n, 9) }]}
		}));
		assert.deepEqual(details, { recognizedBy: 'code-hash', op: 'deposit', depositor, amount: { token, amount: '5000000000' }, leaf: '7', commitments: 1 });
	});

	test('a transfer names only its relayer, as the submitter that paid the fees', () => {
		const details = describeShieldedPoolCall(callInput({
			data: spendData({ op: 2, anchor: root(8), amount: 0n, fee: 2n, recipient: null, relayer, expiryMs: 1_800_000_000_000n }),
			outcome: treeWrite(22n, 10)
		}));
		assert.deepEqual(details, {
			recognizedBy: 'code-hash',
			op: 'transfer',
			submitter: relayer,
			hasRelayer: true,
			feeUnits: '2',
			fee: { token, amount: '2000000000' },
			nullifiers: 2,
			commitments: 2,
			anchorAge: 0,
			expiry: new Date(1_800_000_000_000).toISOString(),
			proofBytes: 46_000
		});
		assert.deepEqual(accountsIn(details), new Set([relayer, token]));
		for (const key of Object.keys(details)) {
			assert.doesNotMatch(key, /from|to\b|sender|recipient|owner|amount|memo|nullifierIds|commitmentIds/i, key);
		}
	});

	test('a transfer submitted with no relayer still names no sender', () => {
		const details = describeShieldedPoolCall(callInput({
			caller: depositor,
			data: spendData({ op: 2, anchor: root(8), amount: 0n, fee: 0n, recipient: null, relayer: null, expiryMs: 1_800_000_000_000n })
		}));
		assert.ok(details.op === 'transfer');
		assert.equal(details.submitter, depositor);
		assert.equal(details.hasRelayer, false);
		assert.equal(details.anchorAge, null);
		assert.equal('sender' in details || 'recipient' in details || 'from' in details || 'to' in details, false);
	});

	test('a withdrawal shows its recipient and amount, its public output', () => {
		const details = describeShieldedPoolCall(callInput({
			data: spendData({ op: 3, anchor: root(2), amount: 12n, fee: 1n, recipient, relayer, expiryMs: 1_800_000_000_000n }),
			outcome: treeWrite(22n, 10)
		}));
		assert.ok(details.op === 'withdraw');
		assert.equal(details.recipient, recipient);
		assert.deepEqual(details.amount, { token, amount: '12000000000' });
		assert.deepEqual(details.fee, { token, amount: '1000000000' });
		assert.equal(details.anchorAge, 6);
		assert.deepEqual(accountsIn(details), new Set([relayer, token, recipient]));
	});

	test('without the config, amounts stay in pool units', () => {
		const details = describeShieldedPoolCall(callInput({
			config: null,
			recognizedBy: 'abi-marker',
			data: spendData({ op: 3, anchor: root(2), amount: 12n, fee: 1n, recipient, relayer, expiryMs: 1n })
		}));
		assert.ok(details.op === 'withdraw');
		assert.equal(details.amount, null);
		assert.equal(details.amountUnits, '12');
		assert.equal(details.fee, null);
		assert.equal(details.feeUnits, '1');
		assert.equal(details.recognizedBy, 'abi-marker');
	});

	test('init and set-deposits name the admin', () => {
		assert.deepEqual(describeShieldedPoolCall(callInput({ caller: admin, data: initData() })), { recognizedBy: 'code-hash', op: 'init', admin, token, verifier, unitExp: 9 });
		assert.deepEqual(describeShieldedPoolCall(callInput({ caller: admin, data: Buffer.from([4, 0]) })), { recognizedBy: 'code-hash', op: 'setDeposits', admin, open: false });
	});

	test('data that does not decode is shown as an unknown operation', () => {
		assert.deepEqual(describeShieldedPoolCall(callInput({ data: Buffer.from([9]) })), { recognizedBy: 'code-hash', op: 'unknown', error: 'Unknown pool operation 9' });
	});
});

describe('pool totals', () => {
	test('events add up deposits, withdrawals and fees', () => {
		const events = [
			{ name: 'init', attributes: [['event', 'init']] as [string, string][] },
			{ name: 'deposit', attributes: [['event', 'deposit'], ['amount', '10']] as [string, string][] },
			{ name: null, attributes: [['event', 'deposit'], ['amount', '5']] as [string, string][] },
			{ name: 'transfer', attributes: [['event', 'transfer'], ['fee', '1']] as [string, string][] },
			{ name: 'withdraw', attributes: [['event', 'withdraw'], ['fee', '2'], ['amount', '7']] as [string, string][] },
			{ name: 'withdraw', attributes: [['event', 'withdraw'], ['fee', '-1'], ['amount', 'lots']] as [string, string][] }
		];
		const first = shieldedPoolTotals(events.slice(0, 3));
		assert.deepEqual(shieldedPoolTotals(events.slice(3), first), { depositUnits: 15n, withdrawalUnits: 7n, feeUnits: 3n, deposits: 2, transfers: 1, withdrawals: 2 });
		assert.equal(first.deposits, 2);
	});
});
