/**
 * Unit tests for the NATS connection options and watcher — no NATS server needed.
 *
 * With nats.js defaults the client stops after 10 reconnect attempts and closes the connection for good, while the
 * process stays up: a NATS restart left learn-api answering 500 (CONNECTION_CLOSED) until its pod was restarted.
 */
import type { Logger } from '@nestjs/common';
import type { NatsConnection, Status } from 'nats';

import { natsConnectionOptions, watchNatsConnection } from './nats.module';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeConnection(statuses: Status[], closed: Promise<unknown>): NatsConnection {
  return {
    status: () =>
      (async function* () {
        yield* statuses;
      })(),
    closed: () => closed,
  } as unknown as NatsConnection;
}

const fakeLogger = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }) as unknown as jest.Mocked<Logger>;

describe('natsConnectionOptions', () => {
  it('reconnects forever', () => {
    expect(natsConnectionOptions('nats://nats:4222')).toEqual({
      servers: 'nats://nats:4222',
      maxReconnectAttempts: -1,
      reconnectTimeWait: 2_000,
    });
  });
});

describe('watchNatsConnection', () => {
  it('logs disconnects and reconnects', async () => {
    const logger = fakeLogger();
    const statuses = [
      { type: 'disconnect', data: 'nats:4222' },
      { type: 'reconnect', data: 'nats:4222' },
    ] as Status[];

    watchNatsConnection(fakeConnection(statuses, new Promise(() => undefined)), logger, jest.fn());
    await flush();

    expect(logger.warn).toHaveBeenCalledWith('NATS disconnect: nats:4222');
    expect(logger.log).toHaveBeenCalledWith('NATS reconnected to nats:4222');
  });

  it('exits when the connection closes with an error', async () => {
    const logger = fakeLogger();
    const exit = jest.fn();

    watchNatsConnection(fakeConnection([], Promise.resolve(new Error('Authorization Violation'))), logger, exit);
    await flush();

    expect(logger.error).toHaveBeenCalledWith('NATS connection closed: Authorization Violation', expect.any(String));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('stays up when the app closes the connection itself', async () => {
    const exit = jest.fn();

    watchNatsConnection(fakeConnection([], Promise.resolve()), fakeLogger(), exit);
    await flush();

    expect(exit).not.toHaveBeenCalled();
  });
});
