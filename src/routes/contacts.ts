import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { all, get, placeholders, run, scalar, tx, type Param } from '../db/index.ts';
import { audit, can, csrfAfterUpload, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { parseCsv, sendCsv } from '../lib/csv.ts';
import { COUNTRIES, fmtDateTime, LANGS, num, today } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { Form, normEmail, qs } from '../lib/validate.ts';
import { RECIPIENT_STATUS, STATUS } from '../services/mailings.ts';
import { contactWhere, KINDS } from '../services/targets.ts';
import { appPage } from '../views/layout.ts';
import {
  badge, btn, card, checkbox, chips, colorDot, csrf, empty, field, icon, input, pageHeader, pageParam, pagination, postBtn, select, statusBadge, textarea,
} from '../views/ui.ts';
import { decodeText } from './mailings.ts';

const r = Router();
const PER_PAGE = 50;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 10 } }).single('file');

export interface Contact {
  id: number; organisation_id: number | null; civility: string | null; first_name: string | null; last_name: string | null; email: string | null;
  phone: string | null; mobile: string | null; job_title: string | null; address: string | null; postal_code: string | null; city: string | null;
  country: string; lang: string; newsletter: boolean; consent_at: string | null; consent_source: string | null; note: string | null;
  created_at: string; updated_at: string;
}

export const contactName = (c: Pick<Contact, 'first_name' | 'last_name' | 'email'>): string => [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email || 'Sans nom';
const CONSENT_SOURCES: Record<string, string> = { form: 'Formulaire / demande de la personne', import: 'Import (consentement recueilli ailleurs)', manual: 'Saisie manuelle', legitimate: 'Intérêt légitime (relation existante)' };

async function loadContact(id: unknown): Promise<Contact> {
  const n = Number(id);
  const c = Number.isInteger(n) && n > 0 ? await get<Contact>('SELECT * FROM contacts WHERE id = ?', n) : undefined;
  if (!c) throw new NotFoundError('Contact');
  return c;
}

const tagOptions = async () => (await all<{ id: number; label: string }>('SELECT id, label FROM tags ORDER BY label')).map((t) => [t.id, t.label] as [number, string]);

// ---------------------------------------------------------------------------
// Liste
// ---------------------------------------------------------------------------
function listFilters(req: Request) {
  const tag = Number(req.query.categorie) || 0;
  const consent = qs(req.query.consentement);
  return {
    q: qs(req.query.q), tag, consent,
    filters: { tags: tag ? [tag] : [], kinds: [] as string[], consent: consent === 'oui', country: '', lang: '', q: qs(req.query.q) },
  };
}

function whereFor(req: Request): { sql: string; params: Param[] } {
  const { filters, consent } = listFilters(req);
  const { where, params } = contactWhere(filters);
  if (consent === 'non') where.push('NOT c.newsletter');
  if (qs(req.query.exclus) === '1') where.push('EXISTS (SELECT 1 FROM suppressions s WHERE s.email = c.email)');
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

r.get('/', requirePerm('contacts:read'), async (req, res) => {
  const { q, tag, consent } = listFilters(req);
  const { sql, params } = whereFor(req);
  const page = pageParam(req);
  const total = await scalar(`SELECT COUNT(*) FROM contacts c LEFT JOIN organisations o ON o.id = c.organisation_id ${sql}`, ...params);
  const rows = await all<Contact & { org: string | null; excluded: boolean; tags: { label: string; color: string }[] | null }>(
    `SELECT c.*, o.name AS org, EXISTS (SELECT 1 FROM suppressions s WHERE s.email = c.email) AS excluded,
            (SELECT json_agg(json_build_object('label', t.label, 'color', t.color) ORDER BY t.label) FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id) AS tags
       FROM contacts c LEFT JOIN organisations o ON o.id = c.organisation_id ${sql}
      ORDER BY lower(coalesce(c.last_name, c.email)), lower(c.first_name) LIMIT ? OFFSET ?`, ...params, PER_PAGE, (page - 1) * PER_PAGE);
  const tags = await tagOptions();
  const exportUrl = `/contacts/export.csv?${new URLSearchParams(req.query as Record<string, string>).toString()}`;
  res.send(appPage(req, res, 'Contacts', html`
    ${pageHeader('Contacts', { subtitle: 'Les personnes que vous pouvez cibler dans vos campagnes.',
      actions: html`${can(req.user, 'contacts:export') ? btn('Export CSV', exportUrl, { icon: 'download', tone: 'ghost' }) : ''}${can(req.user, 'contacts:write') ? html`${btn('Importer', '/contacts/import', { icon: 'upload' })}${btn('Nouveau contact', '/contacts/nouveau', { icon: 'plus', tone: 'primary' })}` : ''}` })}
    <form class="filters" method="get">
      <input type="search" name="q" value="${q}" placeholder="Nom, e-mail, organisation…" maxlength="100">
      ${tags.length ? select('categorie', tags, tag || '', { empty: 'Toutes les catégories', autosubmit: true }) : ''}
      ${select('consentement', [['oui', 'Ont consenti'], ['non', 'Sans consentement']], consent, { empty: 'Consentement : tous', autosubmit: true })}
      <button class="btn btn-secondary">Filtrer</button>
    </form>
    ${card('', rows.length ? html`<table class="table table-hover"><thead><tr><th>Contact</th><th>Organisation</th><th>Catégories</th><th>E-mailings</th></tr></thead><tbody>
      ${rows.map((c) => html`<tr data-href="/contacts/${c.id}"><td><a class="cell-main" href="/contacts/${c.id}"><span class="avatar sm">${(contactName(c)[0] ?? '?').toUpperCase()}</span><span><strong>${contactName(c)}</strong><small class="muted">${c.email ?? 'sans e-mail'}</small></span></a></td>
        <td>${c.org ?? html`<span class="muted">—</span>`}${c.job_title ? html`<div class="muted small">${c.job_title}</div>` : ''}</td>
        <td>${(c.tags ?? []).map((t) => colorDot(t.color, t.label))}</td>
        <td>${!c.email ? badge('Pas d’e-mail', 'gray') : c.excluded ? badge('Exclu', 'red') : c.newsletter ? badge('Consentement', 'green') : badge('Sans consentement', 'amber')}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, PER_PAGE)}` : empty('Aucun contact', q || tag || consent ? 'Aucun contact ne correspond aux filtres.' : 'Ajoutez vos contacts un par un ou importez un fichier CSV.', can(req.user, 'contacts:write') ? btn('Importer des contacts', '/contacts/import', { icon: 'upload', tone: 'primary' }) : ''), { flush: true })}`));
});

r.get('/export.csv', requirePerm('contacts:export'), async (req, res) => {
  const { sql, params } = whereFor(req);
  const rows = await all<Contact & { org: string | null; tags: string | null; excluded: boolean }>(
    `SELECT c.*, o.name AS org, (SELECT string_agg(t.label, ', ' ORDER BY t.label) FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id) AS tags,
            EXISTS (SELECT 1 FROM suppressions s WHERE s.email = c.email) AS excluded
       FROM contacts c LEFT JOIN organisations o ON o.id = c.organisation_id ${sql} ORDER BY c.id LIMIT 200000`, ...params);
  await audit(req, 'contacts.exported', 'contact', null, { rows: rows.length });
  sendCsv(res, `contacts-${today()}.csv`,
    ['email', 'prenom', 'nom', 'civilite', 'organisation', 'fonction', 'telephone', 'mobile', 'adresse', 'code_postal', 'ville', 'pays', 'langue', 'consentement', 'consentement_le', 'categories', 'exclu', 'cree_le'],
    rows.map((c) => [c.email, c.first_name, c.last_name, c.civility, c.org, c.job_title, c.phone, c.mobile, c.address, c.postal_code, c.city, c.country, c.lang, c.newsletter ? 'oui' : 'non', fmtDateTime(c.consent_at), c.tags, c.excluded ? 'oui' : 'non', fmtDateTime(c.created_at)]));
});

// ---------------------------------------------------------------------------
// Fiche, création, modification
// ---------------------------------------------------------------------------
async function contactForm(req: Request, res: Response, c: Partial<Contact> & { tag_ids?: number[]; organisation_name?: string }, errors: Record<string, string> = {}): Promise<string> {
  const orgs = await all<{ id: number; name: string }>('SELECT id, name FROM organisations ORDER BY lower(name) LIMIT 2000');
  return appPage(req, res, c.id ? 'Modifier le contact' : 'Nouveau contact', html`
    ${pageHeader(c.id ? `Modifier ${contactName(c as Contact)}` : 'Nouveau contact', { crumbs: [['Contacts', '/contacts']] })}
    ${Object.keys(errors).length ? html`<div class="flash flash-error">${icon('alert')}<span>${Object.values(errors)[0]}</span></div>` : ''}
    <form method="post" class="card card-body stack">${csrf(req)}
      <fieldset class="form-section"><legend>Identité</legend>
        <div class="grid-3">${field('Civilité', select('civility', [['Madame', 'Madame'], ['Monsieur', 'Monsieur'], ['Mx', 'Mx']], c.civility ?? '', { empty: '—' }))}
          ${field('Prénom', input('first_name', c.first_name, { maxlength: 100, autocomplete: 'off' }), { error: errors.first_name })}
          ${field('Nom', input('last_name', c.last_name, { maxlength: 100, autocomplete: 'off' }), { error: errors.last_name })}</div>
        <div class="grid-3">${field('E-mail', input('email', c.email, { type: 'email', autocomplete: 'off' }), { error: errors.email })}
          ${field('Organisation', select('organisation_id', orgs.map((o) => [o.id, o.name]), c.organisation_id ?? '', { empty: '— aucune —' }), { hint: html`<a href="/organisations/nouveau">Créer une organisation</a>` })}
          ${field('Fonction', input('job_title', c.job_title, { maxlength: 120 }))}</div>
      </fieldset>
      <fieldset class="form-section"><legend>Coordonnées</legend>
        <div class="grid-3">${field('Téléphone', input('phone', c.phone, { maxlength: 40 }))}${field('Mobile', input('mobile', c.mobile, { maxlength: 40 }))}${field('Langue', select('lang', Object.entries(LANGS), c.lang ?? 'fr'))}</div>
        ${field('Adresse', input('address', c.address, { maxlength: 200 }))}
        <div class="grid-3">${field('Code postal', input('postal_code', c.postal_code, { maxlength: 12 }))}${field('Ville', input('city', c.city, { maxlength: 100 }))}${field('Pays', select('country', Object.entries(COUNTRIES), c.country ?? 'BE'))}</div>
      </fieldset>
      <fieldset class="form-section"><legend>E-mailings et catégories</legend>
        ${checkbox('newsletter', c.newsletter, 'Accepte de recevoir les e-mailings', 'Consentement explicite (RGPD). La date et l’origine sont enregistrées.')}
        ${field('Origine du consentement', select('consent_source', Object.entries(CONSENT_SOURCES), c.consent_source ?? 'manual'))}
        ${(await tagOptions()).length ? field('Catégories', chips('tags', await tagOptions(), c.tag_ids ?? [])) : ''}
        ${field('Note interne', textarea('note', c.note, 3, 2000))}
      </fieldset>
      <div class="form-actions"><button class="btn btn-primary" type="submit">Enregistrer</button><a class="btn btn-ghost" href="${c.id ? `/contacts/${c.id}` : '/contacts'}">Annuler</a></div>
    </form>`);
}

function parseContact(f: Form) {
  const c = {
    civility: f.oneOf('civility', ['Madame', 'Monsieur', 'Mx'] as const),
    first_name: f.line('first_name', { max: 100 }), last_name: f.line('last_name', { max: 100 }),
    email: f.email('email'), organisation_id: f.int('organisation_id', { min: 1 }), job_title: f.line('job_title', { max: 120 }),
    phone: f.line('phone', { max: 40 }), mobile: f.line('mobile', { max: 40 }), lang: f.oneOf('lang', ['fr', 'nl', 'en', 'de'] as const) ?? 'fr',
    address: f.line('address', { max: 200 }), postal_code: f.line('postal_code', { max: 12 }), city: f.line('city', { max: 100 }),
    country: f.oneOf('country', Object.keys(COUNTRIES)) ?? 'BE', newsletter: f.bool('newsletter'),
    consent_source: f.oneOf('consent_source', Object.keys(CONSENT_SOURCES)) ?? 'manual', note: f.text('note', { max: 2000 }),
    tag_ids: f.ids('tags'),
  };
  if (!c.first_name && !c.last_name && !c.email) f.error('last_name', 'Indiquez au moins un nom ou une adresse e-mail.');
  return c;
}

async function saveTags(contactId: number, tagIds: number[]): Promise<void> {
  await run('DELETE FROM contact_tags WHERE contact_id = ?', contactId);
  if (tagIds.length) await run(`INSERT INTO contact_tags (contact_id, tag_id) SELECT ?, id FROM tags WHERE id IN (${placeholders(tagIds.length)}) ON CONFLICT DO NOTHING`, contactId, ...tagIds);
}

r.get('/nouveau', requirePerm('contacts:write'), async (req, res) => void res.send(await contactForm(req, res, { organisation_id: Number(req.query.organisation) || null })));

r.post('/nouveau', requirePerm('contacts:write'), async (req, res) => {
  const f = new Form(req.body);
  const c = parseContact(f);
  if (c.email && await get('SELECT 1 FROM contacts WHERE email = ?', c.email)) f.error('email', 'Un contact existe déjà avec cette adresse e-mail.');
  if (!f.ok) return void res.status(400).send(await contactForm(req, res, c, f.errors));
  const id = await tx(async () => {
    const id = (await run(
      `INSERT INTO contacts (civility, first_name, last_name, email, organisation_id, job_title, phone, mobile, lang, address, postal_code, city, country, newsletter, consent_at, consent_source, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? THEN now() END, ?, ?, ?)`,
      c.civility, c.first_name, c.last_name, c.email, c.organisation_id, c.job_title, c.phone, c.mobile, c.lang, c.address, c.postal_code, c.city, c.country,
      c.newsletter, c.newsletter, c.newsletter ? c.consent_source : null, c.note, req.user!.id)).id;
    await saveTags(id, c.tag_ids);
    return id;
  });
  await audit(req, 'contact.created', 'contact', id);
  flash(res, 'success', 'Contact créé.');
  res.redirect(`/contacts/${id}`);
});

r.get('/import', requirePerm('contacts:write'), async (req, res) => {
  const tags = await tagOptions();
  res.send(appPage(req, res, 'Importer des contacts', html`
    ${pageHeader('Importer des contacts', { crumbs: [['Contacts', '/contacts']], subtitle: 'Fichier CSV (export Excel, Google Sheets, Dolibarr…). Les contacts existants (même e-mail) sont complétés, jamais dupliqués.' })}
    <div class="grid-2-1">
      <form method="post" action="/contacts/import" enctype="multipart/form-data" class="card card-body stack">${csrf(req)}
        ${field('Fichier CSV', html`<input type="file" name="file" accept=".csv,.txt" required>`, { hint: 'Séparateur « ; » ou « , ». 10 Mo maximum. Encodage UTF-8 ou Windows (Excel).' })}
        ${tags.length ? field('Ajouter ces contacts à la catégorie', select('tag', tags, '', { empty: '— aucune —' })) : ''}
        ${checkbox('consent', false, 'Ces personnes ont donné leur consentement pour recevoir vos e-mailings', 'Cochez uniquement si vous pouvez le prouver (formulaire, bulletin d’inscription…). Sinon, une colonne « consentement » (oui/non) peut l’indiquer ligne par ligne.')}
        <div><button class="btn btn-primary" type="submit">${icon('upload')}Importer</button></div>
      </form>
      ${card('Colonnes reconnues', html`<p class="small">La première ligne doit contenir les noms de colonnes (l’ordre est libre, majuscules et accents ignorés) :</p>
        <ul class="small cols"><li><code>email</code> (obligatoire)</li><li><code>prenom</code></li><li><code>nom</code></li><li><code>civilite</code></li><li><code>organisation</code> (créée si besoin)</li><li><code>fonction</code></li><li><code>telephone</code></li><li><code>mobile</code></li><li><code>adresse</code></li><li><code>code_postal</code></li><li><code>ville</code></li><li><code>pays</code> (BE, FR…)</li><li><code>langue</code> (fr, nl, en, de)</li><li><code>consentement</code> (oui/non)</li></ul>
        <p class="small"><a href="/contacts/modele-import.csv">${icon('download')} Télécharger un fichier exemple</a></p>`)}
    </div>`));
});

r.get('/modele-import.csv', requirePerm('contacts:write'), (_req, res) => {
  sendCsv(res, 'modele-import-contacts.csv', ['email', 'prenom', 'nom', 'civilite', 'organisation', 'fonction', 'telephone', 'ville', 'pays', 'langue', 'consentement'],
    [['camille.dupont@example.org', 'Camille', 'Dupont', 'Madame', 'Exemple SA', 'Directrice', '+32 2 123 45 67', 'Bruxelles', 'BE', 'fr', 'oui']]);
});

const HEADER_ALIASES: Record<string, string[]> = {
  email: ['email', 'e_mail', 'mail', 'courriel', 'adresse_email', 'adresse_e_mail'],
  first_name: ['prenom', 'firstname', 'first_name', 'voornaam'],
  last_name: ['nom', 'lastname', 'last_name', 'nom_de_famille', 'achternaam'],
  civility: ['civilite', 'titre', 'civility'],
  organisation: ['organisation', 'organization', 'societe', 'entreprise', 'company', 'tiers'],
  job_title: ['fonction', 'poste', 'job_title', 'job'],
  phone: ['telephone', 'tel', 'phone'],
  mobile: ['mobile', 'gsm', 'portable'],
  address: ['adresse', 'address', 'rue'],
  postal_code: ['code_postal', 'cp', 'zip', 'postcode'],
  city: ['ville', 'localite', 'city', 'commune'],
  country: ['pays', 'country', 'code_pays'],
  lang: ['langue', 'lang', 'language'],
  consent: ['consentement', 'newsletter', 'optin', 'opt_in', 'abonne'],
};
const normHeader = (h: string) => h.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

r.post('/import', requirePerm('contacts:write'), upload, csrfAfterUpload, async (req, res) => {
  const f = new Form(req.body);
  if (!req.file?.buffer.length) { flash(res, 'error', 'Aucun fichier reçu.'); return void res.redirect('/contacts/import'); }
  const rows = parseCsv(decodeText(req.file.buffer));
  const header = (rows.shift() ?? []).map(normHeader);
  const col = Object.fromEntries(Object.entries(HEADER_ALIASES).map(([k, names]) => [k, header.findIndex((h) => names.includes(h))]));
  if (col.email < 0) { flash(res, 'error', 'Colonne « email » introuvable sur la première ligne du fichier.'); return void res.redirect('/contacts/import'); }
  if (rows.length > 50_000) { flash(res, 'error', 'Fichier trop volumineux : 50 000 lignes maximum par import.'); return void res.redirect('/contacts/import'); }
  const globalConsent = f.bool('consent');
  const tagId = f.int('tag', { min: 1 });
  const v = (row: string[], k: string, max = 200) => (col[k] >= 0 ? (row[col[k]] ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) || null : null);

  let invalid = 0;
  const seen = new Set<string>();
  const items: { email: string; vals: (string | null)[]; consent: boolean; org: string | null }[] = [];
  for (const row of rows) {
    const email = normEmail(row[col.email]);
    if (!email) { invalid++; continue; }
    if (seen.has(email)) continue;
    seen.add(email);
    const consentCell = (v(row, 'consent') ?? '').toLowerCase();
    const country = (v(row, 'country', 5) ?? '').toUpperCase();
    const lang = (v(row, 'lang', 5) ?? '').toLowerCase().slice(0, 2);
    items.push({
      email,
      org: v(row, 'organisation'),
      consent: globalConsent || ['oui', 'yes', 'ja', '1', 'true', 'x'].includes(consentCell),
      vals: [v(row, 'first_name', 100), v(row, 'last_name', 100), v(row, 'civility', 20), v(row, 'job_title', 120), v(row, 'phone', 40), v(row, 'mobile', 40),
        v(row, 'address'), v(row, 'postal_code', 12), v(row, 'city', 100), country in COUNTRIES ? country : null, ['fr', 'nl', 'en', 'de'].includes(lang) ? lang : null],
    });
  }

  const result = await tx(async () => {
    // Organisations : créées en une fois si elles n'existent pas encore
    const orgNames = [...new Set(items.map((i) => i.org).filter((o): o is string => !!o))];
    const orgIds = new Map<string, number>();
    for (let i = 0; i < orgNames.length; i += 500) {
      const chunk = orgNames.slice(i, i + 500);
      for (const o of await all<{ id: number; name: string }>(`SELECT DISTINCT ON (lower(name)) id, name FROM organisations WHERE lower(name) IN (${placeholders(chunk.length)}) ORDER BY lower(name), id`, ...chunk.map((n) => n.toLowerCase()))) orgIds.set(o.name.toLowerCase(), o.id);
      const missing = chunk.filter((n) => !orgIds.has(n.toLowerCase()));
      if (missing.length) {
        for (const o of await all<{ id: number; name: string }>(`INSERT INTO organisations (name, created_by) VALUES ${missing.map(() => '(?, ?)').join(', ')} RETURNING id, name`, ...missing.flatMap((n) => [n, req.user!.id]))) orgIds.set(o.name.toLowerCase(), o.id);
      }
    }
    let created = 0;
    let updated = 0;
    const ids: number[] = [];
    for (let i = 0; i < items.length; i += 300) {
      const chunk = items.slice(i, i + 300);
      const params: Param[] = [];
      const values = chunk.map((it) => {
        params.push(it.email, ...it.vals, it.org ? orgIds.get(it.org.toLowerCase()) ?? null : null, it.consent, it.consent, it.consent ? 'import' : null, req.user!.id);
        return '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ?::boolean THEN now() END, ?, ?)';
      }).join(', ');
      const out = await all<{ id: number; inserted: boolean }>(
        `INSERT INTO contacts (email, first_name, last_name, civility, job_title, phone, mobile, address, postal_code, city, country, lang, organisation_id, newsletter, consent_at, consent_source, created_by)
         SELECT v.email, v.first_name, v.last_name, v.civility, v.job_title, v.phone, v.mobile, v.address, v.postal_code, v.city, COALESCE(v.country, 'BE'), COALESCE(v.lang, 'fr'),
                v.organisation_id::bigint, v.newsletter::boolean, v.consent_at::timestamptz, v.consent_source, v.created_by::bigint
           FROM (VALUES ${values}) AS v(email, first_name, last_name, civility, job_title, phone, mobile, address, postal_code, city, country, lang, organisation_id, newsletter, consent_at, consent_source, created_by)
         ON CONFLICT (email) WHERE email IS NOT NULL DO UPDATE SET
           first_name = COALESCE(contacts.first_name, EXCLUDED.first_name), last_name = COALESCE(contacts.last_name, EXCLUDED.last_name),
           civility = COALESCE(contacts.civility, EXCLUDED.civility), job_title = COALESCE(contacts.job_title, EXCLUDED.job_title),
           phone = COALESCE(contacts.phone, EXCLUDED.phone), mobile = COALESCE(contacts.mobile, EXCLUDED.mobile), address = COALESCE(contacts.address, EXCLUDED.address),
           postal_code = COALESCE(contacts.postal_code, EXCLUDED.postal_code), city = COALESCE(contacts.city, EXCLUDED.city),
           organisation_id = COALESCE(contacts.organisation_id, EXCLUDED.organisation_id),
           newsletter = contacts.newsletter OR EXCLUDED.newsletter,
           consent_at = CASE WHEN NOT contacts.newsletter AND EXCLUDED.newsletter THEN now() ELSE contacts.consent_at END,
           consent_source = CASE WHEN NOT contacts.newsletter AND EXCLUDED.newsletter THEN 'import' ELSE contacts.consent_source END
         RETURNING id, (xmax = 0) AS inserted`, ...params);
      for (const o of out) { ids.push(o.id); if (o.inserted) created++; else updated++; }
    }
    if (tagId && ids.length && await get('SELECT 1 FROM tags WHERE id = ?', tagId)) {
      for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        await run(`INSERT INTO contact_tags (contact_id, tag_id) SELECT id, ? FROM contacts WHERE id IN (${placeholders(chunk.length)}) ON CONFLICT DO NOTHING`, tagId, ...chunk);
      }
    }
    return { created, updated, orgs: orgNames.length };
  });
  await audit(req, 'contacts.imported', 'contact', null, { ...result, invalid, file: req.file.originalname.slice(0, 100) });
  flash(res, 'success', `Import terminé : ${num(result.created)} contact(s) créé(s), ${num(result.updated)} complété(s)${invalid ? `, ${num(invalid)} ligne(s) sans e-mail valide ignorée(s)` : ''}.`);
  res.redirect('/contacts');
});

r.get('/:id', requirePerm('contacts:read'), async (req, res) => {
  const c = await loadContact(req.params.id);
  const org = c.organisation_id ? await get<{ id: number; name: string }>('SELECT id, name FROM organisations WHERE id = ?', c.organisation_id) : undefined;
  const tags = await all<{ label: string; color: string }>('SELECT t.label, t.color FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = ? ORDER BY t.label', c.id);
  const sup = c.email ? await get<{ reason: string; created_at: string; detail: string | null }>('SELECT * FROM suppressions WHERE email = ?', c.email) : undefined;
  const history = c.email ? await all<{ mailing_id: number; title: string; mstatus: string; status: string; sent_at: string | null; opened_at: string | null; clicked_at: string | null; unsubscribed_at: string | null }>(
    `SELECT r.mailing_id, m.title, m.status AS mstatus, r.status, r.sent_at, r.opened_at, r.clicked_at, r.unsubscribed_at
       FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id WHERE r.email = ? ORDER BY r.id DESC LIMIT 50`, c.email) : [];
  const reasons: Record<string, string> = { unsubscribe: 'Désinscrit(e)', bounce: 'Adresse invalide', complaint: 'Plainte pour spam', manual: 'Exclu(e) manuellement' };
  res.send(appPage(req, res, contactName(c), html`
    ${pageHeader(contactName(c), { crumbs: [['Contacts', '/contacts']], subtitle: html`${c.job_title ?? ''}${c.job_title && org ? ' · ' : ''}${org ? html`<a href="/organisations/${org.id}">${org.name}</a>` : ''}`,
      actions: can(req.user, 'contacts:write') ? html`${btn('Modifier', `/contacts/${c.id}/modifier`, { icon: 'edit' })}${postBtn(req, `/contacts/${c.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer définitivement ce contact ? (Son adresse reste dans la liste d’exclusion si elle y figure.)' })}` : '' })}
    <div class="grid-2-1">
      <div class="stack">
        ${card('Historique des e-mailings', history.length ? html`<table class="table"><thead><tr><th>Campagne</th><th>Envoi</th><th>Réactions</th></tr></thead><tbody>
          ${history.map((h) => html`<tr><td><a href="/emailings/${h.mailing_id}">${h.title}</a> <span class="small">${statusBadge(STATUS, h.mstatus)}</span></td><td>${statusBadge(RECIPIENT_STATUS, h.status)} <span class="muted small">${h.sent_at ? fmtDateTime(h.sent_at) : ''}</span></td>
            <td class="small">${h.opened_at ? badge('Ouvert', 'blue') : ''} ${h.clicked_at ? badge('Cliqué', 'green') : ''} ${h.unsubscribed_at ? badge('Désinscrit', 'red') : ''}</td></tr>`)}
        </tbody></table>` : empty('Aucun envoi', 'Ce contact n’a encore reçu aucune campagne.'), { flush: true })}
      </div>
      <div class="stack">
        ${card('E-mailings', html`
          ${!c.email ? html`<p class="muted">Pas d’adresse e-mail : ce contact ne peut pas être ciblé.</p>`
            : sup ? html`<p>${badge(reasons[sup.reason] ?? sup.reason, 'red')} depuis le ${fmtDateTime(sup.created_at)}</p><p class="muted small">${sup.detail ?? ''}</p><p class="small">Cette adresse ne recevra plus aucune campagne (hors communications statutaires). <a href="/exclusions?q=${encodeURIComponent(c.email)}">Liste d’exclusion</a></p>`
            : c.newsletter ? html`<p>${badge('Consentement donné', 'green')}</p><p class="muted small">Le ${fmtDateTime(c.consent_at)} · ${CONSENT_SOURCES[c.consent_source ?? ''] ?? '—'}</p>`
            : html`<p>${badge('Pas de consentement', 'amber')}</p><p class="muted small">Ce contact n’est ciblé que si vous désactivez le filtre « consentement » (relation existante, communication statutaire…).</p>`}`)}
        ${card('Coordonnées', html`<dl class="kv small">
          <dt>E-mail</dt><dd>${c.email ? html`<a href="mailto:${c.email}">${c.email}</a>` : '—'}</dd>
          <dt>Civilité</dt><dd>${c.civility ?? '—'}</dd>
          <dt>Téléphone</dt><dd>${c.phone ?? '—'}${c.mobile ? html`<br>${c.mobile}` : ''}</dd>
          <dt>Adresse</dt><dd>${c.address ?? ''} ${c.postal_code ?? ''} ${c.city ?? ''} ${COUNTRIES[c.country] ?? c.country}</dd>
          <dt>Langue</dt><dd>${LANGS[c.lang] ?? c.lang}</dd>
          <dt>Catégories</dt><dd>${tags.length ? tags.map((t) => colorDot(t.color, t.label)) : '—'}</dd>
          <dt>Créé le</dt><dd>${fmtDateTime(c.created_at)}</dd></dl>
          ${c.note ? html`<div class="note"><strong class="small">Note</strong><p class="small">${c.note}</p></div>` : ''}`)}
      </div>
    </div>`));
});

r.get('/:id/modifier', requirePerm('contacts:write'), async (req, res) => {
  const c = await loadContact(req.params.id);
  const tagIds = (await all<{ tag_id: number }>('SELECT tag_id FROM contact_tags WHERE contact_id = ?', c.id)).map((t) => t.tag_id);
  res.send(await contactForm(req, res, { ...c, tag_ids: tagIds }));
});

r.post('/:id/modifier', requirePerm('contacts:write'), async (req, res) => {
  const existing = await loadContact(req.params.id);
  const f = new Form(req.body);
  const c = parseContact(f);
  if (c.email && await get('SELECT 1 FROM contacts WHERE email = ? AND id <> ?', c.email, existing.id)) f.error('email', 'Un autre contact utilise déjà cette adresse e-mail.');
  if (!f.ok) return void res.status(400).send(await contactForm(req, res, { ...c, id: existing.id }, f.errors));
  const consentChanged = c.newsletter !== existing.newsletter;
  await tx(async () => {
    await run(
      `UPDATE contacts SET civility = ?, first_name = ?, last_name = ?, email = ?, organisation_id = ?, job_title = ?, phone = ?, mobile = ?, lang = ?, address = ?, postal_code = ?, city = ?, country = ?,
         newsletter = ?, consent_at = CASE WHEN ? THEN (CASE WHEN ? THEN now() ELSE NULL END) ELSE consent_at END,
         consent_source = CASE WHEN ? THEN (CASE WHEN ? THEN ? ELSE NULL END) ELSE consent_source END, note = ? WHERE id = ?`,
      c.civility, c.first_name, c.last_name, c.email, c.organisation_id, c.job_title, c.phone, c.mobile, c.lang, c.address, c.postal_code, c.city, c.country,
      c.newsletter, consentChanged, c.newsletter, consentChanged, c.newsletter, c.consent_source, c.note, existing.id);
    await saveTags(existing.id, c.tag_ids);
  });
  await audit(req, consentChanged ? (c.newsletter ? 'contact.consent_given' : 'contact.consent_withdrawn') : 'contact.updated', 'contact', existing.id);
  flash(res, 'success', 'Contact enregistré.');
  res.redirect(`/contacts/${existing.id}`);
});

r.post('/:id/supprimer', requirePerm('contacts:write'), async (req, res) => {
  const c = await loadContact(req.params.id);
  await run('DELETE FROM contacts WHERE id = ?', c.id);
  await audit(req, 'contact.deleted', 'contact', c.id, { email: c.email });
  flash(res, 'success', 'Contact supprimé.');
  res.redirect('/contacts');
});

export { KINDS };
export default r;
