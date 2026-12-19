import { spawn } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

// The integration suites expect a clean catalog. Give each its own in-memory
// database so test ordering cannot affect catalog counts or billing settings.
const groups = [
  [
    'server/integration.test.ts',
    'server/commerce/razorpay.test.ts',
    'server/config.test.ts',
    'tests/unit',
  ],
  ['server/storefront.test.ts'],
];
for (const [index, files] of groups.entries()) {
  const port = 55000 + ((process.pid + index) % 10000);
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port });
  try {
    await server.start();
    const databaseUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
    const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...files], {
      stdio: 'inherit',
      env: { ...process.env, TEST_DATABASE_URL: databaseUrl, TEST_DATABASE_ISOLATED: '1' },
    });
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (value) => resolve(value ?? 1));
    });
    if (code !== 0) process.exitCode = code;
  } finally {
    await server.stop();
    await db.close();
  }
}
