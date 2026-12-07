import 'dotenv/config';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

interface StepReport {
  check: string;
  status: 'PASS' | 'FAIL';
  detail: string;
}

const EXPECTED_WEB_CLIENT_ID =
  '119469943533-qhp5ubtte935q8k1ib2qsl45as034va7.apps.googleusercontent.com';
const EXPECTED_ANDROID_CLIENT_ID =
  '119469943533-3e2s2rulcguspgtjg179j9gk54ge46dm.apps.googleusercontent.com';
const EXPECTED_PACKAGE = 'com.jeenora.business';
const EXPECTED_EAS_PROJECT_ID = 'b6b780a8-45fa-491e-8699-2c5dc69ea1ff';

function parseDotEnv(filePath: string): Record<string, string> {
  const raw = fs.readFileSync(filePath, 'utf8');
  const map: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim().replace(/^"(.*)"$/, '$1');
    map[key] = val;
  }
  return map;
}

async function run(): Promise<void> {
  const results: StepReport[] = [];
  const serverDir = path.resolve(__dirname, '..');
  const rootDir = path.resolve(serverDir, '..');
  const appDir = path.join(rootDir, 'app');

  const appJson = JSON.parse(fs.readFileSync(path.join(appDir, 'app.json'), 'utf8')) as {
    expo?: {
      scheme?: string;
      owner?: string;
      android?: { package?: string };
      extra?: { eas?: { projectId?: string } };
      plugins?: unknown[];
    };
  };
  const easJson = JSON.parse(fs.readFileSync(path.join(appDir, 'eas.json'), 'utf8')) as {
    build?: Record<
      string,
      {
        android?: { buildType?: string };
        env?: Record<string, string>;
      }
    >;
  };
  const appEnv = parseDotEnv(path.join(appDir, '.env'));
  const serverEnv = parseDotEnv(path.join(serverDir, '.env'));
  const npmrc = fs.readFileSync(path.join(appDir, '.npmrc'), 'utf8');

  assert.equal(appJson.expo?.android?.package, EXPECTED_PACKAGE);
  assert.equal(appJson.expo?.scheme, 'jeenora');
  assert.equal(appJson.expo?.owner, 'jeena4493');
  assert.equal(appJson.expo?.extra?.eas?.projectId, EXPECTED_EAS_PROJECT_ID);

  const plugins = appJson.expo?.plugins ?? [];
  const googlePlugin = plugins.find(
    (entry) => Array.isArray(entry) && entry[0] === '@react-native-google-signin/google-signin'
  ) as [string, { iosUrlScheme?: string }] | undefined;
  assert.ok(googlePlugin, '@react-native-google-signin/google-signin plugin missing in app.json');
  assert.ok(
    googlePlugin[1]?.iosUrlScheme?.startsWith('com.googleusercontent.apps.'),
    'iosUrlScheme must start with com.googleusercontent.apps.'
  );

  const buildPropsPlugin = plugins.find(
    (entry) => Array.isArray(entry) && entry[0] === 'expo-build-properties'
  ) as [string, { android?: { usesCleartextTraffic?: boolean } }] | undefined;
  assert.equal(
    buildPropsPlugin?.[1]?.android?.usesCleartextTraffic,
    true,
    'expo-build-properties android.usesCleartextTraffic must be true for LAN HTTP testing'
  );
  results.push({
    check: '1. app.json & Plugins',
    status: 'PASS',
    detail: `package=${EXPECTED_PACKAGE}, projectId=${EXPECTED_EAS_PROJECT_ID}, cleartext=true`
  });

  const previewBuild = easJson.build?.['preview'];
  assert.equal(previewBuild?.android?.buildType, 'apk');
  assert.equal(previewBuild?.env?.['EXPO_PUBLIC_GOOGLE_CLIENT_ID'], EXPECTED_WEB_CLIENT_ID);
  assert.equal(appEnv['EXPO_PUBLIC_GOOGLE_CLIENT_ID'], EXPECTED_WEB_CLIENT_ID);
  assert.ok(npmrc.includes('legacy-peer-deps=true'), '.npmrc must set legacy-peer-deps=true');
  results.push({
    check: '2. eas.json, .npmrc & app/.env',
    status: 'PASS',
    detail: `preview=apk, webClientId matched, legacy-peer-deps=true`
  });

  const configuredServerIds = (serverEnv['GOOGLE_CLIENT_ID'] ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  assert.ok(
    configuredServerIds.includes(EXPECTED_WEB_CLIENT_ID),
    'server/.env GOOGLE_CLIENT_ID missing Web Client ID'
  );
  assert.ok(
    configuredServerIds.includes(EXPECTED_ANDROID_CLIENT_ID),
    'server/.env GOOGLE_CLIENT_ID missing Android Client ID'
  );
  results.push({
    check: '3. server/.env Google Audience',
    status: 'PASS',
    detail: `${configuredServerIds.length} Google Client IDs registered`
  });

  const apiBase = previewBuild?.env?.['EXPO_PUBLIC_API_BASE_URL'] ?? 'http://127.0.0.1:4000/api/v1';
  const serverOrigin = apiBase.replace(/\/api\/v1\/?$/, '');
  const healthResponse = await fetch(`${serverOrigin}/health`);
  assert.equal(healthResponse.status, 200, `Expected 200 from ${serverOrigin}/health`);
  const healthBody = (await healthResponse.json()) as {
    success?: boolean;
    data?: { status?: string; database?: string; queue?: string };
  };
  assert.equal(healthBody.success, true);
  assert.equal(healthBody.data?.database, 'up');
  assert.equal(healthBody.data?.queue, 'up');
  results.push({
    check: '4. LAN API Server Reachability',
    status: 'PASS',
    detail: `${serverOrigin}/health -> db=${healthBody.data?.database}, queue=${healthBody.data?.queue}`
  });

  const authCheckRes = await fetch(`${apiBase.replace(/\/+$/, '')}/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      idToken: 'invalid_google_token_verification_probe',
      deviceId: 'verify-script-device-id'
    })
  });
  const authCheckJson = (await authCheckRes.json()) as {
    success?: boolean;
    error?: { code?: string; message?: string };
  };
  assert.equal(authCheckRes.status, 401);
  assert.equal(authCheckJson.error?.code, 'INVALID_GOOGLE_TOKEN');
  results.push({
    check: '5. Backend /auth/google Endpoint',
    status: 'PASS',
    detail: `HTTP 401 INVALID_GOOGLE_TOKEN (GOOGLE_CLIENT_ID active, not unconfigured)`
  });

  const certsRes = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  assert.equal(certsRes.status, 200);
  const certsBody = (await certsRes.json()) as { keys?: unknown[] };
  assert.ok(Array.isArray(certsBody.keys) && certsBody.keys.length > 0);
  results.push({
    check: '6. Google OAuth2 Certs Reachability',
    status: 'PASS',
    detail: `${certsBody.keys.length} live Google JWKS public keys fetched`
  });

  execSync('npx tsc --noEmit', { cwd: appDir, stdio: 'pipe' });
  results.push({
    check: '7. Mobile TypeScript Check',
    status: 'PASS',
    detail: 'npx tsc --noEmit exited 0'
  });

  const resolvedConfigRaw = execSync('npx expo config --type prebuild --json', {
    cwd: appDir,
    stdio: 'pipe',
    encoding: 'utf8'
  });
  const resolvedConfig = JSON.parse(resolvedConfigRaw) as {
    android?: { package?: string };
    ios?: { infoPlist?: { CFBundleURLTypes?: Array<{ CFBundleURLSchemes?: string[] }> } };
  };
  assert.equal(resolvedConfig.android?.package, EXPECTED_PACKAGE);
  results.push({
    check: '8. Expo Prebuild Plugin Resolution',
    status: 'PASS',
    detail: `npx expo config --type prebuild succeeded (package=${resolvedConfig.android?.package})`
  });

  execSync('npm ci --dry-run', { cwd: appDir, stdio: 'pipe' });
  results.push({
    check: '9. EAS Dependency Lockfile Dry-Run',
    status: 'PASS',
    detail: 'npm ci --dry-run exited 0 (with .npmrc legacy-peer-deps=true)'
  });

  console.table(results);
}

run().catch((err: unknown) => {
  console.error('PRE-BUILD VERIFICATION FAILED:', err);
  process.exit(1);
});
