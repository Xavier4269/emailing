import { Router } from 'express';
import multer from 'multer';
import { all, placeholders, run, scalar, tx } from '../db/index.ts';
import { audit, can, csrfAfterUpload, flash, requirePerm } from '../lib/auth.ts';
import { parseCsv, sendCsv } from '../lib/csv.ts';
import { fmtDateTime, num, today } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { Form, normEmail, parseEmailList, qs } from '../lib/validate.ts';
import { appPage } from '../views/layout.ts';
import { badge, card, colorDot, csrf, empty, field, icon, input, pageHeader, pageParam, pagination, postBtn, select, textarea, btn } from '../views/ui.ts';
import { decodeText } from './mailings.ts';

const r = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 } }).single('file');

// ---------------------------------------------------------------------------
// Catégories (tags) des contacts et organisations
// ---------------------------------------------------------------------------
r.get('/categories', requirePerm('contacts:read'), async (req, res) => {
  const tags = await all<{ id: number; label: string; color: string; contacts: number; orgs: number }>(
    `SELECT t.*, (SELECT COUNT(*) FROM contact_tags ct WHERE ct.tag_id = t.id) AS contacts, (SELECT COUNT(*) FROM organisation_tags ot WHERE ot.tag_id = t.id) AS orgs
       FROM tags t ORDER BY lower(t.label)`);
  const w = can(req.user, 'contacts:write');
  res.send(appPage(req, res, 'Catégories', html`
    ${pageHeader('Catégories', { subtitle: 'Classez vos contacts et organisations (bénévoles, presse, clients VIP…) pour les cibler dans vos campagnes.' })}
    <div class="grid-2-1">
      ${card('', tags.length ? html`<table class="table"><thead><tr><th>Catégorie</th><th class="right">Contacts</th><th class="right">Organisations</th><th></th></tr></thead><tbody>
        ${tags.map((t) => html`<tr><td>${w ? html`<form method="post" action="/categories/${t.id}" class="row-form compact">${csrf(req)}${input('color', t.color, { type: 'color' })}${input('label', t.label, { maxlength: 40, required: true })}<button class="btn btn-ghost btn-sm" type="submit">Renommer</button></form>` : colorDot(t.color, t.label)}</td>
          <td class="right"><a href="/contacts?categorie=${t.id}">${num(t.contacts)}</a></td><td class="right">${num(t.orgs)}</td>
          <td class="right">${w ? postBtn(req, `/categories/${t.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: `Supprimer la catégorie « ${t.label} » ? Les contacts ne sont pas supprimés.` }) : ''}</td></tr>`)}
      </tbody></table>` : empty('Aucune catégorie', 'Créez votre première catégorie.'), { flush: true })}
      ${w ? card('Nouvelle catégorie', html`<form method="post" action="/categories" class="stack">${csrf(req)}
        ${field('Libellé', input('label', '', { required: true, maxlength: 40, placeholder: 'Presse, Bénévoles, Partenaires…' }))}
        ${field('Couleur', input('color', '#4f46e5', { type: 'color' }))}
        <div><button class="btn btn-primary" type="submit">${icon('plus')}Créer</button></div></form>`) : ''}
    </div>`));
});

r.post('/categories', requirePerm('contacts:write'), async (req, res) => {
  const f = new Form(req.body);
  const label = f.line('label', { required: true, max: 40 });
  if (label) {
    const { changes } = await run('INSERT INTO tags (label, color) VALUES (?, ?) ON CONFLICT DO NOTHING', label, f.color('color', '#64748b'));
    await audit(req, 'tag.created', 'tag', null, { label });
    flash(res, changes ? 'success' : 'error', changes ? 'Catégorie créée.' : 'Cette catégorie existe déjà.');
  }
  res.redirect('/categories');
});

r.post('/categories/:id', requirePerm('contacts:write'), async (req, res) => {
  const f = new Form(req.body);
  const label = f.line('label', { required: true, max: 40 });
  if (label) {
    try {
      await run('UPDATE tags SET label = ?, color = ? WHERE id = ?', label, f.color('color', '#64748b'), Number(req.params.id));
      flash(res, 'success', 'Catégorie enregistrée.');
    } catch {
      flash(res, 'error', 'Une autre catégorie porte déjà ce nom.');
    }
  }
  res.redirect('/categories');
});

r.post('/categories/:id/supprimer', requirePerm('contacts:write'), async (req, res) => {
  await run('DELETE FROM tags WHERE id = ?', Number(req.params.id));
  await audit(req, 'tag.deleted', 'tag', Number(req.params.id));
  flash(res, 'success', 'Catégorie supprimée.');
  res.redirect('/categories');
});

// ---------------------------------------------------------------------------
// Liste d'exclusion (désinscrits, adresses invalides, plaintes, exclusions manuelles)
// ---------------------------------------------------------------------------
const REASONS: Record<string, [string, 'red' | 'amber' | 'violet' | 'gray']> = {
  unsubscribe: ['Désinscription', 'amber'],
  bounce: ['Adresse invalide', 'red'],
  complaint: ['Plainte (spam)', 'red'],
  manual: ['Exclusion manuelle', 'gray'],
};

function exclusionsWhere(q: string, reason: string) {
  const where: string[] = [];
  const params: string[] = [];
  if (q) { where.push('email ILIKE ?'); params.push(`%${q}%`); }
  if (reason in REASONS) { where.push('reason = ?'); params.push(reason); }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

r.get('/exclusions', requirePerm('contacts:read'), async (req, res) => {
  const q = qs(req.query.q);
  const reason = qs(req.query.motif);
  const page = pageParam(req);
  const { sql, params } = exclusionsWhere(q, reason);
  const total = await scalar(`SELECT COUNT(*) FROM suppressions ${sql}`, ...params);
  const rows = await all<{ email: string; reason: string; detail: string | null; mailing_id: number | null; created_at: string }>(
    `SELECT * FROM suppressions ${sql} ORDER BY created_at DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const manage = can(req.user, 'suppressions');
  res.send(appPage(req, res, 'Liste d’exclusion', html`
    ${pageHeader('Liste d’exclusion', { subtitle: 'Ces adresses ne reçoivent plus aucune campagne (sauf communication statutaire). La liste se remplit automatiquement : désinscriptions et adresses refusées par le serveur.',
      actions: can(req.user, 'contacts:export') ? btn('Export CSV', `/exclusions/export.csv?q=${encodeURIComponent(q)}&motif=${encodeURIComponent(reason)}`, { icon: 'download', tone: 'ghost' }) : '' })}
    <div class="grid-2-1">
      <div class="stack">
        <form class="filters" method="get"><input type="search" name="q" value="${q}" placeholder="Adresse e-mail…" maxlength="100">
          ${select('motif', Object.entries(REASONS).map(([k, [l]]) => [k, l]), reason, { empty: 'Tous les motifs', autosubmit: true })}<button class="btn btn-secondary">Filtrer</button></form>
        ${card('', rows.length ? html`<table class="table"><thead><tr><th>Adresse</th><th>Motif</th><th>Depuis</th><th></th></tr></thead><tbody>
          ${rows.map((s) => html`<tr><td><strong>${s.email}</strong>${s.detail ? html`<div class="muted small truncate" title="${s.detail}">${s.detail}</div>` : ''}</td>
            <td>${badge(REASONS[s.reason]?.[0] ?? s.reason, REASONS[s.reason]?.[1] ?? 'gray')}${s.mailing_id ? html` <a class="small" href="/emailings/${s.mailing_id}">campagne</a>` : ''}</td>
            <td class="nowrap muted">${fmtDateTime(s.created_at)}</td>
            <td class="right">${manage ? postBtn(req, '/exclusions/retirer', 'Retirer', { tone: 'ghost', fields: { email: s.email }, confirm: s.reason === 'unsubscribe' ? 'Cette personne s’est désinscrite elle-même. Ne la retirez que si elle vous a redonné son accord par écrit. Continuer ?' : 'Retirer cette adresse de la liste d’exclusion ?' }) : ''}</td></tr>`)}
        </tbody></table>${pagination(req, page, total, 50)}` : empty('Liste vide', 'Aucune adresse exclue pour l’instant.'), { flush: true })}
      </div>
      ${manage ? html`<div class="stack">
        ${card('Exclure des adresses', html`<form method="post" action="/exclusions" class="stack">${csrf(req)}
          ${field('Adresses', textarea('emails', '', 4, 100000), { hint: 'Séparées par des virgules ou des retours à la ligne.' })}
          ${field('Motif', select('reason', [['manual', 'Exclusion manuelle'], ['unsubscribe', 'Désinscription (demande reçue par un autre canal)'], ['complaint', 'Plainte'], ['bounce', 'Adresse invalide']], 'manual'))}
          ${field('Commentaire', input('detail', '', { maxlength: 200 }))}
          <div><button class="btn btn-primary" type="submit">${icon('ban')}Exclure</button></div></form>`)}
        ${card('Importer une liste', html`<form method="post" action="/exclusions/import" enctype="multipart/form-data" class="stack">${csrf(req)}
          <input type="file" name="file" accept=".csv,.txt" required>
          <p class="muted small">Une adresse par ligne (première colonne), par exemple l’export des désinscrits de Dolibarr ou d’un autre outil.</p>
          <div><button class="btn btn-secondary btn-sm" type="submit">${icon('upload')}Importer</button></div></form>`)}
      </div>` : ''}
    </div>`));
});

async function addSuppressions(emails: string[], reason: string, detail: string | null, userId: number): Promise<number> {
  let added = 0;
  await tx(async () => {
    for (let i = 0; i < emails.length; i += 500) {
      const chunk = emails.slice(i, i + 500);
      added += (await run(`INSERT INTO suppressions (email, reason, detail, created_by) VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')} ON CONFLICT (email) DO NOTHING`,
        ...chunk.flatMap((e) => [e, reason, detail, userId]))).changes;
      if (reason === 'unsubscribe') await run(`UPDATE contacts SET newsletter = false WHERE email IN (${placeholders(chunk.length)})`, ...chunk);
    }
  });
  return added;
}

r.post('/exclusions', requirePerm('suppressions'), async (req, res) => {
  const f = new Form(req.body);
  const { emails, invalid } = parseEmailList(f.raw('emails'), 10_000);
  const reason = f.oneOf('reason', Object.keys(REASONS)) ?? 'manual';
  const added = await addSuppressions(emails, reason, f.line('detail', { max: 200 }), req.user!.id);
  await audit(req, 'suppressions.added', 'suppression', null, { added, reason });
  flash(res, emails.length ? 'success' : 'error', emails.length ? `${added} adresse(s) exclue(s)${invalid.length ? `, ${invalid.length} invalide(s) ignorée(s)` : ''}.` : 'Aucune adresse valide.');
  res.redirect('/exclusions');
});

r.post('/exclusions/import', requirePerm('suppressions'), upload, csrfAfterUpload, async (req, res) => {
  const emails = [...new Set(parseCsv(decodeText(req.file?.buffer ?? Buffer.alloc(0))).map((row) => normEmail(row[0])).filter((e): e is string => !!e))].slice(0, 200_000);
  const added = await addSuppressions(emails, 'manual', 'Import de liste', req.user!.id);
  await audit(req, 'suppressions.imported', 'suppression', null, { added });
  flash(res, 'success', `${added} adresse(s) ajoutée(s) à la liste d’exclusion.`);
  res.redirect('/exclusions');
});

r.post('/exclusions/retirer', requirePerm('suppressions'), async (req, res) => {
  const email = normEmail(new Form(req.body).raw('email'));
  if (email) {
    await run('DELETE FROM suppressions WHERE email = ?', email);
    await audit(req, 'suppression.removed', 'suppression', null, { email });
    flash(res, 'success', `${email} peut de nouveau recevoir des campagnes (le consentement du contact reste à vérifier).`);
  }
  res.redirect('/exclusions');
});

r.get('/exclusions/export.csv', requirePerm('contacts:export'), async (req, res) => {
  const { sql, params } = exclusionsWhere(qs(req.query.q), qs(req.query.motif));
  const rows = await all<{ email: string; reason: string; detail: string | null; created_at: string }>(`SELECT * FROM suppressions ${sql} ORDER BY created_at`, ...params);
  await audit(req, 'suppressions.exported', 'suppression', null, { rows: rows.length });
  sendCsv(res, `exclusions-${today()}.csv`, ['email', 'motif', 'commentaire', 'depuis'], rows.map((s) => [s.email, REASONS[s.reason]?.[0] ?? s.reason, s.detail, fmtDateTime(s.created_at)]));
});

export default r;
