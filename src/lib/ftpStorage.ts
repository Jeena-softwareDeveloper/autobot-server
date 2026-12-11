import { Client } from 'basic-ftp';
import { posix as pathPosix } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { logger } from '../config/logger.js';
import { getPlatformConfig, type PlatformConfig } from '../modules/platform/platformSettings.js';
import { AppError } from '../utils/appError.js';

const FTP_TIMEOUT_MS = 30_000;

// The FTP account allows a single session at a time, so every operation runs through one queue.
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function hasFtpCredentials(ftp: PlatformConfig['ftp']): boolean {
  return Boolean(ftp.host && ftp.user && ftp.password);
}

export async function isFtpStorageConfigured(): Promise<boolean> {
  return hasFtpCredentials((await getPlatformConfig()).ftp);
}

async function withClient<T>(
  operation: string,
  work: (client: Client, baseDir: string) => Promise<T>
): Promise<T> {
  const { ftp } = await getPlatformConfig();
  if (!hasFtpCredentials(ftp)) {
    throw AppError.badRequest(
      'File storage is not set up yet. Please try again later.',
      'STORAGE_NOT_CONFIGURED'
    );
  }
  return enqueue(async () => {
    const client = new Client(FTP_TIMEOUT_MS);
    try {
      await client.access({
        host: ftp.host ?? undefined,
        port: ftp.port,
        user: ftp.user ?? undefined,
        password: ftp.password ?? undefined,
        secure: ftp.secure
      });
      return await work(client, ftp.baseDir);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      logger.warn({ err: error, operation }, 'FTP storage operation failed');
      throw new AppError(
        502,
        'STORAGE_UNREACHABLE',
        'File storage is unreachable right now. Please try again in a moment.',
        undefined
      );
    } finally {
      client.close();
    }
  });
}

/** Resolves a storage-relative path (e.g. `tenants/<id>/docs/x.pdf`) under the configured base folder. */
function resolveFtpPath(baseDir: string, relativePath: string): string {
  const normalized = pathPosix.normalize(`/${relativePath}`).replace(/^\/+/, '');
  if (normalized.startsWith('..')) {
    throw AppError.badRequest('Invalid storage path', 'STORAGE_INVALID_PATH');
  }
  return pathPosix.join(baseDir, normalized);
}

export async function ftpUpload(relativePath: string, data: Buffer): Promise<void> {
  await withClient('upload', async (client, baseDir) => {
    const remotePath = resolveFtpPath(baseDir, relativePath);
    await client.ensureDir(pathPosix.dirname(remotePath));
    await client.uploadFrom(Readable.from(data), remotePath);
  });
}

export async function ftpDownload(relativePath: string): Promise<Buffer> {
  return withClient('download', async (client, baseDir) => {
    const chunks: Buffer[] = [];
    const sink = new PassThrough();
    sink.on('data', (chunk: Buffer) => chunks.push(chunk));
    await client.downloadTo(sink, resolveFtpPath(baseDir, relativePath));
    return Buffer.concat(chunks);
  });
}

export async function ftpRemove(relativePaths: string[]): Promise<void> {
  if (relativePaths.length === 0) {
    return;
  }
  await withClient('remove', async (client, baseDir) => {
    for (const relativePath of relativePaths) {
      await client.remove(resolveFtpPath(baseDir, relativePath), true);
    }
  });
}

/** Admin connection check: log in, make sure the base folder exists, and list it. */
export async function testFtpConnection(): Promise<{ ok: boolean; message: string }> {
  const { ftp } = await getPlatformConfig();
  if (!hasFtpCredentials(ftp)) {
    return { ok: false, message: 'Set FTP host, username and password first.' };
  }
  return enqueue(async () => {
    const client = new Client(15_000);
    try {
      await client.access({
        host: ftp.host ?? undefined,
        port: ftp.port,
        user: ftp.user ?? undefined,
        password: ftp.password ?? undefined,
        secure: ftp.secure
      });
      await client.ensureDir(ftp.baseDir);
      const entries = await client.list();
      return {
        ok: true,
        message: `Connected to ${ftp.host}:${ftp.port}${ftp.secure ? ' (TLS)' : ''}. Folder ${ftp.baseDir} ready, ${entries.length} item(s).`
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'FTP test failed' };
    } finally {
      client.close();
    }
  });
}
