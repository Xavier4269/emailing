import { randomUUID, createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { waitUntil } from '@vercel/functions';
import { config } from '../config.ts';
import { all, get, run, scalar, setting, settingInt, settings } from '../db/index.ts';
import { audit, can, csrfAfterUpload, flash, rateLimited, requirePerm, UserError } from '../lib/auth.ts';
import { sendCsv } from '../lib/csv.ts';
import { bytes, fmtDateTime, fromLocalInput, num, pct, toLocalInput } from '../lib/format.ts';
import { html, raw } from '../lib/html.ts';
import { canSend, classifyError, domainOf, sendMessage, transportLabel } from '../lib/mailer.ts';
import { buildMessage, SAMPLE_RECIPIENT, VARIABLES, type RecipientData } from '../lib/render.ts';
import { sanitizeEmailHtml } from '../lib/sanitize.ts';
import { ATTACHMENT_EXT, checkFile, deleteFiles, getFile, putFile, safeFileName } from '../lib/storage.ts';
import { Form, parseEmailList, qs } from '../lib/validate.ts';
import {
  backToDraft, cancel, checklist, cloneMailing, deleteMailing, isEditable, loadMailing, pause, recipientsEditable, retryErrors,
  RECIPIENT_STATUS, schedule, SOURCES, startSending, STATUS, statsFor, statsMap, unschedule, validateMailing, type Mailing, type Stats,
} from '../services/mailings.ts';
import { processSending } from '../services/sender.ts';
import { addContacts, addFreeRows, addOrganisations, addUsers, countContacts, describe, KINDS, parseFreeList } from '../services/targets.ts';
import { appPage } from '../views/layout.ts';
import {
  badge, btn, card, checkbox, chips, csrf, donut, empty, field, hbar, icon, input, pageHeader, pageParam, pagination, postBtn, progress,
  select, stackedBars, stat, statusBadge, textarea,
} from '../views/ui.ts';

const r = Router();
const PER_PAGE = 50;

const uploadAttachment = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxAttachmentBytes, files: 1, fields: 5 } }).single('file');
const uploadCsv = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 } }).single('file');

const ok = (res: Response, url: string, text: string) => { flash(res, 'success', text); res.redirect(url); };
const fail = (res: Response, url: string, text: string) => { flash(res, 'error', text); res.redirect(url); };

/** Exécute une action ; une erreur métier (UserError) devient un message à l'écran. */
async function attempt(res: Response, url: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const msg = await fn();
    if (msg) ok(res, url, msg);
    else res.redirect(url);
  } catch (e) {
    if (e instanceof UserError || /Transition|figé|ne peut|Impossible/.test((e as Error).message)) fail(res, url, (e as Error).message);
    else throw e;
  }
}

const senderOptions = async (): Promise<[number, string][]> =>
  (await all<{ id: number; label: string; from_name: string; from_email: string }>('SELECT * FROM sender_profiles WHERE active ORDER BY is_default DESC, label'))
    .map((s) => [s.id, `${s.label} — ${s.from_name} <${s.from_email}>`]);

// ---------------------------------------------------------------------------
// Liste des campagnes
// ---------------------------------------------------------------------------
const TABS: [string, string, string[]][] = [
  ['', 'Toutes', []],
  ['brouillons', 'Brouillons', ['draft']],
  ['a-envoyer', 'À envoyer', ['validated', 'scheduled']],
  ['en-cours', 'En cours', ['sending', 'paused']],
  ['envoyees', 'Envoyées', ['sent']],
  ['annulees', 'Annulées', ['cancelled']],
];

r.get('/', requirePerm('mailing:read'), async (req, res) => {
  const tab = TABS.find((t) => t[0] === qs(req.query.statut)) ?? TABS[0];
  const q = qs(req.query.q);
  const page = pageParam(req);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (tab[2].length) { where.push(`status IN (${tab[2].map(() => '?').join(',')})`); params.push(...tab[2]); }
  if (q) { where.push('(title ILIKE ? OR subject ILIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await scalar(`SELECT COUNT(*) FROM mailings ${w}`, ...params);
  const rows = await all<Mailing>(`SELECT * FROM mailings ${w} ORDER BY COALESCE(started_at, scheduled_at, created_at) DESC, id DESC LIMIT ? OFFSET ?`, ...params, PER_PAGE, (page - 1) * PER_PAGE);
  const stats = await statsMap(rows.map((m) => m.id));
  const k = await get<{ sent30: number; opened30: number; active: number; total: number }>(
    `SELECT (SELECT COUNT(*) FROM mailing_recipients WHERE sent_at > now() - interval '30 days') AS sent30,
            (SELECT COUNT(*) FROM mailing_recipients WHERE sent_at > now() - interval '30 days' AND opened_at IS NOT NULL) AS opened30,
            (SELECT COUNT(*) FROM mailings WHERE status IN ('sending','paused','scheduled')) AS active,
            (SELECT COUNT(*) FROM mailings) AS total`);

  res.send(appPage(req, res, 'Campagnes', html`
    ${pageHeader('Campagnes d’e-mailing', {
      subtitle: 'Créez, testez, ciblez et envoyez vos e-mails groupés, puis suivez ouvertures, clics et désinscriptions.',
      actions: can(req.user, 'mailing:write') ? btn('Nouvelle campagne', '/emailings/nouveau', { icon: 'plus', tone: 'primary' }) : '' })}
    ${!canSend() ? html`<div class="flash flash-info">${icon('alert')}<span>Aucun serveur SMTP n’est configuré : les envois sont impossibles. Renseignez <code>SMTP_HOST</code>, <code>SMTP_USER</code> et <code>SMTP_PASS</code> dans les variables d’environnement.</span></div>` : ''}
    <div class="stats">
      ${stat('Campagnes', num(k?.total))}
      ${stat('En cours ou programmées', num(k?.active), { tone: k?.active ? 'amber' : undefined })}
      ${stat('E-mails envoyés (30 j)', num(k?.sent30))}
      ${stat('Taux d’ouverture (30 j)', pct(k?.opened30 ?? 0, k?.sent30 ?? 0), { hint: 'Ouvertures uniques / e-mails envoyés' })}
    </div>
    <div class="tabs">${TABS.map(([key, label]) => html`<a href="?statut=${key}" class="${tab[0] === key ? 'active' : ''}">${label}</a>`)}</div>
    <form class="filters" method="get"><input type="hidden" name="statut" value="${tab[0]}"><input type="search" name="q" value="${q}" placeholder="Titre ou objet…" maxlength="100"><button class="btn btn-secondary">Rechercher</button></form>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Campagne</th><th>Statut</th><th class="right">Destinataires</th><th class="right">Envoyés</th><th class="right">Ouverture</th><th class="right">Clics</th><th>Date</th></tr></thead><tbody>
      ${rows.map((m) => {
        const s = stats.get(m.id);
        return html`<tr data-href="/emailings/${m.id}"><td><a class="cell-main" href="/emailings/${m.id}"><span><strong>${m.title}</strong><small class="muted">${m.subject || '(sans objet)'}</small></span></a></td>
          <td>${statusBadge(STATUS, m.status)}${m.statutory ? html` ${badge('Statutaire', 'violet')}` : ''}</td>
          <td class="right">${num(s?.total)}</td><td class="right">${num(s?.sent)}</td>
          <td class="right">${s?.sent ? pct(s.opened, s.sent) : '—'}</td><td class="right">${s?.sent ? pct(s.clicked, s.sent) : '—'}</td>
          <td class="nowrap muted">${m.status === 'scheduled' ? html`${icon('clock')} ${fmtDateTime(m.scheduled_at)}` : fmtDateTime(m.finished_at ?? m.started_at ?? m.created_at)}</td></tr>`;
      })}
    </tbody></table>${pagination(req, page, total, PER_PAGE)}` : empty('Aucune campagne', 'Créez votre première campagne : rédigez le message, choisissez les destinataires, envoyez un test puis lancez l’envoi.', can(req.user, 'mailing:write') ? btn('Nouvelle campagne', '/emailings/nouveau', { icon: 'plus', tone: 'primary' }) : ''), { flush: true })}`));
});

// ---------------------------------------------------------------------------
// Création / modification
// ---------------------------------------------------------------------------
type Draft = Partial<Pick<Mailing, 'id' | 'title' | 'subject' | 'preheader' | 'sender_profile_id' | 'body_html' | 'bg_color' | 'statutory' | 'track_opens' | 'track_clicks'>>;

async function mailingForm(req: Request, res: Response, m: Draft, errors: Record<string, string> = {}): Promise<string> {
  const senders = await senderOptions();
  const vars = JSON.stringify(VARIABLES);
  return appPage(req, res, m.id ? 'Modifier la campagne' : 'Nouvelle campagne', html`
    ${pageHeader(m.id ? 'Modifier la campagne' : 'Nouvelle campagne', { crumbs: [['Campagnes', '/emailings'], ...(m.id ? [[m.title ?? '', `/emailings/${m.id}`] as [string, string]] : [])] })}
    ${Object.keys(errors).length ? html`<div class="flash flash-error">${icon('alert')}<span>${Object.values(errors)[0]}</span></div>` : ''}
    ${!senders.length ? html`<div class="flash flash-info">${icon('alert')}<span>Aucun expéditeur autorisé n’est défini. ${can(req.user, 'settings') ? html`<a href="/expediteurs">Ajoutez une adresse d’expédition</a> avant de valider la campagne.` : 'Demandez à un administrateur d’en créer un.'}</span></div>` : ''}
    <form method="post" class="grid-2-1" data-unsaved>${csrf(req)}
      <div class="stack">
        <div class="card card-body stack">
          ${field('Titre interne', input('title', m.title, { required: true, maxlength: 150, placeholder: 'Lettre d’information de décembre' }), { required: true, error: errors.title, hint: 'Visible uniquement dans l’application.' })}
          ${field('Objet de l’e-mail', input('subject', m.subject, { maxlength: 200, placeholder: 'Nos actualités de décembre, {{prenom}}' }), { error: errors.subject, hint: html`Les variables sont acceptées, par ex. <code>{{prenom}}</code>.` })}
          ${field('Texte d’aperçu', input('preheader', m.preheader, { maxlength: 250, placeholder: 'Résumé affiché après l’objet dans la boîte de réception' }), { hint: 'Facultatif, mais il améliore le taux d’ouverture.' })}
        </div>
        <div class="card">
          <header class="card-head"><h2>Message</h2><span class="muted small">Éditeur visuel ou HTML</span></header>
          <div class="card-body">
            <textarea name="body_html" id="f-body_html" rows="22" maxlength="500000" class="code-area" data-editor data-vars="${vars}" data-upload="/media">${m.body_html ?? ''}</textarea>
            ${errors.body_html ? html`<span class="field-error">${errors.body_html}</span>` : ''}
            <p class="muted small editor-help">Variables : ${VARIABLES.map(([v, label]) => html`<code title="${label}">{{${v}}}</code> `)}<br>Le pied de page (adresse de l’organisation, lien de désinscription) est ajouté automatiquement.</p>
          </div>
        </div>
      </div>
      <div class="stack">
        <div class="card card-body stack">
          <h3>Expédition</h3>
          ${field('Expéditeur', select('sender_profile_id', senders, m.sender_profile_id ?? senders[0]?.[0] ?? '', { empty: senders.length ? undefined : '— aucun —' }), { error: errors.sender_profile_id, hint: 'Nom, adresse, réponse et retour des erreurs sont définis par l’expéditeur.' })}
          ${field('Couleur de fond', input('bg_color', m.bg_color ?? '#f4f5f7', { type: 'color' }))}
        </div>
        <div class="card card-body stack">
          <h3>Suivi et conformité</h3>
          ${checkbox('track_opens', m.track_opens ?? setting('track_opens_default') === '1', 'Suivre les ouvertures', 'Image invisible de 1 pixel : indique qui a ouvert le message.')}
          ${checkbox('track_clicks', m.track_clicks ?? setting('track_clicks_default') === '1', 'Suivre les clics', 'Les liens passent par une redirection qui compte les clics.')}
          ${checkbox('statutory', m.statutory, 'Communication statutaire ou obligatoire', 'Envoyée même aux adresses désinscrites (convocation, information légale). À n’utiliser que si la loi le permet.')}
        </div>
        <div class="form-actions sticky"><button class="btn btn-primary" type="submit">${icon('check')}Enregistrer</button><a class="btn btn-ghost" href="${m.id ? `/emailings/${m.id}` : '/emailings'}">Annuler</a></div>
      </div>
    </form>`, { scripts: ['editor.js'] });
}

function parseMailing(f: Form) {
  const body = sanitizeEmailHtml(f.raw('body_html'));
  if (f.raw('body_html').length > 500_000) f.error('body_html', 'Message trop long (500 000 caractères maximum).');
  return {
    title: f.line('title', { required: true, max: 150 }) ?? '',
    subject: f.line('subject', { max: 200 }) ?? '',
    preheader: f.line('preheader', { max: 250 }) ?? '',
    sender_profile_id: f.int('sender_profile_id', { min: 1 }),
    body_html: body,
    bg_color: f.color('bg_color', '#f4f5f7'),
    statutory: f.bool('statutory'),
    track_opens: f.bool('track_opens'),
    track_clicks: f.bool('track_clicks'),
  };
}

async function checkSender(f: Form, id: number | null): Promise<void> {
  if (id && !(await get('SELECT 1 FROM sender_profiles WHERE id = ? AND active', id))) f.error('sender_profile_id', 'Expéditeur inconnu ou désactivé.');
}

r.get('/nouveau', requirePerm('mailing:write'), async (req, res) => {
  const tplId = Number(req.query.modele);
  const tpl = Number.isInteger(tplId) && tplId > 0 ? await get<{ name: string; subject: string; preheader: string; body_html: string; bg_color: string }>('SELECT * FROM email_templates WHERE id = ?', tplId) : undefined;
  const def = await get<{ id: number }>('SELECT id FROM sender_profiles WHERE active ORDER BY is_default DESC, id LIMIT 1');
  res.send(await mailingForm(req, res, tpl
    ? { title: tpl.name, subject: tpl.subject, preheader: tpl.preheader, body_html: tpl.body_html, bg_color: tpl.bg_color, sender_profile_id: def?.id }
    : { body_html: '<p>Bonjour {{prenom}},</p><p></p><p>Bien cordialement,</p><p>{{signature}}</p>', sender_profile_id: def?.id }));
});

r.post('/nouveau', requirePerm('mailing:write'), async (req, res) => {
  const f = new Form(req.body);
  const m = parseMailing(f);
  await checkSender(f, m.sender_profile_id);
  if (!f.ok) return void res.status(400).send(await mailingForm(req, res, m, f.errors));
  const id = (await run(
    `INSERT INTO mailings (title, subject, preheader, sender_profile_id, body_html, bg_color, statutory, track_opens, track_clicks, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    m.title, m.subject, m.preheader, m.sender_profile_id, m.body_html, m.bg_color, m.statutory, m.track_opens, m.track_clicks, req.user!.id)).id;
  await audit(req, 'mailing.created', 'mailing', id);
  ok(res, `/emailings/${id}/destinataires`, 'Campagne enregistrée. Choisissez maintenant les destinataires.');
});

r.get('/:id/modifier', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  if (!isEditable(m)) return fail(res, `/emailings/${m.id}`, 'Seul un brouillon peut être modifié. Remettez la campagne en brouillon ou dupliquez-la.');
  res.send(await mailingForm(req, res, m));
});

r.post('/:id/modifier', requirePerm('mailing:write'), async (req, res) => {
  const existing = await loadMailing(req.params.id);
  if (!isEditable(existing)) return fail(res, `/emailings/${existing.id}`, 'Seul un brouillon peut être modifié.');
  const f = new Form(req.body);
  const m = parseMailing(f);
  await checkSender(f, m.sender_profile_id);
  if (!f.ok) return void res.status(400).send(await mailingForm(req, res, { ...m, id: existing.id }, f.errors));
  await run(
    `UPDATE mailings SET title = ?, subject = ?, preheader = ?, sender_profile_id = ?, body_html = ?, bg_color = ?, statutory = ?, track_opens = ?, track_clicks = ?
     WHERE id = ? AND status = 'draft'`,
    m.title, m.subject, m.preheader, m.sender_profile_id, m.body_html, m.bg_color, m.statutory, m.track_opens, m.track_clicks, existing.id);
  await audit(req, 'mailing.updated', 'mailing', existing.id);
  ok(res, `/emailings/${existing.id}`, 'Campagne enregistrée.');
});

// ---------------------------------------------------------------------------
// Fiche de la campagne
// ---------------------------------------------------------------------------
function subnav(m: Mailing, active: 'fiche' | 'destinataires' | 'statistiques', s: Stats) {
  return html`<div class="tabs">
    <a href="/emailings/${m.id}" class="${active === 'fiche' ? 'active' : ''}">Campagne</a>
    <a href="/emailings/${m.id}/destinataires" class="${active === 'destinataires' ? 'active' : ''}">Destinataires <span class="muted">${num(s.total)}</span></a>
    <a href="/emailings/${m.id}/statistiques" class="${active === 'statistiques' ? 'active' : ''}">Statistiques</a>
  </div>`;
}

function headerActions(req: Request, m: Mailing, s: Stats) {
  const id = m.id;
  const w = can(req.user, 'mailing:write');
  const send = can(req.user, 'mailing:send');
  const items: unknown[] = [];
  if (m.status === 'draft' && w) {
    items.push(btn('Modifier', `/emailings/${id}/modifier`, { icon: 'edit' }));
    items.push(postBtn(req, `/emailings/${id}/valider`, 'Valider', { tone: 'primary', icon: 'check', confirm: 'Valider la campagne ? Son contenu sera figé (vous pourrez la remettre en brouillon tant qu’elle n’est pas envoyée).' }));
  }
  if (['validated', 'scheduled'].includes(m.status) && send) {
    items.push(postBtn(req, `/emailings/${id}/envoyer`, `Envoyer à ${num(s.pending)} destinataire(s)`, { tone: 'primary', icon: 'send', confirm: `Lancer l’envoi à ${s.pending} destinataire(s) maintenant ? Cette action est irréversible.` }));
  }
  if (m.status === 'paused' && send) items.push(postBtn(req, `/emailings/${id}/envoyer`, 'Reprendre l’envoi', { tone: 'primary', icon: 'play' }));
  if (m.status === 'sending' && send) items.push(postBtn(req, `/emailings/${id}/pause`, 'Mettre en pause', { icon: 'pause' }));
  if (['sent', 'paused'].includes(m.status) && send && s.errors) items.push(postBtn(req, `/emailings/${id}/relancer`, `Relancer les ${num(s.errors)} erreur(s)`, { icon: 'refresh', confirm: 'Remettre en file les destinataires en erreur (hors adresses invalides) et relancer l’envoi ?' }));

  const menu: unknown[] = [];
  if (m.status === 'scheduled' && send) menu.push(postBtn(req, `/emailings/${id}/deprogrammer`, 'Annuler la programmation', { tone: 'ghost', icon: 'clock' }));
  if (['validated', 'scheduled'].includes(m.status) && w) menu.push(postBtn(req, `/emailings/${id}/brouillon`, 'Remettre en brouillon', { tone: 'ghost', icon: 'edit' }));
  if (w) menu.push(html`<form method="post" action="/emailings/${id}/dupliquer" class="stack">${csrf(req)}<strong class="small">Dupliquer la campagne</strong>
    ${checkbox('recipients', true, 'Avec les destinataires')}${checkbox('attachments', true, 'Avec les pièces jointes')}
    <button class="btn btn-secondary btn-sm" type="submit">${icon('copy')}Dupliquer</button></form>`);
  if (w) menu.push(postBtn(req, `/emailings/${id}/modele`, 'Enregistrer comme modèle', { tone: 'ghost', icon: 'template' }));
  if (['validated', 'scheduled', 'paused'].includes(m.status) && send) menu.push(postBtn(req, `/emailings/${id}/annuler`, 'Annuler la campagne', { tone: 'ghost', icon: 'ban', confirm: 'Annuler définitivement cette campagne ? Les e-mails non encore envoyés ne le seront pas.' }));
  if (m.status !== 'sending' && w && (m.status === 'draft' || send)) menu.push(postBtn(req, `/emailings/${id}/supprimer`, 'Supprimer', { tone: 'danger', icon: 'trash', confirm: 'Supprimer définitivement cette campagne, ses destinataires et ses statistiques ?' }));
  if (menu.length) items.push(html`<details class="menu"><summary class="btn btn-secondary">Plus…</summary><div class="menu-body action-list">${menu}</div></details>`);
  return html`${items}`;
}

function mailingHeader(req: Request, m: Mailing, s: Stats) {
  return pageHeader(m.title, {
    crumbs: [['Campagnes', '/emailings']],
    subtitle: html`${statusBadge(STATUS, m.status)} ${m.statutory ? badge('Statutaire', 'violet') : ''} ${m.status === 'scheduled' ? html`<span class="muted">Envoi programmé le ${fmtDateTime(m.scheduled_at)}</span>` : ''}`,
    actions: headerActions(req, m, s),
  });
}

r.get('/:id', requirePerm('mailing:read'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const s = await statsFor(m.id);
  const sender = m.sender_profile_id ? await get<{ label: string; from_name: string; from_email: string; reply_to: string | null; errors_to: string | null }>('SELECT * FROM sender_profiles WHERE id = ?', m.sender_profile_id) : undefined;
  const from = m.status === 'draft' ? sender : m;
  const files = await all<{ id: number; original_name: string; size: number }>('SELECT id, original_name, size FROM mailing_attachments WHERE mailing_id = ? ORDER BY id', m.id);
  const author = m.created_by ? await get<{ name: string }>('SELECT name FROM users WHERE id = ?', m.created_by) : undefined;
  const problems = m.status === 'draft' ? await checklist(m) : [];
  const testDefault = setting('test_emails') || req.user!.email;
  const processed = s.sent + s.errors + s.skipped;

  const progressCard = m.status === 'draft' ? '' : card('Envoi', html`
    ${progress([{ value: s.sent, tone: 'green', label: 'Envoyés' }, { value: s.errors, tone: 'red', label: 'Erreurs' }, { value: s.skipped, tone: 'violet', label: 'Exclus' }], s.total)}
    <dl class="kv small send-kv">
      <dt>Envoyés</dt><dd data-stat="sent">${num(s.sent)} / ${num(s.total)}</dd>
      <dt>À envoyer</dt><dd data-stat="pending">${num(s.pending + s.sending)}</dd>
      <dt>Erreurs</dt><dd data-stat="errors">${num(s.errors)}</dd>
      <dt>Exclus</dt><dd>${num(s.skipped)}</dd>
      ${m.started_at ? html`<dt>Début</dt><dd>${fmtDateTime(m.started_at)}</dd>` : ''}
      ${m.finished_at ? html`<dt>Fin</dt><dd>${fmtDateTime(m.finished_at)}</dd>` : ''}
    </dl>
    ${m.last_error ? html`<div class="flash flash-error small">${icon('alert')}<span>${m.last_error}</span></div>` : ''}
    ${m.status === 'sending' ? (can(req.user, 'mailing:send')
      ? html`<div class="send-loop" data-send-loop="/emailings/${m.id}/lot" data-csrf="${req.csrfToken}">
          <p class="small muted" data-send-status>Envoi en cours depuis ce navigateur… Vous pouvez fermer la page : la tâche planifiée prend le relais.</p>
          <noscript>${postBtn(req, `/emailings/${m.id}/lot`, 'Envoyer le lot suivant', { icon: 'send' })}</noscript>
        </div>`
      : html`<div class="send-loop" data-refresh="15"><p class="small muted">Envoi en cours… (la page se met à jour automatiquement)</p></div>`) : ''}
    ${processed && m.status !== 'sending' ? html`<p class="small"><a href="/emailings/${m.id}/statistiques">Voir les statistiques détaillées →</a></p>` : ''}`);

  res.send(appPage(req, res, m.title, html`
    ${mailingHeader(req, m, s)}
    ${subnav(m, 'fiche', s)}
    <div class="grid-2-1">
      <div class="stack">
        ${card('Aperçu', html`
          <div class="preview-bar"><span class="muted small">Objet : <strong>${m.subject || '(sans objet)'}</strong>${m.preheader ? html` — <span class="muted">${m.preheader}</span>` : ''}</span>
            <span class="seg"><button type="button" class="seg-btn active" data-preview-size="desktop" title="Ordinateur">${icon('monitor')}</button><button type="button" class="seg-btn" data-preview-size="mobile" title="Mobile">${icon('smartphone')}</button></span></div>
          <div class="preview-frame" data-preview><iframe src="/emailings/${m.id}/apercu" title="Aperçu de l’e-mail" sandbox loading="lazy"></iframe></div>
          <p class="muted small">Aperçu personnalisé avec ${s.total ? 'le premier destinataire' : 'des données d’exemple'} ; le suivi des liens n’y est pas actif.</p>`)}
      </div>
      <div class="stack">
        ${problems.length ? card('Avant de valider', html`<ul class="checklist">${problems.map((p) => html`<li>${icon('alert')}<span>${p}</span></li>`)}</ul>`) : m.status === 'draft' ? card('Avant de valider', html`<p class="pos">${icon('check')} Tout est prêt. Envoyez-vous un test, puis validez la campagne.</p>`) : ''}
        ${progressCard}
        ${['validated'].includes(m.status) && can(req.user, 'mailing:send') ? card('Programmer l’envoi', html`<form method="post" action="/emailings/${m.id}/programmer" class="row-form">${csrf(req)}
          ${field('Date et heure (Bruxelles)', input('scheduled_at', toLocalInput(new Date(Date.now() + 3600_000).toISOString()), { type: 'datetime-local', required: true }))}
          <button class="btn btn-secondary" type="submit">${icon('clock')}Programmer</button></form>
          <p class="muted small">L’envoi démarrera automatiquement à l’heure prévue (tâche planifiée).</p>`) : ''}
        ${card('Envoyer un test', html`<form method="post" action="/emailings/${m.id}/test" class="stack">${csrf(req)}
          ${field('Adresses de test', input('emails', testDefault, { maxlength: 400, placeholder: 'vous@exemple.be, collegue@exemple.be' }), { hint: '5 adresses maximum, séparées par des virgules. Objet préfixé par [TEST].' })}
          <div><button class="btn btn-secondary" type="submit" ${!canSend() ? raw('disabled') : ''}>${icon('send')}Envoyer le test</button></div></form>`)}
        ${card('Informations', html`<dl class="kv small">
          <dt>Expéditeur</dt><dd>${from ? html`${from.from_name} &lt;${from.from_email}&gt;` : html`<span class="neg">Non défini</span>`}</dd>
          <dt>Réponse à</dt><dd>${from?.reply_to || '—'}</dd>
          <dt>Retour des erreurs</dt><dd>${from?.errors_to || from?.from_email || '—'}</dd>
          <dt>Suivi</dt><dd>${m.track_opens ? 'Ouvertures' : ''}${m.track_opens && m.track_clicks ? ' · ' : ''}${m.track_clicks ? 'Clics' : ''}${!m.track_opens && !m.track_clicks ? 'Désactivé' : ''}</dd>
          <dt>Auteur</dt><dd>${author?.name ?? '—'}</dd>
          <dt>Créée le</dt><dd>${fmtDateTime(m.created_at)}</dd>
          ${m.validated_at ? html`<dt>Validée le</dt><dd>${fmtDateTime(m.validated_at)}</dd>` : ''}
          ${m.cloned_from ? html`<dt>Copie de</dt><dd><a href="/emailings/${m.cloned_from}">campagne #${m.cloned_from}</a></dd>` : ''}
          <dt>Transport</dt><dd>${transportLabel()}</dd></dl>`)}
        ${card(`Pièces jointes (${files.length})`, html`
          ${files.length ? html`<ul class="list compact">${files.map((f) => html`<li class="doc-row"><a href="/emailings/${m.id}/pieces-jointes/${f.id}">${icon('paperclip')}${f.original_name}</a><span class="muted small">${bytes(f.size)}</span>
            ${isEditable(m) && can(req.user, 'mailing:write') ? postBtn(req, `/emailings/${m.id}/pieces-jointes/${f.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Retirer cette pièce jointe ?' }) : ''}</li>`)}</ul>` : html`<p class="muted small">Aucune pièce jointe.</p>`}
          ${isEditable(m) && can(req.user, 'mailing:write') ? html`<form method="post" action="/emailings/${m.id}/pieces-jointes" enctype="multipart/form-data" class="upload-form">${csrf(req)}
            <input type="file" name="file" required accept="${ATTACHMENT_EXT.map((e) => `.${e}`).join(',')}"><button class="btn btn-secondary btn-sm" type="submit">${icon('upload')}Joindre</button></form>
            <p class="muted small">PDF, images, Office, texte. 10 Mo au total. Préférez un lien de téléchargement pour les gros fichiers.</p>` : ''}`)}
      </div>
    </div>`, { scripts: ['sending.js'] }));
});

// Aperçu isolé : page autonome, aucun script autorisé, affichée dans une iframe « sandbox »
r.get('/:id/apercu', requirePerm('mailing:read'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const first = await get<RecipientData>('SELECT * FROM mailing_recipients WHERE mailing_id = ? ORDER BY id LIMIT 1', m.id);
  const author = m.created_by ? await get<{ signature_html: string }>('SELECT signature_html FROM users WHERE id = ?', m.created_by) : undefined;
  const msg = buildMessage(m, first ?? SAMPLE_RECIPIENT, { token: null, signatureHtml: author?.signature_html ?? '' });
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox");
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(msg.html);
});

// ---------------------------------------------------------------------------
// Cycle de vie
// ---------------------------------------------------------------------------
r.post('/:id/valider', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  await attempt(res, `/emailings/${m.id}`, async () => {
    await validateMailing(m, req.user!.id);
    await audit(req, 'mailing.validated', 'mailing', m.id);
    return can(req.user, 'mailing:send') ? 'Campagne validée : vous pouvez lancer ou programmer l’envoi.' : 'Campagne validée. Un responsable des envois peut maintenant la lancer.';
  });
});

r.post('/:id/brouillon', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  await attempt(res, `/emailings/${m.id}`, async () => {
    await backToDraft(m);
    await audit(req, 'mailing.back_to_draft', 'mailing', m.id);
    return 'Campagne remise en brouillon.';
  });
});

r.post('/:id/programmer', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  await attempt(res, `/emailings/${m.id}`, async () => {
    const at = fromLocalInput(new Form(req.body).raw('scheduled_at'));
    if (!at) throw new UserError('Date et heure invalides.');
    await schedule(m, at);
    await audit(req, 'mailing.scheduled', 'mailing', m.id, { at });
    return `Envoi programmé le ${fmtDateTime(at)}.`;
  });
});

r.post('/:id/deprogrammer', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  await unschedule(m);
  await audit(req, 'mailing.unscheduled', 'mailing', m.id);
  ok(res, `/emailings/${m.id}`, 'Programmation annulée.');
});

r.post('/:id/envoyer', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  if (!canSend()) return fail(res, `/emailings/${m.id}`, 'Aucun serveur SMTP configuré : envoi impossible.');
  await attempt(res, `/emailings/${m.id}`, async () => {
    await startSending(m);
    await audit(req, m.status === 'paused' ? 'mailing.resumed' : 'mailing.send_started', 'mailing', m.id);
    // Premier lot en arrière-plan ; le navigateur enchaîne les lots suivants (sending.js)
    waitUntil(processSending({ mailingId: m.id, budgetMs: Math.min(config.sendBudgetMs, 25_000), maxEmails: settingInt('batch_size', 1, 1000) }).catch((e) => console.error('Envoi', e)));
    return 'Envoi lancé.';
  });
});

/** Envoi d'un lot depuis le navigateur (JSON) ou sans JavaScript (redirection). */
r.post('/:id/lot', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const result = m.status === 'sending'
    ? await processSending({ mailingId: m.id, budgetMs: Math.min(config.sendBudgetMs, 25_000), maxEmails: settingInt('batch_size', 1, 1000) })
    : null;
  const after = await loadMailing(m.id);
  const s = await statsFor(m.id);
  if (String(req.headers.accept || '').includes('application/json')) {
    return void res.json({ status: after.status, stats: s, quota: result?.quota ?? false, paused: result?.paused ?? after.last_error, done: after.status !== 'sending' });
  }
  ok(res, `/emailings/${m.id}`, result ? `${result.sent} e-mail(s) envoyé(s) dans ce lot, ${result.remaining} restant(s).` : 'L’envoi n’est pas en cours.');
});

r.post('/:id/pause', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  await pause(m);
  await audit(req, 'mailing.paused', 'mailing', m.id);
  ok(res, `/emailings/${m.id}`, 'Envoi mis en pause. Les e-mails déjà partis ne sont pas concernés.');
});

r.post('/:id/relancer', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  await attempt(res, `/emailings/${m.id}`, async () => {
    const n = await retryErrors(m);
    await audit(req, 'mailing.retry_errors', 'mailing', m.id, { recipients: n });
    if (n) waitUntil(processSending({ mailingId: m.id, budgetMs: 25_000, maxEmails: settingInt('batch_size', 1, 1000) }).catch((e) => console.error('Envoi', e)));
    return n ? `${n} destinataire(s) remis en file.` : 'Aucune erreur à relancer (les adresses invalides ne sont pas relancées).';
  });
});

r.post('/:id/annuler', requirePerm('mailing:send'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  await attempt(res, `/emailings/${m.id}`, async () => {
    await cancel(m);
    await audit(req, 'mailing.cancelled', 'mailing', m.id);
    return 'Campagne annulée.';
  });
});

r.post('/:id/supprimer', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  if (m.status !== 'draft' && !can(req.user, 'mailing:send')) return fail(res, `/emailings/${m.id}`, 'Seul un responsable des envois peut supprimer une campagne validée ou envoyée.');
  await attempt(res, '/emailings', async () => {
    await deleteMailing(m);
    await audit(req, 'mailing.deleted', 'mailing', m.id, { title: m.title, status: m.status });
    return 'Campagne supprimée.';
  });
});

r.post('/:id/dupliquer', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const f = new Form(req.body);
  const id = await cloneMailing(m, req.user!.id, { recipients: f.bool('recipients'), attachments: f.bool('attachments') });
  await audit(req, 'mailing.cloned', 'mailing', id, { from: m.id });
  ok(res, `/emailings/${id}`, 'Campagne dupliquée (brouillon).');
});

r.post('/:id/modele', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const id = (await run('INSERT INTO email_templates (name, subject, preheader, body_html, bg_color, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    m.title, m.subject, m.preheader, m.body_html, m.bg_color, req.user!.id)).id;
  await audit(req, 'template.created', 'template', id, { from_mailing: m.id });
  ok(res, `/modeles/${id}`, 'Modèle enregistré.');
});

// ---------------------------------------------------------------------------
// Envoi de test (immédiat, sans suivi, objet préfixé)
// ---------------------------------------------------------------------------
r.post('/:id/test', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const url = `/emailings/${m.id}`;
  const { emails, invalid } = parseEmailList(new Form(req.body).raw('emails'), 5);
  if (!emails.length || invalid.length) return fail(res, url, invalid.length ? `Adresse invalide : ${invalid[0]}` : 'Indiquez au moins une adresse.');
  if (!canSend()) return fail(res, url, 'Aucun serveur SMTP configuré.');
  if (await rateLimited(`test:${req.user!.id}`, 30, 3600_000)) return fail(res, url, 'Trop d’envois de test : réessayez dans une heure.');
  const sender = m.status === 'draft'
    ? await get<{ from_name: string; from_email: string; reply_to: string | null; errors_to: string | null }>('SELECT * FROM sender_profiles WHERE id = ? AND active', m.sender_profile_id)
    : { from_name: m.from_name!, from_email: m.from_email!, reply_to: m.reply_to, errors_to: m.errors_to };
  if (!sender?.from_email) return fail(res, url, 'Choisissez un expéditeur autorisé avant d’envoyer un test.');
  if (!m.subject) return fail(res, url, 'Renseignez l’objet avant d’envoyer un test.');
  const first = await get<RecipientData>('SELECT * FROM mailing_recipients WHERE mailing_id = ? ORDER BY id LIMIT 1', m.id);
  const author = m.created_by ? await get<{ signature_html: string }>('SELECT signature_html FROM users WHERE id = ?', m.created_by) : undefined;
  const files = await all<{ original_name: string; stored_name: string; mime: string }>('SELECT * FROM mailing_attachments WHERE mailing_id = ?', m.id);
  const attachments = [];
  for (const file of files) {
    const content = await getFile('attachments', file.stored_name);
    if (content) attachments.push({ filename: file.original_name, content, contentType: file.mime });
  }
  const errors: string[] = [];
  for (const to of emails) {
    const msg = buildMessage({ ...m, body_html: sanitizeEmailHtml(m.body_html) }, { ...(first ?? SAMPLE_RECIPIENT), email: to }, { token: null, signatureHtml: author?.signature_html ?? '' });
    const subject = `[TEST] ${msg.subject}`;
    // Envoi direct, puis journalisation avec le statut final (jamais via la file des e-mails système)
    let error: string | null = null;
    try {
      await sendMessage({ from: { name: sender.from_name, address: sender.from_email }, to, replyTo: sender.reply_to, envelopeFrom: sender.errors_to, subject, html: msg.html, text: msg.text, headers: msg.headers, attachments, messageId: `<test.${randomUUID()}@${domainOf(sender.from_email)}>` });
    } catch (e) {
      error = classifyError(e).message;
      errors.push(`${to} : ${error}`);
    }
    await run("INSERT INTO email_outbox (to_email, subject, body_text, body_html, kind, status, attempts, error, mailing_id, sent_at) VALUES (?, ?, ?, ?, 'test', ?, 1, ?, ?, CASE WHEN ? THEN now() END)",
      to, subject.slice(0, 250), msg.text, msg.html, error ? 'failed' : 'sent', error, m.id, !error);
  }
  await audit(req, 'mailing.test_sent', 'mailing', m.id, { to: emails, errors: errors.length });
  if (errors.length) return fail(res, url, `Échec de l’envoi de test : ${errors[0]}`);
  ok(res, url, `Test envoyé à ${emails.join(', ')}.`);
});

// ---------------------------------------------------------------------------
// Pièces jointes
// ---------------------------------------------------------------------------
r.post('/:id/pieces-jointes', requirePerm('mailing:write'), uploadAttachment, csrfAfterUpload, async (req, res) => {
  const m = await loadMailing(req.params.id);
  const url = `/emailings/${m.id}`;
  if (!isEditable(m)) return fail(res, url, 'Les pièces jointes ne sont modifiables qu’en brouillon.');
  const file = req.file;
  if (!file) return fail(res, url, 'Aucun fichier reçu.');
  const name = safeFileName(Buffer.from(file.originalname, 'latin1').toString('utf8'));
  const kind = checkFile(name, file.buffer, ATTACHMENT_EXT);
  if (!kind) return fail(res, url, 'Type de fichier refusé (ou contenu ne correspondant pas à l’extension).');
  const total = await scalar('SELECT COALESCE(SUM(size), 0) FROM mailing_attachments WHERE mailing_id = ?', m.id);
  if (total + file.size > config.maxAttachmentBytes) return fail(res, url, 'Les pièces jointes dépasseraient 10 Mo au total.');
  const stored = randomUUID();
  await putFile('attachments', stored, file.buffer, kind.mime);
  const id = (await run('INSERT INTO mailing_attachments (mailing_id, original_name, stored_name, mime, size, sha256, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    m.id, name, stored, kind.mime, file.size, createHash('sha256').update(file.buffer).digest('hex'), req.user!.id)).id;
  await audit(req, 'mailing.attachment_added', 'mailing', m.id, { attachment: id, name });
  ok(res, url, 'Pièce jointe ajoutée.');
});

r.get('/:id/pieces-jointes/:aid', requirePerm('mailing:read'), async (req, res) => {
  const a = await get<{ original_name: string; stored_name: string; mime: string }>('SELECT * FROM mailing_attachments WHERE id = ? AND mailing_id = ?', Number(req.params.aid), Number(req.params.id));
  const data = a ? await getFile('attachments', a.stored_name) : null;
  if (!a || !data) return void res.status(404).send('Fichier introuvable.');
  res.setHeader('Content-Type', a.mime);
  res.setHeader('Content-Disposition', `attachment; filename="${a.original_name.replace(/[^\w.\- ]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(a.original_name)}`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.send(data);
});

r.post('/:id/pieces-jointes/:aid/supprimer', requirePerm('mailing:write'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  if (!isEditable(m)) return fail(res, `/emailings/${m.id}`, 'Les pièces jointes ne sont modifiables qu’en brouillon.');
  const a = await get<{ id: number; stored_name: string }>('SELECT * FROM mailing_attachments WHERE id = ? AND mailing_id = ?', Number(req.params.aid), m.id);
  if (a) {
    await run('DELETE FROM mailing_attachments WHERE id = ?', a.id);
    await deleteFiles('attachments', [a.stored_name]).catch((e) => console.error('Suppression de fichier', e));
    await audit(req, 'mailing.attachment_removed', 'mailing', m.id, { attachment: a.id });
  }
  ok(res, `/emailings/${m.id}`, 'Pièce jointe retirée.');
});

// ---------------------------------------------------------------------------
// Destinataires : sélecteurs cumulables + liste
// ---------------------------------------------------------------------------
const ENGAGEMENT: Record<string, [string, string]> = {
  ouverts: ['Ont ouvert', 'opened_at IS NOT NULL'],
  cliques: ['Ont cliqué', 'clicked_at IS NOT NULL'],
  'non-ouverts': ['N’ont pas ouvert', "status = 'sent' AND opened_at IS NULL"],
  desinscrits: ['Désinscrits', 'unsubscribed_at IS NOT NULL'],
  rejets: ['Adresses invalides', 'bounced_at IS NOT NULL'],
};

function recipientFilter(req: Request): { where: string; params: (string | number)[]; key: string; q: string } {
  const key = qs(req.query.filtre);
  const q = qs(req.query.q);
  const where = ['mailing_id = ?'];
  const params: (string | number)[] = [Number(req.params.id)];
  if (key in RECIPIENT_STATUS) { where.push('status = ?'); params.push(key); }
  else if (key in ENGAGEMENT) where.push(ENGAGEMENT[key][1]);
  if (q) { where.push('(email ILIKE ? OR last_name ILIKE ? OR first_name ILIKE ? OR organisation ILIKE ?)'); params.push(...Array(4).fill(`%${q}%`)); }
  return { where: where.join(' AND '), params, key, q };
}

r.get('/:id/destinataires', requirePerm('mailing:read'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const s = await statsFor(m.id);
  const { where, params, key, q } = recipientFilter(req);
  const page = pageParam(req);
  const total = await scalar(`SELECT COUNT(*) FROM mailing_recipients WHERE ${where}`, ...params);
  const rows = await all<RecipientData & { status: string; source: string; contact_id: number | null; error: string | null; sent_at: string | null; opened_at: string | null; clicked_at: string | null; unsubscribed_at: string | null }>(
    `SELECT * FROM mailing_recipients WHERE ${where} ORDER BY id LIMIT ? OFFSET ?`, ...params, PER_PAGE, (page - 1) * PER_PAGE);
  const bySource = await all<{ source: string; n: number }>('SELECT source, COUNT(*) AS n FROM mailing_recipients WHERE mailing_id = ? GROUP BY source ORDER BY n DESC', m.id);
  const editable = recipientsEditable(m) && can(req.user, 'mailing:write');
  const tags = await all<{ id: number; label: string }>('SELECT id, label FROM tags ORDER BY label');
  const requireConsent = setting('require_consent') === '1';
  const consentCount = await countContacts({ tags: [], kinds: [], consent: true, country: '', lang: '', q: '' });
  const allCount = await countContacts({ tags: [], kinds: [], consent: false, country: '', lang: '', q: '' });
  const base = `/emailings/${m.id}/destinataires`;

  const selectors = editable ? html`
    <div class="card"><header class="card-head"><h2>Ajouter des destinataires</h2></header><div class="card-body stack selectors">
      <details class="selector" open><summary>${icon('users')}<span><strong>Contacts</strong><small>${num(consentCount)} avec consentement · ${num(allCount)} au total</small></span></summary>
        <form method="post" action="${base}/contacts" class="stack">${csrf(req)}
          ${tags.length ? field('Catégories (au moins une)', chips('tags', tags.map((t) => [t.id, t.label]), [])) : ''}
          ${field('Organisation de type', chips('kinds', Object.entries(KINDS).map(([k, [l]]) => [k, l]), []))}
          <div class="grid-2">${field('Langue', select('lang', [['fr', 'Français'], ['nl', 'Néerlandais'], ['en', 'Anglais'], ['de', 'Allemand']], '', { empty: 'Toutes' }))}${field('Pays', input('country', '', { maxlength: 5, placeholder: 'BE' }))}</div>
          ${checkbox('consent', true, 'Uniquement les contacts ayant consenti', requireConsent ? 'Exigé par les paramètres (RGPD).' : 'Recommandé (RGPD).')}
          <div><button class="btn btn-secondary btn-sm" type="submit">${icon('plus')}Ajouter les contacts</button></div>
        </form></details>
      <details class="selector"><summary>${icon('building')}<span><strong>Organisations</strong><small>Adresse e-mail générale des organisations</small></span></summary>
        <form method="post" action="${base}/organisations" class="stack">${csrf(req)}
          ${field('Type', chips('kinds', Object.entries(KINDS).map(([k, [l]]) => [k, l]), []))}
          ${tags.length ? field('Catégories', chips('tags', tags.map((t) => [t.id, t.label]), [])) : ''}
          ${checkbox('consent', true, 'Uniquement les organisations ayant consenti')}
          <div><button class="btn btn-secondary btn-sm" type="submit">${icon('plus')}Ajouter les organisations</button></div>
        </form></details>
      <details class="selector"><summary>${icon('shield')}<span><strong>Utilisateurs de l’application</strong><small>Équipe interne</small></span></summary>
        <form method="post" action="${base}/utilisateurs" class="stack">${csrf(req)}
          ${field('Rôles', chips('roles', [['admin', 'Administrateurs'], ['responsable', 'Responsables'], ['redacteur', 'Rédacteurs'], ['lecteur', 'Lecteurs']], []), { hint: 'Aucun = tous les utilisateurs actifs.' })}
          <div><button class="btn btn-secondary btn-sm" type="submit">${icon('plus')}Ajouter les utilisateurs</button></div>
        </form></details>
      <details class="selector"><summary>${icon('upload')}<span><strong>Fichier CSV</strong><small>Liste externe</small></span></summary>
        <form method="post" action="${base}/csv" enctype="multipart/form-data" class="stack">${csrf(req)}
          <input type="file" name="file" accept=".csv,.txt" required>
          <p class="muted small">Colonnes : <code>email;nom;prénom;organisation;autre1;autre2;autre3;autre4</code> (séparateur « ; » ou « , », en-tête facultatif, 5 Mo max).</p>
          <div><button class="btn btn-secondary btn-sm" type="submit">${icon('plus')}Importer</button></div>
        </form></details>
      <details class="selector"><summary>${icon('edit')}<span><strong>Saisie manuelle</strong><small>Quelques adresses</small></span></summary>
        <form method="post" action="${base}/manuel" class="stack">${csrf(req)}
          ${textarea('lines', '', 5, 200000)}
          <p class="muted small">Une adresse par ligne, éventuellement suivie de <code>;nom;prénom;organisation</code>.</p>
          <div><button class="btn btn-secondary btn-sm" type="submit">${icon('plus')}Ajouter</button></div>
        </form></details>
      <p class="muted small">Les sources se cumulent. Les doublons sont écartés automatiquement${m.statutory ? '.' : ' et les adresses de la liste d’exclusion ne sont jamais ajoutées.'}</p>
    </div></div>` : '';

  res.send(appPage(req, res, `Destinataires · ${m.title}`, html`
    ${mailingHeader(req, m, s)}
    ${subnav(m, 'destinataires', s)}
    <div class="grid-2-1">
      <div class="stack">
        <div class="stats">
          ${stat('Destinataires', num(s.total))}${stat('À envoyer', num(s.pending + s.sending))}${stat('Envoyés', num(s.sent), { tone: s.sent ? 'green' : undefined })}${stat('Erreurs', num(s.errors), { tone: s.errors ? 'red' : undefined })}
        </div>
        <form class="filters" method="get">
          <select name="filtre" data-autosubmit><option value="">Tous les destinataires</option>
            <optgroup label="Statut d’envoi">${Object.entries(RECIPIENT_STATUS).map(([k, [l]]) => html`<option value="${k}" ${key === k ? raw('selected') : ''}>${l}</option>`)}</optgroup>
            <optgroup label="Réactions">${Object.entries(ENGAGEMENT).map(([k, [l]]) => html`<option value="${k}" ${key === k ? raw('selected') : ''}>${l}</option>`)}</optgroup></select>
          <input type="search" name="q" value="${q}" placeholder="E-mail, nom, organisation…" maxlength="100"><button class="btn btn-secondary">Filtrer</button>
          ${can(req.user, 'contacts:export') && s.total ? btn('Export CSV', `${base}.csv?filtre=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}`, { icon: 'download', tone: 'ghost' }) : ''}
        </form>
        ${card('', rows.length ? html`<table class="table"><thead><tr><th>Destinataire</th><th>Source</th><th>Statut</th><th>Réactions</th><th></th></tr></thead><tbody>
          ${rows.map((x) => html`<tr><td><span class="cell-main"><span><strong>${[x.first_name, x.last_name].filter(Boolean).join(' ') || x.email}</strong><small class="muted">${x.email}${x.organisation ? ` · ${x.organisation}` : ''}</small></span></span></td>
            <td class="small">${x.contact_id ? html`<a href="/contacts/${x.contact_id}">${SOURCES[x.source]}</a>` : SOURCES[x.source]}</td>
            <td>${statusBadge(RECIPIENT_STATUS, x.status)}${x.sent_at ? html`<div class="muted small">${fmtDateTime(x.sent_at)}</div>` : ''}${x.error ? html`<div class="neg small truncate" title="${x.error}">${x.error}</div>` : ''}</td>
            <td class="small">${x.opened_at ? badge('Ouvert', 'blue') : ''} ${x.clicked_at ? badge('Cliqué', 'green') : ''} ${x.unsubscribed_at ? badge('Désinscrit', 'red') : ''}</td>
            <td class="right">${editable && ['pending', 'error', 'skipped'].includes(x.status) ? postBtn(req, `${base}/${x.id}/supprimer`, '', { tone: 'ghost', icon: 'x' }) : ''}</td></tr>`)}
        </tbody></table>${pagination(req, page, total, PER_PAGE)}` : empty(s.total ? 'Aucun résultat' : 'Aucun destinataire', s.total ? 'Modifiez les filtres.' : 'Ajoutez des destinataires à partir de vos contacts, de vos organisations, d’un fichier CSV ou d’une saisie manuelle.'), { flush: true })}
      </div>
      <div class="stack">
        ${selectors}
        ${bySource.length ? card('Répartition par source', html`<ul class="list compact">${bySource.map((b) => html`<li><span>${SOURCES[b.source] ?? b.source}</span><b>${num(b.n)}</b></li>`)}</ul>
          ${editable && s.pending + s.errors + s.skipped ? html`<div class="actions-row">${postBtn(req, `${base}/vider`, 'Retirer les destinataires non envoyés', { tone: 'danger', icon: 'trash', confirm: 'Retirer tous les destinataires qui n’ont pas encore reçu l’e-mail ?' })}</div>` : ''}`) : ''}
        ${!editable && can(req.user, 'mailing:write') && ['sending', 'sent', 'cancelled'].includes(m.status) ? card('', html`<p class="muted small">La liste des destinataires n’est plus modifiable${m.status === 'sending' ? ' pendant l’envoi (mettez la campagne en pause pour en ajouter)' : ''}. Pour toucher d’autres personnes, dupliquez la campagne.</p>`) : ''}
      </div>
    </div>`));
});

async function guardRecipients(req: Request, res: Response): Promise<Mailing | null> {
  const m = await loadMailing(req.params.id);
  if (!recipientsEditable(m)) {
    fail(res, `/emailings/${m.id}/destinataires`, 'Les destinataires ne sont plus modifiables pour cette campagne.');
    return null;
  }
  return m;
}

r.post('/:id/destinataires/contacts', requirePerm('mailing:write'), async (req, res) => {
  const m = await guardRecipients(req, res);
  if (!m) return;
  const f = new Form(req.body);
  const result = await addContacts(m.id, {
    tags: f.ids('tags'), kinds: f.list('kinds'), consent: f.bool('consent') || setting('require_consent') === '1',
    country: (f.text('country', { max: 5 }) ?? '').toUpperCase(), lang: f.oneOf('lang', ['fr', 'nl', 'en', 'de'] as const) ?? '', q: '',
  }, m.statutory);
  await audit(req, 'mailing.recipients_added', 'mailing', m.id, { source: 'contact', ...result });
  ok(res, `/emailings/${m.id}/destinataires`, describe(result));
});

r.post('/:id/destinataires/organisations', requirePerm('mailing:write'), async (req, res) => {
  const m = await guardRecipients(req, res);
  if (!m) return;
  const f = new Form(req.body);
  const result = await addOrganisations(m.id, { tags: f.ids('tags'), kinds: f.list('kinds'), consent: f.bool('consent') || setting('require_consent') === '1', country: '' }, m.statutory);
  await audit(req, 'mailing.recipients_added', 'mailing', m.id, { source: 'organisation', ...result });
  ok(res, `/emailings/${m.id}/destinataires`, describe(result));
});

r.post('/:id/destinataires/utilisateurs', requirePerm('mailing:write'), async (req, res) => {
  const m = await guardRecipients(req, res);
  if (!m) return;
  const result = await addUsers(m.id, new Form(req.body).list('roles'), m.statutory);
  await audit(req, 'mailing.recipients_added', 'mailing', m.id, { source: 'user', ...result });
  ok(res, `/emailings/${m.id}/destinataires`, describe(result));
});

r.post('/:id/destinataires/csv', requirePerm('mailing:write'), uploadCsv, csrfAfterUpload, async (req, res) => {
  const m = await guardRecipients(req, res);
  if (!m) return;
  if (!req.file?.buffer.length) return fail(res, `/emailings/${m.id}/destinataires`, 'Aucun fichier reçu.');
  const text = req.file.buffer.includes(0) ? '' : decodeText(req.file.buffer);
  const { rows, invalid } = parseFreeList(text);
  if (!rows.length) return fail(res, `/emailings/${m.id}/destinataires`, 'Aucune adresse valide dans ce fichier.');
  const result = await addFreeRows(m.id, rows, 'csv', m.statutory, invalid);
  await audit(req, 'mailing.recipients_added', 'mailing', m.id, { source: 'csv', file: safeFileName(req.file.originalname), ...result });
  ok(res, `/emailings/${m.id}/destinataires`, describe(result));
});

/** UTF-8, ou Windows-1252 (export Excel) si l'UTF-8 est invalide. */
export function decodeText(buf: Buffer): string {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  return utf8.includes('�') ? new TextDecoder('windows-1252').decode(buf) : utf8;
}

r.post('/:id/destinataires/manuel', requirePerm('mailing:write'), async (req, res) => {
  const m = await guardRecipients(req, res);
  if (!m) return;
  const { rows, invalid } = parseFreeList(new Form(req.body).raw('lines').slice(0, 200_000));
  if (!rows.length) return fail(res, `/emailings/${m.id}/destinataires`, 'Aucune adresse valide.');
  const result = await addFreeRows(m.id, rows, 'manual', m.statutory, invalid);
  await audit(req, 'mailing.recipients_added', 'mailing', m.id, { source: 'manual', ...result });
  ok(res, `/emailings/${m.id}/destinataires`, describe(result));
});

r.post('/:id/destinataires/:rid/supprimer', requirePerm('mailing:write'), async (req, res) => {
  const m = await guardRecipients(req, res);
  if (!m) return;
  await run("DELETE FROM mailing_recipients WHERE id = ? AND mailing_id = ? AND status IN ('pending','error','skipped')", Number(req.params.rid), m.id);
  res.redirect(`/emailings/${m.id}/destinataires`);
});

r.post('/:id/destinataires/vider', requirePerm('mailing:write'), async (req, res) => {
  const m = await guardRecipients(req, res);
  if (!m) return;
  const { changes } = await run("DELETE FROM mailing_recipients WHERE mailing_id = ? AND status IN ('pending','error','skipped')", m.id);
  await audit(req, 'mailing.recipients_cleared', 'mailing', m.id, { removed: changes });
  ok(res, `/emailings/${m.id}/destinataires`, `${changes} destinataire(s) retiré(s).`);
});

r.get('/:id/destinataires.csv', requirePerm('contacts:export'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const { where, params } = recipientFilter(req);
  const rows = await all<Record<string, string | number | null>>(`SELECT * FROM mailing_recipients WHERE ${where} ORDER BY id LIMIT 200000`, ...params);
  await audit(req, 'mailing.recipients_exported', 'mailing', m.id, { rows: rows.length });
  sendCsv(res, `campagne-${m.id}-destinataires.csv`,
    ['E-mail', 'Nom', 'Prénom', 'Organisation', 'Source', 'Statut', 'Envoyé le', 'Ouvert le', 'Ouvertures', 'Cliqué le', 'Clics', 'Désinscrit le', 'Erreur'],
    rows.map((x) => [x.email, x.last_name, x.first_name, x.organisation, SOURCES[String(x.source)], RECIPIENT_STATUS[String(x.status)]?.[0], fmtDateTime(x.sent_at as string), fmtDateTime(x.opened_at as string), x.open_count, fmtDateTime(x.clicked_at as string), x.click_count, fmtDateTime(x.unsubscribed_at as string), x.error]));
});

// ---------------------------------------------------------------------------
// Statistiques de la campagne
// ---------------------------------------------------------------------------
r.get('/:id/statistiques', requirePerm('mailing:read'), async (req, res) => {
  const m = await loadMailing(req.params.id);
  const s = await statsFor(m.id);
  const links = await all<{ id: number; url: string; click_count: number; uniq: number }>(
    `SELECT l.id, l.url, l.click_count, (SELECT COUNT(DISTINCT e.recipient_id) FROM mailing_events e WHERE e.link_id = l.id) AS uniq
       FROM mailing_links l WHERE l.mailing_id = ? ORDER BY l.click_count DESC, l.position`, m.id);
  const domains = await all<{ d: string; n: number; o: number }>(
    "SELECT split_part(email, '@', 2) AS d, COUNT(*) AS n, COUNT(opened_at) AS o FROM mailing_recipients WHERE mailing_id = ? AND status = 'sent' GROUP BY 1 ORDER BY 2 DESC LIMIT 8", m.id);

  // Chronologie : par heure sur 48 h après le début de l'envoi, sinon par jour (30 j)
  let timeline: ReturnType<typeof stackedBars> | string = '';
  if (m.started_at) {
    const hours = Date.now() - new Date(m.started_at).getTime() < 3 * 86_400_000;
    const unit = hours ? 'hour' : 'day';
    const n = hours ? 48 : 30;
    const ev = await all<{ b: string; type: string; c: number }>(
      `SELECT to_char(date_trunc('${unit}', at AT TIME ZONE 'Europe/Brussels'), '${hours ? 'YYYY-MM-DD HH24' : 'YYYY-MM-DD'}') AS b, type, COUNT(*) AS c
         FROM mailing_events WHERE mailing_id = ? AND type IN ('open','click') AND at >= ?::timestamptz AND at < ?::timestamptz + interval '${n} ${unit}s' GROUP BY 1, 2`,
      m.id, m.started_at, m.started_at);
    const start = new Date(m.started_at);
    const labels: string[] = [];
    const keys: string[] = [];
    for (let i = 0; i < n; i++) {
      const d = new Date(start.getTime() + i * (hours ? 3600_000 : 86_400_000));
      const local = d.toLocaleString('sv-SE', { timeZone: 'Europe/Brussels' }).replace(' ', 'T');
      keys.push(hours ? `${local.slice(0, 10)} ${local.slice(11, 13)}` : local.slice(0, 10));
      labels.push(hours ? `${local.slice(11, 13)}h` : `${local.slice(8, 10)}/${local.slice(5, 7)}`);
    }
    const val = (type: string) => keys.map((k) => ev.find((e) => e.b === k && e.type === type)?.c ?? 0);
    if (ev.length) timeline = stackedBars(labels, [{ name: 'Ouvertures', color: '#4f46e5', values: val('open') }, { name: 'Clics', color: '#10b981', values: val('click') }]);
  }

  res.send(appPage(req, res, `Statistiques · ${m.title}`, html`
    ${mailingHeader(req, m, s)}
    ${subnav(m, 'statistiques', s)}
    ${!s.sent ? empty('Pas encore de statistiques', 'Les statistiques apparaissent dès les premiers envois.') : html`
    <div class="stats">
      ${stat('Envoyés', num(s.sent), { hint: `sur ${num(s.total)} destinataires` })}
      ${stat('Taux d’ouverture', pct(s.opened, s.sent), { hint: `${num(s.opened)} ouverture(s) unique(s)${m.track_opens ? '' : ' · suivi désactivé'}`, tone: 'green' })}
      ${stat('Taux de clic', pct(s.clicked, s.sent), { hint: `${num(s.clicked)} cliqueur(s) · ${pct(s.clicked, s.opened)} des ouvreurs${m.track_clicks ? '' : ' · suivi désactivé'}` })}
      ${stat('Désinscriptions', num(s.unsubscribed), { hint: pct(s.unsubscribed, s.sent), tone: s.unsubscribed ? 'amber' : undefined })}
      ${stat('Erreurs', num(s.errors), { hint: `${num(s.bounced)} adresse(s) invalide(s)`, tone: s.errors ? 'red' : undefined })}
    </div>
    <div class="grid-2">
      ${card('Résultat de l’envoi', donut([
        { label: 'Ouverts', value: s.opened, color: '#4f46e5' },
        { label: 'Envoyés, non ouverts', value: Math.max(0, s.sent - s.opened), color: '#c7d2fe' },
        { label: 'Erreurs', value: s.errors, color: '#ef4444' },
        { label: 'Exclus', value: s.skipped, color: '#8b5cf6' },
        { label: 'En attente', value: s.pending + s.sending, color: '#e5e7eb' },
      ], { center: pct(s.opened, s.sent), sub: 'ouverture' }))}
      ${card('Activité', timeline || html`<p class="muted">Aucune ouverture ni aucun clic enregistré pour l’instant.</p>`)}
    </div>
    <div class="grid-2-1">
      ${card('Clics par lien', links.length ? html`<table class="table"><thead><tr><th>Lien</th><th class="right">Clics</th><th class="right">Uniques</th></tr></thead><tbody>
        ${links.map((l) => html`<tr><td class="truncate"><a href="${l.url}" target="_blank" rel="noopener noreferrer" title="${l.url}">${l.url}</a></td><td class="right">${num(l.click_count)}</td><td class="right">${num(l.uniq)}</td></tr>`)}
      </tbody></table>` : html`<div class="card-body muted">Aucun lien suivi dans ce message.</div>`, { flush: true })}
      ${card('Domaines des destinataires', domains.length ? hbar(domains.map((d) => ({ label: d.d, value: d.n, hint: `${d.o} ouverture(s)` }))) : html`<p class="muted">—</p>`)}
    </div>
    <p class="muted small">Les ouvertures sont estimées (images bloquées par certains logiciels, ou chargées automatiquement par d’autres comme Apple Mail) : comparez surtout les campagnes entre elles. Les clics sont fiables.</p>`}`));
});

export default r;
