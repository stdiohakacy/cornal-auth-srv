import { createServer, type Server } from 'node:http';

/**
 * `/metrics` on its own port, never on the public one (the gateway does not route it).
 * `0` disables it; `'ephemeral'` (tests) binds any free port.
 */
export type MetricsSource = {
  metrics(): Promise<string>;
  readonly contentType: string;
};

export async function startMetricsServer(
  registry: MetricsSource,
  port: number | 'ephemeral',
): Promise<Server | undefined> {
  if (port === 0) return undefined;
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => {
        res.writeHead(200, { 'content-type': registry.contentType }).end(body);
      },
      () => res.writeHead(500).end(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject); // EADDRINUSE must fail the boot, not hang it
    server.listen(port === 'ephemeral' ? 0 : port, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
