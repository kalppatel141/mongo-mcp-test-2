# MongoDB MCP + Auth0 OAuth + Railway

This project exposes a **read-only MongoDB MCP server** over HTTPS, secured with Auth0-issued OAuth access tokens.

## What this server provides

- MCP endpoint at `/mcp` (streamable HTTP)
- One read-only tool: `find_documents`
- OAuth-protected resource metadata for Claude connector discovery:
  - `/.well-known/oauth-protected-resource`
  - `/.well-known/openid-configuration` (redirects to Auth0)

## 1) Auth0 setup

Create two resources in Auth0:

1. **API** (for access tokens)
   - Name: `Mongo MCP API`
   - Identifier (Audience): `https://YOUR_RAILWAY_DOMAIN/mcp`
   - Signing algorithm: `RS256`

2. **Application** (Machine to Machine or Regular Web App used for obtaining token outside Claude API flow)
   - Authorize it for the API above.

For Claude connector compatibility, add these callback URLs in the relevant Auth0 application:

- `https://claude.ai/api/mcp/auth_callback`
- `https://claude.com/api/mcp/auth_callback`

Also add your Railway domain where required by Auth0 (Allowed Web Origins / Allowed Origins).

## 2) MongoDB read-only user

Create a MongoDB user with read-only permission on one database/collection.

Example Mongo role:

- Role: `read`
- Database: your target database

Use this user in `MONGODB_URI`.

## 3) Local run

```bash
npm install
cp .env.example .env
npm run dev
```

Set values in `.env`:

- `MCP_BASE_URL` = local/public URL of this service
- `MONGODB_URI`, `MONGODB_DATABASE`, `MONGODB_COLLECTION`
- `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`

## 4) Deploy to Railway

1. Push this project to GitHub.
2. In Railway, create a new service from that repo.
3. Add environment variables from `.env.example`.
4. Ensure `MCP_BASE_URL` is your generated Railway public domain.
5. Deploy and verify:
   - `GET /health`
   - `GET /.well-known/oauth-protected-resource`

## 5) Use with Claude

### Option A: Claude API MCP connector

Obtain an Auth0 access token (audience must match `AUTH0_AUDIENCE`) and pass it as `authorization_token` in your MCP server config.

### Option B: Claude.ai connector OAuth flow

Claude discovers OAuth metadata from:

- `WWW-Authenticate` response header on `/mcp`
- `/.well-known/oauth-protected-resource`
- Auth0 `/.well-known/openid-configuration`

The callbacks listed earlier must be configured in Auth0.

## Tool contract

### `find_documents`

Inputs:

- `filter` (object, optional)
- `projection` (object with 0/1 fields, optional)
- `sort` (object with 1/-1 fields, optional)
- `limit` (int, default from env)

Output:

- JSON string with `count` and `documents`.

## Security notes

- This server performs **read-only** MongoDB operations (`find` only).
- Use a read-only MongoDB user and strong network restrictions.
- Never commit `.env`.
