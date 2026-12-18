import { Router } from 'express';
import { smtpEnabled } from '../config.ts';
import { all, get, scalar } from '../db/index.ts';
import { can, requirePerm } from '../lib/auth.ts';
import { fmtDateTime, monthLabel, num, pct } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { canSend } from '../lib/mailer.ts';
import { STATUS, statsMap, type Mailing } from '../services/mailings.ts';
import { appPage } from '../views/layout.ts';
import { btn, card, empty, icon, pageHeader, progress, stackedBars, stat, statusBadge } from '../views/ui.ts';

const r = Router();

async function monthly(): Promise<ReturnType<typeof stackedBars>> {
  const rows = await all<{ ym: string; sent: number; opened: number }>(
    `SELECT to_char(date_trunc('month', sent_at AT TIME ZONE 'Europe/Brussels'), 'YYYY-MM') AS ym, COUNT(*) AS sent, COUNT(opened_at) AS opened
       FROM mailing_recipients WHERE sent_at > now() - interval '12 months' GROUP BY 1`);
  const labels: string[] = [];
  const keys: string[] = [];
  const d = new Date();
  d.setUTCDate(1);
  for (let i = 11; i >= 0; i--) {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    const ym = x.toISOString().slice(0, 7);
    keys.push(ym);
    labels.push(monthLabel(ym));
  }
  const get = (k: string) => rows.find((x) => x.ym === k);
  return stackedBars(labels, [
    { name: 'Ouverts', color: '#4f46e5', values: keys.map((k) => get(k)?.opened ?? 0) },
    { name: 'Non ouverts', color: '#c7d2fe', values: keys.map((k) => Math.max(0, (get(k)?.sent ?? 0) - (get(k)?.opened ?? 0))) },
  ]);
}

r.get('/', async (req, res) => {
  const k = await get<{ contacts: number; consent: number; orgs: number; excluded: number; sent30: number; opened30: number; clicked30: number; campaigns: number; senders: number }>(
    `SELECT (SELECT COUNT(*) FROM contacts WHERE email IS NOT NULL) AS contacts,
            (SELECT COUNT(*) FROM contacts WHERE email IS NOT NULL AND newsletter) AS consent,
            (SELECT COUNT(*) FROM organisations) AS orgs,
            (SELECT COUNT(*) FROM suppressions) AS excluded,
            (SELECT COUNT(*) FROM mailing_recipients WHERE sent_at > now() - interval '30 days') AS sent30,
            (SELECT COUNT(*) FROM mailing_recipients WHERE sent_at > now() - interval '30 days' AND opened_at IS NOT NULL) AS opened30,
            (SELECT COUNT(*) FROM mailing_recipients WHERE sent_at > now() - interval '30 days' AND clicked_at IS NOT NULL) AS clicked30,
            (SELECT COUNT(*) FROM mailings WHERE status = 'sent') AS campaigns,
            (SELECT COUNT(*) FROM sender_profiles WHERE active) AS senders`);
  const active = await all<Mailing>("SELECT * FROM mailings WHERE status IN ('sending','paused','scheduled','validated') ORDER BY COALESCE(scheduled_at, started_at, created_at) LIMIT 6");
  const recent = await all<Mailing>("SELECT * FROM mailings WHERE status = 'sent' ORDER BY finished_at DESC NULLS LAST LIMIT 6");
  const stats = await statsMap([...active, ...recent].map((m) => m.id));
  const drafts = await scalar("SELECT COUNT(*) FROM mailings WHERE status = 'draft'");

  const steps = [
    { done: canSend() && smtpEnabled(), label: 'Configurer le serveur d’envoi (SMTP)', hint: 'Variables SMTP_HOST, SMTP_USER, SMTP_PASS (et DKIM pour la délivrabilité).' },
    { done: (k?.senders ?? 0) > 0, label: 'Déclarer une adresse d’expédition', href: '/expediteurs' },
    { done: (k?.contacts ?? 0) > 0, label: 'Importer vos contacts', href: '/contacts/import' },
    { done: (k?.campaigns ?? 0) > 0, label: 'Envoyer une première campagne', href: '/emailings/nouveau' },
  ];
  const onboarding = steps.some((s) => !s.done) ? card('Bien démarrer', html`<ol class="onboarding">${steps.map((s) => html`<li class="${s.done ? 'done' : ''}">${icon(s.done ? 'check' : 'arrow')}<span>${s.href && !s.done ? html`<a href="${s.href}">${s.label}</a>` : s.label}${s.hint && !s.done ? html`<small class="muted">${s.hint}</small>` : ''}</span></li>`)}</ol>`) : '';

  const row = (m: Mailing) => {
    const s = stats.get(m.id);
    return html`<li><a href="/emailings/${m.id}"><strong>${m.title}</strong><span class="muted small">${statusBadge(STATUS, m.status)} ${m.status === 'scheduled' ? `le ${fmtDateTime(m.scheduled_at)}` : m.status === 'sent' ? fmtDateTime(m.finished_at) : ''}</span></a>
      <span class="right small">${s?.sent ? html`<b>${pct(s.opened, s.sent)}</b> <span class="muted">ouverture</span>` : html`<span class="muted">${num(s?.total)} dest.</span>`}
      ${m.status === 'sending' || m.status === 'paused' ? progress([{ value: s?.sent ?? 0, tone: 'green', label: 'Envoyés' }, { value: s?.errors ?? 0, tone: 'red', label: 'Erreurs' }], s?.total ?? 0) : ''}</span></li>`;
  };

  res.send(appPage(req, res, 'Tableau de bord', html`
    ${pageHeader(`Bonjour ${req.user!.name.split(' ')[0]}`, { subtitle: 'Vue d’ensemble de vos e-mailings.', actions: can(req.user, 'mailing:write') ? btn('Nouvelle campagne', '/emailings/nouveau', { icon: 'plus', tone: 'primary' }) : '' })}
    ${onboarding}
    <div class="stats">
      ${stat('Contacts joignables', num(k?.contacts), { hint: `${num(k?.consent)} ont consenti aux e-mailings`, href: can(req.user, 'contacts:read') ? '/contacts' : undefined })}
      ${stat('E-mails envoyés (30 j)', num(k?.sent30), { href: '/statistiques' })}
      ${stat('Taux d’ouverture (30 j)', pct(k?.opened30 ?? 0, k?.sent30 ?? 0), { tone: 'green' })}
      ${stat('Taux de clic (30 j)', pct(k?.clicked30 ?? 0, k?.sent30 ?? 0))}
      ${stat('Liste d’exclusion', num(k?.excluded), { hint: 'désinscrits et adresses invalides', href: '/exclusions' })}
    </div>
    <div class="grid-2-1">
      ${card('E-mails envoyés par mois', await monthly())}
      ${card('En cours et à venir', active.length || drafts ? html`<ul class="list">${active.map(row)}</ul>${drafts ? html`<p class="small"><a href="/emailings?statut=brouillons">${num(drafts)} brouillon(s) en préparation →</a></p>` : ''}` : empty('Rien en cours', 'Aucune campagne programmée ou en cours d’envoi.'))}
    </div>
    ${card('Dernières campagnes envoyées', recent.length ? html`<ul class="list">${recent.map(row)}</ul>` : empty('Aucune campagne envoyée', 'Vos statistiques apparaîtront ici.'), { actions: btn('Toutes les campagnes', '/emailings', { tone: 'ghost' }) })}`));
});

// ---------------------------------------------------------------------------
// Statistiques globales
// ---------------------------------------------------------------------------
r.get('/statistiques', requirePerm('mailing:read'), async (req, res) => {
  const rows = await all<Mailing & { total: number; sent: number; errors: number; opened: number; clicked: number; unsubscribed: number; bounced: number }>(
    `SELECT m.*, s.total, s.sent, s.errors, s.opened, s.clicked, s.unsubscribed, s.bounced FROM mailings m JOIN mailing_stats s ON s.mailing_id = m.id
      WHERE m.status IN ('sent','sending','paused') ORDER BY COALESCE(m.finished_at, m.started_at) DESC NULLS LAST LIMIT 100`);
  const t = rows.reduce((a, x) => ({ sent: a.sent + x.sent, opened: a.opened + x.opened, clicked: a.clicked + x.clicked, unsub: a.unsub + x.unsubscribed, errors: a.errors + x.errors }), { sent: 0, opened: 0, clicked: 0, unsub: 0, errors: 0 });
  const reasons = await all<{ reason: string; n: number }>('SELECT reason, COUNT(*) AS n FROM suppressions GROUP BY reason');
  const r2 = (k: string) => reasons.find((x) => x.reason === k)?.n ?? 0;
  res.send(appPage(req, res, 'Statistiques', html`
    ${pageHeader('Statistiques', { subtitle: 'Performance des 100 dernières campagnes envoyées.' })}
    <div class="stats">
      ${stat('E-mails envoyés', num(t.sent))}
      ${stat('Taux d’ouverture moyen', pct(t.opened, t.sent), { tone: 'green' })}
      ${stat('Taux de clic moyen', pct(t.clicked, t.sent))}
      ${stat('Taux de désinscription', pct(t.unsub, t.sent), { tone: t.unsub ? 'amber' : undefined })}
      ${stat('Exclusions', num(r2('unsubscribe') + r2('bounce') + r2('complaint') + r2('manual')), { hint: `${num(r2('unsubscribe'))} désinscrits · ${num(r2('bounce'))} invalides`, href: '/exclusions' })}
    </div>
    ${card('E-mails envoyés par mois', await monthly())}
    ${card('Par campagne', rows.length ? html`<table class="table table-hover"><thead><tr><th>Campagne</th><th>Date</th><th class="right">Envoyés</th><th class="right">Ouverture</th><th class="right">Clic</th><th class="right">Désinscr.</th><th class="right">Erreurs</th></tr></thead><tbody>
      ${rows.map((m) => html`<tr data-href="/emailings/${m.id}/statistiques"><td><a href="/emailings/${m.id}/statistiques">${m.title}</a> ${m.status !== 'sent' ? statusBadge(STATUS, m.status) : ''}</td><td class="nowrap muted">${fmtDateTime(m.finished_at ?? m.started_at)}</td>
        <td class="right">${num(m.sent)}</td><td class="right">${pct(m.opened, m.sent)}</td><td class="right">${pct(m.clicked, m.sent)}</td><td class="right">${pct(m.unsubscribed, m.sent)}</td><td class="right ${m.errors ? 'neg' : ''}">${num(m.errors)}</td></tr>`)}
    </tbody></table>` : empty('Aucune campagne envoyée', ''), { flush: true })}`));
});

export default r;
