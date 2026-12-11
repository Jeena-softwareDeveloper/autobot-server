/**
 * Produces the runtime catalog from a compiled pieces index (`catalogIndex.json`).
 * Usage: tsx scripts/slim-catalog.ts <path-to-full-catalogIndex.json>
 */
import fs from 'node:fs';
import path from 'node:path';

type Json = Record<string, any>;

const input = process.argv[2];
if (!input) {
  console.error('Usage: tsx scripts/slim-catalog.ts <path-to-full-catalogIndex.json>');
  process.exit(1);
}

const out = path.resolve('src/mastra/public/registry/catalog/catalogIndex.json');
const full = JSON.parse(fs.readFileSync(input, 'utf8')) as Json;

const clip = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > max ? `${value.slice(0, max - 1)}…` : value;

function slimProp(prop: Json): Json {
  return {
    type: prop.type,
    displayName: prop.displayName,
    ...(prop.description ? { description: clip(prop.description, 240) } : {}),
    required: Boolean(prop.required),
    ...(prop.defaultValue !== undefined ? { defaultValue: prop.defaultValue } : {}),
    ...(Array.isArray(prop.options) && prop.options.length > 0
      ? { options: prop.options.slice(0, 50) }
      : {})
  };
}

const pieces = (full.pieces as Json[]).map((piece) => ({
  appKey: piece.appKey,
  displayName: piece.displayName,
  description: clip(piece.description ?? '', 300),
  logoUrl: piece.logoUrl ?? null,
  categories: piece.categories ?? [],
  auth: {
    authType: piece.auth?.authType ?? 'NONE',
    authUrl: piece.auth?.authUrl ?? null,
    tokenUrl: piece.auth?.tokenUrl ?? null,
    scopes: piece.auth?.scopes ?? [],
    ...(piece.auth?.extraAuthParams ? { extraAuthParams: piece.auth.extraAuthParams } : {}),
    credentialFields: piece.auth?.credentialFields ?? []
  },
  actions: (piece.actions as Json[]).map((action) => ({
    key: action.key,
    name: action.name,
    description: clip(action.description ?? '', 300),
    props: Object.fromEntries(
      Object.entries((action.props ?? {}) as Record<string, Json>).map(([k, v]) => [k, slimProp(v)])
    )
  })),
  triggers: ((piece.triggers ?? []) as Json[]).map((t) => ({ key: t.key, name: t.name, type: t.type }))
}));

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(
  out,
  JSON.stringify({ generatedAt: full.generatedAt, totalPieces: pieces.length, pieces })
);
console.log(`Wrote ${pieces.length} apps to ${out} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
