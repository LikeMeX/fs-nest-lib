import {
  type DynamicModule,
  Global,
  Inject,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  AckPolicy,
  type ConnectionOptions,
  connect,
  DeliverPolicy,
  type JetStreamClient,
  type JetStreamManager,
  type NatsConnection,
  nanos,
  ReplayPolicy,
  RetentionPolicy,
  StorageType,
  StringCodec,
} from 'nats';

// ---------------------------------------------------------------------------
// Injection tokens
// ---------------------------------------------------------------------------

export const NATS_CONNECTION = 'NATS_CONNECTION';
export const NATS_JETSTREAM = 'NATS_JETSTREAM';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SubscribeDurableOptions {
  /** JetStream stream name (must exist or will be created) */
  stream: string;
  /** NATS subject to subscribe on (must be within the stream's subjects) */
  subject: string;
  /** Durable consumer name (survives reconnects) */
  durable: string;
  /** Message handler; throw to trigger nak / redelivery */
  handler: (data: unknown, subject: string) => Promise<void>;
  /** Max delivery attempts before the message is terminated and sent to DLQ. Default: 5 */
  maxDeliver?: number;
  /** Ack wait in milliseconds. Default: 30_000 */
  ackWait?: number;
  /** Backoff delays in milliseconds between redeliveries */
  backoff?: number[];
}

// ---------------------------------------------------------------------------
// NatsService
// ---------------------------------------------------------------------------

/**
 * NatsService wraps the NATS JetStream client for publish/subscribe.
 *
 * Inject this service wherever you need to publish or subscribe to JetStream
 * subjects. It is provided by NatsModule (global, singleton).
 */
/**
 * Only the fields needed to diagnose a failed handler. A TypeORM QueryFailedError also carries `query`,
 * `parameters` and `driverError`, which can hold user data, and pino's default `err` serializer prints them all.
 */
export function logSafeError(err: unknown): { type: string; message: string; stack?: string; code?: unknown } {
  if (!(err instanceof Error)) return { type: typeof err, message: String(err) };
  return { type: err.name, message: err.message, stack: err.stack, code: (err as { code?: unknown }).code };
}

export class NatsService implements OnApplicationShutdown {
  private readonly logger = new Logger(NatsService.name);
  private readonly sc = StringCodec();

  constructor(
    private readonly nc: NatsConnection,
    private readonly js: JetStreamClient,
    private readonly jsm: JetStreamManager,
  ) {}

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Publish a message to a JetStream subject.
   * @param subject - The NATS subject (must be bound to a stream).
   * @param data - Payload; will be JSON-serialised.
   */
  async publish(subject: string, data: unknown): Promise<void> {
    const encoded = this.sc.encode(JSON.stringify(data));
    await this.js.publish(subject, encoded);
  }

  /**
   * Subscribe to a JetStream subject with a durable push consumer.
   *
   * On each message:
   * - handler resolves → `ack()` (at-most-once processing window)
   * - handler throws → `nak()` (JetStream redelivers per backoff config)
   * - delivery count reaches `maxDeliver` → `term()` + publish to `${subject}.dlq`
   *
   * The DLQ subject (`${subject}.dlq`) is ensured to be captured by a
   * retained DLQ stream (created lazily on first terminal failure).
   */
  async subscribeDurable(opts: SubscribeDurableOptions): Promise<void> {
    const { stream, subject, durable, handler, maxDeliver = 5, ackWait = 30_000, backoff = [] } = opts;

    // Ensure the stream exists (idempotent upsert)
    await this.ensureStream(stream, [subject]);

    const consumerConfig: Parameters<JetStreamManager['consumers']['add']>[1] = {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      replay_policy: ReplayPolicy.Instant,
      max_deliver: maxDeliver,
      ack_wait: nanos(ackWait),
      ...(backoff.length > 0 ? { backoff: backoff.map(nanos) } : {}),
      filter_subject: subject,
    };

    await this.jsm.consumers.add(stream, consumerConfig).catch((err: Error) => {
      // 400 = consumer already exists — fine, we'll just re-use it
      if (!err.message?.includes('consumer name already in use')) {
        throw err;
      }
    });

    const consumer = await this.js.consumers.get(stream, durable);
    const sub = await consumer.consume();

    (async () => {
      for await (const msg of sub) {
        const deliveryCount = msg.info?.redeliveryCount ?? 1;
        const isTerminal = deliveryCount >= maxDeliver;

        try {
          const raw = this.sc.decode(msg.data);
          const data = JSON.parse(raw);
          await handler(data, msg.subject);
          msg.ack();
        } catch (err) {
          if (isTerminal) {
            // ponytail: err goes in the first (object) arg — nestjs-pino drops extra args after the message.
            this.logger.error(
              { err: logSafeError(err), subject: msg.subject, deliveryCount },
              `Message on ${msg.subject} failed after ${deliveryCount} deliveries — terminating and routing to DLQ`,
            );
            msg.term();
            await this.routeToDlq(msg.subject, msg.data).catch((dlqErr) => {
              this.logger.error(
                { err: logSafeError(dlqErr), subject: msg.subject },
                `Failed to route message to DLQ for ${msg.subject}`,
              );
            });
          } else {
            this.logger.warn(
              { err: logSafeError(err), subject: msg.subject, deliveryCount, maxDeliver },
              `Handler failed for ${msg.subject} (delivery ${deliveryCount}/${maxDeliver}) — nak for redelivery`,
            );
            msg.nak();
          }
        }
      }
    })().catch((err) => {
      this.logger.error(
        { err: logSafeError(err), stream, durable },
        `JetStream consumer loop crashed for ${stream}/${durable}`,
      );
    });
  }

  // -------------------------------------------------------------------------
  // DLQ routing
  // -------------------------------------------------------------------------

  /** Ensures the DLQ stream exists and publishes the raw message bytes there. */
  async routeToDlq(originalSubject: string, rawData: Uint8Array): Promise<void> {
    const dlqSubject = `${originalSubject}.dlq`;
    await this.ensureDlqStream(dlqSubject);
    await this.js.publish(dlqSubject, rawData);
  }

  // -------------------------------------------------------------------------
  // Stream management
  // -------------------------------------------------------------------------

  /**
   * Returns true if `candidate` is already covered by an existing NATS subject
   * pattern, accounting for the `>` wildcard (matches one or more tokens) and
   * `*` wildcard (matches exactly one token).
   *
   * Examples: 'learn.>' covers 'learn.DELETE_USER'; 'learn.*' covers 'learn.foo'.
   */
  private subjectCovered(candidate: string, patterns: string[]): boolean {
    return patterns.some((p) => {
      if (p === candidate) return true;
      if (p.endsWith('>')) {
        // 'learn.>' → prefix is 'learn.'
        const prefix = p.slice(0, -1); // includes trailing dot
        return candidate.startsWith(prefix);
      }
      // Simple token-by-token match for '*' wildcards
      const pParts = p.split('.');
      const cParts = candidate.split('.');
      if (pParts.length !== cParts.length) return false;
      return pParts.every((pp, i) => pp === '*' || pp === cParts[i]);
    });
  }

  private async ensureStream(name: string, subjects: string[]): Promise<void> {
    try {
      const info = await this.jsm.streams.info(name);
      // Add any new subjects the stream doesn't cover yet (exact or wildcard match)
      const existing = info.config.subjects ?? [];
      const missing = subjects.filter((s) => !this.subjectCovered(s, existing));
      if (missing.length > 0) {
        await this.jsm.streams.update(name, {
          ...info.config,
          subjects: [...existing, ...missing],
        });
      }
    } catch {
      // info() missed it — try to create; if it actually exists (race / stale
      // view / config drift), reconcile by unioning subjects via update instead
      // of throwing "stream name already in use with a different configuration".
      try {
        await this.jsm.streams.add({
          name,
          subjects,
          storage: StorageType.File,
          retention: RetentionPolicy.Limits,
          num_replicas: 1,
        });
      } catch (addErr) {
        if (!(addErr as Error).message?.includes('already in use')) throw addErr;
        const info = await this.jsm.streams.info(name);
        const existing = info.config.subjects ?? [];
        const missing = subjects.filter((s) => !this.subjectCovered(s, existing));
        if (missing.length > 0) {
          await this.jsm.streams.update(name, {
            ...info.config,
            subjects: [...existing, ...missing],
          });
        }
      }
    }
  }

  private async ensureDlqStream(dlqSubject: string): Promise<void> {
    const dlqStream = 'DLQ';
    try {
      const info = await this.jsm.streams.info(dlqStream);
      const existing = info.config.subjects ?? [];
      if (!existing.includes(dlqSubject) && !existing.includes('*.dlq')) {
        await this.jsm.streams.update(dlqStream, {
          ...info.config,
          subjects: [...existing, dlqSubject],
        });
      }
    } catch {
      // Create DLQ stream capturing all *.dlq subjects; tolerate an
      // already-existing stream (idempotent — its wildcard already covers us).
      try {
        await this.jsm.streams.add({
          name: dlqStream,
          subjects: ['*.dlq', '*.*.dlq'],
          storage: StorageType.File,
          retention: RetentionPolicy.Limits,
          num_replicas: 1,
        });
      } catch (addErr) {
        if (!(addErr as Error).message?.includes('already in use')) throw addErr;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Shutdown
  // -------------------------------------------------------------------------

  async onApplicationShutdown(): Promise<void> {
    if (!this.nc.isClosed()) {
      await this.nc.drain();
    }
  }
}

// ---------------------------------------------------------------------------
// NatsModule
// ---------------------------------------------------------------------------

/**
 * NatsModule provides a singleton NatsService connected to NATS JetStream.
 *
 * Configuration via env:
 * - `NATS_URL` — NATS server URL (default: `nats://localhost:4222`)
 *
 * Usage:
 * ```ts
 * @Module({ imports: [NatsModule] })
 * export class AppModule {}
 * ```
 *
 * Then inject:
 * ```ts
 * constructor(private readonly nats: NatsService) {}
 * ```
 */
/**
 * Options for the service's NATS connection. nats.js gives up after 10 reconnect attempts per server
 * (2s apart) and then closes the connection for good; the process stays up, so every later publish fails
 * with CONNECTION_CLOSED until the pod is restarted. A NATS restart longer than that took learn-api down
 * this way. Reconnect forever instead.
 */
export function natsConnectionOptions(url: string): ConnectionOptions {
  return { servers: url, maxReconnectAttempts: -1, reconnectTimeWait: 2_000 };
}

/**
 * Logs the connection's disconnects and reconnects, and exits the process when it closes with an error
 * (e.g. an authorization failure, which nats.js does not retry), so the orchestrator restarts the
 * service instead of leaving it up with a dead connection. A close without an error is a drain/close the
 * app asked for (shutdown) and is left alone.
 */
export function watchNatsConnection(
  nc: NatsConnection,
  logger: Logger,
  exit: (code: number) => void = process.exit,
): void {
  void (async () => {
    for await (const status of nc.status()) {
      if (status.type === 'disconnect' || status.type === 'reconnecting' || status.type === 'error') {
        logger.warn(`NATS ${status.type}: ${String(status.data)}`);
      } else if (status.type === 'reconnect') {
        logger.log(`NATS reconnected to ${String(status.data)}`);
      }
    }
  })();
  void nc.closed().then((error) => {
    if (!error) return;
    logger.error(`NATS connection closed: ${error.message}`, error.stack);
    exit(1);
  });
}

@Global()
@Module({})
export class NatsModule implements OnApplicationBootstrap {
  private static nc: NatsConnection;
  private static js: JetStreamClient;
  private static jsm: JetStreamManager;

  private readonly logger = new Logger(NatsModule.name);

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  constructor(@Inject(NATS_CONNECTION) readonly _conn: unknown) {}

  static forRoot(): DynamicModule {
    const connectionProvider = {
      provide: NATS_CONNECTION,
      useFactory: async (): Promise<NatsConnection> => {
        const url = process.env.NATS_URL ?? 'nats://localhost:4222';
        const nc = await connect(natsConnectionOptions(url));
        watchNatsConnection(nc, new Logger(NatsModule.name));
        NatsModule.nc = nc;
        NatsModule.js = nc.jetstream();
        NatsModule.jsm = await nc.jetstreamManager();
        return nc;
      },
    };

    const jetstreamProvider = {
      provide: NATS_JETSTREAM,
      useFactory: (): JetStreamClient => NatsModule.js,
      inject: [NATS_CONNECTION],
    };

    const serviceProvider = {
      provide: NatsService,
      useFactory: (): NatsService => new NatsService(NatsModule.nc, NatsModule.js, NatsModule.jsm),
      inject: [NATS_CONNECTION],
    };

    return {
      module: NatsModule,
      providers: [connectionProvider, jetstreamProvider, serviceProvider],
      exports: [NatsService, NATS_CONNECTION, NATS_JETSTREAM],
    };
  }

  async onApplicationBootstrap(): Promise<void> {
    this.logger.log(`Connected to NATS at ${process.env.NATS_URL ?? 'nats://localhost:4222'}`);
  }
}
