import type { Server } from 'node:http';
import type { OnApplicationShutdown } from '@nestjs/common';

/**
 * Closes the `/metrics` listener together with the app (SIGTERM and SIGINT both run Nest's
 * shutdown hooks), so a draining pod stops being scraped with the rest of it.
 */
export class MetricsServerLifecycle implements OnApplicationShutdown {
  #server: Server | undefined;

  attach(server: Server | undefined): void {
    this.#server = server;
  }

  async onApplicationShutdown(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (server === undefined) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
