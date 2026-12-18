import { all, get, run, scalar, settingInt } from '../db/index.ts';
import { audit } from '../lib/auth.ts';
import { classifyError, canSend, domainOf, processOutbox, sendMessage } from '../lib/mailer.ts';
import { buildMessage, type RecipientData } from '../lib/render.ts';
import { randomToken, sha256 } from '../lib/security.ts';
import { getFile } from '../lib/storage.ts';
import type { Mailing } from './mailings.ts';

/**
 * Moteur d'envoi des campagnes.
 *  - Réservation des destinataires par lots (claim_recipients : SKIP LOCKED + quotas horaire/journalier)
 *  - Un destinataire n'est jamais pris par deux envois simultanés ; un envoi interrompu est repris (3 essais)
 *  - Erreur de serveur (connexion, authentification) : la campagne passe en pause, rien n'est perdu
 *  - Adresse ajoutée entre-temps à la liste d'exclusion : destinataire « exclu » au moment de l'envoi
 * Appelé par : le bouton d'envoi (lots successifs depuis le navigateur), la tâche planifiée (/taches/envoi),
 * et le serveur local toutes les 20 secondes.
 */
export interface SendResult {
  sent: number;
  errors: number;
  skipped: number;
  remaining: number;
  quota: boolean;
  paused: string | null;
  finished: number[];
}

type Recipient = RecipientData & { attempts: number; mailing_id: number };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let busy = false;

export async function processSending(opts: { mailingId?: number; budgetMs?: number; maxEmails?: number } = {}): Promise<SendResult> {
  const result: SendResult = { sent: 0, errors: 0, skipped: 0, remaining: 0, quota: false, paused: null, finished: [] };
  if (busy) {
    result.remaining = await remaining(opts.mailingId);
    return result;
  }
  busy = true;
  const started = Date.now();
  const budget = opts.budgetMs ?? 40_000;
  const maxEmails = opts.maxEmails ?? Number.MAX_SAFE_INTEGER;
  try {
    await scalar('SELECT release_stale_recipients(10)');
    // Campagnes programmées arrivées à échéance
    const due = await all<{ id: number }>("UPDATE mailings SET status = 'sending', started_at = COALESCE(started_at, now()) WHERE status = 'scheduled' AND scheduled_at <= now() RETURNING id");
    for (const d of due) await audit(null, 'mailing.scheduled_start', 'mailing', d.id);

    const mailings = await all<Mailing>(
      `SELECT * FROM mailings WHERE status = 'sending' ${opts.mailingId ? 'AND id = ?' : ''} ORDER BY started_at, id`,
      ...(opts.mailingId ? [opts.mailingId] : []),
    );
    const delay = settingInt('delay_ms', 0, 10_000);
    const hourly = settingInt('hourly_limit', 0, 10_000_000);
    const daily = settingInt('daily_limit', 0, 10_000_000);

    for (const m of mailings) {
      if (!canSend()) {
        await pauseWith(m.id, 'Aucun serveur SMTP configuré : renseignez SMTP_HOST, puis reprenez l’envoi.');
        result.paused = 'Aucun serveur SMTP configuré.';
        break;
      }
      let ctx: SendContext;
      try {
        ctx = await sendContext(m);
      } catch (err) {
        await pauseWith(m.id, (err as Error).message);
        result.paused = (err as Error).message;
        continue;
      }
      let stop = false;
      while (!stop && Date.now() - started < budget - 4_000 && result.sent + result.errors < maxEmails) {
        const size = Math.max(1, Math.min(25, maxEmails - result.sent - result.errors));
        const batch = await all<Recipient>('SELECT * FROM claim_recipients(?, ?, ?, ?)', m.id, size, hourly, daily);
        if (!batch.length) {
          if (await scalar("SELECT COUNT(*) FROM mailing_recipients WHERE mailing_id = ? AND status = 'pending'", m.id)) result.quota = true;
          break;
        }
        const suppressed = m.statutory ? new Set<string>() : new Set((await all<{ email: string }>(
          `SELECT email FROM suppressions WHERE email IN (${batch.map(() => '?').join(',')})`, ...batch.map((r) => r.email))).map((s) => s.email));

        for (let i = 0; i < batch.length; i++) {
          const r = batch[i];
          if (suppressed.has(r.email)) {
            await run("UPDATE mailing_recipients SET status = 'skipped', error = 'Adresse dans la liste d’exclusion', locked_at = NULL WHERE id = ?", r.id);
            result.skipped++;
            continue;
          }
          const outcome = await sendOne(m, r, ctx);
          if (outcome === 'sent') result.sent++;
          else if (outcome === 'error') result.errors++;
          else {
            // Erreur de serveur : on rend les destinataires non traités du lot et on met en pause
            const rest = batch.slice(i).map((x) => x.id);
            await run(`UPDATE mailing_recipients SET status = 'pending', attempts = GREATEST(attempts - 1, 0), locked_at = NULL WHERE status = 'sending' AND id IN (${rest.map(() => '?').join(',')})`, ...rest);
            await pauseWith(m.id, outcome.fatal);
            await audit(null, 'mailing.paused_on_error', 'mailing', m.id, { error: outcome.fatal });
            result.paused = outcome.fatal;
            stop = true;
            break;
          }
          if (delay) await sleep(delay);
        }
      }
      if (await finishIfDone(m.id)) result.finished.push(m.id);
      if (result.paused || result.quota || Date.now() - started >= budget - 4_000) break;
    }
    await processOutbox();
  } finally {
    busy = false;
  }
  result.remaining = await remaining(opts.mailingId);
  return result;
}

async function remaining(mailingId?: number): Promise<number> {
  return await scalar(
    `SELECT COUNT(*) FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id WHERE r.status IN ('pending','sending') AND m.status = 'sending' ${mailingId ? 'AND m.id = ?' : ''}`,
    ...(mailingId ? [mailingId] : []),
  );
}

async function pauseWith(id: number, reason: string): Promise<void> {
  await run("UPDATE mailings SET status = 'paused', last_error = ? WHERE id = ? AND status = 'sending'", reason.slice(0, 500), id);
}

async function finishIfDone(id: number): Promise<boolean> {
  const { changes } = await run(
    `UPDATE mailings SET status = 'sent', finished_at = now() WHERE id = ? AND status = 'sending'
       AND NOT EXISTS (SELECT 1 FROM mailing_recipients WHERE mailing_id = ? AND status IN ('pending','sending'))`, id, id);
  if (changes) await audit(null, 'mailing.finished', 'mailing', id, await get('SELECT sent, errors, skipped FROM mailing_stats WHERE mailing_id = ?', id));
  return changes > 0;
}

interface SendContext {
  links: Map<string, number>;
  signature: string;
  attachments: { filename: string; content: Buffer; contentType: string }[];
}

async function sendContext(m: Mailing): Promise<SendContext> {
  const links = new Map((await all<{ id: number; url: string }>('SELECT id, url FROM mailing_links WHERE mailing_id = ?', m.id)).map((l) => [l.url, l.id]));
  const author = m.created_by ? await get<{ signature_html: string }>('SELECT signature_html FROM users WHERE id = ?', m.created_by) : undefined;
  const files = await all<{ original_name: string; stored_name: string; mime: string }>('SELECT original_name, stored_name, mime FROM mailing_attachments WHERE mailing_id = ? ORDER BY id', m.id);
  const attachments = [];
  for (const f of files) {
    const content = await getFile('attachments', f.stored_name);
    if (!content) throw new Error(`Pièce jointe introuvable dans le stockage : ${f.original_name}`);
    attachments.push({ filename: f.original_name, content, contentType: f.mime });
  }
  return { links, signature: author?.signature_html ?? '', attachments };
}

async function sendOne(m: Mailing, r: Recipient, ctx: SendContext): Promise<'sent' | 'error' | { fatal: string }> {
  const token = randomToken(18);
  const messageId = `<m${m.id}.r${r.id}.${randomToken(6)}@${domainOf(m.from_email!)}>`;
  await run('UPDATE mailing_recipients SET token_hash = ?, message_id = ? WHERE id = ?', sha256(token), messageId, r.id);
  const msg = buildMessage(m, r, { token, links: ctx.links, signatureHtml: ctx.signature });
  try {
    await sendMessage({
      from: { name: m.from_name || m.from_email!, address: m.from_email! },
      to: r.email,
      replyTo: m.reply_to,
      envelopeFrom: m.errors_to,
      subject: msg.subject,
      html: msg.html,
      text: msg.text,
      headers: msg.headers,
      messageId,
      attachments: ctx.attachments,
    });
    await run("UPDATE mailing_recipients SET status = 'sent', sent_at = now(), error = NULL, locked_at = NULL WHERE id = ?", r.id);
    return 'sent';
  } catch (err) {
    const c = classifyError(err);
    if (c.kind === 'fatal') return { fatal: c.message };
    if (c.kind === 'permanent') {
      await run(`UPDATE mailing_recipients SET status = 'error', error = ?, locked_at = NULL ${c.bounce ? ', bounced_at = now()' : ''} WHERE id = ?`, c.message, r.id);
      if (c.bounce) {
        await run("INSERT INTO suppressions (email, reason, mailing_id, detail) VALUES (?, 'bounce', ?, ?) ON CONFLICT (email) DO NOTHING", r.email, m.id, c.message.slice(0, 300));
        await run("INSERT INTO mailing_events (mailing_id, recipient_id, type) VALUES (?, ?, 'bounce')", m.id, r.id);
      }
    } else {
      await run(
        "UPDATE mailing_recipients SET status = CASE WHEN attempts >= 3 THEN 'error' ELSE 'pending' END, error = ?, locked_at = NULL WHERE id = ?",
        c.message, r.id);
    }
    return 'error';
  }
}
