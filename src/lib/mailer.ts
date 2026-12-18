import { writeFileSync } from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { config, fileTransportAllowed, smtpEnabled } from '../config.ts';
import { all, run, setting } from '../db/index.ts';
import { randomToken } from './security.ts';

/**
 * Transport des e-mails.
 *  - SMTP (votre serveur ou un service externe : Brevo, Mailjet, Amazon SES, OVH…), en pool de connexions,
 *    avec signature DKIM facultative.
 *  - En développement sans SMTP : chaque message est écrit en fichier .eml dans data/outbox (rien n'est envoyé).
 */
export interface OutMessage {
  from: { name: string; address: string };
  to: string;
  replyTo?: string | null;
  /** Adresse de retour des erreurs (enveloppe / Return-Path). */
  envelopeFrom?: string | null;
  subject: string;
  html?: string;
  text: string;
  headers?: Record<string, string>;
  messageId?: string;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
}

type Transporter = ReturnType<typeof nodemailer.createTransport>;
let smtp: Transporter | null = null;
let files: Transporter | null = null;

function transport(): Transporter | null {
  if (smtpEnabled()) {
    smtp ??= nodemailer.createTransport({
      pool: true,
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      requireTLS: !config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
      maxConnections: config.smtp.maxConnections,
      maxMessages: 200,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      disableFileAccess: true,
      disableUrlAccess: true,
      ...(config.dkim ? { dkim: config.dkim } : {}),
    });
    return smtp;
  }
  if (fileTransportAllowed()) {
    files ??= nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    return files;
  }
  return null;
}

export const canSend = (): boolean => smtpEnabled() || fileTransportAllowed();
export const transportLabel = (): string =>
  smtpEnabled() ? `SMTP ${config.smtp.host}:${config.smtp.port}${config.dkim ? ' · DKIM' : ''}` : fileTransportAllowed() ? 'Développement : fichiers .eml (data/outbox)' : 'Aucun (SMTP non configuré)';

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim().slice(0, 250);

export function domainOf(email: string): string {
  return email.split('@')[1] || 'localhost';
}

/** Envoie un message. Lève l'erreur du transport (classée par classifyError). */
export async function sendMessage(m: OutMessage): Promise<{ messageId: string; response: string }> {
  const t = transport();
  if (!t) throw Object.assign(new Error('Aucun serveur SMTP configuré (SMTP_HOST).'), { code: 'ENOTRANSPORT' });
  const messageId = m.messageId ?? `<${randomToken(12)}@${domainOf(m.from.address)}>`;
  const info = await t.sendMail({
    from: { name: oneLine(m.from.name), address: m.from.address },
    to: m.to,
    replyTo: m.replyTo || undefined,
    subject: oneLine(m.subject),
    text: m.text,
    html: m.html,
    headers: m.headers,
    messageId,
    envelope: { from: m.envelopeFrom || m.from.address, to: m.to },
    attachments: m.attachments,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  if (!smtpEnabled()) {
    // Développement : message écrit sur le disque pour inspection
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomToken(4)}.eml`;
    writeFileSync(path.join(config.outboxDir, name), (info as { message: Buffer }).message);
  }
  return { messageId, response: String((info as { response?: string }).response ?? 'fichier .eml') };
}

/**
 * Classe une erreur d'envoi :
 *  - fatal     : serveur injoignable, authentification refusée… → la campagne est mise en pause
 *  - permanent : adresse refusée définitivement (5xx) → destinataire en erreur
 *  - transient : refus temporaire (4xx) → nouvelle tentative plus tard
 */
export function classifyError(err: unknown): { kind: 'fatal' | 'permanent' | 'transient'; bounce: boolean; message: string } {
  const e = err as { code?: string; responseCode?: number; response?: string; message?: string };
  const message = String(e.response || e.message || err).replace(/\s+/g, ' ').slice(0, 500);
  const code = Number(e.responseCode) || 0;
  if (['ENOTRANSPORT', 'EAUTH', 'ENOAUTH', 'ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ETLS', 'ECONNREFUSED', 'EPROTOCOL'].includes(e.code ?? '')) {
    return { kind: 'fatal', bounce: false, message };
  }
  if (code === 421 || code === 454) return { kind: 'fatal', bounce: false, message };
  if (code >= 500 && code < 600) return { kind: 'permanent', bounce: /\b5\.1\.[0-9]\b|user unknown|no such user|does not exist|mailbox unavailable|invalid recipient/i.test(message), message };
  return { kind: 'transient', bounce: false, message };
}

// ---------------------------------------------------------------------------
// E-mails unitaires (invitations, mot de passe oublié) : file d'attente en base
// ---------------------------------------------------------------------------
export async function queueEmail(m: { to: string; subject: string; text: string; kind?: 'system' | 'security' }): Promise<void> {
  await run('INSERT INTO email_outbox (to_email, subject, body_text, kind) VALUES (?, ?, ?, ?)',
    m.to.trim().toLowerCase(), oneLine(m.subject), `${m.text}\n\n--\n${setting('org_name')}`, m.kind ?? 'system');
}

type OutRow = { id: number; to_email: string; subject: string; body_text: string; attempts: number };

let busy = false;
/** Envoie les e-mails unitaires en file. Sans transport, ils sont marqués « journalisés ». */
export async function processOutbox(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    // Envois interrompus (instance arrêtée) : remis en file après 10 minutes
    await run("UPDATE email_outbox SET status = 'queued', locked_at = NULL WHERE status = 'sending' AND locked_at < now() - interval '10 minutes'");
    // Réservation atomique : deux instances ne prennent jamais le même message
    const rows = await all<OutRow>(
      `UPDATE email_outbox SET status = 'sending', locked_at = now() WHERE id IN (
         SELECT id FROM email_outbox WHERE status = 'queued' AND kind <> 'test' ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED)
       RETURNING id, to_email, subject, body_text, attempts`);
    for (const r of rows) {
      if (!canSend()) {
        await run("UPDATE email_outbox SET status = 'logged', sent_at = now(), locked_at = NULL WHERE id = ?", r.id);
        continue;
      }
      try {
        const from = config.mailFrom.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
        await sendMessage({
          from: { name: from?.[1]?.trim() || setting('org_name'), address: from?.[2] || config.mailFrom },
          to: r.to_email, subject: r.subject, text: r.body_text, replyTo: setting('org_email') || null,
        });
        await run("UPDATE email_outbox SET status = 'sent', sent_at = now(), attempts = attempts + 1, error = NULL, locked_at = NULL WHERE id = ?", r.id);
      } catch (err) {
        const failed = r.attempts + 1 >= 5;
        await run('UPDATE email_outbox SET attempts = attempts + 1, error = ?, status = ?, locked_at = NULL WHERE id = ?', classifyError(err).message, failed ? 'failed' : 'queued', r.id);
      }
    }
  } finally {
    busy = false;
  }
}
