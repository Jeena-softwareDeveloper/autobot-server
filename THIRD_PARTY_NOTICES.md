# Third-party notices

## n8n Nod

Parts of the agent's trust-check prompts (`src/modules/engine/trustGuard.ts`) and chat working rules
(`src/modules/engine/agentOrchestrator.ts`, system prompt "HOW TO WORK" section) are adapted from
[n8n Nod](https://github.com/n8n-io/nod) (`src/server/trust.ts`, `src/server/trust-basis.ts`,
`src/runtime/prompt.ts`).

Copyright n8n GmbH. Licensed under the Apache License, Version 2.0. You may obtain a copy of the
license at http://www.apache.org/licenses/LICENSE-2.0.

Changes: rewritten for DeepSeek JSON checks over Jeenu's connected-app actions; browser, computer,
schedule and settings rules removed; English/Tamil/Tanglish wording added.
