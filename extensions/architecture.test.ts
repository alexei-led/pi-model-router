import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('.', import.meta.url));

it('keeps routing policy free of host adapters and remote calls', () => {
  const files = [
    'economics.ts',
    'routing.ts',
    'modes.ts',
    'switch-policy.ts',
    'observability/records.ts',
    'observability/stats.ts',
    'observability/replay-format.ts',
  ];
  for (const dir of ['engine', 'economics', 'evidence']) {
    const path = join(root, dir);
    if (!existsSync(path)) continue;
    for (const file of readdirSync(path, {
      recursive: true,
      encoding: 'utf8',
    })) {
      if (file.endsWith('.ts') && !file.endsWith('.test.ts'))
        files.push(join(dir, file));
    }
  }
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    expect(source, file).not.toMatch(
      /\b(?:fetch|setTimeout|setInterval)\s*\(|\bprocess\.env\b/,
    );
    expect(source, file).not.toMatch(
      /(?:from\s+|import\s*\()['"](?:node:(?:fs|child_process|https?)|(?:\.\.?\/)+(?:ui|provider|commands|classifier|state|observability|replay|runtime)\b)/,
    );
  }
});
