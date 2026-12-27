import { createServer } from 'node:http';

try {
  await import('./index.js');
} catch (error) {
  // Report only bounded, non-secret error classifications to the Worker. The
  // Worker never forwards this internal response to a public request.
  const failures: string[] = [];
  for (let failure: unknown = error; failure instanceof Error; failure = failure.cause) {
    const code = (failure as Error & { code?: string }).code;
    if (code && /^[A-Z0-9_]{1,32}$/.test(code)) failures.push(code);
    if (
      /^(Migration failed: [a-z0-9_/.]+\.sql|Legacy staging schema cutover failed; original schema retained)$/.test(
        failure.message,
      )
    )
      failures.push(failure.message);
    if (/^Migration changed after application: [a-z0-9_/.]+\.sql$/.test(failure.message))
      failures.push(failure.message);
  }
  const diagnostic = failures.join(' | ') || 'Unclassified API startup failure';
  console.error(diagnostic);
  const server = createServer((_request, response) => {
    response.writeHead(503, { 'X-Tiny-Kars-Startup-Failure': diagnostic });
    response.end();
  });
  server.listen(Number(process.env.PORT || 3001), '127.0.0.1');
  setTimeout(() => process.exit(1), 60_000);
}
