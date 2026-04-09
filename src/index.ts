import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import { API_SPECS, fetchSpec, type ApiSpec } from "./specs";

interface Env {
  LOADER: WorkerLoader;
  HIRO_API_KEY?: string;
}

function buildRequestFn(specs: ApiSpec[], hiroApiKey?: string) {
  const specsByName = new Map(specs.map((s) => [s.name, s]));

  return async (opts: {
    api: string;
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    contentType?: string;
  }) => {
    const spec = specsByName.get(opts.api);
    if (!spec)
      throw new Error(`Unknown API: ${opts.api}. Available: ${[...specsByName.keys()].join(", ")}`);

    const url = new URL(`${spec.baseUrl}${opts.path}`);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = {};
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    else if (opts.body) headers["Content-Type"] = "application/json";
    if (hiroApiKey && spec.baseUrl.includes("hiro.so")) {
      headers["x-api-key"] = hiroApiKey;
    }

    const res = await fetch(url.toString(), {
      method: opts.method,
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    return res.json();
  };
}

function resolveRefs(
  obj: unknown,
  root: Record<string, unknown>,
  seen = new Set<string>(),
): unknown {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map((item) => resolveRefs(item, root, seen));

  const record = obj as Record<string, unknown>;
  if ("$ref" in record && typeof record.$ref === "string") {
    const ref = record.$ref;
    if (seen.has(ref)) return { $circular: ref };
    if (!ref.startsWith("#/")) return record;
    seen.add(ref);
    const parts = ref
      .slice(2)
      .split("/")
      .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
    let resolved: unknown = root;
    for (const part of parts) resolved = (resolved as Record<string, unknown>)?.[part];
    const result = resolveRefs(resolved, root, seen);
    seen.delete(ref);
    return result;
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) result[key] = resolveRefs(value, root, seen);
  return result;
}

const CHARS_PER_TOKEN = 4;
const MAX_TOKENS = 6_000;
const MAX_CHARS = MAX_TOKENS * CHARS_PER_TOKEN;

function truncateResponse(content: unknown): string {
  const text =
    typeof content === "string" ? content : (JSON.stringify(content, null, 2) ?? "undefined");
  if (text.length <= MAX_CHARS) return text;
  return `${text.slice(0, MAX_CHARS)}\n\n--- TRUNCATED ---\nResponse was ~${Math.ceil(text.length / CHARS_PER_TOKEN).toLocaleString()} tokens (limit: ${MAX_TOKENS.toLocaleString()}). Use more specific queries to reduce response size.`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SPEC_TYPES = `
// You have access to multiple OpenAPI specs via codemode.spec(apiName).
// Available APIs: "stacks-core", "stacks-blockchain-api", "slotwatch"
//
// Each spec is a resolved OpenAPI 3.x object (all $refs inlined).

interface OperationObject {
  summary?: string;
  description?: string;
  operationId?: string;
  tags?: string[];
  parameters?: Array<{
    name: string;
    in: "query" | "header" | "path" | "cookie";
    required?: boolean;
    schema?: unknown;
    description?: string;
  }>;
  requestBody?: {
    required?: boolean;
    description?: string;
    content?: Record<string, { schema?: unknown }>;
  };
  responses?: Record<string, {
    description?: string;
    content?: Record<string, { schema?: unknown }>;
  }>;
}

interface PathItem {
  get?: OperationObject;
  post?: OperationObject;
  put?: OperationObject;
  patch?: OperationObject;
  delete?: OperationObject;
}

interface OpenApiSpec {
  openapi: string;
  info: { title: string; version: string; description?: string };
  paths: Record<string, PathItem>;
  servers?: Array<{ url: string; description?: string }>;
  tags?: Array<{ name: string; description?: string }>;
}

declare const codemode: {
  spec(apiName: string): Promise<OpenApiSpec>;
  listApis(): Promise<string[]>;
};
`;

const REQUEST_TYPES = `
// Execute API requests. Use the api parameter to target the right service.
// Available APIs: "stacks-core", "stacks-blockchain-api", "slotwatch"

interface RequestOptions {
  api: string;  // which API to call
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  contentType?: string;
}

declare const codemode: {
  request(options: RequestOptions): Promise<unknown>;
};
`;

async function createServer(env: Env): Promise<McpServer> {
  const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

  const rawSpecs = await Promise.all(
    API_SPECS.map(async (s) => ({
      name: s.name,
      raw: await fetchSpec(s.specUrl),
    })),
  );

  const resolvedSpecs = new Map<string, unknown>();
  for (const { name, raw } of rawSpecs) {
    resolvedSpecs.set(name, resolveRefs(raw, raw));
  }

  const requestFn = buildRequestFn(API_SPECS, env.HIRO_API_KEY);

  const server = new McpServer({
    name: "stacks-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "search",
    {
      description: `Search OpenAPI specs for the Stacks blockchain ecosystem. All $refs are pre-resolved inline.

Types:
${SPEC_TYPES}

Your code must be an async arrow function that returns the result.

Examples:

// List available APIs
async () => {
  return await codemode.listApis();
}

// List all paths in the stacks core API
async () => {
  const spec = await codemode.spec("stacks-core");
  return Object.keys(spec.paths);
}

// Find endpoints by keyword across all APIs
async () => {
  const apis = await codemode.listApis();
  const results = [];
  for (const api of apis) {
    const spec = await codemode.spec(api);
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (op.summary?.toLowerCase().includes('block')) {
          results.push({ api, method: method.toUpperCase(), path, summary: op.summary });
        }
      }
    }
  }
  return results;
}`,
      inputSchema: {
        code: z.string().describe("JavaScript async arrow function to search the specs"),
      },
    },
    async ({ code }) => {
      try {
        const result = await executor.execute(code, [
          {
            name: "codemode",
            fns: {
              spec: async (...args: unknown[]) => {
                const apiName = args[0] as string;
                const spec = resolvedSpecs.get(apiName);
                if (!spec)
                  throw new Error(
                    `Unknown API: ${apiName}. Available: ${[...resolvedSpecs.keys()].join(", ")}`,
                  );
                return spec;
              },
              listApis: async () => [...resolvedSpecs.keys()],
            },
          },
        ]);
        if (result.error)
          return {
            content: [{ type: "text" as const, text: `Error: ${result.error}` }],
            isError: true,
          };
        return {
          content: [{ type: "text" as const, text: truncateResponse(result.result) }],
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${formatError(error)}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "execute",
    {
      description: `Execute API calls against Stacks blockchain services. First use 'search' to find the right endpoints.

Available in your code:
${REQUEST_TYPES}

Your code must be an async arrow function that returns the result.

Example:
async () => {
  return await codemode.request({ api: "stacks-core", method: "GET", path: "/v2/info" });
}`,
      inputSchema: {
        code: z.string().describe("JavaScript async arrow function to execute"),
      },
    },
    async ({ code }) => {
      try {
        const result = await executor.execute(code, [
          {
            name: "codemode",
            fns: {
              request: async (...args: unknown[]) =>
                requestFn(args[0] as Parameters<typeof requestFn>[0]),
            },
          },
        ]);
        if (result.error)
          return {
            content: [{ type: "text" as const, text: `Error: ${result.error}` }],
            isError: true,
          };
        return {
          content: [{ type: "text" as const, text: truncateResponse(result.result) }],
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${formatError(error)}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const server = await createServer(env);
    return createMcpHandler(server)(request, env, ctx);
  },
};
