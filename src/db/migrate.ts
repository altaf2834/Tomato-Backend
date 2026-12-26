import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { pool, withTransaction } from './pool';

async function migrate() {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
  const dir = join(__dirname, 'migrations');
  for (const name of readdirSync(dir).sort()) {
    await withTransaction(async (db) => {
      await db.query('LOCK TABLE schema_migrations');
      const done = await db.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (done.rowCount) return;
      await db.query(readFileSync(join(dir, name), 'utf8'));
      await db.query('INSERT INTO schema_migrations VALUES ($1)', [name]);
      console.log(`Applied ${name}`);
    });
  }
  await pool.end();
}

migrate().catch((err) => {
  console.error(err);
  process.exit(1);
});
