import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

test.skipIf(!existsSync('/sys') && !existsSync('/System'))(
  'boots from a read-only cwd with no node_modules above the compiled connector',
  () => {
    const readOnlyCwd = existsSync('/sys') ? '/sys' : '/System';
    const selfCheckUrl = new URL(
      '../../dist/self-check/index.js',
      import.meta.url
    ).href;
    const probe = `
      const timeout = setTimeout(() => process.exit(9), 20_000);
      const { assertConnectorRuntimeLoadable } = await import(${JSON.stringify(
        selfCheckUrl
      )});
      await assertConnectorRuntimeLoadable();
      clearTimeout(timeout);
    `;
    const env = { ...process.env };
    delete env.NODE_PATH;
    const result = spawnSync(
      'node',
      ['--input-type=module', '--eval', probe],
      {
        cwd: readOnlyCwd,
        env,
        encoding: 'utf-8',
        timeout: 30_000,
      }
    );

    expect(
      result.status,
      `read-only cwd readiness probe failed:\n${result.stdout}${result.stderr}`
    ).toBe(0);
  }
);
