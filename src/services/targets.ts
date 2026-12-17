import { all, placeholders, run, scalar, tx, type Param } from '../db/index.ts';
import { parseCsv } from '../lib/csv.ts';
import { normEmail } from '../lib/validate.ts';

/**
 * Sélecteurs de destinataires (équivalent des « modules de ciblage » de Dolibarr).
 * Plusieurs sources se cumulent dans une même campagne ; les doublons d'adresse sont écartés
 * automatiquement (contrainte unique) et les adresses de la liste d'exclusion ne sont pas ajoutées
 * (sauf communication statutaire).
 */
export interface AddResult {
  matched: number;
  added: number;
  duplicates: number;
  suppressed: number;
  invalid: number;
}

export const KINDS: Record<string, [string, string]> = {
  customer: ['Clients', 'is_customer'],
  prospect: ['Prospects', 'is_prospect'],
  supplier: ['Fournisseurs', 'is_supplier'],
  partner: ['Partenaires', 'is_partner'],
};

export interface ContactFilters {
  tags: number[];
  kinds: string[];
  consent: boolean;
  country: string;
  lang: string;
  q: string;
}

export function contactWhere(f: ContactFilters, alias = 'c'): { where: string[]; params: Param[] } {
  const where: string[] = [];
  const params: Param[] = [];
  if (f.tags.length) {
    where.push(`EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = ${alias}.id AND ct.tag_id IN (${placeholders(f.tags.length)}))`);
    params.push(...f.tags);
  }
  const kinds = f.kinds.filter((k) => k in KINDS);
  if (kinds.length) where.push(`(${kinds.map((k) => `o.${KINDS[k][1]}`).join(' OR ')})`);
  if (f.consent) where.push(`${alias}.newsletter`);
  if (f.country) { where.push(`${alias}.country = ?`); params.push(f.country); }
  if (f.lang) { where.push(`${alias}.lang = ?`); params.push(f.lang); }
  if (f.q) {
    where.push(`(${alias}.email ILIKE ? OR ${alias}.last_name ILIKE ? OR ${alias}.first_name ILIKE ? OR o.name ILIKE ?)`);
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    params.push(like, like, like, like);
  }
  return { where, params };
}

async function insertAndCount(mailingId: number, includeSuppressed: boolean, selectSql: string, params: Param[], emailExpr: string): Promise<AddResult> {
  return await tx(async () => {
    const matched = await scalar(`SELECT COUNT(DISTINCT ${emailExpr}) FROM (${selectSql}) x`, ...params);
    const suppressed = includeSuppressed ? 0 : await scalar(`SELECT COUNT(DISTINCT x.email) FROM (${selectSql}) x JOIN suppressions s ON s.email = x.email`, ...params);
    const { changes } = await run(
      `INSERT INTO mailing_recipients (mailing_id, email, first_name, last_name, organisation, other1, other2, other3, other4, source, contact_id, organisation_id, user_id)
       SELECT DISTINCT ON (x.email) ?, x.email, x.first_name, x.last_name, x.organisation, x.other1, x.other2, x.other3, x.other4, x.source, x.contact_id, x.organisation_id, x.user_id
         FROM (${selectSql}) x
        WHERE ? OR NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email = x.email)
        ORDER BY x.email
       ON CONFLICT (mailing_id, email) DO NOTHING`, mailingId, ...params, includeSuppressed);
    return { matched, added: changes, duplicates: Math.max(0, matched - suppressed - changes), suppressed, invalid: 0 };
  });
}

export async function addContacts(mailingId: number, f: ContactFilters, includeSuppressed: boolean): Promise<AddResult> {
  const { where, params } = contactWhere(f);
  const sql = `SELECT c.email, c.first_name, c.last_name, o.name AS organisation, c.civility AS other1, c.job_title AS other2, c.city AS other3, c.country AS other4,
                      'contact' AS source, c.id AS contact_id, c.organisation_id, NULL::bigint AS user_id
                 FROM contacts c LEFT JOIN organisations o ON o.id = c.organisation_id
                WHERE c.email IS NOT NULL ${where.length ? `AND ${where.join(' AND ')}` : ''}`;
  return insertAndCount(mailingId, includeSuppressed, sql, params, 'x.email');
}

export async function countContacts(f: ContactFilters): Promise<number> {
  const { where, params } = contactWhere(f);
  return await scalar(`SELECT COUNT(*) FROM contacts c LEFT JOIN organisations o ON o.id = c.organisation_id WHERE c.email IS NOT NULL ${where.length ? `AND ${where.join(' AND ')}` : ''}`, ...params);
}

export interface OrgFilters { tags: number[]; kinds: string[]; consent: boolean; country: string }

export async function addOrganisations(mailingId: number, f: OrgFilters, includeSuppressed: boolean): Promise<AddResult> {
  const where: string[] = ['o.email IS NOT NULL'];
  const params: Param[] = [];
  if (f.tags.length) {
    where.push(`EXISTS (SELECT 1 FROM organisation_tags ot WHERE ot.organisation_id = o.id AND ot.tag_id IN (${placeholders(f.tags.length)}))`);
    params.push(...f.tags);
  }
  const kinds = f.kinds.filter((k) => k in KINDS);
  if (kinds.length) where.push(`(${kinds.map((k) => `o.${KINDS[k][1]}`).join(' OR ')})`);
  if (f.consent) where.push('o.newsletter');
  if (f.country) { where.push('o.country = ?'); params.push(f.country); }
  const sql = `SELECT o.email, NULL::text AS first_name, o.name AS last_name, o.name AS organisation, NULL::text AS other1, NULL::text AS other2, o.city AS other3, o.country AS other4,
                      'organisation' AS source, NULL::bigint AS contact_id, o.id AS organisation_id, NULL::bigint AS user_id
                 FROM organisations o WHERE ${where.join(' AND ')}`;
  return insertAndCount(mailingId, includeSuppressed, sql, params, 'x.email');
}

export async function addUsers(mailingId: number, roles: string[], includeSuppressed: boolean): Promise<AddResult> {
  const valid = roles.filter((r) => ['admin', 'responsable', 'redacteur', 'lecteur'].includes(r));
  const sql = `SELECT u.email, split_part(u.name, ' ', 1) AS first_name, NULLIF(substr(u.name, length(split_part(u.name, ' ', 1)) + 2), '') AS last_name,
                      NULL::text AS organisation, NULL::text AS other1, NULL::text AS other2, NULL::text AS other3, NULL::text AS other4,
                      'user' AS source, NULL::bigint AS contact_id, NULL::bigint AS organisation_id, u.id AS user_id
                 FROM users u WHERE u.active ${valid.length ? `AND u.role IN (${placeholders(valid.length)})` : ''}`;
  return insertAndCount(mailingId, includeSuppressed, sql, valid, 'x.email');
}

// ---------------------------------------------------------------------------
// Listes libres : fichier CSV ou saisie manuelle
//   Format (identique à Dolibarr) : email;nom;prénom;organisation;autre1;autre2;autre3;autre4
//   Une ligne d'en-tête est détectée et ignorée automatiquement.
// ---------------------------------------------------------------------------
export interface FreeRow { email: string; last_name: string | null; first_name: string | null; organisation: string | null; other: (string | null)[] }

export function parseFreeList(text: string): { rows: FreeRow[]; invalid: number } {
  const lines = parseCsv(text.slice(0, 5_000_000));
  const rows: FreeRow[] = [];
  let invalid = 0;
  const clean = (v: string | undefined) => (v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) || null;
  lines.forEach((cols, i) => {
    const email = normEmail(cols[0]);
    if (!email) {
      if (!(i === 0 && /mail/i.test(cols[0] ?? ''))) invalid++;
      return;
    }
    rows.push({ email, last_name: clean(cols[1]), first_name: clean(cols[2]), organisation: clean(cols[3]), other: [4, 5, 6, 7].map((k) => clean(cols[k])) });
  });
  return { rows: rows.slice(0, 100_000), invalid };
}

export async function addFreeRows(mailingId: number, rows: FreeRow[], source: 'csv' | 'manual', includeSuppressed: boolean, invalid = 0): Promise<AddResult> {
  const seen = new Set<string>();
  const unique = rows.filter((r) => (seen.has(r.email) ? false : (seen.add(r.email), true)));
  const suppressedSet = new Set<string>();
  if (!includeSuppressed) {
    for (let i = 0; i < unique.length; i += 1000) {
      const chunk = unique.slice(i, i + 1000).map((r) => r.email);
      for (const s of await all<{ email: string }>(`SELECT email FROM suppressions WHERE email IN (${placeholders(chunk.length)})`, ...chunk)) suppressedSet.add(s.email);
    }
  }
  const toInsert = unique.filter((r) => !suppressedSet.has(r.email));
  let added = 0;
  await tx(async () => {
    for (let i = 0; i < toInsert.length; i += 500) {
      const chunk = toInsert.slice(i, i + 500);
      const values = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params = chunk.flatMap((r) => [mailingId, r.email, r.first_name, r.last_name, r.organisation, r.other[0], r.other[1], r.other[2], r.other[3], source]);
      added += (await run(
        `INSERT INTO mailing_recipients (mailing_id, email, first_name, last_name, organisation, other1, other2, other3, other4, source)
         VALUES ${values} ON CONFLICT (mailing_id, email) DO NOTHING`, ...params)).changes;
    }
  });
  return { matched: rows.length, added, duplicates: rows.length - suppressedSet.size - added, suppressed: suppressedSet.size, invalid };
}

export function describe(r: AddResult): string {
  const parts = [`${r.added} destinataire(s) ajouté(s)`];
  if (r.duplicates) parts.push(`${r.duplicates} doublon(s) écarté(s)`);
  if (r.suppressed) parts.push(`${r.suppressed} adresse(s) exclue(s) (désinscrites ou en erreur)`);
  if (r.invalid) parts.push(`${r.invalid} ligne(s) invalide(s) ignorée(s)`);
  return `${parts.join(', ')}.`;
}
