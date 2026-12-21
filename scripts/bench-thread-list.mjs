// Measures D1 rows_read for GET /threads on a synthetic dataset shaped like the
// production hub (21 threads, 557 messages, 55 memberships). Local only.
// `--history=10` multiplies only the message history (same threads and members).
import { readFile, readdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { THREAD_LIST_SQL, THREAD_SENT_COUNTS_SQL, THREAD_SENDER_COUNTER_SQL, SENDER_COUNTS_MISMATCH_SQL, withSentCounts } from '../src/thread-list.ts';
const history = Number(process.argv.find(a => a.startsWith('--history='))?.slice(10) ?? 1);

const LEGACY = (agent) => `SELECT t.rowid AS cursor, t.*,
      (SELECT COUNT(*) FROM messages mc WHERE mc.thread_id = t.id) AS message_count,
      (SELECT json_group_array(json_object('id', pm.id, 'name', pm.name, 'kind', pm.kind, 'avatar', pm.avatar, 'sent_count', (SELECT COUNT(*) FROM messages sent WHERE sent.thread_id = t.id AND sent.sender_id = pm.id))) FROM thread_members tm JOIN principals pm ON pm.id = tm.principal_id WHERE tm.thread_id = t.id) AS participants,
      (SELECT json_object('type', m.type, 'content', json(m.content), 'sender_id', m.sender_id, 'created_at', m.created_at) FROM messages m WHERE m.seq = t.last_message_seq) AS last_message
      FROM threads t WHERE t.rowid > ? ${agent ? 'AND EXISTS (SELECT 1 FROM thread_members tm WHERE tm.thread_id = t.id AND tm.principal_id = ?)' : ''}
      ORDER BY t.rowid ASC LIMIT ?`;

const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'bench', modules: true, script: 'export default {fetch(){return new Response("")}}',
  compatibilityDate: '2026-10-02', d1Databases: { DB: 'bench-db' } }] }));
const db = await mf.getD1Database('DB');
for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort())
  await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));

let seed = 7;
const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const people = [['owner', 'owner'], ...Array.from({ length: 12 }, (_, i) => [`agent${i}`, 'agent'])];
const statements = people.map(([id, kind]) => db.prepare('INSERT INTO principals(id,name,kind) VALUES (?,?,?)').bind(id, id, kind));
const threads = [];
for (let i = 0; i < 21; i++) {
  const direct = i < 8, size = direct ? 2 : 2 + (i % 3);
  const members = ['owner', ...Array.from({ length: size - 1 }, (_, k) => `agent${(i + k * 5) % 12}`)];
  threads.push({ id: `thr${String(i).padStart(2, '0')}`, members: [...new Set(members)] });
}
while (threads.reduce((n, t) => n + t.members.length, 0) < 55) threads.find(t => t.members.length < 5 && !t.id.startsWith('thr0')).members.push(`agent${threads.length % 12}`);
for (const t of threads) {
  statements.push(db.prepare("INSERT INTO threads(id,title,created_by,kind) VALUES (?,?,'owner',?)").bind(t.id, t.id, t.members.length === 2 ? 'direct' : 'group'));
  for (const m of t.members) statements.push(db.prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)').bind(t.id, m));
}
await db.batch(statements);
const weights = threads.map((_, i) => 1 / (i + 1.5));
const total = weights.reduce((a, b) => a + b, 0);
const inserts = [];
for (let n = 0; n < 557 * history; n++) {
  let r = rand() * total, i = 0;
  while (r > weights[i]) r -= weights[i++];
  const t = threads[Math.min(i, threads.length - 1)], sender = t.members[Math.floor(rand() * t.members.length)];
  inserts.push(db.prepare("INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES (?,?,?,'text','\"hi\"',?,'h')").bind(`m${n}`, t.id, sender, `k${n}`));
}
for (let i = 0; i < inserts.length; i += 50) await db.batch(inserts.slice(i, i + 50));
await db.exec('UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages m WHERE m.thread_id=threads.id), last_message_seq=(SELECT MAX(seq) FROM messages m WHERE m.thread_id=threads.id)');
const shape = await db.prepare('SELECT (SELECT COUNT(*) FROM threads) t, (SELECT COUNT(*) FROM messages) m, (SELECT COUNT(*) FROM thread_members) tm').first();
console.log('dataset', JSON.stringify(shape));

const parse = rows => rows.map(row => ({ ...row, last_message: row.last_message ? JSON.parse(row.last_message) : null, participants: JSON.parse(row.participants) }));
async function legacy(agent) {
  const r = await db.prepare(LEGACY(agent)).bind(0, ...(agent ? [agent] : []), 101).all();
  return { rows: r.meta.rows_read, items: parse(r.results) };
}
async function current(agent) {
  const page = await db.prepare(THREAD_LIST_SQL(!!agent)).bind(0, ...(agent ? [agent] : []), 101).all();
  const ids = page.results.map(row => row.id);
  const counts = ids.length ? await db.prepare(THREAD_SENT_COUNTS_SQL(ids.length)).bind(...ids).all() : { results: [], meta: { rows_read: 0 } };
  return { rows: page.meta.rows_read + counts.meta.rows_read, items: withSentCounts(parse(page.results), counts.results) };
}
async function plan(sql, args) {
  return (await db.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...args).all()).results.map(r => r.detail).join(' | ');
}
async function counter(agent) {
  const page = await db.prepare(THREAD_LIST_SQL(!!agent)).bind(0, ...(agent ? [agent] : []), 101).all();
  const ids = page.results.map(row => row.id);
  const counts = await db.prepare(THREAD_SENDER_COUNTER_SQL(ids.length)).bind(...ids).all();
  return { rows: page.meta.rows_read + counts.meta.rows_read, countRows: counts.meta.rows_read, items: withSentCounts(parse(page.results), counts.results) };
}
// The trigger counted every seeded insert; it must equal the aggregate exactly.
assert.equal((await db.prepare(SENDER_COUNTS_MISMATCH_SQL).first()).mismatches, 0, 'trigger counts equal the history aggregate');
for (const [label, agent] of [['owner', null], ['agent', 'agent0']]) {
  const before = await legacy(agent);
  console.log(`${label} legacy rows_read=${before.rows}`);
  console.log(`${label} legacy plan: ${await plan(LEGACY(agent), [0, ...(agent ? [agent] : []), 101])}`);
  const after = await current(agent);
  assert.deepEqual(after.items, before.items, `${label} response must be unchanged`);
  console.log(`${label} aggregate rows_read=${after.rows} (same ${after.items.length} items)`);
  console.log(`${label} aggregate plan: ${await plan(THREAD_LIST_SQL(!!agent), [0, ...(agent ? [agent] : []), 101])} || ${await plan(THREAD_SENT_COUNTS_SQL(after.items.length), after.items.map(i => i.id))}`);
  const next = await counter(agent);
  assert.deepEqual(next.items, before.items, `${label} counter response must be unchanged`);
  console.log(`${label} counter rows_read=${next.rows} (sent counts ${next.countRows}; same ${next.items.length} items)`);
  console.log(`${label} counter plan: ${await plan(THREAD_SENDER_COUNTER_SQL(next.items.length), next.items.map(i => i.id))}`);
}
// Backfill peak, measured on the same data: clear the table and rerun the migration's backfill.
const migration = await readFile('migrations/0029_thread_sender_counts.sql', 'utf8');
const backfillSql = migration.slice(migration.lastIndexOf('INSERT INTO thread_sender_counts')).trim().replace(/;$/, '');
await db.prepare('DELETE FROM thread_sender_counts').run();
const backfill = await db.prepare(backfillSql).run();
assert.equal((await db.prepare(SENDER_COUNTS_MISMATCH_SQL).first()).mismatches, 0, 'backfill equals the history aggregate');
console.log(`backfill rows_read=${backfill.meta.rows_read} rows_written=${backfill.meta.rows_written} pairs=${(await db.prepare('SELECT COUNT(*) n FROM thread_sender_counts').first()).n}`);
// Added writes per message: the same insert with and without the counter trigger.
const insert = n => db.prepare("INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES (?,?,?,'text','\"hi\"',?,'h')").bind(`w${n}`, 'thr10', threads[10].members[0], `w${n}`);
const withTrigger = (await insert(1).run()).meta;
const triggerSql = /CREATE TRIGGER messages_count_sender[\s\S]*?END;/.exec(migration)[0];
await db.exec('DROP TRIGGER messages_count_sender');
const withoutTrigger = (await insert(2).run()).meta;
console.log(`message insert rows_written with counter=${withTrigger.rows_written} without=${withoutTrigger.rows_written}; rows_read with=${withTrigger.rows_read} without=${withoutTrigger.rows_read}`);

await db.exec('DROP TABLE thread_sender_counts');
const tableSql = /CREATE TABLE thread_sender_counts[\s\S]*?WITHOUT ROWID;/.exec(migration)[0];
const migrationStatements = [tableSql, triggerSql, backfillSql].map(sql => db.prepare(sql));
await assert.rejects(db.batch([...migrationStatements,
  db.prepare("INSERT INTO thread_sender_counts VALUES ('bad', 'bad', -1)")]));
assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('thread_sender_counts', 'messages_count_sender')").first()).n, 0);
await db.batch(migrationStatements);
assert.equal((await db.prepare(SENDER_COUNTS_MISMATCH_SQL).first()).mismatches, 0);
console.log('interrupted migration rolled back table, trigger and backfill; retry mismatches=0');
await mf.dispose();
