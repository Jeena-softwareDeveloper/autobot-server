import { z } from 'zod';
import type { DeepSeekToolDefinition } from '../../lib/deepseek.js';

export interface AgentToolContext {
  tenantId: string;
  profileId: string;
  businessName: string;
  industry: string;
  businessDetails?: string | null;
  city: string | null;
  preferredLanguage: string;
}

export interface AgentUiWidget {
  type:
    | 'DASHBOARD_SUMMARY'
    | 'INVOICE_DRAFT'
    | 'OVERDUE_DUES'
    | 'HOT_LEADS'
    | 'META_AD_CAMPAIGN'
    | 'META_AD_PREVIEW'
    | 'SOCIAL_POST_PREVIEW'
    | 'ACTION_PREVIEW'
    | 'CONNECT_APP'
    | 'ACTION_IDEAS'
    | 'TASK_MENU'
    | 'GUIDED_QUESTIONS'
    | 'GENERATIVE_UI'
    | 'GENERATED_IMAGE';
  data: Record<string, unknown>;
}

export interface AgentToolExecutionResult {
  summary: string;
  data?: Record<string, unknown>;
  uiWidget?: AgentUiWidget | null;
  requiresApproval?: boolean;
  terminateLoop?: boolean;
}

export interface RegisteredAgentTool<TSchema extends z.AnyZodObject> {
  id: string;
  description: string;
  inputSchema: TSchema;
  requiresApproval?: boolean;
  execute: (
    input: z.infer<TSchema>,
    context: AgentToolContext
  ) => Promise<AgentToolExecutionResult>;
}

export interface AnyRegisteredAgentTool {
  id: string;
  description: string;
  inputSchema: z.AnyZodObject;
  requiresApproval?: boolean;
  execute: (
    input: Record<string, unknown>,
    context: AgentToolContext
  ) => Promise<AgentToolExecutionResult>;
}

export function createTool<TSchema extends z.AnyZodObject>(
  config: RegisteredAgentTool<TSchema>
): AnyRegisteredAgentTool {
  return {
    id: config.id,
    description: config.description,
    inputSchema: config.inputSchema,
    requiresApproval: config.requiresApproval,
    execute: (input, context) => config.execute(config.inputSchema.parse(input), context)
  };
}

function unwrapZodType(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
  nullable: boolean;
  description?: string;
} {
  let current: z.ZodTypeAny = schema;
  let optional = false;
  let nullable = false;
  let description = current.description;

  while (true) {
    if (!description && current.description) {
      description = current.description;
    }
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault) {
      optional = true;
      current = current._def.innerType as z.ZodTypeAny;
      continue;
    }
    if (current instanceof z.ZodNullable) {
      nullable = true;
      current = current._def.innerType as z.ZodTypeAny;
      continue;
    }
    if (current instanceof z.ZodEffects) {
      current = current._def.schema as z.ZodTypeAny;
      continue;
    }
    break;
  }

  return { inner: current, optional, nullable, description };
}

function zodFieldToJsonSchema(schema: z.ZodTypeAny): {
  json: Record<string, unknown>;
  optional: boolean;
} {
  const { inner, optional, description } = unwrapZodType(schema);
  const base: Record<string, unknown> = {};

  if (description) {
    base['description'] = description;
  }

  if (inner instanceof z.ZodString) {
    base['type'] = 'string';
  } else if (inner instanceof z.ZodNumber) {
    base['type'] = 'number';
  } else if (inner instanceof z.ZodBoolean) {
    base['type'] = 'boolean';
  } else if (inner instanceof z.ZodEnum) {
    base['type'] = 'string';
    base['enum'] = inner._def.values;
  } else if (inner instanceof z.ZodArray) {
    base['type'] = 'array';
    base['items'] = zodFieldToJsonSchema(inner._def.type as z.ZodTypeAny).json;
  } else if (inner instanceof z.ZodObject) {
    return {
      json: {
        ...zodObjectToJsonSchema(inner),
        ...(description ? { description } : {})
      },
      optional
    };
  } else {
    base['type'] = 'string';
  }

  return { json: base, optional };
}

export function zodObjectToJsonSchema(
  schema: z.AnyZodObject
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, fieldSchema] of Object.entries(schema.shape as z.ZodRawShape)) {
    const converted = zodFieldToJsonSchema(fieldSchema);
    properties[key] = converted.json;
    if (!converted.optional) {
      required.push(key);
    }
  }

  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {})
  };
}

export function toDeepSeekToolDefinition(
  tool: AnyRegisteredAgentTool
): DeepSeekToolDefinition {
  return {
    type: 'function',
    function: {
      name: tool.id,
      description: tool.description,
      parameters: zodObjectToJsonSchema(tool.inputSchema)
    }
  };
}
