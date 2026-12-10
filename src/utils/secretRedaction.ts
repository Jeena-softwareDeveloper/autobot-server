// Ported & adapted from nod-main/src/server/redaction.ts + redaction-spans.ts

export interface RedactionSpan {
  start: number;
  end: number;
  replacement: string;
}

const hidden = '[redacted]';
const payloadDefault = 16_384;

function addRedactionSpan(
  spans: RedactionSpan[],
  start: number,
  end: number,
  replacement: string
): void {
  if (end <= start) return;
  if (spans.length >= 4096) throw new Error('Redaction match limit exceeded.');
  spans.push({ start, end, replacement });
}

const compiledGlobal = new WeakMap<RegExp, RegExp>();

function redactionMatches(
  input: string,
  pattern: RegExp,
  visit: (match: RegExpExecArray) => void,
  overlapping = false
): void {
  let expression = pattern.global && !pattern.sticky ? pattern : compiledGlobal.get(pattern);
  if (!expression) {
    expression = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '') + 'g');
    compiledGlobal.set(pattern, expression);
  }
  expression.lastIndex = 0;
  let count = 0;
  for (let match = expression.exec(input); match; match = expression.exec(input)) {
    if (++count > 8192) throw new Error('Redaction match limit exceeded.');
    visit(match);
    if (overlapping || !match[0].length) {
      expression.lastIndex =
        match.index +
        (expression.unicode && (input.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
    }
  }
}

function renderRedactionSpans(input: string, spans: RedactionSpan[]): string {
  if (!spans.length) return input;
  const merged: RedactionSpan[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = merged.at(-1);
    if (!previous || span.start >= previous.end) {
      merged.push({ ...span });
    } else {
      previous.end = Math.max(previous.end, span.end);
      if (previous.replacement !== span.replacement) {
        previous.replacement = hidden;
      }
    }
  }
  let result = '';
  let offset = 0;
  for (const span of merged) {
    result += input.slice(offset, span.start) + span.replacement;
    offset = span.end;
  }
  return result + input.slice(offset);
}

const secretNames =
  'password|passwd|pwd|passphrase|secret|clientsecret|authorization|proxyauthorization|cookie|setcookie|apikey|xapikey|xauthtoken|xcsrftoken|csrftoken|sessiontoken|accesskey|privatekey|signingkey|masterkey|vaultkey|token|accesstoken|refreshtoken|idtoken|bottoken|credential|credentials|otp|otpcode|verificationcode|totp|totpsecret|cvv|cvc|pan|cardnumber';
const secretKey = new RegExp(`^(?:${secretNames})$`, 'i');
const secretSuffix = new RegExp(
  `(?:${secretNames
    .split('|')
    .map((name) => `${name.length < 5 ? '(?:^|_)' : ''}${name.split('').join('_*')}`)
    .join('|')})$`,
  'i'
);
const fieldCharacters = String.raw`[\p{L}\p{N}_.$-]`;
const fieldIdentifier = new RegExp(`^${fieldCharacters}+$`, 'u');
const assignmentPrefix = new RegExp(
  String.raw`((["']?)(?<!${fieldCharacters})(${fieldCharacters}+)\2\s*[:=]\s*)`,
  'gu'
);
const assignmentValue = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;}&]+/y;

const privateKeyStart = '-----BEGIN [^-]*PRIVATE KEY-----';
const privateKeyPattern = new RegExp(privateKeyStart, 'g');
const bearerToken = /\bBearer\s+[A-Za-z0-9+/_.=:~-]+/gi;
const basicToken = /\bBasic\s+([A-Za-z0-9+/_.=:-]+)/gi;
const privateHeader =
  /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*[^\r\n]+/gi;
const privateRoute =
  /((?:https?:\/\/[^\s/"'<>]+)?\/(?:vault|credentials|approvals)\/)[^\s"'<>]+/gi;
const privateQuery =
  /([?&#](?:access_token|refresh_token|id_token|token|code|state|key|api_key|secret|password|signature|sig|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)=)[^\s&"'<>]*/gi;
const privateUserInfo = /(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi;
const base64Data = /\bdata:[^,\s]+;base64,[A-Za-z0-9+/=]+/g;

const tokenShapes = String.raw`\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b|${privateKeyStart}`;
const tokenShapesGlobal = new RegExp(tokenShapes, 'g');
const secretFieldCache = new Map<string, boolean>();

export function secretField(key: string): boolean {
  const cached = secretFieldCache.get(key);
  if (cached !== undefined) return cached;
  const result =
    secretKey.test(key.replace(/[^a-z0-9]/gi, '')) ||
    (fieldIdentifier.test(key) &&
      secretSuffix.test(
        key
          .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1_$2')
          .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1_$2')
          .replace(/[^a-z0-9]/gi, '_')
      ));
  if (secretFieldCache.size >= 1024) secretFieldCache.clear();
  secretFieldCache.set(key, result);
  return result;
}

function secretAssignmentSpans(input: string): RedactionSpan[] {
  if (!input.includes(':') && !input.includes('=')) return [];
  const spans: RedactionSpan[] = [];
  assignmentPrefix.lastIndex = 0;
  for (let match = assignmentPrefix.exec(input); match; match = assignmentPrefix.exec(input)) {
    const fieldName = match[3];
    if (!fieldName || !secretField(fieldName)) continue;
    assignmentValue.lastIndex = assignmentPrefix.lastIndex;
    const found = assignmentValue.exec(input);
    if (!found) continue;
    addRedactionSpan(spans, found.index, assignmentValue.lastIndex, hidden);
    assignmentPrefix.lastIndex = assignmentValue.lastIndex;
  }
  return spans;
}

function validBasic(token: string): boolean {
  const decoded = Buffer.from(token, 'base64');
  const encoded = decoded.toString('base64');
  return decoded.includes(58) && (token === encoded || token === encoded.replace(/=+$/u, ''));
}

export function secretTextSpans(input: string): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  const whole = (pattern: RegExp, replacement = hidden) =>
    redactionMatches(
      input,
      pattern,
      (match) => addRedactionSpan(spans, match.index, match.index + match[0].length, replacement),
      true
    );
  const suffix = (pattern: RegExp, trailing = 0) =>
    redactionMatches(
      input,
      pattern,
      (match) =>
        addRedactionSpan(
          spans,
          match.index + (match[1]?.length ?? 0),
          match.index + match[0].length - trailing,
          hidden
        ),
      true
    );

  if (input.includes('-----BEGIN ')) {
    let keyEnd = 0;
    redactionMatches(input, privateKeyPattern, (match) => {
      if (match.index < keyEnd) return;
      const bodyStart = match.index + match[0].length;
      const endMarker = match[0].replace('-----BEGIN ', '-----END ');
      const end = input.indexOf(endMarker, bodyStart);
      const nested = input.indexOf('-----BEGIN ', bodyStart);
      keyEnd = end >= 0 && (nested < 0 || nested > end) ? end + endMarker.length : input.length;
      addRedactionSpan(spans, match.index, keyEnd, hidden);
    });
  }
  whole(bearerToken);
  redactionMatches(
    input,
    basicToken,
    (match) => {
      if (match[1] && validBasic(match[1])) {
        addRedactionSpan(spans, match.index, match.index + match[0].length, hidden);
      }
    },
    true
  );
  if (input.includes(':')) whole(privateHeader);
  whole(tokenShapesGlobal);
  if (input.includes('/')) suffix(privateRoute);
  if (input.includes('=')) suffix(privateQuery);
  if (input.includes('://')) suffix(privateUserInfo, 1);
  for (const span of secretAssignmentSpans(input)) {
    addRedactionSpan(spans, span.start, span.end, span.replacement);
  }
  if (input.includes('data:')) whole(base64Data, '[binary omitted]');
  return spans;
}

export function redactSecretText(value: string): string {
  try {
    return renderRedactionSpans(value, secretTextSpans(value));
  } catch {
    return value.slice(0, 512).replace(bearerToken, hidden).replace(tokenShapesGlobal, hidden);
  }
}

function secretText(secrets: string[], minimumSecretLength = 8) {
  const values = [
    ...new Set(
      secrets
        .flatMap((value) => (typeof value === 'string' ? [value, value.trim()] : []))
        .filter((value) => value.length >= minimumSecretLength)
    )
  ].sort((a, b) => b.length - a.length);
  const secretVariants = [...new Set(values.flatMap((value) => [value, encodeURIComponent(value)]))]
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'));
  const secretPattern = secretVariants.length ? new RegExp(secretVariants.join('|'), 'g') : null;
  return (value: string): string => {
    const spans = secretTextSpans(value);
    if (secretPattern) {
      redactionMatches(
        value,
        secretPattern,
        (match) => addRedactionSpan(spans, match.index, match.index + match[0].length, hidden),
        true
      );
    }
    return renderRedactionSpans(value, spans);
  };
}

export function createErrorRedactor(secrets: string[] = []): (text: string) => string {
  const redactTextFn = secretText(secrets);
  return (input: string) => {
    try {
      return redactTextFn(input).slice(0, payloadDefault);
    } catch {
      return '[redacted error]';
    }
  };
}

export function withoutSecretKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length > 1 && typeof value[0] === 'string' && secretField(value[0])) {
      return [value[0], hidden];
    }
    return value.map(withoutSecretKeys);
  }
  if (!value || typeof value !== 'object') return value;
  const namedSecret =
    'name' in value && typeof (value as Record<string, unknown>)['name'] === 'string' &&
    secretField(String((value as Record<string, unknown>)['name']));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      secretField(key) || (namedSecret && key === 'value') ? hidden : withoutSecretKeys(entry)
    ])
  );
}
