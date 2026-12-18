/**
 * Planification Supabase (facultative, au déploiement) : appelle /taches/envoi toutes les minutes
 * grâce aux extensions pg_cron et pg_net de Supabase. Utile sur le plan gratuit de Vercel,
 * dont les tâches Cron ne tournent qu'une fois par jour.
 *
 *   npm run schedule          (exécuté automatiquement par `vercel-build` en production)
 *
 * Ne fait jamais échouer le déploiement : en cas d'impossibilité, un message explique quoi faire.
 * Désactivation : variable SUPABASE_CRON=0.
 */
import { config } from '../config.ts';
import { sql } from './index.ts';

const JOB = 'socius-emailing-envoi';

async function main(): Promise<void> {
  if (process.env.SUPABASE_CRON === '0') return console.log('  Planification Supabase désactivée (SUPABASE_CRON=0).');
  if (process.env.VERCEL && process.env.VERCEL_ENV !== 'production') return console.log('  Planification Supabase : ignorée hors production.');
  if (!config.cronSecret) return console.log('  Planification Supabase : CRON_SECRET absent, rien à planifier.');
  if (!config.baseUrl.startsWith('https://')) return console.log('  Planification Supabase : BASE_URL doit être en https:// (ignorée en local).');
  try {
    await sql`create extension if not exists pg_cron`;
    await sql`create extension if not exists pg_net`;
  } catch (e) {
    return console.log(`  Planification Supabase impossible (${(e as Error).message}). Activez pg_cron et pg_net dans Supabase > Database > Extensions, puis redéployez. Sinon, l'envoi se poursuit depuis le navigateur et par Vercel Cron.`);
  }
  const url = `${config.baseUrl}/taches/envoi`;
  const command = `select net.http_get(url := ${literal(url)}, headers := jsonb_build_object('Authorization', ${literal(`Bearer ${config.cronSecret}`)}), timeout_milliseconds := 60000)`;
  await sql`select cron.unschedule(jobid) from cron.job where jobname = ${JOB}`;
  await sql`select cron.schedule(${JOB}, '* * * * *', ${command})`;
  console.log(`  Planification Supabase active : ${url} toutes les minutes.`);
}

const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;

await main()
  .catch((e) => console.log(`  Planification Supabase ignorée : ${(e as Error).message}`))
  .finally(() => sql.end());
