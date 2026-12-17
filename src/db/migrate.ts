import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { sql } from './index.ts';

const DIR = path.join(config.root, 'supabase', 'migrations');

/**
 * Applique, dans l'ordre, les fichiers supabase/migrations/NNNN_nom.sql pas encore appliqués.
 * Verrou consultatif : deux déploiements simultanés ne migrent jamais en même temps.
 * Chaque migration s'exécute dans une transaction (tout ou rien).
 * Un script déjà collé à la main dans l'éditeur SQL de Supabase s'enregistre lui-même : il n'est pas rejoué.
 */
export async function migrate(log = console.log): Promise<string[]> {
  const files = readdirSync(DIR).filter((f) => /^\d{4}_[\w-]+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  await sql.begin(async (t) => {
    await t`select pg_advisory_xact_lock(727300)`;
    await t`create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await t`select version from schema_migrations`).map((r) => r.version as string));
    for (const file of files) {
      if (done.has(file)) continue;
      log(`  migration ${file}…`);
      await t.unsafe(readFileSync(path.join(DIR, file), 'utf8')).simple();
      await t`insert into schema_migrations (version) values (${file}) on conflict (version) do nothing`;
      applied.push(file);
    }
  });
  log(applied.length ? `  ${applied.length} migration(s) appliquée(s).` : '  Base à jour, aucune migration en attente.');
  return applied;
}

// Exécution directe : npm run migrate
if (process.argv[1] && path.resolve(process.argv[1]).replace(/\.(ts|js)$/, '') === path.resolve(import.meta.filename).replace(/\.(ts|js)$/, '')) {
  await migrate()
    .then(() => sql.end())
    .catch(async (err) => {
      console.error('Échec de la migration :', err.message);
      await sql.end();
      process.exit(1);
    });
}
