/** Serveur local (développement ou hébergement classique). Sur Vercel, c'est api/index.js qui sert l'application. */
import { config, smtpEnabled, storageRemote } from './config.ts';
import { loadSettings, scalar } from './db/index.ts';
import { migrate } from './db/migrate.ts';
import { processOutbox, transportLabel } from './lib/mailer.ts';
import { processSending } from './services/sender.ts';
import app, { housekeeping } from './app.ts';

await migrate();
await loadSettings();

const safe = (name: string, fn: () => Promise<unknown>) => () => void fn().catch((e) => console.error(`Tâche ${name} :`, e));
// Envoi des campagnes en continu (la base garantit qu'aucun destinataire n'est envoyé deux fois)
setInterval(safe('envoi', async () => { await loadSettings(); await processSending({ budgetMs: 15_000 }); }), 20_000).unref();
setInterval(safe('e-mails', processOutbox), 30_000).unref();
setInterval(safe('nettoyage', housekeeping), 15 * 60_000).unref();
setTimeout(safe('démarrage', async () => { await housekeeping(); await processOutbox(); }), 3_000).unref();

app.listen(config.port, async () => {
  console.log(`\n  Socius E-mailing démarré : ${config.baseUrl}`);
  console.log(`  Environnement : ${config.isProd ? 'production' : 'développement'} · Envoi : ${transportLabel()} · Fichiers : ${storageRemote() ? 'Supabase Storage' : 'disque local'}`);
  if (!smtpEnabled() && !config.isProd) console.log('  Sans SMTP, chaque e-mail est écrit dans data/outbox/*.eml (rien ne part réellement).');
  if (!(await scalar('SELECT COUNT(*) FROM users'))) console.log('  Aucun utilisateur : lancez `npm run create-admin` ou `npm run seed` (données de démonstration).');
  console.log('');
});
