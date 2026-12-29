// Tests for the shared orchestration layer (services.ts) used by
// both the MCP tools and the REST gateway. Hermetic: FakePool scripts the SQL
// surface (api_test_support.ts), injected deps replace the Ollama embed +
// metadata extractor, and env is snapshot/restored around a dynamic import
// (services.ts transitively imports config.ts, which validates env at module
// load — same pattern as auth_brainkey_test.ts).

import { assertEquals, assertRejects } from "@std/assert";
import {
  asPool,
  FAKE_VECTOR,
  FakePool,
  makeDeps,
  makeEmbedDownDeps,
  withEnv,
} from "./api_test_support.ts";
import { MAX_CONTENT_BYTES, MAX_SEARCH_QUERY_BYTES } from "./schemas.ts";
import { EmbeddingContextError } from "./embedding_index.ts";
import {
  computeContentHash,
  MAX_SESSION_ARTIFACTS,
  parseSessionToml,
} from "./session_toml.ts";

const TEST_ENV = {
  DB_PASSWORD: "test-password",
  MCP_ACCESS_KEY: "k".repeat(64),
  METADATA_FALLBACK_POLICY: "off",
};

const AUTH = { door: "tailnet" as const, sub: null, tokenLabel: null };

function persistedSession(status: string, sessionId: string | null = null) {
  return {
    id: 7n,
    session_id: sessionId,
    status,
    workspace_id: "default",
    project_id: null,
    visibility: "workspace",
  };
}

function sessionSearchRow(id: number, score = 0.9) {
  return {
    id: BigInt(id),
    session_id: null,
    title: `session-${id}`,
    status: "active",
    last_update: null,
    score: String(score),
    workspace_id: "default",
    project_id: null,
    visibility: "workspace",
  };
}

await withEnv([], TEST_ENV, async () => {
  const {
    captureSessionFromToml,
    captureThoughtWithMetadata,
    fetchThoughtInScope,
    listSessionsInScope,
    listThoughtsInScope,
    NotFoundError,
    searchSessionsByQuery,
    searchThoughtsByQuery,
    updateSessionStatusInScope,
    UpstreamError,
    ValidationError,
  } = await import("./services.ts");

  function registerServiceTests(): void {
    // ─── captureThoughtWithMetadata ───────────────────────────────────
    Deno.test(
      "thought capture: persists versioned caller assertions beside verified transport stamps",
      async () => {
        let captured: unknown[] = [];
        const pool = new FakePool((sql, params) => {
          if (sql.includes("INSERT INTO thoughts")) {
            captured = params;
            return {
              rows: [{
                id: "uuid-1",
                metadata: JSON.parse(params[2] as string),
              }],
            };
          }
          return undefined;
        });
        const deps = makeDeps();
        const out = await captureThoughtWithMetadata(
          asPool(pool),
          {
            content: "rest smoke",
            provenance: {
              author: "release engineer",
              agent: "codex/gpt",
              repo: "example/open-brain",
              branch: "feature/provenance",
            },
            auth: AUTH,
            via: "rest",
          },
          deps,
        );
        assertEquals(out.id, "uuid-1");
        assertEquals(out.metadata.source, "rest");
        assertEquals(out.metadata.door, "tailnet");
        assertEquals(out.metadata.sub, null);
        assertEquals(out.metadata.token_label, null);
        assertEquals(out.metadata.type, "observation");
        assertEquals(out.metadata.metadata_extraction, {
          schema_version: 1,
          endpoint: "primary",
          model: "test-local-model",
        });
        assertEquals(out.metadata.provenance, {
          schema_version: 1,
          caller_asserted: {
            author: "release engineer",
            agent: "codex/gpt",
            repo: "example/open-brain",
            branch: "feature/provenance",
          },
        });
        assertEquals(deps.embedCalls, ["rest smoke"]);
        assertEquals(deps.extractCalls, ["rest smoke"]);
        // Persisted row got the same stamped metadata ($3) and the vector ($2).
        const persisted = JSON.parse(captured[2] as string);
        assertEquals(persisted.source, "rest");
        assertEquals(persisted.provenance, out.metadata.provenance);
        assertEquals(captured[1], `[${FAKE_VECTOR.join(",")}]`);
      },
    );

    Deno.test(
      "thought capture: via 'mcp' persists source and server-owned classifier stamps",
      async () => {
        const pool = new FakePool((sql, params) =>
          sql.includes("INSERT INTO thoughts")
            ? {
              rows: [{
                id: "uuid-2",
                metadata: JSON.parse(params[2] as string),
              }],
            }
            : undefined
        );
        const out = await captureThoughtWithMetadata(
          asPool(pool),
          {
            content: "x",
            auth: {
              door: "funnel",
              sub: "auth0|abc",
              tokenLabel: null,
            },
            via: "mcp",
          },
          makeDeps(),
        );
        assertEquals(out.metadata.source, "mcp");
        assertEquals(out.metadata.door, "funnel");
        assertEquals(out.metadata.sub, "auth0|abc");
        assertEquals(out.metadata.token_label, null);
        assertEquals(out.metadata.provenance, undefined);
        assertEquals(out.metadata.metadata_extraction, {
          schema_version: 1,
          endpoint: "primary",
          model: "test-local-model",
        });
      },
    );

    Deno.test(
      "thought capture: service auth persists machine label and verified subject",
      async () => {
        const pool = new FakePool((sql, params) =>
          sql.includes("INSERT INTO thoughts")
            ? {
              rows: [{
                id: "uuid-service",
                metadata: JSON.parse(params[2] as string),
              }],
            }
            : undefined
        );
        const out = await captureThoughtWithMetadata(
          asPool(pool),
          {
            content: "automated capture",
            provenance: { agent: "nightly-indexer" },
            auth: {
              door: "service",
              sub: "nightly-indexer-client@clients",
              tokenLabel: null,
            },
            via: "mcp",
          },
          makeDeps(),
        );
        assertEquals(out.metadata.source, "mcp");
        assertEquals(out.metadata.door, "service");
        assertEquals(out.metadata.sub, "nightly-indexer-client@clients");
        assertEquals(out.metadata.token_label, null);
        assertEquals(out.metadata.provenance, {
          schema_version: 1,
          caller_asserted: { agent: "nightly-indexer" },
        });
      },
    );

    Deno.test(
      "thought capture: native token label is server-owned attribution",
      async () => {
        const pool = new FakePool((sql, params) =>
          sql.includes("INSERT INTO thoughts")
            ? {
              rows: [{
                id: "uuid-native-token",
                metadata: JSON.parse(params[2] as string),
              }],
            }
            : undefined
        );
        const out = await captureThoughtWithMetadata(
          asPool(pool),
          {
            content: "automated private capture",
            auth: {
              door: "tailnet",
              sub: "native:nightly",
              tokenLabel: "nightly agent",
            },
            via: "mcp",
          },
          makeDeps(),
        );
        assertEquals(out.metadata.door, "tailnet");
        assertEquals(out.metadata.sub, "native:nightly");
        assertEquals(out.metadata.token_label, "nightly agent");
      },
    );

    Deno.test(
      "thought capture: reserved metadata keys cannot be forged by an extractor",
      async () => {
        let eventInsert: unknown[] = [];
        const pool = new FakePool((sql, params) => {
          if (sql.includes("INSERT INTO metadata_degradation_events")) {
            eventInsert = params;
            return { rows: [] };
          }
          return sql.includes("INSERT INTO thoughts")
            ? {
              rows: [{
                id: "uuid-3",
                metadata: JSON.parse(params[2] as string),
              }],
            }
            : undefined;
        });
        const deps = makeDeps({
          extractMetadata: () =>
            Promise.resolve({
              metadata: {
                type: "observation",
                source: "forged-source",
                door: "forged-door",
                sub: "forged-sub",
                token_label: "forged-token-label",
                provenance: { forged: true },
                metadata_extraction: { endpoint: "forged-endpoint" },
              },
              classifier: {
                schema_version: 1,
                endpoint: "fallback",
                model: "server-owned-model",
              },
              degradation_events: [{
                event_type: "fallback_used",
                endpoint_role: "fallback",
                failure_reason: null,
                http_status: null,
                endpoint_model: "server-owned-model",
                endpoint_base_url: "https://fallback.example/v1",
              }],
            }),
        });
        const out = await captureThoughtWithMetadata(
          asPool(pool),
          {
            content: "x",
            provenance: { author: "caller claim" },
            auth: {
              door: "funnel",
              sub: "verified-sub",
              tokenLabel: null,
            },
            via: "mcp",
          },
          deps,
        );
        assertEquals(out.metadata.source, "mcp");
        assertEquals(out.metadata.door, "funnel");
        assertEquals(out.metadata.sub, "verified-sub");
        assertEquals(out.metadata.token_label, null);
        assertEquals(out.metadata.provenance, {
          schema_version: 1,
          caller_asserted: { author: "caller claim" },
        });
        assertEquals(out.metadata.metadata_extraction, {
          schema_version: 1,
          endpoint: "fallback",
          model: "server-owned-model",
        });
        assertEquals(eventInsert[0], "uuid-3");
        assertEquals(
          typeof eventInsert[1] === "string" &&
            /^[0-9a-f-]{36}$/.test(eventInsert[1] as string),
          true,
        );
        assertEquals(JSON.parse(eventInsert[2] as string), [{
          event_type: "fallback_used",
          endpoint_role: "fallback",
          failure_reason: null,
          http_status: null,
          endpoint_model: "server-owned-model",
          endpoint_base_url: "https://fallback.example/v1",
        }]);
      },
    );

    Deno.test(
      "thought capture: audit insert failure rolls back the thought upsert",
      async () => {
        let rolledBack = false;
        const pool = new FakePool((sql, params) => {
          if (sql.trim() === "ROLLBACK") rolledBack = true;
          if (sql.includes("INSERT INTO metadata_degradation_events")) {
            throw new Error("simulated audit insert failure");
          }
          return sql.includes("INSERT INTO thoughts")
            ? {
              rows: [{
                id: "uuid-atomic",
                metadata: JSON.parse(params[2] as string),
              }],
            }
            : undefined;
        });
        const deps = makeDeps({
          extractMetadata: () =>
            Promise.resolve({
              metadata: { type: "observation" },
              classifier: { schema_version: 1, endpoint: "stub" },
              degradation_events: [{
                event_type: "stub_used",
                endpoint_role: null,
                failure_reason: null,
                http_status: null,
                endpoint_model: null,
                endpoint_base_url: null,
              }],
            }),
        });

        await assertRejects(
          () =>
            captureThoughtWithMetadata(
              asPool(pool),
              { content: "atomic fixture", auth: AUTH, via: "rest" },
              deps,
            ),
          Error,
          "simulated audit insert failure",
        );
        assertEquals(rolledBack, true);
        assertEquals(
          pool.clients.at(-1)?.queryArrayCalls.some((call) =>
            call.sql === "COMMIT"
          ),
          false,
        );
      },
    );

    Deno.test(
      "thought capture: direct service callers cannot persist empty provenance",
      async () => {
        const pool = new FakePool(() => {
          throw new Error("database must not be reached");
        });
        for (const provenance of [{}, { author: undefined }]) {
          const deps = makeDeps();
          await assertRejects(
            () =>
              captureThoughtWithMetadata(
                asPool(pool),
                { content: "x", provenance, auth: AUTH, via: "rest" },
                deps,
              ),
            ValidationError,
            "provenance must include at least one",
          );
          assertEquals(deps.embedCalls, []);
          assertEquals(deps.extractCalls, []);
        }
      },
    );

    Deno.test(
      "thought capture: direct callers enforce content and scope before upstream work",
      async () => {
        for (
          const content of [
            "a".repeat(MAX_CONTENT_BYTES + 1),
            "é".repeat(MAX_CONTENT_BYTES / 2 + 1),
          ]
        ) {
          const pool = new FakePool(() => {
            throw new Error("database must not be reached");
          });
          const deps = makeDeps();
          await assertRejects(
            () =>
              captureThoughtWithMetadata(
                asPool(pool),
                { content, auth: AUTH, via: "rest" },
                deps,
              ),
            ValidationError,
            `content must be at most ${MAX_CONTENT_BYTES} UTF-8 bytes`,
          );
          assertEquals(deps.embedCalls, []);
          assertEquals(deps.extractCalls, []);
          assertEquals(pool.connectCalls, 0);
        }

        const pool = new FakePool(() => {
          throw new Error("database must not be reached");
        });
        const deps = makeDeps();
        await assertRejects(
          () =>
            captureThoughtWithMetadata(
              asPool(pool),
              {
                content: "bounded",
                scope: { workspace_id: "   " },
                auth: AUTH,
                via: "rest",
              },
              deps,
            ),
          ValidationError,
          "workspace_id must not be empty",
        );
        assertEquals(deps.embedCalls, []);
        assertEquals(deps.extractCalls, []);
        assertEquals(pool.connectCalls, 0);
      },
    );

    Deno.test(
      "thought capture: embed failure → UpstreamError with the original message",
      async () => {
        const pool = new FakePool(() => undefined);
        const { deps, message } = makeEmbedDownDeps();
        await assertRejects(
          () =>
            captureThoughtWithMetadata(
              asPool(pool),
              { content: "x", auth: AUTH, via: "rest" },
              deps,
            ),
          UpstreamError,
          message,
        );
      },
    );

    Deno.test(
      "thought capture: document failure reports context once and never mutates storage",
      async () => {
        const mutations: string[] = [];
        const pool = new FakePool((sql) => {
          if (/\b(INSERT|UPDATE|DELETE)\b/.test(sql)) mutations.push(sql);
          return undefined;
        });
        const deps = makeDeps();
        deps.embed = () => {
          throw new EmbeddingContextError("context overflow");
        };
        const error = await assertRejects(
          () =>
            captureThoughtWithMetadata(
              asPool(pool),
              { content: "e\u0301", auth: AUTH, via: "rest" },
              deps,
            ),
          UpstreamError,
        );
        assertEquals(
          error.message,
          "embedding document: one grapheme exceeds model context; fields=content; utf8_bytes=3; utf16_units=2; write=not_started",
        );
        assertEquals(mutations, []);
      },
    );

    // ─── searchThoughtsByQuery / searchSessionsByQuery ────────────────
    Deno.test(
      "thought search: embeds the query and passes bounds through",
      async () => {
        let captured: unknown[] = [];
        const pool = new FakePool((sql, params) => {
          if (sql.includes("search_thought_candidates")) {
            captured = params;
            return {
              rows: [{
                id: "uuid-1",
                content: "hit",
                metadata: {},
                workspace_id: "default",
                project_id: null,
                visibility: "workspace",
                created_at: "2026-07-24T00:00:00Z",
                similarity: 0.9,
                vector_rank: 1,
                lexical_rank: null,
                lexical_source_priority: null,
              }],
            };
          }
          return undefined;
        });
        const deps = makeDeps();
        const rows = await searchThoughtsByQuery(
          asPool(pool),
          { query: "find me", limit: 3, threshold: 0.7, auth: AUTH },
          deps,
        );
        assertEquals(rows.length, 1);
        assertEquals(deps.embedCalls, ["find me"]);
        assertEquals(captured, [
          `[${FAKE_VECTOR.join(",")}]`,
          0.7,
          "find me",
          "find me",
          true,
          null,
          "[]",
          50,
          "a".repeat(64),
        ]);
        assertEquals(rows[0].rrf_score, 1 / 61);
      },
    );

    Deno.test(
      "thought search: include and any-match exclusions reach canonical SQL",
      async () => {
        let capturedSql = "";
        let capturedParams: unknown[] = [];
        const statements: string[] = [];
        const pool = new FakePool((sql, params) => {
          statements.push(sql.trim());
          if (sql.includes("search_thought_candidates")) {
            capturedSql = sql;
            capturedParams = params;
            return { rows: [] };
          }
          return undefined;
        });
        const deps = makeDeps();
        await searchThoughtsByQuery(
          asPool(pool),
          {
            query: "release checklist",
            limit: 4,
            threshold: 0.6,
            filter: {
              include: {
                author: "  release engineering  ",
                repo: "  example/open-brain  ",
              },
              exclude: { agent: "  codex  ", branch: "  archived  " },
            },
            auth: AUTH,
          },
          deps,
        );

        assertEquals(deps.embedCalls, ["release checklist"]);
        assertEquals(
          statements.includes("BEGIN ISOLATION LEVEL REPEATABLE READ"),
          true,
        );
        assertEquals(
          statements.includes(
            "SELECT set_config('statement_timeout', '5000', true)",
          ),
          true,
        );
        assertEquals(
          statements.includes(
            "SELECT memory_scope.embedding_ready($1) AS ready",
          ),
          true,
        );
        assertEquals(statements[statements.length - 1], "COMMIT");
        assertEquals(capturedParams, [
          `[${FAKE_VECTOR.join(",")}]`,
          0.6,
          "release checklist",
          "release checklist",
          true,
          JSON.stringify({
            provenance: {
              caller_asserted: {
                author: "release engineering",
                repo: "example/open-brain",
              },
            },
          }),
          JSON.stringify([
            {
              provenance: { caller_asserted: { agent: "codex" } },
            },
            {
              provenance: { caller_asserted: { branch: "archived" } },
            },
          ]),
          50,
          "a".repeat(64),
        ]);
        assertEquals(
          capturedSql.includes("memory_scope.search_thought_candidates("),
          true,
        );
        assertEquals(capturedSql.includes("$8::int"), true);
        assertEquals(capturedSql.includes("match_thoughts"), false);
      },
    );

    Deno.test(
      "thought search: filtered query failures roll back the local statement timeout",
      async () => {
        const statements: string[] = [];
        const pool = new FakePool((sql) => {
          statements.push(sql.trim());
          return undefined;
        });

        await assertRejects(
          () =>
            searchThoughtsByQuery(
              asPool(pool),
              {
                query: "release checklist",
                filter: { exclude: { author: "blocked" } },
                auth: AUTH,
              },
              makeDeps(),
            ),
          Error,
          "unscripted queryObject",
        );
        assertEquals(
          statements.includes("BEGIN ISOLATION LEVEL REPEATABLE READ"),
          true,
        );
        assertEquals(
          statements.includes(
            "SELECT set_config('statement_timeout', '5000', true)",
          ),
          true,
        );
        assertEquals(
          statements.includes(
            "SELECT memory_scope.embedding_ready($1) AS ready",
          ),
          false,
        );
        assertEquals(statements.includes("ROLLBACK"), true);
        assertEquals(statements.includes("COMMIT"), false);
      },
    );

    Deno.test(
      "thought search: direct callers fail malformed filters before embedding",
      async () => {
        const pool = new FakePool(() => undefined);
        const deps = makeDeps();
        await assertRejects(
          () =>
            searchThoughtsByQuery(
              asPool(pool),
              { query: "x", filter: {} as never, auth: AUTH },
              deps,
            ),
          ValidationError,
          "filter must specify include or exclude",
        );
        assertEquals(deps.embedCalls, []);
        assertEquals(pool.connectCalls, 0);
      },
    );

    Deno.test(
      "thought search: direct callers reject oversized queries before embedding",
      async () => {
        const pool = new FakePool(() => undefined);
        const deps = makeDeps();
        await assertRejects(
          () =>
            searchThoughtsByQuery(
              asPool(pool),
              {
                query: "x".repeat(MAX_SEARCH_QUERY_BYTES + 1),
                auth: AUTH,
              },
              deps,
            ),
          ValidationError,
          "query must be at most",
        );
        assertEquals(deps.embedCalls, []);
        assertEquals(pool.connectCalls, 0);
      },
    );

    Deno.test(
      "thought search: direct callers enforce threshold and result-limit bounds before embedding",
      async () => {
        for (
          const invalid of [
            { threshold: -0.01 },
            { threshold: 1.01 },
            { threshold: Number.NaN },
            { limit: 0 },
            { limit: 101 },
          ]
        ) {
          const pool = new FakePool(() => undefined);
          const deps = makeDeps();
          await assertRejects(
            () =>
              searchThoughtsByQuery(
                asPool(pool),
                { query: "quality floor", ...invalid, auth: AUTH },
                deps,
              ),
            ValidationError,
            "threshold" in invalid ? "threshold" : "limit",
          );
          assertEquals(deps.embedCalls, []);
          assertEquals(pool.connectCalls, 0);
        }
      },
    );

    Deno.test(
      "thought fetch: direct callers reject malformed UUIDs before DB work",
      async () => {
        const pool = new FakePool(() => undefined);
        await assertRejects(
          () => fetchThoughtInScope(asPool(pool), "not-a-uuid", { auth: AUTH }),
          ValidationError,
          "id",
        );
        assertEquals(pool.connectCalls, 0);
      },
    );

    Deno.test("session search: embed failure → UpstreamError", async () => {
      const pool = new FakePool(() => undefined);
      const { deps, message } = makeEmbedDownDeps();
      await assertRejects(
        () =>
          searchSessionsByQuery(
            asPool(pool),
            { query: "x", auth: AUTH },
            deps,
          ),
        UpstreamError,
        message,
      );
    });

    Deno.test(
      "session search: direct callers reject invalid queries before DB or embedding",
      async () => {
        const pool = new FakePool(() => undefined);
        const deps = makeDeps();
        const invalidQueries = [
          "",
          "   \t\n",
          "x".repeat(MAX_SEARCH_QUERY_BYTES + 1),
          "é".repeat(MAX_SEARCH_QUERY_BYTES / 2 + 1),
        ];

        for (const query of invalidQueries) {
          await assertRejects(
            () =>
              searchSessionsByQuery(
                asPool(pool),
                { query, auth: AUTH },
                deps,
              ),
            ValidationError,
            "query",
          );
        }
        assertEquals(deps.embedCalls, []);
        assertEquals(pool.connectCalls, 0);
      },
    );

    Deno.test("session search: filters flow into SQL params", async () => {
      let captured: unknown[] = [];
      let capturedSql = "";
      let hnswDepth: unknown[] = [];
      const statements: string[] = [];
      const pool = new FakePool((sql, params) => {
        statements.push(sql.trim());
        if (sql.includes("statement_timeout")) {
          hnswDepth = params;
        }
        if (sql.includes("FROM sessions.session")) {
          capturedSql = sql;
          captured = params;
          return {
            rows: Array.from(
              { length: 5 },
              (_, index) => sessionSearchRow(index + 1),
            ),
          };
        }
        return undefined;
      });
      await searchSessionsByQuery(
        asPool(pool),
        { query: "q", limit: 5, status: "active", tag: "ci", auth: AUTH },
        makeDeps(),
      );
      assertEquals(captured, [
        `[${FAKE_VECTOR.join(",")}]`,
        "active",
        "ci",
        5,
        "a".repeat(64),
      ]);
      assertEquals(
        capturedSql.includes("1 - (embedding <=> $1::vector) >="),
        false,
      );
      assertEquals(hnswDepth, []);

      const begin = statements.indexOf("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const audience = statements.findIndex((sql) =>
        sql.includes("openbrain.workspace_id")
      );
      const efSearch = statements.findIndex((sql) =>
        sql.includes("statement_timeout")
      );
      const iterative = statements.indexOf(
        "SELECT memory_scope.embedding_ready($1) AS ready",
      );
      const query = statements.findIndex((sql) =>
        sql.includes("FROM sessions.session")
      );
      const commit = statements.lastIndexOf("COMMIT");
      assertEquals(
        0 <= begin && begin < audience && audience < efSearch &&
          efSearch < iterative && iterative < query && query < commit,
        true,
      );
    });

    Deno.test(
      "session search: custom similarity threshold is validated and applied",
      async () => {
        let captured: unknown[] = [];
        let queryCount = 0;
        const pool = new FakePool((sql, params) => {
          if (sql.includes("FROM sessions.session")) {
            queryCount++;
            captured = params;
            return {
              rows: [
                sessionSearchRow(1, 0.91),
                sessionSearchRow(2, 0.73),
                sessionSearchRow(3, 0.72),
                sessionSearchRow(4, 0.4),
                sessionSearchRow(5, -0.1),
              ],
            };
          }
          return undefined;
        });
        const deps = makeDeps();
        const rows = await searchSessionsByQuery(
          asPool(pool),
          { query: "quality floor", threshold: 0.73, auth: AUTH },
          deps,
        );
        assertEquals(captured, [
          `[${FAKE_VECTOR.join(",")}]`,
          5,
          "a".repeat(64),
        ]);
        assertEquals(rows.map((row) => row.id), [1, 2]);
        assertEquals(
          queryCount,
          1,
          "a filled ANN result must not fall back merely because the floor removes rows",
        );

        for (const threshold of [-0.01, 1.01, Number.NaN]) {
          const invalidPool = new FakePool(() => undefined);
          const invalidDeps = makeDeps();
          await assertRejects(
            () =>
              searchSessionsByQuery(
                asPool(invalidPool),
                { query: "quality floor", threshold, auth: AUTH },
                invalidDeps,
              ),
            ValidationError,
            "threshold",
          );
          assertEquals(invalidDeps.embedCalls, []);
          assertEquals(invalidPool.connectCalls, 0);
        }

        for (const limit of [0, 51, 1.5, Number.NaN]) {
          const invalidPool = new FakePool(() => undefined);
          const invalidDeps = makeDeps();
          await assertRejects(
            () =>
              searchSessionsByQuery(
                asPool(invalidPool),
                { query: "quality floor", limit, auth: AUTH },
                invalidDeps,
              ),
            ValidationError,
            "limit",
          );
          assertEquals(invalidDeps.embedCalls, []);
          assertEquals(invalidPool.connectCalls, 0);
        }
      },
    );

    Deno.test(
      "session search: passages are ranked through the exact materialized path",
      async () => {
        const statements: string[] = [];
        const pool = new FakePool((sql) => {
          const statement = sql.trim();
          statements.push(statement);
          if (statement.startsWith("WITH eligible AS MATERIALIZED")) {
            return {
              rows: Array.from(
                { length: 5 },
                (_, index) => sessionSearchRow(index + 1),
              ),
            };
          }
          if (statement.includes("FROM sessions.session")) {
            return { rows: [sessionSearchRow(1)] };
          }
          return undefined;
        });

        const rows = await searchSessionsByQuery(
          asPool(pool),
          { query: "selective", limit: 5, auth: AUTH },
          makeDeps(),
        );
        assertEquals(rows.length, 5);

        const approximate = statements.findIndex((sql) =>
          sql.startsWith("SELECT id, session_id") &&
          sql.includes("FROM sessions.session")
        );
        const fallback = statements.findIndex((sql) =>
          sql.startsWith("WITH eligible AS MATERIALIZED")
        );
        const commit = statements.lastIndexOf("COMMIT");
        assertEquals(
          approximate === -1 && fallback >= 0 && fallback < commit,
          true,
        );
      },
    );

    Deno.test(
      "session search: query failure rolls back transaction-local statement timeout",
      async () => {
        const statements: string[] = [];
        const pool = new FakePool((sql) => {
          statements.push(sql.trim());
          return undefined;
        });

        await assertRejects(
          () =>
            searchSessionsByQuery(
              asPool(pool),
              { query: "rollback probe", auth: AUTH },
              makeDeps(),
            ),
          Error,
          "unscripted queryObject",
        );
        assertEquals(
          statements.includes("BEGIN ISOLATION LEVEL REPEATABLE READ"),
          true,
        );
        assertEquals(
          statements.some((sql) => sql.includes("statement_timeout")),
          true,
        );
        assertEquals(
          statements.includes(
            "SELECT memory_scope.embedding_ready($1) AS ready",
          ),
          true,
        );
        assertEquals(statements.includes("ROLLBACK"), true);
        assertEquals(statements.includes("COMMIT"), false);
      },
    );

    // ─── captureSessionFromToml ───────────────────────────────────────
    Deno.test(
      "session capture (fresh): INSERT path, embeds, created + reembedded true",
      async () => {
        let insertParams: unknown[] = [];
        const pool = new FakePool((sql, params) => {
          if (sql.includes("INSERT INTO sessions.session")) {
            insertParams = params;
            return { rows: [persistedSession("active")] };
          }
          return undefined;
        });
        const deps = makeDeps();
        const out = await captureSessionFromToml(
          asPool(pool),
          { tomlText: 'title = "smoke"\nstatus = "active"', auth: AUTH },
          deps,
        );
        assertEquals(out, {
          id: 7,
          session_id: null,
          status: "active",
          created: true,
          workspace_id: "default",
          project_id: null,
          visibility: "workspace",
          reembedded: true,
          embedding_coverage: {
            complete: true,
            fields: ["title", "goal", "summary", "resume_context"],
            utf8_bytes: 8,
            utf16_units: 8,
            chunks: 1,
            contract: "a".repeat(64),
          },
        });
        assertEquals(deps.embedCalls.length, 1);
        // Provenance is server-stamped from the transport auth ($25/$26).
        assertEquals(insertParams[24], "tailnet");
        assertEquals(insertParams[25], null);
        // Fresh capture always embeds ($29 is the vector literal).
        assertEquals(insertParams[28], `[${FAKE_VECTOR.join(",")}]`);
      },
    );

    Deno.test(
      "session capture: service auth stamps source and verified client subject",
      async () => {
        let insertParams: unknown[] = [];
        const pool = new FakePool((sql, params) => {
          if (sql.includes("INSERT INTO sessions.session")) {
            insertParams = params;
            return { rows: [persistedSession("active")] };
          }
          return undefined;
        });
        await captureSessionFromToml(
          asPool(pool),
          {
            tomlText: 'title = "scheduled session"\nstatus = "active"',
            auth: {
              door: "service",
              sub: "scheduler-client@clients",
              tokenLabel: null,
            },
          },
          makeDeps(),
        );
        assertEquals(insertParams[24], "service");
        assertEquals(insertParams[25], "scheduler-client@clients");
      },
    );

    Deno.test(
      "session capture: native token label supplies non-secret source attribution",
      async () => {
        let insertParams: unknown[] = [];
        const pool = new FakePool((sql, params) => {
          if (sql.includes("INSERT INTO sessions.session")) {
            insertParams = params;
            return { rows: [persistedSession("active")] };
          }
          return undefined;
        });
        await captureSessionFromToml(
          asPool(pool),
          {
            tomlText: 'title = "native token session"\nstatus = "active"',
            auth: {
              door: "tailnet",
              sub: "native:nightly",
              tokenLabel: "nightly agent",
            },
          },
          makeDeps(),
        );
        assertEquals(insertParams[24], "tailnet");
        assertEquals(insertParams[25], "nightly agent");
      },
    );

    Deno.test(
      "session capture (unknown id): NotFoundError BEFORE any embed is paid for",
      async () => {
        const pool = new FakePool((sql) => {
          if (
            sql.includes("AS content_hash")
          ) return { rows: [] };
          return undefined;
        });
        const deps = makeDeps();
        await assertRejects(
          () =>
            captureSessionFromToml(
              asPool(pool),
              { tomlText: 'id = 42\ntitle = "stale"', auth: AUTH },
              deps,
            ),
          NotFoundError,
          "No session found for id 42.",
        );
        assertEquals(deps.embedCalls.length, 0, "embed must not be called");
      },
    );

    Deno.test(
      "session lifecycle status survives recapture when status is omitted",
      async () => {
        let storedStatus = "active";
        let storedContentHash: string | null = null;
        // SQL placeholders are 1-based: $17 = status; $28 = content_hash.
        const pool = new FakePool((sql, params) => {
          if (
            sql.includes("AS content_hash")
          ) {
            return {
              rows: [{
                content_hash: storedContentHash,
                contract: "a".repeat(64),
              }],
            };
          }
          if (sql.includes("INSERT INTO sessions.session")) {
            assertEquals(params[16], "active");
            storedStatus = params[16] as string;
            storedContentHash = params[27] as string;
            return {
              rows: [persistedSession(storedStatus)],
            };
          }
          if (sql.includes("SET status = $2::sessions.session_status")) {
            storedStatus = params[1] as string;
            return { rows: [{ id: 7n, status: storedStatus }] };
          }
          if (sql.includes("UPDATE sessions.session SET")) {
            assertEquals(
              sql.includes(
                "status = COALESCE($17::sessions.session_status, sessions.session.status)",
              ),
              true,
            );
            assertEquals(params[16], null, "omitted status must remain null");
            storedContentHash = params[27] as string;
            return {
              rows: [persistedSession(storedStatus)],
            };
          }
          return undefined;
        });
        const deps = makeDeps();

        const created = await captureSessionFromToml(
          asPool(pool),
          {
            tomlText: 'title = "lifecycle"\nstatus = "active"',
            auth: AUTH,
          },
          deps,
        );
        assertEquals(created.status, "active");

        assertEquals(
          await updateSessionStatusInScope(
            asPool(pool),
            created.id,
            "done",
            { auth: AUTH },
          ),
          { id: 7, status: "done" },
        );

        const recaptured = await captureSessionFromToml(
          asPool(pool),
          {
            tomlText: 'id = 7\ntitle = "lifecycle"',
            auth: AUTH,
          },
          deps,
        );
        assertEquals(recaptured.status, "done");
        assertEquals(recaptured.reembedded, false);
        assertEquals(deps.embedCalls.length, 1);
      },
    );

    Deno.test(
      "session capture (unchanged hash): skips embed, passes null embedding, reembedded false",
      async () => {
        const toml = 'id = 7\ntitle = "same"\nsummary = "unchanged"';
        const { session } = parseSessionToml(toml);
        const hash = await computeContentHash(session);
        let updateParams: unknown[] = [];
        const pool = new FakePool((sql, params) => {
          if (
            sql.includes("AS content_hash")
          ) {
            return { rows: [{ content_hash: hash, contract: "a".repeat(64) }] };
          }
          if (sql.includes("UPDATE sessions.session SET")) {
            updateParams = params;
            return { rows: [persistedSession("done", "h-1")] };
          }
          return undefined;
        });
        const deps = makeDeps();
        const out = await captureSessionFromToml(
          asPool(pool),
          { tomlText: toml, auth: AUTH },
          deps,
        );
        assertEquals(out.reembedded, false);
        assertEquals(out.created, false);
        assertEquals(out.id, 7);
        assertEquals(
          deps.embedCalls.length,
          0,
          "unchanged hash must not embed",
        );
        // $29 null => COALESCE keeps the stored embedding; $34 is the key.
        assertEquals(updateParams[28], null);
        assertEquals(updateParams[33], 7);
      },
    );

    Deno.test(
      "session capture (changed hash): re-embeds and reembedded true",
      async () => {
        const pool = new FakePool((sql) => {
          if (
            sql.includes("AS content_hash")
          ) {
            return { rows: [{ content_hash: "something-else" }] };
          }
          if (sql.includes("UPDATE sessions.session SET")) {
            return { rows: [persistedSession("active")] };
          }
          return undefined;
        });
        const deps = makeDeps();
        const out = await captureSessionFromToml(
          asPool(pool),
          { tomlText: 'id = 7\ntitle = "edited"', auth: AUTH },
          deps,
        );
        assertEquals(out.reembedded, true);
        assertEquals(deps.embedCalls.length, 1);
      },
    );

    Deno.test(
      "session capture: writes all artifacts with one statement",
      async () => {
        const artifactWrites: unknown[][] = [];
        const pool = new FakePool((sql, params) => {
          if (sql.includes("INSERT INTO sessions.session")) {
            return { rows: [persistedSession("active")] };
          }
          if (sql.includes("INSERT INTO sessions.artifact")) {
            artifactWrites.push(params);
          }
          return undefined;
        });
        await captureSessionFromToml(
          asPool(pool),
          {
            tomlText: `title = "many artifacts"
[[artifacts]]
kind = "pr"
title = "first"
detail = "with detail"
[[artifacts]]
kind = "note"
title = "second"
`,
            auth: AUTH,
          },
          makeDeps(),
        );
        assertEquals(artifactWrites, [[
          7,
          [0, 1],
          ["pr", "note"],
          ["first", "second"],
          ["with detail", null],
        ]]);

        artifactWrites.length = 0;
        await captureSessionFromToml(
          asPool(pool),
          { tomlText: 'title = "no artifacts"', auth: AUTH },
          makeDeps(),
        );
        assertEquals(artifactWrites, []);
      },
    );

    Deno.test(
      "session capture: too many artifacts are refused before embedding or the database",
      async () => {
        const pool = new FakePool(() => undefined);
        const deps = makeDeps();
        await assertRejects(
          () =>
            captureSessionFromToml(
              asPool(pool),
              {
                tomlText: 'title = "t"\n' +
                  '[[artifacts]]\nkind = "k"\ntitle = "a"\n'.repeat(
                    MAX_SESSION_ARTIFACTS + 1,
                  ),
                auth: AUTH,
              },
              deps,
            ),
          ValidationError,
          `at most ${MAX_SESSION_ARTIFACTS} are allowed`,
        );
        assertEquals(deps.embedCalls.length, 0);
        assertEquals(pool.connectCalls, 0);
      },
    );

    Deno.test("session capture: bad TOML → ValidationError", async () => {
      const pool = new FakePool(() => undefined);
      const deps = makeDeps();
      await assertRejects(
        () =>
          captureSessionFromToml(
            asPool(pool),
            { tomlText: 'status = "active"', auth: AUTH },
            deps,
          ),
        ValidationError,
        "missing required field 'title'",
      );
      assertEquals(deps.embedCalls.length, 0);
      assertEquals(pool.connectCalls, 0);
    });

    Deno.test(
      "session capture: direct callers enforce the TOML byte cap before parsing or embedding",
      async () => {
        const pool = new FakePool(() => {
          throw new Error("database must not be reached");
        });
        const deps = makeDeps();
        await assertRejects(
          () =>
            captureSessionFromToml(
              asPool(pool),
              {
                tomlText: "é".repeat(MAX_CONTENT_BYTES / 2 + 1),
                auth: AUTH,
              },
              deps,
            ),
          ValidationError,
          `toml_text must be at most ${MAX_CONTENT_BYTES} UTF-8 bytes`,
        );
        assertEquals(deps.embedCalls, []);
        assertEquals(pool.connectCalls, 0);
      },
    );

    Deno.test(
      "session capture: invalid field types fail before embedding or DB work",
      async () => {
        const invalidDocs = [
          "title = 7",
          'title = "typed"\ntags = "not-an-array"',
          'title = "typed"\ntags = ["ok", 7]',
          'title = "typed"\nartifacts = "not-an-array"',
          'title = "typed"\nartifacts = [{ kind = 7, title = "x" }]',
        ];
        for (const tomlText of invalidDocs) {
          const pool = new FakePool(() => undefined);
          const deps = makeDeps();
          await assertRejects(
            () =>
              captureSessionFromToml(
                asPool(pool),
                { tomlText, auth: AUTH },
                deps,
              ),
            ValidationError,
          );
          assertEquals(deps.embedCalls, []);
          assertEquals(pool.connectCalls, 0);
        }
      },
    );

    Deno.test(
      "session dates and list bounds fail before embedding or DB casts",
      async () => {
        const capturePool = new FakePool(() => undefined);
        const captureDeps = makeDeps();
        await assertRejects(
          () =>
            captureSessionFromToml(
              asPool(capturePool),
              {
                tomlText: 'title = "bad date"\nlast_update = 2026-02-30',
                auth: AUTH,
              },
              captureDeps,
            ),
          ValidationError,
          "last_update",
        );
        assertEquals(captureDeps.embedCalls, []);
        assertEquals(capturePool.connectCalls, 0);

        for (
          const [field, value] of [
            ["since", "not-a-date"],
            ["until", "2026-07-29T10:00:00"],
          ] as const
        ) {
          const invalidPool = new FakePool(() => undefined);
          await assertRejects(
            () =>
              listSessionsInScope(asPool(invalidPool), {
                [field]: value,
                auth: AUTH,
              }),
            ValidationError,
            field,
          );
          assertEquals(invalidPool.connectCalls, 0);
        }

        let listParams: unknown[] = [];
        const listPool = new FakePool((sql, params) => {
          if (sql.includes("SELECT id, session_id, title")) {
            listParams = params;
            return { rows: [] };
          }
          return undefined;
        });
        await listSessionsInScope(asPool(listPool), {
          since: "2026-07-29",
          until: "2026-07-30T12:00:00-04:00",
          auth: AUTH,
        });
        assertEquals(listParams, [
          "2026-07-29T00:00:00.000Z",
          "2026-07-30T12:00:00-04:00",
          50,
        ]);
      },
    );

    Deno.test(
      "list services reject direct result-limit bypasses before DB work",
      async () => {
        const thoughtPool = new FakePool(() => undefined);
        await assertRejects(
          () =>
            listThoughtsInScope(asPool(thoughtPool), {
              limit: 101,
              auth: AUTH,
            }),
          ValidationError,
          "limit",
        );
        assertEquals(thoughtPool.connectCalls, 0);

        const sessionPool = new FakePool(() => undefined);
        await assertRejects(
          () =>
            listSessionsInScope(asPool(sessionPool), {
              limit: 201,
              auth: AUTH,
            }),
          ValidationError,
          "limit",
        );
        assertEquals(sessionPool.connectCalls, 0);
      },
    );
  }

  registerServiceTests();
})();
