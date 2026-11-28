import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const FORBIDDEN = /^(@nestjs\/|typeorm(\/|$)|pg(\/|$))/;
/** Value imports and re-exports; `import type` / `export type` vanish at runtime. */
const FROM = /^\s*(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+'([^']+)'/gms;
const SIDE_EFFECT = /^\s*import\s+'([^']+)'/gm;

function specifiersOf(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  const found: string[] = [];
  for (const [, typeOnly, spec] of source.matchAll(FROM))
    if (typeOnly === undefined && spec !== undefined) found.push(spec);
  for (const [, spec] of source.matchAll(SIDE_EFFECT))
    if (spec !== undefined) found.push(spec);
  return found;
}

function resolveLocal(from: string, spec: string): string | undefined {
  const target = spec.startsWith('#src/')
    ? resolve(ROOT, 'src', spec.slice('#src/'.length))
    : spec.startsWith('.')
      ? resolve(dirname(from), spec)
      : undefined;
  return target?.replace(/\.js$/, '.ts');
}

describe('authz-agent dependencies', () => {
  it('the agent never loads Nest, TypeORM or pg', () => {
    const visited = new Set<string>();
    const forbidden: string[] = [];
    const queue = [resolve(ROOT, 'src/agent/main.ts')];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (visited.has(file)) continue;
      visited.add(file);
      for (const spec of specifiersOf(file)) {
        const local = resolveLocal(file, spec);
        if (local !== undefined) queue.push(local);
        else if (FORBIDDEN.test(spec))
          forbidden.push(`${relative(ROOT, file)} → ${spec}`);
      }
    }

    expect(forbidden).toEqual([]);
    expect([...visited].map((f) => relative(ROOT, f))).toEqual(
      expect.arrayContaining([
        'src/agent/agent.ts',
        'src/modules/revocation/infrastructure/revocation-feed.ts',
        'src/sdk/verify-access-token.ts',
      ]),
    );
  });
});
