import { Logger } from '@nestjs/common';
import { StringCodec } from 'nats';
import { NatsService } from './nats.module';

/**
 * The handler's error must reach the log. nestjs-pino treats arguments after a string message as printf values,
 * so `logger.warn('msg', err)` dropped `err`; the error has to be in the first (object) argument.
 */
describe('NatsService.subscribeDurable — handler error is logged', () => {
  afterEach(() => jest.restoreAllMocks());

  async function runOnce(redeliveryCount: number, maxDeliver: number) {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const msg = {
      subject: 'skillmaster.ADD_ASSIGNMENT',
      data: StringCodec().encode('{}'),
      info: { redeliveryCount },
      ack: jest.fn(),
      nak: jest.fn(),
      term: jest.fn(),
    };
    let done!: () => void;
    const consumed = new Promise<void>((r) => (done = r));
    const js = {
      consumers: {
        get: async () => ({
          consume: async () =>
            (async function* () {
              yield msg;
              done();
            })(),
        }),
      },
      publish: jest.fn(),
    };
    const jsm = {
      streams: { info: async () => ({ config: { subjects: ['skillmaster.>', 'skillmaster.ADD_ASSIGNMENT.dlq'] } }) },
      consumers: { add: async () => undefined },
    };
    const service = new NatsService({} as never, js as never, jsm as never);
    const boom = new Error('invalid input value for enum assignment_assigntype_enum: "7"');

    await service.subscribeDurable({
      stream: 'SKILLMASTER',
      subject: 'skillmaster.ADD_ASSIGNMENT',
      durable: 'd',
      maxDeliver,
      handler: async () => {
        throw boom;
      },
    });
    await consumed;
    await new Promise((r) => setImmediate(r));
    return { warn, error, msg, boom };
  }

  it('puts err in the first argument when it naks', async () => {
    const { warn, msg, boom } = await runOnce(1, 5);
    expect(msg.nak).toHaveBeenCalled();
    expect(warn.mock.calls[0][0]).toMatchObject({ err: boom, subject: 'skillmaster.ADD_ASSIGNMENT' });
  });

  it('puts err in the first argument when it dead-letters', async () => {
    const { error, msg, boom } = await runOnce(5, 5);
    expect(msg.term).toHaveBeenCalled();
    expect(error.mock.calls[0][0]).toMatchObject({ err: boom, subject: 'skillmaster.ADD_ASSIGNMENT' });
  });
});
