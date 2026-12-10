import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../config/logger.js';

export interface IndexedSkillEntry {
  id: string;
  slug: string;
  name: string;
  category: string;
  description: string;
  tags: string[];
  skillFile: string;
  resources: string[];
}

export interface LoadedAgentSkill {
  key: string;
  name: string;
  category: string;
  description: string;
  content: string;
  tags: string[];
  resources: string[];
}

interface SkillsIndexFile {
  generatedAt: string;
  totalSkills: number;
  hubSkillsImported: number;
  totalResourceFiles: number;
  skills: IndexedSkillEntry[];
}

/**
 * Curated SMB business, marketing, ads, sales, and growth skill IDs advertised
 * upfront in OpenClaw-style Phase 1 discovery so domain playbooks are never
 * drowned out by coding/science/security hub skills.
 */
const CURATED_BUSINESS_SKILL_IDS = new Set<string>([
  'paid-ads',
  'ad-creative',
  'marketing-ideas',
  'marketing-psychology',
  'social-content',
  'copywriting',
  'copy-editing',
  'content-marketer',
  'product-marketing-context',
  'local-retail-growth',
  'sales-automator',
  'pricing-strategy',
  'automate-whatsapp',
  'launch-strategy',
  'referral-program',
  'cold-email',
  'email-sequence',
  'analytics-tracking',
  'ab-test-setup',
  'page-cro',
  'form-cro',
  'lead-generation',
  'brand-guidelines-community',
  'seo-meta-optimizer',
  'artifacts',
  'business-finance',
  'calendar',
  'connected-apps',
  'customer-support',
  'data-and-spreadsheets',
  'documents-and-forms',
  'ecommerce-operations',
  'files-and-knowledge',
  'inbox',
  'project-operations',
  'research',
  'sales-and-crm',
  'schedules-and-watches',
  'subscriptions-and-bills',
  'visual-replies',
  'writing-and-content'
]);

const CORE_BOOST_KEYWORDS: Record<string, string[]> = {
  'local-retail-growth': [
    'maligai',
    'kirana',
    'grocery',
    'textile',
    'garment',
    'restaurant',
    'hotel',
    'salon',
    'clinic',
    'hardware',
    'retail',
    'shop',
    'store',
    'kadai',
    'ideas',
    'grow',
    'revenue',
    'sales',
    'enna pannalam'
  ],
  'marketing-ideas': [
    'idea',
    'ideas',
    'growth',
    'marketing',
    'promote',
    'customers',
    'sales',
    'loan',
    'offer'
  ],
  'marketing-psychology': [
    'offer',
    'discount',
    'urgency',
    'trust',
    'conversion',
    'persuasion',
    'psychology',
    'hook'
  ],
  'paid-ads': [
    'ad',
    'ads',
    'meta',
    'facebook',
    'fb',
    'instagram',
    'ig',
    'campaign',
    'adset',
    'ad set',
    'boost',
    'budget',
    'roas',
    'leads',
    'call',
    'offer',
    'run',
    'launch',
    'video',
    'poster'
  ],
  'ad-creative': [
    'ad',
    'ads',
    'creative',
    'headline',
    'copy',
    'caption',
    'hook',
    'video',
    'image',
    'poster',
    'reel',
    'offer',
    'cta'
  ],
  'social-content': ['post', 'social', 'instagram', 'facebook', 'page', 'reel', 'content'],
  'sales-automator': ['lead', 'leads', 'outreach', 'follow up', 'followup', 'email', 'sales', 'quote'],
  'pricing-strategy': ['price', 'pricing', 'discount', 'offer', 'combo', 'margin', 'bundle'],
  'automate-whatsapp': ['whatsapp', 'wa', 'message', 'broadcast', 'auto reply', 'reminder', 'chat'],
  copywriting: ['copy', 'landing', 'headline', 'cta', 'sales', 'page', 'script'],
  'business-finance': ['invoice', 'invoices', 'reconcile', 'receipt', 'due', 'overdue', 'expense', 'tax', 'gst', 'ledger', 'payable', 'receivable'],
  'sales-and-crm': ['crm', 'lead', 'leads', 'pipeline', 'outreach', 'renewal', 'followup', 'follow up', 'prospect', 'enrichment'],
  'customer-support': ['support', 'ticket', 'complaint', 'refund', 'escalation', 'helpdesk', 'reply'],
  'ecommerce-operations': ['shopify', 'order', 'orders', 'inventory', 'catalog', 'refund', 'shipping', 'fulfillment', 'sku'],
  'data-and-spreadsheets': ['sheet', 'sheets', 'spreadsheet', 'csv', 'excel', 'import', 'rows', 'table'],
  'connected-apps': ['app', 'apps', 'oauth', 'connect', 'integration', 'gmail', 'sheets', 'drive', 'slack'],
  'schedules-and-watches': ['schedule', 'cron', 'daily', 'weekly', 'watch', 'monitor', 'alert', 'reminder', 'check'],
  inbox: ['email', 'emails', 'gmail', 'inbox', 'thread', 'draft', 'reply', 'unread'],
  calendar: ['calendar', 'meeting', 'event', 'schedule', 'slot', 'availability', 'reschedule'],
  'subscriptions-and-bills': ['subscription', 'bill', 'billing', 'cancel', 'renewal', 'emi', 'due', 'utility'],
  'visual-replies': ['chart', 'dashboard', 'summary', 'metrics', 'compare', 'card', 'report']
};

let cachedIndex: SkillsIndexFile | null = null;
let cachedDir: string | null = null;

function resolveSkillsDir(): string | null {
  if (cachedDir && fs.existsSync(cachedDir)) {
    return cachedDir;
  }
  const candidates = [
    path.resolve(__dirname, 'skills'),
    path.resolve(process.cwd(), 'dist/modules/engine/skills'),
    path.resolve(process.cwd(), 'src/modules/engine/skills')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      cachedDir = dir;
      return dir;
    }
  }
  return null;
}

function parseFrontmatterContent(raw: string): {
  name: string;
  description: string;
  content: string;
} {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!fmMatch) {
    return { name: '', description: '', content: raw.trim() };
  }
  const frontmatter = fmMatch[1] ?? '';
  const content = (fmMatch[2] ?? '').trim();
  const nameLine = /^name:\s*(.+)$/m.exec(frontmatter);
  const descLine = /^description:\s*"?([\s\S]*?)"?\s*(?:\n[a-zA-Z0-9_-]+:|\s*$)/m.exec(
    frontmatter
  );
  return {
    name: nameLine?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '',
    description: descLine?.[1]?.replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '') ?? '',
    content
  };
}

/**
 * Scan references/ inside a folder skill on disk so newly added guides
 * (like paid-ads/references/meta-ads-indian-smb.md) are immediately discoverable.
 */
function discoverDiskResources(skillsDir: string, skillEntry: IndexedSkillEntry): string[] {
  const resourceSet = new Set<string>(skillEntry.resources);
  const slashIdx = skillEntry.skillFile.indexOf('/');
  if (slashIdx <= 0) {
    return Array.from(resourceSet);
  }
  const skillFolderRel = skillEntry.skillFile.slice(0, slashIdx);
  const skillFolderAbs = path.join(skillsDir, skillFolderRel);
  if (!fs.existsSync(skillFolderAbs)) {
    return Array.from(resourceSet);
  }

  for (const sub of ['references', 'templates', 'examples']) {
    const subAbs = path.join(skillFolderAbs, sub);
    if (!fs.existsSync(subAbs)) {
      continue;
    }
    try {
      for (const entry of fs.readdirSync(subAbs, { withFileTypes: true })) {
        if (entry.isFile() && !entry.name.startsWith('.')) {
          resourceSet.add(`${skillFolderRel}/${sub}/${entry.name}`);
        }
      }
    } catch {
      // Ignore unreadable directories
    }
  }
  return Array.from(resourceSet).sort();
}

function deduplicateSkills(rawSkills: IndexedSkillEntry[], skillsDir: string): IndexedSkillEntry[] {
  const merged = new Map<string, IndexedSkillEntry>();

  for (const raw of rawSkills) {
    const normalizedId = raw.id.toLowerCase();
    const resources = discoverDiskResources(skillsDir, raw);
    const enriched: IndexedSkillEntry = {
      ...raw,
      resources,
      category:
        raw.category === 'indian-smb-core' || CURATED_BUSINESS_SKILL_IDS.has(normalizedId)
          ? raw.category === 'general'
            ? 'business-marketing'
            : raw.category
          : raw.category
    };

    const existing = merged.get(normalizedId);
    if (!existing) {
      merged.set(normalizedId, enriched);
      continue;
    }

    // Prefer folder skill (SKILL.md with references/) over legacy flat .md,
    // while retaining indian-smb-core category priority and merged tags/resources.
    const preferIncoming =
      enriched.resources.length > existing.resources.length ||
      (enriched.skillFile.includes('/') && !existing.skillFile.includes('/'));

    const chosen = preferIncoming ? enriched : existing;
    const other = preferIncoming ? existing : enriched;

    merged.set(normalizedId, {
      ...chosen,
      category:
        existing.category === 'indian-smb-core' || enriched.category === 'indian-smb-core'
          ? 'indian-smb-core'
          : chosen.category,
      description:
        chosen.description.length >= other.description.length
          ? chosen.description
          : other.description,
      tags: Array.from(new Set([...chosen.tags, ...other.tags])),
      resources: Array.from(new Set([...chosen.resources, ...other.resources])).sort()
    });
  }

  return Array.from(merged.values());
}

export function loadSkillsIndex(): SkillsIndexFile {
  if (cachedIndex) {
    return cachedIndex;
  }

  const dir = resolveSkillsDir();
  if (!dir) {
    logger.warn('Engine skills directory not found; running with empty skill hub');
    cachedIndex = {
      generatedAt: new Date(0).toISOString(),
      totalSkills: 0,
      hubSkillsImported: 0,
      totalResourceFiles: 0,
      skills: []
    };
    return cachedIndex;
  }

  const indexPath = path.join(dir, 'skillsIndex.json');
  if (fs.existsSync(indexPath)) {
    const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as SkillsIndexFile;
    const deduped = deduplicateSkills(raw.skills, dir);
    cachedIndex = {
      ...raw,
      totalSkills: deduped.length,
      skills: deduped
    };
    return cachedIndex;
  }

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  const skills: IndexedSkillEntry[] = files.map((file) => {
    const key = file.replace(/\.md$/i, '');
    const parsed = parseFrontmatterContent(fs.readFileSync(path.join(dir, file), 'utf8'));
    return {
      id: key,
      slug: key,
      name: parsed.name || key,
      category: 'indian-smb-core',
      description: parsed.description || `Playbook for ${key}`,
      tags: CORE_BOOST_KEYWORDS[key] ?? [key.replace(/-/g, ' ')],
      skillFile: file,
      resources: []
    };
  });

  cachedIndex = {
    generatedAt: new Date().toISOString(),
    totalSkills: skills.length,
    hubSkillsImported: 0,
    totalResourceFiles: 0,
    skills
  };
  return cachedIndex;
}

function hydrateSkillFromDisk(entry: IndexedSkillEntry, maxChars = 6000): LoadedAgentSkill {
  const dir = resolveSkillsDir();
  let content = entry.description;

  if (dir) {
    const fullPath = path.join(dir, entry.skillFile);
    if (fs.existsSync(fullPath)) {
      const raw = fs.readFileSync(fullPath, 'utf8');
      const parsed = parseFrontmatterContent(raw);
      content = parsed.content.slice(0, maxChars);
    }
  }

  return {
    key: entry.id,
    name: entry.name,
    category: entry.category,
    description: entry.description,
    content,
    tags: entry.tags,
    resources: entry.resources
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesTermWholeWord(haystack: string, term: string): boolean {
  const pattern = term.includes(' ')
    ? escapeRegExp(term)
    : `\\b${escapeRegExp(term)}\\b`;
  return new RegExp(pattern, 'i').test(haystack);
}

/**
 * Curated Phase 1 catalog exposed to the agent so OpenClaw-style discovery sees
 * focused Marketing, Ads, Sales, Copywriting, Pricing, and SMB Growth skills.
 */
export function getBusinessSkillCatalog(): Array<{
  key: string;
  name: string;
  category: string;
  description: string;
  resources: string[];
}> {
  const idx = loadSkillsIndex();
  return idx.skills
    .filter(
      (s) =>
        s.category === 'indian-smb-core' ||
        s.category === 'business-marketing' ||
        CURATED_BUSINESS_SKILL_IDS.has(s.id.toLowerCase())
    )
    .map((skill) => ({
      key: skill.id,
      name: skill.name,
      category: skill.category,
      description: skill.description.slice(0, 220),
      resources: skill.resources
    }));
}

export function getSkillMetadataCatalog(): Array<{
  key: string;
  name: string;
  category: string;
  description: string;
  resourceCount: number;
}> {
  const idx = loadSkillsIndex();
  return idx.skills.map((skill) => ({
    key: skill.id,
    name: skill.name,
    category: skill.category,
    description: skill.description,
    resourceCount: skill.resources.length
  }));
}

/**
 * OpenClaw Phase 2: Load a specific SKILL.md playbook and its resource manifest on demand.
 */
export function loadSkillPlaybook(skillKey: string): {
  found: boolean;
  skill?: LoadedAgentSkill;
  error?: string;
} {
  const idx = loadSkillsIndex();
  const norm = skillKey.trim().toLowerCase();
  const entry =
    idx.skills.find((s) => s.id.toLowerCase() === norm) ??
    idx.skills.find((s) => s.slug.toLowerCase() === norm) ??
    idx.skills.find((s) => s.name.toLowerCase() === norm);

  if (!entry) {
    return {
      found: false,
      error: `Skill "${skillKey}" not found. Call search_skills to discover valid keys.`
    };
  }

  return {
    found: true,
    skill: hydrateSkillFromDisk(entry, 6500)
  };
}

/**
 * OpenClaw Phase 3: Read a bundled resource/reference file inside a skill directory on demand.
 */
export function readSkillResource(
  skillKey: string,
  resourcePath: string
): {
  found: boolean;
  path?: string;
  content?: string;
  error?: string;
} {
  const dir = resolveSkillsDir();
  if (!dir) {
    return { found: false, error: 'Skills directory unavailable.' };
  }

  const idx = loadSkillsIndex();
  const norm = skillKey.trim().toLowerCase();
  const entry =
    idx.skills.find((s) => s.id.toLowerCase() === norm) ??
    idx.skills.find((s) => s.slug.toLowerCase() === norm);

  if (!entry) {
    return { found: false, error: `Skill "${skillKey}" not found.` };
  }

  const cleanedRel = resourcePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const skillBaseDir = entry.skillFile.includes('/')
    ? entry.skillFile.slice(0, entry.skillFile.indexOf('/'))
    : '';

  const candidateRels = [
    cleanedRel,
    ...(skillBaseDir && !cleanedRel.startsWith(`${skillBaseDir}/`)
      ? [`${skillBaseDir}/${cleanedRel}`, `${skillBaseDir}/references/${cleanedRel}`]
      : [])
  ];

  const resolvedSkillsRoot = path.resolve(dir);
  for (const rel of candidateRels) {
    const absTarget = path.resolve(resolvedSkillsRoot, rel);
    if (!absTarget.startsWith(resolvedSkillsRoot + path.sep)) {
      continue;
    }
    if (fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()) {
      const content = fs.readFileSync(absTarget, 'utf8').slice(0, 6500);
      return {
        found: true,
        path: rel,
        content
      };
    }
  }

  return {
    found: false,
    error: `Resource "${resourcePath}" not found for skill "${entry.id}". Available resources: ${entry.resources.join(', ') || 'none'}`
  };
}

export function searchSkills(query: string, limit = 8): Array<{
  key: string;
  name: string;
  category: string;
  description: string;
  resources: string[];
}> {
  const idx = loadSkillsIndex();
  const q = query.trim().toLowerCase();
  if (!q) {
    return getBusinessSkillCatalog().slice(0, limit);
  }

  const tokens = Array.from(new Set(q.split(/[^a-z0-9]+/).filter((t) => t.length >= 2)));
  const scored = idx.skills.map((skill) => {
    let score = 0;
    const isBusiness =
      skill.category === 'indian-smb-core' ||
      skill.category === 'business-marketing' ||
      CURATED_BUSINESS_SKILL_IDS.has(skill.id.toLowerCase());

    const boostTerms = CORE_BOOST_KEYWORDS[skill.id];
    if (boostTerms) {
      for (const term of boostTerms) {
        if (matchesTermWholeWord(q, term)) {
          score += term.includes(' ') ? 8 : 5;
        }
      }
    }

    const nameHay = `${skill.id} ${skill.name}`.toLowerCase();
    const descHay = skill.description.toLowerCase();
    for (const token of tokens) {
      if (matchesTermWholeWord(nameHay, token)) {
        score += 5;
      } else if (matchesTermWholeWord(descHay, token)) {
        score += 2;
      }
      if (skill.tags.some((t) => t.toLowerCase() === token)) {
        score += 3;
      }
    }

    if (isBusiness && score > 0) {
      score += 6;
    }

    return { skill, score };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ skill }) => ({
      key: skill.id,
      name: skill.name,
      category: skill.category,
      description: skill.description.slice(0, 220),
      resources: skill.resources
    }));
}

export function selectRelevantSkills(params: {
  industry?: string | null;
  businessDetails?: string | null;
  userMessage: string;
  maxCount?: number;
}): LoadedAgentSkill[] {
  const idx = loadSkillsIndex();
  if (idx.skills.length === 0) {
    return [];
  }

  const userLower = params.userMessage.toLowerCase();
  const profileHay = [params.industry ?? '', params.businessDetails ?? '']
    .join(' ')
    .toLowerCase();
  const fullHaystack = `${profileHay} ${userLower}`;

  // Include 2+ char ad/marketing tokens (ad, fb, ig, wa, dm) while matching on word boundaries.
  const tokens = Array.from(
    new Set(fullHaystack.split(/[^a-z0-9]+/).filter((t) => t.length >= 2))
  );

  const scored = idx.skills.map((skill) => {
    let score = 0;
    const isBusiness =
      skill.category === 'indian-smb-core' ||
      skill.category === 'business-marketing' ||
      CURATED_BUSINESS_SKILL_IDS.has(skill.id.toLowerCase());

    const boostTerms = CORE_BOOST_KEYWORDS[skill.id];
    if (boostTerms) {
      for (const term of boostTerms) {
        if (matchesTermWholeWord(userLower, term)) {
          score += term.includes(' ') ? 10 : 6;
        } else if (matchesTermWholeWord(profileHay, term)) {
          score += 2;
        }
      }
    }

    const nameLower = `${skill.id} ${skill.name}`.toLowerCase();
    const descLower = skill.description.toLowerCase();

    for (const token of tokens) {
      if (token.length < 3 && !['ad', 'fb', 'ig', 'wa', 'dm'].includes(token)) {
        continue;
      }
      if (matchesTermWholeWord(nameLower, token)) {
        score += 4;
      } else if (matchesTermWholeWord(descLower, token)) {
        score += 1;
      }
      if (skill.tags.some((t) => t.toLowerCase() === token)) {
        score += 2;
      }
    }

    if (skill.category === 'indian-smb-core' && score > 0) {
      score += 5;
    } else if (isBusiness && score > 0) {
      score += 3;
    }

    // Strongly deprioritize non-business coding/science/security hub skills on business queries
    if (!isBusiness && score > 0) {
      score = Math.max(0, score - 6);
    }

    return { skill, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const maxCount = params.maxCount ?? 3;
  const seenSlugs = new Set<string>();
  const top: LoadedAgentSkill[] = [];
  for (const item of scored) {
    if (item.score <= 0) {
      break;
    }
    const dedupeKey = item.skill.slug.toLowerCase();
    if (seenSlugs.has(dedupeKey)) {
      continue;
    }
    seenSlugs.add(dedupeKey);
    top.push(hydrateSkillFromDisk(item.skill, 4500));
    if (top.length >= maxCount) {
      break;
    }
  }

  if (top.length > 0) {
    return top;
  }

  const fallback =
    idx.skills.find((s) => s.id === 'local-retail-growth') ?? idx.skills[0];
  return fallback ? [hydrateSkillFromDisk(fallback, 3500)] : [];
}

export function getSkillPlaybookInstructions(params: {
  requiredKeys: string[];
  industry?: string | null;
  businessDetails?: string | null;
  userMessage: string;
}): string[] {
  const idx = loadSkillsIndex();
  const byKey = new Map(idx.skills.map((skill) => [skill.id, skill]));
  const picked = new Map<string, LoadedAgentSkill>();

  for (const key of params.requiredKeys) {
    const found = byKey.get(key);
    if (found) {
      picked.set(found.id, hydrateSkillFromDisk(found));
    }
  }

  for (const match of selectRelevantSkills({
    industry: params.industry,
    businessDetails: params.businessDetails,
    userMessage: params.userMessage,
    maxCount: 2
  })) {
    if (!picked.has(match.key)) {
      picked.set(match.key, match);
    }
  }

  return Array.from(picked.values()).map((skill) => {
    const resLine =
      skill.resources.length > 0
        ? `\nBundled resources: ${skill.resources.slice(0, 6).join(', ')}`
        : '';
    return `[${skill.name} (${skill.category}) — ${skill.description}]${resLine}\n${skill.content.slice(0, 1800)}`;
  });
}
