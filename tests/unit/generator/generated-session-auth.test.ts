import {
    describe,
    it,
    expect,
    beforeAll,
    afterAll,
    afterEach,
    vi,
} from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { Generator } from '../../../src/generator/index.js'
import { mockSchema } from './fixtures/mock-schema.js'

/**
 * Runtime behaviour of the users-permissions session flow (jwtManagement:
 * 'refresh'): Bearer from the in-memory session, single-flight refresh on 401
 * with one retry, dead-session handling, the SSR guard, and — critically —
 * that a legacy-generated client changes nothing at all.
 */

interface Captured {
    url: string
    init: RequestInit
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    })
}

function unauthorized(): Response {
    return json(
        {
            error: {
                status: 401,
                name: 'UnauthorizedError',
                message: 'Missing or invalid credentials',
            },
        },
        401,
    )
}

function forbidden(): Response {
    return json(
        {
            error: {
                status: 403,
                name: 'ForbiddenError',
                message: 'Forbidden',
            },
        },
        403,
    )
}

function authHeader(init: RequestInit): string | undefined {
    const h = init.headers as Record<string, string> | undefined
    if (!h) return undefined
    const key = Object.keys(h).find(k => k.toLowerCase() === 'authorization')
    return key ? h[key] : undefined
}

/**
 * Fake backend mirroring Strapi's real content-API auth semantics: an
 * anonymous request to a protected route authenticates as the public role
 * and gets 403 ForbiddenError (never 401); a provided-but-invalid Bearer
 * gets 401 UnauthorizedError; a Bearer from `forbidTokens` is authenticated
 * but lacks the permission — an honest 403. /api/auth/refresh is scripted
 * per test.
 */
function fakeBackend(opts: {
    validTokens?: string[]
    forbidTokens?: string[]
    refresh?: (init: RequestInit) => Response | Promise<Response>
    login?: () => Response
}): { fetch: typeof fetch; calls: Captured[]; refreshCalls: () => number } {
    const calls: Captured[] = []
    const valid = new Set(opts.validTokens ?? [])
    const noPermission = new Set(opts.forbidTokens ?? [])
    const fn = async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url)
        const i = init ?? {}
        calls.push({ url: u, init: i })
        if (u.endsWith('/api/auth/refresh')) {
            if (!opts.refresh) return unauthorized()
            return opts.refresh(i)
        }
        if (u.endsWith('/api/auth/local')) {
            return opts.login ? opts.login() : unauthorized()
        }
        if (u.endsWith('/api/auth/logout')) {
            return json({ ok: true })
        }
        const bearer = authHeader(i)
        if (!bearer) return forbidden()
        const token = bearer.replace('Bearer ', '')
        if (noPermission.has(token)) return forbidden()
        if (valid.has(token)) return json({ data: [] })
        return unauthorized()
    }
    return {
        fetch: fn as unknown as typeof fetch,
        calls,
        refreshCalls: () =>
            calls.filter(c => c.url.endsWith('/api/auth/refresh')).length,
    }
}

describe('generated client session-auth runtime behaviour', () => {
    let refreshDir: string
    let legacyDir: string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let RefreshClient: new (config: any) => any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let LegacyClient: new (config: any) => any

    beforeAll(async () => {
        refreshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strapi-types-sa-'))
        legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strapi-types-sl-'))
        await new Generator(refreshDir).generate(mockSchema, {
            endpoints: [],
            format: 'js',
            typecheck: true,
            authMode: 'refresh',
        })
        await new Generator(legacyDir).generate(mockSchema, {
            endpoints: [],
            format: 'js',
            typecheck: true,
            authMode: 'legacy',
        })
        RefreshClient = (
            await import(pathToFileURL(path.join(refreshDir, 'index.js')).href)
        ).StrapiClient
        LegacyClient = (
            await import(pathToFileURL(path.join(legacyDir, 'index.js')).href)
        ).StrapiClient
    }, 60_000)

    afterAll(() => {
        fs.rmSync(refreshDir, { recursive: true, force: true })
        fs.rmSync(legacyDir, { recursive: true, force: true })
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    const inBrowser = () => vi.stubGlobal('window', {})

    it('login stores the access token and sends it as Bearer afterwards', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['A'],
            login: () => json({ jwt: 'A', user: { id: 1 } }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await client.items.find()
        const last = backend.calls[backend.calls.length - 1]
        expect(last.url).toBe('http://x/api/items')
        expect(authHeader(last.init)).toBe('Bearer A')
    })

    it('bootstrap: an anonymous 403 refreshes once, retries, and does not surface the absorbed error', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['B'],
            refresh: () => json({ jwt: 'B' }),
        })
        const errors: unknown[] = []
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            onError: (e: unknown) => {
                errors.push(e)
            },
        })
        const result = await client.items.find()
        expect(result).toEqual([])
        expect(backend.refreshCalls()).toBe(1)
        const urls = backend.calls.map(c => c.url)
        expect(urls).toEqual([
            'http://x/api/items',
            'http://x/api/auth/refresh',
            'http://x/api/items',
        ])
        expect(authHeader(backend.calls[2].init)).toBe('Bearer B')
        expect(errors).toEqual([])
    })

    it('N parallel bootstrap 403s share a single-flight refresh', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['B'],
            refresh: async () => {
                await new Promise(r => setTimeout(r, 20))
                return json({ jwt: 'B' })
            },
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        const results = await Promise.all([
            client.items.find(),
            client.items.find(),
            client.items.find(),
        ])
        expect(results).toEqual([[], [], []])
        expect(backend.refreshCalls()).toBe(1)
        // 3 initial 401s + 1 refresh + 3 retries
        expect(backend.calls.length).toBe(7)
    })

    it('dead session: failed refresh clears the tokens and rethrows the original 401', async () => {
        inBrowser()
        const backend = fakeBackend({
            login: () => json({ jwt: 'expired', user: { id: 1 } }),
            refresh: () => unauthorized(),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await expect(client.items.find()).rejects.toMatchObject({
            name: 'StrapiError',
            status: 401,
        })
        expect(backend.refreshCalls()).toBe(1)
        // the session was dropped — the next request goes out anonymous
        await client.items.find().catch(() => undefined)
        const anon = backend.calls.filter(c => c.url.endsWith('/api/items'))[1]
        expect(authHeader(anon.init)).toBeUndefined()
    })

    it('an honest 403 under the session Bearer passes through untouched (no refresh)', async () => {
        inBrowser()
        const backend = fakeBackend({
            // 'A' authenticates fine but lacks the permission for the route
            forbidTokens: ['A'],
            login: () => json({ jwt: 'A', user: { id: 1 } }),
            refresh: () => json({ jwt: 'A' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 403,
        })
        expect(backend.refreshCalls()).toBe(0)
    })

    it('an honest 403 under a static config token passes through untouched', async () => {
        inBrowser()
        const backend = fakeBackend({
            forbidTokens: ['T'],
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            token: 'T',
        })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 403,
        })
        expect(backend.refreshCalls()).toBe(0)
    })

    it('retries only once: a 401 after a successful refresh is surfaced', async () => {
        inBrowser()
        const backend = fakeBackend({
            // 'B' is never valid for /api/items → the retry fails again
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 401,
        })
        expect(backend.refreshCalls()).toBe(1)
    })

    it('SSR guard: in Node (no window) a bootstrap 403 never triggers a refresh', async () => {
        const backend = fakeBackend({
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 403,
        })
        expect(backend.refreshCalls()).toBe(0)
    })

    it('non-httpOnly: refreshToken from login is sent in the refresh body and rotated', async () => {
        inBrowser()
        const seenBodies: unknown[] = []
        const backend = fakeBackend({
            validTokens: ['B', 'C'],
            login: () =>
                json({ jwt: 'stale', user: { id: 1 }, refreshToken: 'R1' }),
            refresh: init => {
                seenBodies.push(JSON.parse(String(init.body)))
                return seenBodies.length === 1
                    ? json({ jwt: 'stale2', refreshToken: 'R2' })
                    : json({ jwt: 'C' })
            },
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        // two explicit refreshes: the first must send R1, the second the rotated R2
        await client.auth.refresh()
        await client.auth.refresh()
        expect(seenBodies).toEqual([
            { refreshToken: 'R1' },
            { refreshToken: 'R2' },
        ])
    })

    it('auth.refresh() bootstraps a cookie-based session', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['B'],
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            credentials: 'include',
        })
        await expect(client.auth.refresh()).resolves.toBe(true)
        // the refresh call itself must carry credentials for the cookie
        expect(
            (backend.calls[0].init as { credentials?: string }).credentials,
        ).toBe('include')
        await client.items.find()
        expect(authHeader(backend.calls[1].init)).toBe('Bearer B')
    })

    it('auth.refresh() resolves false when there is no live session', async () => {
        inBrowser()
        const backend = fakeBackend({})
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await expect(client.auth.refresh()).resolves.toBe(false)
    })

    it('logout posts to /api/auth/logout with the in-memory refreshToken and clears the session', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['A'],
            login: () =>
                json({ jwt: 'A', user: { id: 1 }, refreshToken: 'R1' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await client.auth.logout()
        const logoutCall = backend.calls.find(c =>
            c.url.endsWith('/api/auth/logout'),
        )
        expect(logoutCall).toBeDefined()
        expect(JSON.parse(String(logoutCall!.init.body))).toEqual({
            refreshToken: 'R1',
        })
        await client.items.find().catch(() => undefined)
        const after = backend.calls[backend.calls.length - 1]
        expect(authHeader(after.init)).toBeUndefined()
    })

    it('legacy client: login does not attach Bearer and an anonymous 403 never triggers a refresh', async () => {
        inBrowser()
        const backend = fakeBackend({
            login: () => json({ jwt: 'A', user: { id: 1 } }),
        })
        const client = new LegacyClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 403,
        })
        expect(backend.refreshCalls()).toBe(0)
        const find = backend.calls.find(c => c.url.endsWith('/api/items'))!
        expect(authHeader(find.init)).toBeUndefined()
    })

    it('legacy client: auth.refresh is absent and logout stays the client-side alias', async () => {
        const backend = fakeBackend({})
        const client = new LegacyClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            token: 't',
        })
        expect(client.auth.refresh).toBeUndefined()
        await client.auth.logout()
        expect(backend.calls).toEqual([])
        expect(client.setToken).toBeDefined()
    })

    it('config.authMode: "refresh" enables the flow on a legacy-generated client', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['B'],
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new LegacyClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            authMode: 'refresh',
        })
        const result = await client.items.find()
        expect(result).toEqual([])
        expect(backend.refreshCalls()).toBe(1)
    })

    it('config.authMode: "legacy" disables the flow on a refresh-generated client', async () => {
        inBrowser()
        const backend = fakeBackend({
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            authMode: 'legacy',
        })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 403,
        })
        expect(backend.refreshCalls()).toBe(0)
    })

    it('dead-session latch: a rejected refresh silences the auto-flow on later bootstrap 403s', async () => {
        inBrowser()
        const backend = fakeBackend({
            refresh: () => unauthorized(),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await expect(client.items.find()).rejects.toMatchObject({ status: 403 })
        expect(backend.refreshCalls()).toBe(1)
        // the second bootstrap 403 must not re-hit /api/auth/refresh
        await expect(client.items.find()).rejects.toMatchObject({ status: 403 })
        expect(backend.refreshCalls()).toBe(1)
    })

    it('a new login lifts the latch', async () => {
        inBrowser()
        let sessionAlive = false
        const backend = fakeBackend({
            validTokens: ['B'],
            login: () => {
                sessionAlive = true
                return json({ jwt: 'stale', user: { id: 1 } })
            },
            refresh: () => (sessionAlive ? json({ jwt: 'B' }) : unauthorized()),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await expect(client.items.find()).rejects.toMatchObject({ status: 403 })
        expect(backend.refreshCalls()).toBe(1) // latched
        await client.auth.login({ identifier: 'u', password: 'p' })
        // stale access token → 401 → the flow is allowed to refresh again
        const result = await client.items.find()
        expect(result).toEqual([])
        expect(backend.refreshCalls()).toBe(2)
    })

    it('explicit auth.refresh() goes through the latch and lifts it on success', async () => {
        inBrowser()
        let sessionAlive = false
        const backend = fakeBackend({
            validTokens: ['B'],
            refresh: () => (sessionAlive ? json({ jwt: 'B' }) : unauthorized()),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await expect(client.items.find()).rejects.toMatchObject({ status: 403 })
        expect(backend.refreshCalls()).toBe(1) // latched
        sessionAlive = true // e.g. the user logged in from another tab
        await expect(client.auth.refresh()).resolves.toBe(true)
        const result = await client.items.find()
        expect(result).toEqual([])
    })

    it('logout parks the auto-flow: no cookie resurrection after signing out', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['A'],
            login: () => json({ jwt: 'A', user: { id: 1 } }),
            refresh: () => json({ jwt: 'A' }), // cookie is still alive
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await client.auth.logout()
        // a bootstrap 403 must NOT silently resurrect the session via the cookie
        await expect(client.items.find()).rejects.toMatchObject({ status: 403 })
        expect(backend.refreshCalls()).toBe(0)
    })

    it('a 5xx refresh is transient: no latch, tokens survive', async () => {
        inBrowser()
        const refreshBodies: unknown[] = []
        const backend = fakeBackend({
            login: () =>
                json({ jwt: 'stale', user: { id: 1 }, refreshToken: 'R1' }),
            refresh: init => {
                refreshBodies.push(JSON.parse(String(init.body)))
                return json({ error: { status: 500 } }, 500)
            },
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await expect(client.items.find()).rejects.toMatchObject({ status: 401 })
        await expect(client.items.find()).rejects.toMatchObject({ status: 401 })
        // both 401s were allowed to try, and the refreshToken was not dropped
        expect(refreshBodies).toEqual([
            { refreshToken: 'R1' },
            { refreshToken: 'R1' },
        ])
    })

    it('race: a late refresh success does not resurrect a session cleared by logout()', async () => {
        inBrowser()
        let releaseRefresh!: (r: Response) => void
        const held = new Promise<Response>(res => {
            releaseRefresh = res
        })
        const backend = fakeBackend({
            refresh: () => held,
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        // an anonymous bootstrap 403 starts a refresh that stays in flight...
        const pending = client.items.find()
        await new Promise(r => setTimeout(r, 10))
        // ...the user signs out while it is on the wire...
        await client.auth.logout()
        // ...then the refresh resolves successfully — too late, logout won.
        releaseRefresh(json({ jwt: 'NEW' }))
        await expect(pending).rejects.toMatchObject({ status: 403 })
        // the signed-out client must stay signed out: no Bearer, no re-refresh
        await client.items.find().catch(() => undefined)
        const after = backend.calls[backend.calls.length - 1]
        expect(after.url).toBe('http://x/api/items')
        expect(authHeader(after.init)).toBeUndefined()
        expect(backend.refreshCalls()).toBe(1)
    })

    it('race: a late failing refresh does not wipe a login that happened meanwhile', async () => {
        inBrowser()
        let releaseRefresh!: (r: Response) => void
        const held = new Promise<Response>(res => {
            releaseRefresh = res
        })
        const backend = fakeBackend({
            validTokens: ['A'],
            login: () => json({ jwt: 'A', user: { id: 1 } }),
            refresh: () => held,
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        // an anonymous bootstrap 403 starts a refresh that stays in flight...
        const pending = client.items.find()
        await new Promise(r => setTimeout(r, 10))
        // ...the user logs in while it is on the wire...
        await client.auth.login({ identifier: 'u', password: 'p' })
        // ...then the stale refresh gets rejected — it must not clobber the login.
        releaseRefresh(unauthorized())
        // the held request even recovers: the login's token authorizes its retry
        await expect(pending).resolves.toEqual([])
        const result = await client.items.find()
        expect(result).toEqual([])
        const last = backend.calls[backend.calls.length - 1]
        expect(authHeader(last.init)).toBe('Bearer A')
        expect(backend.refreshCalls()).toBe(1)
    })

    it('a lowercase authorization header from onRequest wins cleanly (no dual header, no refresh)', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['HOOK', 'A'],
            login: () => json({ jwt: 'A', user: { id: 1 } }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            onRequest: (req: { headers: Record<string, string> }) => {
                req.headers['authorization'] = 'Bearer HOOK'
            },
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await client.items.find()
        const find = backend.calls[backend.calls.length - 1]
        const authKeys = Object.keys(
            find.init.headers as Record<string, string>,
        ).filter(k => k.toLowerCase() === 'authorization')
        // exactly one spelling reaches the wire, and it is the hook's
        expect(authKeys).toEqual(['authorization'])
        expect(authHeader(find.init)).toBe('Bearer HOOK')
        expect(backend.refreshCalls()).toBe(0)
    })

    it('in Node an explicit refresh() reports the result but persists nothing', async () => {
        // no window stub — server environment
        const refreshBodies: unknown[] = []
        const backend = fakeBackend({
            refresh: init => {
                refreshBodies.push(
                    init.body ? JSON.parse(String(init.body)) : null,
                )
                return json({ jwt: 'B', refreshToken: 'R9' })
            },
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await expect(client.auth.refresh()).resolves.toBe(true)
        // nothing stored: the next refresh body is still empty (no R9)...
        await client.auth.refresh()
        expect(refreshBodies).toEqual([null, null])
        // ...and requests stay anonymous
        await client.items.find().catch(() => undefined)
        const find = backend.calls[backend.calls.length - 1]
        expect(authHeader(find.init)).toBeUndefined()
    })

    it('in Node login() does not capture the session (no silent shared-instance mutation)', async () => {
        // no window stub — server environment
        const backend = fakeBackend({
            validTokens: ['A'],
            login: () => json({ jwt: 'A', user: { id: 1 } }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
        })
        await client.auth.login({ identifier: 'u', password: 'p' })
        await client.items.find().catch(() => undefined)
        const find = backend.calls.find(c => c.url.endsWith('/api/items'))!
        expect(authHeader(find.init)).toBeUndefined()
    })

    it('an onRequest hook that sets Authorization takes ownership: no auto-refresh', async () => {
        inBrowser()
        const backend = fakeBackend({
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            onRequest: (req: { headers: Record<string, string> }) => {
                req.headers['Authorization'] = 'Bearer from-hook'
            },
        })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 401,
        })
        expect(backend.refreshCalls()).toBe(0)
    })

    it('a 401 under a static config token is not the session flow’s business', async () => {
        inBrowser()
        const backend = fakeBackend({
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            token: 'stale-api-token',
        })
        await expect(client.items.find()).rejects.toMatchObject({
            status: 401,
        })
        expect(backend.refreshCalls()).toBe(0)
    })

    it('onRequest runs for the refresh request itself (infrastructure headers reach it)', async () => {
        inBrowser()
        const backend = fakeBackend({
            refresh: () => json({ jwt: 'B' }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            onRequest: (req: { headers: Record<string, string> }) => {
                req.headers['X-Tenant'] = 't1'
            },
        })
        await expect(client.auth.refresh()).resolves.toBe(true)
        const refreshCall = backend.calls.find(c =>
            c.url.endsWith('/api/auth/refresh'),
        )!
        const headers = refreshCall.init.headers as Record<string, string>
        expect(headers['X-Tenant']).toBe('t1')
        // the session flow never attaches Authorization to its own refresh
        expect(headers['Authorization']).toBeUndefined()
    })

    it('session token wins over the static config token in refresh mode', async () => {
        inBrowser()
        const backend = fakeBackend({
            validTokens: ['A', 'static'],
            login: () => json({ jwt: 'A', user: { id: 1 } }),
        })
        const client = new RefreshClient({
            baseURL: 'http://x',
            fetch: backend.fetch,
            token: 'static',
        })
        await client.items.find()
        expect(authHeader(backend.calls[0].init)).toBe('Bearer static')
        await client.auth.login({ identifier: 'u', password: 'p' })
        await client.items.find()
        const last = backend.calls[backend.calls.length - 1]
        expect(authHeader(last.init)).toBe('Bearer A')
    })

    describe('requests started while a refresh is in flight', () => {
        function heldRefresh(): {
            refresh: () => Promise<Response>
            release: (r: Response) => void
        } {
            let release!: (r: Response) => void
            const held = new Promise<Response>(res => {
                release = res
            })
            return { refresh: () => held, release }
        }
        const tick = () => new Promise(r => setTimeout(r, 10))
        const itemCalls = (calls: Captured[]) =>
            calls.filter(c => c.url.startsWith('http://x/api/items'))

        it('wait for the bootstrap refresh and go out with the new Bearer', async () => {
            inBrowser()
            const gate = heldRefresh()
            const backend = fakeBackend({
                validTokens: ['B'],
                refresh: gate.refresh,
            })
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            const bootstrap = client.auth.refresh()
            const pending = Promise.all([
                client.items.find(),
                client.items.find(),
                client.auth.me(),
            ])
            await tick()
            expect(backend.calls.map(c => c.url)).toEqual([
                'http://x/api/auth/refresh',
            ])
            gate.release(json({ jwt: 'B' }))
            await expect(bootstrap).resolves.toBe(true)
            await expect(pending).resolves.toEqual([[], [], { data: [] }])
            expect(backend.refreshCalls()).toBe(1)
            const sent = backend.calls.slice(1)
            expect(sent).toHaveLength(3)
            for (const c of sent) expect(authHeader(c.init)).toBe('Bearer B')
        })

        it('onRequest runs after the hold and sees the refreshed Bearer', async () => {
            inBrowser()
            const gate = heldRefresh()
            const backend = fakeBackend({
                validTokens: ['B'],
                refresh: gate.refresh,
            })
            const seen: (string | undefined)[] = []
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
                onRequest: (req: {
                    url: string
                    headers: Record<string, string>
                }) => {
                    if (req.url.includes('/api/items'))
                        seen.push(req.headers['Authorization'])
                },
            })
            void client.auth.refresh()
            const pending = client.items.find()
            await tick()
            expect(seen).toEqual([])
            gate.release(json({ jwt: 'B' }))
            await pending
            expect(seen).toEqual(['Bearer B'])
        })

        it('a failed refresh lets them go out anonymously, with no second refresh', async () => {
            inBrowser()
            const gate = heldRefresh()
            const backend = fakeBackend({ refresh: gate.refresh })
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            const bootstrap = client.auth.refresh()
            const pending = Promise.allSettled([
                client.items.find(),
                client.items.find(),
            ])
            await tick()
            expect(itemCalls(backend.calls)).toHaveLength(0)
            gate.release(unauthorized())
            await expect(bootstrap).resolves.toBe(false)
            const results = await pending
            for (const r of results) {
                expect(r).toMatchObject({
                    status: 'rejected',
                    reason: { status: 403 },
                })
            }
            expect(backend.refreshCalls()).toBe(1)
            for (const c of itemCalls(backend.calls))
                expect(authHeader(c.init)).toBeUndefined()
        })

        it('a transient refresh failure releases them anonymously too', async () => {
            inBrowser()
            const gate = heldRefresh()
            let refreshes = 0
            const backend = fakeBackend({
                refresh: () => {
                    refreshes++
                    return refreshes === 1
                        ? gate.refresh()
                        : json({ error: { status: 503 } }, 503)
                },
            })
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            void client.auth.refresh()
            const pending = client.items.find()
            await tick()
            gate.release(json({ error: { status: 503 } }, 503))
            await expect(pending).rejects.toMatchObject({ status: 403 })
            expect(authHeader(itemCalls(backend.calls)[0].init)).toBeUndefined()
        })

        it('a request carrying its own Authorization does not wait', async () => {
            inBrowser()
            const gate = heldRefresh()
            const backend = fakeBackend({
                validTokens: ['MINE'],
                refresh: gate.refresh,
            })
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            void client.auth.refresh()
            await expect(
                client.items.find(undefined, {
                    headers: { authorization: 'Bearer MINE' },
                }),
            ).resolves.toEqual([])
            gate.release(json({ jwt: 'B' }))
        })

        it('login and logout are not held behind the refresh', async () => {
            inBrowser()
            const gate = heldRefresh()
            const backend = fakeBackend({
                validTokens: ['A'],
                login: () => json({ jwt: 'A', user: { id: 1 } }),
                refresh: gate.refresh,
            })
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            void client.auth.refresh()
            await client.auth.login({ identifier: 'u', password: 'p' })
            await client.items.find()
            await client.auth.logout()
            expect(backend.calls.map(c => c.url)).toEqual([
                'http://x/api/auth/refresh',
                'http://x/api/auth/local',
                'http://x/api/items',
                'http://x/api/auth/logout',
            ])
            gate.release(json({ jwt: 'B' }))
        })

        it('no refresh in flight: a request goes out at once', async () => {
            inBrowser()
            const backend = fakeBackend({})
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            void client.items.find().catch(() => undefined)
            await Promise.resolve()
            expect(itemCalls(backend.calls)).toHaveLength(1)
            expect(backend.refreshCalls()).toBe(0)
        })

        it('the dead-session latch: nothing waits for an explicit refresh after logout', async () => {
            inBrowser()
            const gate = heldRefresh()
            const backend = fakeBackend({ refresh: gate.refresh })
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            await client.auth.clearToken()
            void client.auth.refresh()
            await expect(client.items.find()).rejects.toMatchObject({
                status: 403,
            })
            gate.release(unauthorized())
        })

        it('config.timeout bounds the hold', async () => {
            inBrowser()
            const gate = heldRefresh()
            const backend = fakeBackend({ refresh: gate.refresh })
            const abortAware = (async (url: string, init?: RequestInit) => {
                if (init?.signal?.aborted)
                    throw new DOMException('aborted', 'AbortError')
                return backend.fetch(url, init)
            }) as typeof fetch
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: abortAware,
                timeout: 20,
            })
            void client.auth.refresh()
            await expect(client.items.find()).rejects.toMatchObject({
                name: 'StrapiConnectionError',
            })
            expect(itemCalls(backend.calls)).toHaveLength(0)
            gate.release(unauthorized())
        })

        it('in Node without tokenStorage requests never wait for a refresh', async () => {
            const gate = heldRefresh()
            const backend = fakeBackend({ refresh: gate.refresh })
            const client = new RefreshClient({
                baseURL: 'http://x',
                fetch: backend.fetch,
            })
            void client.auth.refresh()
            await expect(client.items.find()).rejects.toMatchObject({
                status: 403,
            })
            expect(backend.refreshCalls()).toBe(1)
            gate.release(json({ jwt: 'B' }))
        })
    })
})
