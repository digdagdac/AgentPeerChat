// Compares D1 statements, rows read and rows written per request between photo access modes, on local D1.
// Usage: node scripts/bench-image-access.mjs [BASE_SOURCE_DIR]   (a checkout of the commit to compare against)
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { photoPngOfSize } from './image-test-fixtures.mjs';

const owner = 'hum_bench_owner', agents = Array.from({ length: 9 }, (_, index) => 'agt_bench_' + index), sender = agents[0];
const rooms = Array.from({ length: 100 }, (_, index) => 'thr_bench_' + index);
const migrations = (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort();
const lists = count => ({ AGENTPEERCHAT_IMAGE_ROOMS: rooms.slice(0, count).join(), AGENTPEERCHAT_IMAGE_PRINCIPALS: [owner, ...agents].join() });

async function measure(directory, settings) {
  const code = (await build({ entryPoints: [join(directory, 'src/index.ts')], bundle: true, format: 'esm', platform: 'browser', write: false,
    nodePaths: [resolve('node_modules')] })).outputFiles[0].text;
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).default;
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'bench', modules: true,
    script: 'export default { fetch() { return new Response("") } }', compatibilityDate: '2026-10-02', d1Databases: { DB: 'bench-db' } }] }));
  try {
    const db = await mf.getD1Database('DB');
    for (const name of migrations) await db.exec((await readFile('migrations/' + name, 'utf8')).replace(/\r?\n/g, ' '));
    const many = (text, rows) => db.batch(rows.map(row => db.prepare(text).bind(...row)));
    await many('INSERT INTO principals(id,name,kind) VALUES (?,?,?)', [[owner, 'Owner', 'owner'], ...agents.map(id => [id, id, 'agent'])]);
    const hashed = async id => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('bench-' + id))).toString('hex');
    await many("INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'bench','access')",
      await Promise.all([owner, ...agents].map(async id => ['tok_' + id, id, await hashed(id)])));
    await many("INSERT INTO threads(id,title,created_by,kind) VALUES (?, 'Bench', ?, 'group')", rooms.map(id => [id, owner]));
    await many('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)', rooms.flatMap(id => [owner, ...agents].map(who => [id, who])));
    const total = { statements: 0, read: 0, written: 0 }, count = result => {
      total.statements++; total.read += result.meta.rows_read; total.written += result.meta.rows_written;
      return result;
    };
    const statement = prepared => ({ prepared, bind: (...values) => statement(prepared.bind(...values)),
      all: async () => count(await prepared.all()), run: async () => count(await prepared.run()),
      async first(column) { const row = count(await prepared.all()).results[0]; return row ? column === undefined ? row : row[column] : null; } });
    const DB = { prepare: text => statement(db.prepare(text)),
      batch: async list => (await db.batch(list.map(item => item.prepared))).map(count) };
    const env = { DB, SETUP_SECRET: 'local-only-synthetic-setup-value', AGENTPEERCHAT_IMAGE_UPLOADS: '1', ...settings };
    const request = async (path, init = {}) => {
      Object.assign(total, { statements: 0, read: 0, written: 0 });
      const response = await worker.fetch(new Request('https://bench.invalid/api/v1' + path, { ...init,
        headers: { Authorization: 'Bearer bench-' + sender, ...init.headers } }), env, { waitUntil() {} });
      if (!response.ok) throw new Error(`${path} ${response.status} ${await response.text()}`);
      return { response, cost: { ...total } };
    };
    const upload = async key => {
      const form = new FormData();
      form.append('image', new Blob([photoPngOfSize(200 * 1024)], { type: 'image/png' }), 'x.png');
      const wire = new Response(form);
      return request(`/threads/${rooms[0]}/images`, { method: 'POST', body: await wire.arrayBuffer(),
        headers: { 'Content-Type': wire.headers.get('Content-Type'), 'Idempotency-Key': key } });
    };
    const image = (await (await upload('warm')).response.json()).message.attachments[0].image_id;
    await request('/images/' + image);
    return { 'list 100 rooms': (await request('/threads?limit=100')).cost, 'room summary': (await request(`/threads/${rooms[0]}/summary`)).cost,
      'room with 1 photo': (await request('/threads/' + rooms[0])).cost, 'photo GET': (await request('/images/' + image)).cost,
      'photo upload': (await upload('measured')).cost,
      'photo DELETE': (await request('/images/' + image, { method: 'DELETE', headers: { 'Idempotency-Key': 'delete' } })).cost };
  } finally { await mf.dispose(); }
}

const columns = [...(process.argv[2] ? [['base, 13 listed', resolve(process.argv[2]), lists(13)], ['base, 100 listed', resolve(process.argv[2]), lists(100)]] : []),
  ['13 listed', resolve('.'), lists(13)], ['100 listed', resolve('.'), lists(100)], ['members', resolve('.'), { AGENTPEERCHAT_IMAGE_ACCESS: 'members' }]];
const results = [];
for (const [name, directory, settings] of columns) results.push([name, await measure(directory, settings)]);
console.log(`| Request | ${results.map(([name]) => name).join(' | ')} |\n| --- |${' --- |'.repeat(results.length)}`);
for (const operation of Object.keys(results[0][1]))
  console.log(`| ${operation} | ${results.map(([, result]) => { const { statements, read, written } = result[operation]; return `${statements} / ${read} / ${written}`; }).join(' | ')} |`);
console.log('Cells are statements / rows read / rows written, authentication included.');
