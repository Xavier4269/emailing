import { Router, type Request, type Response } from 'express';
import { config, smtpEnabled, storageRemote } from '../config.ts';
import { all, get, run, scalar, setSetting, settings, tx } from '../db/index.ts';
import { audit, flash, NotFoundError, rateLimited, requirePerm, revokeUserSessions, ROLE_HELP, ROLE_LABELS, type Role } from '../lib/auth.ts';
import { sendCsv } from '../lib/csv.ts';
import { fmtDateTime, isoNow, num, today } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { processOutbox, queueEmail, transportLabel } from '../lib/mailer.ts';
import { verifyPassword } from '../lib/security.ts';
import { Form, parseEmailList, qs } from '../lib/validate.ts';
import { appPage } from '../views/layout.ts';
import { badge, btn, card, checkbox, csrf, empty, field, icon, input, pageHeader, pageParam, pagination, postBtn, select, textarea } from '../views/ui.ts';
import { issueUserToken } from './auth.ts';

const r = Router();

// ---------------------------------------------------------------------------
// Paramètres
// ---------------------------------------------------------------------------
function settingsPage(req: Request, res: Response, errors: Record<string, string> = {}): string {
  const s = settings();
  return appPage(req, res, 'Paramètres', html`
    ${pageHeader('Paramètres', { subtitle: 'Identité de l’organisation, pied de page légal, cadence d’envoi, suivi et sécurité.' })}
    ${Object.keys(errors).length ? html`<div class="flash flash-error">${icon('alert')}<span>${Object.values(errors)[0]}</span></div>` : ''}
    <form method="post" action="/parametres" class="stack">${csrf(req)}
      ${card('Organisation (pied de page des e-mails)', html`<div class="grid-3">
          ${field('Nom', input('org_name', s.org_name, { required: true, maxlength: 120 }), { required: true, error: errors.org_name })}
          ${field('E-mail de contact', input('org_email', s.org_email, { type: 'email' }), { error: errors.org_email })}
          ${field('Site web', input('org_website', s.org_website, { maxlength: 200, placeholder: 'https://' }), { error: errors.org_website })}
        </div>
        ${field('Adresse postale', input('org_address', s.org_address, { maxlength: 200 }), { hint: 'Obligatoire dans les e-mailings commerciaux (identification de l’expéditeur).' })}
        <div class="grid-3">${field('Code postal', input('org_postal_code', s.org_postal_code, { maxlength: 12 }))}${field('Localité', input('org_city', s.org_city, { maxlength: 100 }))}${field('Couleur principale', input('org_color', s.org_color, { type: 'color' }))}</div>
        ${field('Mention complémentaire du pied de page', textarea('footer_text', s.footer_text, 2, 500), { hint: 'Par ex. numéro d’entreprise, mention RGPD.' })}`)}

      ${card('Cadence d’envoi', html`<div class="grid-3">
          ${field('E-mails par lot', input('batch_size', s.batch_size, { type: 'number', min: 1, max: 1000 }), { hint: 'Envoyés à chaque appel (navigateur ou tâche planifiée).' })}
          ${field('Maximum par heure', input('hourly_limit', s.hourly_limit, { type: 'number', min: 0, max: 10000000 }), { hint: '0 = illimité. Respectez le quota de votre fournisseur SMTP.' })}
          ${field('Maximum par jour', input('daily_limit', s.daily_limit, { type: 'number', min: 0, max: 10000000 }), { hint: '0 = illimité.' })}
        </div>
        <div class="grid-3">
          ${field('Pause entre deux e-mails (ms)', input('delay_ms', s.delay_ms, { type: 'number', min: 0, max: 10000 }), { hint: 'Ralentit l’envoi pour ménager le serveur (0 = aucune).' })}
          ${field('Adresses de test par défaut', input('test_emails', s.test_emails, { maxlength: 400 }), { error: errors.test_emails, hint: 'Séparées par des virgules.' })}
          <dl class="kv small"><dt>Transport</dt><dd>${transportLabel()}</dd><dt>Expéditeur système</dt><dd>${config.mailFrom}</dd></dl>
        </div>`)}

      ${card('Suivi et consentement', html`<div class="grid-3">
        <div class="field">${checkbox('track_opens_default', s.track_opens_default === '1', 'Suivre les ouvertures par défaut')}</div>
        <div class="field">${checkbox('track_clicks_default', s.track_clicks_default === '1', 'Suivre les clics par défaut')}</div>
        <div class="field">${checkbox('require_consent', s.require_consent === '1', 'Exiger le consentement des contacts', 'Le ciblage des contacts et organisations ne retient que ceux qui ont consenti (RGPD).')}</div>
      </div>`)}

      ${card('Sécurité', html`<div class="grid-2">
        <div class="field">${checkbox('enforce_staff_2fa', s.enforce_staff_2fa === '1', 'Double authentification obligatoire', 'Fortement recommandé : chaque utilisateur devra l’activer à sa prochaine connexion.')}</div>
        <dl class="kv small"><dt>Session</dt><dd>Déconnexion après ${config.sessionIdleMinutes} min d’inactivité, ${config.sessionAbsoluteHours} h max.</dd>
          <dt>Mots de passe</dt><dd>scrypt, 12 caractères minimum, verrouillage après 5 échecs.</dd>
          <dt>Stockage</dt><dd>${storageRemote() ? 'Supabase Storage (pièces jointes privées, images publiques)' : 'Disque local (développement)'}</dd>
          <dt>Signature DKIM</dt><dd>${config.dkim ? badge(`Active (${config.dkim.domainName})`, 'green') : badge('Non configurée', 'amber')}</dd></dl></div>`)}

      <div class="form-actions sticky"><button class="btn btn-primary" type="submit">Enregistrer les paramètres</button></div>
    </form>

    <div class="grid-2">
      ${card('Tâche planifiée', html`<p class="small">L’adresse <code>${config.baseUrl}/taches/envoi</code> démarre les campagnes programmées et poursuit les envois en cours. Elle est appelée par Vercel Cron, et toutes les minutes par Supabase Cron si l’extension est active (configuration automatique au déploiement, voir README).</p>
        <p class="small muted">Protégée par l’en-tête <code>Authorization: Bearer CRON_SECRET</code>.</p>`)}
      ${card('Export des données', html`<p class="small">Supabase sauvegarde la base chaque jour (Database › Backups). Vous pouvez aussi télécharger un export complet (JSON). Conservez la clé <code>SECRET_KEY</code> séparément : les secrets 2FA y restent chiffrés.</p>
        <form method="post" action="/parametres/sauvegarde" class="row-form">${csrf(req)}${input('password', '', { type: 'password', required: true, autocomplete: 'current-password', placeholder: 'Votre mot de passe' })}<button class="btn btn-secondary" type="submit">${icon('download')}Télécharger</button></form>`)}
    </div>`);
}

r.get('/parametres', requirePerm('settings'), (req, res) => void res.send(settingsPage(req, res)));

const TEXT_KEYS: Record<string, number> = { org_name: 120, org_address: 200, org_postal_code: 12, org_city: 100, footer_text: 500 };
const INT_KEYS: Record<string, [number, number]> = { batch_size: [1, 1000], hourly_limit: [0, 10_000_000], daily_limit: [0, 10_000_000], delay_ms: [0, 10_000] };
const BOOL_KEYS = ['track_opens_default', 'track_clicks_default', 'require_consent', 'enforce_staff_2fa'];

r.post('/parametres', requirePerm('settings'), async (req, res) => {
  const f = new Form(req.body);
  const values: Record<string, string> = {};
  for (const [k, max] of Object.entries(TEXT_KEYS)) values[k] = (k === 'footer_text' ? f.text(k, { max }) : f.line(k, { max, required: k === 'org_name' })) ?? '';
  values.org_email = f.email('org_email') ?? '';
  values.org_website = f.url('org_website', { max: 200 }) ?? '';
  values.org_color = f.color('org_color', '#4f46e5');
  for (const [k, [min, max]] of Object.entries(INT_KEYS)) values[k] = String(f.int(k, { min, max }) ?? min);
  for (const k of BOOL_KEYS) values[k] = f.bool(k) ? '1' : '0';
  const tests = parseEmailList(f.raw('test_emails'), 5);
  if (tests.invalid.length) f.error('test_emails', `Adresse de test invalide : ${tests.invalid[0]}`);
  values.test_emails = tests.emails.join(', ');
  if (!f.ok) return void res.status(400).send(settingsPage(req, res, f.errors));
  const before = settings();
  const changed = Object.keys(values).filter((k) => before[k] !== values[k]);
  for (const [k, v] of Object.entries(values)) await setSetting(k, v);
  await audit(req, 'settings.updated', 'settings', null, { keys: changed });
  flash(res, 'success', 'Paramètres enregistrés.');
  res.redirect('/parametres');
});

const EXPORT_TABLES = ['settings', 'users', 'tags', 'organisations', 'organisation_tags', 'contacts', 'contact_tags', 'sender_profiles', 'email_templates',
  'mailings', 'mailing_attachments', 'mailing_recipients', 'mailing_links', 'suppressions', 'media', 'audit_log'];

r.post('/parametres/sauvegarde', requirePerm('settings'), async (req, res) => {
  const row = await get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', req.user!.id);
  if (await rateLimited(`backup:${req.user!.id}`, 5, 3600_000) || !(await verifyPassword(new Form(req.body).raw('password'), row?.password_hash))) {
    await audit(req, 'backup.denied', 'settings', null);
    flash(res, 'error', 'Mot de passe incorrect.');
    return void res.redirect('/parametres');
  }
  const out: Record<string, unknown[]> = {};
  for (const t of EXPORT_TABLES) out[t] = await all(`SELECT * FROM ${t} ORDER BY 1 LIMIT 500000`);
  for (const u of out.users as { password_hash?: unknown; totp_secret_enc?: unknown }[]) {
    delete u.password_hash;
    delete u.totp_secret_enc;
  }
  for (const rcp of out.mailing_recipients as { token_hash?: unknown }[]) delete rcp.token_hash;
  await audit(req, 'backup.downloaded', 'settings', null);
  res.setHeader('Content-Disposition', `attachment; filename="emailing-export-${today()}.json"`);
  res.json({ exported_at: new Date().toISOString(), tables: out });
});

// ---------------------------------------------------------------------------
// Expéditeurs autorisés (seules ces adresses peuvent apparaître en « De : »)
// ---------------------------------------------------------------------------
interface Sender { id: number; label: string; from_name: string; from_email: string; reply_to: string | null; errors_to: string | null; is_default: boolean; active: boolean }

r.get('/expediteurs', requirePerm('settings'), async (req, res) => {
  const rows = await all<Sender & { used: number }>('SELECT s.*, (SELECT COUNT(*) FROM mailings m WHERE m.sender_profile_id = s.id) AS used FROM sender_profiles s ORDER BY s.active DESC, s.is_default DESC, s.label');
  const edit = Number(req.query.modifier) ? rows.find((s) => s.id === Number(req.query.modifier)) : undefined;
  res.send(appPage(req, res, 'Expéditeurs', html`
    ${pageHeader('Expéditeurs autorisés', { subtitle: 'Les rédacteurs choisissent l’expéditeur d’une campagne dans cette liste : personne ne peut envoyer au nom d’une adresse non déclarée.' })}
    <div class="grid-2-1">
      ${card('', rows.length ? html`<table class="table"><thead><tr><th>Expéditeur</th><th>Réponse à</th><th>Retour des erreurs</th><th></th></tr></thead><tbody>
        ${rows.map((s) => html`<tr><td><strong>${s.label}</strong> ${s.is_default ? badge('Par défaut', 'blue') : ''} ${s.active ? '' : badge('Désactivé', 'gray')}<div class="muted small">${s.from_name} &lt;${s.from_email}&gt;</div></td>
          <td class="small">${s.reply_to ?? '—'}</td><td class="small">${s.errors_to ?? html`<span class="muted">${s.from_email}</span>`}</td>
          <td class="right nowrap">${btn('Modifier', `/expediteurs?modifier=${s.id}`, { tone: 'ghost' })}${postBtn(req, `/expediteurs/${s.id}/actif`, s.active ? 'Désactiver' : 'Activer', { tone: 'ghost' })}${!s.used ? postBtn(req, `/expediteurs/${s.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer cet expéditeur ?' }) : ''}</td></tr>`)}
      </tbody></table>` : empty('Aucun expéditeur', 'Déclarez l’adresse qui enverra vos campagnes (par ex. info@votre-domaine.be).'), { flush: true })}
      ${card(edit ? 'Modifier l’expéditeur' : 'Nouvel expéditeur', html`<form method="post" action="${edit ? `/expediteurs/${edit.id}` : '/expediteurs'}" class="stack">${csrf(req)}
        ${field('Libellé', input('label', edit?.label, { required: true, maxlength: 80, placeholder: 'Lettre d’information' }))}
        ${field('Nom affiché', input('from_name', edit?.from_name ?? settings().org_name, { required: true, maxlength: 100 }))}
        ${field('Adresse d’envoi', input('from_email', edit?.from_email, { type: 'email', required: true }), { hint: 'Domaine à authentifier (SPF, DKIM, DMARC) chez votre fournisseur.' })}
        ${field('Réponses vers', input('reply_to', edit?.reply_to, { type: 'email' }), { hint: 'Facultatif.' })}
        ${field('Retour des erreurs (Return-Path)', input('errors_to', edit?.errors_to, { type: 'email' }), { hint: 'Facultatif : reçoit les rapports de non-distribution.' })}
        ${checkbox('is_default', edit?.is_default, 'Expéditeur par défaut')}
        <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button>${edit ? btn('Annuler', '/expediteurs', { tone: 'ghost' }) : ''}</div></form>`)}
    </div>`));
});

function parseSender(f: Form) {
  return {
    label: f.line('label', { required: true, max: 80 }), from_name: f.line('from_name', { required: true, max: 100 })?.replace(/[<>"]/g, '') ?? null,
    from_email: f.email('from_email', { required: true }), reply_to: f.email('reply_to'), errors_to: f.email('errors_to'), is_default: f.bool('is_default'),
  };
}

async function saveSender(req: Request, res: Response, id: number | null): Promise<void> {
  const f = new Form(req.body);
  const s = parseSender(f);
  if (!f.ok) {
    flash(res, 'error', Object.values(f.errors)[0]);
    return void res.redirect(`/expediteurs${id ? `?modifier=${id}` : ''}`);
  }
  await tx(async () => {
    if (s.is_default) await run('UPDATE sender_profiles SET is_default = false WHERE is_default');
    if (id) await run('UPDATE sender_profiles SET label = ?, from_name = ?, from_email = ?, reply_to = ?, errors_to = ?, is_default = ? WHERE id = ?', s.label, s.from_name, s.from_email, s.reply_to, s.errors_to, s.is_default, id);
    else id = (await run('INSERT INTO sender_profiles (label, from_name, from_email, reply_to, errors_to, is_default) VALUES (?, ?, ?, ?, ?, ?)', s.label, s.from_name, s.from_email, s.reply_to, s.errors_to, s.is_default || !(await scalar('SELECT COUNT(*) FROM sender_profiles')))).id;
  });
  await audit(req, 'sender.saved', 'sender', id, { from: s.from_email });
  flash(res, 'success', 'Expéditeur enregistré.');
  res.redirect('/expediteurs');
}

r.post('/expediteurs', requirePerm('settings'), (req, res) => saveSender(req, res, null));
r.post('/expediteurs/:id', requirePerm('settings'), async (req, res) => {
  if (!(await get('SELECT 1 FROM sender_profiles WHERE id = ?', Number(req.params.id)))) throw new NotFoundError('Expéditeur');
  await saveSender(req, res, Number(req.params.id));
});
r.post('/expediteurs/:id/actif', requirePerm('settings'), async (req, res) => {
  await run('UPDATE sender_profiles SET active = NOT active, is_default = CASE WHEN active THEN false ELSE is_default END WHERE id = ?', Number(req.params.id));
  await audit(req, 'sender.toggled', 'sender', Number(req.params.id));
  res.redirect('/expediteurs');
});
r.post('/expediteurs/:id/supprimer', requirePerm('settings'), async (req, res) => {
  await run('DELETE FROM sender_profiles WHERE id = ? AND NOT EXISTS (SELECT 1 FROM mailings WHERE sender_profile_id = ?)', Number(req.params.id), Number(req.params.id));
  await audit(req, 'sender.deleted', 'sender', Number(req.params.id));
  res.redirect('/expediteurs');
});

// ---------------------------------------------------------------------------
// Utilisateurs
// ---------------------------------------------------------------------------
const ROLES: Role[] = ['admin', 'responsable', 'redacteur', 'lecteur'];

r.get('/utilisateurs', requirePerm('users'), async (req, res) => {
  const users = await all<{ id: number; email: string; name: string; role: Role; active: boolean; totp_enabled: boolean; last_login_at: string | null; password_hash: string | null; locked_until: string | null }>(
    'SELECT * FROM users ORDER BY active DESC, name');
  res.send(appPage(req, res, 'Utilisateurs', html`
    ${pageHeader('Utilisateurs', { subtitle: 'Comptes ayant accès à l’application. Chaque rôle est vérifié côté serveur sur chaque action.' })}
    <div class="grid-2-1">
      ${card('', html`<table class="table"><thead><tr><th>Utilisateur</th><th>Rôle</th><th>2FA</th><th>Dernière connexion</th><th></th></tr></thead><tbody>
        ${users.map((u) => html`<tr><td><strong>${u.name}</strong><div class="muted small">${u.email}</div></td>
          <td>${u.id === req.user!.id ? ROLE_LABELS[u.role] : html`<form method="post" action="/utilisateurs/${u.id}/role" class="inline">${csrf(req)}${select('role', ROLES.map((x) => [x, ROLE_LABELS[x]]), u.role, { autosubmit: true })}</form>`}</td>
          <td>${u.totp_enabled ? badge('Activée', 'green') : badge('Non', 'amber')}</td>
          <td>${!u.active ? badge('Désactivé', 'gray') : !u.password_hash ? badge('Invitation envoyée', 'blue') : u.locked_until && u.locked_until > isoNow() ? badge('Verrouillé', 'red') : fmtDateTime(u.last_login_at)}</td>
          <td class="right nowrap">${u.id !== req.user!.id ? html`
            ${u.totp_enabled ? postBtn(req, `/utilisateurs/${u.id}/reset-2fa`, 'Réinit. 2FA', { tone: 'ghost', confirm: 'Réinitialiser la double authentification de cet utilisateur ?' }) : ''}
            ${!u.password_hash && u.active ? postBtn(req, `/utilisateurs/${u.id}/reinviter`, 'Renvoyer', { tone: 'ghost' }) : ''}
            ${postBtn(req, `/utilisateurs/${u.id}/actif`, u.active ? 'Désactiver' : 'Réactiver', { tone: 'ghost', confirm: u.active ? 'Désactiver ce compte ? Ses sessions seront fermées.' : undefined })}` : badge('Vous', 'violet')}</td></tr>`)}
      </tbody></table>`, { flush: true })}
      ${card('Inviter un utilisateur', html`<form method="post" action="/utilisateurs" class="stack">${csrf(req)}
        ${field('Nom', input('name', '', { required: true, maxlength: 100 }))}
        ${field('E-mail', input('email', '', { type: 'email', required: true }))}
        ${field('Rôle', select('role', ROLES.map((x) => [x, ROLE_LABELS[x]]), 'redacteur'))}
        <button class="btn btn-primary" type="submit">Envoyer l’invitation</button></form>
        <dl class="kv small roles">${ROLES.map((x) => html`<dt>${ROLE_LABELS[x]}</dt><dd>${ROLE_HELP[x]}</dd>`)}</dl>`)}
    </div>`));
});

async function sendInvite(id: number, email: string, name: string): Promise<void> {
  const link = await issueUserToken(id, 'invite');
  await queueEmail({ to: email, subject: `Invitation — ${settings().org_name} (e-mailing)`, kind: 'security',
    text: `Bonjour ${name},\n\nVous êtes invité(e) à rejoindre l'application d'e-mailing de ${settings().org_name}.\nChoisissez votre mot de passe (lien valable 7 jours) :\n${link}\n\nLa double authentification vous sera demandée à la première connexion.` });
}

r.post('/utilisateurs', requirePerm('users'), async (req, res) => {
  const f = new Form(req.body);
  const name = f.line('name', { required: true, max: 100 });
  const email = f.email('email', { required: true });
  const role = f.oneOf('role', ROLES) ?? 'lecteur';
  if (!f.ok) { flash(res, 'error', Object.values(f.errors)[0]); return void res.redirect('/utilisateurs'); }
  if (await get('SELECT 1 FROM users WHERE email = ?', email)) { flash(res, 'error', 'Un compte existe déjà avec cette adresse.'); return void res.redirect('/utilisateurs'); }
  const id = (await run('INSERT INTO users (email, name, role) VALUES (?, ?, ?)', email, name, role)).id;
  await sendInvite(id, email!, name!);
  await audit(req, 'user.invited', 'user', id, { role });
  flash(res, 'success', 'Invitation envoyée.');
  res.redirect('/utilisateurs');
});

const loadUser = async (req: Request) => {
  const u = await get<{ id: number; email: string; name: string; role: Role; active: boolean }>('SELECT * FROM users WHERE id = ?', Number(req.params.id));
  if (!u || u.id === req.user!.id) throw new NotFoundError('Utilisateur');
  return u;
};
const adminsLeft = async (exceptId: number) => await scalar("SELECT COUNT(*) FROM users WHERE role = 'admin' AND active AND id <> ?", exceptId);

r.post('/utilisateurs/:id/role', requirePerm('users'), async (req, res) => {
  const u = await loadUser(req);
  const role = new Form(req.body).oneOf('role', ROLES);
  if (role && role !== u.role) {
    if (u.role === 'admin' && !await adminsLeft(u.id)) flash(res, 'error', 'Il doit rester au moins un administrateur.');
    else {
      await run('UPDATE users SET role = ? WHERE id = ?', role, u.id);
      await revokeUserSessions(u.id);
      await audit(req, 'user.role_changed', 'user', u.id, { from: u.role, to: role });
      flash(res, 'success', 'Rôle modifié.');
    }
  }
  res.redirect('/utilisateurs');
});

r.post('/utilisateurs/:id/actif', requirePerm('users'), async (req, res) => {
  const u = await loadUser(req);
  if (u.active && u.role === 'admin' && !await adminsLeft(u.id)) { flash(res, 'error', 'Il doit rester au moins un administrateur actif.'); return void res.redirect('/utilisateurs'); }
  await run('UPDATE users SET active = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', !u.active, u.id);
  if (u.active) await revokeUserSessions(u.id);
  await audit(req, u.active ? 'user.deactivated' : 'user.reactivated', 'user', u.id);
  res.redirect('/utilisateurs');
});

r.post('/utilisateurs/:id/reset-2fa', requirePerm('users'), async (req, res) => {
  const u = await loadUser(req);
  await run('UPDATE users SET totp_enabled = false, totp_secret_enc = NULL, totp_last_step = 0 WHERE id = ?', u.id);
  await revokeUserSessions(u.id);
  await audit(req, 'user.mfa_reset', 'user', u.id);
  flash(res, 'success', 'Double authentification réinitialisée.');
  res.redirect('/utilisateurs');
});

r.post('/utilisateurs/:id/reinviter', requirePerm('users'), async (req, res) => {
  const u = await loadUser(req);
  await sendInvite(u.id, u.email, u.name);
  await audit(req, 'user.reinvited', 'user', u.id);
  flash(res, 'success', 'Invitation renvoyée.');
  res.redirect('/utilisateurs');
});

// ---------------------------------------------------------------------------
// Journal d'audit et historique des données
// ---------------------------------------------------------------------------
r.get('/audit', requirePerm('audit'), async (req, res) => {
  const q = qs(req.query.q);
  const page = pageParam(req);
  const where = q ? 'WHERE action ILIKE ? OR user_label ILIKE ? OR ip ILIKE ? OR entity ILIKE ?' : "WHERE ? = ''";
  const params = q ? [`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`] : [''];
  if (req.query.format === 'csv') {
    const rows = await all<{ at: string; user_label: string; ip: string; action: string; entity: string; entity_id: number; details: string }>(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT 50000`, ...params);
    await audit(req, 'audit.exported', 'audit', null);
    return void sendCsv(res, `audit-${today()}.csv`, ['Date', 'Utilisateur', 'IP', 'Action', 'Objet', 'ID', 'Détails'], rows.map((a) => [fmtDateTime(a.at), a.user_label, a.ip, a.action, a.entity, a.entity_id, a.details]));
  }
  const total = await scalar(`SELECT COUNT(*) FROM audit_log ${where}`, ...params);
  const rows = await all<{ at: string; user_label: string; ip: string | null; action: string; entity: string | null; entity_id: number | null; details: string | null }>(
    `SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const link = (entity: string | null, id: number | null) => {
    const base = { mailing: '/emailings', contact: '/contacts', organisation: '/organisations', template: '/modeles' }[entity ?? ''];
    return base && id ? html`<a href="${base}/${id}">${entity} #${id}</a>` : html`${entity ?? ''}${id ? ` #${id}` : ''}`;
  };
  res.send(appPage(req, res, "Journal d'audit", html`
    ${pageHeader("Journal d'audit", { subtitle: 'Connexions, envois, exports, désinscriptions et modifications sensibles. Le journal ne peut être ni modifié ni effacé.',
      actions: html`${btn('Historique des données', '/audit/historique', { icon: 'refresh', tone: 'ghost' })}${btn('Export CSV', `/audit?format=csv&q=${encodeURIComponent(q)}`, { icon: 'download', tone: 'ghost' })}` })}
    <form class="filters" method="get"><input type="search" name="q" value="${q}" placeholder="Action (ex. mailing.send_started), utilisateur, IP…" maxlength="100"><button class="btn btn-secondary">Filtrer</button></form>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Utilisateur</th><th>IP</th><th>Action</th><th>Objet</th><th>Détails</th></tr></thead><tbody>
      ${rows.map((a) => html`<tr><td class="nowrap muted">${fmtDateTime(a.at)}</td><td>${a.user_label}</td><td class="muted">${a.ip ?? ''}</td>
        <td><code class="${/failed|denied|locked|too_many|paused_on_error/.test(a.action) ? 'neg' : ''}">${a.action}</code></td><td>${link(a.entity, a.entity_id)}</td><td class="muted small truncate" title="${a.details ?? ''}">${a.details ?? ''}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucune entrée', ''), { flush: true })}`));
});

const HISTORY_TABLES = ['mailings', 'contacts', 'organisations', 'suppressions', 'sender_profiles', 'email_templates', 'users', 'settings', 'tags', 'contact_tags', 'organisation_tags', 'mailing_attachments', 'media'];

r.get('/audit/historique', requirePerm('audit'), async (req, res) => {
  const table = HISTORY_TABLES.includes(qs(req.query.table)) ? qs(req.query.table) : '';
  const rowId = /^[\w.@+-]{1,254}$/.test(qs(req.query.id)) ? qs(req.query.id) : '';
  const page = pageParam(req);
  const where = "WHERE (? = '' OR table_name = ?) AND (? = '' OR row_id = ?)";
  const params = [table, table, rowId, rowId];
  const total = await scalar(`SELECT COUNT(*) FROM data_history ${where}`, ...params);
  const rows = await all<{ at: string; table_name: string; row_id: string | null; operation: string; app_user: string | null; old_data: Record<string, unknown> | null; new_data: Record<string, unknown> | null }>(
    `SELECT at, table_name, row_id, operation, app_user, old_data, new_data FROM data_history ${where} ORDER BY id DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const diff = (o: Record<string, unknown> | null, n: Record<string, unknown> | null) => {
    const keys = [...new Set([...Object.keys(o ?? {}), ...Object.keys(n ?? {})])].filter((k) => k !== 'updated_at' && JSON.stringify(o?.[k]) !== JSON.stringify(n?.[k]));
    const show = (v: unknown, k: string) => (v === null || v === undefined ? '∅' : /_enc$|token_hash/.test(k) ? '•••• (secret)' : String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 80));
    return html`${keys.slice(0, 12).map((k) => html`<div class="small"><code>${k}</code> ${o ? html`<span class="neg">${show(o[k], k)}</span> → ` : ''}<span class="pos">${show(n?.[k], k)}</span></div>`)}${keys.length > 12 ? html`<div class="muted small">… ${keys.length - 12} autres champs</div>` : ''}`;
  };
  res.send(appPage(req, res, 'Historique des données', html`
    ${pageHeader('Historique des données', { crumbs: [["Journal d'audit", '/audit']], subtitle: 'Chaque création, modification et suppression est enregistrée automatiquement par la base, avec la valeur avant et après.' })}
    <form class="filters" method="get">
      <select name="table" data-autosubmit><option value="">Toutes les tables</option>${HISTORY_TABLES.map((t) => html`<option value="${t}" ${t === table ? 'selected' : ''}>${t}</option>`)}</select>
      <input type="search" name="id" value="${rowId}" placeholder="Identifiant ou e-mail" maxlength="254"><button class="btn btn-secondary">Filtrer</button>
    </form>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Utilisateur</th><th>Table</th><th>Opération</th><th>Changements</th></tr></thead><tbody>
      ${rows.map((h) => html`<tr><td class="nowrap muted">${fmtDateTime(h.at)}</td><td class="small">${h.app_user ?? html`<span class="muted">système / public</span>`}</td>
        <td><a href="?table=${h.table_name}&id=${encodeURIComponent(h.row_id ?? '')}">${h.table_name} #${h.row_id ?? ''}</a></td>
        <td>${badge({ INSERT: 'Création', UPDATE: 'Modification', DELETE: 'Suppression' }[h.operation] ?? h.operation, h.operation === 'DELETE' ? 'red' : h.operation === 'INSERT' ? 'green' : 'blue')}</td>
        <td>${diff(h.old_data, h.new_data)}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucune modification', ''), { flush: true })}`));
});

// ---------------------------------------------------------------------------
// Journal des e-mails unitaires (invitations, sécurité, tests)
// ---------------------------------------------------------------------------
r.get('/journal', requirePerm('settings'), async (req, res) => {
  const status = qs(req.query.statut);
  const page = pageParam(req);
  const valid = ['queued', 'sent', 'failed', 'logged'].includes(status);
  const where = valid ? 'WHERE status = ?' : "WHERE ? = ''";
  const total = await scalar(`SELECT COUNT(*) FROM email_outbox ${where}`, valid ? status : '');
  const rows = await all<{ id: number; to_email: string; subject: string; kind: string; status: string; error: string | null; created_at: string; body_text: string; mailing_id: number | null }>(
    `SELECT * FROM email_outbox ${where} ORDER BY id DESC LIMIT 50 OFFSET ?`, valid ? status : '', (page - 1) * 50);
  const tone = { sent: 'green', logged: 'blue', queued: 'amber', failed: 'red' } as const;
  const kinds: Record<string, string> = { system: 'Système', security: 'Sécurité', test: 'Test de campagne' };
  res.send(appPage(req, res, 'Journal des e-mails', html`
    ${pageHeader('Journal des e-mails', { subtitle: smtpEnabled() ? 'E-mails unitaires : invitations, mots de passe, tests de campagne.' : 'SMTP non configuré : les e-mails unitaires sont journalisés ici sans être envoyés.',
      actions: await scalar("SELECT COUNT(*) FROM email_outbox WHERE status = 'failed' AND kind <> 'test'") ? postBtn(req, '/journal/relancer', 'Réessayer les échecs', { icon: 'refresh' }) : '' })}
    <div class="tabs">${[['', 'Tous'], ['sent', 'Envoyés'], ['logged', 'Journalisés'], ['queued', 'En file'], ['failed', 'Échecs']].map(([k, l]) => html`<a href="?statut=${k}" class="${status === k ? 'active' : ''}">${l}</a>`)}</div>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Destinataire</th><th>Objet</th><th>Nature</th><th>Statut</th></tr></thead><tbody>
      ${rows.map((e) => html`<tr><td class="nowrap muted">${fmtDateTime(e.created_at)}</td><td>${e.to_email}</td>
        <td><details><summary>${e.subject}</summary><pre class="mail-body">${e.body_text}</pre></details>${e.mailing_id ? html`<a class="small" href="/emailings/${e.mailing_id}">campagne #${e.mailing_id}</a>` : ''}</td><td>${kinds[e.kind] ?? e.kind}</td>
        <td>${badge({ sent: 'Envoyé', logged: 'Journalisé', queued: 'En file', failed: 'Échec' }[e.status as 'sent'] ?? e.status, tone[e.status as 'sent'] ?? 'gray')}${e.error ? html`<div class="muted small">${e.error}</div>` : ''}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucun e-mail', ''), { flush: true })}`));
});

r.post('/journal/relancer', requirePerm('settings'), async (req, res) => {
  await run("UPDATE email_outbox SET status = 'queued', attempts = 0 WHERE status = 'failed' AND kind <> 'test'");
  await processOutbox();
  await audit(req, 'mail.retry_failed', 'outbox', null);
  flash(res, 'success', 'Les e-mails en échec ont été remis en file.');
  res.redirect('/journal');
});

export { num };
export default r;
