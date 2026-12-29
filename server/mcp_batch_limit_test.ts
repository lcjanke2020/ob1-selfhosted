// Regression coverage for the message-count ceiling on one JSON-RPC batch.
// The pinned transport's work grows with the square of the batch length, so
// the byte ceiling alone lets one request hold the event loop for seconds.
// These tests use the exact middleware mounted by index.ts in front of the
// real transport; only auth and the tool registrations are left out.
// mcp_routes_test.ts checks that index.ts really mounts it on both paths.

import { StreamableHTTPTransport } from "@hono/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { type Context, Hono } from "hono";
import {
  MAX_MCP_BATCH_MESSAGES,
  MAX_REQUEST_BODY_BYTES,
  mcpBatchLimit,
  mcpRequestBodyLimit,
} from "./request_body_limit.ts";

const MCP_PATHS = ["/mcp", "/"] as const;

function makeApp() {
  const app = new Hono();
  let transportCalls = 0;

  const transport = async (c: Context) => {
    transportCalls++;
    const transport = new StreamableHTTPTransport();
    const server = new McpServer({ name: "batch-limit-test", version: "0" });
    await server.connect(transport);
    return transport.handleRequest(c);
  };

  app.all("/mcp", mcpRequestBodyLimit, mcpBatchLimit, transport);
  app.all("/", mcpRequestBodyLimit, mcpBatchLimit, transport);

  return {
    transportCalls: () => transportCalls,
    post: (path: string, body: BodyInit, headers = {}) =>
      app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body,
      }),
  };
}

const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
const pings = (count: number) =>
  Array.from({ length: count }, (_, i) => ping(i));

function responseIds(sse: string): number[] {
  return sse.split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)).id);
}

Deno.test("MCP batch limit refuses an over-limit batch before the transport", async (t) => {
  const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
  const over = MAX_MCP_BATCH_MESSAGES + 1;
  const cases: Record<string, string> = {
    "requests": JSON.stringify(pings(over)),
    "notifications": JSON.stringify(Array(over).fill(notification)),
    "leading whitespace": " \r\n\t" + JSON.stringify(pings(over)),
    "invalid messages": JSON.stringify(Array(over).fill(0)),
  };
  for (const path of MCP_PATHS) {
    for (const [name, body] of Object.entries(cases)) {
      await t.step(`${path} ${name}`, async () => {
        const fixture = makeApp();
        const response = await fixture.post(path, body);

        assertEquals(response.status, 400);
        const { jsonrpc, id, error } = await response.json();
        assertEquals({ jsonrpc, id, code: error.code }, {
          jsonrpc: "2.0",
          id: null,
          code: -32600,
        });
        assertStringIncludes(error.message, `${MAX_MCP_BATCH_MESSAGES}`);
        assertEquals(fixture.transportCalls(), 0);
      });
    }
  }
});

Deno.test("MCP batch limit answers every message at the limit", async (t) => {
  for (const path of MCP_PATHS) {
    await t.step(path, async () => {
      const fixture = makeApp();
      const batch = pings(MAX_MCP_BATCH_MESSAGES);
      const response = await fixture.post(path, JSON.stringify(batch));

      assertEquals(response.status, 200);
      assertEquals(
        responseIds(await response.text()).sort((a, b) => a - b),
        batch.map(({ id }) => id),
      );
    });
  }
});

Deno.test("MCP batch limit leaves single messages to the transport", async (t) => {
  for (const path of MCP_PATHS) {
    await t.step(`${path} valid`, async () => {
      const response = await makeApp().post(path, JSON.stringify(ping(7)));
      assertEquals(response.status, 200);
      assertEquals(responseIds(await response.text()), [7]);
    });
    // A long array inside one message is an argument, not a batch.
    await t.step(`${path} array in params`, async () => {
      const message = {
        ...ping(8),
        params: { _meta: { items: pings(MAX_MCP_BATCH_MESSAGES + 1) } },
      };
      const response = await makeApp().post(path, JSON.stringify(message));
      assertEquals(response.status, 200);
      assertEquals(responseIds(await response.text()), [8]);
    });
    await t.step(`${path} malformed`, async () => {
      const fixture = makeApp();
      const response = await fixture.post(path, "[{");
      assertEquals(response.status, 400);
      assertEquals((await response.json()).error.code, -32700);
      assertEquals(fixture.transportCalls(), 1);
    });
  }
});

Deno.test("MCP batch limit leaves an interrupted upload to the transport", async (t) => {
  for (const path of MCP_PATHS) {
    await t.step(path, async () => {
      const fixture = makeApp();
      const body = new ReadableStream({
        start: (controller) => controller.error(new Error("interrupted")),
      });
      // With a declared length the byte limit does not read the body, so the
      // batch limit is the first reader.
      const response = await fixture.post(path, body, {
        "content-length": "42",
      });
      assertEquals(response.status, 400);
      assertEquals((await response.json()).error.code, -32700);
      assertEquals(fixture.transportCalls(), 1);
    });
  }
});

Deno.test("MCP batch limit keeps the byte limit's 413", async (t) => {
  for (const path of MCP_PATHS) {
    await t.step(path, async () => {
      const fixture = makeApp();
      const body = new Blob(["[" + " ".repeat(MAX_REQUEST_BODY_BYTES) + "]"]);
      const response = await fixture.post(path, body.stream());
      assertEquals(response.status, 413);
      await response.body?.cancel();
      assertEquals(fixture.transportCalls(), 0);
    });
  }
});
