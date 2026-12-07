import { hubspotPiece, shopifyPiece } from './commerceCrm.pieces.js';
import { gmailPiece, googleDrivePiece, googleSheetsPiece } from './google.pieces.js';
import {
  facebookLeadsPiece,
  facebookPagesPiece,
  instagramBusinessPiece,
  metaAdsPiece,
  whatsappPiece
} from './meta.pieces.js';
import { slackPiece, telegramBotPiece } from './messaging.pieces.js';
import type { EnginePieceDefinition } from './types.js';

export const ALL_ENGINE_PIECES: EnginePieceDefinition[] = [
  metaAdsPiece,
  facebookPagesPiece,
  facebookLeadsPiece,
  instagramBusinessPiece,
  whatsappPiece,
  gmailPiece,
  googleSheetsPiece,
  googleDrivePiece,
  shopifyPiece,
  hubspotPiece,
  slackPiece,
  telegramBotPiece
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
