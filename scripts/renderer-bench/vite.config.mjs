import { mergeConfig } from 'vite';
import parityConfig from '../../vite.design-parity.config.mjs';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
export default async env => mergeConfig(await parityConfig(env), {
  root,
  publicDir: `${root}/public`,
  build: {
    outDir: `${root}/scripts/renderer-bench/dist`, emptyOutDir: true,
    rollupOptions: { input: Object.fromEntries(['index', 'conversation', 'surface'].map(name => [name, `${root}/preview/renderer-bench/${name}.html`])) },
  },
});
