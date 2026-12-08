/* Tests render to strings in Node, which has no localStorage; the network config reads it on import */
if (typeof globalThis.localStorage === 'undefined' || typeof globalThis.localStorage.getItem !== 'function') {
	const items = new Map<string, string>();
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, String(value)),
			removeItem: (key: string) => void items.delete(key),
			clear: () => items.clear(),
			key: (index: number) => [...items.keys()][index] ?? null,
			get length() {
				return(items.size);
			}
		}
	});
}
