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
  'marketing-ideas': ['idea', 'ideas', 'growth', 'marketing', 'promote', 'customers', 'sales'],
  'paid-ads': ['ad', 'ads', 'meta', 'facebook', 'instagram', 'campaign', 'boost', 'budget', 'roas'],
  'ad-creative': ['ad', 'ads', 'creative', 'headline', 'copy', 'caption', 'hook'],
  'social-content': ['post', 'social', 'instagram', 'facebook', 'page', 'reel', 'content'],
  'sales-automator': ['lead', 'leads', 'outreach', 'follow up', 'followup', 'email', 'sales', 'quote'],
  'pricing-strategy': ['price', 'pricing', 'discount', 'offer', 'combo', 'margin', 'bundle'],
  'automate-whatsapp': ['whatsapp', 'message', 'broadcast', 'auto reply', 'reminder', 'chat']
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
    cachedIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as SkillsIndexFile;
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

function hydrateSkillFromDisk(entry: IndexedSkillEntry): LoadedAgentSkill {
  const dir = resolveSkillsDir();
  let content = entry.description;

  if (dir) {
    const fullPath = path.join(dir, entry.skillFile);
    if (fs.existsSync(fullPath)) {
      const raw = fs.readFileSync(fullPath, 'utf8');
      const parsed = parseFrontmatterContent(raw);
      content = parsed.content.slice(0, 4500);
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

  const haystack = [
    params.industry ?? '',
    params.businessDetails ?? '',
    params.userMessage
  ]
    .join(' ')
    .toLowerCase();

  const tokens = Array.from(
    new Set(haystack.split(/[^a-z0-9]+/).filter((t) => t.length >= 3))
  );

  const scored = idx.skills.map((skill) => {
    let score = 0;
    const boostTerms = CORE_BOOST_KEYWORDS[skill.id];
    if (boostTerms) {
      for (const term of boostTerms) {
        if (haystack.includes(term)) {
          score += term.includes(' ') ? 6 : 4;
        }
      }
    }

    const nameLower = skill.name.toLowerCase();
    const descLower = skill.description.toLowerCase();
    for (const tag of skill.tags) {
      if (tokens.includes(tag) || (tag.length >= 4 && haystack.includes(tag))) {
        score += 2;
      }
    }
    for (const token of tokens) {
      if (nameLower.includes(token)) {
        score += 3;
      } else if (descLower.includes(token)) {
        score += 1;
      }
    }

    if (skill.category === 'indian-smb-core' && score > 0) {
      score += 3;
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
    top.push(hydrateSkillFromDisk(item.skill));
    if (top.length >= maxCount) {
      break;
    }
  }

  if (top.length > 0) {
    return top;
  }

  const fallback =
    idx.skills.find((s) => s.id === 'local-retail-growth') ?? idx.skills[0];
  return fallback ? [hydrateSkillFromDisk(fallback)] : [];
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
    return `[${skill.name} (${skill.category}) — ${skill.description}]${resLine}\n${skill.content.slice(0, 1400)}`;
  });
}
