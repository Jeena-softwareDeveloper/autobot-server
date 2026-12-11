import { PostgresStore } from '@mastra/pg';
import { env } from '../config/env';

export const storage = new PostgresStore({ id: 'autobots-pg', connectionString: env.DATABASE_URL });
