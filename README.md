# etsy-seller-mcp

An MCP server for Etsy sellers, built so an AI agent can manage a shop without being able to make an unreviewed change to it. It exposes the official [Etsy Open API v3](https://developers.etsy.com/documentation) as 27 tools over stdio, split into strict safety tiers, and keeps credentials and OAuth tokens in local files rather than in the conversation.

It is packaged as a plugin for Grok Bot and other MCP hosts, and works with any MCP client that can launch a stdio server.

## Safety architecture

**Three write tiers plus read-only access.** Every tool belongs to one tier, and the tier decides what the agent is allowed to do without the seller:

| Tier | Tools | What the server enforces |
| --- | --- | --- |
| OAuth | 3 | `etsy_auth_status` reports configuration state and never returns secrets or tokens. |
| Read-only | 12 | GET requests only: shop, listings, images, inventory, sections, profiles, policies, taxonomy, and orders. |
| Draft-only writes | 5 | Creates drafts, edits draft fields and inventory, and uploads photos and digital files. The four tools that act on an existing listing refuse any listing whose state is not `draft`. Drafts are not visible to buyers and incur no listing fee. |
| Confirmation-gated live writes | 7 | Publish, update live listing, deactivate, delete listing, delete image, update live inventory, and add shipment tracking. Each one throws unless the call includes `confirm: true`, which the agent is instructed to pass only after the seller approves. |

**Active-listing mutation guards.** All four draft-only tools that act on an existing listing (`etsy_update_draft_listing`, `etsy_update_draft_inventory`, `etsy_upload_listing_image`, and `etsy_upload_listing_file`) fetch the target listing before writing and refuse if its state is not `draft`. A listing with no readable state is treated as `unknown` and refused too. A draft-only call therefore cannot change a live listing by mistake, and a refused upload sends no file to Etsy. Changing a live listing's fields or inventory requires the matching live-write tool and `confirm: true`; there is no upload or file tool that bypasses the draft check. `etsy_publish_listing` also checks that the listing has at least one image before it goes live.

**Local secret isolation.** The Etsy keystring and shared secret come from environment variables or from `*_FILE` paths to credential files, and `bin/with-env.sh` can load them from a git-ignored `.env`. After startup the server deletes the key, the secret, and their file-path variables from its own environment (`src/process-env.ts`). OAuth tokens are written atomically (temp file plus rename) to a mode `600` file in a mode `700` directory, by default `~/.config/etsy-seller-mcp/tokens.json`. Tool errors return the Etsy error message and HTTP status, not request headers or tokens.

**Single-flight rotating OAuth PKCE tokens.** Authorization uses OAuth 2.0 with PKCE (S256) and a random `state`. `etsy_auth_complete` requires a `state` that is present, non-empty after trimming, and equal to the `state` from the pending `etsy_auth_start` session. A missing, empty, whitespace-only, or mismatched `state` is rejected before any token exchange, and the pending session stays open so a correct retry can still succeed. If a pasted `redirectUrl` contains an empty `state=` parameter, it is not replaced by a separately supplied `state`. Etsy issues a new refresh token on every refresh and invalidates the old one, so two concurrent refreshes with the same token can break the session. Refreshes run through a keyed async mutex (`src/mutex.ts`): a request whose access token expires within 60 seconds takes the lock, re-reads the token file in case another caller already refreshed, and only then calls the token endpoint. The rotated refresh token is persisted before the new access token is handed out.

**Automated verification.** `npm test` runs 15 `node:test` cases that mock Etsy's HTTP endpoints, so they need no credentials and make no network calls. They cover PKCE state validation (including rejection of missing, empty, and mismatched `state`), secret non-leakage, the single-flight refresh under concurrent expired requests, the draft-state guards on draft edits and on both upload tools (including that refused uploads send nothing), the `confirm: true` checks, the publish image check, multipart uploads, taxonomy caching, token file permissions, and config loading. A live stdio smoke test launches the built server through `bin/launch-mcp.sh`, completes the MCP handshake, checks that all 27 tools are registered, and calls `etsy_auth_status`.

## Architecture

```mermaid
flowchart LR
    Client["MCP client<br/>(Grok Bot, Claude Desktop, Cursor, ...)"]
    Photos["google-photos-mcp<br/>(companion server)"]
    Files[("Local photo and<br/>digital files")]
    subgraph Server["etsy-seller-mcp (stdio)"]
        Tools["MCP tool handlers<br/>src/mcp.ts"]
        Guards["Safety guards<br/>draft-state check,<br/>confirm: true check"]
        OAuth["OAuth manager<br/>PKCE S256,<br/>single-flight refresh"]
        Mutex["Keyed mutex<br/>src/mutex.ts"]
        Store["Token store<br/>atomic write, mode 600"]
        API["Etsy API client<br/>x-api-key + Bearer"]
    end
    EtsyAuth["Etsy OAuth 2.0<br/>www.etsy.com/oauth/connect<br/>api.etsy.com/v3/public/oauth/token"]
    EtsyAPI["Etsy Open API v3<br/>api.etsy.com/v3/application"]

    Client -- "JSON-RPC over stdin/stdout" --> Tools
    Photos -- "downloads picked photos" --> Files
    Files -- "filePath" --> Tools
    Tools --> Guards
    Guards --> API
    Tools -- "auth tools" --> OAuth
    API -- "valid access token" --> OAuth
    OAuth -- "serialize refresh" --> Mutex
    OAuth -- "read / write tokens" --> Store
    OAuth -- "code exchange, refresh" --> EtsyAuth
    API -- "shop, listings, uploads, orders" --> EtsyAPI
```

A request arrives over stdio. Write tools pass through their guard first: the four draft-only tools that target an existing listing check the listing state, and live-write tools check `confirm`. The API client then asks the OAuth manager for a valid access token, refreshing it under the mutex if needed, and calls the Etsy API.

## Tools

All 27 tools are registered in [`src/mcp.ts`](src/mcp.ts).

### OAuth (3)

| Tool | Description |
| --- | --- |
| `etsy_auth_status` | Reports whether the API key, shared secret, redirect URI, and tokens are configured, plus token expiry, scopes, and shop ID. Never returns secrets or tokens. |
| `etsy_auth_start` | Builds a PKCE (S256) authorization URL and state. Optional `redirectUri` and `scopes` overrides. |
| `etsy_auth_complete` | Requires a present, non-empty `state` that matches the pending session, then exchanges the authorization code (or a pasted `redirectUrl`) for tokens, looks up `user_id` and `shop_id`, and saves the tokens. |

### Read-only (12)

| Tool | Description |
| --- | --- |
| `etsy_get_shop` | Shop details for the authenticated seller. |
| `etsy_list_listings` | Shop listings, filterable by state (`active`, `inactive`, `sold_out`, `draft`, `expired`) with paging and sorting. |
| `etsy_get_listing` | One listing by `listingId`, with optional `includes` such as `Images` or `Inventory`. |
| `etsy_get_listing_images` | All images on a listing. |
| `etsy_get_inventory` | Products, variations, prices, quantities, and SKUs for a listing. |
| `etsy_list_sections` | Shop sections. |
| `etsy_list_shipping_profiles` | Shipping profiles (required for physical listings). |
| `etsy_list_return_policies` | Return policies. |
| `etsy_list_processing_profiles` | Processing profiles (readiness states). |
| `etsy_search_taxonomy` | Loads and caches Etsy's seller taxonomy tree, then searches it by keyword to find `taxonomy_id` values. |
| `etsy_list_receipts` | Orders, filterable by paid, shipped, and canceled status. |
| `etsy_get_receipt` | One order by `receiptId`. |

### Draft-only writes (5)

| Tool | Guard | Description |
| --- | --- | --- |
| `etsy_create_draft_listing` | Creates in `draft` state | Creates a draft listing, which is not visible to buyers and incurs no listing fee until published. Supports `physical` and `download` types. |
| `etsy_update_draft_listing` | Refuses if state is not `draft` | Updates title, description, tags, materials, taxonomy, shipping, and related fields. Cannot change listing state. |
| `etsy_upload_listing_image` | Refuses if state is not `draft` | Uploads a local image (jpg, jpeg, png, gif, webp) as `multipart/form-data`, with optional `rank` (1 is the primary photo) and `altText`. |
| `etsy_upload_listing_file` | Refuses if state is not `draft` | Uploads a local digital file to a download listing as `multipart/form-data`. |
| `etsy_update_draft_inventory` | Refuses if state is not `draft` | Updates products, variations, SKUs, prices, and quantities. |

### Live writes (7, all require `confirm: true`)

| Tool | Effect |
| --- | --- |
| `etsy_publish_listing` | Sets a draft to `active`. Makes it public and incurs Etsy's listing fee. Fails if the listing has no images. |
| `etsy_update_active_listing` | Changes fields on a live or non-draft listing. Visible to buyers immediately. |
| `etsy_deactivate_listing` | Sets a listing to `inactive`, removing it from search and the shop front. |
| `etsy_delete_listing` | Permanently deletes a listing. |
| `etsy_delete_listing_image` | Deletes one image from a listing. |
| `etsy_update_active_inventory` | Changes prices, quantities, variations, and SKUs on a live listing. |
| `etsy_create_receipt_shipment` | Adds tracking to an order, marks it shipped, and emails the buyer. |

Default OAuth scopes: `shops_r`, `listings_r`, `listings_w`, `listings_d`, `transactions_r`, `transactions_w`.

## Pairing with google-photos-mcp

[google-photos-mcp](https://github.com/generelspaz/google-photos-mcp) is a companion MCP server by the same author. Running both gives an end-to-end flow from picking product photos to a draft Etsy listing, with publishing left to a separate, confirmed step:

1. In google-photos-mcp, start a Picker session with `photos_picker_create_session`. The seller selects product photos in Google Photos.
2. Download the selected photos with `photos_picker_download_item`. They land in the download directory, `~/.local/share/google-photos-mcp/downloads` by default.
3. In etsy-seller-mcp, look up the IDs a listing needs with `etsy_search_taxonomy`, `etsy_list_shipping_profiles`, `etsy_list_return_policies`, `etsy_list_sections`, and `etsy_list_processing_profiles`.
4. Create the draft with `etsy_create_draft_listing`.
5. Attach each downloaded photo with `etsy_upload_listing_image`, passing the local path, `rank: 1` for the primary photo, and `altText`. For digital products, attach the deliverable with `etsy_upload_listing_file`.
6. Show the draft summary (title, price, tags, photo count, listing ID) and call `etsy_publish_listing` with `confirm: true` only after the seller approves.

The bundled skill [`skills/etsy-seller/SKILL.md`](skills/etsy-seller/SKILL.md) describes this workflow and the approval rules for agents.

## Etsy app registration

1. Sign in to your Etsy seller account and open [Create a Seller App](https://www.etsy.com/developers/register-seller-app).
2. In [Your Apps](https://www.etsy.com/developers/your-apps), copy the **Keystring** to `ETSY_API_KEY` (it is also the OAuth `client_id`) and the **Shared Secret** to `ETSY_SHARED_SECRET`.
3. Register an exact `https://` callback URL on the app. Etsy rejects `http://` URLs and IP addresses such as `127.0.0.1`. The URL does not need to serve anything. After you click **Grant Access**, the browser redirects to `https://your-callback.example.com/etsy/callback?code=...&state=...`, and you copy that full URL from the address bar into `etsy_auth_complete`.
4. Set `ETSY_REDIRECT_URI` to the exact registered URL.

## Setup

Requires Node.js 20.19 or newer.

```bash
git clone https://github.com/generelspaz/etsy-seller-mcp.git
cd etsy-seller-mcp
npm install
npm run build
```

Set credentials in the environment, or copy `.env.example` to `.env` in the repository root. The launcher `bin/with-env.sh` loads `.env` if it exists, resolves `*_FILE` variables, and ignores unexpanded `${VAR}` placeholders that some MCP hosts pass through.

### MCP client configuration

```json
{
  "mcpServers": {
    "etsy-seller": {
      "command": "bash",
      "args": ["/absolute/path/to/etsy-seller-mcp/bin/launch-mcp.sh"],
      "env": {
        "ETSY_API_KEY": "your-keystring",
        "ETSY_SHARED_SECRET": "your-shared-secret",
        "ETSY_REDIRECT_URI": "https://your-callback.example.com/etsy/callback"
      }
    }
  }
}
```

The repository also includes `mcp.json`, a plugin manifest that references the same launcher with relative paths.

### Authorize

1. Call `etsy_auth_start` and open the returned `authUrl` in a browser signed in to your Etsy seller account.
2. Click **Grant Access**.
3. Copy the full redirected URL (`https://...?code=...&state=...`) from the address bar and pass it to `etsy_auth_complete` as `redirectUrl`.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `ETSY_API_KEY` | Etsy app keystring, also the OAuth client ID | none |
| `ETSY_SHARED_SECRET` | Etsy app shared secret | none |
| `ETSY_REDIRECT_URI` | Exact `https://` callback URL registered on the app | none |
| `ETSY_API_KEY_FILE` | File containing the keystring | none |
| `ETSY_SHARED_SECRET_FILE` | File containing the shared secret | none |
| `ETSY_REDIRECT_URI_FILE` | File containing the redirect URI | none |
| `ETSY_SHOP_ID` | Default shop ID | discovered with `GET /v3/application/users/me` |
| `ETSY_TOKEN_FILE` | OAuth token file path | `~/.config/etsy-seller-mcp/tokens.json` |

Token file paths must be absolute. A leading `~` is not expanded.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm run build       # compile src/ to dist/
npm test            # node:test suites via tsx, including a live stdio smoke test
npm run mcp         # run the server from source with tsx
```

Run `npm run build` before `npm test`, because the smoke test launches the compiled server through `bin/launch-mcp.sh`.

The tests mock Etsy's HTTP endpoints, so they need no credentials and make no network calls. They cover PKCE state validation, including strict `state` checks in `etsy_auth_complete`, the single-flight refresh under concurrent requests, the draft-state guards on draft edits and uploads, the `confirm: true` checks, multipart uploads, taxonomy caching, token file permissions, and config loading. The smoke test starts the server, checks that all 27 tools are registered, and calls `etsy_auth_status`.

## Layout

```
bin/            launcher scripts (env loading, build check)
src/            MCP server, OAuth manager, Etsy API client, token store, mutex
src/*.test.ts   unit tests and stdio smoke test
skills/         agent skill describing the tool workflows
mcp.json        plugin MCP server manifest
plugin.json     plugin manifest
```

## License

[MIT](LICENSE)

> The term 'Etsy' is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified by Etsy, Inc.
