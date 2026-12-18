/**
 * Test de bout en bout sur une vraie base PostgreSQL (PGlite, en mémoire) :
 * migration (deux fois), ciblage, validation, envoi, suivi des ouvertures et clics, désinscription en un clic,
 * garde-fous de la base, sécurité HTTP (CSRF, accès, redirection ouverte).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const port = 56000 + (process.pid % 1000);
const db = await PGlite.create();
const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1' });
await server.start();

const dataDir = `./data-test-${process.pid}`;
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = `postgres://postgres@127.0.0.1:${port}/postgres`;
process.env.DATABASE_POOL_MAX = '1';
process.env.BASE_URL = 'http://localhost:3999';
for (const k of ['SMTP_HOST', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL', 'NODE_ENV']) delete process.env[k];

const { sql, run, get, all, scalar, loadSettings, setSetting } = await import('../src/db/index.ts');
const { migrate } = await import('../src/db/migrate.ts');
const { addContacts, addFreeRows, parseFreeList } = await import('../src/services/targets.ts');
const { validateMailing, startSending, loadMailing, statsFor, backToDraft } = await import('../src/services/mailings.ts');
const { processSending } = await import('../src/services/sender.ts');
const { hashPassword } = await import('../src/lib/security.ts');
const { default: app } = await import('../src/app.ts');
const { config } = await import('../src/config.ts');

const httpServer = app.listen(0);
const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

after(async () => {
  httpServer.close();
  await sql.end();
  await server.stop();
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const silent = () => {};
/** Cookies comme un navigateur : la dernière valeur reçue pour un nom l'emporte. */
const jar = (prev: string, res: Response) => {
  const map = new Map(prev.split('; ').filter(Boolean).map((c) => [c.split('=')[0], c] as [string, string]));
  for (const c of res.headers.getSetCookie()) map.set(c.split('=')[0], c.split(';')[0]);
  return [...map.values()].filter((c) => !/=$/.test(c)).join('; ');
};

test('migrations : appliquées une fois, rejouables sans effet', async () => {
  assert.deepEqual(await migrate(silent), ['0001_init.sql']);
  assert.equal(await scalar("SELECT COUNT(*) FROM schema_migrations WHERE version = '0001_init.sql'"), 1);
  assert.deepEqual(await migrate(silent), []);
  // Le script peut aussi être recollé à la main dans l'éditeur SQL
  await db.exec(readFileSync(path.join(config.root, 'supabase/migrations/0001_init.sql'), 'utf8'));
  await loadSettings();
});

let mailingId = 0;
let adminId = 0;

test('ciblage : consentement, liste d’exclusion, doublons entre sources', async () => {
  adminId = (await run("INSERT INTO users (email, name, role, password_hash) VALUES ('admin@example.org', 'Ada Admin', 'admin', ?)", await hashPassword('Phrase de passe très solide 1'))).id;
  await setSetting('enforce_staff_2fa', '0');
  const sender = (await run("INSERT INTO sender_profiles (label, from_name, from_email, is_default) VALUES ('News', 'Org', 'news@example.org', true)")).id;
  await run(`INSERT INTO contacts (first_name, last_name, email, newsletter) VALUES
    ('Ann', 'A', 'ann@example.org', true), ('Bob', 'B', 'bob@example.org', true), ('Cid', 'C', 'cid@example.org', false), ('Dee', 'D', 'dee@example.org', true)`);
  await run("INSERT INTO suppressions (email, reason) VALUES ('dee@example.org', 'unsubscribe')");
  mailingId = (await run(
    `INSERT INTO mailings (title, subject, sender_profile_id, body_html, created_by) VALUES ('Test', 'Bonjour {{prenom}}', ?, ?, ?)`,
    sender, '<p>Bonjour {{prenom}}, <a href="https://site.example/page?x=1">voir</a> et <a href="https://site.example/{{email}}">profil</a></p>', adminId)).id;

  const r1 = await addContacts(mailingId, { tags: [], kinds: [], consent: true, country: '', lang: '', q: '' }, false);
  assert.deepEqual({ added: r1.added, suppressed: r1.suppressed }, { added: 2, suppressed: 1 }); // ann, bob ; dee exclue ; cid sans consentement
  const { rows } = parseFreeList('ann@example.org;Doublon\nnew@example.org;Neuf;Nina\ndee@example.org');
  const r2 = await addFreeRows(mailingId, rows, 'csv', false);
  assert.deepEqual({ added: r2.added, duplicates: r2.duplicates, suppressed: r2.suppressed }, { added: 1, duplicates: 1, suppressed: 1 });
  assert.equal((await statsFor(mailingId)).total, 3);
});

test('garde-fous de la base : contenu figé, transitions, suppression interdite', async () => {
  const m = await loadMailing(mailingId);
  await validateMailing(m, adminId);
  const v = await loadMailing(mailingId);
  assert.equal(v.status, 'validated');
  assert.equal(v.from_email, 'news@example.org');
  assert.equal(await scalar('SELECT COUNT(*) FROM mailing_links WHERE mailing_id = ?', mailingId), 2);
  await assert.rejects(run("UPDATE mailings SET body_html = '<p>pirate</p>' WHERE id = ?", mailingId), /ne peut plus être modifié/);
  await assert.rejects(run("UPDATE mailings SET status = 'sent' WHERE id = ?", mailingId), /Transition de statut interdite/);
  await backToDraft(v);
  assert.equal((await loadMailing(mailingId)).status, 'draft');
  await validateMailing(await loadMailing(mailingId), adminId);
});

let token = '';
let linkUrl = '';

test('envoi : chaque destinataire reçoit un seul e-mail personnalisé', async () => {
  const before = readdirSync(config.outboxDir).length;
  // Une adresse rejoint la liste d'exclusion APRÈS le ciblage : elle doit être écartée à l'envoi
  await run("INSERT INTO suppressions (email, reason) VALUES ('bob@example.org', 'manual')");
  await startSending(await loadMailing(mailingId));
  const result = await processSending({ mailingId, budgetMs: 20_000 });
  assert.equal(result.sent, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.finished, [mailingId]);
  const s = await statsFor(mailingId);
  assert.deepEqual({ sent: s.sent, skipped: s.skipped, pending: s.pending }, { sent: 2, skipped: 1, pending: 0 });
  assert.equal((await loadMailing(mailingId)).status, 'sent');
  // Rejouer l'envoi n'envoie rien de plus
  assert.equal((await processSending({ mailingId })).sent, 0);

  const files = readdirSync(config.outboxDir).sort().slice(before);
  assert.equal(files.length, 2);
  const eml = files.map((f) => readFileSync(path.join(config.outboxDir, f), 'utf8')).find((t) => /To: ann@example\.org/i.test(t))!;
  assert.match(eml, /Subject: Bonjour Ann/);
  assert.match(eml, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  const decoded = eml.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  token = decoded.match(/\/u\/([A-Za-z0-9_-]{24})/)![1];
  linkUrl = decoded.match(/\/t\/c\/[A-Za-z0-9_-]{24}\/\d+/g)!.find((u) => true)!;
  assert.ok(!decoded.includes('href="https://site.example/page'), 'les liens doivent passer par le suivi');
});

test('suivi : ouverture, clic (redirection vers l’URL enregistrée uniquement)', async () => {
  const pixel = await fetch(`${base}/t/o/${token}`);
  assert.equal(pixel.headers.get('content-type'), 'image/gif');
  assert.match(pixel.headers.get('cache-control') ?? '', /no-store/);
  const click = await fetch(`${base}${linkUrl}`, { redirect: 'manual' });
  assert.equal(click.status, 302);
  assert.match(click.headers.get('location') ?? '', /^https:\/\/site\.example\//);
  const rec = await get<{ opened_at: string; clicked_at: string; open_count: number }>('SELECT * FROM mailing_recipients WHERE email = ? AND mailing_id = ?', 'ann@example.org', mailingId);
  assert.ok(rec?.opened_at && rec.clicked_at);
  // Variables dans l'URL : valeur du destinataire, encodée
  const links = await all<{ id: number; url: string }>('SELECT id, url FROM mailing_links WHERE mailing_id = ?', mailingId);
  const perso = links.find((l) => l.url.includes('{{email}}'))!;
  const r2 = await fetch(`${base}/t/c/${token}/${perso.id}`, { redirect: 'manual' });
  assert.equal(r2.headers.get('location'), 'https://site.example/ann%40example.org');
  // Pas de redirection ouverte : identifiant de lien inconnu -> 404
  assert.equal((await fetch(`${base}/t/c/${token}/999999`, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(`${base}/t/o/jeton-invalide`)).status, 200); // pixel neutre, rien n'est enregistré
});

test('désinscription en un clic (RFC 8058) et réabonnement', async () => {
  const page = await fetch(`${base}/u/${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Confirmer la désinscription/);
  const oneClick = await fetch(`${base}/u/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
  assert.equal(oneClick.status, 200);
  assert.equal(await scalar("SELECT COUNT(*) FROM suppressions WHERE email = 'ann@example.org' AND reason = 'unsubscribe'"), 1);
  assert.equal(await scalar("SELECT newsletter FROM contacts WHERE email = 'ann@example.org'"), false);
  assert.equal((await statsFor(mailingId)).unsubscribed, 1);
  await fetch(`${base}/u/${token}/reabonner`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(await scalar("SELECT COUNT(*) FROM suppressions WHERE email = 'ann@example.org'"), 0);
});

test('sécurité HTTP : accès, CSRF, en-têtes, tâche planifiée', async () => {
  const home = await fetch(`${base}/emailings`, { redirect: 'manual' });
  assert.equal(home.status, 302);
  assert.match(home.headers.get('location') ?? '', /^\/connexion/);
  const login = await fetch(`${base}/connexion`);
  assert.match(login.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.equal(login.headers.get('x-frame-options'), 'DENY');
  // POST sans jeton CSRF : refusé
  const forged = await fetch(`${base}/connexion`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=admin%40example.org&password=x' });
  assert.equal(forged.status, 403);
  assert.equal((await fetch(`${base}/taches/envoi`)).status, 401);
  // Connexion réelle avec jeton CSRF, puis accès à une campagne
  const cookie = jar('', login);
  const csrf = (await login.text()).match(/name="_csrf" value="([^"]+)"/)![1];
  const ok = await fetch(`${base}/connexion`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: base },
    body: new URLSearchParams({ _csrf: csrf, email: 'admin@example.org', password: 'Phrase de passe très solide 1' }).toString() });
  assert.equal(ok.status, 302);
  const session = jar(cookie, ok);
  const pageRes = await fetch(`${base}/emailings/${mailingId}/statistiques`, { headers: { Cookie: session } });
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /Taux d’ouverture/);
  const preview = await fetch(`${base}/emailings/${mailingId}/apercu`, { headers: { Cookie: session } });
  assert.match(preview.headers.get('content-security-policy') ?? '', /sandbox/);
});
