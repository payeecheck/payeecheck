import { pino, type DestinationStream } from 'pino';

const secretKeys = ['secret', 'signingKey', 'signed_xdr'];

export function createLogger(destination: DestinationStream = pino.destination({ dest: 2, sync: true })) {
  return pino(
    {
      level: process.env.LOG_LEVEL ?? 'info',
      base: { service: 'payeecheck' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: [...secretKeys, ...secretKeys.map((k) => `*.${k}`), 'req.headers.authorization', 'req.headers.cookie'],
      serializers: { err: pino.stdSerializers.err },
    },
    destination,
  );
}

export const logger = createLogger();
