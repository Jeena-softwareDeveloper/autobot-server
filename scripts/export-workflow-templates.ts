/**
 * Snapshots the workflow templates already deployed in the database (unedited rows only)
 * into `registry/templates/workflows.json`.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const out = path.resolve('src/mastra/public/registry/templates/workflows.json');
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const { rows } = await client.query(`
  select distinct on ("templateKey")
    "templateKey", name, description, category, "triggerJson", "nodesJson", "edgesJson", "requiredApps"
  from "Workflow"
  where "userEdited" = false
  order by "templateKey", "updatedAt" desc
`);
await client.end();

const templates = rows.map((r) => ({
  templateKey: r.templateKey,
  industries: [String(r.templateKey).split('_')[0]],
  name: r.name,
  description: r.description,
  category: r.category,
  trigger: r.triggerJson,
  nodes: r.nodesJson,
  edges: r.edgesJson,
  requiredApps: r.requiredApps
}));

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify({ templates }, null, 2)}\n`);
console.log(`Exported ${templates.length} templates to ${out}`);
