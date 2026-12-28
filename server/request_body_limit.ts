// Shared application-layer request-body ceiling. Caddy independently applies
// an edge cap to public Funnel traffic, but direct tailnet/in-qube/loopback
// callers need the server itself to enforce a bound before JSON parsing.

import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

// Authentication stays outside this middleware in index.ts. That preserves the
// bounded, id-correlating auth-failure reader while ensuring authenticated MCP
// requests cannot reach @hono/mcp's ctx.req.json() without a hard memory bound.
export const mcpRequestBodyLimit = bodyLimit({
  maxSize: MAX_REQUEST_BODY_BYTES,
});

// Official MCP clients send one message per request, and protocol revision
// 2025-06-18 removed batching. Older revisions allow it, so a short batch
// still works.
export const MAX_MCP_BATCH_MESSAGES = 20;

// The byte limit alone does not bound the transport's work: @hono/mcp scans
// every request id in the batch for each response it sends, so thousands of
// tiny messages can hold the event loop for seconds. Mount this after
// mcpRequestBodyLimit. Hono caches the body text, so the transport can still
// read it, and it keeps reporting malformed JSON itself.
export const mcpBatchLimit: MiddlewareHandler = async (c, next) => {
  if (c.req.method === "POST") {
    // The transport reports a failed read: it gets the same cached rejection.
    const count = batchLength(await c.req.text().catch(() => ""));
    if (count > MAX_MCP_BATCH_MESSAGES) {
      return c.json({
        jsonrpc: "2.0",
        error: {
          code: -32600,
          message:
            `Invalid Request: batch has ${count} messages; the limit is ${MAX_MCP_BATCH_MESSAGES}`,
        },
        id: null,
      }, 400);
    }
  }
  await next();
};

function batchLength(body: string): number {
  // Skip the extra parse for the usual single message.
  if (!body.trimStart().startsWith("[")) return 0;
  try {
    return JSON.parse(body).length;
  } catch {
    return 0;
  }
}
