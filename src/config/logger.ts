import pino from 'pino';
import { env } from './env.js';

export const logger = pino({
  level: env.NODE_ENV === 'production' ? 'info' : 'debug',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      '*.otp',
      '*.otpHash',
      '*.accessTokenEncrypted',
      '*.refreshTokenEncrypted',
      '*.accessToken',
      '*.refreshToken'
    ],
    censor: '[REDACTED]'
  },
  base: {
    service: 'jeenora-server',
    env: env.NODE_ENV
  }
});
