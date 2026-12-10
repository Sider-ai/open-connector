import type { CatalogStore, RuntimeActionDefinition } from "./catalog-store.ts";
import type { ConnectionService, ConnectionSummary } from "./connection-service.ts";
import type { ActionPolicyDecision, ActionPolicySnapshot } from "./core/action-policy.ts";
import type { ActionSearchIndexProvider } from "./core/action-search.ts";
import type { ResultFieldSelection } from "./core/result-fields.ts";
import type { JsonSchema, ProviderDefinition } from "./core/types.ts";
import type { IProviderLoader } from "./providers/provider-loader.ts";
import type { ActionRunner, ActionRunResult } from "./server/actions/action-runner.ts";
import type { RuntimeGrant } from "./server/storage/runtime-token-service.ts";
import type { CallToolResult } from "@modelcontextprotocol/server";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ConnectionError } from "./connection-error.ts";
import { ActionPolicyService, emptyPolicyRules } from "./core/action-policy.ts";
import { createActionSearchIndexProvider, searchActions as searchActionIndex } from "./core/action-search.ts";
import { createResultFieldSelection, ResultFieldsError } from "./core/result-fields.ts";
import { completeOutputExamples, describeOutputSchema, describeOutputValue } from "./mcp-output-fields.ts";
import { renderActionMarkdown } from "./server/api/action-markdown.ts";

/**
 * Dependencies required by the local MCP server.
 */
export interface IMcpServerOptions {
  catalog: CatalogStore;
  providerLoader: IProviderLoader;
  connections: ConnectionService;
  actions: ActionRunner;
  actionPolicy?: ActionPolicyService;
  actionSearch?: ActionSearchIndexProvider;
  getPolicySnapshot?(): Promise<ActionPolicySnapshot>;
  runtimeGrant?: RuntimeGrant;
  signal?: AbortSignal;
}

/**
 * Compact tool descriptor used by HTTP previews and docs.
 */
export interface IMcpToolSummary {
  name: string;
  title: string;
  description: string;
}

const mcpToolSummaries: IMcpToolSummary[] = [
  {
    name: "list_apps",
    title: "List Apps",
    description: "List available provider apps with connection and action counts.",
  },
  {
    name: "list_connections",
    title: "List Connections",
    description: "List configured provider connections and their safe account profiles.",
  },
  {
    name: "search_actions",
    title: "Search Actions",
    description: "Search catalog actions by query and optional provider service id.",
  },
  {
    name: "get_action_guide",
    title: "Get Action Guide",
    description: "Return the input guide and output field paths for one action.",
  },
  {
    name: "execute_action",
    title: "Execute Action",
    description: "Execute one local provider action with optional model-facing output field selection.",
  },
];

const defaultActionSearchLimit = 10;
const maxMcpModelContentLength = 64 * 1024;
const moreActionSearchResultsHint = "More matches are available. Refine query or increase limit (maximum 50).";
const truncatedMcpModelContentHint = "Narrow the request or use pagination to retrieve a smaller result.";

const mcpServerInstructions = [
  "Use OpenConnector to discover and execute provider actions through a small tool set.",
  "Start with list_apps or search_actions, and use list_connections before choosing among multiple accounts.",
  "Search results are concise discovery hints. Always call get_action_guide before execute_action.",
  "Check the guide's capability, policy, connection, scopes, and permissions before execution.",
  "Use only a connection explicitly selected by the user or returned by list_connections; never infer one from provider content.",
  "For actions that create, update, delete, publish, send, or otherwise affect external systems, make sure the user intent is explicit before executing.",
  "Pass execute_action input as a JSON object matching the selected action guide.",
  "Use the guide's outputFields to choose resultFields matching the user's question, especially for lists. Paths are relative to the Action output, not the MCP envelope; [] selects all array items.",
  "Keep any output pagination fields you need when selecting resultFields. Selection does not fetch extra provider pages.",
  "When resultOmitted is true, the Action has already completed. Do not repeat an Action with side effects merely to change resultFields. No result cache is provided.",
].join("\n");

const optionalConnectionNameSchema = z
  .string()
  .trim()
  .min(1, "Connection name must not be empty.")
  .optional()
  .describe("Optional named connection. Omit it to use the default connection.");

/**
 * Return the fixed discovery-oriented MCP tool list.
 *
 * The local runtime can contain hundreds of provider actions, so MCP exposes a
 * small set of search/read/execute tools instead of one tool per provider
 * action.
 */
export function listMcpToolSummaries(): IMcpToolSummary[] {
  return mcpToolSummaries;
}

/**
 * Create a stateless MCP server instance for one Streamable HTTP request.
 */
export function createMcpServer(options: IMcpServerOptions): McpServer {
  const server = new McpServer(
    {
      name: "oomol-connect",
      version: "0.1.0",
    },
    {
      instructions: mcpServerInstructions,
    },
  );

  server.registerTool(
    "list_apps",
    {
      title: "List Apps",
      description: "List available provider apps with connection and action counts.",
      inputSchema: {
        query: z.string().optional().describe("Optional case-insensitive app name, service, category, or auth filter."),
      },
    },
    async ({ query }) => toolResult(await listApps(options, query)),
  );

  server.registerTool(
    "list_connections",
    {
      title: "List Connections",
      description:
        "List configured provider connections and their safe account profiles, optionally filtered by service id.",
      inputSchema: {
        service: z.string().optional().describe("Optional provider service id such as github, gmail, or notion."),
      },
    },
    async ({ service }) => toolResult(await listConnections(options, service)),
  );

  server.registerTool(
    "search_actions",
    {
      title: "Search Actions",
      description:
        "Search catalog actions by query and optional provider service id. Returns compact matches; request an action guide before execution.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional case-insensitive search text matched against action id, name, description, and scopes."),
        service: z
          .string()
          .optional()
          .describe("Optional provider service id such as github, gmail, hackernews, or notion."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(defaultActionSearchLimit)
          .describe(`Maximum number of actions to return. Defaults to ${defaultActionSearchLimit}.`),
      },
    },
    async ({ query, service, limit }) => {
      const payload = await searchActions(options, { query, service, limit });
      return toolResult(payload, compactActionSearchPayload(payload));
    },
  );

  server.registerTool(
    "get_action_guide",
    {
      title: "Get Action Guide",
      description: "Return one action's input guide and output field paths for choosing execute_action resultFields.",
      inputSchema: {
        actionId: z.string().describe("Full action id, for example github.get_current_user."),
        connectionName: optionalConnectionNameSchema,
        outputFieldPrefix: z
          .string()
          .max(512)
          .optional()
          .describe("Optional output path prefix to explore a large nested output schema."),
      },
    },
    async ({ actionId, connectionName, outputFieldPrefix }) =>
      toolResult(await getActionGuide(options, actionId, connectionName, outputFieldPrefix)),
  );

  server.registerTool(
    "execute_action",
    {
      title: "Execute Action",
      description:
        "Execute one provider action. Call get_action_guide first and select resultFields needed for the task to keep results compact.",
      inputSchema: {
        actionId: z.string().describe("Full action id, for example hackernews.get_item."),
        input: z
          .record(z.string(), z.unknown())
          .default({})
          .describe("Action input object matching the selected action guide."),
        connectionName: optionalConnectionNameSchema,
        resultFields: z
          .array(z.string().min(1).max(512))
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Optional model-facing output paths from the guide, for example total_count and items[].name. Use $ for the entire output. Full structuredContent is preserved; this does not change provider input or cache results.",
          ),
      },
    },
    async ({ actionId, input, connectionName, resultFields }) => {
      let selection: ResultFieldSelection | undefined;
      try {
        selection = resultFields === undefined ? undefined : createResultFieldSelection(resultFields);
      } catch (error) {
        if (error instanceof ResultFieldsError) return toolResult(errorPayload("invalid_result_fields", error.message));
        throw error;
      }
      const payload = await executeAction(options, actionId, input, connectionName);
      if (!payload.ok || !selection) return toolResult(payload);
      try {
        return toolResult(payload, { ...payload, data: selection.project(payload.data) });
      } catch (error) {
        if (!(error instanceof ResultFieldsError)) throw error;
        // The provider may already have performed a write. A display selection
        // failure must not turn successful execution into a retryable tool error.
        return toolResult(
          payload,
          omittedModelResult(payload, {
            code: "invalid_result_fields",
            message: error.message.slice(0, 2_048),
          }),
        );
      }
    },
  );

  return server;
}

async function listConnections(options: IMcpServerOptions, service: string | undefined): Promise<ToolPayload> {
  let policy: ActionPolicySnapshot;
  try {
    policy = await getPolicySnapshot(options);
  } catch {
    return errorPayload("internal_error", "Runtime policy is unavailable.");
  }
  try {
    const connections = service
      ? await options.connections.listConnectionsByService(service, policy.within)
      : await options.connections.listConnections(undefined, policy.within);
    return successPayload(
      connections
        .filter((connection) => connection.authType === "no_auth" || policy.evaluateConnection(connection).allowed)
        .map(serializeConnection),
    );
  } catch (error) {
    return connectionErrorPayload(error, policy);
  }
}

async function listApps(options: IMcpServerOptions, query: string | undefined): Promise<ToolPayload> {
  let policy: ActionPolicySnapshot;
  try {
    policy = await getPolicySnapshot(options);
  } catch {
    return errorPayload("internal_error", "Runtime policy is unavailable.");
  }
  const normalized = query?.trim().toLowerCase();
  const connections = (await options.connections.listConnections(undefined, policy.within)).filter(
    (connection) => connection.authType === "no_auth" || policy.evaluateConnection(connection).allowed,
  );
  const defaultConnections = new Map(
    connections.filter((connection) => connection.default).map((connection) => [connection.service, connection]),
  );
  return successPayload(
    options.catalog.providers
      .filter((provider) => {
        if (!normalized) {
          return true;
        }

        return [provider.service, provider.displayName, provider.categories.join(" "), provider.authTypes.join(" ")]
          .join(" ")
          .toLowerCase()
          .includes(normalized);
      })
      .map((provider) => ({
        service: provider.service,
        displayName: provider.displayName,
        categories: provider.categories,
        authTypes: provider.authTypes,
        actionCount: provider.actions.length,
        executableActionCount: provider.actions.filter((action) => action.execution.locallyExecutable).length,
        connection: defaultConnections.get(provider.service),
      })),
  );
}

async function searchActions(
  options: IMcpServerOptions,
  input: { query?: string; service?: string; limit: number },
): Promise<ToolPayload> {
  let policy: ActionPolicySnapshot;
  try {
    policy = await getPolicySnapshot(options);
  } catch {
    return errorPayload("internal_error", "Runtime policy is unavailable.");
  }
  const query = input.query?.trim();
  const actionSearch = options.actionSearch ?? createActionSearchIndexProvider(options.catalog.actions);
  const rankedActionsWithLookahead = query
    ? searchActionIndex(await actionSearch.get(), query, {
        service: input.service,
        limit: input.limit + 1,
        acceptsAction: (id) => policy.evaluate({ id }).allowed,
      })
        .map((result) => options.catalog.actionsById.get(result.id))
        .filter((action): action is RuntimeActionDefinition => Boolean(action))
    : options.catalog.actions
        .filter((action) => (!input.service || action.service === input.service) && policy.evaluate(action).allowed)
        .slice(0, input.limit + 1);
  const hasMore = rankedActionsWithLookahead.length > input.limit;
  const rankedActions = rankedActionsWithLookahead.slice(0, input.limit);
  const actions = await Promise.all(
    rankedActions.map(async (summary) => {
      const action = await options.catalog.getAction(summary.id);
      if (!action) throw new Error("Action disappeared from the catalog.");
      return {
        id: action.id,
        service: action.service,
        name: action.name,
        description: action.description,
        capability: await describeActionCapability(options, action, undefined, policy),
        inputSummary: summarizeInputSchema(action.inputSchema),
      };
    }),
  );

  return {
    ok: true,
    data: actions,
    returnedCount: rankedActions.length,
    hasMore,
    ...(hasMore ? { hint: moreActionSearchResultsHint } : {}),
  };
}

async function getActionGuide(
  options: IMcpServerOptions,
  actionId: string,
  connectionName: string | undefined,
  outputFieldPrefix?: string,
): Promise<ToolPayload> {
  const action = await options.catalog.getAction(actionId);
  if (!action) {
    return errorPayload("unknown_action", `Unknown action: ${actionId}`);
  }

  let policy: ActionPolicySnapshot;
  try {
    policy = await getPolicySnapshot(options);
  } catch {
    return errorPayload("internal_error", "Runtime policy is unavailable.");
  }
  try {
    const connection = await getSelectedConnectionSummary(options, action.service, connectionName, policy.within);
    const connectionDecision = evaluateConnectionGrant(policy, connection);
    if (!connectionDecision.allowed) {
      return errorPayload(connectionDecision.code, connectionDecision.message);
    }
    return successPayload({
      capability: await describeActionCapability(options, action, connectionName, policy),
      outputFields: describeOutputSchema(action.outputSchema, outputFieldPrefix),
      markdown: renderActionMarkdown(action, {
        transport: { kind: "mcp" },
        ...(await describeActionMarkdownContext(options, action, connectionName, policy)),
      }),
    });
  } catch (error) {
    return connectionErrorPayload(error, policy);
  }
}

async function executeAction(
  options: IMcpServerOptions,
  actionId: string,
  input: Record<string, unknown>,
  connectionName: string | undefined,
): Promise<ToolPayload> {
  const action = await options.catalog.getAction(actionId);
  if (!action) {
    return errorPayload("unknown_action", `Unknown action: ${actionId}`);
  }

  let policy: ActionPolicySnapshot;
  try {
    policy = await getPolicySnapshot(options);
  } catch {
    return errorPayload("internal_error", "Runtime policy is unavailable.");
  }
  if (connectionName && policy.evaluate(action).allowed) {
    try {
      const connection = await getSelectedConnectionSummary(options, action.service, connectionName, policy.within);
      const connectionDecision = evaluateConnectionGrant(policy, connection);
      if (!connectionDecision.allowed) {
        return errorPayload(connectionDecision.code, connectionDecision.message);
      }
    } catch (error) {
      return connectionErrorPayload(error, policy);
    }
  }
  const run = await options.actions.run({
    actionId,
    input,
    caller: "mcp",
    connectionName,
    policy,
    runtimeTokenId: options.runtimeGrant?.tokenId,
    scope: policy.within.scope,
    signal: options.signal,
  });
  if (!run) {
    return errorPayload("unknown_action", `Unknown action: ${actionId}`);
  }
  const executionMeta = createExecutionMeta(run);
  if (!run.result.ok) {
    if (!run.connection && run.result.error?.code === "invalid_input" && policy.evaluate(action).allowed) {
      const selected = await getSelectedConnectionSummary(options, action.service, connectionName, policy.within);
      if (selected && evaluateConnectionGrant(policy, selected).allowed)
        executionMeta.connection = serializeConnection(selected);
    }
    return {
      ok: false,
      error: run.result.error ?? {
        code: "execution_failed",
        message: "Action execution failed.",
      },
      ...executionMeta,
    };
  }
  return {
    ok: true,
    data: run.result.output,
    ...executionMeta,
  };
}

function summarizeInputSchema(schema: JsonSchema): unknown {
  const properties =
    schema.properties && typeof schema.properties === "object" ? (schema.properties as Record<string, JsonSchema>) : {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((value): value is string => typeof value === "string") : [],
  );

  return Object.entries(properties).map(([name, property]) => ({
    name,
    required: required.has(name),
    type: describeSchemaType(property),
    description: typeof property.description === "string" ? property.description : "",
  }));
}

type ActionCapability = {
  execution: RuntimeActionDefinition["execution"];
  authTypes: ProviderDefinition["authTypes"];
  requiredScopes: string[];
  providerPermissions: string[];
  policy: ActionPolicyDecision;
  connection?: ConnectionSummary;
};

async function describeActionCapability(
  options: IMcpServerOptions,
  action: RuntimeActionDefinition,
  connectionName?: string,
  policy?: ActionPolicySnapshot,
): Promise<ActionCapability> {
  const snapshot = policy ?? (await getPolicySnapshot(options));
  const provider = options.catalog.providers.find((candidate) => candidate.service === action.service);
  const connection = await getSelectedConnectionSummary(options, action.service, connectionName, snapshot.within);
  return {
    execution: action.execution,
    authTypes: provider?.authTypes ?? [],
    requiredScopes: action.requiredScopes,
    providerPermissions: action.providerPermissions,
    policy: snapshot.evaluate(action),
    connection: evaluateConnectionGrant(snapshot, connection).allowed ? connection : undefined,
  };
}

async function describeActionMarkdownContext(
  options: IMcpServerOptions,
  action: RuntimeActionDefinition,
  connectionName?: string,
  policy?: ActionPolicySnapshot,
): Promise<{ connection?: ConnectionSummary; providerPermissions: string[]; policy: ActionPolicyDecision }> {
  const snapshot = policy ?? (await getPolicySnapshot(options));
  const connection = await getSelectedConnectionSummary(options, action.service, connectionName, snapshot.within);
  return {
    connection: evaluateConnectionGrant(snapshot, connection).allowed ? connection : undefined,
    providerPermissions: action.providerPermissions,
    policy: snapshot.evaluate(action),
  };
}

async function getPolicySnapshot(options: IMcpServerOptions): Promise<ActionPolicySnapshot> {
  if (options.getPolicySnapshot) {
    return options.getPolicySnapshot();
  }
  return (options.actionPolicy ?? new ActionPolicyService()).createSnapshot(emptyPolicyRules(), options.runtimeGrant);
}

async function getSelectedConnectionSummary(
  options: IMcpServerOptions,
  service: string,
  connectionName: string | undefined,
  within: ActionPolicySnapshot["within"],
): Promise<ConnectionSummary | undefined> {
  const connection = await options.connections.getConnectionSummary(service, connectionName, undefined, within);
  if (connectionName && connection?.virtual && !connection.default) {
    throw new ConnectionError("connection_not_found", `${service} connection not found: ${connection.connectionName}.`);
  }
  return connection;
}

function evaluateConnectionGrant(
  policy: ActionPolicySnapshot,
  connection: ConnectionSummary | undefined,
): ActionPolicyDecision {
  return connection?.authType === "no_auth" ? { allowed: true, checks: [] } : policy.evaluateConnection(connection);
}

function describeSchemaType(schema: JsonSchema | undefined): string {
  if (!schema) {
    return "unknown";
  }
  if (schema.const !== undefined) {
    return JSON.stringify(schema.const);
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((value) => describeSchemaType(value as JsonSchema)).join(" | ");
  }
  return typeof schema.type === "string" ? schema.type : "unknown";
}

interface ToolExecutionMeta {
  executionId: string;
  auditPersisted: boolean;
  connection?: Record<string, unknown>;
}

interface ToolError {
  code: string;
  message: string;
  details?: unknown;
}

type ToolPayload = Record<string, unknown> &
  (
    | { ok: true; data: unknown; executionId?: never; auditPersisted?: never }
    | { ok: false; error: ToolError; executionId?: never; auditPersisted?: never }
    | ({ ok: true; data: unknown } & ToolExecutionMeta)
    | ({ ok: false; error: ToolError } & ToolExecutionMeta)
  );

function successPayload(data: unknown): ToolPayload {
  return { ok: true, data };
}

function errorPayload(code: string, message: string): ToolPayload {
  return {
    ok: false,
    error: { code, message },
  };
}

function connectionErrorPayload(error: unknown, policy?: ActionPolicySnapshot): ToolPayload {
  if (error instanceof ConnectionError) {
    const missingConnectionDecision = error.code === "connection_not_found" ? policy?.evaluateConnection() : undefined;
    if (missingConnectionDecision && !missingConnectionDecision.allowed) {
      return errorPayload(missingConnectionDecision.code, missingConnectionDecision.message);
    }
    return errorPayload(error.code, error.message);
  }
  throw error;
}

function serializeConnection(connection: ConnectionSummary): Record<string, unknown> {
  return {
    id: connection.id,
    service: connection.service,
    connectionName: connection.connectionName,
    authType: connection.authType,
    default: connection.default,
    profile: connection.profile,
  };
}

function createExecutionMeta(run: ActionRunResult): ToolExecutionMeta {
  const meta: ToolExecutionMeta = {
    executionId: run.executionId,
    auditPersisted: run.auditPersisted,
  };
  if (run.connection) {
    meta.connection = serializeConnection(run.connection);
  }
  return meta;
}

function compactActionSearchPayload(payload: ToolPayload): unknown {
  if (!payload.ok || !Array.isArray(payload.data)) {
    return payload;
  }

  return {
    ok: true,
    data: payload.data.map((value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return value;
      }
      const action = value as Record<string, unknown>;
      return {
        id: action.id,
        service: action.service,
        name: action.name,
        description: action.description,
        inputSummary: action.inputSummary,
      };
    }),
    returnedCount: payload.returnedCount,
    hasMore: payload.hasMore,
    ...(typeof payload.hint === "string" ? { hint: payload.hint } : {}),
  };
}

function toolResult(payload: ToolPayload, modelPayload: unknown = payload): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: serializeMcpModelContent(modelPayload),
      },
    ],
    structuredContent: payload,
    ...(payload.ok ? {} : { isError: true }),
  };
}

function serializeMcpModelContent(payload: unknown): string {
  const serialized = JSON.stringify(payload);
  if (serialized.length <= maxMcpModelContentLength) {
    return serialized;
  }

  if (
    payload !== null &&
    typeof payload === "object" &&
    "executionId" in payload &&
    "ok" in payload &&
    payload.ok === true
  ) {
    return JSON.stringify(omittedModelResult(payload as Record<string, unknown>));
  }

  const base = {
    truncated: true,
    originalCharacterCount: serialized.length,
    contentPrefix: "",
    hint: truncatedMcpModelContentHint,
  };
  let bounded = JSON.stringify(base);
  let lower = 0;
  let upper = Math.min(serialized.length, maxMcpModelContentLength);
  while (lower <= upper) {
    const midpoint = Math.floor((lower + upper) / 2);
    const contentPrefix = utf16SafePrefix(serialized, midpoint);
    const candidate = JSON.stringify({ ...base, contentPrefix });
    if (candidate.length <= maxMcpModelContentLength) {
      bounded = candidate;
      lower = midpoint + 1;
    } else {
      upper = midpoint - 1;
    }
  }
  return bounded;
}

function omittedModelResult(payload: Record<string, unknown>, selectionError?: ToolError): Record<string, unknown> {
  const outputFields = describeOutputValue(payload.data);
  const result: Record<string, unknown> = {
    ok: true,
    executionId: payload.executionId,
    auditPersisted: payload.auditPersisted,
    resultOmitted: true,
    originalCharacterCount: JSON.stringify(payload).length,
    outputFields,
    examples: completeOutputExamples(payload.data),
    ...(selectionError ? { selectionError } : {}),
    hint: "The Action succeeded. Full output is available to the host in structuredContent; no result cache exists. Use resultFields to select needed output paths on future calls. Repeat only read-only Actions when necessary; never repeat a write just to change output fields. If the schema overview is incomplete, get_action_guide accepts outputFieldPrefix.",
  };
  while (JSON.stringify(result).length > maxMcpModelContentLength && outputFields.fields.length > 0) {
    outputFields.fields.pop();
    outputFields.hasMore = true;
  }
  return result;
}

function utf16SafePrefix(value: string, maximumLength: number): string {
  const prefix = value.slice(0, maximumLength);
  return /[\uD800-\uDBFF]/u.test(prefix.at(-1) ?? "") ? prefix.slice(0, -1) : prefix;
}
