import { describe, expect, test } from 'vitest';
import { renderToStringAsync } from 'preact-render-to-string';
import type { ComponentChildren } from 'preact';
import { QueryClient, QueryClientProvider } from '@preact-signals/query';
import * as Anchor from '@keetanetwork/anchor';
import { SHIELDED_POOL_CONFIG_ID, SHIELDED_POOL_TREE_ID, type ContractCallDetails, type ShieldedPoolCallDetails, type ShieldedPoolSummary } from '@keetanetwork/explorer-client';
import { ClientContext } from '@/providers/ClientProvider';
import type { ExplorerClientSDK } from '@/libs/explorer-sdk';
import { serializeContractOperation, type ContractCallJSON } from '@/helpers/contract';
import type { Operation } from '@/hooks/useTransactions';
import { TransactionsTable } from '@/components/Transactions/TransactionsTable';
import { BlockOperations } from '@/app/block/[blockhash]/BlockOperations';
import { ContractCallList } from './ContractCallList';
import { ShieldedPoolSummaryView } from './ShieldedPool';

const SEED = '4f'.repeat(32);

function account(index: number): string {
	return(Anchor.KeetaNet.lib.Account.fromSeed(SEED, index).publicKeyString.get());
}

function tokenAccount(): string {
	const { baseToken } = Anchor.KeetaNet.lib.Account.generateBaseAddresses(0x54455354n);
	return(baseToken.publicKeyString.get());
}

const pool = account(0);
const relayer = account(1);
const depositor = account(2);
const recipient = account(3);
const admin = account(4);
const verifier = account(5);
const token = tokenAccount();

const NULLIFIER_0 = '11'.repeat(32);
const NULLIFIER_1 = '12'.repeat(32);
const COMMITMENT_0 = '13'.repeat(32);

function poolAccounts(op: string) {
	const base = [{ owner: pool, id: SHIELDED_POOL_CONFIG_ID, writable: false, kind: 'config' }, { owner: pool, id: SHIELDED_POOL_TREE_ID, writable: true, kind: 'tree' }];
	if (op === 'transfer' || op === 'withdraw') {
		return([...base, { owner: pool, id: NULLIFIER_0, writable: true, kind: 'nullifier' }, { owner: pool, id: NULLIFIER_1, writable: true, kind: 'nullifier' }]);
	}
	return(base);
}

function call(pool_: ShieldedPoolCallDetails, overrides: Partial<ContractCallDetails> = {}): ContractCallDetails {
	const op = pool_.op;
	const caller = op === 'deposit' ? depositor : op === 'init' || op === 'setDeposits' ? admin : relayer;
	const spend = op === 'transfer' || op === 'withdraw';
	return({
		voteStapleHash: 'aa'.repeat(32),
		block: 'bb'.repeat(32),
		operationIndex: 1,
		date: new Date().toISOString(),
		caller,
		contract: pool,
		gasLimit: spend ? '8500000' : '200000',
		data: `0${op === 'transfer' ? 2 : 3}${'00'.repeat(32)}${NULLIFIER_0}${NULLIFIER_1}${COMMITMENT_0}`,
		accounts: poolAccounts(op),
		funds: op === 'deposit' ? [{ token, amount: '5000000000' }] : [],
		order: 0,
		instruction: null,
		ranIn: { voteStapleHash: 'cc'.repeat(32), block: 'dd'.repeat(32) },
		outcome: {
			gasUsed: spend ? '4612345' : '61000',
			returnData: '',
			returned: null,
			reads: [],
			writes: spend ? [
				{ owner: pool, id: NULLIFIER_0, version: '1', data: '01', size: 1, kind: 'nullifier', matchedBy: 'layout' },
				{ owner: pool, id: NULLIFIER_1, version: '1', data: '01', size: 1, kind: 'nullifier', matchedBy: 'layout' }
			] : [],
			effects: [
				...(op === 'withdraw' ? [{ kind: 'send' as const, from: pool, to: recipient, token, amount: '12000000000' }] : []),
				...(spend ? [{ kind: 'send' as const, from: pool, to: relayer, token, amount: '2000000000', external: 'KEETA POOL' }] : [])
			],
			failure: null
		},
		pool: pool_,
		...overrides
	});
}

const spendFields = {
	submitter: relayer,
	hasRelayer: true,
	feeUnits: '2',
	fee: { token, amount: '2000000000' },
	nullifiers: 2 as const,
	commitments: 2 as const,
	anchorAge: 3,
	expiry: new Date(Date.now() + 300_000).toISOString(),
	proofBytes: 46_100
};

const calls = {
	init: call({ recognizedBy: 'code-hash', op: 'init', admin, token, verifier, unitExp: 9 }),
	deposit: call({ recognizedBy: 'code-hash', op: 'deposit', depositor, amount: { token, amount: '5000000000' }, leaf: '7', commitments: 1 }),
	transfer: call({ recognizedBy: 'code-hash', op: 'transfer', ...spendFields }),
	withdraw: call({ recognizedBy: 'code-hash', op: 'withdraw', ...spendFields, recipient, amountUnits: '12', amount: { token, amount: '12000000000' }}),
	setDeposits: call({ recognizedBy: 'code-hash', op: 'setDeposits', admin, open: false }),
	unknown: call({ recognizedBy: 'abi-marker', op: 'unknown', error: 'Unknown pool operation 9' })
};

function Providers({ children }: { children: ComponentChildren }) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false }}});
	queryClient.setQueryData(['token', token, 'details'], { token: { decimalPlaces: 9, currencyCode: 'KTA' }});
	const sdk = { value: {} as ExplorerClientSDK };
	return(<QueryClientProvider client={queryClient}>
		<ClientContext.Provider value={{ sdk: sdk as never, updateNetworkConfig: async () => {} }}>
			{children}
		</ClientContext.Provider>
	</QueryClientProvider>);
}

/** What a reader sees of a render: its text, its tooltips, and the accounts it links */
async function view(node: ComponentChildren) {
	const html = await renderToStringAsync(<Providers>{node}</Providers>);
	const text = html.replace(/<[^>]*>/g, ' ').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
	const titles = [...html.matchAll(/title="([^"]*)"/g)].map(match => match[1]).filter(title => title !== 'Copy to clipboard');
	const linked = new Set([...html.matchAll(/href="\/(?:account|token|storage)\/(keeta_[a-z0-9]+)"/g)].map(match => match[1]));
	return({ html, text, titles, linked });
}

const SENDER_OR_RECIPIENT = /\b(from|to|sender|senders|recipient|recipients|sent|received|receiver|payer|payee|funded|related)\b/i;

describe('pool calls on contract and block pages', () => {
	test('a transfer names its relayer and fee, and suggests no sender or recipient', async () => {
		const { text, titles, linked, html } = await view(<ContractCallList calls={[calls.transfer]} showContract />);
		expect(text).toContain('Shielded transfer');
		expect(text).toContain('Relayer');
		expect(text).toContain('2 nullifiers, 2 commitments');
		expect(text).toContain('2 KTA');
		expect(text).toContain('3 roots old');
		expect(text).not.toMatch(SENDER_OR_RECIPIENT);
		for (const title of titles) {
			expect(title).not.toMatch(SENDER_OR_RECIPIENT);
		}
		expect(linked).toEqual(new Set([relayer, pool]));
		for (const hidden of [NULLIFIER_0, NULLIFIER_1, COMMITMENT_0, NULLIFIER_0.slice(0, 12)]) {
			expect(html).not.toContain(hidden);
		}
	});

	test('a transfer with no relayer names its submitter, still no sender', async () => {
		const { text, linked } = await view(<ContractCallList calls={[call({ recognizedBy: 'code-hash', op: 'transfer', ...spendFields, submitter: depositor, hasRelayer: false, fee: null, feeUnits: '0' })]} />);
		expect(text).toContain('Submitter');
		expect(text).not.toMatch(SENDER_OR_RECIPIENT);
		expect(linked).toEqual(new Set([depositor]));
	});

	test('a failed or unrun transfer suggests no sender or recipient either', async () => {
		const failed = call(calls.transfer.pool!, { outcome: { ...calls.transfer.outcome!, writes: [], effects: [], failure: { kind: 'contract', message: 'pool: unknown root' }}});
		const unrun = call(calls.transfer.pool!, { outcome: null, ranIn: null });
		const { text, titles } = await view(<ContractCallList calls={[failed, unrun]} />);
		expect(text).toContain('pool: unknown root');
		expect(text).toContain('Not run yet');
		expect(text).not.toMatch(SENDER_OR_RECIPIENT);
		for (const title of titles) {
			expect(title).not.toMatch(SENDER_OR_RECIPIENT);
		}
	});

	test('a withdrawal shows its recipient and amount, and nothing about where the funds came from', async () => {
		const { text, linked } = await view(<ContractCallList calls={[calls.withdraw]} />);
		expect(text).toContain('Shielded withdrawal');
		expect(text).toContain('Recipient');
		expect(text).toContain('12 KTA');
		expect(text).toContain('Relayer');
		expect(text).not.toMatch(/\b(from|sender|source|funded|deposit|depositor|related)\b/i);
		expect(linked).toEqual(new Set([recipient, relayer]));
	});

	test('a deposit shows its depositor, amount, leaf and one commitment', async () => {
		const { text, linked } = await view(<ContractCallList calls={[calls.deposit]} />);
		expect(text).toContain('Shielded deposit');
		expect(text).toContain('Depositor');
		expect(text).toContain('5 KTA');
		expect(text).toContain('1 commitment');
		expect(text).toContain('Leaf 7');
		expect(text).not.toMatch(/\b(owner|recipient|to|related|spent by|withdrawn)\b/i);
		expect(linked).toEqual(new Set([depositor]));
	});

	test('admin calls and calls that do not decode are labelled', async () => {
		const { text, linked } = await view(<ContractCallList calls={[calls.init, calls.setDeposits, calls.unknown]} />);
		expect(text).toContain('Pool initialized');
		expect(text).toContain('10^9 base units');
		expect(text).toContain('Deposits closed');
		expect(text).toContain('Pool call that does not decode');
		expect(text).toContain('Pool layout only');
		expect(linked).toEqual(new Set([admin, token, verifier]));
	});
});

function serializedCall(op: number): ContractCallJSON {
	const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map(byte => parseInt(byte, 16)));
	const serialized = serializeContractOperation({
		type: 10,
		contract: pool,
		accounts: [
			{ owner: pool, id: bytes(SHIELDED_POOL_CONFIG_ID), writable: false },
			{ owner: pool, id: bytes(SHIELDED_POOL_TREE_ID), writable: true },
			{ owner: pool, id: bytes(NULLIFIER_0), writable: true },
			{ owner: pool, id: bytes(NULLIFIER_1), writable: true }
		],
		data: bytes(`0${op}${NULLIFIER_0}${COMMITMENT_0}`),
		gasLimit: 8_500_000n
	});
	if (serialized?.name !== 'CONTRACT_CALL') {
		throw(new Error('Not a contract call'));
	}
	return(serialized);
}

describe('pool calls in account and block tables', () => {
	test('a call is marked as a pool call by its accounts', async () => {
		expect(serializedCall(2).shieldedPool).toBe('transfer');
		expect(serializedCall(3).shieldedPool).toBe('withdraw');
		expect(serializedCall(1).shieldedPool).toBe('deposit');
		const other = serializeContractOperation({ type: 10, contract: pool, accounts: [{ owner: relayer, id: new Uint8Array(32), writable: true }], data: new Uint8Array([2]), gasLimit: 1n });
		expect(other?.name === 'CONTRACT_CALL' ? other.shieldedPool : undefined).toBe(null);
	});

	test('a relayer\'s account lists its spends as submitted pool calls, not payments', async () => {
		const rows = [2, 3].map(op => ({
			type: 'UNKNOWN',
			block: { $hash: 'ee'.repeat(32), date: new Date().toISOString(), account: relayer },
			operation: serializedCall(op)
		}) as unknown as Operation);
		const { html, text, linked } = await view(<TransactionsTable operations={rows} />);
		const body = html.slice(html.indexOf('Submitted pool call'));
		expect(text.match(/Submitted pool call/g)).toHaveLength(2);
		expect(text).not.toContain('CONTRACT_CALL');
		expect(linked).toEqual(new Set([pool]));
		expect(body).not.toContain(relayer);
	});

	test('a deposit lists its depositor', async () => {
		const row = { type: 'UNKNOWN', block: { $hash: 'ee'.repeat(32), date: new Date().toISOString(), account: depositor }, operation: serializedCall(1) } as unknown as Operation;
		const { text, linked } = await view(<TransactionsTable operations={[row]} />);
		expect(text).toContain('Pool deposit');
		expect(linked).toEqual(new Set([depositor, pool]));
	});

	test('a block shows a pool call without its data', async () => {
		const block = { operations: [{ type: 'UNKNOWN', operation: serializedCall(2) }]} as unknown as Parameters<typeof BlockOperations>[0]['block'];
		const { html, text, linked } = await view(<BlockOperations block={block} />);
		expect(text).toContain('Submitted pool call');
		expect(text).not.toContain('CONTRACT_CALL');
		expect(html).not.toContain(NULLIFIER_0.slice(0, 6));
		expect(linked).toEqual(new Set([pool]));
	});
});

describe('pool page', () => {
	test('shows the book and totals, and no per-account figures', async () => {
		const summary: ShieldedPoolSummary = {
			recognizedBy: 'code-hash',
			config: { version: 1, depositsOpen: true, unitExp: 9, networkId: '1413829460', token, verifier, admin, salt: '07'.repeat(32), poolId: '08'.repeat(32) },
			tree: { leafCount: '42', rootCount: '30', latestRoot: '99'.repeat(32) },
			balance: '288000000000',
			totals: { deposits: '300000000000', withdrawals: '10000000000', fees: '2000000000', depositCount: 150, transferCount: 5, withdrawalCount: 1, complete: true }
		};
		const { text, linked } = await view(<ShieldedPoolSummaryView summary={summary} />);
		expect(text).toContain('288 KTA');
		expect(text).toContain('300 KTA');
		expect(text).toContain('in 150 deposits');
		expect(text).toContain('10 KTA');
		expect(text).toContain('Leaves 42');
		expect(text).not.toMatch(SENDER_OR_RECIPIENT);
		expect(linked).toEqual(new Set([token, verifier, admin]));
	});
});
