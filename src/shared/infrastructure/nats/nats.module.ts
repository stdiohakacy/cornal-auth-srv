import {
  Global,
  Inject,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';
import { NatsClient } from './nats-client.js';

/** The process's NATS client (lazy). Global: the outbox transport and the audit writer share it. */
@Global()
@Module({
  providers: [
    {
      provide: NatsClient,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new NatsClient(
          config.NATS_URL,
          config.AUDIT_STREAM,
          '',
          config.AUDIT_STREAM_REPLICAS,
        ),
    },
  ],
  exports: [NatsClient],
})
export class NatsModule implements OnApplicationShutdown {
  constructor(@Inject(NatsClient) private readonly client: NatsClient) {}

  async onApplicationShutdown(): Promise<void> {
    await this.client.close();
  }
}
