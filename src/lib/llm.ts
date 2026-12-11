import { env } from '../config/env';

const baseUrl = () => env.DEEPSEEK_BASE_URL.replace(/\/+$/, '');

async function chatCompletion(system: string, user: string, jsonMode: boolean, timeoutMs: number): Promise<string> {
  const res = await fetch(`${baseUrl()}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({
      model: env.DEEPSEEK_MODEL,
      temperature: 0.4,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {})
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return body.choices?.[0]?.message?.content?.trim() ?? '';
}

/** Short copy generation (workflow messages). Returns null on failure so callers use their fallback. */
export async function generateText(system: string, user: string, timeoutMs = 20_000): Promise<string | null> {
  try {
    const text = await chatCompletion(system, user, false, timeoutMs);
    return text || null;
  } catch {
    return null;
  }
}

export async function generateJson<T>(system: string, user: string, timeoutMs = 30_000): Promise<T | null> {
  try {
    const text = await chatCompletion(`${system}\nRespond with a single JSON object only.`, user, true, timeoutMs);
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
