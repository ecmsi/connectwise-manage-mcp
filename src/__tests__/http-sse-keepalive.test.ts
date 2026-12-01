/**
 * MCP_SSE_KEEPALIVE_SECONDS: a tool call that outlives a reverse proxy's idle
 * timeout (Cloudflare drops a response after 100 s without a byte) must keep
 * bytes flowing. With a keepalive, POST /mcp answers text/event-stream and an
 * SSE comment line is written every interval while the tool runs. 0 keeps the
 * pre-2.4.0 answer: one JSON body when the call ends.
 *
 * Mirrors the harness in http-bearer-auth.test.ts; the ConnectWise client is
 * replaced so cw_test_connection can be made slow without a network.
 */
import { request as httpRequest } from "node:http";
import type { Server as HttpServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

const slow = vi.hoisted(() => ({ ms: 0 }));

vi.mock("../api-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api-client.js")>();
  return {
    ...actual,
    CwManageClient: class extends actual.CwManageClient {
      override async get<T = unknown>(): Promise<T> {
        await new Promise((resolve) => setTimeout(resolve, slow.ms));
        return { version: "v2025.1", isCloud: true } as T;
      }
    },
  };
});

import { startHttpTransport } from "../index.js";

const TOKEN = "f3a9c17e4b2d8f6a0c5e1d9b7a3f2e8c4d6b0a1f9e8d7c6b5a4f3e2d1c0b9a8f";

const ENV_KEYS = [
  "MCP_SSE_KEEPALIVE_SECONDS",
  "MCP_S2S_SECRET",
  "MCP_BEARER_TOKEN",
  "MCP_ALLOW_INSECURE_DEV",
  "MCP_HTTP_PORT",
  "MCP_HTTP_HOST",
  "MCP_TRUST_PROXY",
  "MCP_RATE_LIMIT_PER_MINUTE",
  "AUTH_MODE",
  "MCP_TRANSPORT",
  "MCP_OAUTH_ENABLED",
  "CW_WRITE_MODE",
  "CW_MANAGE_COMPANY_ID",
  "CW_MANAGE_PUBLIC_KEY",
  "CW_MANAGE_PRIVATE_KEY",
  "CW_MANAGE_CLIENT_ID",
  "CW_MANAGE_URL",
] as const;

const savedEnv = new Map<string, string | undefined>();
for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);

const servers: HttpServer[] = [];

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function useBearerEnv(keepaliveSeconds?: string): void {
  delete process.env.MCP_S2S_SECRET;
  delete process.env.MCP_ALLOW_INSECURE_DEV;
  delete process.env.MCP_OAUTH_ENABLED;
  delete process.env.MCP_TRUST_PROXY;
  delete process.env.MCP_RATE_LIMIT_PER_MINUTE;
  if (keepaliveSeconds === undefined) delete process.env.MCP_SSE_KEEPALIVE_SECONDS;
  else process.env.MCP_SSE_KEEPALIVE_SECONDS = keepaliveSeconds;
  process.env.MCP_BEARER_TOKEN = TOKEN;
  process.env.MCP_HTTP_HOST = "127.0.0.1";
  process.env.MCP_HTTP_PORT = "0";
  process.env.AUTH_MODE = "env";
  process.env.CW_WRITE_MODE = "read-only";
  process.env.CW_MANAGE_COMPANY_ID = "env-company";
  process.env.CW_MANAGE_PUBLIC_KEY = "env-public";
  process.env.CW_MANAGE_PRIVATE_KEY = "env-private";
  process.env.CW_MANAGE_CLIENT_ID = "env-client";
  process.env.CW_MANAGE_URL = "https://env.example.invalid";
}

function captureStderr(): { lines: () => string[]; text: () => string } {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  });
  return { lines: () => [...lines], text: () => lines.join("\n") };
}

function installExitSpy() {
  return vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code ?? ""}`);
  }) as typeof process.exit);
}

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  /** Wall-clock offset of each received chunk, in ms since the request was sent. */
  chunkTimes: number[];
}

function sendHttp(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const chunkTimes: number[] = [];
    const req = httpRequest(
      { hostname: "127.0.0.1", port: options.port, method: options.method, path: options.path, headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          chunkTimes.push(Date.now() - started);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
            chunkTimes,
          });
        });
      },
    );
    req.setTimeout(8000, () => req.destroy(new Error(`timeout ${options.method} ${options.path}`)));
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function mcpHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${TOKEN}`,
    ...extra,
  };
}

const toolsListBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const testConnectionBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "cw_test_connection", arguments: {} },
});

async function listen(): Promise<number> {
  const server = await startHttpTransport();
  servers.push(server);
  const info = server.address();
  if (!info || typeof info === "string") throw new Error("expected a TCP listen address");
  return info.port;
}

/** The JSON-RPC messages carried by an SSE body's data lines. */
function sseMessages(body: string): Array<{ id?: number; result?: unknown; error?: unknown }> {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice("data:".length).trim()));
}

afterEach(async () => {
  vi.restoreAllMocks();
  slow.ms = 0;
  for (const server of servers.splice(0)) {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  }
  restoreEnv();
});

describe("MCP_SSE_KEEPALIVE_SECONDS", () => {
  it("writes a keepalive comment before the result of a slow tool when the interval is 1 s", async () => {
    useBearerEnv("1");
    slow.ms = 2300;
    const logs = captureStderr();
    const port = await listen();
    expect(logs.text()).toContain("SSE keepalive: every 1 s");

    const res = await sendHttp({ port, method: "POST", path: "/mcp", headers: mcpHeaders(), body: testConnectionBody });
    expect(res.status).toBe(200);
    expect(String(res.headers["content-type"])).toMatch(/^text\/event-stream/);

    // The comment lines came first, as separate chunks, well before the tool
    // finished: that is what keeps a proxy's idle timer from firing.
    const keepaliveAt = res.body.indexOf(": keepalive\n\n");
    const resultAt = res.body.indexOf('"result"');
    expect(keepaliveAt).toBeGreaterThanOrEqual(0);
    expect(resultAt).toBeGreaterThan(keepaliveAt);
    expect(res.body.match(/^: keepalive$/gm)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(res.chunkTimes.length).toBeGreaterThanOrEqual(2);
    expect(res.chunkTimes[0]).toBeLessThan(slow.ms);

    // The response itself is intact and the stream ended after it.
    const messages = sseMessages(res.body);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.id).toBe(2);
    expect(JSON.stringify(messages[0]?.result)).toContain("v2025.1");

    // Audit lines on stderr are still one JSON object per line, untouched by
    // the keepalive frames.
    const audit = logs.lines().filter((line) => line.startsWith("{"));
    expect(audit.some((line) => line.includes('"event":"tool_call"'))).toBe(true);
    for (const line of audit) expect(() => JSON.parse(line)).not.toThrow();
    expect(logs.text()).not.toContain(": keepalive");
  });

  it("0 answers one JSON body as before, with no keepalive", async () => {
    useBearerEnv("0");
    slow.ms = 1200;
    const logs = captureStderr();
    const port = await listen();
    expect(logs.text()).toContain("SSE keepalive: off (JSON responses)");

    const res = await sendHttp({ port, method: "POST", path: "/mcp", headers: mcpHeaders(), body: testConnectionBody });
    expect(res.status).toBe(200);
    expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
    expect(res.body).not.toContain("keepalive");
    const payload = JSON.parse(res.body) as { id?: number; result?: unknown };
    expect(payload.id).toBe(2);
    expect(JSON.stringify(payload.result)).toContain("v2025.1");
  });

  it("is on by default, and non-SSE answers stay JSON", async () => {
    useBearerEnv();
    const logs = captureStderr();
    const port = await listen();
    expect(logs.text()).toContain("SSE keepalive: every 25 s");

    const list = await sendHttp({ port, method: "POST", path: "/mcp", headers: mcpHeaders(), body: toolsListBody });
    expect(list.status).toBe(200);
    expect(String(list.headers["content-type"])).toMatch(/^text\/event-stream/);
    const [reply] = sseMessages(list.body);
    expect(JSON.stringify(reply?.result)).toContain("cw_search_tickets");

    const health = await sendHttp({ port, method: "GET", path: "/health" });
    expect(String(health.headers["content-type"])).toMatch(/^application\/json/);
    expect(JSON.parse(health.body)).toEqual({ status: "ok" });

    const unauthenticated = await sendHttp({
      port,
      method: "POST",
      path: "/mcp",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: toolsListBody,
    });
    expect(unauthenticated.status).toBe(401);
    expect(String(unauthenticated.headers["content-type"])).toMatch(/^application\/json/);
    expect(unauthenticated.body).not.toContain("keepalive");
  });

  it("refuses a bad value before listening", async () => {
    useBearerEnv("soon");
    const logs = captureStderr();
    installExitSpy();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(logs.text()).toContain("MCP_SSE_KEEPALIVE_SECONDS must be a non-negative integer");

    useBearerEnv("-5");
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
  });
});
