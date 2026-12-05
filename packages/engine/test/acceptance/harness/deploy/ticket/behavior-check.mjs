// The ticket service's post_deploy_behavior check (a FIXTURE of the sandbox
// journey): run by the engine's check runner in a check domain, it reaches
// the deployed generation through the service link the engine gives it
// (SURETY_TARGET_APP, http://127.0.0.1:<port>) and passes when the app
// answers its identity with the deployment's artifact digest, its health
// 200, and a ticket round trip (create, read) works against its database.
// Node built-ins only; it writes nothing but its standard output.
import http from 'node:http';

const base = process.env.SURETY_TARGET_APP;
if (!base) {
  console.log('SURETY-TICKET-CHECK no SURETY_TARGET_APP: not bound to a deployment');
  process.exit(2);
}
const call = (method, path, body) =>
  new Promise((resolve) => {
    const u = new URL(path, base);
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(u, { method, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {}, timeout: 15_000 }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => {
        let j = null;
        try {
          j = JSON.parse(s);
        } catch {
          j = null;
        }
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: null, error: e.message }));
    if (data) req.write(data);
    req.end();
  });
const id = await call('GET', '/__surety/identity');
const health = await call('GET', '/healthz');
const made = await call('POST', '/tickets', { title: 'behaviour check' });
const read = made.body?.id ? await call('GET', `/tickets/${made.body.id}`) : { status: null };
const expected = process.env.SURETY_ARTIFACT_DIGEST || null;
const ok = id.status === 200 && (expected === null || id.body?.artifact_digest === expected) && health.status === 200 && made.status === 201 && read.status === 200 && read.body?.title === 'behaviour check';
console.log(`SURETY-TICKET-CHECK ${JSON.stringify({ identity: id.body, health: health.status, created: made.status, read: read.status, expected_artifact: expected, ok })}`);
process.exit(ok ? 0 : 1);
