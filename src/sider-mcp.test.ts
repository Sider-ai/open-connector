import type { IConnectionStore, StoredConnection } from "./connection-store.ts";
import type { ActionPolicySnapshot } from "./core/action-policy.ts";
import type { ActionDefinition, ActionExecutor, ProviderDefinition, ResolvedCredential } from "./core/types.ts";
import type { IProviderLoader } from "./providers/provider-loader.ts";
import type { IRunLogStore, RunLog, RunLogPage } from "./server/storage/runtime-store.ts";

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "./catalog-store.ts";
import { ConnectionService } from "./connection-service.ts";
import { ActionPolicyService, emptyPolicyRules } from "./core/action-policy.ts";
import { ActionRunner } from "./server/actions/action-runner.ts";
import { createMcpServer } from "./sider-mcp.ts";

const echoAction: ActionDefinition = {
  operationType: "read",
  id: "example.echo",
  service: "example",
  name: "echo",
  description: "Echo input.",
  requiredScopes: [],
  providerPermissions: [],
  inputSchema: {
    type: "object",
    properties: {
      message: { type: "string" },
    },
    required: ["message"],
    additionalProperties: false,
  },
  outputSchema: { type: "object" },
};

const exampleProvider: ProviderDefinition = {
  service: "example",
  displayName: "Example",
  categories: ["Developer Tools"],
  authTypes: ["no_auth"],
  auth: [{ type: "no_auth" }],
  actions: [echoAction],
};

const getAccountAction: ActionDefinition = {
  operationType: "read",
  id: "example_auth.get_account",
  service: "example_auth",
  name: "get_account",
  description: "Return the connected account.",
  requiredScopes: ["records:read"],
  providerPermissions: [],
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  outputSchema: { type: "object" },
};

const authenticatedProvider: ProviderDefinition = {
  service: "example_auth",
  displayName: "Authenticated Example",
  categories: ["Developer Tools"],
  authTypes: ["api_key"],
  auth: [{ type: "api_key" }],
  actions: [getAccountAction],
};

const defaultCredential: ResolvedCredential = {
  authType: "api_key",
  apiKey: "test-token-default",
  values: { apiKey: "test-token-default" },
  profile: {
    accountId: "account-default",
    displayName: "Default Account",
    grantedScopes: ["records:read"],
  },
  metadata: {},
};

const secondaryCredential: ResolvedCredential = {
  authType: "api_key",
  apiKey: "test-token-secondary",
  values: { apiKey: "test-token-secondary" },
  profile: {
    accountId: "account-secondary",
    displayName: "Secondary Account",
    grantedScopes: ["records:read"],
  },
  metadata: {},
};

describe("MCP server", () => {
  it("lists the discovery tools through the MCP protocol", async () => {
    await withMcpClient(async (client) => {
      const result = await client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual([
        "list_apps",
        "list_connections",
        "search_actions",
        "get_action_guide",
        "execute_action",
      ]);
    });
  });

  it("publishes server instructions through MCP initialization", async () => {
    await withMcpClient(async (client) => {
      const instructions = client.getInstructions();

      expect(instructions).toBeTypeOf("string");
      expect(instructions).toContain("use list_connections before choosing among multiple accounts");
      expect(instructions).toContain("Always call get_action_guide before execute_action");
      expect(instructions).not.toContain("request at most 10 items from paginated Actions");
    });
  });

  it("defaults action search to ten compact model-facing results", async () => {
    await withMcpClient(async (client) => {
      const tools = await client.listTools();
      const searchTool = tools.tools.find((tool) => tool.name === "search_actions");
      const limitSchema = (searchTool?.inputSchema.properties as Record<string, Record<string, unknown>> | undefined)
        ?.limit;
      const result = await client.callTool({
        name: "search_actions",
        arguments: { query: "echo" },
      });
      const text = result.content.find((content) => content.type === "text")?.text ?? "";

      expect(limitSchema?.default).toBe(10);
      expect(JSON.parse(text)).toEqual({
        ok: true,
        data: [
          {
            id: "example.echo",
            service: "example",
            name: "echo",
            description: "Echo input.",
            inputSummary: [{ name: "message", required: true, type: "string", description: "" }],
          },
        ],
        returnedCount: 1,
        hasMore: false,
      });
      expect(result.structuredContent).toMatchObject({
        ok: true,
        data: [{ id: "example.echo", capability: expect.any(Object) }],
        returnedCount: 1,
        hasMore: false,
      });
    });
  });

  it("tells the model when more action search matches are available", async () => {
    const secondEchoAction: ActionDefinition = {
      ...echoAction,
      id: "example.echo_twice",
      name: "echo_twice",
      description: "Echo input twice.",
    };
    await withMcpClient(
      async (client) => {
        const result = await client.callTool({
          name: "search_actions",
          arguments: { query: "echo", limit: 1 },
        });
        const text = result.content.find((content) => content.type === "text")?.text ?? "";
        const modelPayload = JSON.parse(text) as Record<string, unknown>;

        expect(modelPayload).toMatchObject({
          ok: true,
          returnedCount: 1,
          hasMore: true,
          hint: "More matches are available. Refine query or increase limit (maximum 50).",
        });
        expect(modelPayload.data).toHaveLength(1);
        expect(result.structuredContent).toMatchObject({
          returnedCount: 1,
          hasMore: true,
          hint: "More matches are available. Refine query or increase limit (maximum 50).",
        });
      },
      {},
      [echoAction, secondEchoAction],
    );
  });

  it("returns structured content for action search and execution", async () => {
    await withMcpClient(async (client) => {
      const search = await client.callTool({
        name: "search_actions",
        arguments: { query: "echo", limit: 1 },
      });
      const run = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example.echo", input: { message: "hello" } },
      });

      expect(search.isError).toBeUndefined();
      expect(search.structuredContent).toMatchObject({
        ok: true,
        data: [
          {
            id: "example.echo",
            service: "example",
          },
        ],
      });
      expect(run.isError).toBeUndefined();
      expect(run.structuredContent).toMatchObject({
        ok: true,
        data: {
          message: "hello",
        },
        executionId: expect.any(String),
        auditPersisted: true,
        connection: {
          service: "example",
          connectionName: "default",
          authType: "no_auth",
          default: true,
        },
      });
    });
  });

  it("replaces oversized Action text with a bounded field overview and keeps complete structured content", async () => {
    await withMcpClient(async (client) => {
      const message = `prefix-${'🙂\\"'.repeat(24 * 1024)}-suffix`;
      const result = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example.echo", input: { message } },
      });
      const text = result.content.find((content) => content.type === "text")?.text ?? "";
      const truncated = JSON.parse(text) as Record<string, unknown>;
      const complete = JSON.stringify(result.structuredContent);

      expect(text.length).toBeLessThanOrEqual(64 * 1024);
      expect(truncated).toMatchObject({
        ok: true,
        resultOmitted: true,
        originalCharacterCount: complete.length,
        outputFields: {
          fields: expect.arrayContaining([expect.objectContaining({ path: "message", type: "string" })]),
        },
      });
      expect(truncated).not.toHaveProperty("contentPrefix");
      expect(text.length).toBeLessThan(4_000);
      expect(truncated.hint).toContain("never repeat a write");
      expect(result.structuredContent).toMatchObject({ ok: true, data: { message } });
    });
  });

  it("wraps oversized non-Action model text in bounded valid JSON", async () => {
    const action = {
      ...echoAction,
      description: `large-guide-${"x".repeat(70 * 1024)}`,
    };
    await withMcpClient(
      async (client) => {
        const result = await client.callTool({
          name: "get_action_guide",
          arguments: { actionId: action.id },
        });
        const text = result.content.find((content) => content.type === "text")?.text ?? "";
        const bounded = JSON.parse(text) as Record<string, unknown>;

        expect(text.length).toBeLessThanOrEqual(64 * 1024);
        expect(bounded).toMatchObject({
          truncated: true,
          originalCharacterCount: expect.any(Number),
          contentPrefix: expect.stringContaining('{"ok":true'),
          hint: "Narrow the request or use pagination to retrieve a smaller result.",
        });
        expect(result.structuredContent).toMatchObject({ ok: true });
      },
      {},
      [action],
    );
  });

  it("projects only model-facing output without altering provider input, full output or execution metadata", async () => {
    const action = {
      ...echoAction,
      inputSchema: { type: "object" },
      outputSchema: {
        type: "object",
        properties: {
          total_count: { type: "integer" },
          items: {
            type: "array",
            items: { type: "object", properties: { name: { type: "string" }, body: { type: "string" } } },
          },
        },
      },
    };
    await withMcpClient(
      async (client) => {
        const guide = await client.callTool({ name: "get_action_guide", arguments: { actionId: action.id } });
        expect(guide.structuredContent).toMatchObject({
          data: {
            outputFields: {
              fields: expect.arrayContaining([expect.objectContaining({ path: "items[].name", type: "string" })]),
            },
          },
        });
        const input = {
          total_count: 100,
          items: Array.from({ length: 100 }, (_, i) => ({ name: `record-${i}`, body: "x".repeat(2_000) })),
        };
        const run = await client.callTool({
          name: "execute_action",
          arguments: {
            actionId: action.id,
            input,
            resultFields: ["total_count", "items[].name"],
          },
        });
        const text = run.content.find((c) => c.type === "text")?.text ?? "";
        const model = JSON.parse(text);
        expect(text.length).toBeLessThan(4_000);
        expect(model.data).toEqual({ total_count: 100, items: input.items.map(({ name }) => ({ name })) });
        expect(model).toMatchObject({ ok: true, executionId: expect.any(String), auditPersisted: true });
        expect(model).not.toHaveProperty("resultOmitted");
        expect(run.structuredContent).toMatchObject({ ok: true, data: input });
      },
      {},
      [action],
    );
  });

  it("rejects malformed selectors before invoking the Action runner", async () => {
    const run = vi.spyOn(ActionRunner.prototype, "run");
    try {
      await withMcpClient(async (client) => {
        const result = await client.callTool({
          name: "execute_action",
          arguments: {
            actionId: echoAction.id,
            input: { message: "hello" },
            resultFields: ["message[0]"],
          },
        });
        expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "invalid_result_fields" } });
        expect(result.isError).toBe(true);
      });
      expect(run).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
    }
  });

  it("does not turn a successful Action into a retryable failure when a selected output field is absent", async () => {
    await withMcpClient(async (client) => {
      const result = await client.callTool({
        name: "execute_action",
        arguments: {
          actionId: echoAction.id,
          input: { message: "hello" },
          resultFields: ["misspelled"],
        },
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ ok: true, data: { message: "hello" } });
      const text = result.content.find((c) => c.type === "text")?.text ?? "";
      expect(JSON.parse(text)).toMatchObject({
        ok: true,
        resultOmitted: true,
        executionId: expect.any(String),
        selectionError: { code: "invalid_result_fields", message: expect.stringContaining("misspelled") },
      });
    });
  });

  it("preserves execution errors when resultFields are supplied", async () => {
    await withMcpClient(async (client) => {
      const result = await client.callTool({
        name: "execute_action",
        arguments: {
          actionId: echoAction.id,
          input: {},
          resultFields: ["message"],
        },
      });
      expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "invalid_input" } });
      expect(result.isError).toBe(true);
    });
  });

  it("lists safe connection profiles without exposing credentials", async () => {
    await withAuthenticatedMcpClient(async (client) => {
      const result = await client.callTool({
        name: "list_connections",
        arguments: { service: "example_auth" },
      });

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        ok: true,
        data: [
          {
            id: "connection-default",
            service: "example_auth",
            connectionName: "default",
            authType: "api_key",
            default: true,
            profile: defaultCredential.profile,
          },
          {
            id: "connection-secondary",
            service: "example_auth",
            connectionName: "secondary",
            authType: "api_key",
            default: false,
            profile: secondaryCredential.profile,
          },
        ],
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain("test-token");
    });
  });

  it("keeps unscoped accounts outside a scoped MCP grant even when the connection ID is allowed", async () => {
    const policy = new ActionPolicyService().createSnapshot(emptyPolicyRules(), {
      scope: "tenant-a",
      allowedConnections: ["connection-default"],
      allowedActions: ["*"],
      blockedActions: [],
      allowedProxies: [],
    });
    await withAuthenticatedMcpClient(
      async (client) => {
        const result = await client.callTool({ name: "list_connections", arguments: { service: "example_auth" } });
        expect(result.structuredContent).toEqual({ ok: true, data: [] });
      },
      new MemoryRunLogStore(),
      { getPolicySnapshot: async () => policy },
    );
  });

  it("keeps virtual no-auth connections discoverable without a connection grant", async () => {
    const policy = new ActionPolicyService().createSnapshot(emptyPolicyRules(), {
      allowedActions: [],
      blockedActions: [],
      allowedProxies: [],
      allowedConnections: ["unrelated-connection-id"],
    });
    await withMcpClient(
      async (client) => {
        const result = await client.callTool({ name: "list_connections", arguments: { service: "example" } });

        expect(result.structuredContent).toMatchObject({
          ok: true,
          data: [{ service: "example", authType: "no_auth", connectionName: "default" }],
        });
      },
      { getPolicySnapshot: async () => policy },
    );
  });

  it("uses an explicitly selected connection for guides and execution", async () => {
    const runs = new MemoryRunLogStore();
    await withAuthenticatedMcpClient(async (client) => {
      const guide = await client.callTool({
        name: "get_action_guide",
        arguments: { actionId: "example_auth.get_account", connectionName: " secondary " },
      });
      const result = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example_auth.get_account", input: {}, connectionName: "secondary" },
      });

      expect(guide.structuredContent).toMatchObject({
        ok: true,
        data: {
          capability: {
            connection: {
              connectionName: "secondary",
              profile: secondaryCredential.profile,
            },
          },
        },
      });
      expect(result.structuredContent).toMatchObject({
        ok: true,
        data: { accountId: "account-secondary" },
        executionId: expect.any(String),
        auditPersisted: true,
        connection: {
          connectionName: "secondary",
          profile: secondaryCredential.profile,
        },
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain("test-token-secondary");
      expect(runs.runs).toHaveLength(1);
      expect(runs.runs[0]).toMatchObject({
        service: "example_auth",
        actionId: "example_auth.get_account",
        caller: "mcp",
        connectionId: "connection-secondary",
        connectionProfile: secondaryCredential.profile,
      });
    }, runs);
  });

  it("returns the selected connection when execution fails", async () => {
    await withAuthenticatedMcpClient(async (client) => {
      const result = await client.callTool({
        name: "execute_action",
        arguments: {
          actionId: "example_auth.get_account",
          input: { unexpected: true },
          connectionName: "secondary",
        },
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        error: {
          code: "invalid_input",
          message: "Action input does not match the action schema.",
        },
        executionId: expect.any(String),
        auditPersisted: true,
        connection: {
          connectionName: "secondary",
          profile: secondaryCredential.profile,
        },
      });
    });
  });

  it("returns a structured error when a selected connection does not exist", async () => {
    await withAuthenticatedMcpClient(async (client) => {
      const result = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example_auth.get_account", input: {}, connectionName: "missing" },
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        ok: false,
        error: {
          code: "connection_not_found",
          message: "example_auth connection not found: missing.",
        },
      });
    });
  });

  it("does not fall back to a virtual no-auth connection for an unknown name", async () => {
    await withMcpClient(async (client) => {
      const guide = await client.callTool({
        name: "get_action_guide",
        arguments: { actionId: "example.echo", connectionName: "missing" },
      });
      const execution = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example.echo", input: { message: "hello" }, connectionName: "missing" },
      });

      expect(guide.structuredContent).toEqual({
        ok: false,
        error: {
          code: "connection_not_found",
          message: "example connection not found: missing.",
        },
      });
      expect(execution.structuredContent).toEqual({
        ok: false,
        error: {
          code: "connection_not_found",
          message: "example connection not found: missing.",
        },
      });
    });
  });

  it("rejects blank connection names instead of selecting the default connection", async () => {
    await withAuthenticatedMcpClient(async (client) => {
      const guide = await client.callTool({
        name: "get_action_guide",
        arguments: { actionId: "example_auth.get_account", connectionName: "   " },
      });
      const execution = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example_auth.get_account", input: {}, connectionName: "" },
      });

      expect(guide.isError).toBe(true);
      expect(execution.isError).toBe(true);
      expect(guide.content).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringContaining("Connection name must not be empty.") }),
      ]);
      expect(execution.content).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringContaining("Connection name must not be empty.") }),
      ]);
    });
  });

  it("marks action execution failures as MCP tool errors", async () => {
    await withMcpClient(async (client) => {
      const result = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example.echo", input: {} },
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        executionId: expect.any(String),
        auditPersisted: true,
        connection: {
          service: "example",
          connectionName: "default",
          authType: "no_auth",
          default: true,
        },
        error: {
          code: "invalid_input",
          message: "Action input does not match the action schema.",
        },
      });
    });
  });

  it("marks unknown action guides as MCP tool errors", async () => {
    await withMcpClient(async (client) => {
      const result = await client.callTool({
        name: "get_action_guide",
        arguments: { actionId: "example.missing" },
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        ok: false,
        error: {
          code: "unknown_action",
          message: "Unknown action: example.missing",
        },
      });
    });
  });

  it("does not assign execution metadata to unknown actions", async () => {
    await withMcpClient(async (client) => {
      const result = await client.callTool({
        name: "execute_action",
        arguments: { actionId: "example.missing", input: {} },
      });

      expect(result.structuredContent).toEqual({
        ok: false,
        error: {
          code: "unknown_action",
          message: "Unknown action: example.missing",
        },
      });
    });
  });

  it("loads policy lazily and reuses a memoized snapshot across policy tools", async () => {
    const load = vi.fn(async () => new ActionPolicyService().createSnapshot());
    let memo: Promise<ActionPolicySnapshot> | undefined;
    await withMcpClient(
      async (client) => {
        await client.callTool({ name: "list_apps", arguments: {} });
        await client.callTool({ name: "list_connections", arguments: {} });
        expect(load).toHaveBeenCalledTimes(1);

        await client.callTool({ name: "search_actions", arguments: { limit: 5 } });
        await client.callTool({ name: "get_action_guide", arguments: { actionId: "example.echo" } });
        expect(load).toHaveBeenCalledTimes(1);
      },
      { getPolicySnapshot: () => (memo ??= load()) },
    );
  });

  it("fails policy tools closed when the snapshot cannot be loaded", async () => {
    await withMcpClient(
      async (client) => {
        for (const request of [
          { name: "list_apps", arguments: {} },
          { name: "list_connections", arguments: {} },
          { name: "search_actions", arguments: { limit: 5 } },
          { name: "get_action_guide", arguments: { actionId: "example.echo" } },
          { name: "execute_action", arguments: { actionId: "example.echo", input: { message: "hello" } } },
        ]) {
          const result = await client.callTool(request);
          expect(result.structuredContent).toEqual({
            ok: false,
            error: { code: "internal_error", message: "Runtime policy is unavailable." },
          });
        }
      },
      { getPolicySnapshot: async () => Promise.reject(new Error("database unavailable")) },
    );
  });

  it("propagates the MCP request cancellation signal to action execution", async () => {
    const controller = new AbortController();
    controller.abort();
    await withMcpClient(
      async (client) => {
        const result = await client.callTool({
          name: "execute_action",
          arguments: { actionId: "example.echo", input: { message: "hello" } },
        });
        expect(result.structuredContent).toMatchObject({
          ok: false,
          error: { code: "execution_cancelled" },
        });
      },
      { signal: controller.signal },
    );
  });

  it("applies token policy to MCP guides and execution", async () => {
    const policy = new ActionPolicyService().createSnapshot(emptyPolicyRules(), {
      allowedActions: ["example.*"],
      blockedActions: ["example.echo"],
      allowedProxies: [],
    });
    await withMcpClient(
      async (client) => {
        const guide = await client.callTool({
          name: "get_action_guide",
          arguments: { actionId: "example.echo" },
        });
        expect(guide.structuredContent).toMatchObject({
          ok: true,
          data: {
            capability: {
              policy: {
                allowed: false,
                checks: [{ source: "token", outcome: "block_match", rule: "example.echo" }],
              },
            },
            markdown: expect.stringContaining("`token`: `block_match` via `example.echo`"),
          },
        });

        const execution = await client.callTool({
          name: "execute_action",
          arguments: { actionId: "example.echo", input: { message: "hello" } },
        });
        expect(execution.structuredContent).toMatchObject({
          ok: false,
          error: { code: "action_blocked" },
        });
      },
      {
        getPolicySnapshot: async () => policy,
        runtimeGrant: {
          tokenId: "token-1",
          allowedActions: ["example.*"],
          blockedActions: ["example.echo"],
          allowedProxies: [],
        },
      },
    );
  });

  it("enforces token connection scope on execute_action and filters connection identity", async () => {
    const policy = new ActionPolicyService().createSnapshot(emptyPolicyRules(), {
      allowedActions: [],
      blockedActions: [],
      allowedProxies: [],
      allowedConnections: ["connection-secondary", "connection-ghost"],
    });
    await withAuthenticatedMcpClient(
      async (client) => {
        const connections = await client.callTool({
          name: "list_connections",
          arguments: { service: "example_auth" },
        });
        expect(connections.structuredContent).toMatchObject({
          ok: true,
          data: [{ connectionName: "secondary" }],
        });
        expect((connections.structuredContent as { data: unknown[] }).data).toHaveLength(1);
        expect(JSON.stringify(connections.structuredContent)).not.toContain("Default Account");

        const apps = await client.callTool({ name: "list_apps", arguments: {} });
        expect(apps.structuredContent).toMatchObject({
          ok: true,
          data: [{ service: "example_auth" }],
        });
        expect(
          (apps.structuredContent as { data: Array<{ connection?: { connectionName?: string } }> }).data[0]?.connection,
        ).toBeUndefined();
        expect(JSON.stringify(apps.structuredContent)).not.toContain("Default Account");

        const omittedGuide = await client.callTool({
          name: "get_action_guide",
          arguments: { actionId: "example_auth.get_account" },
        });
        expect(omittedGuide.isError).toBe(true);
        expect(omittedGuide.structuredContent).toMatchObject({
          ok: false,
          error: { code: "connection_not_allowed" },
        });

        const hiddenGuide = await client.callTool({
          name: "get_action_guide",
          arguments: { actionId: "example_auth.get_account", connectionName: "default" },
        });
        expect(hiddenGuide.structuredContent).toEqual(omittedGuide.structuredContent);

        const allowedGuide = await client.callTool({
          name: "get_action_guide",
          arguments: { actionId: "example_auth.get_account", connectionName: "secondary" },
        });
        expect(allowedGuide.structuredContent).toMatchObject({
          ok: true,
          data: { capability: { connection: { connectionName: "secondary" } } },
        });

        const omitted = await client.callTool({
          name: "execute_action",
          arguments: { actionId: "example_auth.get_account", input: {} },
        });
        const hidden = await client.callTool({
          name: "execute_action",
          arguments: { actionId: "example_auth.get_account", input: {}, connectionName: "default" },
        });
        expect(omitted.structuredContent).toMatchObject({
          ok: false,
          error: { code: "connection_not_allowed" },
        });
        expect(hidden.structuredContent).toMatchObject({
          ok: false,
          error: { code: "connection_not_allowed" },
        });

        const allowed = await client.callTool({
          name: "execute_action",
          arguments: { actionId: "example_auth.get_account", input: {}, connectionName: "secondary" },
        });
        expect(allowed.structuredContent).toMatchObject({
          ok: true,
          data: { accountId: "account-secondary" },
          connection: { connectionName: "secondary" },
        });

        const grantedMissing = await client.callTool({
          name: "execute_action",
          arguments: { actionId: "example_auth.get_account", input: {}, connectionName: "ghost" },
        });
        expect(grantedMissing.structuredContent).toMatchObject({
          ok: false,
          error: { code: "connection_not_allowed" },
        });
      },
      new MemoryRunLogStore(),
      {
        getPolicySnapshot: async () => policy,
        runtimeGrant: {
          tokenId: "token-1",
          allowedActions: [],
          blockedActions: [],
          allowedProxies: [],
          allowedConnections: ["connection-secondary", "connection-ghost"],
        },
      },
    );
  });
});

async function withMcpClient(
  run: (client: Client) => Promise<void>,
  policy: {
    getPolicySnapshot?(): Promise<ActionPolicySnapshot>;
    runtimeGrant?: {
      tokenId: string;
      allowedActions: string[];
      blockedActions: string[];
      allowedProxies: string[];
      allowedConnections?: string[];
    };
    signal?: AbortSignal;
  } = {},
  catalogActions: readonly ActionDefinition[] = exampleProvider.actions,
): Promise<void> {
  const catalog = createCatalogStore([{ ...exampleProvider, actions: [...catalogActions] }], {
    executableActionIds: catalogActions.map((action) => action.id),
  });
  const providerLoader = new EchoProviderLoader();
  const connections = new ConnectionService({
    catalog,
    providerLoader,
    store: new MemoryConnectionStore(),
  });
  const actions = new ActionRunner({
    catalog,
    providerLoader,
    connections,
    runs: new MemoryRunLogStore(),
  });
  const server = createMcpServer({
    catalog,
    providerLoader,
    connections,
    actions,
    ...policy,
  });
  const client = new Client({ name: "mcp-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

async function withAuthenticatedMcpClient(
  run: (client: Client) => Promise<void>,
  runs = new MemoryRunLogStore(),
  policy: {
    getPolicySnapshot?(): Promise<ActionPolicySnapshot>;
    runtimeGrant?: {
      tokenId: string;
      allowedActions: string[];
      blockedActions: string[];
      allowedProxies: string[];
      allowedConnections?: string[];
    };
  } = {},
): Promise<void> {
  const catalog = createCatalogStore([authenticatedProvider], {
    executableActionIds: ["example_auth.get_account"],
  });
  const providerLoader = new EchoProviderLoader();
  const connections = new ConnectionService({
    catalog,
    providerLoader,
    store: new MemoryConnectionStore([
      {
        id: "connection-default",
        revision: "revision-default",
        service: "example_auth",
        connectionName: "default",
        credential: defaultCredential,
      },
      {
        id: "connection-secondary",
        revision: "revision-secondary",
        service: "example_auth",
        connectionName: "secondary",
        credential: secondaryCredential,
      },
    ]),
  });
  const actions = new ActionRunner({ catalog, providerLoader, connections, runs });
  const server = createMcpServer({ catalog, providerLoader, connections, actions, ...policy });
  const client = new Client({ name: "mcp-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

class EchoProviderLoader implements IProviderLoader {
  async loadActionExecutor(_service: string, actionId: string): Promise<ActionExecutor> {
    if (actionId === "example_auth.get_account") {
      return async (_input, context) => {
        const credential = await context.getCredential("example_auth");
        return {
          ok: true,
          output: { accountId: credential?.authType === "api_key" ? credential.profile.accountId : undefined },
        };
      };
    }
    return async (input) => ({ ok: true, output: input });
  }

  async loadProxyExecutor(): Promise<undefined> {
    return undefined;
  }

  async loadCredentialValidators(): Promise<undefined> {
    return undefined;
  }
}

class MemoryConnectionStore implements IConnectionStore {
  private readonly connections = new Map<string, StoredConnection>();

  async getById(id: string): Promise<StoredConnection | undefined> {
    return [...this.connections.values()].find((connection) => connection.id === id);
  }

  constructor(connections: StoredConnection[] = []) {
    for (const connection of connections) {
      this.connections.set(this.key(connection.service, connection.connectionName), connection);
    }
  }

  async get(service: string, connectionName: string): Promise<StoredConnection | undefined> {
    return this.connections.get(this.key(service, connectionName));
  }

  private readonly retirementGenerations = new Map<string, string>();

  async getRetirementGeneration(service: string, connectionName: string): Promise<string> {
    const key = JSON.stringify([service, connectionName]);
    let generation = this.retirementGenerations.get(key);
    if (!generation) {
      generation = crypto.randomUUID();
      this.retirementGenerations.set(key, generation);
    }
    return generation;
  }

  async setIfCurrentGeneration(
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    retirementGeneration: string,
  ) {
    if ((await this.getRetirementGeneration(service, connectionName)) !== retirementGeneration) return undefined;
    return this.set(service, connectionName, credential);
  }

  async set(service: string, connectionName: string, credential: ResolvedCredential) {
    const key = this.key(service, connectionName);
    const connection = {
      id: this.connections.get(key)?.id ?? crypto.randomUUID(),
      revision: crypto.randomUUID(),
      service,
      connectionName,
      credential,
    };
    this.connections.set(key, connection);
    return connection;
  }

  async updateCredential(connection: StoredConnection): Promise<boolean> {
    const key = this.key(connection.service, connection.connectionName);
    const current = this.connections.get(key);
    if (current?.id !== connection.id || current.revision !== connection.revision) return false;
    this.connections.set(key, { ...connection, revision: crypto.randomUUID() });
    return true;
  }

  async delete(service: string, connectionName: string): Promise<void> {
    this.retirementGenerations.set(JSON.stringify([service, connectionName]), crypto.randomUUID());
    this.connections.delete(this.key(service, connectionName));
  }

  async list(): Promise<StoredConnection[]> {
    return [...this.connections.values()];
  }

  private key(service: string, connectionName: string): string {
    return `${service}:${connectionName}`;
  }
}

class MemoryRunLogStore implements IRunLogStore {
  readonly runs: RunLog[] = [];

  async add(run: RunLog): Promise<{ retentionApplied: boolean }> {
    this.runs.push(run);
    return { retentionApplied: true };
  }

  async get(id: string): Promise<RunLog | undefined> {
    return this.runs.find((run) => run.id === id);
  }

  async deleteByScope(scope: string): Promise<number> {
    const remaining = this.runs.filter((run) => run.scope !== scope);
    const removed = this.runs.length - remaining.length;
    this.runs.splice(0, this.runs.length, ...remaining);
    return removed;
  }

  async list(): Promise<RunLogPage> {
    return { items: this.runs };
  }
}
