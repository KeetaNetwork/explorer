/**
 * Contracts: their record, code, state and calls, decoded with the
 * interface their verification publishes.
 */
import { createHash } from 'node:crypto';
import { KeetaNetLib } from '@/utils/keetanet';
import type { Network } from '@/lib/network';
import { addressesIn, decodedToPlain, type DecodedValue } from '@/lib/contract/borsh';
import { decodeInstruction, decodeReturnData, matchStateAccounts, type ContractInterface, type StateAccountMatch } from '@/lib/contract/interface';
import {
	blockOperations,
	contractClient,
	isContractCall,
	isContractDeploy,
	isContractOrder,
	contractEscrowAddress,
	stapleContractOutcomes,
	type ContractCallOperation,
	type ContractCallOutcome,
	type ContractClient,
	type ContractEffect
} from '@/lib/contract/operations';
import type { ContractVerificationStatus, ContractVerifier } from '@/lib/contract/verifier';
import {
	SHIELDED_POOL_CONFIG_ID,
	SHIELDED_POOL_TREE_ID,
	decodeShieldedPoolConfig,
	decodeShieldedPoolTree,
	describeShieldedPoolCall,
	describeShieldedPoolState,
	hasShieldedPoolAccounts,
	latestShieldedPoolRoot,
	shieldedPoolBaseUnits,
	shieldedPoolTotals,
	type ShieldedPoolCallDetails,
	type ShieldedPoolConfig,
	type ShieldedPoolRecognition,
	type ShieldedPoolTotals
} from '@/lib/contract/shielded-pool';

type GenericAccount = ReturnType<typeof KeetaNetLib.lib.Account.fromPublicKeyString>;
type Block = InstanceType<typeof KeetaNetLib.lib.Block>;
type VoteStaple = InstanceType<typeof KeetaNetLib.lib.Vote.Staple>;

/**
 * Responses
 */
export type ContractRecord = {
	publicKey: string;
	codeHash: string;
	admin: string | null;
	creator: string;
	sequencer: string;
};

export type ContractCode = {
	codeHash: string;
	code: Buffer;
	/** Where the code came from: the ledger, or the block that deployed it (checked against the code hash) */
	source: 'ledger' | 'deploy-block';
};

export type Decoded = {
	/** The value as plain JSON */
	value: unknown;
	/** The value with its types, for display */
	decoded: DecodedValue;
};

export type DecodedOrError = Decoded | { error: string };

export type StateAccountDetails = {
	owner: string;
	id: string;
	version: string;
	/** Hex, `null` for an account the write deleted */
	data: string | null;
	size: number;
	kind: string | null;
	/** `layout`: a shielded pool's account, by the pool's fixed layout */
	matchedBy: StateAccountMatch['matchedBy'] | 'layout';
	seeds?: { [seedName: string]: string } | undefined;
	alsoDecodesAs?: string[] | undefined;
	value?: unknown;
	decoded?: DecodedValue | undefined;
	error?: string | undefined;
};

export type ContractEffectDetails = {
	kind: 'send';
	from: string;
	to: string;
	token: string;
	amount: string;
	external?: string | undefined;
} | {
	kind: 'setInfo';
	account: string;
	name: string;
	description: string;
	metadata: string;
} | {
	kind: 'createToken';
	contract: string;
	token: string;
	name: string;
	description: string;
	metadata: string;
} | {
	kind: 'mint';
	contract: string;
	token: string;
	to: string;
	amount: string;
} | {
	kind: 'burn';
	contract: string;
	token: string;
	amount: string;
} | {
	kind: 'payout';
	contract: string;
	payee: string;
	token: string;
	amount: string;
	external?: string | undefined;
};

export type ContractCallOutcomeDetails = {
	gasUsed: string;
	returnData: string;
	returned: DecodedOrError | null;
	reads: { owner: string, id: string, version: string, kind: string | null }[];
	writes: StateAccountDetails[];
	effects: ContractEffectDetails[];
	failure: { kind: string, message: string } | null;
};

export type ContractCallDetails = {
	voteStapleHash: string;
	block: string;
	operationIndex: number;
	date: string;
	/** The account whose block made the call */
	caller: string;
	contract: string;
	gasLimit: string;
	/** Instruction data, hex */
	data: string;
	accounts: { owner: string, id: string, writable: boolean, kind: string | null }[];
	/** Tokens the block sent the call's escrow account (or, before calls had one, the contract) before the call */
	funds: { token: string, amount: string }[];
	/** Position in the order the contract's sequencer gave, if it ordered it */
	order: number | null;
	instruction: DecodedOrError | null;
	/**
	 * The staple that ran the call, whose votes carry its outcome, and its
	 * block ordering the call; `null` until its sequencer runs it
	 */
	ranIn: { voteStapleHash: string, block: string } | null;
	/** `null` until a staple has run the call */
	outcome: ContractCallOutcomeDetails | null;
	/** What a shielded pool's call shows, `null` for other contracts */
	pool: ShieldedPoolCallDetails | null;
};

export type ShieldedPoolSummary = {
	recognizedBy: ShieldedPoolRecognition;
	config: ShieldedPoolConfig | null;
	tree: { leafCount: string, rootCount: string, latestRoot: string } | null;
	/** The pool's balance of its token (its book), base units */
	balance: string | null;
	/** Base units, from the pool's events; `null` if the client cannot list events */
	totals: {
		deposits: string;
		withdrawals: string;
		fees: string;
		depositCount: number;
		transferCount: number;
		withdrawalCount: number;
		/** `false` if only the first events were counted */
		complete: boolean;
	} | null;
};

export type ContractDeployDetails = {
	voteStapleHash: string;
	block: string;
	operationIndex: number;
	date: string;
	creator: string;
	contract: string;
	codeHash: string;
	codeSize: number;
	sequencer: string;
	admin: string | null;
};

const MAX_HISTORY_DEPTH = 50;
const MAX_STATE_LIMIT = 200;
const DEFAULT_STATE_LIMIT = 50;
/** Pages of history searched for the block that deployed a contract's code */
const MAX_DEPLOY_SEARCH_PAGES = 20;
/** Pages of a contract's history searched for the staple that ran a call */
const MAX_RUN_SEARCH_PAGES = 10;
/** Calls whose run was found, by call: a run never changes */
const MAX_CACHED_RUNS = 1000;
/** Pages of a pool's events counted for its totals */
const MAX_POOL_EVENT_PAGES = 100;
const POOL_EVENT_PAGE = 100;

/**
 * Contract code by network, contract and hash: code never changes for a
 * hash, so it is kept (the most recent few)
 */
const MAX_CACHED_CODE = 16;
const codeCache = new Map<string, ContractCode>();

function cacheCode(key: string, code: ContractCode): ContractCode {
	codeCache.delete(key);
	codeCache.set(key, code);
	while (codeCache.size > MAX_CACHED_CODE) {
		const oldest = codeCache.keys().next().value;
		if (oldest === undefined) {
			break;
		}
		codeCache.delete(oldest);
	}
	return(code);
}

function publicKey(account: GenericAccount): string {
	return(account.publicKeyString.get());
}

function sameAccount(left: GenericAccount, right: GenericAccount | string): boolean {
	return(left.comparePublicKey(right));
}

function hashHex(data: Buffer): string {
	return(createHash('sha256').update(data).digest('hex'));
}

function decoded(value: DecodedValue): Decoded {
	return({ value: decodedToPlain(value), decoded: value });
}

function decodedOrError(result: { value?: DecodedValue | undefined, error?: string | undefined } | null): DecodedOrError | null {
	if (!result) {
		return(null);
	}
	if (result.value) {
		return(decoded(result.value));
	}
	return({ error: result.error ?? 'Does not decode' });
}

function effectDetails(effect: ContractEffect): ContractEffectDetails {
	switch (effect.kind) {
		case 'send':
			return({
				kind: 'send',
				from: publicKey(effect.from),
				to: publicKey(effect.to),
				token: publicKey(effect.token),
				amount: effect.amount.toString(),
				...(effect.external !== undefined ? { external: effect.external } : {})
			});
		case 'setInfo':
			return({ kind: 'setInfo', account: publicKey(effect.account), name: effect.name, description: effect.description, metadata: effect.metadata });
		case 'createToken':
			return({ kind: 'createToken', contract: publicKey(effect.contract), token: publicKey(effect.token), name: effect.name, description: effect.description, metadata: effect.metadata });
		case 'mint':
			return({ kind: 'mint', contract: publicKey(effect.contract), token: publicKey(effect.token), to: publicKey(effect.to), amount: effect.amount.toString() });
		case 'burn':
			return({ kind: 'burn', contract: publicKey(effect.contract), token: publicKey(effect.token), amount: effect.amount.toString() });
		case 'payout':
			return({
				kind: 'payout',
				contract: publicKey(effect.contract),
				payee: publicKey(effect.payee),
				token: publicKey(effect.token),
				amount: effect.amount.toString(),
				...(effect.external !== undefined ? { external: effect.external } : {})
			});
	}
}

/**
 * A contract call, with what it needs to be described: the staple holding
 * its block, and the staple that ran it (the same one, or a later one
 * ordering it), whose votes carry its outcome
 */
type CallSite = {
	staple: VoteStaple;
	block: Block;
	operationIndex: number;
	operation: ContractCallOperation;
	funds: { token: string, amount: bigint }[];
	order: number | null;
	ranIn: { staple: VoteStaple, block: Block } | null;
	outcome: ContractCallOutcome | null;
};

function callKey(block: { toString(): string }, operationIndex: number): string {
	return(`${block.toString()}:${operationIndex}`);
}

/** The outcomes a staple's votes carry, `null` if none (or they do not decode) */
function outcomesOf(staple: VoteStaple): ContractCallOutcome[] | null {
	try {
		return(stapleContractOutcomes(staple));
	} catch {
		return(null);
	}
}

function outcomeOf(outcomes: ContractCallOutcome[] | null, key: string): ContractCallOutcome | null {
	return(outcomes?.find(candidate => callKey(candidate.block, candidate.operationIndex) === key) ?? null);
}

/**
 * The calls a staple's orderings run, by call: the block ordering each, its
 * place in that order and where the call is
 */
function stapleOrderings(staple: VoteStaple): Map<string, { block: Block, position: number, call: { block: string, operationIndex: number } }> {
	const orderings = new Map<string, { block: Block, position: number, call: { block: string, operationIndex: number } }>();
	for (const block of staple.blocks) {
		for (const operation of blockOperations(block)) {
			if (!isContractOrder(operation)) {
				continue;
			}
			operation.calls.forEach((call, position) => {
				orderings.set(callKey(call.block, call.operationIndex), { block, position, call: { block: call.block.toString(), operationIndex: call.operationIndex } });
			});
		}
	}
	return(orderings);
}

/**
 * The contract calls in a block, each with the tokens the block sent before
 * it to its escrow account (or, before calls had one, to the contract since
 * the block's last call to it)
 */
function blockCalls(block: Block): { operationIndex: number, operation: ContractCallOperation, funds: { token: string, amount: bigint }[] }[] {
	const pending = new Map<string, Map<string, bigint>>();
	const calls: { operationIndex: number, operation: ContractCallOperation, funds: { token: string, amount: bigint }[] }[] = [];

	blockOperations(block).forEach((operation, operationIndex) => {
		if (operation.type === KeetaNetLib.lib.Block.OperationType.SEND) {
			const send = operation as unknown as { to: GenericAccount, token: GenericAccount, amount: bigint };
			const to = publicKey(send.to);
			const tokens = pending.get(to) ?? new Map<string, bigint>();
			const token = publicKey(send.token);
			tokens.set(token, (tokens.get(token) ?? 0n) + send.amount);
			pending.set(to, tokens);
			return;
		}

		if (!isContractCall(operation)) {
			return;
		}

		const escrow = contractEscrowAddress(block.account, block.previous, operationIndex);
		const funds = new Map<string, bigint>();
		for (const destination of [publicKey(operation.contract), ...(escrow ? [publicKey(escrow)] : [])]) {
			for (const [token, amount] of pending.get(destination) ?? []) {
				funds.set(token, (funds.get(token) ?? 0n) + amount);
			}
			pending.delete(destination);
		}
		calls.push({ operationIndex, operation, funds: [...funds.entries()].map(([token, amount]) => ({ token, amount })) });
	});

	return(calls);
}

/**
 * The contract calls in a staple's blocks, in block and operation order,
 * each with its outcome if this staple ran it too
 */
function stapleCallSites(staple: VoteStaple): CallSite[] {
	const outcomes = outcomesOf(staple);
	const orderings = stapleOrderings(staple);

	return(staple.blocks.flatMap(block => blockCalls(block).map(({ operationIndex, operation, funds }) => {
		const key = callKey(block.hash, operationIndex);
		const outcome = outcomeOf(outcomes, key);
		const ordering = orderings.get(key);
		return({
			staple,
			block,
			operationIndex,
			operation,
			funds,
			order: ordering?.position ?? null,
			ranIn: outcome ? { staple, block: ordering?.block ?? block } : null,
			outcome
		});
	})));
}

/** The latest date of a staple's blocks */
function stapleDate(staple: VoteStaple): number {
	return(Math.max(...staple.blocks.map(block => block.date.getTime())));
}

/** The kind of a pool's own account a call names: every pool operation names only these */
function shieldedPoolAccountKind(id: Buffer): 'config' | 'tree' | 'nullifier' {
	const hex = id.toString('hex');
	if (hex === SHIELDED_POOL_CONFIG_ID) {
		return('config');
	}
	if (hex === SHIELDED_POOL_TREE_ID) {
		return('tree');
	}
	return('nullifier');
}

/**
 * Contracts on a network
 */
export class Contracts {
	readonly #network: Network;
	readonly #verifier: ContractVerifier | null;
	readonly #poolCodeHashes: Set<string>;
	readonly #interfaces = new Map<string, Promise<ContractInterface | null>>();
	readonly #records = new Map<string, Promise<ContractRecord | null>>();
	readonly #poolConfigs = new Map<string, Promise<ShieldedPoolConfig | null>>();

	constructor(network: Network, verifier: ContractVerifier | null, options: { shieldedPoolCodeHashes?: readonly string[] | undefined } = {}) {
		this.#network = network;
		this.#verifier = verifier;
		this.#poolCodeHashes = new Set((options.shieldedPoolCodeHashes ?? []).map(hash => hash.toLowerCase()));
	}

	/**
	 * The network's client, if it supports contracts
	 */
	get #client(): (ContractClient & InstanceType<typeof KeetaNetLib.Client>) | null {
		const client = this.#network.client;
		return(contractClient(client) ? client as ContractClient & typeof client : null);
	}

	/** Whether this network's client knows contracts */
	get supported(): boolean {
		return(this.#client !== null);
	}

	/** Whether a verifier is configured */
	get hasVerifier(): boolean {
		return(this.#verifier !== null);
	}

	/**
	 * A contract's record, `null` if the account is not a contract (or the
	 * client does not know contracts)
	 */
	async record(contract: string): Promise<ContractRecord | null> {
		let found = this.#records.get(contract);
		if (!found) {
			found = this.#record(contract);
			this.#records.set(contract, found);
			found.catch(() => this.#records.delete(contract));
		}
		return(await found);
	}

	async #record(contract: string): Promise<ContractRecord | null> {
		const client = this.#client;
		if (!client) {
			return(null);
		}

		const record = await client.getContract(contract);
		if (!record) {
			return(null);
		}

		return({
			publicKey: contract,
			codeHash: record.codeHash.toLowerCase(),
			admin: record.admin ? publicKey(record.admin) : null,
			creator: publicKey(record.creator),
			sequencer: publicKey(record.sequencer)
		});
	}

	/**
	 * A page of the staples that touch a contract, most recent first
	 */
	async history(contract: string, options: { startBlock?: string | undefined, depth?: number | undefined } = {}): Promise<{ staples: VoteStaple[], nextCursor: string | null }> {
		const depth = Math.max(1, Math.min(options.depth ?? 20, MAX_HISTORY_DEPTH));
		const history = await this.#network.client.getHistory(contract, { depth, ...(options.startBlock ? { startBlocksHash: options.startBlock } : {}) });
		const staples = history.map(({ voteStaple }) => voteStaple);
		const nextCursor = staples.length < depth ? null : staples.at(-1)?.blocksHash.toString() ?? null;
		return({ staples, nextCursor });
	}

	/**
	 * A contract's code: from the ledger, or, if the representative cannot
	 * serve it, from the block that deployed it (if its hash is the one the
	 * ledger records)
	 */
	async code(contract: string): Promise<ContractCode | null> {
		const client = this.#client;
		if (!client) {
			return(null);
		}

		const record = await this.record(contract);
		if (!record) {
			return(null);
		}

		const key = `${this.#network.networkId}:${contract}:${record.codeHash}`;
		const cached = codeCache.get(key);
		if (cached) {
			return(cached);
		}

		try {
			const code = await client.getContractCode(contract);
			if (!code) {
				return(null);
			}
			/*
			 * The hash of the bytes served, not the one claimed with them: a
			 * representative (or a custom host for the same network) could
			 * claim the ledger's hash for other code, which would then be
			 * cached and served as this contract's
			 */
			const codeHash = hashHex(code.code);
			const found: ContractCode = { codeHash, code: code.code, source: 'ledger' };
			return(codeHash === record.codeHash ? cacheCode(key, found) : found);
		} catch (error) {
			const deployed = await this.#deployedCode(contract, record.codeHash);
			if (!deployed) {
				throw(error);
			}
			return(cacheCode(key, { codeHash: record.codeHash, code: deployed, source: 'deploy-block' }));
		}
	}

	async #deployedCode(contract: string, codeHash: string): Promise<Buffer | null> {
		let startBlock: string | undefined;
		for (let page = 0; page < MAX_DEPLOY_SEARCH_PAGES; page++) {
			const { staples, nextCursor } = await this.history(contract, { startBlock, depth: MAX_HISTORY_DEPTH });
			for (const staple of staples) {
				for (const block of staple.blocks) {
					for (const operation of blockOperations(block)) {
						if (isContractDeploy(operation) && sameAccount(operation.contract, contract) && hashHex(operation.code) === codeHash) {
							return(operation.code);
						}
					}
				}
			}
			if (!nextCursor) {
				return(null);
			}
			startBlock = nextCursor;
		}
		return(null);
	}

	/**
	 * The contract's deployments in a page of its history
	 */
	deploymentsIn(contract: string, staples: VoteStaple[]): ContractDeployDetails[] {
		return(staples.flatMap(staple => staple.blocks.flatMap(block => blockOperations(block).flatMap((operation, operationIndex) => {
			if (!isContractDeploy(operation) || !sameAccount(operation.contract, contract)) {
				return([]);
			}
			return([{
				voteStapleHash: staple.blocksHash.toString(),
				block: block.hash.toString(),
				operationIndex,
				date: block.date.toISOString(),
				creator: publicKey(block.account),
				contract,
				codeHash: hashHex(operation.code),
				codeSize: operation.code.length,
				sequencer: publicKey(operation.sequencer),
				admin: operation.admin ? publicKey(operation.admin) : null
			}]);
		}))));
	}

	/**
	 * The verifier's result for a contract, `null` if no verifier is
	 * configured
	 */
	async verification(contract: string): Promise<ContractVerificationStatus | null> {
		if (!this.#verifier) {
			return(null);
		}
		return(await this.#verifier.status(contract));
	}

	get verifier(): ContractVerifier | null {
		return(this.#verifier);
	}

	/**
	 * The interface of a contract's current code: from its verification,
	 * if the code verified is the code deployed
	 */
	async interfaceOf(contract: string): Promise<ContractInterface | null> {
		let found = this.#interfaces.get(contract);
		if (!found) {
			found = this.#interfaceOf(contract);
			this.#interfaces.set(contract, found);
		}
		return(await found);
	}

	async #interfaceOf(contract: string): Promise<ContractInterface | null> {
		if (!this.#verifier) {
			return(null);
		}

		const [record, status] = await Promise.all([
			this.record(contract),
			this.#verifier.status(contract).catch(() => null)
		]);
		const verification = status?.verification;
		if (!record || !verification || verification.codeHash.toLowerCase() !== record.codeHash) {
			return(null);
		}
		return(verification.interface);
	}

	/**
	 * One of a contract's state accounts, `null` if it does not exist
	 */
	async #stateAccount(contract: string, id: string): Promise<Buffer | null> {
		const client = this.#client;
		if (!client) {
			return(null);
		}
		if (client.getContractState) {
			return((await client.getContractState(contract, id)).data);
		}
		const before = (BigInt(`0x${id}`) - 1n).toString(16).padStart(64, '0');
		const [state] = await client.listContractState(contract, { startAfter: before, limit: 1 });
		return(state && state.id.toString('hex') === id ? state.data : null);
	}

	async #poolConfig(contract: string): Promise<ShieldedPoolConfig | null> {
		let found = this.#poolConfigs.get(contract);
		if (!found) {
			found = this.#stateAccount(contract, SHIELDED_POOL_CONFIG_ID).then(decodeShieldedPoolConfig, () => null);
			this.#poolConfigs.set(contract, found);
		}
		return(await found);
	}

	/**
	 * Whether a contract is a shielded pool: its code hash is a configured
	 * pool's, or its config account is a v1 pool config. `marked` is
	 * whether to read the config account of a contract whose code hash is
	 * not configured (a call naming the pool's config account is marked).
	 */
	async shieldedPool(contract: string, marked = true): Promise<{ recognizedBy: ShieldedPoolRecognition, config: ShieldedPoolConfig | null } | null> {
		if (!this.#client) {
			return(null);
		}
		const record = await this.record(contract).catch(() => null);
		if (!record) {
			return(null);
		}
		const byHash = this.#poolCodeHashes.has(record.codeHash);
		if (!byHash && !marked) {
			return(null);
		}
		const config = await this.#poolConfig(contract);
		if (byHash) {
			return({ recognizedBy: 'code-hash', config });
		}
		return(config ? { recognizedBy: 'abi-marker', config } : null);
	}

	#describePoolStates(owner: string, accounts: { id: Buffer, version: bigint, data: Buffer | null }[]): StateAccountDetails[] {
		return(accounts.map(account => {
			const match = describeShieldedPoolState(account.id, account.data);
			return({
				owner,
				id: account.id.toString('hex'),
				version: account.version.toString(),
				data: account.data === null ? null : account.data.toString('hex'),
				size: account.data?.length ?? 0,
				kind: match.kind,
				matchedBy: match.kind ? 'layout' : null,
				...(match.decoded ? { value: decodedToPlain(match.decoded), decoded: match.decoded } : {}),
				...(match.error ? { error: match.error } : {})
			});
		}));
	}

	async #poolTotals(contract: string): Promise<{ totals: ShieldedPoolTotals, complete: boolean } | null> {
		const client = this.#client;
		if (!client?.listContractEvents) {
			return(null);
		}
		let totals = shieldedPoolTotals([]);
		let after: string | null = null;
		for (let page = 0; page < MAX_POOL_EVENT_PAGES; page++) {
			const result: { events: { reporter: GenericAccount, name: string | null, attributes: [string, string][] }[], after: string | null } = await client.listContractEvents(contract, { after, limit: POOL_EVENT_PAGE });
			totals = shieldedPoolTotals(result.events.filter(event => sameAccount(event.reporter, contract)), totals);
			if (result.events.length < POOL_EVENT_PAGE || result.after === null) {
				return({ totals, complete: true });
			}
			after = result.after;
		}
		return({ totals, complete: false });
	}

	/**
	 * A shielded pool's public figures: its config, leaf count and latest
	 * root, its book and what was deposited, withdrawn and paid in fees;
	 * `null` if the contract is not a pool
	 */
	async shieldedPoolSummary(contract: string): Promise<ShieldedPoolSummary | null> {
		const pool = await this.shieldedPool(contract);
		if (!pool) {
			return(null);
		}
		const { config } = pool;
		const [treeData, balance, counted] = await Promise.all([
			this.#stateAccount(contract, SHIELDED_POOL_TREE_ID).catch(() => null),
			config ? this.#network.client.getBalance(contract, config.token).then(amount => amount.toString(), () => null) : null,
			config ? this.#poolTotals(contract).catch(() => null) : null
		]);
		const tree = decodeShieldedPoolTree(treeData);
		const base = (units: bigint) => config ? shieldedPoolBaseUnits(units, config.unitExp).toString() : units.toString();

		return({
			recognizedBy: pool.recognizedBy,
			config,
			tree: tree ? { leafCount: tree.leafCount.toString(), rootCount: tree.rootCount.toString(), latestRoot: latestShieldedPoolRoot(tree) } : null,
			balance,
			totals: counted ? {
				deposits: base(counted.totals.depositUnits),
				withdrawals: base(counted.totals.withdrawalUnits),
				fees: base(counted.totals.feeUnits),
				depositCount: counted.totals.deposits,
				transferCount: counted.totals.transfers,
				withdrawalCount: counted.totals.withdrawals,
				complete: counted.complete
			} : null
		});
	}

	/**
	 * Describe state accounts, matching each to a kind of account of the
	 * contract's interface
	 */
	describeStateAccounts(
		owner: string,
		accounts: { id: Buffer, version: bigint, data: Buffer | null }[],
		contractInterface: ContractInterface | null,
		candidates: string[]
	): StateAccountDetails[] {
		const matches = contractInterface
			? matchStateAccounts(contractInterface, accounts, [...new Set(candidates)])
			: accounts.map((): StateAccountMatch => ({ kind: null, matchedBy: null }));

		return(accounts.map((account, index) => {
			const match = matches[index];
			return({
				owner,
				id: account.id.toString('hex'),
				version: account.version.toString(),
				data: account.data === null ? null : account.data.toString('hex'),
				size: account.data?.length ?? 0,
				kind: match.kind,
				matchedBy: match.matchedBy,
				...(match.seeds ? { seeds: match.seeds } : {}),
				...(match.alsoDecodesAs ? { alsoDecodesAs: match.alsoDecodesAs } : {}),
				...(match.decoded ? { value: decodedToPlain(match.decoded), decoded: match.decoded } : {}),
				...(match.error ? { error: match.error } : {})
			});
		}));
	}

	/**
	 * Accounts likely to be address seeds of a contract's state: the
	 * contract and its record's accounts, and the callers (and accounts
	 * their instructions name) of its recent calls
	 */
	async #stateCandidates(contract: string, record: ContractRecord, contractInterface: ContractInterface): Promise<string[]> {
		const candidates = [contract, record.creator, record.sequencer, ...(record.admin ? [record.admin] : [])];
		try {
			const { staples } = await this.history(contract, { depth: MAX_HISTORY_DEPTH });
			for (const site of staples.flatMap(stapleCallSites)) {
				if (!sameAccount(site.operation.contract, contract)) {
					continue;
				}
				candidates.push(publicKey(site.block.account));
				const instruction = decodeInstruction(contractInterface, site.operation.data);
				if (instruction?.value) {
					candidates.push(...addressesIn(instruction.value));
				}
			}
		} catch {
			/* Without history, the record's accounts and decoding by type remain */
		}
		return(candidates);
	}

	/**
	 * A page of a contract's state accounts, in id order, decoded
	 */
	async state(contract: string, options: { startAfter?: string | undefined, limit?: number | undefined } = {}): Promise<{ states: StateAccountDetails[], nextCursor: string | null, interfaceKnown: boolean } | null> {
		const client = this.#client;
		if (!client) {
			return(null);
		}

		const record = await this.record(contract);
		if (!record) {
			return(null);
		}

		const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_STATE_LIMIT, MAX_STATE_LIMIT));
		const [states, pool] = await Promise.all([
			client.listContractState(contract, { limit, ...(options.startAfter ? { startAfter: options.startAfter } : {}) }),
			this.shieldedPool(contract).catch(() => null)
		]);
		if (pool) {
			const described = this.#describePoolStates(contract, states);
			return({ states: described, nextCursor: states.length < limit ? null : described.at(-1)?.id ?? null, interfaceKnown: true });
		}

		const contractInterface = await this.interfaceOf(contract);

		const candidates = contractInterface ? await this.#stateCandidates(contract, record, contractInterface) : [];
		const described = this.describeStateAccounts(contract, states, contractInterface, candidates);
		const nextCursor = states.length < limit ? null : described.at(-1)?.id ?? null;

		return({ states: described, nextCursor, interfaceKnown: contractInterface !== null });
	}

	/**
	 * Describe a call: its instruction and outcome, decoded with its
	 * contract's interface
	 */
	async #describeCall(site: CallSite): Promise<ContractCallDetails> {
		const { block, operation, outcome } = site;
		const contract = publicKey(operation.contract);
		const caller = publicKey(block.account);
		const marked = hasShieldedPoolAccounts(contract, operation.accounts.map(account => ({ owner: publicKey(account.owner), id: account.id.toString('hex') })));
		const pool = await this.shieldedPool(contract, marked).catch(() => null);
		const contractInterface = pool ? null : await this.interfaceOf(contract).catch(() => null);

		const instructionResult = contractInterface ? decodeInstruction(contractInterface, operation.data) : null;
		const instruction = decodedOrError(instructionResult);

		const candidates = [caller, contract, ...(instructionResult?.value ? addressesIn(instructionResult.value) : [])];
		const kindOf = (accounts: { owner: GenericAccount, id: Buffer }[]): (string | null)[] => {
			if (pool) {
				return(accounts.map(account => sameAccount(account.owner, contract) ? shieldedPoolAccountKind(account.id) : null));
			}
			if (!contractInterface) {
				return(accounts.map(() => null));
			}
			const own = accounts.map(account => ({ id: account.id, data: null, owned: sameAccount(account.owner, contract) }));
			const matches = matchStateAccounts(contractInterface, own.map(({ id }) => ({ id, data: null })), candidates);
			return(matches.map((match, index) => own[index].owned ? match.kind : null));
		};

		const accountKinds = kindOf(operation.accounts);

		let outcomeDetails: ContractCallOutcomeDetails | null = null;
		if (outcome) {
			const readKinds = kindOf(outcome.reads);
			const writes = outcome.writes.map(write => {
				const owner = publicKey(write.owner);
				if (pool && sameAccount(write.owner, contract)) {
					return(this.#describePoolStates(owner, [{ id: write.id, version: write.version, data: write.data ?? null }])[0]);
				}
				const ownInterface = sameAccount(write.owner, contract) ? contractInterface : null;
				return(this.describeStateAccounts(owner, [{ id: write.id, version: write.version, data: write.data ?? null }], ownInterface, candidates)[0]);
			});

			outcomeDetails = {
				gasUsed: outcome.gasUsed.toString(),
				returnData: outcome.returnData.toString('hex'),
				returned: contractInterface ? decodedOrError(decodeReturnData(contractInterface, instructionResult?.value, outcome.returnData)) : null,
				reads: outcome.reads.map((read, index) => ({ owner: publicKey(read.owner), id: read.id.toString('hex'), version: read.version.toString(), kind: readKinds[index] })),
				writes,
				effects: outcome.effects.map(effectDetails),
				failure: outcome.failure ? { kind: outcome.failure.kind, message: outcome.failure.message } : null
			};
		}

		return({
			voteStapleHash: site.staple.blocksHash.toString(),
			block: block.hash.toString(),
			operationIndex: site.operationIndex,
			date: block.date.toISOString(),
			caller,
			contract,
			gasLimit: operation.gasLimit.toString(),
			data: operation.data.toString('hex'),
			accounts: operation.accounts.map((account, index) => ({ owner: publicKey(account.owner), id: account.id.toString('hex'), writable: account.writable, kind: accountKinds[index] })),
			funds: site.funds.map(({ token, amount }) => ({ token, amount: amount.toString() })),
			order: site.order,
			instruction,
			ranIn: site.ranIn ? { voteStapleHash: site.ranIn.staple.blocksHash.toString(), block: site.ranIn.block.hash.toString() } : null,
			outcome: outcomeDetails,
			pool: pool ? describeShieldedPoolCall({
				contract,
				caller,
				data: operation.data,
				funds: site.funds,
				outcome: outcome && !outcome.failure ? { writes: outcome.writes.map(write => ({ owner: publicKey(write.owner), id: write.id, data: write.data ?? null })) } : null,
				config: pool.config,
				recognizedBy: pool.recognizedBy
			}) : null
		});
	}

	/**
	 * Every contract call a staple holds or runs: the calls in its blocks,
	 * then the calls its orderings run from earlier staples (each with the
	 * outcome this staple's votes carry), in the order they ran
	 */
	async #stapleSites(staple: VoteStaple): Promise<CallSite[]> {
		const held = stapleCallSites(staple);
		const heldKeys = new Set(held.map(site => callKey(site.block.hash, site.operationIndex)));
		const outcomes = outcomesOf(staple);

		const ran = await Promise.all([...stapleOrderings(staple).entries()].filter(([key]) => !heldKeys.has(key)).map(async ([key, ordering]): Promise<CallSite | null> => {
			const callStaple = await this.#network.client.getVoteStaple(ordering.call.block).catch(() => null);
			const callBlock = callStaple?.blocks.find(block => block.hash.toString() === ordering.call.block);
			const call = callBlock ? blockCalls(callBlock).find(entry => entry.operationIndex === ordering.call.operationIndex) : undefined;
			if (!callStaple || !callBlock || !call) {
				return(null);
			}
			return({ staple: callStaple, block: callBlock, ...call, order: ordering.position, ranIn: { staple, block: ordering.block }, outcome: outcomeOf(outcomes, key) });
		}));

		return([...held, ...ran.filter(site => site !== null)]);
	}

	readonly #runs = new Map<string, { staple: VoteStaple, block: Block, position: number }>();

	/**
	 * A call with the staple that ran it, if its own did not: the one with
	 * the ordering on the contract's chain naming it, found in the
	 * contract's history back to the call
	 */
	async #withRun(site: CallSite): Promise<CallSite> {
		if (site.ranIn) {
			return(site);
		}

		const key = callKey(site.block.hash, site.operationIndex);
		let run = this.#runs.get(key) ?? null;
		const contract = publicKey(site.operation.contract);
		let startBlock: string | undefined;
		for (let page = 0; run === null && page < MAX_RUN_SEARCH_PAGES; page++) {
			const { staples, nextCursor } = await this.history(contract, { depth: MAX_HISTORY_DEPTH, startBlock });
			for (const staple of staples) {
				const ordering = stapleOrderings(staple).get(key);
				if (ordering) {
					run = { staple, block: ordering.block, position: ordering.position };
					break;
				}
			}
			const oldest = staples.at(-1);
			if (!nextCursor || !oldest || stapleDate(oldest) < site.block.date.getTime()) {
				break;
			}
			startBlock = nextCursor;
		}

		if (run === null) {
			return(site);
		}
		if (this.#runs.size >= MAX_CACHED_RUNS) {
			this.#runs.clear();
		}
		this.#runs.set(key, run);
		return({ ...site, order: run.position, ranIn: { staple: run.staple, block: run.block }, outcome: outcomeOf(outcomesOf(run.staple), key) });
	}

	/**
	 * A page of a contract's calls, most recent first, with the deployments
	 * in the same page of history. A call is listed where it ran, or, until
	 * it runs, where it was made.
	 */
	async calls(contract: string, options: { startBlock?: string | undefined, depth?: number | undefined } = {}): Promise<{ calls: ContractCallDetails[], deployments: ContractDeployDetails[], nextCursor: string | null } | null> {
		if (!this.supported) {
			return(null);
		}

		const { staples, nextCursor } = await this.history(contract, options);
		const sites = await Promise.all(staples.map(async staple => {
			const stapleHash = staple.blocksHash.toString();
			const calls = await Promise.all((await this.#stapleSites(staple)).filter(site => sameAccount(site.operation.contract, contract)).map(site => this.#withRun(site)));
			/* A staple's calls to this contract that it ran or, until they run, holds, in the order they ran */
			const listed = calls.filter(site => site.ranIn === null || site.ranIn.staple.blocksHash.toString() === stapleHash);
			return(listed.sort((left, right) => (left.order ?? Infinity) - (right.order ?? Infinity)).reverse());
		}));

		return({
			calls: await Promise.all(sites.flat().map(site => this.#describeCall(site))),
			deployments: this.deploymentsIn(contract, staples),
			nextCursor
		});
	}

	/**
	 * The contract calls in the staple holding a block, in order: those in
	 * its blocks and those it ran, each with its outcome wherever it ran
	 */
	async stapleCalls(blockhash: string): Promise<{ voteStapleHash: string, calls: ContractCallDetails[], hasOutcomes: boolean } | null> {
		const staple = await this.#network.client.getVoteStaple(blockhash);
		if (!staple) {
			return(null);
		}

		const sites = await Promise.all((await this.#stapleSites(staple)).map(site => this.#withRun(site)));
		return({
			voteStapleHash: staple.blocksHash.toString(),
			calls: await Promise.all(sites.map(site => this.#describeCall(site))),
			hasOutcomes: sites.some(site => site.outcome !== null)
		});
	}
}
