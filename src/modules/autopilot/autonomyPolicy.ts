export type AutonomyTier = 'AUTO' | 'APPROVAL' | 'INFO';

/** Read-only or reversible actions Jeenu may run without asking. Everything else (spend, bulk sends, money) needs one tap. */
const AUTO_ACTIONS = new Set([
  'meta_ads:get_account_summary',
  'meta_ads:list_campaigns',
  'whatsapp:get_channel_summary',
  'whatsapp:list_conversations'
]);

export function tierForAction(appKey: string, actionKey: string): AutonomyTier {
  return AUTO_ACTIONS.has(`${appKey}:${actionKey}`) ? 'AUTO' : 'APPROVAL';
}
