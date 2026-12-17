# Connecting Antigravity to an OAuth deployment

The public Funnel branch always requires OAuth. Single-host
[Pattern B](../deploy/compose-tailnet/README.md) also uses OAuth on the tailnet;
[split Qubes](../deploy/qubes/README.md) can optionally enable
[native tokens](native-access-tokens.md) on its private branch. This guide
covers the OAuth client path. The
[compose-tailnet runbook](../deploy/compose-tailnet/README.md#connect-claudeai--claude-mobile)
covers connecting **claude.ai / Claude mobile** (a confidential client),
[codex-oauth-client.md](codex-oauth-client.md) covers a local **Codex CLI** (a
public PKCE client with a fixed loopback port), and
[kimi-code-oauth-client.md](kimi-code-oauth-client.md) covers **Kimi Code CLI**
(DCR-only interactive login, or an M2M wrapper). This doc covers **Google
Antigravity CLI (`agy`)**: a **public PKCE client with a pre-registered
`clientId`, no client secret, no DCR window, and a fixed HTTPS redirect URI**.

> **Tenant membership control comes first.** Whoever can become a user of your
> tenant can request tokens for any API its applications are authorized for —
> decide who may enroll _before_ wiring up any client, and verify who has
> actually enrolled with the Management API rather than the dashboard. The traps
> (an open social connection has **no** sign-up toggle; Domain-Level promotion
> outlives a DCR window) are in
> [auth0-setup-dangers.md](auth0-setup-dangers.md).

The procedure below registers a local Antigravity CLI process as an Open Brain
client over OAuth. It configures **no** `x-brain-key`, **no** static `headers`,
and **no** client secret. All local Antigravity surfaces (Antigravity App, CLI,
and IDE) share one fixed redirect URI —
`https://antigravity.google/oauth-callback` — and complete sign-in with a
paste-code flow, so there is no loopback port to reserve and no SSH port
forwarding needed on headless or remote Linux hosts.

Verified end-to-end on **2026-12-14** with **Antigravity CLI (`agy`) 1.5.30** on
a tailnet-connected Linux host against a three-qube OAuth-only deployment:
pre-registered Auth0 Native application, PKCE (`S256`) with a single RFC 8707
`resource` parameter, 15 MCP tools loaded live in-session without restarting the
CLI, read-only `session_list` and `thought_stats` calls passing, symlinked
`~/.gemini/config/skills/session-tracker` skill discovery confirmed, and
owner-only `0600` permissions on both `~/.gemini/config/mcp_config.json` and
`~/.gemini/antigravity-cli/mcp_oauth_tokens.json`.

> **Refresh-token caveat (`agy 1.5.30`).** Against this deployment, `agy 1.5.30`
> sent an authorization request with no `scope` parameter, and Auth0 issued an
> **access token only** (24 hours under Auth0's default API settings) with no
> `refresh_token`. Google's `mcp_config.json` schema documents only
> `oauth.clientId` and optional `oauth.clientSecret` (no `scopes` setting), and
> adding an undocumented `oauth.scopes` key produced the same access-token-only
> result. When the access token expires, re-authenticate via `/mcp` →
> `openbrain` → **Authenticate** (paste-code flow). Re-check with the keys-only
> command below after future `agy` upgrades.

> **Scope: Auth0, as we run it today.** This documents the one OAuth provider
> and flow this project operates — **Auth0**, with a Native/public PKCE client.
> The server isn't Auth0-specific: it validates RS256 JWTs against the single
> issuer and audience _you_ configure
> ([funnel-mcp-perimeter.md](funnel-mcp-perimeter.md)), and Antigravity speaks
> standard OAuth 2.0 + PKCE + RFC 8707 `resource`, so other OIDC providers
> should work as well. **If you wire Antigravity to another provider and want to
> contribute it back, a PR is welcome.**

> **Never put access tokens, refresh tokens, authorization codes, client
> secrets, or the contents of the OAuth token store into git, issue comments,
> shell transcripts, or test artifacts.**

## Boundaries

- This covers a **locally running Antigravity CLI (`agy`)** process that can
  already reach the deployment's `.ts.net` MCP URL. Antigravity App and IDE
  share the same Auth0 setup and redirect URI, but the `mcp_config.json`,
  `/mcp`, and token-store steps below are CLI-specific and only `agy 1.5.30` was
  exercised. On a tailnet-connected host, MagicDNS resolves that hostname to the
  server's private tailnet address, so requests land on Caddy's `@tailnet`
  branch even though the same hostname is also published through Funnel. OAuth
  still terminates at the provider, and the server still validates issuer,
  audience, signature, expiry, and active subject admission — the tailnet path
  is not an auth bypass.
- Unlike the local loopback callbacks in the Codex and Kimi Code guides,
  `https://antigravity.google/oauth-callback` delivers the authorization code
  and `state` to a Google-hosted page so you can paste the code back into the
  CLI. PKCE (`S256`) prevents that authorization code from being redeemed
  without the verifier held by the CLI process that started the flow.
- This does **not** authorize Antigravity **Remote Agents**
  (`antigravity.google.com`, which connects from Google's cloud egress and uses
  a separate redirect URI, `https://antigravity.google.com/oauth/callback`). The
  public Funnel edge remains allowlisted to Anthropic's egress CIDR only; keep
  public cloud ingress disabled unless an automated egress allowlist is
  independently verified.
- For a **local single-box Compose install** — or a split-Qubes tailnet branch
  with [native access tokens](native-access-tokens.md) explicitly enabled — you
  can skip OAuth and pass the token in `headers` instead (`x-brain-key`). Write
  `~/.gemini/config/mcp_config.json` directly with mode `0600` rather than
  passing a live token on the shell command line (which lands in shell history).
  On OAuth-only deployments (single-host Pattern B and default Qubes),
  `x-brain-key` is disabled.

## Prerequisites

1. Confirm the protected resource is healthy and advertises the expected issuer:

   ```bash
   curl -i https://homebox.tailnet-name.ts.net/mcp
   curl -sS https://homebox.tailnet-name.ts.net/.well-known/oauth-protected-resource/mcp
   ```

   The first should return `401` with a `WWW-Authenticate: Bearer` challenge;
   the second should name the exact MCP URL as `resource` and your Auth0 tenant
   as its authorization server, and omit `scopes_supported`.

2. Confirm your installed Antigravity CLI version:

   ```bash
   agy --version
   ```

   This guide was verified on **1.5.30**.

3. In **Auth0 Dashboard → Settings → Advanced**, enable **Resource Parameter
   Compatibility Profile** so Auth0 treats the standards-based OAuth `resource`
   parameter as the API audience.

4. In the Open Brain **Auth0 API → Settings**, enable **Allow Offline Access**
   (forward prep for a future Antigravity release that requests
   `offline_access`; `agy 1.5.30` currently receives an access token only).

5. If this is the first time your Auth0 user subject authenticates to Open
   Brain, ensure that `sub` has an active admission row via `subject-admin`
   ([oauth-subjects.md](oauth-subjects.md)); otherwise the server answers `401`
   even after a successful Auth0 sign-in.

## Auth0 application setup (pre-registered Native client)

Create a dedicated Auth0 **Application** with:

- Type **Native**, Token Endpoint Authentication Method **None**, **no client
  secret**.
- Grants: **Authorization Code + PKCE** and **Refresh Token** (forward prep for
  a future `agy` release).
- **Allowed Callback URLs**:

  ```text
  https://antigravity.google/oauth-callback
  ```

- The intended login connection enabled **for this application only** — with its
  membership control decided first (see
  [auth0-setup-dangers.md](auth0-setup-dangers.md)).
- If the API's user-delegated access policy is `require_client_grant`
  ([auth0-setup-dangers.md](auth0-setup-dangers.md), check 5): a
  **User-Delegated Access grant** for this application. Without it, Auth0 will
  not issue this application an access token for the API; inspect **Monitoring →
  Logs** for the actual failure. Under the default allow-all policy no grant is
  needed.

Do **not** repurpose a confidential Regular Web Application (such as a claude.ai
custom connector): Antigravity CLI is a public client and should not hold a
client secret. Copy the value explicitly labeled **Client ID** from the Native
application's Settings page (not Auth0's 24-character internal Application ID),
and leave `clientSecret` unset.

> **Reusing an existing Native application:** If you already maintain an Auth0
> Native application for local Codex or Claude Code clients, adding
> `https://antigravity.google/oauth-callback` to its Allowed Callback URLs also
> works. A dedicated Native application per client is still cleaner because it
> keeps audit logs and revocation boundaries separate.

This route requires **no DCR** and **no Domain-Level connection** promotion.
When `oauth.clientId` is omitted, Antigravity's documented client-resolution
order tries Client ID Metadata Documents (CIMD, if the authorization server
advertises `client_id_metadata_document_supported`) before falling back to RFC
7591 Dynamic Client Registration (registering as `Google Antigravity` with
`https://antigravity.google/oauth-callback`). Pre-registering a Native client
avoids opening a DCR window altogether.

## Configure and authenticate

`agy mcp add` writes `~/.gemini/config/mcp_config.json` with mode `0600`, but as
of `agy 1.5.30` it has no `--oauth-client-id` flag. Add the `openbrain` entry
directly to `~/.gemini/config/mcp_config.json` (creating the file with
owner-only `0600` permissions if it does not exist yet):

```json
{
  "mcpServers": {
    "openbrain": {
      "disabled": false,
      "serverUrl": "https://homebox.tailnet-name.ts.net/mcp",
      "oauth": {
        "clientId": "<oauth-native-client-id>"
      }
    }
  }
}
```

Name the server `openbrain` so any tool-level permission rules in
`~/.gemini/antigravity-cli/settings.json` (for example
`mcp(openbrain/update_thought)` or `mcp(openbrain/move_thought)`) bind to a
consistent server name. Confirm no static credential fields are present: no
`headers` block carrying `Authorization` or `x-brain-key`, and no `clientSecret`
inside `oauth`.

Start (or return to) an `agy` session and open the interactive MCP manager:

```text
/mcp
```

1. Opening `/mcp` reloads `~/.gemini/config/mcp_config.json` automatically.
   Select `openbrain` (shown as `[Auth Needed]`), press **Enter**, and choose
   **Authenticate**.
2. Open the authorization URL in a browser. On a headless or remote host, copy
   the exact single-line URL; if you must hand it off outside the terminal, use
   an owner-only (`0600`) temporary file and delete it immediately after
   completing sign-in. Never paste the full authorization URL into chat, issues,
   logs, or committed files — it carries transient `state` and PKCE values.
3. Complete Auth0 sign-in and consent.
   `https://antigravity.google/oauth-callback` displays the authorization code;
   copy it and paste it into the CLI prompt.
4. Once accepted, `openbrain` transitions to connected (`✓` / `[Authed]`) and
   its tools load immediately in the running session (no CLI restart required).

## Credential store and refresh-token check

Google's MCP documentation — including its CLI page — names
`~/.gemini/antigravity/mcp_oauth_tokens.json`, whereas `agy 1.5.30` was observed
writing `~/.gemini/antigravity-cli/mcp_oauth_tokens.json`. From an ordinary
shell **outside** `agy`'s terminal sandbox (the sandbox intentionally hides
`~/.gemini/` config and credential files), locate the active token file and
verify owner-only `0600` permissions **without printing file contents**:

```bash
ls -l ~/.gemini/antigravity*/mcp_oauth_tokens.json
token_file=~/.gemini/antigravity-cli/mcp_oauth_tokens.json
stat -c '%a %U:%G %n' ~/.gemini/config/mcp_config.json "$token_file"
```

If `ls` lists more than one file, or only
`~/.gemini/antigravity/mcp_oauth_tokens.json`, set `token_file` to the file
whose modification time updated during your last `/mcp` → **Authenticate**, and
use that path for both `stat` and `jq`. Expect `600` on both files. To inspect
token structure without printing any secret values — even if a future release
changes `.token` to a string or omits it — run a guarded keys-only check:

```bash
jq 'with_entries(.value |= (if type == "object" then (.token | if type == "object" then keys else type end) else type end))' \
  "$token_file"
```

On **2026-12-14** with `agy 1.5.30`, the authorization request observed in Auth0
logs carried no `scope` parameter (`client_id`, `redirect_uri`,
`response_type=code`, `code_challenge`/`S256`, `resource`, and `state` only),
and the Open Brain store entry contained
`["access_token", "expires_in", "expiry", "token_type"]` — **no
`refresh_token`**. Google's MCP property table documents no scopes setting under
`oauth`, and testing an undocumented `"scopes": ["openid", "offline_access"]`
key under `openbrain.oauth` produced the same access-token-only result. Do not
add `scopes_supported` to Open Brain's protected-resource metadata to work
around this; Open Brain defines no resource-specific scopes, and other clients
depend on that field staying omitted per RFC 9728.

Because Auth0 issues no refresh token in this flow, `openbrain` stays
authenticated for the Auth0 API's access-token lifetime (24 hours by default)
and then requires re-running `/mcp` → `openbrain` → **Authenticate**. If a
future `agy` release starts storing a `refresh_token`, verify silent renewal
after access-token expiry by confirming a `sertft` event in Auth0 **Monitoring →
Logs**, as described in
[codex-oauth-client.md](codex-oauth-client.md#restart-and-refresh-verification).
Do not use **Sign Out** in `/mcp` to test renewal — signing out clears the
stored token and tests _reauthorization_, not refresh.

## Skill installation and MCP permissions

Install the canonical session workflow as a personal skill by **symlink** rather
than copying it:

```bash
mkdir -p ~/.gemini/config/skills
ln -s /path/to/ob1-selfhosted/skills/session-tracker \
  ~/.gemini/config/skills/session-tracker
```

Adjust the source path to match your `ob1-selfhosted` checkout. Antigravity CLI
discovers global skills (including symlinks, verified on `agy 1.5.30`) from
`~/.gemini/config/skills/` at session start; run `/skills reload` (or restart
and resume with `agy -c`) if you added the symlink during an active session. See
[`skills/session-tracker/SKILL.md`](../skills/session-tracker/SKILL.md) for the
usage contract.

By default, unconfigured MCP tools prompt for approval before running. In
`~/.gemini/antigravity-cli/settings.json`, Antigravity matches MCP tools using
`mcp(<server>/<tool>)` and `mcp(<server>/*)` rules (for example, allowing
read-only lookups while keeping mutating tools such as
`mcp(openbrain/update_thought)`, `mcp(openbrain/move_thought)`, and
`mcp(openbrain/forget_thought)` behind `ask` or `deny`).

## Smoke test and provenance

1. Run read-only `session_list` and `thought_stats` calls to confirm discovery,
   auth, and workspace scope.
2. Follow the staged `session_capture` round-trip (create, record the returned
   integer `id`, look up, update with the same `id`) in
   [codex-oauth-client.md](codex-oauth-client.md#smoke-test-and-staged-session-import).

Server-side provenance stamps `source = 'funnel'` (the authentication-door label
for verified OAuth user tokens, even when traffic reaches Caddy over the
`@tailnet` branch) and `source_node = <verified JWT sub>`. The read-only SQL
check and Caddy log path discrimination are in
[codex-oauth-client.md](codex-oauth-client.md#smoke-test-and-staged-session-import).

## Troubleshooting

- **Auth0 shows `Oops!, something went wrong`** — inspect **Monitoring → Logs**
  for the real event (Open Redirect Protection hides the error in the browser).
  - `Callback URL mismatch`: add the exact URI
    `https://antigravity.google/oauth-callback` to the Native application's
    **Allowed Callback URLs** and retry.
  - `no connections enabled for the client`: enable your intended login
    connection on the Native application's **Connections** tab.
  - Missing client grant under `require_client_grant`: add a **User-Delegated
    Access grant** for the Native application on the Open Brain API
    ([auth0-setup-dangers.md](auth0-setup-dangers.md), check 5).
- **Auth0 log says `Missing required parameter: response_type` with `qs: {}`** —
  the browser opened only the tenant URL because a line-wrapped copy dropped the
  query string. Copy the single-line URL intact (or hand it off through a `0600`
  temporary file and delete it afterward).
- **Browser login succeeds but MCP returns `401`** — confirm **Resource
  Parameter Compatibility Profile** is enabled in Auth0, the protected-resource
  `resource` equals the Auth0 API Identifier byte-for-byte, and the user's `sub`
  has an active admission row via `subject-admin`
  ([oauth-subjects.md](oauth-subjects.md)).
- **`openbrain` asks to authenticate again after ~24 hours** — expected on
  `agy 1.5.30`, which sends no `scope` parameter and receives an access token
  only with no `refresh_token` (see
  [Credential store and refresh-token
  check](#credential-store-and-refresh-token-check)). Re-run `/mcp` →
  `openbrain` → **Authenticate**.
- **`mcp_config.json` or `mcp_oauth_tokens.json` looks missing from commands run
  inside `agy`** — expected when `agy`'s terminal sandbox is enabled; the
  sandbox hides sensitive files under `~/.gemini/`. Run `agy mcp list`, `stat`,
  and `jq` checks from a regular shell outside the sandbox.
- **`openbrain` does not appear after editing `mcp_config.json`** — run `/mcp`
  (which reloads `mcp_config.json`) or restart and resume the session
  (`agy -c`).
