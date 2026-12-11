import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env';

/**
 * Registry metadata lives in `src/mastra/public/registry`; Mastra copies `public/` next to
 * the bundled server, so the same files resolve under `mastra dev`, `mastra build` and tsx.
 */
function locateRegistryDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    env.REGISTRY_DIR,
    path.resolve('registry'),
    path.resolve('public/registry'),
    path.resolve('src/mastra/public/registry'),
    path.resolve(here, 'registry'),
    path.resolve(here, '../mastra/public/registry'),
    path.resolve(here, '../../src/mastra/public/registry')
  ].filter((p): p is string => Boolean(p));
  const found = candidates.find((dir) => fs.existsSync(path.join(dir, 'catalog', 'catalogIndex.json')));
  if (!found) {
    throw new Error(`Registry metadata not found. Looked in:\n${candidates.join('\n')}`);
  }
  return found;
}

let registryDir: string | null = null;

export function registryPath(...parts: string[]): string {
  registryDir ??= locateRegistryDir();
  return path.join(registryDir, ...parts);
}

export function readRegistryJson<T>(...parts: string[]): T {
  return JSON.parse(fs.readFileSync(registryPath(...parts), 'utf8')) as T;
}

/** Every `*.json` file in a registry sub-directory, parsed. */
export function readRegistryDir<T>(...parts: string[]): T[] {
  const dir = registryPath(...parts);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as T);
}
