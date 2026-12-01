import * as esbuild from 'esbuild';
import { mkdirSync } from 'node:fs';

const watch = process.argv.includes('--watch');

mkdirSync('dist', { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ['src/extension.js'],
  outfile: 'dist/extension.js',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  // The extension host provides `vscode` at runtime; never bundle it.
  external: ['vscode'],
  sourcemap: true,
  minify: false,
  logLevel: 'info',
  banner: {
    js: '/* signature-refactor — bundled by esbuild. Do not edit; edit src/ instead. */',
  },
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('[build] watching src/ ...');
} else {
  await esbuild.build(options);
  console.log('[build] dist/extension.js');
}
