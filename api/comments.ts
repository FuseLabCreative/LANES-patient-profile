/**
 * Review comments — the server side. One self-contained file (it imports nothing), Web-standard Request → Response.
 *
 *   GET   every comment
 *   POST  { action: 'add' | 'resolve' | 'edit' | 'delete', … } — answers with every comment, like GET
 *
 * Where it runs
 *   Vercel, any framework   copy this file to `api/comments.ts`: GET and POST below are the function
 *   Next.js (App Router)    `app/api/comments/route.ts`: export { GET, POST } from '<kit>/server/api'
 *   Vite dev and preview    `server/vite.ts` serves it
 *   Anything else           call handleComments(request, storeFromEnv()) — Netlify, Cloudflare, Deno, Bun, Hono…
 *
 * Storage (storeFromEnv)
 *   The project's own database, Turso or Upstash Redis, found by the variables Vercel › Storage adds when the database
 *   is connected to the project:
 *     Turso Cloud        TURSO_DATABASE_URL + TURSO_AUTH_TOKEN; the comments sit in one table, review_comments
 *     Upstash for Redis  KV_REST_API_URL + KV_REST_API_TOKEN (or Upstash's own names); one hash, "review-comments"
 *   A custom prefix typed when connecting works too. A database whose prefix has COMMENTS in it comes first, so a
 *   project that already keeps its own data in Turso or Redis can give the comments a database of their own.
 *   Elsewhere off Vercel (local development), a JSON file: COMMENTS_FILE (default .comments.local.json).
 *   On Vercel without a database the API answers 503 { error: 'not-configured' } and the page says so.
 *
 * Anyone who can open the site can read and write its comments: protect the site itself if they are private
 * (integrations/vercel-password-middleware.ts puts a whole Vercel site behind one password).
 */

/** Where a comment hangs; the client finds the element again from it. */
export type Anchor = {
  frame: string
  path: number[]
  x: number
  y: number
  fx: number
  fy: number
  hint: string
}

export type StoredComment = {
  id: string
  /** the thread's first comment; the first comment has thread === id */
  thread: string
  author: string
  /** a random id kept in the author's browser: lets them edit and delete their own comments */
  authorId: string
  body: string
  createdAt: number
  editedAt?: number
  /* the first comment of a thread only */
  page?: string
  href?: string
  title?: string
  where?: string
  anchor?: Anchor
  resolvedAt?: number | null
  resolvedBy?: string | null
}

export interface CommentStore {
  all(): Promise<StoredComment[]>
  put(comment: StoredComment): Promise<void>
  remove(ids: string[]): Promise<void>
}

type Env = Record<string, string | undefined>

const LIMITS = { name: 60, body: 4000, page: 500, href: 2000, title: 200, where: 160, hint: 80 }
const ID = /^[A-Za-z0-9_-]{6,64}$/

/* ------------------------------------------------------------------ the API */

export async function handleComments(request: Request, store: CommentStore | null): Promise<Response> {
  if (!store) return json({ error: 'not-configured' }, 503)
  try {
    if (request.method === 'GET') return json({ comments: await listed(store) })
    if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405)
    const input = (await request.json().catch(() => null)) as Record<string, unknown> | null
    const problem = input ? await apply(input, store) : 'bad-request'
    if (problem) return json({ error: problem }, problem === 'forbidden' ? 403 : problem === 'not-found' ? 404 : 400)
    return json({ comments: await listed(store) })
  } catch (error) {
    console.error('review comments:', error)
    return json({ error: 'storage-failed' }, 502)
  }
}

/** Every comment whose thread still exists (a reply posted while its thread was being deleted is dropped). */
async function listed(store: CommentStore) {
  const all = await store.all()
  const roots = new Set(all.filter((comment) => comment.thread === comment.id).map((comment) => comment.id))
  return all.filter((comment) => roots.has(comment.thread)).sort((a, b) => a.createdAt - b.createdAt)
}

/** Applies one action; returns an error code, or nothing when it worked. */
async function apply(input: Record<string, unknown>, store: CommentStore): Promise<string | void> {
  const all = await store.all()
  const find = (id: unknown) => all.find((comment) => comment.id === id)

  switch (input.action) {
    case 'add': {
      const raw = (input.comment ?? {}) as Record<string, unknown>
      const id = typeof raw.id === 'string' && ID.test(raw.id) ? raw.id : null
      const authorId = typeof raw.authorId === 'string' && ID.test(raw.authorId) ? raw.authorId : null
      const author = text(raw.author, LIMITS.name)
      const body = text(raw.body, LIMITS.body)
      if (!id || !authorId || !author || !body) return 'bad-request'
      if (find(id)) return 'exists'
      const base = { id, author, authorId, body, createdAt: Date.now() }

      if (raw.thread != null) {
        const root = find(raw.thread)
        if (!root || root.thread !== root.id) return 'not-found'
        await store.put({ ...base, thread: root.id })
        return
      }
      const page = text(raw.page, LIMITS.page)
      const anchor = readAnchor(raw.anchor)
      if (!page || !anchor) return 'bad-request'
      await store.put({
        ...base,
        thread: id,
        page,
        href: text(raw.href, LIMITS.href) || page,
        title: text(raw.title, LIMITS.title) || undefined,
        where: text(raw.where, LIMITS.where) || undefined,
        anchor,
        resolvedAt: null,
        resolvedBy: null,
      })
      return
    }

    case 'resolve': {
      const root = find(input.id)
      if (!root || root.thread !== root.id) return 'not-found'
      const resolved = input.resolved === true
      await store.put({
        ...root,
        resolvedAt: resolved ? Date.now() : null,
        resolvedBy: resolved ? text(input.by, LIMITS.name) || null : null,
      })
      return
    }

    case 'edit': {
      const comment = find(input.id)
      const body = text(input.body, LIMITS.body)
      if (!comment) return 'not-found'
      if (!body) return 'bad-request'
      if (comment.authorId !== input.authorId) return 'forbidden'
      await store.put({ ...comment, body, editedAt: Date.now() })
      return
    }

    case 'delete': {
      const comment = find(input.id)
      if (!comment) return 'not-found'
      if (comment.authorId !== input.authorId) return 'forbidden'
      // the first comment takes its whole thread with it
      const ids = comment.thread === comment.id ? all.filter((other) => other.thread === comment.id).map((other) => other.id) : [comment.id]
      await store.remove(ids)
      return
    }

    default:
      return 'bad-request'
  }
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function readAnchor(value: unknown): Anchor | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const number = (item: unknown) => (typeof item === 'number' && Number.isFinite(item) ? item : null)
  const path =
    Array.isArray(raw.path) && raw.path.length <= 80 && raw.path.every((item) => Number.isInteger(item) && item >= 0 && item < 10000)
      ? (raw.path as number[])
      : null
  const [x, y, fx, fy] = [number(raw.x), number(raw.y), number(raw.fx), number(raw.fy)]
  const frame = typeof raw.frame === 'string' && raw.frame.length > 0 && raw.frame.length <= 300 ? raw.frame : null
  if (!frame || !path || x == null || y == null || fx == null || fy == null) return null
  return { frame, path, x, y, fx, fy, hint: typeof raw.hint === 'string' ? raw.hint.slice(0, LIMITS.hint) : '' }
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

/* ------------------------------------------------------------------ stores */

const stores = new Map<string, CommentStore>()

/**
 * The connected database (Turso or Upstash Redis); else, off Vercel, the local JSON file; else none (the API answers
 * 503). The same settings give the same store back, so the file's writes stay one at a time across requests.
 */
export function storeFromEnv(env: Env = typeof process === 'undefined' ? {} : process.env): CommentStore | null {
  const found = connected(env)
  const file = env.COMMENTS_FILE || '.comments.local.json'
  const id = found ? `${found.kind} ${found.url}` : env.VERCEL ? '' : `file ${file}`
  if (!id) return null
  let store = stores.get(id)
  if (!store) {
    store = found ? (found.kind === 'turso' ? tursoAt(found) : upstashAt(found)) : fileStore(file)
    stores.set(id, store)
  }
  return store
}

type Database = { kind: 'turso' | 'upstash'; url: string; token: string }

/** the names Vercel and the services themselves give the address */
const KNOWN = ['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL', 'TURSO_DATABASE_URL']

/**
 * A connected database: an address variable and its token beside it, with or without the custom prefix one may type
 * when connecting.
 *   Turso    …DATABASE_URL + …AUTH_TOKEN      (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN)
 *   Upstash  …REST_API_URL + …REST_API_TOKEN  (KV_REST_API_*, what Vercel adds), …REDIS_REST_URL + …REDIS_REST_TOKEN
 * A name with COMMENTS in it comes first, then the usual names (Upstash's before Turso's), then other prefixes. A
 * prefixed name only counts when it points at the service itself, so another service's variables (a Postgres
 * DATABASE_URL) are never picked up.
 */
function connected(env: Env, only?: Database['kind']): Database | null {
  const rank = (key: string) => (/COMMENT/i.test(key) ? -1 : KNOWN.includes(key) ? KNOWN.indexOf(key) : KNOWN.length)
  for (const key of Object.keys(env).sort((a, b) => rank(a) - rank(b))) {
    const url = env[key]
    if (!url) continue
    const known = KNOWN.includes(key)
    if (only !== 'upstash' && key.endsWith('DATABASE_URL')) {
      const token = env[key.replace(/DATABASE_URL$/, 'AUTH_TOKEN')]
      if (token && (known || /^(libsql|turso|https):\/\/[^/?#]+\.turso\.io([/:?#]|$)/i.test(url))) {
        // the HTTP API sits on the database's own host: libsql://db-team.turso.io → https://db-team.turso.io
        return { kind: 'turso', url: url.replace(/^(libsql|turso|wss):/i, 'https:').replace(/^ws:/i, 'http:').replace(/[?#].*$/, '').replace(/\/+$/, ''), token }
      }
    }
    if (only !== 'turso' && /(REST_API_URL|REDIS_REST_URL)$/.test(key)) {
      const token = env[key.replace(/URL$/, 'TOKEN')]
      if (token && (known || /^https:\/\/[^/?#]+\.upstash\.io([/:?#]|$)/i.test(url))) return { kind: 'upstash', url, token }
    }
  }
  return null
}

/** Turso (SQLite) over its HTTP API (plain fetch, no package): one table, review_comments — id, and the comment as JSON. */
export function tursoStore(env: Env = typeof process === 'undefined' ? {} : process.env): CommentStore | null {
  const found = connected(env, 'turso')
  return found ? tursoAt(found) : null
}

type SqlValue = { type: 'null' } | { type: 'text' | 'integer' | 'float'; value: string } | { type: 'blob'; base64: string }
type Statement = { sql: string; args?: SqlValue[] }
type PipelineResult = {
  type: 'ok' | 'error'
  response?: { type: string; result?: { rows: SqlValue[][] } }
  error?: { message?: string }
}

function tursoAt({ url, token }: Database): CommentStore {
  /** false until a request has made sure the table is there; until then each request creates it first */
  let ready = false
  const run = async (...statements: Statement[]) => {
    const sent = ready ? statements : [{ sql: 'CREATE TABLE IF NOT EXISTS review_comments (id TEXT PRIMARY KEY, data TEXT NOT NULL)' }, ...statements]
    const response = await fetch(`${url}/v2/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [...sent.map((stmt) => ({ type: 'execute', stmt })), { type: 'close' }] }),
    })
    const data = (await response.json().catch(() => null)) as { results?: PipelineResult[]; error?: unknown } | null
    if (!response.ok || !Array.isArray(data?.results)) {
      throw new Error(typeof data?.error === 'string' ? data.error : `Turso answered ${response.status}`)
    }
    const failed = data.results.find((result) => result.type !== 'ok')
    if (failed) throw new Error(failed.error?.message ?? 'Turso failed')
    ready = true
    return data.results.slice(sent.length - statements.length, sent.length).map((result) => result.response?.result)
  }
  const text = (value: string): SqlValue => ({ type: 'text', value })
  return {
    async all() {
      const [result] = await run({ sql: 'SELECT data FROM review_comments' })
      const comments: StoredComment[] = []
      for (const [cell] of result?.rows ?? []) {
        try {
          if (cell && 'value' in cell) comments.push(JSON.parse(cell.value) as StoredComment)
        } catch {
          /* skip a damaged entry */
        }
      }
      return comments
    },
    async put(comment) {
      await run({
        sql: 'INSERT INTO review_comments (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data',
        args: [text(comment.id), text(JSON.stringify(comment))],
      })
    },
    async remove(ids) {
      if (ids.length) await run({ sql: `DELETE FROM review_comments WHERE id IN (${ids.map(() => '?').join(', ')})`, args: ids.map(text) })
    },
  }
}

/** Upstash Redis over its REST API (plain fetch, no package): one hash, field = comment id. */
export function upstashStore(env: Env = typeof process === 'undefined' ? {} : process.env): CommentStore | null {
  const found = connected(env, 'upstash')
  return found ? upstashAt(found) : null
}

function upstashAt({ url, token }: Database): CommentStore {
  // COMMENTS_KEY namespaces this project's comments within a shared database, so projects that reuse one
  // Upstash store (the team's single free Redis) keep their own threads; defaults to the kit's hash.
  const key = (typeof process !== 'undefined' && process.env && process.env.COMMENTS_KEY) || 'review-comments'
  const command = async (...args: string[]) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    })
    const data = (await response.json().catch(() => ({}))) as { result?: unknown; error?: string }
    if (!response.ok || data.error) throw new Error(data.error ?? `Redis answered ${response.status}`)
    return data.result
  }
  return {
    async all() {
      const flat = ((await command('HGETALL', key)) ?? []) as string[]
      const comments: StoredComment[] = []
      for (let index = 1; index < flat.length; index += 2) {
        try {
          comments.push(JSON.parse(flat[index] ?? '') as StoredComment)
        } catch {
          /* skip a damaged entry */
        }
      }
      return comments
    },
    async put(comment) {
      await command('HSET', key, comment.id, JSON.stringify(comment))
    },
    async remove(ids) {
      if (ids.length) await command('HDEL', key, ...ids)
    },
  }
}

/**
 * A JSON file, { [id]: comment }, read and written whole — for local development (a few people, a few hundred
 * comments). Writes go one at a time. Not for a server: most hosts' disks are read-only or wiped.
 */
export function fileStore(file: string): CommentStore {
  // loaded on first use, so the module still loads where there is no file system (an edge runtime with a database)
  const fs = () => import('node:fs/promises')
  let queue: Promise<unknown> = Promise.resolve()
  const read = async (): Promise<Record<string, StoredComment>> => {
    try {
      return JSON.parse(await (await fs()).readFile(file, 'utf8')) as Record<string, StoredComment>
    } catch {
      return {}
    }
  }
  const change = (edit: (data: Record<string, StoredComment>) => void) => {
    const next = queue.then(async () => {
      const data = await read()
      edit(data)
      await (await fs()).writeFile(file, `${JSON.stringify(data, null, 2)}\n`)
    })
    queue = next.catch(() => undefined)
    return next
  }
  return {
    async all() {
      await queue
      return Object.values(await read())
    },
    put: (comment) => change((data) => void (data[comment.id] = comment)),
    remove: (ids) => change((data) => ids.forEach((id) => delete data[id])),
  }
}

/** In memory, for tests and demos: gone when the process ends. */
export function memoryStore(): CommentStore {
  const data = new Map<string, StoredComment>()
  return {
    all: async () => [...data.values()],
    put: async (comment) => void data.set(comment.id, comment),
    remove: async (ids) => ids.forEach((id) => data.delete(id)),
  }
}

/* ------------------------------------------------------------------ Vercel Function / Next.js route */

export function GET(request: Request) {
  return handleComments(request, storeFromEnv())
}

export function POST(request: Request) {
  return handleComments(request, storeFromEnv())
}
