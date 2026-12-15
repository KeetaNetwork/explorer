import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default mergeConfig(viteConfig, defineConfig({
	test: {
		environment: 'node',
		include: ['src/**/*.test.{ts,tsx}'],
		setupFiles: ['./src/test/setup.ts'],
		/* Packages whose ESM builds Node cannot load directly (directory imports, CSS) go through Vite */
		server: { deps: { inline: [/@preact-signals\/query/, /@keetanetwork\/web-ui/] }}
	}
}));
