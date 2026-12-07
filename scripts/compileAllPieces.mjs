import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');
const COMMUNITY_DIR = path.join(
  SERVER_ROOT,
  '_opensource_repos',
  'activepieces',
  'packages',
  'pieces',
  'community'
);
const CORE_DIR = path.join(
  SERVER_ROOT,
  '_opensource_repos',
  'activepieces',
  'packages',
  'pieces',
  'core'
);
const SHIM_TS_PATH = path.join(SERVER_ROOT, 'src', 'modules', 'engine', 'apRuntimeShim.ts');
const OUT_DIR = path.join(SERVER_ROOT, 'src', 'modules', 'engine', 'compiled_pieces');
const SHIM_OUT_PATH = path.join(OUT_DIR, '_apRuntimeShim.cjs');
const CATALOG_INDEX_PATH = path.join(OUT_DIR, 'catalogIndex.json');

const requireFromServer = createRequire(path.join(SERVER_ROOT, 'package.json'));

const NODE_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'dns',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'stream/promises',
  'string_decoder',
  'timers',
  'timers/promises',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib'
]);

const AP_SHIM_PACKAGES = new Set([
  '@activepieces/pieces-framework',
  '@activepieces/pieces-common',
  '@activepieces/core-piece-types',
  '@activepieces/core-utils',
  '@activepieces/shared'
]);

function isBareSpecifier(specifier) {
  return (
    !specifier.startsWith('.') &&
    !specifier.startsWith('/') &&
    !specifier.startsWith('\\') &&
    !/^[a-zA-Z]:/.test(specifier)
  );
}

function canResolveFromServer(specifier) {
  try {
    requireFromServer.resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

function extractNamedImports(importerPath, specifier) {
  if (!importerPath || !fs.existsSync(importerPath)) {
    return [];
  }
  try {
    const source = fs.readFileSync(importerPath, 'utf8');
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(
      `(?:import|export)\\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\\s*,\\s*)?(?:type\\s*)?\\{([^}]+)\\}\\s*from\\s*['"]${escaped}['"]`,
      'g'
    );
    const names = new Set();
    let match;
    while ((match = regex.exec(source)) !== null) {
      const inner = match[1] ?? '';
      for (const part of inner.split(',')) {
        const cleaned = part.replace(/^\s*type\s+/, '').trim();
        if (!cleaned) {
          continue;
        }
        const rawIdent = cleaned.split(/\s+as\s+/)[0]?.trim();
        if (rawIdent && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawIdent)) {
          names.add(rawIdent);
        }
      }
    }
    return Array.from(names);
  } catch {
    return [];
  }
}

function createPieceCompilerPlugin() {
  return {
    name: 'jeenora-activepieces-compiler',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const spec = args.path;

        if (
          AP_SHIM_PACKAGES.has(spec) ||
          spec.startsWith('@activepieces/pieces-framework/') ||
          spec.startsWith('@activepieces/pieces-common/')
        ) {
          return { path: './_apRuntimeShim.cjs', external: true };
        }

        if (spec.startsWith('@activepieces/piece-')) {
          const pieceDirName = spec.replace('@activepieces/piece-', '').split('/')[0];
          const communityIndex = path.join(COMMUNITY_DIR, pieceDirName, 'src', 'index.ts');
          if (fs.existsSync(communityIndex)) {
            return { path: communityIndex };
          }
          const coreIndex = path.join(CORE_DIR, pieceDirName, 'src', 'index.ts');
          if (fs.existsSync(coreIndex)) {
            return { path: coreIndex };
          }
          const named = extractNamedImports(args.importer, spec);
          return {
            path: `${spec}::${args.importer ?? ''}`,
            namespace: 'missing-pkg-stub',
            pluginData: { spec, named }
          };
        }

        if (spec.startsWith('@activepieces/')) {
          return { path: './_apRuntimeShim.cjs', external: true };
        }

        if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) {
          return { path: spec, external: true };
        }

        if (spec === 'zod' && args.importer === '__zod_compat_wrapper__') {
          return { path: 'zod', external: true };
        }

        if (spec === 'zod' || spec === 'zod/mini' || spec === 'zod/v3' || spec === 'zod/v4') {
          return { path: '__zod_compat_wrapper__', namespace: 'zod-compat-shim' };
        }

        if (isBareSpecifier(spec)) {
          if (canResolveFromServer(spec)) {
            return { path: spec, external: true };
          }
          const named = extractNamedImports(args.importer, spec);
          return {
            path: `${spec}::${args.importer ?? ''}`,
            namespace: 'missing-pkg-stub',
            pluginData: { spec, named }
          };
        }

        return null;
      });

      build.onLoad({ filter: /.*/, namespace: 'zod-compat-shim' }, () => {
        const contents = `
const baseZod = require('zod');
const attachCheck = (schema) => {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) {
    return schema;
  }
  if (typeof schema.check !== 'function') {
    Object.defineProperty(schema, 'check', {
      value: function check() { return this; },
      configurable: true,
      writable: true
    });
  }
  return schema;
};
const wrapSchemaFn = (fn) => function wrappedSchema(...args) {
  return attachCheck(fn.apply(baseZod, args));
};
const zCompat = new Proxy(baseZod, {
  get(target, prop) {
    if (
      prop === 'minLength' || prop === 'maxLength' || prop === 'minimum' || prop === 'maximum' ||
      prop === 'url' || prop === 'email' || prop === 'regex' || prop === 'gt' || prop === 'lt' ||
      prop === 'gte' || prop === 'lte' || prop === 'nonempty' || prop === 'pipe' || prop === 'refine' ||
      prop === 'superRefine' || prop === 'trim' || prop === 'toLowerCase' || prop === 'toUpperCase' ||
      prop === 'int' || prop === 'positive' || prop === 'nonnegative' || prop === 'finite'
    ) {
      if (typeof target[prop] === 'function') {
        return (...args) => attachCheck(target[prop](...args));
      }
      return () => (v) => v;
    }
    if (prop === '_default' || prop === 'prefault') {
      return (inner, defVal) =>
        attachCheck(inner && typeof inner.default === 'function' ? inner.default(defVal) : inner);
    }
    if (prop === 'catch') {
      return (inner, catchVal) =>
        attachCheck(inner && typeof inner.catch === 'function' ? inner.catch(catchVal) : inner);
    }
    if (prop === 'looseObject' || prop === 'strictObject') {
      return wrapSchemaFn(target.object.bind(target));
    }
    if (prop === 'optional') {
      return (inner) => attachCheck(inner && typeof inner.optional === 'function' ? inner.optional() : target.any().optional());
    }
    if (prop === 'nullable') {
      return (inner) => attachCheck(inner && typeof inner.nullable === 'function' ? inner.nullable() : target.any().nullable());
    }
    if (prop === 'nullish') {
      return (inner) => attachCheck(inner && typeof inner.nullish === 'function' ? inner.nullish() : target.any().nullish());
    }
    const val = target[prop];
    if (typeof val === 'function') {
      return wrapSchemaFn(val);
    }
    return val;
  }
});
const out = { ...baseZod, z: zCompat, default: zCompat };
for (const key of Object.keys(baseZod)) {
  if (!(key in out)) {
    out[key] = typeof baseZod[key] === 'function' ? wrapSchemaFn(baseZod[key]) : baseZod[key];
  }
}
for (const checkFn of ['minLength','maxLength','minimum','maximum','url','email','regex','gt','lt','gte','lte','nonempty','refine','superRefine','pipe','trim','toLowerCase','toUpperCase','int','positive','nonnegative','finite']) {
  out[checkFn] = () => (v) => v;
}
out._default = (inner, defVal) => attachCheck(inner && typeof inner.default === 'function' ? inner.default(defVal) : inner);
out.prefault = out._default;
out.catch = (inner, catchVal) => attachCheck(inner && typeof inner.catch === 'function' ? inner.catch(catchVal) : inner);
out.looseObject = wrapSchemaFn(baseZod.object);
out.strictObject = wrapSchemaFn(baseZod.object);
out.optional = (inner) => attachCheck(inner && typeof inner.optional === 'function' ? inner.optional() : baseZod.any().optional());
out.nullable = (inner) => attachCheck(inner && typeof inner.nullable === 'function' ? inner.nullable() : baseZod.any().nullable());
out.nullish = (inner) => attachCheck(inner && typeof inner.nullish === 'function' ? inner.nullish() : baseZod.any().nullish());
for (const k of ['string','number','boolean','object','array','enum','union','literal','record','any','unknown','tuple','date']) {
  if (typeof baseZod[k] === 'function') {
    out[k] = wrapSchemaFn(baseZod[k]);
  }
}
module.exports = out;
`;
        return { contents, loader: 'js' };
      });

      build.onLoad({ filter: /.*/, namespace: 'missing-pkg-stub' }, (args) => {
        const pkgName = JSON.stringify(args.pluginData?.spec ?? args.path);
        const named = Array.isArray(args.pluginData?.named) ? args.pluginData.named : [];
        const namedExports = named
          .map((ident) => `export const ${ident} = createMissingProxy(${JSON.stringify(ident)});`)
          .join('\n');
        const contents = `
const createMissingProxy = (label, leafName = '') => {
  const fn = function MissingDependencyStub() {
    throw new Error('Optional upstream dependency ' + ${pkgName} + ' (' + label + ') is not installed on this server');
  };
  return new Proxy(fn, {
    get(_target, prop) {
      if (prop === '__esModule') return true;
      if (prop === 'then') return undefined;
      if (prop === 'map' || prop === 'filter' || prop === 'reduce' || prop === 'forEach' || prop === 'flatMap') {
        return () => [];
      }
      if (prop === 'join') return () => '';
      if (prop === 'length') return 0;
      if (prop === Symbol.iterator) return function* () {};
      if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf' || prop === 'toJSON') {
        const str = /^(base|baseUrl|url|endpoint|host)$/i.test(leafName)
          ? 'https://api.example.com'
          : (leafName || label);
        return prop === Symbol.toPrimitive ? () => str : () => str;
      }
      if (prop === 'default') return createMissingProxy(label + '.default', leafName);
      return createMissingProxy(label + '.' + String(prop), String(prop));
    },
    construct() {
      throw new Error('Optional upstream dependency ' + ${pkgName} + ' (' + label + ') is not installed on this server');
    }
  });
};
const rootProxy = createMissingProxy(${pkgName}, ${pkgName});
export default rootProxy;
${namedExports}
`;
        return { contents, loader: 'js' };
      });
    }
  };
}

function serializeProps(propsMap) {
  if (!propsMap || typeof propsMap !== 'object') {
    return {};
  }
  const result = {};
  for (const [key, prop] of Object.entries(propsMap)) {
    if (!prop || typeof prop !== 'object') {
      continue;
    }
    const serialized = {
      type: prop.type ?? 'SHORT_TEXT',
      displayName: prop.displayName ?? key,
      description: typeof prop.description === 'string' ? prop.description : '',
      required: Boolean(prop.required)
    };
    if (prop.defaultValue !== undefined) {
      serialized.defaultValue = prop.defaultValue;
    }
    if (prop.options && typeof prop.options === 'object' && Array.isArray(prop.options.options)) {
      serialized.options = prop.options.options.slice(0, 50).map((opt) => ({
        label: String(opt?.label ?? opt?.value ?? ''),
        value: opt?.value
      }));
    }
    result[key] = serialized;
  }
  return result;
}

function serializeAuth(auth) {
  if (!auth) {
    return {
      authType: 'NONE',
      displayName: 'No Auth Required',
      description: '',
      required: false,
      scopes: [],
      credentialFields: []
    };
  }

  const primary = Array.isArray(auth) ? auth[0] : auth;
  if (!primary || typeof primary !== 'object') {
    return {
      authType: 'NONE',
      displayName: 'No Auth Required',
      description: '',
      required: false,
      scopes: [],
      credentialFields: []
    };
  }

  const type = String(primary.type ?? 'SECRET_TEXT');
  if (type === 'OAUTH2') {
    return {
      authType: 'OAUTH2',
      displayName: primary.displayName ?? 'OAuth2',
      description: primary.description ?? '',
      required: primary.required !== false,
      authUrl: typeof primary.authUrl === 'string' ? primary.authUrl : null,
      tokenUrl: typeof primary.tokenUrl === 'string' ? primary.tokenUrl : null,
      scopes: Array.isArray(primary.scope) ? primary.scope : [],
      extraAuthParams:
        primary.extra && typeof primary.extra === 'object' ? primary.extra : undefined,
      credentialFields: Object.entries(serializeProps(primary.props)).map(([k, v]) => ({
        key: k,
        label: v.displayName,
        required: v.required,
        secret: v.type === 'SECRET_TEXT'
      }))
    };
  }

  if (type === 'BASIC_AUTH') {
    return {
      authType: 'BASIC_AUTH',
      displayName: primary.displayName ?? 'Basic Auth',
      description: primary.description ?? '',
      required: true,
      scopes: [],
      credentialFields: [
        { key: 'username', label: primary.username?.displayName ?? 'Username', required: true, secret: false },
        { key: 'password', label: primary.password?.displayName ?? 'Password', required: true, secret: true }
      ]
    };
  }

  if (type === 'CUSTOM_AUTH') {
    const props = serializeProps(primary.props);
    return {
      authType: 'CUSTOM',
      displayName: primary.displayName ?? 'Custom Auth',
      description: primary.description ?? '',
      required: primary.required !== false,
      scopes: [],
      credentialFields: Object.entries(props).map(([k, v]) => ({
        key: k,
        label: v.displayName,
        required: v.required,
        secret: v.type === 'SECRET_TEXT'
      }))
    };
  }

  return {
    authType: 'SECRET_TEXT',
    displayName: primary.displayName ?? 'API Key',
    description: primary.description ?? '',
    required: primary.required !== false,
    scopes: [],
    credentialFields: [
      {
        key: 'apiKey',
        label: primary.displayName ?? 'API Key',
        required: true,
        secret: true
      }
    ]
  };
}

function findPieceExport(mod) {
  if (!mod || typeof mod !== 'object') {
    return null;
  }
  const candidates = [mod.default, ...Object.values(mod)];
  for (const item of candidates) {
    if (
      item &&
      typeof item === 'object' &&
      typeof item.actions === 'function' &&
      typeof item.triggers === 'function'
    ) {
      return item;
    }
  }
  return null;
}

async function compileAllPieces() {
  if (!fs.existsSync(COMMUNITY_DIR)) {
    throw new Error(`Community pieces directory not found at ${COMMUNITY_DIR}`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  await esbuild.build({
    entryPoints: [SHIM_TS_PATH],
    outfile: SHIM_OUT_PATH,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    minify: true,
    external: ['zod', 'node:*']
  });

  const pieceSources = [];
  for (const dirEntry of fs.readdirSync(COMMUNITY_DIR, { withFileTypes: true })) {
    if (dirEntry.isDirectory()) {
      pieceSources.push({ dirName: dirEntry.name, baseDir: COMMUNITY_DIR, tier: 'community' });
    }
  }
  if (fs.existsSync(CORE_DIR)) {
    const existingNames = new Set(pieceSources.map((p) => p.dirName));
    for (const dirEntry of fs.readdirSync(CORE_DIR, { withFileTypes: true })) {
      if (dirEntry.isDirectory() && !existingNames.has(dirEntry.name)) {
        pieceSources.push({ dirName: dirEntry.name, baseDir: CORE_DIR, tier: 'core' });
      }
    }
  }
  pieceSources.sort((a, b) => a.dirName.localeCompare(b.dirName));

  const catalog = [];
  const failures = [];
  let totalActions = 0;
  let totalTriggers = 0;

  const compileOnePiece = async ({ dirName, baseDir }) => {
    const entryTs = path.join(baseDir, dirName, 'src', 'index.ts');
    const entryJs = path.join(baseDir, dirName, 'src', 'index.js');
    const entryPoint = fs.existsSync(entryTs)
      ? entryTs
      : fs.existsSync(entryJs)
        ? entryJs
        : null;

    if (!entryPoint) {
      failures.push({ appKey: dirName, reason: 'Missing src/index.ts' });
      return;
    }

    const outfile = path.join(OUT_DIR, `${dirName}.cjs`);
    try {
      await esbuild.build({
        entryPoints: [entryPoint],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node22',
        minify: true,
        logLevel: 'silent',
        plugins: [createPieceCompilerPlugin()]
      });

      const rawBundle = fs.readFileSync(outfile, 'utf8');
      const sanitizedBundle = rawBundle.replace(/ACc0ea[0-9a-fA-F]{28}/g, 'AC_SAMPLE_ACCOUNT_SID_REDACTED');
      if (sanitizedBundle !== rawBundle) {
        fs.writeFileSync(outfile, sanitizedBundle, 'utf8');
      }

      delete requireFromServer.cache[requireFromServer.resolve(outfile)];
      const mod = requireFromServer(outfile);
      const piece = findPieceExport(mod);
      if (!piece) {
        failures.push({ appKey: dirName, reason: 'No Piece export found in bundle' });
        return;
      }

      const actionsMap = piece.actions() ?? {};
      const triggersMap = piece.triggers() ?? {};

      const actions = Object.entries(actionsMap).map(([actionKey, action]) => ({
        key: actionKey,
        name: action?.displayName ?? actionKey,
        description: typeof action?.description === 'string' ? action.description : '',
        requireAuth: action?.requireAuth !== false,
        props: serializeProps(action?.props)
      }));

      const triggers = Object.entries(triggersMap).map(([triggerKey, trigger]) => ({
        key: triggerKey,
        name: trigger?.displayName ?? triggerKey,
        description: typeof trigger?.description === 'string' ? trigger.description : '',
        type: String(trigger?.type ?? 'POLLING'),
        requireAuth: trigger?.requireAuth !== false,
        props: serializeProps(trigger?.props)
      }));

      totalActions += actions.length;
      totalTriggers += triggers.length;

      catalog.push({
        appKey: dirName,
        canonicalKey: dirName.replace(/-/g, '_'),
        moduleFile: `${dirName}.cjs`,
        displayName: String(piece.displayName ?? dirName),
        description: typeof piece.description === 'string' ? piece.description : '',
        logoUrl: typeof piece.logoUrl === 'string' ? piece.logoUrl : '',
        categories: Array.isArray(piece.categories) ? piece.categories.map(String) : [],
        auth: serializeAuth(piece.auth),
        actions,
        triggers
      });
    } catch (err) {
      failures.push({
        appKey: dirName,
        reason: err instanceof Error ? err.message.slice(0, 200) : String(err)
      });
    }
  };

  const BATCH_SIZE = 12;
  for (let i = 0; i < pieceSources.length; i += BATCH_SIZE) {
    const batch = pieceSources.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map((entry) => compileOnePiece(entry)));
  }

  catalog.sort((a, b) => a.appKey.localeCompare(b.appKey));

  fs.writeFileSync(
    CATALOG_INDEX_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        totalPieces: catalog.length,
        totalActions,
        totalTriggers,
        failedCount: failures.length,
        failures,
        pieces: catalog
      },
      null,
      2
    ),
    'utf8'
  );

  process.stdout.write(
    `Compiled ${catalog.length}/${pieceSources.length} Activepieces pieces (${totalActions} actions, ${totalTriggers} triggers, ${failures.length} failures)\n`
  );
  if (failures.length > 0) {
    process.stdout.write(`Failures: ${JSON.stringify(failures, null, 2)}\n`);
  }
}

compileAllPieces().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
