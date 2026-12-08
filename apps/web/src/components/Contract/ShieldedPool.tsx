import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import type { ComponentChildren } from 'preact';
import { useQuery } from '@preact-signals/query';
import { twMerge } from 'tailwind-merge';
import { Typography } from '@keetanetwork/web-ui';
import { Numeric } from '@keetanetwork/web-ui/helpers/Numeric';
import type { ContractCallDetails, ExplorerContractsSDK, ShieldedPoolAmount, ShieldedPoolCallDetails, ShieldedPoolOpName, ShieldedPoolRecognition, ShieldedPoolSpendDetails, ShieldedPoolSummary } from '@keetanetwork/explorer-client';
import { TextAccountLink } from '@/components/TextAccountLink';
import { TextBlockLink } from '@/components/TextBlockLink';
import { CardContainer } from '@/components/CardContainer';
import TokenAmount from '@/components/TokenAmount';
import { formatBytes, formatInteger } from '@/helpers/contract';
import { HexValue, StatusPill } from './ContractCallList';

dayjs.extend(relativeTime);

/*
 * A shielded pool's calls show only public data: a deposit's depositor and
 * amount, a withdrawal's recipient and amount, a spend's relayer (the
 * account that submitted it and paid its fees) and fee, and how many
 * nullifiers and commitments a call adds. Nothing here names a sender or
 * recipient of a transfer, or relates a spend to a deposit or an account.
 */

type PoolOp = ShieldedPoolOpName | 'unknown';

/** The title of a pool call */
export function shieldedPoolCallTitle(pool: ShieldedPoolCallDetails): string {
	switch (pool.op) {
		case 'init':
			return('Pool initialized');
		case 'deposit':
			return('Shielded deposit');
		case 'transfer':
			return('Shielded transfer');
		case 'withdraw':
			return('Shielded withdrawal');
		case 'setDeposits':
			return(pool.open ? 'Deposits opened' : 'Deposits closed');
		case 'unknown':
			return('Pool call that does not decode');
	}
}

/**
 * How an account's own pool call is listed: a spend is a call its
 * account submitted (as a relayer), never a payment it made
 */
export function shieldedPoolOperationLabel(op: PoolOp): string {
	switch (op) {
		case 'deposit':
			return('Pool deposit');
		case 'transfer':
		case 'withdraw':
			return('Submitted pool call');
		case 'init':
		case 'setDeposits':
		case 'unknown':
			return('Pool admin call');
	}
}

function Label({ children, title }: { children: ComponentChildren, title?: string }) {
	return(<span title={title}><Typography size="sm" className='text-slate-500 whitespace-nowrap'>{children}</Typography></span>);
}

function Fact({ label, title, children }: { label: string, title?: string, children: ComponentChildren }) {
	return(<span className='inline-flex items-center gap-2'>
		<Label title={title}>{label}</Label>
		{children}
	</span>);
}

function Text({ children }: { children: ComponentChildren }) {
	return(<Typography size="sm">{children}</Typography>);
}

function Amount({ amount, units }: { amount: ShieldedPoolAmount | null, units?: string }) {
	if (amount) {
		return(<TokenAmount amount={new Numeric(BigInt(amount.amount))} tokenPublicKey={amount.token} />);
	}
	return(<Text>{formatInteger(units ?? '0')} pool units</Text>);
}

export function RecognitionPill({ recognizedBy }: { recognizedBy: ShieldedPoolRecognition }) {
	if (recognizedBy === 'code-hash') {
		return(null);
	}
	return(<StatusPill tone='warning' title='Its code hash is not a configured pool code hash; its config account has the pool layout'>Pool layout only</StatusPill>);
}

function anchorAgeText(age: number | null): string {
	if (age === null) {
		return('unknown');
	}
	if (age === 0) {
		return('latest root');
	}
	return(`${age} root${age === 1 ? '' : 's'} old`);
}

function SpendFacts({ spend }: { spend: ShieldedPoolSpendDetails }) {
	return(<>
		<Fact label={spend.hasRelayer ? 'Relayer' : 'Submitter'} title='The account that submitted the call and paid its fees'>
			<TextAccountLink publicKey={spend.submitter} truncateChars={8} />
		</Fact>
		<Fact label='Fee'><Amount amount={spend.fee} units={spend.feeUnits} /></Fact>
		<Fact label='Adds'><Text>{spend.nullifiers} nullifiers, {spend.commitments} commitments</Text></Fact>
		<Fact label='Anchor' title='How many roots older than the latest one the proof was made against'><Text>{anchorAgeText(spend.anchorAge)}</Text></Fact>
		<Fact label='Proof'><Text>{formatBytes(spend.proofBytes)}</Text></Fact>
		<Fact label='Expires'><span title={spend.expiry}><Text>{dayjs(spend.expiry).isValid() ? dayjs(spend.expiry).format('YYYY-MM-DD HH:mm:ss') : spend.expiry}</Text></span></Fact>
	</>);
}

function PoolFacts({ pool }: { pool: ShieldedPoolCallDetails }) {
	switch (pool.op) {
		case 'init':
			return(<>
				<Fact label='Admin'><TextAccountLink publicKey={pool.admin} truncateChars={8} /></Fact>
				<Fact label='Token'><TextAccountLink publicKey={pool.token} truncateChars={8} /></Fact>
				<Fact label='Verifier'><TextAccountLink publicKey={pool.verifier} truncateChars={8} /></Fact>
				<Fact label='Unit'><Text>10^{pool.unitExp} base units</Text></Fact>
			</>);
		case 'setDeposits':
			return(<Fact label='Admin'><TextAccountLink publicKey={pool.admin} truncateChars={8} /></Fact>);
		case 'deposit':
			return(<>
				<Fact label='Depositor'><TextAccountLink publicKey={pool.depositor} truncateChars={8} /></Fact>
				<Fact label='Amount'>{pool.amount ? <Amount amount={pool.amount} /> : <Text>none</Text>}</Fact>
				<Fact label='Adds'><Text>{pool.commitments} commitment</Text></Fact>
				{pool.leaf !== null && <Fact label='Leaf'><Text>{formatInteger(pool.leaf)}</Text></Fact>}
			</>);
		case 'transfer':
			return(<SpendFacts spend={pool} />);
		case 'withdraw':
			return(<>
				<Fact label='Recipient' title='The public output of the withdrawal'>
					{pool.recipient ? <TextAccountLink publicKey={pool.recipient} truncateChars={8} /> : <Text>none</Text>}
				</Fact>
				<Fact label='Amount'><Amount amount={pool.amount} units={pool.amountUnits} /></Fact>
				<SpendFacts spend={pool} />
			</>);
		case 'unknown':
			return(<Text>{pool.error}</Text>);
	}
}

/**
 * One call of a shielded pool, in place of the generic call: no raw
 * instruction, account ids or effects, which would show nullifiers and
 * commitments next to each other and the pool's payments as transfers
 */
export function ShieldedPoolCallRow({ call, pool, showContract = false }: { call: ContractCallDetails, pool: ShieldedPoolCallDetails, showContract?: boolean }) {
	const { outcome } = call;
	const failed = outcome?.failure ?? null;
	return(<div className={twMerge('p-4 flex flex-col gap-2', failed && 'bg-error/5')} data-pool-op={pool.op}>
		<div className='flex flex-wrap items-center justify-between gap-3'>
			<div className='flex flex-wrap items-center gap-3 min-w-0'>
				{!outcome && <StatusPill tone='neutral' title='Its sequencer has not run it yet, or the votes that ran it carry no outcome'>Not run yet</StatusPill>}
				{outcome && !failed && <StatusPill tone='success'>Success</StatusPill>}
				{failed && <StatusPill tone='error' title={failed.kind}>Failed</StatusPill>}
				<Typography size="sm" weight='semibold'>{shieldedPoolCallTitle(pool)}</Typography>
				<RecognitionPill recognizedBy={pool.recognizedBy} />
			</div>
			<div className='flex flex-wrap items-center gap-3'>
				<Typography size="sm" className='text-slate-500'>
					Gas {outcome ? `${formatInteger(outcome.gasUsed)} of ` : 'limit '}{formatInteger(call.gasLimit)}
				</Typography>
				<span title={call.date}><Typography size="sm" className='text-slate-500'>{dayjs(call.date).fromNow()}</Typography></span>
			</div>
		</div>

		<div className='flex flex-wrap items-center gap-x-6 gap-y-1'>
			<PoolFacts pool={pool} />
		</div>

		<div className='flex flex-wrap items-center gap-x-6 gap-y-1'>
			{showContract && <Fact label='Pool'><TextAccountLink publicKey={call.contract} truncateChars={8} /></Fact>}
			<Fact label='Block'><TextBlockLink blockhash={call.block} truncateChars={6} /></Fact>
			{call.ranIn && call.ranIn.block !== call.block && <Fact label='Ran in' title="The staple whose representatives' votes carry the call's outcome"><TextBlockLink blockhash={call.ranIn.block} truncateChars={6} /></Fact>}
		</div>

		{failed && (
			<div className='rounded-md border border-error/40 bg-error/10 px-3 py-2'>
				<Typography size="sm" className='text-error whitespace-normal'>
					<span className='font-semibold'>Refused ({failed.kind}):</span> {failed.message}
				</Typography>
				<Typography size="xs" className='text-error mt-1 whitespace-normal'>
					The call still landed and paid its whole gas limit; it wrote nothing, so no note was spent.
				</Typography>
			</div>
		)}
	</div>);
}

function SummaryRow({ label, title, children }: { label: string, title?: string, children: ComponentChildren }) {
	return(<div className='contents'>
		<Label title={title}>{label}</Label>
		<div className='flex flex-wrap items-center gap-2 min-w-0'>{children}</div>
	</div>);
}

function PoolTokenAmount({ token, amount }: { token: string | null, amount: string | null }) {
	if (amount === null) {
		return(<Text>unknown</Text>);
	}
	if (token === null) {
		return(<Text>{formatInteger(amount)} pool units</Text>);
	}
	return(<TokenAmount amount={new Numeric(BigInt(amount))} tokenPublicKey={token} />);
}

/**
 * A pool's public figures: its book, what was deposited and withdrawn in
 * all, its leaf count and latest root. No per-user balance.
 */
export function ShieldedPoolSummaryView({ summary }: { summary: ShieldedPoolSummary }) {
	const { config, tree, totals } = summary;
	const token = config?.token ?? null;
	return(<div className='p-4 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-3'>
		<SummaryRow label='Recognized by'>
			<Text>{summary.recognizedBy === 'code-hash' ? 'Its code hash' : 'Its config account layout'}</Text>
			<RecognitionPill recognizedBy={summary.recognizedBy} />
		</SummaryRow>
		{config && (
			<>
				<SummaryRow label='Token'><TextAccountLink publicKey={config.token} truncateChars={8} /></SummaryRow>
				<SummaryRow label='Unit'><Text>10^{config.unitExp} base units</Text></SummaryRow>
				<SummaryRow label='Verifier'><TextAccountLink publicKey={config.verifier} truncateChars={8} /></SummaryRow>
				<SummaryRow label='Admin'><TextAccountLink publicKey={config.admin} truncateChars={8} /></SummaryRow>
				<SummaryRow label='Deposits'>{config.depositsOpen ? <StatusPill tone='success'>Open</StatusPill> : <StatusPill tone='neutral'>Closed</StatusPill>}</SummaryRow>
			</>
		)}
		<SummaryRow label='Book' title="The pool's balance of its token"><PoolTokenAmount token={token} amount={summary.balance} /></SummaryRow>
		{totals && (
			<>
				<SummaryRow label='Deposited'><PoolTokenAmount token={token} amount={totals.deposits} /><Label>in {formatInteger(totals.depositCount)} deposits</Label></SummaryRow>
				<SummaryRow label='Withdrawn'><PoolTokenAmount token={token} amount={totals.withdrawals} /><Label>in {formatInteger(totals.withdrawalCount)} withdrawals</Label></SummaryRow>
				<SummaryRow label='Fees'><PoolTokenAmount token={token} amount={totals.fees} /></SummaryRow>
				<SummaryRow label='Shielded transfers'><Text>{formatInteger(totals.transferCount)}</Text></SummaryRow>
				{!totals.complete && <SummaryRow label='Note'><Text>Totals count only the pool&apos;s first events</Text></SummaryRow>}
			</>
		)}
		{tree && (
			<>
				<SummaryRow label='Leaves'><Text>{formatInteger(tree.leafCount)}</Text></SummaryRow>
				<SummaryRow label='Latest root'><HexValue hex={tree.latestRoot} chars={10} /></SummaryRow>
			</>
		)}
	</div>);
}

export function ShieldedPoolCard({ contracts, contract }: { contracts: ExplorerContractsSDK, contract: string }) {
	const { data } = useQuery({
		queryKey: ['contract', contract, 'pool'],
		queryFn: async () => (await contracts.pool(contract)).pool as ShieldedPoolSummary | null,
		refetchInterval: (summary: ShieldedPoolSummary | null | undefined) => summary ? 15_000 : false
	});
	if (!data) {
		return(null);
	}
	return(<CardContainer title="Shielded pool"><ShieldedPoolSummaryView summary={data} /></CardContainer>);
}
