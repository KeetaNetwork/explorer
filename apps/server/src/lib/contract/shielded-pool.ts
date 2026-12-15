/**
 * Shielded pools (pool ABI v1): their instructions, config and tree
 * accounts, decoded with the pool's fixed layouts, and what the explorer
 * shows of each call.
 *
 * Only public data is described: who deposited and how much, who
 * withdrew and how much, the fee and the account that submitted a spend
 * (its relayer), and how many nullifiers and commitments a call adds.
 * Nothing here names a sender or recipient of a transfer, decodes a
 * ciphertext, or relates a nullifier to a commitment, a deposit or an
 * account.
 */
import { decodeAddress, ADDRESS_LENGTH } from './address';
import type { DecodedValue } from './borsh';
import {
	SHIELDED_POOL_CONFIG_ID,
	SHIELDED_POOL_TREE_ID,
	shieldedPoolOpName
} from './shielded-pool-abi';

export * from './shielded-pool-abi';

export const SHIELDED_POOL_LAYOUT = {
	INIT_LENGTH: 110,
	DEPOSIT_LENGTH: 1434,
	SET_DEPOSITS_LENGTH: 2,
	/** A spend's fixed part, before its proof */
	SPEND_HEADER_LENGTH: 3055,
	CIPHERTEXT_LENGTH: 1401,
	CONFIG_LENGTH: 177,
	TREE_LENGTH: 5136,
	TREE_DEPTH: 32,
	ROOT_RING: 128
} as const;

/** A pool is recognized by its code hash (configured), or by its config account's layout */
export type ShieldedPoolRecognition = 'code-hash' | 'abi-marker';

/**
 * Parse the configured pool code hashes (hex, separated by commas or
 * whitespace); anything that is not a 32-byte hex hash is refused
 */
export function parseShieldedPoolCodeHashes(value: string | undefined): string[] {
	if (!value) {
		return([]);
	}
	const hashes = value.split(/[\s,]+/).filter(hash => hash.length > 0).map(hash => hash.toLowerCase());
	for (const hash of hashes) {
		if (!/^[0-9a-f]{64}$/.test(hash)) {
			throw(new Error(`Not a code hash (64 hex characters): ${hash}`));
		}
	}
	return([...new Set(hashes)]);
}

function isZero(bytes: Uint8Array): boolean {
	return(bytes.every(byte => byte === 0));
}

/** A 34-byte contract address, `null` for the zero address */
function optionalAddress(bytes: Buffer): string | null {
	if (bytes.length !== ADDRESS_LENGTH) {
		throw(new Error('Truncated address'));
	}
	return(isZero(bytes) ? null : decodeAddress(bytes));
}

function address(bytes: Buffer, name: string): string {
	const decoded = optionalAddress(bytes);
	if (decoded === null) {
		throw(new Error(`The ${name} is the zero address`));
	}
	return(decoded);
}

/** Base units of a number of pool units */
export function shieldedPoolBaseUnits(units: bigint, unitExp: number): bigint {
	return(units * (10n ** BigInt(unitExp)));
}

/**
 * Config account
 */
export type ShieldedPoolConfig = {
	version: number;
	depositsOpen: boolean;
	unitExp: number;
	networkId: string;
	token: string;
	verifier: string;
	admin: string;
	salt: string;
	poolId: string;
};

export function decodeShieldedPoolConfig(data: Buffer | null): ShieldedPoolConfig | null {
	if (!data || data.length !== SHIELDED_POOL_LAYOUT.CONFIG_LENGTH || data[0] !== 1) {
		return(null);
	}
	try {
		return({
			version: data[0],
			depositsOpen: (data[1] & 1) === 1,
			unitExp: data[2],
			networkId: data.readBigUInt64LE(3).toString(),
			token: address(data.subarray(11, 45), 'token'),
			verifier: address(data.subarray(45, 79), 'verifier'),
			admin: address(data.subarray(79, 113), 'admin'),
			salt: data.subarray(113, 145).toString('hex'),
			poolId: data.subarray(145, 177).toString('hex')
		});
	} catch {
		return(null);
	}
}

/**
 * Tree account: the leaf count, the frontier and a ring of recent roots
 */
export type ShieldedPoolTree = {
	leafCount: bigint;
	rootCount: bigint;
	/** The ring's slots, 32 bytes each */
	roots: Buffer[];
};

export function decodeShieldedPoolTree(data: Buffer | null): ShieldedPoolTree | null {
	if (!data || data.length !== SHIELDED_POOL_LAYOUT.TREE_LENGTH) {
		return(null);
	}
	const leafCount = data.readBigUInt64LE(0);
	const rootCount = data.readBigUInt64LE(8);
	if (rootCount === 0n || leafCount > 2n ** 32n) {
		return(null);
	}
	const ringStart = 16 + SHIELDED_POOL_LAYOUT.TREE_DEPTH * 32;
	const roots = Array.from({ length: SHIELDED_POOL_LAYOUT.ROOT_RING }, (_ignore, index) => data.subarray(ringStart + index * 32, ringStart + (index + 1) * 32));
	return({ leafCount, rootCount, roots });
}

export function latestShieldedPoolRoot(tree: ShieldedPoolTree): string {
	const ring = BigInt(SHIELDED_POOL_LAYOUT.ROOT_RING);
	return(tree.roots[Number((tree.rootCount - 1n) % ring)].toString('hex'));
}

/**
 * How many roots older than the latest one a spend's anchor was, from
 * the tree the spend wrote (which pushed one root after it): 0 for the
 * latest root at the time; `null` if the tree cannot tell.
 */
export function shieldedPoolAnchorAge(treeAfter: ShieldedPoolTree, anchor: Buffer): number | null {
	const ring = BigInt(SHIELDED_POOL_LAYOUT.ROOT_RING);
	const latestBefore = treeAfter.rootCount - 2n;
	if (latestBefore < 0n) {
		return(null);
	}
	/* The oldest root of the ring before the push was overwritten by it */
	const oldest = treeAfter.rootCount - ring > 0n ? treeAfter.rootCount - ring : 0n;
	for (let index = latestBefore; index >= oldest; index--) {
		if (treeAfter.roots[Number(index % ring)].equals(anchor)) {
			return(Number(latestBefore - index));
		}
	}
	/* A spend that ran had its anchor in the ring: the overwritten slot */
	return(treeAfter.rootCount - 1n - ring >= 0n ? SHIELDED_POOL_LAYOUT.ROOT_RING - 1 : null);
}

/**
 * Instructions
 */
export type ShieldedPoolSpendInstruction = {
	op: 'transfer' | 'withdraw';
	anchor: Buffer;
	amountUnits: bigint;
	feeUnits: bigint;
	recipient: string | null;
	relayer: string | null;
	expiryMs: bigint;
	proofLength: number;
};

export type ShieldedPoolInstruction =
	| { op: 'init', token: string, verifier: string, networkId: string, salt: string, unitExp: number }
	| { op: 'deposit' }
	| ShieldedPoolSpendInstruction
	| { op: 'setDeposits', open: boolean };

export function decodeShieldedPoolInstruction(data: Buffer): { value: ShieldedPoolInstruction } | { error: string } {
	const op = shieldedPoolOpName(data[0]);
	if (op === null) {
		return({ error: data.length === 0 ? 'No instruction' : `Unknown pool operation ${data[0]}` });
	}

	try {
		switch (op) {
			case 'init':
				if (data.length !== SHIELDED_POOL_LAYOUT.INIT_LENGTH) {
					return({ error: 'An init instruction has the wrong length' });
				}
				return({ value: {
					op,
					token: address(data.subarray(1, 35), 'token'),
					verifier: address(data.subarray(35, 69), 'verifier'),
					networkId: data.readBigUInt64LE(69).toString(),
					salt: data.subarray(77, 109).toString('hex'),
					unitExp: data[109]
				}});
			case 'deposit':
				if (data.length !== SHIELDED_POOL_LAYOUT.DEPOSIT_LENGTH) {
					return({ error: 'A deposit instruction has the wrong length' });
				}
				return({ value: { op }});
			case 'transfer':
			case 'withdraw':
				if (data.length <= SHIELDED_POOL_LAYOUT.SPEND_HEADER_LENGTH) {
					return({ error: 'A spend instruction is too short' });
				}
				return({ value: {
					op,
					anchor: Buffer.from(data.subarray(1, 33)),
					amountUnits: data.readBigUInt64LE(161),
					feeUnits: data.readBigUInt64LE(169),
					recipient: optionalAddress(data.subarray(177, 211)),
					relayer: optionalAddress(data.subarray(211, 245)),
					expiryMs: data.readBigInt64LE(245),
					proofLength: data.length - SHIELDED_POOL_LAYOUT.SPEND_HEADER_LENGTH
				}});
			case 'setDeposits':
				if (data.length !== SHIELDED_POOL_LAYOUT.SET_DEPOSITS_LENGTH || data[1] > 1) {
					return({ error: 'A set-deposits instruction is malformed' });
				}
				return({ value: { op, open: data[1] === 1 }});
		}
	} catch (error) {
		return({ error: error instanceof Error ? error.message : String(error) });
	}
}

/**
 * What the explorer shows of a pool call. A spend names the account that
 * submitted it (its relayer, which paid the fees), never a sender; only a
 * withdrawal has a recipient, its public output.
 */
export type ShieldedPoolAmount = { token: string, amount: string };

export type ShieldedPoolSpendDetails = {
	/** The account whose block made the call: the relayer, which paid its fees */
	submitter: string;
	/** Whether the spend names a relayer (it then must be the submitter) */
	hasRelayer: boolean;
	feeUnits: string;
	fee: ShieldedPoolAmount | null;
	nullifiers: 2;
	commitments: 2;
	anchorAge: number | null;
	expiry: string;
	proofBytes: number;
};

export type ShieldedPoolCallDetails = { recognizedBy: ShieldedPoolRecognition } & (
	| { op: 'init', admin: string, token: string, verifier: string, unitExp: number }
	| { op: 'deposit', depositor: string, amount: ShieldedPoolAmount | null, leaf: string | null, commitments: 1 }
	| ({ op: 'transfer' } & ShieldedPoolSpendDetails)
	| ({ op: 'withdraw', recipient: string | null, amountUnits: string, amount: ShieldedPoolAmount | null } & ShieldedPoolSpendDetails)
	| { op: 'setDeposits', admin: string, open: boolean }
	| { op: 'unknown', error: string }
);

export type ShieldedPoolCallInput = {
	contract: string;
	caller: string;
	data: Buffer;
	funds: { token: string, amount: bigint }[];
	/** `null` until the call runs; a failed call writes nothing */
	outcome: { writes: { owner: string, id: Buffer, data: Buffer | null }[] } | null;
	config: ShieldedPoolConfig | null;
	recognizedBy: ShieldedPoolRecognition;
};

function expiryText(expiryMs: bigint): string {
	const date = new Date(Number(expiryMs));
	return(Number.isNaN(date.getTime()) ? expiryMs.toString() : date.toISOString());
}

export function describeShieldedPoolCall(input: ShieldedPoolCallInput): ShieldedPoolCallDetails {
	const { recognizedBy, config } = input;
	const decoded = decodeShieldedPoolInstruction(input.data);
	if ('error' in decoded) {
		return({ recognizedBy, op: 'unknown', error: decoded.error });
	}
	const instruction = decoded.value;

	const treeWrite = input.outcome?.writes.find(write => write.owner === input.contract && write.id.toString('hex') === SHIELDED_POOL_TREE_ID);
	const treeAfter = treeWrite ? decodeShieldedPoolTree(treeWrite.data) : null;
	const inPoolToken = (units: bigint): ShieldedPoolAmount | null => config ? { token: config.token, amount: shieldedPoolBaseUnits(units, config.unitExp).toString() } : null;

	switch (instruction.op) {
		case 'init':
			return({ recognizedBy, op: 'init', admin: input.caller, token: instruction.token, verifier: instruction.verifier, unitExp: instruction.unitExp });
		case 'setDeposits':
			return({ recognizedBy, op: 'setDeposits', admin: input.caller, open: instruction.open });
		case 'deposit': {
			const fund = input.funds.length === 1 ? input.funds[0] : null;
			return({
				recognizedBy,
				op: 'deposit',
				depositor: input.caller,
				amount: fund ? { token: fund.token, amount: fund.amount.toString() } : null,
				leaf: treeAfter && treeAfter.leafCount > 0n ? (treeAfter.leafCount - 1n).toString() : null,
				commitments: 1
			});
		}
		case 'transfer':
		case 'withdraw': {
			const spend: ShieldedPoolSpendDetails = {
				submitter: input.caller,
				hasRelayer: instruction.relayer !== null,
				feeUnits: instruction.feeUnits.toString(),
				fee: inPoolToken(instruction.feeUnits),
				nullifiers: 2,
				commitments: 2,
				anchorAge: treeAfter ? shieldedPoolAnchorAge(treeAfter, instruction.anchor) : null,
				expiry: expiryText(instruction.expiryMs),
				proofBytes: instruction.proofLength
			};
			if (instruction.op === 'transfer') {
				return({ recognizedBy, op: 'transfer', ...spend });
			}
			return({
				recognizedBy,
				op: 'withdraw',
				...spend,
				recipient: instruction.recipient,
				amountUnits: instruction.amountUnits.toString(),
				amount: inPoolToken(instruction.amountUnits)
			});
		}
	}
}

/**
 * State accounts, labelled by the pool's layout: its config, its tree,
 * and one account per spent nullifier
 */
export type ShieldedPoolStateMatch = {
	kind: 'config' | 'tree' | 'nullifier' | null;
	decoded?: DecodedValue;
	error?: string;
};

function integer(type: string, value: bigint | number): DecodedValue {
	return({ kind: 'integer', type, value: value.toString() });
}

function bytes32(hex: string): DecodedValue {
	return({ kind: 'bytes', type: '[u8; 32]', hex });
}

export function describeShieldedPoolState(id: Buffer, data: Buffer | null): ShieldedPoolStateMatch {
	const idHex = id.toString('hex');
	if (idHex === SHIELDED_POOL_CONFIG_ID) {
		const config = decodeShieldedPoolConfig(data);
		if (!config) {
			return({ kind: 'config', ...(data === null ? {} : { error: 'Not a v1 pool config' }) });
		}
		return({ kind: 'config', decoded: { kind: 'struct', type: 'PoolConfig', fields: [
			{ name: 'version', value: integer('u8', config.version) },
			{ name: 'deposits_open', value: { kind: 'bool', value: config.depositsOpen }},
			{ name: 'unit_exp', value: integer('u8', config.unitExp) },
			{ name: 'network_id', value: integer('u64', BigInt(config.networkId)) },
			{ name: 'token', value: { kind: 'address', value: config.token }},
			{ name: 'verifier', value: { kind: 'address', value: config.verifier }},
			{ name: 'admin', value: { kind: 'address', value: config.admin }},
			{ name: 'salt', value: bytes32(config.salt) },
			{ name: 'pool_id', value: bytes32(config.poolId) }
		]}});
	}
	if (idHex === SHIELDED_POOL_TREE_ID) {
		const tree = decodeShieldedPoolTree(data);
		if (!tree) {
			return({ kind: 'tree', ...(data === null ? {} : { error: 'Not a v1 pool tree' }) });
		}
		return({ kind: 'tree', decoded: { kind: 'struct', type: 'PoolTree', fields: [
			{ name: 'leaf_count', value: integer('u64', tree.leafCount) },
			{ name: 'root_count', value: integer('u64', tree.rootCount) },
			{ name: 'latest_root', value: bytes32(latestShieldedPoolRoot(tree)) }
		]}});
	}
	if (data !== null && data.length === 1 && data[0] === 1) {
		return({ kind: 'nullifier', decoded: { kind: 'struct', type: 'Nullifier', fields: [{ name: 'spent', value: { kind: 'bool', value: true }}]}});
	}
	return({ kind: null });
}

/**
 * Totals of a pool's events, in pool units: what was deposited, withdrawn
 * and paid in fees, and how many calls of each kind ran
 */
export type ShieldedPoolTotals = {
	depositUnits: bigint;
	withdrawalUnits: bigint;
	feeUnits: bigint;
	deposits: number;
	transfers: number;
	withdrawals: number;
};

function units(attributes: readonly (readonly [string, string])[], key: string): bigint {
	const value = attributes.find(([name]) => name === key)?.[1];
	return(value !== undefined && /^\d{1,20}$/.test(value) ? BigInt(value) : 0n);
}

export function shieldedPoolTotals(events: readonly { name: string | null, attributes: readonly (readonly [string, string])[] }[], totals?: ShieldedPoolTotals): ShieldedPoolTotals {
	const sum: ShieldedPoolTotals = totals ? { ...totals } : { depositUnits: 0n, withdrawalUnits: 0n, feeUnits: 0n, deposits: 0, transfers: 0, withdrawals: 0 };
	for (const event of events) {
		const name = event.name ?? event.attributes.find(([key]) => key === 'event')?.[1] ?? null;
		switch (name) {
			case 'deposit':
				sum.deposits++;
				sum.depositUnits += units(event.attributes, 'amount');
				break;
			case 'transfer':
				sum.transfers++;
				sum.feeUnits += units(event.attributes, 'fee');
				break;
			case 'withdraw':
				sum.withdrawals++;
				sum.withdrawalUnits += units(event.attributes, 'amount');
				sum.feeUnits += units(event.attributes, 'fee');
				break;
			default:
				break;
		}
	}
	return(sum);
}
