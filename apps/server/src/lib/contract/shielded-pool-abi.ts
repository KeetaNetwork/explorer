/**
 * What identifies a call to a shielded pool (pool ABI v1) without reading
 * the ledger: every pool operation lists the pool's config account first,
 * whose id is fixed. Imports nothing, so the web app's client bundle can
 * use it.
 */

/** SHA-256("keeta-shielded-pool/v1/config") */
export const SHIELDED_POOL_CONFIG_ID = '32917eefba7be65b40d20b8680822f374ba2ad87c9d5be4e394bf7999aaac7c3';
/** SHA-256("keeta-shielded-pool/v1/tree") */
export const SHIELDED_POOL_TREE_ID = '881e07afc02c6cfdbe81b501f902686451d6b2a902e5a6d28cfec75dd642277c';

export const ShieldedPoolOp = {
	INIT: 0,
	DEPOSIT: 1,
	TRANSFER: 2,
	WITHDRAW: 3,
	SET_DEPOSITS: 4
} as const;

export type ShieldedPoolOpName = 'init' | 'deposit' | 'transfer' | 'withdraw' | 'setDeposits';

export function shieldedPoolOpName(op: number | undefined): ShieldedPoolOpName | null {
	switch (op) {
		case ShieldedPoolOp.INIT:
			return('init');
		case ShieldedPoolOp.DEPOSIT:
			return('deposit');
		case ShieldedPoolOp.TRANSFER:
			return('transfer');
		case ShieldedPoolOp.WITHDRAW:
			return('withdraw');
		case ShieldedPoolOp.SET_DEPOSITS:
			return('setDeposits');
		default:
			return(null);
	}
}

/**
 * Whether a call's accounts start with the called contract's own pool
 * config account, as every pool operation's do
 */
export function hasShieldedPoolAccounts(contract: string, accounts: readonly { owner: string, id: string }[]): boolean {
	const first = accounts[0];
	return(first !== undefined && first.owner === contract && first.id.toLowerCase() === SHIELDED_POOL_CONFIG_ID);
}

/**
 * The pool operation of a call, by the ABI marker alone: `null` if its
 * accounts are not a pool's, `'unknown'` for an operation byte the ABI
 * does not have
 */
export function shieldedPoolCallOp(contract: string, accounts: readonly { owner: string, id: string }[], dataHex: string): ShieldedPoolOpName | 'unknown' | null {
	if (!hasShieldedPoolAccounts(contract, accounts)) {
		return(null);
	}
	const op = dataHex.length >= 2 ? parseInt(dataHex.slice(0, 2), 16) : undefined;
	return(shieldedPoolOpName(op) ?? 'unknown');
}
