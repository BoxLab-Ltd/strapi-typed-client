# strapi-typed-client

[![npm version](https://img.shields.io/npm/v/strapi-typed-client.svg)](https://www.npmjs.com/package/strapi-typed-client) [![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/BoxLab-Ltd/strapi-typed-client) [![GitMCP](https://img.shields.io/endpoint?url=https://gitmcp.io/badge/BoxLab-Ltd/strapi-typed-client)](https://gitmcp.io/BoxLab-Ltd/strapi-typed-client)

Automatic TypeScript type generation and a fully typed API client for **Strapi v5**. Install a Strapi plugin, run a single CLI command, and get clean TypeScript interfaces plus a ready-to-use fetch client with full autocomplete.

**[Documentation](https://boxlab-ltd.github.io/strapi-typed-client/)**

## Quick Start

### 1. Install

```bash
npm install strapi-typed-client
```

### 2. Enable the Strapi plugin

```typescript
// config/plugins.ts
export default {
    'strapi-typed-client': {
        enabled: true,
    },
}
```

### 3. Generate types

Scaffold the workflow (adds `strapi:generate` / `strapi:check` scripts to your `package.json`), then generate into your source tree and commit the result:

```bash
npx strapi-types init
npm run strapi:generate
```

Or run the generator directly:

```bash
npx strapi-types generate --url http://localhost:1337 --output ./src/strapi
```

Committed types survive reinstalls and show up as reviewable diffs.

### 4. Use

```typescript
import { StrapiClient } from '@/strapi'

const strapi = new StrapiClient({
    baseURL: 'http://localhost:1337',
})

const articles = await strapi.articles.find({
    filters: { title: { $contains: 'hello' } },
    populate: { category: true, cover: true },
})

articles[0].category.name // fully typed
```

## Features

- Clean, flat TypeScript interfaces from your Strapi schema
- Typed API client — `find`, `findOne`, `create`, `update`, `delete`
- Built-in upload plugin support — `client.upload.upload/find/findOne/destroy`
- Built-in i18n support — `client.i18n.locales()` for the configured locales
- Routes of other installed plugins — `client.navigation.render('main')`, typed from the route's Zod schemas where the plugin declares them
- Typed errors with `isStrapiErrorOf` for discriminated narrowing
- Session auth (Strapi 5.43+ `jwtManagement: 'refresh'`) — auto-detected, with transparent token refresh
- Automatic type inference for `populate` — no manual casting, relation counts included (`{ count: true }`)
- Nested populate with unlimited depth
- Separate Input types for create/update (relations as IDs)
- Optional Zod 4 validators for every create/update input (`--validation zod`) — same rules as the live Strapi API
- Creator fields — `createdBy` / `updatedBy` for content types that set `populateCreatorFields`
- DynamicZone support with union types
- Components and nested components
- Entity-specific filter types
- Next.js integration (`withStrapiTypes`, cache, revalidate, tags)
- Schema hashing — skips regeneration when nothing changed
- Framework-agnostic — works with any TypeScript project

## Split types for large schemas

`--split-types` writes one types file per collection and component category (`base.ts`, `collections/*.ts`) behind the same `types` barrel, so existing imports keep working while editor performance, diffs and CODEOWNERS get finer-grained. See [Generated types](https://boxlab-ltd.github.io/strapi-typed-client/reference/generated-types#split-types).

## Runtime validation (Zod)

Add `--validation zod` and the generator also writes `validation.ts`: a [Zod 4](https://zod.dev) schema for every create/update input, generated from the same model as the TS types, so the two can't drift. Install `zod` in your app first:

```bash
npm install zod
npx strapi-types generate --output ./src/strapi --validation zod
```

```typescript
import { ArticleCreateInputSchema } from '@/strapi/validation'

const parsed = ArticleCreateInputSchema.safeParse(formData)
if (parsed.success) await strapi.articles.create(parsed.data)
```

The rules mirror what a live Strapi 5 actually enforces — required fields, lengths, ranges, patterns, enumerations, unknown keys, dynamic-zone blocks — so it rejects payloads Strapi would reject for their shape; what it can't know, like a `unique` value already taken or a missing relation target, still comes back from Strapi. Later runs keep the mode, and the schemas stay out of the client barrel so zod never lands in a bundle that doesn't import them. See [Runtime validation](https://boxlab-ltd.github.io/strapi-typed-client/guide/input-types#runtime-validation-zod).

## Session auth (Strapi 5.43+)

When your backend runs users-permissions with `jwtManagement: 'refresh'` (short-lived access JWT + rotating refresh token in an httpOnly cookie), the generator detects it automatically and bakes the session flow into the client — no config needed:

```typescript
const strapi = new StrapiClient({
    baseURL: 'http://localhost:1337',
    credentials: 'include', // let the refresh cookie travel
})

await strapi.auth.login({ identifier, password }) // access token kept in memory
await strapi.auth.refresh() // bootstrap the session on page load
await strapi.articles.find() // expired token? refreshed & retried transparently
await strapi.auth.logout() // revoke the session server-side
```

After a page reload the access token is gone from memory while the refresh cookie is still alive. If your app knows a session cookie exists, call `auth.refresh()` before the first requests: requests started while that refresh is in flight are held automatically and go out with the fresh token (or anonymously, if the refresh fails). As a fallback, on a 401 — or a 403 from an anonymous request, which is what Strapi actually answers when a protected route is hit with no credentials — the client performs a single-flight `POST /api/auth/refresh` and retries the request once; a dead session surfaces the original error. The flow is browser-only (server-side code keeps using API tokens) and steps aside whenever you manage the `Authorization` header yourself. Legacy backends are untouched — the generated client behaves exactly as before. See [Authentication](https://boxlab-ltd.github.io/strapi-typed-client/advanced/authentication) for details.

## Requirements

- **Strapi v5**
- **Node.js >= 22**

## Documentation

Full documentation is available at **[boxlab-ltd.github.io/strapi-typed-client](https://boxlab-ltd.github.io/strapi-typed-client/)**:

- [Getting Started](https://boxlab-ltd.github.io/strapi-typed-client/guide/getting-started) — installation, plugin setup, first generation
- [CLI Commands](https://boxlab-ltd.github.io/strapi-typed-client/guide/cli) — generate, check, watch
- [Client Usage](https://boxlab-ltd.github.io/strapi-typed-client/guide/client) — CRUD operations, error handling
- [Populate](https://boxlab-ltd.github.io/strapi-typed-client/guide/populate) — type inference, nested populate
- [Filtering & Sorting](https://boxlab-ltd.github.io/strapi-typed-client/guide/filtering) — filters, pagination, field selection
- [Next.js Integration](https://boxlab-ltd.github.io/strapi-typed-client/guide/nextjs) — auto-generation, cache options
- [Plugin Config](https://boxlab-ltd.github.io/strapi-typed-client/advanced/plugin-config) — requireAuth, endpoints, schema hashing
- [API Reference](https://boxlab-ltd.github.io/strapi-typed-client/reference/api) — full StrapiClient API

## Use with AI tools

The docs are published in agent-friendly formats so AI coding assistants answer questions about this library accurately:

- **llms.txt** — [`/llms.txt`](https://boxlab-ltd.github.io/strapi-typed-client/llms.txt) and [`/llms-full.txt`](https://boxlab-ltd.github.io/strapi-typed-client/llms-full.txt). Add the docs root `https://boxlab-ltd.github.io/strapi-typed-client/` to Cursor (`@Docs`), Continue (`@docs`), or any tool that indexes docs by URL.
- **context7** — indexed at [`/boxlab-ltd/strapi-typed-client`](https://context7.com/boxlab-ltd/strapi-typed-client); the docs site also embeds the context7 chat widget.
- **GitMCP** — point any MCP-capable agent at `https://gitmcp.io/BoxLab-Ltd/strapi-typed-client`:

    ```json
    {
        "mcpServers": {
            "strapi-typed-client": {
                "url": "https://gitmcp.io/BoxLab-Ltd/strapi-typed-client"
            }
        }
    }
    ```

- **DeepWiki** — browse or query the auto-generated wiki at [deepwiki.com/BoxLab-Ltd/strapi-typed-client](https://deepwiki.com/BoxLab-Ltd/strapi-typed-client), or connect its MCP at `https://mcp.deepwiki.com/mcp`.

## Issues & Contributing

Found a bug or have a feature request? [Open an issue](https://github.com/BoxLab-Ltd/strapi-typed-client/issues) on GitHub.

Pull requests are welcome — please open an issue first to discuss what you'd like to change.

## Support

The project is MIT-licensed and free to use. If it saved your team time, there are [a few ways to support it](https://boxlab-ltd.github.io/strapi-typed-client/support) — starring the repo, reporting bugs, or a donation. Teams that need priority fixes or help with integration can reach commercial support at [oss@dearonski.com](mailto:oss@dearonski.com).

## License

MIT
