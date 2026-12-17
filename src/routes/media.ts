import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { config, storageRemote } from '../config.ts';
import { run } from '../db/index.ts';
import { audit, csrfAfterUpload, requirePerm } from '../lib/auth.ts';
import { checkFile, getFile, IMAGE_EXT, mediaUrl, putFile, safeFileName } from '../lib/storage.ts';

/** Images insérées dans les e-mails (bucket public : les destinataires doivent pouvoir les afficher). */
export const mediaUpload = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxMediaBytes, files: 1, fields: 3 } }).single('file');

mediaUpload.post('/media', requirePerm('mailing:write'), upload, csrfAfterUpload, async (req, res) => {
  const file = req.file;
  if (!file) return void res.status(400).json({ error: 'Aucun fichier reçu.' });
  const name = safeFileName(Buffer.from(file.originalname, 'latin1').toString('utf8'));
  const kind = checkFile(name, file.buffer, IMAGE_EXT);
  if (!kind) return void res.status(400).json({ error: 'Image refusée : PNG, JPEG, GIF ou WebP uniquement (2 Mo max).' });
  const stored = `${randomUUID()}.${kind.ext}`;
  await putFile('media', stored, file.buffer, kind.mime);
  const url = mediaUrl(stored);
  await run('INSERT INTO media (stored_name, original_name, mime, size, url, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)', stored, name, kind.mime, file.size, url, req.user!.id);
  await audit(req, 'media.uploaded', 'media', null, { name, size: file.size });
  res.json({ url });
});

/** Développement uniquement : en production les images sont servies par Supabase Storage (bucket public). */
export const mediaPublic = Router();
mediaPublic.get('/media/:name', async (req, res) => {
  if (storageRemote() || !/^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(req.params.name)) return void res.status(404).end();
  const data = await getFile('media', req.params.name);
  if (!data) return void res.status(404).end();
  const ext = req.params.name.split('.').pop()!;
  res.setHeader('Content-Type', { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext]!);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.send(data);
});
