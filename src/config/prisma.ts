import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { env } from './env.js';
import { logger } from './logger.js';

export const pgPool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 15000,
  connectionTimeoutMillis: 10000,
  statement_timeout: 8000,
  query_timeout: 8000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
  ...(env.DATABASE_URL.includes('sslmode=require')
    ? { ssl: { rejectUnauthorized: false } }
    : {})
});

pgPool.on('error', (err) => {
  logger.error({ err }, 'PostgreSQL pool idle client error');
});

const adapter = new PrismaPg(pgPool);

export const prisma = new PrismaClient({
  adapter
});
