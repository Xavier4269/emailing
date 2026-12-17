import express, { Router, type Request, type Response } from 'express';
import { get, loadSettings, run, settings, tx } from '../db/index.ts';
import { audit } from '../lib/auth.ts';
import { html } from '../lib/html.ts';
import { buildMessage, personalize, recipientVars, type RecipientData } from '../lib/render.ts';
import { sha256 } from '../lib/security.ts';
import type { Mailing } from '../services/mailings.ts';
import { publicPage } from '../views/layout.ts';
import { icon } from '../views/ui.ts';

/**
 * Routes publiques appelées depuis les e-mails. Le jeton (aléatoire, 144 bits) identifie le destinataire ;
 * seule son empreinte SHA-256 est en base. Aucune adresse IP n'est conservée.
 *   GET  /t/o/:token           pixel d'ouverture
 *   GET  /t/c/:token/:link     clic suivi -> redirection vers une URL enregistrée à la validation (jamais une URL fournie)
 *   GET  /v/:token             message dans le navigateur
 *   GET  /u/:token             page de désinscription ; POST = désinscription (y compris « un clic » RFC 8058)
 */
const r = Router();
const TOKEN_RE = /^[A-Za-z0-9_-]{24}$/;
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

type Rec = RecipientData & { mailing_id: number; status: string; unsubscribed_at: string | null; open_count: number; contact_id: number | null };

async function recipientByToken(token: string): Promise<Rec | undefined> {
  if (!TOKEN_RE.test(token)) return undefined;
  return await get<Rec>('SELECT * FROM mailing_recipients WHERE token_hash = ?', sha256(token));
}

const ua = (req: Request) => String(req.headers['user-agent'] || '').slice(0, 200);

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

async function recordOpen(rec: Rec, req: Request): Promise<void> {
  // Plafond : un destinataire qui rouvre 1000 fois ne remplit pas la base
  if (rec.open_count >= 50) return;
  await run('UPDATE mailing_recipients SET opened_at = COALESCE(opened_at, now()), open_count = open_count + 1 WHERE id = ?', rec.id);
  await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, user_agent) VALUES (?, ?, 'open', ?)", rec.mailing_id, rec.id, ua(req));
}

r.get('/t/o/:token', async (req, res) => {
  const rec = await recipientByToken(String(req.params.token).replace(/\.gif$/, '')).catch(() => undefined);
  if (rec) await recordOpen(rec, req).catch((e) => console.error('Suivi ouverture', e));
  noStore(res);
  res.type('image/gif').send(GIF);
});

r.get('/t/c/:token/:link', async (req, res) => {
  const linkId = Number(req.params.link);
  const link = Number.isInteger(linkId) && linkId > 0 ? await get<{ id: number; mailing_id: number; url: string }>('SELECT * FROM mailing_links WHERE id = ?', linkId) : undefined;
  if (!link) return void res.status(404).type('text/plain').send('Lien introuvable.');
  const rec = await recipientByToken(req.params.token);
  let target = link.url;
  if (rec && rec.mailing_id === link.mailing_id) {
    target = personalize(link.url, recipientVars(rec), 'url');
    await tx(async () => {
      await run('UPDATE mailing_recipients SET clicked_at = COALESCE(clicked_at, now()), click_count = click_count + 1, opened_at = COALESCE(opened_at, now()) WHERE id = ?', rec.id);
      await run('UPDATE mailing_links SET click_count = click_count + 1 WHERE id = ?', link.id);
      await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, link_id, user_agent) VALUES (?, ?, 'click', ?, ?)", rec.mailing_id, rec.id, link.id, ua(req));
    }).catch((e) => console.error('Suivi clic', e));
  }
  if (!/^https?:\/\/[^\s]+$/i.test(target)) target = link.url;
  noStore(res);
  res.redirect(302, target);
});

// Les pages affichées ont besoin des paramètres (nom de l'organisation, couleurs)
r.use(['/v', '/u'], async (_req, _res, next) => {
  await loadSettings();
  next();
});

r.get('/v/:token', async (req, res) => {
  const rec = await recipientByToken(req.params.token);
  if (!rec) return void res.status(404).send(publicPage(req, res, 'Message introuvable', html`<div class="card center-box">${icon('alert', 'icon error-icon')}<h1>Message introuvable</h1><p class="muted">Ce lien n’est plus valide.</p></div>`));
  const m = await get<Mailing>('SELECT * FROM mailings WHERE id = ?', rec.mailing_id);
  if (!m) return void res.status(404).send('Message introuvable.');
  const links = new Map((await get<{ j: [string, number][] }>("SELECT COALESCE(json_agg(json_build_array(url, id)), '[]') AS j FROM mailing_links WHERE mailing_id = ?", m.id))?.j ?? []);
  const author = m.created_by ? await get<{ signature_html: string }>('SELECT signature_html FROM users WHERE id = ?', m.created_by) : undefined;
  const msg = buildMessage(m, rec, { token: req.params.token, links, signatureHtml: author?.signature_html ?? '', web: true });
  await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, user_agent) VALUES (?, ?, 'view', ?)", rec.mailing_id, rec.id, ua(req));
  await recordOpen(rec, req);
  // Page isolée : aucun script, formulaires désactivés
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation");
  noStore(res);
  res.type('html').send(msg.html);
});

// ---------------------------------------------------------------------------
// Désinscription
// ---------------------------------------------------------------------------
const maskEmail = (e: string) => e.replace(/^(.{1,2})[^@]*(@.*)$/, (_m, a: string, b: string) => `${a}•••${b}`);

async function unsubscribe(rec: Rec, req: Request, how: 'page' | 'one-click'): Promise<void> {
  await tx(async () => {
    await run("INSERT INTO suppressions (email, reason, mailing_id, detail) VALUES (?, 'unsubscribe', ?, ?) ON CONFLICT (email) DO NOTHING",
      rec.email, rec.mailing_id, how === 'one-click' ? 'Désinscription en un clic depuis la messagerie' : 'Désinscription depuis le lien de l’e-mail');
    if (!rec.unsubscribed_at) {
      await run('UPDATE mailing_recipients SET unsubscribed_at = now() WHERE id = ?', rec.id);
      await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, user_agent) VALUES (?, ?, 'unsubscribe', ?)", rec.mailing_id, rec.id, ua(req));
    }
    await run('UPDATE contacts SET newsletter = false WHERE email = ? AND newsletter', rec.email);
    await run('UPDATE organisations SET newsletter = false WHERE email = ? AND newsletter', rec.email);
  });
  await audit(null, 'recipient.unsubscribed', 'mailing', rec.mailing_id, { recipient: rec.id, how });
}

function unsubPage(req: Request, res: Response, token: string, rec: Rec | undefined, state: 'ask' | 'done' | 'again' | 'test' | 'invalid'): string {
  const org = settings().org_name;
  const body = {
    test: html`<div class="card center-box">${icon('mail', 'icon success-icon')}<h1>Lien de désinscription (test)</h1><p class="muted">Dans les vrais envois, ce lien permet au destinataire de se désinscrire en un clic.</p></div>`,
    invalid: html`<div class="card center-box">${icon('alert', 'icon error-icon')}<h1>Lien invalide</h1><p class="muted">Ce lien de désinscription n’est pas valide. Si vous souhaitez ne plus recevoir nos e-mails, répondez simplement à l’un d’eux en le demandant.</p></div>`,
    ask: html`<div class="card center-box">${icon('mail', 'icon success-icon')}<h1>Se désinscrire</h1>
      <p>Vous ne recevrez plus les e-mailings de <strong>${org}</strong> à l’adresse <strong>${maskEmail(rec?.email ?? '')}</strong>.</p>
      <form method="post" action="/u/${token}"><button class="btn btn-primary btn-lg" type="submit">Confirmer la désinscription</button></form></div>`,
    done: html`<div class="card center-box">${icon('check', 'icon success-icon')}<h1>Vous êtes désinscrit(e)</h1>
      <p class="muted">L’adresse <strong>${maskEmail(rec?.email ?? '')}</strong> ne recevra plus les e-mailings de ${org}. Les communications obligatoires (par exemple statutaires) peuvent toutefois continuer.</p>
      <form method="post" action="/u/${token}/reabonner"><button class="btn btn-secondary" type="submit">Je me suis trompé(e) : me réabonner</button></form></div>`,
    again: html`<div class="card center-box">${icon('check', 'icon success-icon')}<h1>Réabonnement confirmé</h1><p class="muted">Merci ! Vous recevrez à nouveau les e-mailings de ${org}.</p></div>`,
  }[state];
  return publicPage(req, res, 'Désinscription', body);
}

r.get('/u/:token', async (req, res) => {
  noStore(res);
  if (req.params.token === 'test') return void res.send(unsubPage(req, res, 'test', undefined, 'test'));
  const rec = await recipientByToken(req.params.token);
  if (!rec) return void res.status(404).send(unsubPage(req, res, '', undefined, 'invalid'));
  const suppressed = await get('SELECT 1 FROM suppressions WHERE email = ?', rec.email);
  res.send(unsubPage(req, res, req.params.token, rec, suppressed ? 'done' : 'ask'));
});

// Désinscription : formulaire de la page ou POST « List-Unsubscribe=One-Click » envoyé par la messagerie (RFC 8058).
// Le jeton secret de l'URL suffit à autoriser l'action (pas de jeton CSRF possible pour un envoi par la messagerie).
r.post('/u/:token', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  noStore(res);
  await loadSettings();
  const rec = await recipientByToken(req.params.token);
  const oneClick = String((req.body as Record<string, unknown> | undefined)?.['List-Unsubscribe'] ?? '') === 'One-Click' || !String(req.headers['content-type'] || '').includes('urlencoded');
  if (!rec) return void (oneClick ? res.status(404).type('text/plain').send('Lien invalide.') : res.status(404).send(unsubPage(req, res, '', undefined, 'invalid')));
  await unsubscribe(rec, req, oneClick ? 'one-click' : 'page');
  if (oneClick) return void res.type('text/plain').send('Désinscription enregistrée.');
  res.send(unsubPage(req, res, req.params.token, rec, 'done'));
});

r.post('/u/:token/reabonner', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  noStore(res);
  await loadSettings();
  const rec = await recipientByToken(req.params.token);
  if (!rec) return void res.status(404).send(unsubPage(req, res, '', undefined, 'invalid'));
  await tx(async () => {
    // Seule une désinscription volontaire peut être annulée par la personne (pas une erreur ou une plainte)
    await run("DELETE FROM suppressions WHERE email = ? AND reason = 'unsubscribe'", rec.email);
    await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, user_agent) VALUES (?, ?, 'resubscribe', ?)", rec.mailing_id, rec.id, ua(req));
    await run("UPDATE contacts SET newsletter = true, consent_at = now(), consent_source = 'form' WHERE email = ?", rec.email);
  });
  await audit(null, 'recipient.resubscribed', 'mailing', rec.mailing_id, { recipient: rec.id });
  res.send(unsubPage(req, res, req.params.token, rec, 'again'));
});

export default r;
