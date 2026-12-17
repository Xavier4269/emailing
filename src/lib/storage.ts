import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, storageRemote } from '../config.ts';

/**
 * Stockage des fichiers : Supabase Storage (production / Vercel) ou disque local (développement).
 *   attachments : bucket PRIVÉ (pièces jointes des campagnes)
 *   media       : bucket PUBLIC (images insérées dans les e-mails, lisibles par les destinataires)
 * La clé service_role ne quitte jamais le serveur.
 */
export type Bucket = 'attachments' | 'media';

const NAME_RE = /^[0-9a-f-]{36}(\.(png|jpe?g|gif|webp))?$/;
const bucketName = (b: Bucket) => (b === 'media' ? config.supabase.mediaBucket : config.supabase.attachmentsBucket);
const objectUrl = (b: Bucket, name: string) => `${config.supabase.url}/storage/v1/object/${bucketName(b)}/${encodeURIComponent(name)}`;
const headers = () => ({ Authorization: `Bearer ${config.supabase.serviceKey}`, apikey: config.supabase.serviceKey });
const localPath = (b: Bucket, name: string) => {
  if (!NAME_RE.test(name)) throw new Error('Nom de fichier invalide');
  return path.join(b === 'media' ? config.mediaDir : config.attachmentsDir, name);
};

export async function putFile(b: Bucket, name: string, data: Buffer, mime: string): Promise<void> {
  if (!storageRemote()) {
    mkdirSync(path.dirname(localPath(b, name)), { recursive: true });
    writeFileSync(localPath(b, name), data, { mode: 0o600 });
    return;
  }
  const res = await fetch(objectUrl(b, name), {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': mime, 'x-upsert': 'false', 'Cache-Control': b === 'media' ? 'max-age=31536000' : 'no-store' },
    body: new Uint8Array(data),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Stockage : échec de l'envoi (${res.status} ${(await res.text()).slice(0, 200)})`);
}

export async function getFile(b: Bucket, name: string): Promise<Buffer | null> {
  if (!storageRemote()) {
    try {
      return readFileSync(localPath(b, name));
    } catch {
      return null;
    }
  }
  const res = await fetch(objectUrl(b, name), { headers: headers(), signal: AbortSignal.timeout(30_000) });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`Stockage : échec du téléchargement (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

export async function deleteFiles(b: Bucket, names: string[]): Promise<void> {
  if (!names.length) return;
  if (!storageRemote()) {
    for (const n of names) rmSync(localPath(b, n), { force: true });
    return;
  }
  const res = await fetch(`${config.supabase.url}/storage/v1/object/${bucketName(b)}`, {
    method: 'DELETE',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes: names }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Stockage : échec de la suppression (${res.status})`);
}

/** URL publique d'une image (Supabase public, ou route locale /media/… en développement). */
export const mediaUrl = (name: string): string =>
  storageRemote() ? `${config.supabase.url}/storage/v1/object/public/${config.supabase.mediaBucket}/${encodeURIComponent(name)}` : `${config.baseUrl}/media/${encodeURIComponent(name)}`;

// ---------------------------------------------------------------------------
// Contrôle des fichiers : extension autorisée ET signature binaire cohérente
// ---------------------------------------------------------------------------
const SIGNATURES: Record<string, { mime: string; magic: (b: Buffer) => boolean }> = {
  pdf: { mime: 'application/pdf', magic: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  png: { mime: 'image/png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  jpg: { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  jpeg: { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  gif: { mime: 'image/gif', magic: (b) => /^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1')) },
  webp: { mime: 'image/webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', magic: isZip },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', magic: isZip },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', magic: isZip },
  odt: { mime: 'application/vnd.oasis.opendocument.text', magic: isZip },
  ods: { mime: 'application/vnd.oasis.opendocument.spreadsheet', magic: isZip },
  ics: { mime: 'text/calendar', magic: (b) => b.subarray(0, 15).toString('latin1').toUpperCase().startsWith('BEGIN:VCALENDAR') },
  txt: { mime: 'text/plain', magic: isText },
  csv: { mime: 'text/csv', magic: isText },
};

function isZip(b: Buffer): boolean {
  return b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}
function isText(b: Buffer): boolean {
  return !b.subarray(0, 4096).includes(0);
}

export const ATTACHMENT_EXT = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'ics', 'txt', 'csv'];
export const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

/** Retourne le type MIME sûr du fichier, ou null s'il est refusé. */
export function checkFile(originalName: string, data: Buffer, allowed: string[]): { ext: string; mime: string } | null {
  const ext = (originalName.split('.').pop() || '').toLowerCase();
  const sig = SIGNATURES[ext];
  if (!allowed.includes(ext) || !sig || !data.length || !sig.magic(data)) return null;
  return { ext: ext === 'jpeg' ? 'jpg' : ext, mime: sig.mime };
}

/** Nom de fichier affichable sans caractère dangereux. */
export const safeFileName = (name: string): string =>
  name.normalize('NFC').replace(/[\u0000-\u001f"\\/<>:|?*]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'fichier';
