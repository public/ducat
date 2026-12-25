// Shared by the tests of @ducatjs/money/dev.
import { build, type Plugin } from 'esbuild';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const exportsField = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).exports as Record<
  string,
  { default: string } | string
>;

// The names Money.prototype has before anything is installed on it.
const OWN_CLASS_NAMES = ['constructor', 'toString', 'toJSON'];

export const specifierOf = (key: string) => `@ducatjs/money${key.slice(1)}`;

/** Every export of the package and its source file; a pattern (`./iso/*`) is expanded. */
export const ENTRIES = Object.entries(exportsField).flatMap(([key, target]) => {
  if (key === './package.json') {
    return [];
  }
  const path = typeof target === 'string' ? target : target.default;
  const source = path.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts');
  if (!key.includes('*')) {
    return [{ key, source }];
  }
  const [prefix, suffix] = source.split('*') as [string, string];
  return readdirSync(join(ROOT, prefix))
    .filter((name) => name.endsWith(suffix))
    .map((name) => ({
      key: key.replace('*', name.slice(0, -suffix.length)),
      source: prefix + name,
    }));
});

/**
 * Bundles `contents` with its own copy of ducat and runs it, so the Money it sees is one that no
 * other test has touched, on every runtime (vi.resetModules is Vitest's alone).
 */
export async function runFresh<T>(contents: string, plugins: Plugin[] = []): Promise<T> {
  const out = await build({
    stdin: { contents, resolveDir: ROOT, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    plugins,
  });
  const code = Buffer.from(out.outputFiles[0]!.contents).toString('base64');
  const module = (await import(/* @vite-ignore */ `data:text/javascript;base64,${code}`)) as {
    default: T;
  };
  return module.default;
}

/** The methods that importing `source` alone puts on Money.prototype. */
export async function methodsInstalledBy(source: string): Promise<string[]> {
  const names = await runFresh<string[]>(
    `import './${source}';
     import { make } from './src/money.ts';
     export default Object.getOwnPropertyNames(Object.getPrototypeOf(make('XXX', 0, 0)));`,
  );
  return names.filter((name) => !OWN_CLASS_NAMES.includes(name));
}
