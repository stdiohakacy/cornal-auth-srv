import type {
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import type { RevocationFeed } from './revocation-feed.js';

/** Runs the framework-free RevocationFeed with the Nest application's lifecycle. */
export class RevocationFeedLifecycle
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  constructor(private readonly feed: RevocationFeed) {}

  onApplicationBootstrap(): Promise<void> {
    return this.feed.start();
  }

  onApplicationShutdown(): Promise<void> {
    return this.feed.stop();
  }
}
