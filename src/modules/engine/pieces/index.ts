import { metaAdsPiece, whatsappPiece } from './meta.pieces.js';
import type { EnginePieceDefinition } from './types.js';
import { aiVoiceCallPiece } from './voice.pieces.js';

export const ALL_ENGINE_PIECES: EnginePieceDefinition[] = [
  metaAdsPiece,
  whatsappPiece,
  aiVoiceCallPiece
];

export const PIECE_REGISTRY = new Map<string, EnginePieceDefinition>(
  ALL_ENGINE_PIECES.map((piece) => [piece.appKey, piece])
);

export function getEnginePiece(appKey: string): EnginePieceDefinition | null {
  return PIECE_REGISTRY.get(appKey.trim().toLowerCase()) ?? null;
}

export type {
  DecryptedPieceCredentials,
  EnginePieceDefinition,
  PieceActionDefinition,
  PieceAuthType,
  PieceCategory,
  PieceCredentialField
} from './types.js';
