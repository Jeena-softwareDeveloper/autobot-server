import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from '../utils/appError.js';

interface WhisperSegment {
  avg_logprob?: number;
  no_speech_prob?: number;
  text?: string;
}

interface VerboseTranscriptionResponse {
  text?: string;
  language?: string;
  duration?: number;
  segments?: WhisperSegment[];
}

const SUPPORTED_EXTENSIONS = new Set(['m4a', 'mp3', 'wav', 'ogg', 'webm']);
const ALLOWED_DETECTED_LANGUAGES = new Set(['english', 'tamil', 'hindi']);

function resolveFilename(filename: string): string {
  const cleaned = filename.trim() || 'voice.m4a';
  const ext = cleaned.split('.').pop()?.toLowerCase();
  if (ext && SUPPORTED_EXTENSIONS.has(ext)) {
    return cleaned;
  }
  return 'voice.m4a';
}

function summarizeSegments(segments: WhisperSegment[] | undefined): {
  avgLogprob: number;
  avgNoSpeech: number;
} {
  if (!segments || segments.length === 0) {
    return { avgLogprob: -0.5, avgNoSpeech: 0 };
  }
  let logprobSum = 0;
  let noSpeechSum = 0;
  for (const seg of segments) {
    logprobSum += typeof seg.avg_logprob === 'number' ? seg.avg_logprob : -0.5;
    noSpeechSum += typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
  }
  return {
    avgLogprob: logprobSum / segments.length,
    avgNoSpeech: noSpeechSum / segments.length
  };
}

async function runGroqWhisper(
  audioBuffer: Buffer,
  filename: string,
  mimeType: string,
  language?: 'ta' | 'en' | 'hi'
): Promise<{
  transcript: string;
  detectedLanguage: string;
  avgLogprob: number;
  avgNoSpeech: number;
  duration: number;
}> {
  const endpoint = `${env.SPEECH_BASE_URL.replace(/\/+$/, '')}/audio/transcriptions`;
  const form = new FormData();
  const blob = new Blob([new Uint8Array(audioBuffer)], {
    type: mimeType || 'audio/mp4'
  });

  form.append('file', blob, resolveFilename(filename));
  form.append('model', env.SPEECH_MODEL);
  form.append('temperature', '0');
  form.append('response_format', 'verbose_json');
  if (language) {
    form.append('language', language);
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.SPEECH_API_KEY}`
    },
    body: form,
    signal: AbortSignal.timeout(30000)
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw AppError.badGateway(
      `Speech transcription failed with HTTP ${response.status}: ${errorText.slice(0, 200)}`,
      'SPEECH_TRANSCRIPTION_FAILED'
    );
  }

  const data = (await response.json()) as VerboseTranscriptionResponse;
  const transcript = data.text?.trim() ?? '';
  const detectedLanguage = (data.language ?? '').trim().toLowerCase();
  const stats = summarizeSegments(data.segments);

  return {
    transcript,
    detectedLanguage,
    avgLogprob: stats.avgLogprob,
    avgNoSpeech: stats.avgNoSpeech,
    duration: data.duration ?? 0
  };
}

export async function transcribeAudio(
  audioBuffer: Buffer,
  filename: string,
  mimeType: string,
  language?: 'ta' | 'en' | 'hi'
): Promise<{ transcript: string }> {
  if (!env.SPEECH_API_KEY || env.SPEECH_API_KEY === 'test_speech_placeholder') {
    throw AppError.badRequest(
      'Audio transcription key is not configured for Expo Go fallback. Use the EAS Android APK for live Google Voice typing or type manually.',
      'SPEECH_NOT_CONFIGURED'
    );
  }

  let selected = await runGroqWhisper(audioBuffer, filename, mimeType, language);

  if (
    !language &&
    (!selected.transcript ||
      !ALLOWED_DETECTED_LANGUAGES.has(selected.detectedLanguage) ||
      selected.avgLogprob < -0.65)
  ) {
    const [enResult, taResult] = await Promise.all([
      runGroqWhisper(audioBuffer, filename, mimeType, 'en'),
      runGroqWhisper(audioBuffer, filename, mimeType, 'ta')
    ]);

    const enScore = enResult.transcript
      ? enResult.avgLogprob - enResult.avgNoSpeech * 2
      : Number.NEGATIVE_INFINITY;
    const taScore = taResult.transcript
      ? taResult.avgLogprob - taResult.avgNoSpeech * 2
      : Number.NEGATIVE_INFINITY;

    selected = taScore > enScore ? taResult : enResult;
  }

  logger.info(
    {
      requestedLanguage: language ?? 'auto',
      detectedLanguage: selected.detectedLanguage || 'unknown',
      avgLogprob: Number(selected.avgLogprob.toFixed(3)),
      avgNoSpeech: Number(selected.avgNoSpeech.toFixed(3)),
      duration: selected.duration,
      bytes: audioBuffer.length,
      transcriptChars: selected.transcript.length
    },
    'Whisper speech transcription result'
  );

  if (!selected.transcript || (selected.avgNoSpeech > 0.78 && selected.avgLogprob < -0.9)) {
    throw AppError.badRequest(
      'No clear voice detected. Please hold the mic closer, select your language pill, and speak clearly.',
      'SPEECH_UNCLEAR_AUDIO'
    );
  }

  return { transcript: selected.transcript };
}
