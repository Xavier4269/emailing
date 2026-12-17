import { randomUUID } from 'node:crypto';
import { all, get, run, scalar, tx } from '../db/index.ts';
import { NotFoundError, UserError } from '../lib/auth.ts';
import { extractLinks } from '../lib/render.ts';
import { sanitizeEmailHtml } from '../lib/sanitize.ts';
import { deleteFiles, getFile, putFile } from '../lib/storage.ts';
import type { Tone } from '../views/ui.ts';

export type MailingStatus = 'draft' | 'validated' | 'scheduled' | 'sending' | 'paused' | 'sent' | 'cancelled';

export interface Mailing {
  id: number;
  title: string;
  subject: string;
  preheader: string;
  sender_profile_id: number | null;
  from_name: string | null;
  from_email: string | null;
  reply_to: string | null;
  errors_to: string | null;
  body_html: string;
  bg_color: string;
  status: MailingStatus;
  statutory: boolean;
  track_opens: boolean;
  track_clicks: boolean;
  scheduled_at: string | null;
  last_error: string | null;
  validated_at: string | null;
  validated_by: number | null;
  started_at: string | null;
  finished_at: string | null;
  cloned_from: number | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface Stats {
  total: number; pending: number; sending: number; sent: number; errors: number; skipped: number;
  opened: number; clicked: number; unsubscribed: number; bounced: number;
}

export const STATUS: Record<MailingStatus, [string, Tone]> = {
  draft: ['Brouillon', 'gray'],
  validated: ['Validée', 'blue'],
  scheduled: ['Programmée', 'violet'],
  sending: ['Envoi en cours', 'amber'],
  paused: ['En pause', 'amber'],
  sent: ['Envoyée', 'green'],
  cancelled: ['Annulée', 'red'],
};

export const RECIPIENT_STATUS: Record<string, [string, Tone]> = {
  pending: ['À envoyer', 'gray'],
  sending: ['En cours', 'amber'],
  sent: ['Envoyé', 'green'],
  error: ['Erreur', 'red'],
  skipped: ['Exclu', 'violet'],
};

export const SOURCES: Record<string, string> = {
  contact: 'Contacts',
  organisation: 'Organisations',
  user: 'Utilisateurs',
  csv: 'Fichier CSV',
  manual: 'Saisie manuelle',
};

export async function loadMailing(id: unknown): Promise<Mailing> {
  const n = Number(id);
  const m = Number.isInteger(n) && n > 0 ? await get<Mailing>('SELECT * FROM mailings WHERE id = ?', n) : undefined;
  if (!m) throw new NotFoundError('Campagne');
  return m;
}

const EMPTY: Stats = { total: 0, pending: 0, sending: 0, sent: 0, errors: 0, skipped: 0, opened: 0, clicked: 0, unsubscribed: 0, bounced: 0 };

export async function statsFor(id: number): Promise<Stats> {
  return (await get<Stats>('SELECT * FROM mailing_stats WHERE mailing_id = ?', id)) ?? { ...EMPTY };
}

export async function statsMap(ids: number[]): Promise<Map<number, Stats>> {
  if (!ids.length) return new Map();
  const rows = await all<Stats & { mailing_id: number }>(`SELECT * FROM mailing_stats WHERE mailing_id IN (${ids.map(() => '?').join(',')})`, ...ids);
  return new Map(rows.map((r) => [r.mailing_id, r]));
}

export const isEditable = (m: Mailing): boolean => m.status === 'draft';
/** Les destinataires peuvent être ajoutés tant que l'envoi n'est pas terminé (comme dans Dolibarr). */
export const recipientsEditable = (m: Mailing): boolean => ['draft', 'validated', 'scheduled', 'paused'].includes(m.status);

// ---------------------------------------------------------------------------
// Validation : contrôle complet, contenu nettoyé et figé, liens suivis enregistrés
// ---------------------------------------------------------------------------
export async function validateMailing(m: Mailing, userId: number): Promise<void> {
  if (m.status !== 'draft') throw new UserError('Seul un brouillon peut être validé.');
  const problems = await checklist(m);
  if (problems.length) throw new UserError(`Validation impossible : ${problems.join(' ')}`);
  const sender = await get<{ from_name: string; from_email: string; reply_to: string | null; errors_to: string | null }>(
    'SELECT * FROM sender_profiles WHERE id = ? AND active', m.sender_profile_id);
  const body = sanitizeEmailHtml(m.body_html);
  await tx(async () => {
    await run('UPDATE mailings SET body_html = ?, from_name = ?, from_email = ?, reply_to = ?, errors_to = ? WHERE id = ?',
      body, sender!.from_name, sender!.from_email, sender!.reply_to, sender!.errors_to, m.id);
    await run('DELETE FROM mailing_links WHERE mailing_id = ?', m.id);
    let pos = 0;
    for (const url of extractLinks(body)) await run('INSERT INTO mailing_links (mailing_id, url, position) VALUES (?, ?, ?)', m.id, url, pos++);
    await run("UPDATE mailings SET status = 'validated', validated_at = now(), validated_by = ?, last_error = NULL WHERE id = ?", userId, m.id);
  });
}

/** Points bloquants avant validation (liste vide = prêt). */
export async function checklist(m: Mailing): Promise<string[]> {
  const out: string[] = [];
  if (!m.subject.trim()) out.push('L’objet est vide.');
  if (!sanitizeEmailHtml(m.body_html).replace(/<[^>]+>/g, '').trim() && !/<img\b/i.test(m.body_html)) out.push('Le message est vide.');
  const sender = m.sender_profile_id ? await get('SELECT 1 FROM sender_profiles WHERE id = ? AND active', m.sender_profile_id) : null;
  if (!sender) out.push('Choisissez un expéditeur autorisé.');
  if (!(await scalar("SELECT COUNT(*) FROM mailing_recipients WHERE mailing_id = ? AND status = 'pending'", m.id))) out.push('Ajoutez au moins un destinataire.');
  const size = await scalar('SELECT COALESCE(SUM(size), 0) FROM mailing_attachments WHERE mailing_id = ?', m.id);
  if (size > 10 * 1024 * 1024) out.push('Les pièces jointes dépassent 10 Mo au total.');
  return out;
}

export async function backToDraft(m: Mailing): Promise<void> {
  if (!['validated', 'scheduled'].includes(m.status)) throw new UserError('Seule une campagne validée ou programmée, pas encore envoyée, peut revenir en brouillon.');
  if (await scalar("SELECT COUNT(*) FROM mailing_recipients WHERE mailing_id = ? AND status <> 'pending'", m.id)) {
    throw new UserError('Des e-mails ont déjà été envoyés : dupliquez plutôt la campagne.');
  }
  await tx(async () => {
    if (m.status === 'scheduled') await run("UPDATE mailings SET status = 'validated', scheduled_at = NULL WHERE id = ?", m.id);
    await run("UPDATE mailings SET status = 'draft', validated_at = NULL, validated_by = NULL WHERE id = ?", m.id);
  });
}

export async function schedule(m: Mailing, at: string): Promise<void> {
  if (m.status !== 'validated') throw new UserError('Validez la campagne avant de programmer son envoi.');
  if (at < new Date(Date.now() + 60_000).toISOString()) throw new UserError('Choisissez une date dans le futur.');
  if (at > new Date(Date.now() + 366 * 86_400_000).toISOString()) throw new UserError('Date trop éloignée (un an maximum).');
  await run("UPDATE mailings SET status = 'scheduled', scheduled_at = ? WHERE id = ?", at, m.id);
}

export async function unschedule(m: Mailing): Promise<void> {
  if (m.status !== 'scheduled') return;
  await run("UPDATE mailings SET status = 'validated', scheduled_at = NULL WHERE id = ?", m.id);
}

/** Démarre (ou reprend) l'envoi. */
export async function startSending(m: Mailing): Promise<void> {
  if (!['validated', 'scheduled', 'paused'].includes(m.status)) throw new UserError('Cette campagne ne peut pas être envoyée dans son état actuel.');
  await run("UPDATE mailings SET status = 'sending', started_at = COALESCE(started_at, now()), last_error = NULL WHERE id = ?", m.id);
}

export async function pause(m: Mailing, reason?: string): Promise<void> {
  if (m.status !== 'sending') return;
  await run("UPDATE mailings SET status = 'paused', last_error = ? WHERE id = ? AND status = 'sending'", reason ?? null, m.id);
}

/** Remet en file les destinataires en erreur temporaire (hors adresses définitivement invalides). */
export async function retryErrors(m: Mailing): Promise<number> {
  if (!['sent', 'paused'].includes(m.status)) throw new UserError('Relance possible sur une campagne envoyée ou en pause.');
  return await tx(async () => {
    const { changes } = await run("UPDATE mailing_recipients SET status = 'pending', attempts = 0, error = NULL WHERE mailing_id = ? AND status = 'error' AND bounced_at IS NULL", m.id);
    if (changes) await run("UPDATE mailings SET status = 'sending', last_error = NULL, finished_at = NULL WHERE id = ?", m.id);
    return changes;
  });
}

export async function cancel(m: Mailing): Promise<void> {
  if (!['validated', 'scheduled', 'paused'].includes(m.status)) throw new UserError('Cette campagne ne peut pas être annulée.');
  await run("UPDATE mailings SET status = 'cancelled', finished_at = now() WHERE id = ?", m.id);
}

export async function deleteMailing(m: Mailing): Promise<void> {
  if (m.status === 'sending') throw new UserError('Mettez la campagne en pause avant de la supprimer.');
  const files = await all<{ stored_name: string }>('SELECT stored_name FROM mailing_attachments WHERE mailing_id = ?', m.id);
  await run('DELETE FROM mailings WHERE id = ?', m.id);
  await deleteFiles('attachments', files.map((f) => f.stored_name)).catch((e) => console.error('Suppression des pièces jointes', e));
}

/** Duplique le contenu et, au choix, les destinataires et les pièces jointes. */
export async function cloneMailing(m: Mailing, userId: number, opts: { recipients: boolean; attachments: boolean }): Promise<number> {
  const files = opts.attachments ? await all<{ original_name: string; stored_name: string; mime: string; size: number; sha256: string }>('SELECT * FROM mailing_attachments WHERE mailing_id = ?', m.id) : [];
  const copies: { name: string; f: (typeof files)[number] }[] = [];
  for (const f of files) {
    const data = await getFile('attachments', f.stored_name);
    if (!data) continue;
    const name = randomUUID();
    await putFile('attachments', name, data, f.mime);
    copies.push({ name, f });
  }
  return await tx(async () => {
    const id = (await run(
      `INSERT INTO mailings (title, subject, preheader, sender_profile_id, body_html, bg_color, statutory, track_opens, track_clicks, cloned_from, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `Copie de ${m.title}`.slice(0, 150), m.subject, m.preheader, m.sender_profile_id, m.body_html, m.bg_color, m.statutory, m.track_opens, m.track_clicks, m.id, userId,
    )).id;
    if (opts.recipients) {
      await run(
        `INSERT INTO mailing_recipients (mailing_id, email, first_name, last_name, organisation, other1, other2, other3, other4, source, contact_id, organisation_id, user_id)
         SELECT ?, r.email, r.first_name, r.last_name, r.organisation, r.other1, r.other2, r.other3, r.other4, r.source, r.contact_id, r.organisation_id, r.user_id
           FROM mailing_recipients r WHERE r.mailing_id = ? AND (? OR NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email = r.email))
          ORDER BY r.id ON CONFLICT (mailing_id, email) DO NOTHING`, id, m.id, m.statutory);
    }
    for (const { name, f } of copies) {
      await run('INSERT INTO mailing_attachments (mailing_id, original_name, stored_name, mime, size, sha256, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, f.original_name, name, f.mime, f.size, f.sha256, userId);
    }
    return id;
  });
}
