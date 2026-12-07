import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');
const HUB_ROOT = path.join(SERVER_ROOT, '_opensource_repos', 'agent-skills-hub');
const HUB_SKILLS_DIR = path.join(HUB_ROOT, 'skills');
const HUB_INDEX_PATH = path.join(HUB_ROOT, 'skills_index.json');
const DEST_SKILLS_DIR = path.join(SERVER_ROOT, 'src', 'modules', 'engine', 'skills');
const DEST_INDEX_PATH = path.join(DEST_SKILLS_DIR, 'skillsIndex.json');

const RESOURCE_DIRS = ['scripts', 'references', 'templates', 'examples', 'assets', 'data', 'resources'];

function findSkillDirs(dir, baseDir) {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const hasSkillMd = entries.some((e) => e.isFile() && e.name.toLowerCase() === 'skill.md');

  if (hasSkillMd) {
    results.push(dir);
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name.startsWith('.')) {
      continue;
    }
    const subDir = path.join(dir, entry.name);
    const subHasSkill = fs.existsSync(path.join(subDir, 'SKILL.md'));
    if (RESOURCE_DIRS.includes(entry.name.toLowerCase()) && !subHasSkill) {
      continue;
    }
    results.push(...findSkillDirs(subDir, baseDir));
  }

  return results;
}

function collectFilesRecursively(dir, relativeRoot) {
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursively(full, relativeRoot));
    } else if (entry.isFile()) {
      files.push(path.relative(relativeRoot, full).replace(/\\/g, '/'));
    }
  }
  return files;
}

function parseFrontmatter(raw) {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!fmMatch) {
    return { name: '', description: '', tags: [] };
  }
  const frontmatter = fmMatch[1] ?? '';
  const nameLine = /^name:\s*(.+)$/m.exec(frontmatter);
  const descLine = /^description:\s*"?([\s\S]*?)"?\s*(?:\n[a-zA-Z0-9_-]+:|\s*$)/m.exec(frontmatter);
  const tagsLine = /^tags:\s*\[([^\]]*)\]/m.exec(frontmatter);
  const tags = tagsLine?.[1]
    ? tagsLine[1]
        .split(',')
        .map((t) => t.trim().replace(/^["']|["']$/g, '').toLowerCase())
        .filter(Boolean)
    : [];
  return {
    name: nameLine?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '',
    description: descLine?.[1]?.replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '') ?? '',
    tags
  };
}

function importAllSkills() {
  if (!fs.existsSync(HUB_SKILLS_DIR)) {
    throw new Error(`agent-skills-hub skills directory not found at ${HUB_SKILLS_DIR}`);
  }

  const upstreamMetaByPath = new Map();
  if (fs.existsSync(HUB_INDEX_PATH)) {
    const rawIdx = JSON.parse(fs.readFileSync(HUB_INDEX_PATH, 'utf8'));
    if (Array.isArray(rawIdx)) {
      for (const item of rawIdx) {
        if (item?.path) {
          upstreamMetaByPath.set(String(item.path).replace(/\\/g, '/'), item);
        }
      }
    }
  }

  const existingCustomFiles = fs.existsSync(DEST_SKILLS_DIR)
    ? fs
        .readdirSync(DEST_SKILLS_DIR, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.md'))
        .map((e) => e.name)
    : [];

  fs.mkdirSync(DEST_SKILLS_DIR, { recursive: true });

  const skillDirs = findSkillDirs(HUB_SKILLS_DIR, HUB_SKILLS_DIR);
  const indexedSkills = [];
  const seenKeys = new Set();
  let totalResourceFiles = 0;

  for (const filename of existingCustomFiles) {
    const full = path.join(DEST_SKILLS_DIR, filename);
    const raw = fs.readFileSync(full, 'utf8');
    const parsed = parseFrontmatter(raw);
    const key = filename.replace(/\.md$/i, '');
    seenKeys.add(key);
    indexedSkills.push({
      id: key,
      slug: key,
      name: parsed.name || key,
      category: 'indian-smb-core',
      description: parsed.description || `Core playbook for ${key}`,
      tags: Array.from(new Set([key, ...key.split('-'), ...parsed.tags])),
      skillFile: filename,
      resources: []
    });
  }

  for (const srcSkillDir of skillDirs) {
    const relFromSkillsRoot = path.relative(HUB_SKILLS_DIR, srcSkillDir).replace(/\\/g, '/');
    const hubPathKey = `skills/${relFromSkillsRoot}`;
    const destSkillDir = path.join(DEST_SKILLS_DIR, relFromSkillsRoot);
    fs.mkdirSync(destSkillDir, { recursive: true });
    fs.cpSync(srcSkillDir, destSkillDir, { recursive: true, force: true });

    const allFiles = collectFilesRecursively(destSkillDir, DEST_SKILLS_DIR);
    const exactSkillRel = `${relFromSkillsRoot}/SKILL.md`;
    const skillMdFile =
      allFiles.find((f) => f.toLowerCase() === exactSkillRel.toLowerCase()) ??
      allFiles.find((f) => f.toLowerCase().endsWith('/skill.md')) ??
      exactSkillRel;
    const resources = allFiles.filter((f) => f !== skillMdFile && !f.toLowerCase().endsWith('/skill.md'));
    totalResourceFiles += resources.length;

    const fullSkillPath = path.join(DEST_SKILLS_DIR, skillMdFile);
    const rawMd = fs.existsSync(fullSkillPath) ? fs.readFileSync(fullSkillPath, 'utf8') : '';
    const parsed = parseFrontmatter(rawMd);
    const upstreamMeta = upstreamMetaByPath.get(hubPathKey);
    const slug = relFromSkillsRoot.split('/').pop() ?? relFromSkillsRoot;
    const id = upstreamMeta?.id ? String(upstreamMeta.id) : relFromSkillsRoot.replace(/\//g, '__');
    const category =
      upstreamMeta?.category && upstreamMeta.category !== 'uncategorized'
        ? String(upstreamMeta.category)
        : relFromSkillsRoot.includes('/')
          ? relFromSkillsRoot.split('/')[0]
          : 'general';

    const key = seenKeys.has(id) ? relFromSkillsRoot.replace(/\//g, '__') : id;
    seenKeys.add(key);

    const name = String(upstreamMeta?.name || parsed.name || slug);
    const description = String(
      upstreamMeta?.description || parsed.description || `Playbook for ${name}`
    );
    const words = `${key} ${name} ${category} ${description}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3);

    indexedSkills.push({
      id: key,
      slug,
      name,
      category,
      description,
      tags: Array.from(new Set([...parsed.tags, ...words.slice(0, 18)])),
      skillFile: skillMdFile,
      resources
    });
  }

  fs.writeFileSync(
    DEST_INDEX_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        totalSkills: indexedSkills.length,
        hubSkillsImported: skillDirs.length,
        totalResourceFiles,
        skills: indexedSkills
      },
      null,
      2
    ),
    'utf8'
  );

  process.stdout.write(
    `Imported ${skillDirs.length} agent-skills-hub playbooks (+${existingCustomFiles.length} core skills = ${indexedSkills.length} total, ${totalResourceFiles} bundled resource files)\n`
  );
}

importAllSkills();
