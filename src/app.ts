import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { waitUntil } from '@vercel/functions';
import { config } from './config.ts';
import { loadSettings, run, scalar, withContext } from './db/index.ts';
import { csrfMiddleware, requireUser, sessionMiddleware } from './lib/auth.ts';
import { html } from './lib/html.ts';
import { processOutbox } from './lib/mailer.ts';
import { safeEqual } from './lib/security.ts';
import { processSending } from './services/sender.ts';
import { appPage, publicPage } from './views/layout.ts';
import { empty } from './views/ui.ts';

import authRoutes from './routes/auth.ts';
import trackingRoutes from './routes/tracking.ts';
import dashboardRoutes from './routes/dashboard.ts';
import mailingRoutes from './routes/mailings.ts';
import templateRoutes from './routes/templates.ts';
import contactRoutes from './routes/contacts.ts';
import organisationRoutes from './routes/organisations.ts';
import listRoutes from './routes/lists.ts';
import adminRoutes from './routes/admin.ts';
import { mediaPublic, mediaUpload } from './routes/media.ts';

/** Application Express, sans écoute réseau : utilisée par Vercel (api/index.js) et par le serveur local. */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy ? 1 : false);
app.set('query parser', 'simple');

// Contexte par requête (utilisateur courant pour l'historique data_history)
app.use((_req, _res, next) => withContext(() => next()));

// ---------------------------------------------------------------------------
// En-têtes de sécurité (les aperçus d'e-mail définissent leur propre politique, plus stricte)
// ---------------------------------------------------------------------------
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src-elem 'self'",
      "style-src-attr 'unsafe-inline'",
      "img-src 'self' data: https:",
      "font-src 'self'",
      "connect-src 'self'",
      "frame-src 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      ...(config.secureCookies ? ['upgrade-insecure-requests'] : []),
    ].join('; '),
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  // Après chaque écriture, les e-mails unitaires mis en file partent (une fois les transactions validées)
  if (req.method === 'POST') res.on('finish', () => waitUntil(processOutbox().catch((e) => console.error('Envoi des e-mails', e))));
  next();
});

app.use('/static', express.static(path.join(config.root, 'public'), { maxAge: config.isProd ? '7d' : 0, index: false, dotfiles: 'deny' }));
app.get('/robots.txt', (_req, res) => void res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
app.get('/sante', async (_req, res) => void res.json({ ok: true, db: (await scalar('SELECT 1')) === 1 }));

// ---------------------------------------------------------------------------
// Tâche planifiée : campagnes programmées, poursuite des envois, nettoyage
// Appelée par Vercel Cron et/ou Supabase Cron (pg_cron + pg_net), avec Authorization: Bearer CRON_SECRET
// ---------------------------------------------------------------------------
export async function housekeeping(): Promise<void> {
  await run('DELETE FROM sessions WHERE expires_at < now() OR last_seen_at < now() - make_interval(mins => ?)', config.sessionIdleMinutes);
  await run("DELETE FROM user_tokens WHERE expires_at < now() - interval '7 days'");
  await run('DELETE FROM rate_limits WHERE reset_at < now()');
}

app.all('/taches/envoi', async (req, res) => {
  const auth = String(req.headers.authorization || '');
  if (!config.cronSecret || !safeEqual(auth, `Bearer ${config.cronSecret}`)) return void res.status(401).json({ error: 'non autorisé' });
  await loadSettings();
  await housekeeping();
  const result = await processSending({ budgetMs: config.sendBudgetMs });
  res.json({ ok: true, ...result });
});

// Routes publiques des e-mails (pixel, clics, désinscription) : sans session ni cookie
app.use(trackingRoutes);
app.use(mediaPublic);

app.use(express.urlencoded({ extended: false, limit: '1mb', parameterLimit: 3000 }));
app.use(sessionMiddleware);
app.use(csrfMiddleware);
app.use((req, res, next) => {
  // Les pages authentifiées ne doivent pas être mises en cache
  if (req.user) res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.use(authRoutes);

const staff = express.Router();
staff.use(requireUser);
staff.use(dashboardRoutes);
staff.use('/emailings', mailingRoutes);
staff.use('/modeles', templateRoutes);
staff.use('/contacts', contactRoutes);
staff.use('/organisations', organisationRoutes);
staff.use(listRoutes);
staff.use(mediaUpload);
staff.use(adminRoutes);
app.use(staff);

// ---------------------------------------------------------------------------
// 404 & erreurs
// ---------------------------------------------------------------------------
app.use((req: Request, res: Response) => {
  res.status(404);
  const body = empty('Page introuvable', "La page demandée n'existe pas ou a été déplacée.", html`<a class="btn btn-secondary" href="/">Retour à l'accueil</a>`);
  res.send(req.user && !req.mfaPending ? appPage(req, res, 'Introuvable', body) : publicPage(req, res, 'Introuvable', body));
});

app.use((err: Error & { status?: number; code?: string }, req: Request, res: Response, _next: NextFunction) => {
  const status = err.status ?? (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`, err);
  const message = status === 413 ? 'Fichier trop volumineux.' : status >= 500 ? 'Une erreur inattendue est survenue. Elle a été journalisée.' : err.message;
  res.status(status);
  if (res.headersSent) return;
  if (String(req.headers.accept || '').includes('application/json')) return void res.json({ error: message });
  const body = empty(status === 403 ? 'Accès refusé' : status === 404 ? 'Introuvable' : 'Erreur', message, html`<a class="btn btn-secondary" href="/">Retour</a>`);
  res.send(req.user && !req.mfaPending ? appPage(req, res, 'Erreur', body) : publicPage(req, res, 'Erreur', body));
});

export default app;
