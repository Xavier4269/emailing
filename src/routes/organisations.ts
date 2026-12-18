import { Router, type Request, type Response } from 'express';
import { all, get, placeholders, run, scalar, tx } from '../db/index.ts';
import { audit, can, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { COUNTRIES, fmtDateTime, num } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { Form, qs } from '../lib/validate.ts';
import { KINDS } from '../services/targets.ts';
import { appPage } from '../views/layout.ts';
import { badge, btn, card, checkbox, chips, colorDot, csrf, empty, field, icon, input, pageHeader, pageParam, pagination, postBtn, select, textarea } from '../views/ui.ts';

/** Organisations (« tiers » dans Dolibarr) : clients, prospects, fournisseurs, partenaires. */
const r = Router();
const PER_PAGE = 50;

interface Org {
  id: number; name: string; email: string | null; phone: string | null; website: string | null; address: string | null; postal_code: string | null; city: string | null;
  country: string; is_customer: boolean; is_prospect: boolean; is_supplier: boolean; is_partner: boolean; newsletter: boolean; consent_at: string | null; note: string | null; created_at: string;
}

const kindBadges = (o: Org) => html`${o.is_customer ? badge('Client', 'blue') : ''} ${o.is_prospect ? badge('Prospect', 'violet') : ''} ${o.is_supplier ? badge('Fournisseur', 'amber') : ''} ${o.is_partner ? badge('Partenaire', 'green') : ''}`;

async function load(id: unknown): Promise<Org> {
  const n = Number(id);
  const o = Number.isInteger(n) && n > 0 ? await get<Org>('SELECT * FROM organisations WHERE id = ?', n) : undefined;
  if (!o) throw new NotFoundError('Organisation');
  return o;
}

r.get('/', requirePerm('contacts:read'), async (req, res) => {
  const q = qs(req.query.q);
  const kind = qs(req.query.type);
  const page = pageParam(req);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q) { where.push('(o.name ILIKE ? OR o.email ILIKE ? OR o.city ILIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (kind in KINDS) where.push(`o.${KINDS[kind][1]}`);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await scalar(`SELECT COUNT(*) FROM organisations o ${w}`, ...params);
  const rows = await all<Org & { contacts: number }>(`SELECT o.*, (SELECT COUNT(*) FROM contacts c WHERE c.organisation_id = o.id) AS contacts FROM organisations o ${w} ORDER BY lower(o.name) LIMIT ? OFFSET ?`, ...params, PER_PAGE, (page - 1) * PER_PAGE);
  res.send(appPage(req, res, 'Organisations', html`
    ${pageHeader('Organisations', { subtitle: 'Clients, prospects, fournisseurs et partenaires. Leurs contacts sont ciblables par type d’organisation.',
      actions: can(req.user, 'contacts:write') ? btn('Nouvelle organisation', '/organisations/nouveau', { icon: 'plus', tone: 'primary' }) : '' })}
    <form class="filters" method="get"><input type="search" name="q" value="${q}" placeholder="Nom, e-mail, ville…" maxlength="100">
      ${select('type', Object.entries(KINDS).map(([k, [l]]) => [k, l]), kind, { empty: 'Tous les types', autosubmit: true })}<button class="btn btn-secondary">Filtrer</button></form>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Organisation</th><th>Type</th><th>Ville</th><th class="right">Contacts</th></tr></thead><tbody>
      ${rows.map((o) => html`<tr data-href="/organisations/${o.id}"><td><a class="cell-main" href="/organisations/${o.id}"><span><strong>${o.name}</strong><small class="muted">${o.email ?? ''}</small></span></a></td>
        <td>${kindBadges(o)}</td><td>${o.city ?? '—'}</td><td class="right">${num(o.contacts)}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, PER_PAGE)}` : empty('Aucune organisation', 'Les organisations sont aussi créées automatiquement lors d’un import de contacts.'), { flush: true })}`));
});

async function form(req: Request, res: Response, o: Partial<Org> & { tag_ids?: number[] }, errors: Record<string, string> = {}): Promise<string> {
  const tags = (await all<{ id: number; label: string }>('SELECT id, label FROM tags ORDER BY label')).map((t) => [t.id, t.label] as [number, string]);
  return appPage(req, res, o.id ? 'Modifier l’organisation' : 'Nouvelle organisation', html`
    ${pageHeader(o.id ? `Modifier ${o.name}` : 'Nouvelle organisation', { crumbs: [['Organisations', '/organisations']] })}
    ${Object.keys(errors).length ? html`<div class="flash flash-error">${icon('alert')}<span>${Object.values(errors)[0]}</span></div>` : ''}
    <form method="post" class="card card-body stack">${csrf(req)}
      <div class="grid-3">${field('Nom', input('name', o.name, { required: true, maxlength: 200 }), { required: true, error: errors.name })}
        ${field('E-mail général', input('email', o.email, { type: 'email' }), { error: errors.email })}${field('Téléphone', input('phone', o.phone, { maxlength: 40 }))}</div>
      <div class="grid-3">${field('Site web', input('website', o.website, { maxlength: 200, placeholder: 'https://' }), { error: errors.website })}${field('Code postal', input('postal_code', o.postal_code, { maxlength: 12 }))}${field('Ville', input('city', o.city, { maxlength: 100 }))}</div>
      <div class="grid-2">${field('Adresse', input('address', o.address, { maxlength: 200 }))}${field('Pays', select('country', Object.entries(COUNTRIES), o.country ?? 'BE'))}</div>
      ${field('Type', html`<div class="chips">${Object.entries(KINDS).map(([k, [l, col]]) => html`<label class="chip-check"><input type="checkbox" name="kinds" value="${k}" ${(o as Record<string, unknown>)[col] ? 'checked' : ''}><span>${l}</span></label>`)}</div>`)}
      ${tags.length ? field('Catégories', chips('tags', tags, o.tag_ids ?? [])) : ''}
      ${checkbox('newsletter', o.newsletter, 'L’adresse générale accepte les e-mailings', 'Pour cibler l’organisation elle-même (et non ses contacts).')}
      ${field('Note interne', textarea('note', o.note, 3, 2000))}
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button><a class="btn btn-ghost" href="${o.id ? `/organisations/${o.id}` : '/organisations'}">Annuler</a></div>
    </form>`);
}

function parse(f: Form) {
  const kinds = f.list('kinds');
  return {
    name: f.line('name', { required: true, max: 200 }), email: f.email('email'), phone: f.line('phone', { max: 40 }), website: f.url('website', { max: 200 }),
    address: f.line('address', { max: 200 }), postal_code: f.line('postal_code', { max: 12 }), city: f.line('city', { max: 100 }),
    country: f.oneOf('country', Object.keys(COUNTRIES)) ?? 'BE', newsletter: f.bool('newsletter'), note: f.text('note', { max: 2000 }),
    is_customer: kinds.includes('customer'), is_prospect: kinds.includes('prospect'), is_supplier: kinds.includes('supplier'), is_partner: kinds.includes('partner'),
    tag_ids: f.ids('tags'),
  };
}

async function saveTags(id: number, tagIds: number[]): Promise<void> {
  await run('DELETE FROM organisation_tags WHERE organisation_id = ?', id);
  if (tagIds.length) await run(`INSERT INTO organisation_tags (organisation_id, tag_id) SELECT ?, id FROM tags WHERE id IN (${placeholders(tagIds.length)}) ON CONFLICT DO NOTHING`, id, ...tagIds);
}

r.get('/nouveau', requirePerm('contacts:write'), async (req, res) => void res.send(await form(req, res, {})));

r.post('/nouveau', requirePerm('contacts:write'), async (req, res) => {
  const f = new Form(req.body);
  const o = parse(f);
  if (!f.ok) return void res.status(400).send(await form(req, res, o as Partial<Org>, f.errors));
  const id = await tx(async () => {
    const id = (await run(
      `INSERT INTO organisations (name, email, phone, website, address, postal_code, city, country, is_customer, is_prospect, is_supplier, is_partner, newsletter, consent_at, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? THEN now() END, ?, ?)`,
      o.name, o.email, o.phone, o.website, o.address, o.postal_code, o.city, o.country, o.is_customer, o.is_prospect, o.is_supplier, o.is_partner, o.newsletter, o.newsletter, o.note, req.user!.id)).id;
    await saveTags(id, o.tag_ids);
    return id;
  });
  await audit(req, 'organisation.created', 'organisation', id);
  flash(res, 'success', 'Organisation créée.');
  res.redirect(`/organisations/${id}`);
});

r.get('/:id', requirePerm('contacts:read'), async (req, res) => {
  const o = await load(req.params.id);
  const contacts = await all<{ id: number; first_name: string | null; last_name: string | null; email: string | null; job_title: string | null; newsletter: boolean }>(
    'SELECT id, first_name, last_name, email, job_title, newsletter FROM contacts WHERE organisation_id = ? ORDER BY lower(last_name), lower(first_name)', o.id);
  const tags = await all<{ label: string; color: string }>('SELECT t.label, t.color FROM organisation_tags ot JOIN tags t ON t.id = ot.tag_id WHERE ot.organisation_id = ? ORDER BY t.label', o.id);
  res.send(appPage(req, res, o.name, html`
    ${pageHeader(o.name, { crumbs: [['Organisations', '/organisations']], subtitle: kindBadges(o),
      actions: can(req.user, 'contacts:write') ? html`${btn('Ajouter un contact', `/contacts/nouveau?organisation=${o.id}`, { icon: 'plus' })}${btn('Modifier', `/organisations/${o.id}/modifier`, { icon: 'edit' })}${postBtn(req, `/organisations/${o.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer cette organisation ? Ses contacts sont conservés (sans organisation).' })}` : '' })}
    <div class="grid-2-1">
      ${card(`Contacts (${contacts.length})`, contacts.length ? html`<table class="table table-hover"><thead><tr><th>Contact</th><th>Fonction</th><th>E-mailings</th></tr></thead><tbody>
        ${contacts.map((c) => html`<tr data-href="/contacts/${c.id}"><td><a href="/contacts/${c.id}"><strong>${[c.first_name, c.last_name].filter(Boolean).join(' ') || c.email}</strong></a><div class="muted small">${c.email ?? ''}</div></td><td>${c.job_title ?? '—'}</td><td>${c.newsletter ? badge('Consentement', 'green') : badge('Non', 'gray')}</td></tr>`)}
      </tbody></table>` : empty('Aucun contact', 'Ajoutez les personnes de cette organisation.'), { flush: true })}
      ${card('Informations', html`<dl class="kv small">
        <dt>E-mail</dt><dd>${o.email ?? '—'} ${o.email ? (o.newsletter ? badge('accepte les e-mailings', 'green') : '') : ''}</dd>
        <dt>Téléphone</dt><dd>${o.phone ?? '—'}</dd>
        <dt>Site web</dt><dd>${o.website ? html`<a href="${o.website}" target="_blank" rel="noopener noreferrer">${o.website}</a>` : '—'}</dd>
        <dt>Adresse</dt><dd>${o.address ?? ''} ${o.postal_code ?? ''} ${o.city ?? ''} ${COUNTRIES[o.country] ?? o.country}</dd>
        <dt>Catégories</dt><dd>${tags.length ? tags.map((t) => colorDot(t.color, t.label)) : '—'}</dd>
        <dt>Créée le</dt><dd>${fmtDateTime(o.created_at)}</dd></dl>
        ${o.note ? html`<div class="note"><p class="small">${o.note}</p></div>` : ''}`)}
    </div>`));
});

r.get('/:id/modifier', requirePerm('contacts:write'), async (req, res) => {
  const o = await load(req.params.id);
  const tagIds = (await all<{ tag_id: number }>('SELECT tag_id FROM organisation_tags WHERE organisation_id = ?', o.id)).map((t) => t.tag_id);
  res.send(await form(req, res, { ...o, tag_ids: tagIds }));
});

r.post('/:id/modifier', requirePerm('contacts:write'), async (req, res) => {
  const existing = await load(req.params.id);
  const f = new Form(req.body);
  const o = parse(f);
  if (!f.ok) return void res.status(400).send(await form(req, res, { ...(o as Partial<Org>), id: existing.id }, f.errors));
  await tx(async () => {
    await run(
      `UPDATE organisations SET name = ?, email = ?, phone = ?, website = ?, address = ?, postal_code = ?, city = ?, country = ?, is_customer = ?, is_prospect = ?, is_supplier = ?, is_partner = ?,
         newsletter = ?, consent_at = CASE WHEN ? AND NOT newsletter THEN now() WHEN NOT ? THEN NULL ELSE consent_at END, note = ? WHERE id = ?`,
      o.name, o.email, o.phone, o.website, o.address, o.postal_code, o.city, o.country, o.is_customer, o.is_prospect, o.is_supplier, o.is_partner, o.newsletter, o.newsletter, o.newsletter, o.note, existing.id);
    await saveTags(existing.id, o.tag_ids);
  });
  await audit(req, 'organisation.updated', 'organisation', existing.id);
  flash(res, 'success', 'Organisation enregistrée.');
  res.redirect(`/organisations/${existing.id}`);
});

r.post('/:id/supprimer', requirePerm('contacts:write'), async (req, res) => {
  const o = await load(req.params.id);
  await run('DELETE FROM organisations WHERE id = ?', o.id);
  await audit(req, 'organisation.deleted', 'organisation', o.id, { name: o.name });
  flash(res, 'success', 'Organisation supprimée.');
  res.redirect('/organisations');
});

export default r;
