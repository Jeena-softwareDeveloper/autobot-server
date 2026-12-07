import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';

export enum PieceCategory {
  ARTIFICIAL_INTELLIGENCE = 'ARTIFICIAL_INTELLIGENCE',
  COMMUNICATION = 'COMMUNICATION',
  COMMERCE = 'COMMERCE',
  CORE = 'CORE',
  UNIVERSAL_AI = 'UNIVERSAL_AI',
  FLOW_CONTROL = 'FLOW_CONTROL',
  BUSINESS_INTELLIGENCE = 'BUSINESS_INTELLIGENCE',
  ACCOUNTING = 'ACCOUNTING',
  PRODUCTIVITY = 'PRODUCTIVITY',
  CONTENT_AND_FILES = 'CONTENT_AND_FILES',
  DEVELOPER_TOOLS = 'DEVELOPER_TOOLS',
  CUSTOMER_SUPPORT = 'CUSTOMER_SUPPORT',
  FORMS_AND_SURVEYS = 'FORMS_AND_SURVEYS',
  HUMAN_RESOURCES = 'HUMAN_RESOURCES',
  PAYMENT_PROCESSING = 'PAYMENT_PROCESSING',
  MARKETING = 'MARKETING',
  SALES_AND_CRM = 'SALES_AND_CRM'
}

export enum PackageType {
  ARCHIVE = 'ARCHIVE',
  REGISTRY = 'REGISTRY'
}

export enum PieceType {
  CUSTOM = 'CUSTOM',
  OFFICIAL = 'OFFICIAL'
}

export enum PropertyType {
  SHORT_TEXT = 'SHORT_TEXT',
  LONG_TEXT = 'LONG_TEXT',
  RICH_TEXT = 'RICH_TEXT',
  MARKDOWN = 'MARKDOWN',
  DROPDOWN = 'DROPDOWN',
  STATIC_DROPDOWN = 'STATIC_DROPDOWN',
  NUMBER = 'NUMBER',
  CHECKBOX = 'CHECKBOX',
  OAUTH2 = 'OAUTH2',
  SECRET_TEXT = 'SECRET_TEXT',
  ARRAY = 'ARRAY',
  OBJECT = 'OBJECT',
  BASIC_AUTH = 'BASIC_AUTH',
  JSON = 'JSON',
  MULTI_SELECT_DROPDOWN = 'MULTI_SELECT_DROPDOWN',
  STATIC_MULTI_SELECT_DROPDOWN = 'STATIC_MULTI_SELECT_DROPDOWN',
  DYNAMIC = 'DYNAMIC',
  CUSTOM_AUTH = 'CUSTOM_AUTH',
  OIDC = 'OIDC',
  DATE_TIME = 'DATE_TIME',
  DATE_RANGE = 'DATE_RANGE',
  FILE = 'FILE',
  CUSTOM = 'CUSTOM',
  COLOR = 'COLOR'
}

export enum AppConnectionType {
  OAUTH2 = 'OAUTH2',
  PLATFORM_OAUTH2 = 'PLATFORM_OAUTH2',
  CLOUD_OAUTH2 = 'CLOUD_OAUTH2',
  SECRET_TEXT = 'SECRET_TEXT',
  BASIC_AUTH = 'BASIC_AUTH',
  CUSTOM_AUTH = 'CUSTOM_AUTH',
  OIDC = 'OIDC',
  NO_AUTH = 'NO_AUTH'
}

export enum OAuth2GrantType {
  AUTHORIZATION_CODE = 'authorization_code',
  CLIENT_CREDENTIALS = 'client_credentials'
}

export const BOTH_CLIENT_CREDENTIALS_AND_AUTHORIZATION_CODE =
  'both_client_credentials_and_authorization_code';

export enum OAuth2AuthorizationMethod {
  HEADER = 'HEADER',
  BODY = 'BODY'
}

export enum TriggerStrategy {
  POLLING = 'POLLING',
  WEBHOOK = 'WEBHOOK',
  APP_WEBHOOK = 'APP_WEBHOOK',
  MANUAL = 'MANUAL'
}

export enum WebhookHandshakeStrategy {
  NONE = 'NONE',
  HEADER_PRESENT = 'HEADER_PRESENT',
  QUERY_PRESENT = 'QUERY_PRESENT',
  BODY_PARAM_PRESENT = 'BODY_PARAM_PRESENT',
  HEAD_REQUEST = 'HEAD_REQUEST'
}

export enum WebhookRenewStrategy {
  CRON = 'CRON',
  NONE = 'NONE'
}

export enum TriggerTestStrategy {
  SIMULATION = 'SIMULATION',
  TEST_FUNCTION = 'TEST_FUNCTION'
}

export enum MarkdownVariant {
  INFO = 'info',
  WARNING = 'warning',
  BORDERLESS = 'borderless'
}

export enum ExecutionType {
  BEGIN = 'BEGIN',
  RESUME = 'RESUME'
}

export enum DedupeStrategy {
  TIMEBASED = 0,
  LAST_ITEM = 1
}

export enum AuthenticationType {
  BEARER_TOKEN = 'BEARER_TOKEN',
  BASIC = 'BASIC'
}

export enum HttpMethod {
  GET = 'GET',
  POST = 'POST',
  PATCH = 'PATCH',
  PUT = 'PUT',
  DELETE = 'DELETE',
  HEAD = 'HEAD'
}

export enum HttpHeader {
  AUTHORIZATION = 'Authorization',
  ACCEPT = 'Accept',
  API_KEY = 'x-api-key',
  CONTENT_TYPE = 'Content-Type'
}

export enum MediaType {
  APPLICATION_JSON = 'application/json',
  TEXT_CSV = 'text/csv'
}

export enum AIProviderName {
  OPENAI = 'openai',
  ANTHROPIC = 'anthropic',
  GOOGLE = 'google',
  DEEPSEEK = 'deepseek'
}

export enum AiStepAction {
  ASK = 'ask',
  SUMMARIZE = 'summarize'
}

export enum AgentToolType {
  PIECE = 'PIECE',
  FLOW = 'FLOW',
  MCP = 'MCP',
  KNOWLEDGE_BASE = 'KNOWLEDGE_BASE'
}

export enum FieldControlMode {
  AGENT_DECIDE = 'agent-decide',
  CHOOSE_YOURSELF = 'choose-yourself',
  LEAVE_EMPTY = 'leave-empty'
}

export enum KnowledgeBaseSourceType {
  FILE = 'FILE',
  TABLE = 'TABLE'
}

export enum McpProtocol {
  SSE = 'sse',
  STREAMABLE_HTTP = 'streamable-http',
  SIMPLE_HTTP = 'http'
}

export enum McpAuthType {
  NONE = 'none',
  ACCESS_TOKEN = 'access_token',
  API_KEY = 'api_key',
  HEADERS = 'headers'
}

export enum McpPropertyType {
  TEXT = 'Text',
  BOOLEAN = 'Boolean',
  DATE = 'Date',
  NUMBER = 'Number',
  ARRAY = 'Array',
  OBJECT = 'Object'
}

export enum AgentOutputFieldType {
  TEXT = 'text',
  NUMBER = 'number',
  BOOLEAN = 'boolean'
}

export enum AgentTaskStatus {
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  IN_PROGRESS = 'IN_PROGRESS'
}

export enum ContentBlockType {
  MARKDOWN = 'MARKDOWN',
  TOOL_CALL = 'TOOL_CALL'
}

export enum ToolCallStatus {
  IN_PROGRESS = 'in-progress',
  COMPLETED = 'completed'
}

export enum ExecutionToolStatus {
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED'
}

export enum ToolCallType {
  PIECE = 'PIECE',
  FLOW = 'FLOW',
  MCP = 'MCP',
  KNOWLEDGE_BASE = 'KNOWLEDGE_BASE',
  UNKNOWN = 'UNKNOWN'
}

export enum AgentPieceProps {
  AGENT_ID = 'agentId',
  AGENT_TOOLS = 'agentTools',
  STRUCTURED_OUTPUT = 'structuredOutput',
  PROMPT = 'prompt',
  MAX_STEPS = 'maxSteps',
  AI_PROVIDER_MODEL = 'aiProviderModel',
  WEB_SEARCH = 'webSearch',
  WEB_SEARCH_OPTIONS = 'webSearchOptions'
}

export const TASK_COMPLETION_TOOL_NAME = 'updateTaskStatus';
export const AGENT_STEP_TIMEOUT_MS = 120000;
export const AGENT_STEP_TEST_TIMEOUT_MS = 60000;
export const AI_PROVIDER_CAPABILITIES: Record<string, unknown> = {};
export const OPENAI_COMPATIBLE_VENDOR_BASE_URLS: Record<string, string> = {};

export enum FieldType {
  TEXT = 'TEXT',
  NUMBER = 'NUMBER',
  DATE = 'DATE',
  DATETIME = 'DATETIME',
  STATIC_DROPDOWN = 'STATIC_DROPDOWN'
}

export enum FilterOperator {
  EQ = 'eq',
  NEQ = 'neq',
  GT = 'gt',
  GTE = 'gte',
  LT = 'lt',
  LTE = 'lte',
  CO = 'co',
  EXISTS = 'exists',
  NOT_EXISTS = 'not_exists'
}

export enum TableWebhookEventType {
  RECORD_CREATED = 'RECORD_CREATED',
  RECORD_UPDATED = 'RECORD_UPDATED',
  RECORD_DELETED = 'RECORD_DELETED'
}

export enum TableAutomationTrigger {
  ON_NEW_RECORD = 'ON_NEW_RECORD',
  ON_UPDATE_RECORD = 'ON_UPDATE_RECORD'
}

export enum TableAutomationStatus {
  ENABLED = 'ENABLED',
  DISABLED = 'DISABLED'
}

export const DEFAULT_CONNECTION_DISPLAY_NAME = 'Connection';
export const DEDUPE_KEY_PROPERTY = '_dedupe_key';
export const AUTHENTICATION_PROPERTY_NAME = 'auth';
export const LATEST_CONTEXT_VERSION = '2';
export const MINIMUM_SUPPORTED_RELEASE_AFTER_LATEST_CONTEXT_VERSION = '0.0.0';
export const MAX_KEY_LENGTH_FOR_CORWDIN = 512;

export function isNil(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

export function isNotUndefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isEmpty(value: unknown): boolean {
  if (isNil(value)) {
    return true;
  }
  if (typeof value === 'string' || Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value).length === 0;
  }
  return false;
}

export function assertNotNullOrUndefined<T>(value: T, fieldName: string): asserts value is NonNullable<T> {
  if (isNil(value)) {
    throw new Error(`${fieldName} is null or undefined`);
  }
}

export function apId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 21);
}

export function chunk<T>(arr: T[], size: number): T[][] {
  if (size <= 0) {
    return [arr];
  }
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

export function unique<T>(arr: T[]): T[] {
  return Array.from(new Set(arr));
}

export function pickBy<T extends Record<string, unknown>>(
  obj: T,
  predicate: (value: unknown, key: string) => boolean
): Partial<T> {
  const result: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (predicate(v, k)) {
      (result as Record<string, unknown>)[k] = v;
    }
  }
  return result;
}

export function spreadIfDefined<T extends Record<string, unknown>>(
  key: keyof T & string,
  value: unknown
): Partial<T> {
  return value === undefined ? {} : ({ [key]: value } as Partial<T>);
}

export function kebabCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase();
}

export function camelCase(input: string): string {
  return input
    .toLowerCase()
    .replace(/[-_\s]+(.)?/g, (_, ch: string | undefined) => (ch ? ch.toUpperCase() : ''));
}

export function startCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim();
}

export async function tryCatch<T, E = Error>(
  fn: () => Promise<T>
): Promise<{ data: T; error: null } | { data: null; error: E }> {
  try {
    return { data: await fn(), error: null };
  } catch (err) {
    return { data: null, error: err as E };
  }
}

export function tryCatchSync<T, E = Error>(
  fn: () => T
): { data: T; error: null } | { data: null; error: E } {
  try {
    return { data: fn(), error: null };
  } catch (err) {
    return { data: null, error: err as E };
  }
}

export function sanitizeHttpHeaders(
  headers: Record<string, unknown>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!isNil(v)) {
      cleaned[k] = String(v);
    }
  }
  return cleaned;
}

export function is_chromium_installed(): boolean {
  return false;
}

export interface ApFileData {
  filename: string;
  extension?: string;
  data: Buffer;
  base64?: string;
}

export class ApFile {
  filename: string;
  extension?: string;
  data: Buffer;

  constructor(filename: string, data: Buffer, extension?: string) {
    this.filename = filename;
    this.data = data;
    this.extension = extension;
  }

  get base64(): string {
    return this.data.toString('base64');
  }
}

export interface DateRangeValue {
  start?: string;
  end?: string;
  preset?: string;
}

export const dateRangeUtils = {
  resolveDateRange(value: DateRangeValue): { start?: string; end?: string } {
    return { start: value.start, end: value.end };
  }
};

export interface PropertyDef {
  type: PropertyType;
  displayName: string;
  description?: string;
  required: boolean;
  defaultValue?: unknown;
  options?: unknown;
  props?: unknown;
  refreshers?: string[];
  defaultValidators?: unknown[];
  defaultProcessors?: unknown[];
  valueSchema?: unknown;
  [key: string]: unknown;
}

function makeProp(type: PropertyType, request: Record<string, unknown>): PropertyDef {
  return {
    ...(request as Record<string, unknown>),
    type,
    valueSchema: undefined
  } as PropertyDef;
}

export const Property = {
  ShortText: (request: Record<string, unknown>) => makeProp(PropertyType.SHORT_TEXT, request),
  LongText: (request: Record<string, unknown>) => makeProp(PropertyType.LONG_TEXT, request),
  RichText: (request: Record<string, unknown>) => makeProp(PropertyType.RICH_TEXT, request),
  MarkDown: (request: { value: string; variant?: MarkdownVariant; selfHostedOnly?: boolean }) => ({
    displayName: 'Markdown',
    required: false,
    description: request.value,
    type: PropertyType.MARKDOWN,
    variant: request.variant ?? MarkdownVariant.INFO,
    selfHostedOnly: request.selfHostedOnly
  }),
  Number: (request: Record<string, unknown>) => makeProp(PropertyType.NUMBER, request),
  Checkbox: (request: Record<string, unknown>) => makeProp(PropertyType.CHECKBOX, request),
  Json: (request: Record<string, unknown>) => makeProp(PropertyType.JSON, request),
  Array: (request: Record<string, unknown>) => makeProp(PropertyType.ARRAY, request),
  Object: (request: Record<string, unknown>) => makeProp(PropertyType.OBJECT, request),
  Dropdown: (request: Record<string, unknown>) => makeProp(PropertyType.DROPDOWN, request),
  StaticDropdown: (request: Record<string, unknown>) => makeProp(PropertyType.STATIC_DROPDOWN, request),
  MultiSelectDropdown: (request: Record<string, unknown>) =>
    makeProp(PropertyType.MULTI_SELECT_DROPDOWN, request),
  StaticMultiSelectDropdown: (request: Record<string, unknown>) =>
    makeProp(PropertyType.STATIC_MULTI_SELECT_DROPDOWN, request),
  DynamicProperties: (request: Record<string, unknown>) => makeProp(PropertyType.DYNAMIC, request),
  DateTime: (request: Record<string, unknown>) => makeProp(PropertyType.DATE_TIME, request),
  DateRange: (request: Record<string, unknown>) => makeProp(PropertyType.DATE_RANGE, request),
  File: (request: Record<string, unknown>) => makeProp(PropertyType.FILE, request),
  Custom: (request: Record<string, unknown>) =>
    makeProp(PropertyType.CUSTOM, {
      ...request,
      code: typeof request['code'] === 'function' ? request['code'].toString() : request['code']
    }),
  Color: (request: Record<string, unknown>) => makeProp(PropertyType.COLOR, request)
};

export const PieceAuth = {
  SecretText(request: Record<string, unknown>) {
    return {
      ...request,
      type: PropertyType.SECRET_TEXT,
      displayName: (request['displayName'] as string | undefined) || DEFAULT_CONNECTION_DISPLAY_NAME
    };
  },
  OAuth2(request: Record<string, unknown>) {
    return {
      ...request,
      type: PropertyType.OAUTH2,
      displayName: (request['displayName'] as string | undefined) || DEFAULT_CONNECTION_DISPLAY_NAME
    };
  },
  BasicAuth(request: Record<string, unknown>) {
    return {
      ...request,
      type: PropertyType.BASIC_AUTH,
      required: true,
      displayName: (request['displayName'] as string | undefined) || DEFAULT_CONNECTION_DISPLAY_NAME
    };
  },
  CustomAuth(request: Record<string, unknown>) {
    return {
      ...request,
      type: PropertyType.CUSTOM_AUTH,
      displayName: (request['displayName'] as string | undefined) || DEFAULT_CONNECTION_DISPLAY_NAME
    };
  },
  OIDC(request: Record<string, unknown>) {
    return {
      ...request,
      type: PropertyType.OIDC,
      displayName: (request['displayName'] as string | undefined) || DEFAULT_CONNECTION_DISPLAY_NAME
    };
  },
  None() {
    return undefined;
  }
};

export function getAuthPropertyForValue({
  authValueType,
  pieceAuth
}: {
  authValueType: AppConnectionType;
  pieceAuth: unknown;
}) {
  if (!Array.isArray(pieceAuth)) {
    return pieceAuth;
  }
  const typeMap: Record<string, PropertyType> = {
    [AppConnectionType.OAUTH2]: PropertyType.OAUTH2,
    [AppConnectionType.PLATFORM_OAUTH2]: PropertyType.OAUTH2,
    [AppConnectionType.CLOUD_OAUTH2]: PropertyType.OAUTH2,
    [AppConnectionType.SECRET_TEXT]: PropertyType.SECRET_TEXT,
    [AppConnectionType.BASIC_AUTH]: PropertyType.BASIC_AUTH,
    [AppConnectionType.CUSTOM_AUTH]: PropertyType.CUSTOM_AUTH,
    [AppConnectionType.OIDC]: PropertyType.OIDC
  };
  return pieceAuth.find((a: { type?: PropertyType }) => a?.type === typeMap[authValueType]) ?? pieceAuth[0];
}

export const piecePropertiesUtils = {
  buildSchema: () => ({})
};

export interface Store {
  put<T>(key: string, value: T, scope?: unknown): Promise<T>;
  get<T>(key: string, scope?: unknown): Promise<T | null>;
  delete(key: string, scope?: unknown): Promise<void>;
}

export interface FilesService {
  write(params: { fileName: string; data: Buffer }): Promise<string>;
}

export interface PieceRunContext {
  auth: unknown;
  propsValue: Record<string, unknown>;
  store: Store;
  files: FilesService;
  server: {
    apiUrl: string;
    publicUrl: string;
    token: string;
  };
  webhookUrl?: string;
  payload?: {
    body?: unknown;
    headers?: Record<string, string>;
    queryParams?: Record<string, string>;
    rawBody?: unknown;
  };
  connections?: {
    get(key: string): Promise<unknown>;
  };
  flows?: {
    current: { id: string; version: { id: string } };
  };
  tags?: {
    add(params: { name: string }): Promise<void>;
  };
}

export class IAction {
  public readonly name: string;
  public readonly displayName: string;
  public readonly description: string;
  public readonly props: Record<string, PropertyDef>;
  public readonly propertyGroups?: unknown[];
  public readonly run: (ctx: PieceRunContext) => Promise<unknown>;
  public readonly test: (ctx: PieceRunContext) => Promise<unknown>;
  public readonly requireAuth: boolean;
  public readonly errorHandlingOptions?: unknown;
  public readonly outputSchema?: unknown;
  public readonly audience?: unknown;
  public readonly aiMetadata?: unknown;
  public readonly classification?: unknown;

  constructor(params: {
    name: string;
    displayName: string;
    description: string;
    props: Record<string, PropertyDef>;
    propertyGroups?: unknown[];
    run: (ctx: PieceRunContext) => Promise<unknown>;
    test?: (ctx: PieceRunContext) => Promise<unknown>;
    requireAuth?: boolean;
    errorHandlingOptions?: unknown;
    outputSchema?: unknown;
    audience?: unknown;
    aiMetadata?: unknown;
    classification?: unknown;
  }) {
    this.name = params.name;
    this.displayName = params.displayName;
    this.description = params.description;
    this.props = params.props ?? {};
    this.propertyGroups = params.propertyGroups;
    this.run = params.run;
    this.test = params.test ?? params.run;
    this.requireAuth = params.requireAuth ?? true;
    this.errorHandlingOptions = params.errorHandlingOptions;
    this.outputSchema = params.outputSchema;
    this.audience = params.audience;
    this.aiMetadata = params.aiMetadata;
    this.classification = params.classification;
  }
}

export function createAction(params: {
  name: string;
  auth?: unknown;
  displayName: string;
  description: string;
  props: Record<string, PropertyDef>;
  propertyGroups?: unknown[];
  run: (ctx: PieceRunContext) => Promise<unknown>;
  test?: (ctx: PieceRunContext) => Promise<unknown>;
  requireAuth?: boolean;
  errorHandlingOptions?: unknown;
  outputSchema?: unknown;
  audience?: unknown;
  aiMetadata?: unknown;
  classification?: unknown;
}): IAction {
  return new IAction(params);
}

export class ITrigger {
  public readonly name: string;
  public readonly displayName: string;
  public readonly description: string;
  public readonly requireAuth: boolean;
  public readonly props: Record<string, PropertyDef>;
  public readonly type: TriggerStrategy;
  public readonly handshakeConfiguration: unknown;
  public readonly onHandshake: (ctx: PieceRunContext) => Promise<unknown>;
  public readonly renewConfiguration: unknown;
  public readonly onRenew: (ctx: PieceRunContext) => Promise<void>;
  public readonly onEnable: (ctx: PieceRunContext) => Promise<void>;
  public readonly onDisable: (ctx: PieceRunContext) => Promise<void>;
  public readonly onStart?: (ctx: PieceRunContext) => Promise<unknown>;
  public readonly run: (ctx: PieceRunContext) => Promise<unknown[]>;
  public readonly test: (ctx: PieceRunContext) => Promise<unknown[]>;
  public readonly sampleData: unknown;
  public readonly testStrategy: TriggerTestStrategy;

  constructor(params: {
    name: string;
    displayName: string;
    description: string;
    requireAuth?: boolean;
    props: Record<string, PropertyDef>;
    type: TriggerStrategy;
    handshakeConfiguration?: unknown;
    onHandshake?: (ctx: PieceRunContext) => Promise<unknown>;
    renewConfiguration?: unknown;
    onRenew?: (ctx: PieceRunContext) => Promise<void>;
    onEnable: (ctx: PieceRunContext) => Promise<void>;
    onDisable: (ctx: PieceRunContext) => Promise<void>;
    onStart?: (ctx: PieceRunContext) => Promise<unknown>;
    run: (ctx: PieceRunContext) => Promise<unknown[]>;
    test?: (ctx: PieceRunContext) => Promise<unknown[]>;
    sampleData?: unknown;
    testStrategy?: TriggerTestStrategy;
  }) {
    this.name = params.name;
    this.displayName = params.displayName;
    this.description = params.description;
    this.requireAuth = params.requireAuth ?? true;
    this.props = params.props ?? {};
    this.type = params.type;
    this.handshakeConfiguration = params.handshakeConfiguration ?? {
      strategy: WebhookHandshakeStrategy.NONE
    };
    this.onHandshake =
      params.onHandshake ?? (async () => ({ status: 200 }));
    this.renewConfiguration = params.renewConfiguration ?? {
      strategy: WebhookRenewStrategy.NONE
    };
    this.onRenew = params.onRenew ?? (async () => undefined);
    this.onEnable = params.onEnable;
    this.onDisable = params.onDisable;
    this.onStart = params.onStart;
    this.run = params.run;
    this.test = params.test ?? params.run;
    this.sampleData = params.sampleData;
    this.testStrategy = params.testStrategy ?? TriggerTestStrategy.TEST_FUNCTION;
  }
}

export function createTrigger(params: {
  name: string;
  auth?: unknown;
  displayName: string;
  description: string;
  requireAuth?: boolean;
  props: Record<string, PropertyDef>;
  type: TriggerStrategy;
  handshakeConfiguration?: unknown;
  onHandshake?: (ctx: PieceRunContext) => Promise<unknown>;
  renewConfiguration?: unknown;
  onRenew?: (ctx: PieceRunContext) => Promise<void>;
  onEnable: (ctx: PieceRunContext) => Promise<void>;
  onDisable: (ctx: PieceRunContext) => Promise<void>;
  onStart?: (ctx: PieceRunContext) => Promise<unknown>;
  run: (ctx: PieceRunContext) => Promise<unknown[]>;
  test?: (ctx: PieceRunContext) => Promise<unknown[]>;
  sampleData?: unknown;
  testStrategy?: TriggerTestStrategy;
}): ITrigger {
  return new ITrigger(params);
}

export class Piece {
  private readonly _actions: Record<string, IAction> = {};
  private readonly _triggers: Record<string, ITrigger> = {};

  constructor(
    public readonly displayName: string,
    public readonly logoUrl: string,
    public readonly authors: string[],
    public readonly events: unknown,
    actions: IAction[],
    triggers: ITrigger[],
    public readonly categories: PieceCategory[],
    public readonly auth?: unknown,
    public readonly minimumSupportedRelease = '0.0.0',
    public readonly maximumSupportedRelease?: string,
    public readonly description = '',
    public readonly deprecated?: boolean
  ) {
    for (const action of actions ?? []) {
      if (action?.name) {
        this._actions[action.name] = action;
      }
    }
    for (const trigger of triggers ?? []) {
      if (trigger?.name) {
        this._triggers[trigger.name] = trigger;
      }
    }
  }

  actions(): Record<string, IAction> {
    return this._actions;
  }

  triggers(): Record<string, ITrigger> {
    return this._triggers;
  }

  getAction(name: string): IAction | undefined {
    return this._actions[name];
  }

  getTrigger(name: string): ITrigger | undefined {
    return this._triggers[name];
  }

  metadata() {
    return {
      displayName: this.displayName,
      logoUrl: this.logoUrl,
      actions: this._actions,
      triggers: this._triggers,
      categories: this.categories,
      description: this.description,
      authors: this.authors,
      auth: this.auth,
      minimumSupportedRelease: this.minimumSupportedRelease,
      maximumSupportedRelease: this.maximumSupportedRelease,
      deprecated: this.deprecated
    };
  }
}

export function createPiece(params: {
  displayName: string;
  logoUrl?: string;
  authors?: string[];
  description?: string;
  auth?: unknown;
  events?: unknown;
  minimumSupportedRelease?: string;
  maximumSupportedRelease?: string;
  actions?: IAction[];
  triggers?: ITrigger[];
  categories?: PieceCategory[];
  deprecated?: boolean;
}): Piece {
  return new Piece(
    params.displayName,
    params.logoUrl ?? '',
    params.authors ?? [],
    params.events,
    params.actions ?? [],
    params.triggers ?? [],
    params.categories ?? [],
    params.auth,
    params.minimumSupportedRelease,
    params.maximumSupportedRelease,
    params.description ?? '',
    params.deprecated
  );
}

export type HttpHeaders = Record<string, string | string[]>;
export type QueryParams = Record<string, string>;

export interface HttpRequest<Body = unknown> {
  method: HttpMethod;
  url: string;
  body?: Body;
  headers?: HttpHeaders;
  queryParams?: QueryParams;
  authentication?:
    | { type: AuthenticationType.BEARER_TOKEN; token: string }
    | { type: AuthenticationType.BASIC; username: string; password: string }
    | { type: string; [key: string]: unknown };
  timeout?: number;
  retries?: number;
  followRedirects?: boolean;
  responseType?: 'json' | 'text' | 'arraybuffer' | 'stream';
  redactBodyInErrors?: boolean;
}

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string | string[]>;
  body: T;
}

export class HttpError extends Error {
  private readonly status: number;
  private readonly responseBody: unknown;
  private readonly requestBody: unknown;

  constructor(
    requestBody: unknown,
    params: { status?: number; responseBody?: unknown }
  ) {
    const status = params.status ?? 500;
    const responseBody = Buffer.isBuffer(params.responseBody)
      ? params.responseBody.toString('utf8')
      : params.responseBody;
    super(
      JSON.stringify({
        response: { status, body: responseBody },
        request: { body: requestBody }
      })
    );
    this.status = status;
    this.responseBody = responseBody;
    this.requestBody = requestBody;
  }

  errorMessage() {
    return {
      response: { status: this.status, body: this.responseBody },
      request: { body: this.requestBody }
    };
  }

  get response() {
    return { status: this.status, body: this.responseBody };
  }

  get request() {
    return { body: this.requestBody };
  }
}

export function toFailsafeOutput(params: { error: unknown; requestBody?: unknown }) {
  if (params.error instanceof HttpError) {
    return params.error.errorMessage();
  }
  return {
    response: {
      status: 0,
      body: params.error instanceof Error ? params.error.message : String(params.error)
    },
    request: { body: params.requestBody }
  };
}

export function acceptsRequestBody(method: HttpMethod | string): boolean {
  const m = String(method).toUpperCase();
  return m !== 'GET' && m !== 'HEAD';
}

export class DelegatingAuthenticationConverter {
  convert(
    authentication: { type?: string; token?: string; username?: string; password?: string; [k: string]: unknown },
    headers: HttpHeaders
  ): HttpHeaders {
    if (authentication.type === AuthenticationType.BEARER_TOKEN && authentication.token) {
      headers[HttpHeader.AUTHORIZATION] = `Bearer ${authentication.token}`;
    } else if (authentication.type === AuthenticationType.BASIC) {
      const encoded = Buffer.from(
        `${authentication.username ?? ''}:${authentication.password ?? ''}`
      ).toString('base64');
      headers[HttpHeader.AUTHORIZATION] = `Basic ${encoded}`;
    } else if (authentication.token) {
      headers[HttpHeader.AUTHORIZATION] = `Bearer ${authentication.token}`;
    }
    return headers;
  }
}

export abstract class BaseHttpClient {
  constructor(
    protected readonly baseUrl = '',
    protected readonly authenticationConverter = new DelegatingAuthenticationConverter()
  ) {}

  abstract sendRequest<ResponseBody = unknown>(
    request: HttpRequest
  ): Promise<HttpResponse<ResponseBody>>;
}

function buildFinalHeaders(
  request: HttpRequest,
  converter: DelegatingAuthenticationConverter
): Record<string, string> {
  const raw: HttpHeaders = { ...(request.headers ?? {}) };
  if (request.authentication) {
    converter.convert(request.authentication, raw);
  }
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isNil(v)) {
      normalized[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  return normalized;
}

function serializeRequestBody(
  body: unknown,
  headers: Record<string, string>
): { payload: RequestInit['body']; extraHeaders: Record<string, string> } {
  if (isNil(body)) {
    return { payload: undefined, extraHeaders: {} };
  }
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return { payload: body as RequestInit['body'], extraHeaders: {} };
  }
  if (body instanceof URLSearchParams) {
    return {
      payload: body.toString(),
      extraHeaders: headers['Content-Type'] || headers['content-type']
        ? {}
        : { 'Content-Type': 'application/x-www-form-urlencoded' }
    };
  }
  const maybeForm = body as { getBuffer?: () => Buffer; getHeaders?: () => Record<string, string> };
  if (typeof maybeForm.getBuffer === 'function' && typeof maybeForm.getHeaders === 'function') {
    const formHeaders = maybeForm.getHeaders();
    return {
      payload: new Uint8Array(maybeForm.getBuffer()),
      extraHeaders: formHeaders
    };
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    return { payload: body, extraHeaders: {} };
  }
  if (typeof body === 'object') {
    const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const usp = new URLSearchParams();
      for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
        if (!isNil(v)) {
          usp.append(k, String(v));
        }
      }
      return { payload: usp.toString(), extraHeaders: {} };
    }
    return {
      payload: JSON.stringify(body),
      extraHeaders: contentType ? {} : { 'Content-Type': 'application/json' }
    };
  }
  return { payload: String(body), extraHeaders: {} };
}

async function decodeFetchResponse(
  response: Response,
  responseType: HttpRequest['responseType'] = 'json'
): Promise<unknown> {
  if (responseType === 'arraybuffer') {
    return Buffer.from(await response.arrayBuffer());
  }
  if (responseType === 'stream') {
    if (!response.body) {
      return Readable.from([]);
    }
    return Readable.fromWeb(response.body as never);
  }
  const text = await response.text();
  if (responseType === 'text') {
    return text;
  }
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class FetchHttpClient extends BaseHttpClient {
  constructor(
    baseUrl = '',
    authenticationConverter = new DelegatingAuthenticationConverter()
  ) {
    super(baseUrl, authenticationConverter);
  }

  async sendRequest<ResponseBody = unknown>(
    request: HttpRequest
  ): Promise<HttpResponse<ResponseBody>> {
    const rawUrl =
      this.baseUrl && !/^https?:\/\//i.test(request.url)
        ? `${this.baseUrl.replace(/\/+$/, '')}/${request.url.replace(/^\/+/, '')}`
        : request.url;

    const urlObj = new URL(rawUrl);
    if (request.queryParams) {
      for (const [k, v] of Object.entries(request.queryParams)) {
        if (!isNil(v)) {
          urlObj.searchParams.append(k, String(v));
        }
      }
    }

    const headers = buildFinalHeaders(request, this.authenticationConverter);
    const { payload, extraHeaders } = acceptsRequestBody(request.method)
      ? serializeRequestBody(request.body, headers)
      : { payload: undefined, extraHeaders: {} };

    const finalHeaders = { ...headers, ...extraHeaders };
    const retries = Math.max(0, request.retries ?? 0);
    const followRedirects = request.followRedirects ?? true;

    let response: Response | null = null;
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timeoutMs = request.timeout && request.timeout > 0 ? request.timeout : 25000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        response = await fetch(urlObj.toString(), {
          method: String(request.method).toUpperCase(),
          headers: finalHeaders,
          body: payload,
          redirect: followRedirects ? 'follow' : 'manual',
          signal: controller.signal
        });
        if (response.status >= 500 && attempt < retries) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
          continue;
        }
        break;
      } catch (err) {
        lastError = err;
        if (attempt === retries) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
      } finally {
        clearTimeout(timer);
      }
    }

    if (!response) {
      throw lastError instanceof Error ? lastError : new Error('HTTP request failed');
    }

    const successCeiling = followRedirects ? 300 : 400;
    if (response.status < 200 || response.status >= successCeiling) {
      const errBody = await decodeFetchResponse(
        response,
        request.responseType === 'stream' ? 'text' : request.responseType
      );
      throw new HttpError(request.redactBodyInErrors ? '[redacted]' : request.body, {
        status: response.status,
        responseBody: errBody
      });
    }

    const parsedBody = await decodeFetchResponse(response, request.responseType);
    const respHeaders: Record<string, string | string[]> = {};
    response.headers.forEach((value, key) => {
      respHeaders[key] = value;
    });

    return {
      status: response.status,
      headers: respHeaders,
      body: parsedBody as ResponseBody
    };
  }
}

export const httpClient = new FetchHttpClient();

export function getAccessTokenOrThrow(auth: unknown): string {
  const token = (auth as { access_token?: string } | undefined)?.access_token;
  if (!token) {
    throw new Error('Invalid bearer token');
  }
  return token;
}

export function createCustomApiCallAction(params: {
  auth?: unknown;
  baseUrl: (auth?: unknown) => string;
  authMapping?: (auth: unknown, propsValue: Record<string, unknown>) => Promise<HttpHeaders>;
  description?: string | null;
  displayName?: string | null;
  name?: string | null;
  authLocation?: 'headers' | 'queryParams';
  extraProps?: Record<string, PropertyDef>;
}) {
  return createAction({
    name: params.name || 'custom_api_call',
    displayName: params.displayName || 'Custom API Call',
    description: params.description || 'Make a custom API call to a specific endpoint',
    auth: params.auth,
    requireAuth: Boolean(params.auth),
    props: {
      url: Property.ShortText({
        displayName: 'URL',
        required: true
      }),
      method: Property.StaticDropdown({
        displayName: 'Method',
        required: true,
        defaultValue: HttpMethod.GET,
        options: {
          options: Object.values(HttpMethod).map((v) => ({ label: v, value: v }))
        }
      }),
      headers: Property.Object({ displayName: 'Headers', required: false }),
      queryParams: Property.Object({ displayName: 'Query Parameters', required: false }),
      body: Property.Json({ displayName: 'Body', required: false }),
      ...(params.extraProps ?? {})
    },
    run: async (ctx) => {
      const rawUrl = String(ctx.propsValue['url'] ?? '');
      const base = params.baseUrl ? params.baseUrl(ctx.auth) : '';
      const resolvedUrl =
        /^https?:\/\//i.test(rawUrl) || !base
          ? rawUrl
          : `${base.replace(/\/+$/, '')}/${rawUrl.replace(/^\/+/, '')}`;
      const authHeaders = params.authMapping
        ? await params.authMapping(ctx.auth, ctx.propsValue)
        : {};
      const userHeaders =
        (ctx.propsValue['headers'] as Record<string, string> | undefined) ?? {};
      const mergedHeaders =
        params.authLocation === 'queryParams' ? userHeaders : { ...authHeaders, ...userHeaders };
      const mergedQuery =
        params.authLocation === 'queryParams'
          ? { ...(authHeaders as Record<string, string>), ...((ctx.propsValue['queryParams'] as Record<string, string> | undefined) ?? {}) }
          : ((ctx.propsValue['queryParams'] as Record<string, string> | undefined) ?? {});

      return httpClient.sendRequest({
        method: (ctx.propsValue['method'] as HttpMethod) ?? HttpMethod.GET,
        url: resolvedUrl,
        headers: mergedHeaders,
        queryParams: mergedQuery,
        body: ctx.propsValue['body']
      });
    }
  });
}

export interface Polling<AuthValue, PropsValue> {
  strategy: DedupeStrategy;
  items: (params: {
    auth: AuthValue;
    store: Store;
    propsValue: PropsValue;
    files?: FilesService;
    lastFetchEpochMS?: number;
    lastItemId?: unknown;
    server?: PieceRunContext['server'];
  }) => Promise<Array<{ epochMilliSeconds?: number; id?: unknown; data: unknown }>>;
}

export const pollingHelper = {
  async poll<AuthValue, PropsValue>(
    polling: Polling<AuthValue, PropsValue>,
    ctx: {
      store: Store;
      auth: AuthValue;
      propsValue: PropsValue;
      files?: FilesService;
      maxItemsToPoll?: number;
      server?: PieceRunContext['server'];
    }
  ): Promise<unknown[]> {
    if (polling.strategy === DedupeStrategy.TIMEBASED) {
      const lastPoll = (await ctx.store.get<number>('lastPoll')) ?? Date.now() - 5 * 60 * 1000;
      const items = await polling.items({
        store: ctx.store,
        auth: ctx.auth,
        propsValue: ctx.propsValue,
        files: ctx.files,
        lastFetchEpochMS: lastPoll,
        server: ctx.server
      });
      const maxEpoch = items.reduce(
        (acc, item) => Math.max(acc, item.epochMilliSeconds ?? 0),
        lastPoll
      );
      await ctx.store.put('lastPoll', maxEpoch);
      const filtered = items
        .filter((i) => (i.epochMilliSeconds ?? 0) > lastPoll)
        .map((i) => i.data);
      return ctx.maxItemsToPoll ? filtered.slice(0, ctx.maxItemsToPoll) : filtered;
    }

    const lastItemId = await ctx.store.get<unknown>('lastItem');
    const items = await polling.items({
      store: ctx.store,
      auth: ctx.auth,
      propsValue: ctx.propsValue,
      files: ctx.files,
      lastItemId,
      server: ctx.server
    });
    if (items.length === 0) {
      return [];
    }
    const idx = items.findIndex((i) => i.id === lastItemId);
    const newItems = idx === -1 ? items : items.slice(0, idx);
    const headId = newItems[0]?.id ?? items[0]?.id;
    if (!isNil(headId)) {
      await ctx.store.put('lastItem', headId);
    }
    const mapped = newItems.map((i) => i.data);
    return ctx.maxItemsToPoll ? mapped.slice(0, ctx.maxItemsToPoll) : mapped;
  },

  async onEnable<AuthValue, PropsValue>(
    polling: Polling<AuthValue, PropsValue>,
    ctx: {
      store: Store;
      auth: AuthValue;
      propsValue: PropsValue;
      files?: FilesService;
      server?: PieceRunContext['server'];
    }
  ): Promise<void> {
    if (polling.strategy === DedupeStrategy.TIMEBASED) {
      await ctx.store.put('lastPoll', Date.now());
      return;
    }
    const items = await polling.items({
      store: ctx.store,
      auth: ctx.auth,
      propsValue: ctx.propsValue,
      files: ctx.files,
      lastItemId: null,
      server: ctx.server
    });
    const lastId = items[0]?.id;
    if (!isNil(lastId)) {
      await ctx.store.put('lastItem', lastId);
    }
  },

  async onDisable(): Promise<void> {
    return undefined;
  },

  async test<AuthValue, PropsValue>(
    polling: Polling<AuthValue, PropsValue>,
    ctx: {
      store: Store;
      auth: AuthValue;
      propsValue: PropsValue;
      files?: FilesService;
      server?: PieceRunContext['server'];
    }
  ): Promise<unknown[]> {
    const items = await polling.items({
      store: ctx.store,
      auth: ctx.auth,
      propsValue: ctx.propsValue,
      files: ctx.files,
      lastFetchEpochMS: Date.now() - 24 * 60 * 60 * 1000,
      lastItemId: null,
      server: ctx.server
    });
    return items.slice(0, 5).map((i) => i.data);
  }
};

export const propsValidation = {
  async validateZod<T extends Record<string, unknown>>(
    props: T,
    schema: Partial<Record<keyof T, z.ZodTypeAny>>
  ): Promise<void> {
    const zodShape: Record<string, z.ZodTypeAny> = {};
    for (const [k, v] of Object.entries(schema)) {
      if (v) {
        zodShape[k] = v;
      }
    }
    const result = await z.object(zodShape).safeParseAsync(props);
    if (!result.success) {
      throw new Error(JSON.stringify({ errors: result.error.flatten().fieldErrors }));
    }
  }
};

export const streamUtils = {
  toStreamingBody(file: { body?: Readable; size?: number; data?: Buffer }) {
    if (file.body) {
      return { body: file.body, size: file.size };
    }
    const buf = file.data ?? Buffer.alloc(0);
    return { body: Readable.from(buf), size: buf.length };
  },
  async *readChunks({ readable, chunkSize }: { readable: Readable; chunkSize: number }) {
    let pending: Buffer[] = [];
    let pendingLength = 0;
    for await (const data of readable) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array);
      pending.push(buf);
      pendingLength += buf.length;
      while (pendingLength >= chunkSize) {
        const combined = pending.length === 1 ? pending[0]! : Buffer.concat(pending);
        yield combined.subarray(0, chunkSize);
        const rest = combined.subarray(chunkSize);
        pending = rest.length > 0 ? [rest] : [];
        pendingLength = rest.length;
      }
    }
    if (pendingLength > 0) {
      yield pending.length === 1 ? pending[0]! : Buffer.concat(pending);
    }
  }
};

export function createMemoryStore(initialState?: Record<string, unknown>): {
  store: Store;
  snapshot: () => Record<string, unknown>;
} {
  const backing = new Map<string, unknown>(Object.entries(initialState ?? {}));
  return {
    store: {
      async put<T>(key: string, value: T): Promise<T> {
        backing.set(key, value);
        return value;
      },
      async get<T>(key: string): Promise<T | null> {
        return backing.has(key) ? (backing.get(key) as T) : null;
      },
      async delete(key: string): Promise<void> {
        backing.delete(key);
      }
    },
    snapshot: () => Object.fromEntries(backing.entries())
  };
}

export function createFilesService(): FilesService {
  return {
    async write({ fileName, data }) {
      const encoded = data.toString('base64');
      return `data:application/octet-stream;name=${encodeURIComponent(fileName)};base64,${encoded}`;
    }
  };
}
