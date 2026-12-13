// Standalone idempotent workroom backfill & parity verification CLI for SQLite and D1 SQL export.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SQLiteDatabase } from '../server/sqlite.mjs';

const args = process.argv.slice(2);
if (args.includes('--print-sql')) {
  console.log(await readFile(resolve('migrations/0026_workroom_backfill.sql'), 'utf8'));
  process.exit(0);
}
const dbIdx = args.indexOf('--sqlite');
const dbPath = dbIdx !== -1 && args[dbIdx + 1] ? args[dbIdx + 1] : process.env.AGENTPEERCHAT_DATABASE;
if (!dbPath) {
  console.error('Usage: node scripts/backfill-workroom.mjs --sqlite <path> | --print-sql');
  process.exit(1);
}
const workerMod = await import('../dist/server/worker.mjs');
const db = new SQLiteDatabase(resolve(dbPath));
try {
  await db.migrate(resolve('migrations'));
  const first = await workerMod.backfillWorkroomData({ DB: db, SETUP_SECRET: '', ASSETS: { fetch: async () => new Response('ok') } });
  const second = await workerMod.backfillWorkroomData({ DB: db, SETUP_SECRET: '', ASSETS: { fetch: async () => new Response('ok') } });
  const orphans = await db.prepare(`SELECT COUNT(*) AS count FROM tasks WHERE status IN ('waiting','assigned','in_progress','in_review','awaiting_approval') AND active_assignment_id IS NULL`).first();
  console.log(JSON.stringify({ ok: Number(orphans?.count ?? 0) === 0, first, second, orphaned_active_tasks: Number(orphans?.count ?? 0) }, null, 2));
} finally {
  db.close();
}
