// Checks the MCP routes that index.ts really mounts. The other limit tests
// build their own routes, so they would not notice a guard missing here.
//
// index.ts cannot be imported in-process: db.ts probes the database while
// loading and exits. This runs it in a subprocess whose import map replaces
// only db.ts and embedding_startup.ts, and calls the handler it passes to
// Deno.serve. No port is opened.

import { assertEquals } from "@std/assert";
import { fromFileUrl, toFileUrl } from "@std/path";
import { runDenoSubprocess, withEnv } from "./api_test_support.ts";
import { MAX_MCP_BATCH_MESSAGES } from "./request_body_limit.ts";

const KEY = "k".repeat(64);
const LIMIT = MAX_MCP_BATCH_MESSAGES;
const OVER_1_MIB = 30_000; // this many pings exceed the byte limit too
// The child inherits these; withEnv clears every other server setting.
const SERVER_ENV = {
  DB_PASSWORD: "x",
  MCP_ACCESS_KEY: KEY,
  METADATA_FALLBACK_POLICY: "off",
  OBS_AUTH_EVENTS_ENABLED: "false",
};
const serverFile = (name: string) => new URL(name, import.meta.url).href;

const DRIVER = `
let handler;
Deno.serve = (_options, serve) => {
  handler = serve;
  return { finished: new Promise(() => {}), shutdown: async () => {} };
};
await import(${JSON.stringify(serverFile("index.ts"))});
const results = [];
for (const path of ["/mcp", "/"]) {
  for (const key of ["${KEY}", "wrong"]) {
    for (const count of [${LIMIT}, ${LIMIT + 1}, ${OVER_1_MIB}]) {
      const batch = Array.from({ length: count }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" }));
      const response = await handler(new Request("http://localhost" + path, {
        method: "POST",
        headers: { "x-brain-key": key, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(batch),
      }));
      const text = await response.text();
      const detail = response.status === 200
        ? text.match(/^data: /gm).length
        : response.status === 400 ? JSON.parse(text).error.code : null;
      results.push([path, key === "wrong" ? "bad key" : "good key", count, response.status, detail]);
    }
  }
}
console.log("RESULTS " + JSON.stringify(results));
Deno.exit(0);
`;

Deno.test(
  "index.ts limits MCP batches on both mounts, after authentication and the byte limit",
  withEnv([], SERVER_ENV, async () => {
    const dir = await Deno.makeTempDir();
    try {
      const stub = async (name: string, source: string) => {
        await Deno.writeTextFile(`${dir}/${name}`, source);
        return toFileUrl(`${dir}/${name}`).href;
      };
      const { imports } = JSON.parse(
        await Deno.readTextFile(new URL("deno.json", import.meta.url)),
      ) as { imports: Record<string, string> };
      for (const [name, target] of Object.entries(imports)) {
        if (target.startsWith("./")) imports[name] = serverFile(target);
      }
      imports[serverFile("db.ts")] = await stub(
        "db.ts",
        `export const pool = { connect() { throw new Error("no database"); } };`,
      );
      imports[serverFile("embedding_startup.ts")] = await stub(
        "embedding_startup.ts",
        `export const verifyEmbeddingStartup = async () => {};`,
      );
      await stub("deno.json", JSON.stringify({ imports }));
      await stub("driver.js", DRIVER);

      const { code, stdout, stderr } = await runDenoSubprocess({
        args: [
          "run",
          `--config=${dir}/deno.json`,
          `--lock=${fromFileUrl(serverFile("deno.lock"))}`,
          "--frozen",
          "--allow-env",
          "--allow-read",
          `${dir}/driver.js`,
        ],
        timeoutMs: 20_000,
      });

      assertEquals(code, 0, stdout + stderr);
      const line = stdout.split("\n").find((l) => l.startsWith("RESULTS "));
      assertEquals(
        JSON.parse(line!.slice("RESULTS ".length)),
        ["/mcp", "/"].flatMap((path) => [
          [path, "good key", LIMIT, 200, LIMIT],
          [path, "good key", LIMIT + 1, 400, -32600],
          [path, "good key", OVER_1_MIB, 413, null],
          [path, "bad key", LIMIT, 401, null],
          [path, "bad key", LIMIT + 1, 401, null],
          [path, "bad key", OVER_1_MIB, 401, null],
        ]),
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }),
);
