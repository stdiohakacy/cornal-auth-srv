import type { FactoryProvider, OnApplicationShutdown } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';

/**
 * Read-only queries that tolerate replica lag (SD§2.4 point 6: audit, later device lists and
 * member search). Never used for login, refresh or switch-org, which must read their own writes.
 */
export const READ_DATA_SOURCE = Symbol('READ_DATA_SOURCE');

/** Owns the replica DataSource, if any, so it is closed with the app. */
export class ReadDataSourceLifecycle implements OnApplicationShutdown {
  constructor(private readonly replica: DataSource | undefined) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.replica?.isInitialized) await this.replica.destroy();
  }
}

const REPLICA = Symbol('REPLICA_DATA_SOURCE');

/** The replica when DATABASE_REPLICA_URL is set, otherwise the primary DataSource. */
export const readDataSourceProviders: FactoryProvider[] = [
  {
    provide: REPLICA,
    inject: [APP_CONFIG],
    useFactory: async (config: AppConfig): Promise<DataSource | undefined> => {
      if (config.DATABASE_REPLICA_URL === undefined) return undefined;
      return new DataSource({
        type: 'postgres',
        url: config.DATABASE_REPLICA_URL,
        extra: {
          max: config.DB_POOL_MAX,
          connectionTimeoutMillis: config.DB_CONNECT_TIMEOUT_MS,
        },
      }).initialize();
    },
  },
  {
    provide: READ_DATA_SOURCE,
    inject: [REPLICA, DataSource],
    useFactory: (replica: DataSource | undefined, primary: DataSource) =>
      replica ?? primary,
  },
  {
    provide: ReadDataSourceLifecycle,
    inject: [REPLICA],
    useFactory: (replica: DataSource | undefined) =>
      new ReadDataSourceLifecycle(replica),
  },
];
