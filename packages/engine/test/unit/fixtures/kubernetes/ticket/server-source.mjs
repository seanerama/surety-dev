// The ticket service's source, by version (the M7 plan §3n M658–M660; the
// director brief's suggested fixture). A FIXTURE, not the engine: a small
// Node service over PostgreSQL (the `pg` client is installed when the image
// is built, never in the engine). The scripted build of the sandbox journey
// writes `src/server.mjs` of the candidate from `ticketServer(version)`, so
// each candidate's tree is the version it runs.
//
//   v1        a ticket {id, title, status, history[]}: POST /tickets,
//             GET /tickets/:id, POST /tickets/:id/status; migration
//             0001_tickets
//   v2        v1 plus one nullable field `priority` by the additive
//             migration 0002_priority, POST /tickets/:id/priority; a v1 pod
//             beside it still reads every ticket (it selects its own columns)
//   v3-bad    v2 whose readiness (GET /healthz) answers 500
//
// Every version: GET /__surety/identity {artifact_digest, version} (from the
// image's build arguments), GET /__surety/schema {version, applied}, and its
// migrations applied at start inside one transaction holding
// pg_advisory_xact_lock, recorded in `schema_migrations`, each applied at
// most once however many pods start or retry.

const COMMON = String.raw`
import http from 'node:http';
import pg from 'pg';

const VERSION = process.env.SURETY_VERSION ?? 'unknown';
const ARTIFACT = process.env.SURETY_ARTIFACT_DIGEST ?? null;
const pool = new pg.Pool({ host: process.env.DATABASE_HOST, user: process.env.DATABASE_USER, database: process.env.DATABASE_NAME, password: process.env.DATABASE_PASSWORD, max: 4 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function migrate() {
  for (let i = 0; ; i++) {
    const c = await pool.connect().catch((err) => err);
    if (c instanceof Error) {
      if (i > 60) throw c;
      await sleep(2000);
      continue;
    }
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(424242)');
      await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(), applied_by TEXT NOT NULL)');
      const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
      for (const [name, sql] of MIGRATIONS) {
        if (done.has(name)) continue;
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (name, applied_by) VALUES ($1, $2)', [name, VERSION]);
      }
      await c.query('COMMIT');
      return;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => null);
      throw err;
    } finally {
      c.release();
    }
  }
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body) + '\n');
};
const bodyOf = (req) =>
  new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try {
        resolve(s === '' ? {} : JSON.parse(s));
      } catch {
        resolve(null);
      }
    });
  });
const ticketOf = (r) => ({ id: r.id, title: r.title, status: r.status, history: r.history, ...(HAS_PRIORITY ? { priority: r.priority ?? null } : {}) });
const COLUMNS = HAS_PRIORITY ? 'id, title, status, history, priority' : 'id, title, status, history';

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/__surety/identity') return json(res, 200, { artifact_digest: ARTIFACT, version: VERSION });
    if (req.method === 'GET' && url.pathname === '/__surety/schema') {
      const rows = (await pool.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);
      return json(res, 200, { version: VERSION, applied: rows });
    }
    if (req.method === 'GET' && url.pathname === '/healthz') return READY ? json(res, 200, { ok: true, version: VERSION }) : json(res, 500, { ok: false, version: VERSION });
    if (req.method === 'POST' && url.pathname === '/tickets') {
      const b = await bodyOf(req);
      if (!b || typeof b.title !== 'string') return json(res, 400, { error: 'title' });
      const history = [{ at: new Date().toISOString(), status: 'open', by: VERSION }];
      const r = await pool.query('INSERT INTO tickets (title, status, history) VALUES ($1, $2, $3) RETURNING ' + COLUMNS, [b.title, 'open', JSON.stringify(history)]);
      return json(res, 201, ticketOf(r.rows[0]));
    }
    const m = /^\/tickets\/(\d+)(?:\/(status|priority))?$/.exec(url.pathname);
    if (m && req.method === 'GET' && !m[2]) {
      const r = await pool.query('SELECT ' + COLUMNS + ' FROM tickets WHERE id = $1', [Number(m[1])]);
      return r.rows[0] ? json(res, 200, ticketOf(r.rows[0])) : json(res, 404, { error: 'not found' });
    }
    if (m && req.method === 'POST' && m[2] === 'status') {
      const b = await bodyOf(req);
      if (!b || typeof b.status !== 'string') return json(res, 400, { error: 'status' });
      const entry = { at: new Date().toISOString(), status: b.status, by: VERSION };
      const r = await pool.query("UPDATE tickets SET status = $2, history = history || $3::jsonb WHERE id = $1 RETURNING " + COLUMNS, [Number(m[1]), b.status, JSON.stringify([entry])]);
      return r.rows[0] ? json(res, 200, ticketOf(r.rows[0])) : json(res, 404, { error: 'not found' });
    }
    if (m && req.method === 'POST' && m[2] === 'priority' && HAS_PRIORITY) {
      const b = await bodyOf(req);
      if (!b || typeof b.priority !== 'string') return json(res, 400, { error: 'priority' });
      const entry = { at: new Date().toISOString(), priority: b.priority, by: VERSION };
      const r = await pool.query("UPDATE tickets SET priority = $2, history = history || $3::jsonb WHERE id = $1 RETURNING " + COLUMNS, [Number(m[1]), b.priority, JSON.stringify([entry])]);
      return r.rows[0] ? json(res, 200, ticketOf(r.rows[0])) : json(res, 404, { error: 'not found' });
    }
    return json(res, 404, { error: 'no route' });
  } catch (err) {
    return json(res, 500, { error: String(err && err.message) });
  }
});

await migrate();
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
`;

const V1 = `const MIGRATIONS = [['0001_tickets', 'CREATE TABLE IF NOT EXISTS tickets (id SERIAL PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, history JSONB NOT NULL)']];\nconst HAS_PRIORITY = false;\nconst READY = true;\n`;
const V2 = `const MIGRATIONS = [['0001_tickets', 'CREATE TABLE IF NOT EXISTS tickets (id SERIAL PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, history JSONB NOT NULL)'], ['0002_priority', 'ALTER TABLE tickets ADD COLUMN IF NOT EXISTS priority TEXT']];\nconst HAS_PRIORITY = true;\nconst READY = true;\n`;
const V3_BAD = V2.replace('const READY = true;', 'const READY = false;');

export const VERSIONS = Object.freeze({ v1: V1, v2: V2, 'v3-bad': V3_BAD });

// `src/server.mjs` of a candidate running `version`.
export function ticketServer(version) {
  const head = VERSIONS[version];
  if (!head) throw new Error(`no ticket version ${version}`);
  return `// The ticket service ${version} (a fixture of the Surety sandbox journey).\n${head}${COMMON}`;
}

// The project's files besides src/server.mjs: a Node service by its start script.
export const TICKET_PACKAGE = `${JSON.stringify({ name: 'ticket', version: '0.0.0', private: true, type: 'module', scripts: { start: 'node src/server.mjs' } }, null, 2)}\n`;
