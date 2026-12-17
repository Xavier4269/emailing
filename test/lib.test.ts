import { test } from 'node:test';
import assert from 'node:assert/strict';

// Ces tests n'utilisent pas la base (aucune connexion n'est ouverte)
process.env.DATA_DIR = `./data-test-${process.pid}`;
process.env.DATABASE_URL ??= 'postgres://test@localhost:5432/test';

const { escapeHtml, html, raw } = await import('../src/lib/html.ts');
const { sanitizeEmailHtml } = await import('../src/lib/sanitize.ts');
const { personalize, extractLinks, rewriteLinks, finalizeHrefs, htmlToText, buildMessage, SAMPLE_RECIPIENT } = await import('../src/lib/render.ts');
const { classifyError } = await import('../src/lib/mailer.ts');
const { parseFreeList } = await import('../src/services/targets.ts');
const { parseEmailList, normEmail } = await import('../src/lib/validate.ts');
const { fromLocalInput, toLocalInput } = await import('../src/lib/format.ts');
const { checkFile } = await import('../src/lib/storage.ts');
const sec = await import('../src/lib/security.ts');
const { toCsv, parseCsv } = await import('../src/lib/csv.ts');

test('html échappe toutes les interpolations', () => {
  const evil = '<script>alert("x")</script>';
  assert.equal(html`<p>${evil}</p>`.value, '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>');
  assert.equal(html`${raw('<b>ok</b>')}`.value, '<b>ok</b>');
  assert.equal(escapeHtml('`'), '&#96;');
});

test('nettoyage HTML des e-mails : scripts, événements, liens et styles dangereux supprimés', () => {
  const dirty = `<p onclick="x()">Bonjour <script>alert(1)</script><b>ok</b></p>
    <a href="javascript:alert(1)">a</a><a href="https://ok.example/x?a=1&b=2" target="_blank">b</a>
    <img src="data:image/png;base64,AAA" onerror="x()"><img src="https://img.example/a.png" alt="i">
    <iframe src="https://evil.example"></iframe><form><input></form>
    <span style="color:red;background-image:url(javascript:x);font-size:14px">s</span>
    <div style="width:expression(alert(1))">d</div><style>body{}</style>`;
  const clean = sanitizeEmailHtml(dirty);
  for (const bad of ['<script', 'onclick', 'onerror', 'javascript:', 'data:image', '<iframe', '<form', '<input', 'url(', 'expression', '<style']) {
    assert.ok(!clean.includes(bad), `« ${bad} » doit être supprimé : ${clean}`);
  }
  assert.ok(clean.includes('<b>ok</b>'));
  assert.ok(clean.includes('href="https://ok.example/x?a=1&amp;b=2"'));
  assert.ok(clean.includes('src="https://img.example/a.png"'));
  assert.ok(/color:\s*red/.test(clean) && /font-size:\s*14px/.test(clean));
  // Les variables restent utilisables, y compris dans un lien
  assert.ok(sanitizeEmailHtml('<a href="{{lien_desinscription}}">x</a> {{prenom}}').includes('href="{{lien_desinscription}}"'));
});

test('personnalisation : valeurs échappées selon le contexte, alias Dolibarr', () => {
  const vars = { prenom: '<b>Éva</b>', nom: "O'Neil", email: 'a+b@example.org', signature: '<i>sig</i>', lien_desinscription: 'https://x/u/abc' };
  assert.equal(personalize('Bonjour {{prenom}} {{ nom }}', vars, 'html'), 'Bonjour &lt;b&gt;Éva&lt;/b&gt; O&#39;Neil');
  assert.equal(personalize('Bonjour {{prenom}}', vars, 'text'), 'Bonjour <b>Éva</b>');
  assert.equal(personalize('?e={{email}}', vars, 'url'), '?e=a%2Bb%40example.org');
  assert.equal(personalize('__FIRSTNAME__ __LASTNAME__ __USER_SIGNATURE__', vars, 'html'), '&lt;b&gt;Éva&lt;/b&gt; O&#39;Neil <i>sig</i>');
  assert.equal(personalize('{{inconnue}}', vars, 'html'), '{{inconnue}}');
});

test('liens suivis : extraction, réécriture, neutralisation des schémas dangereux', () => {
  const body = '<p><a href="https://a.example/x?u=1&amp;v=2">A</a> <a href="https://b.example">B</a> <a href="https://a.example/x?u=1&amp;v=2">A2</a> <a href="mailto:x@example.org">M</a></p>';
  const links = extractLinks(body);
  assert.deepEqual(links, ['https://a.example/x?u=1&v=2', 'https://b.example']);
  const map = new Map(links.map((u, i) => [u, i + 10] as [string, number]));
  const out = rewriteLinks(body, map, (id) => `https://app/t/c/TOKEN/${id}`);
  assert.equal((out.match(/\/t\/c\/TOKEN\/10/g) ?? []).length, 2);
  assert.ok(out.includes('/t/c/TOKEN/11') && out.includes('mailto:x@example.org'));
  assert.equal(finalizeHrefs('<a href="javascript:alert(1)">x</a><a href="https://ok">y</a>'), '<a href="#">x</a><a href="https://ok">y</a>');
});

test('message complet : pied de page, désinscription, pixel, en-têtes RFC 8058', () => {
  const m = { id: 7, subject: 'Hello {{prenom}}', preheader: 'Aperçu', body_html: '<p>Bonjour {{prenom}} <a href="https://site.example/p">lien</a></p>', bg_color: '#ffffff',
    from_name: 'Org', from_email: 'news@example.org', reply_to: null, errors_to: null, statutory: false, track_opens: true, track_clicks: true };
  const msg = buildMessage(m, SAMPLE_RECIPIENT, { token: 'T'.repeat(24), links: new Map([['https://site.example/p', 3]]) });
  assert.equal(msg.subject, 'Hello Camille');
  assert.ok(msg.html.includes(`/t/c/${'T'.repeat(24)}/3`));
  assert.ok(msg.html.includes(`/t/o/${'T'.repeat(24)}`));
  assert.ok(msg.html.includes('Se désinscrire'));
  assert.equal(msg.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.ok(msg.headers['List-Unsubscribe'].includes(`/u/${'T'.repeat(24)}`));
  assert.ok(msg.text.includes('Bonjour Camille') && msg.text.includes('Se désinscrire'));
  // Test / aperçu : aucun suivi
  const preview = buildMessage(m, SAMPLE_RECIPIENT, { token: null });
  assert.ok(!preview.html.includes('/t/o/') && !preview.html.includes('/t/c/'));
});

test('version texte lisible', () => {
  const t = htmlToText('<h1>Titre</h1><p>Un <a href="https://x.example">lien</a></p><ul><li>a</li><li>b</li></ul>');
  assert.ok(t.includes('Titre') && t.includes('lien (https://x.example)') && t.includes('• a'));
});

test('classement des erreurs SMTP', () => {
  assert.equal(classifyError({ code: 'EAUTH', message: 'Invalid login' }).kind, 'fatal');
  assert.equal(classifyError({ code: 'ECONNECTION', message: 'refused' }).kind, 'fatal');
  const hard = classifyError({ code: 'EENVELOPE', responseCode: 550, response: '550 5.1.1 User unknown' });
  assert.equal(hard.kind, 'permanent');
  assert.equal(hard.bounce, true);
  assert.equal(classifyError({ code: 'EENVELOPE', responseCode: 452, response: '452 Too many recipients' }).kind, 'transient');
});

test('listes libres (CSV Dolibarr / saisie manuelle) et adresses', () => {
  const { rows, invalid } = parseFreeList('email;nom;prenom;organisation;autre1\nA@Example.org;Dupont;Jean;ACME;VIP\npas-une-adresse;x\n"b@example.org";"Nom; avec point-virgule";Eve');
  assert.equal(invalid, 1);
  assert.deepEqual(rows.map((r) => r.email), ['a@example.org', 'b@example.org']);
  assert.equal(rows[0].other[0], 'VIP');
  assert.equal(rows[1].last_name, 'Nom; avec point-virgule');
  assert.deepEqual(parseEmailList('a@example.org, A@example.org; b@example.org x').emails, ['a@example.org', 'b@example.org']);
  assert.equal(normEmail(' mailto:Test@Example.BE '), 'test@example.be');
  assert.equal(normEmail('a@b'), null);
});

test('dates saisies en heure de Bruxelles', () => {
  assert.equal(fromLocalInput('2026-07-01T10:00'), '2026-07-01T08:00:00.000Z'); // heure d'été (UTC+2)
  assert.equal(fromLocalInput('2026-12-01T10:00'), '2026-12-01T09:00:00.000Z'); // heure d'hiver (UTC+1)
  assert.equal(toLocalInput('2026-12-01T09:00:00.000Z'), '2026-12-01T10:00');
  assert.equal(fromLocalInput('nimporte'), null);
});

test('fichiers : extension ET signature binaire', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  assert.deepEqual(checkFile('logo.PNG', png, ['png']), { ext: 'png', mime: 'image/png' });
  assert.equal(checkFile('logo.png', Buffer.from('<svg onload=x>'), ['png']), null);
  assert.equal(checkFile('virus.exe', Buffer.from('MZ'), ['pdf']), null);
  assert.equal(checkFile('doc.pdf', Buffer.from('%PDF-1.7'), ['pdf'])?.mime, 'application/pdf');
});

test('chiffrement, mots de passe, TOTP', async () => {
  const enc = sec.encrypt('JBSWY3DPEHPK3PXP')!;
  assert.ok(enc.startsWith('v1:') && !enc.includes('JBSW'));
  assert.equal(sec.decrypt(enc), 'JBSWY3DPEHPK3PXP');
  const h = await sec.hashPassword('Une phrase de passe solide 42');
  assert.ok(await sec.verifyPassword('Une phrase de passe solide 42', h));
  assert.ok(!(await sec.verifyPassword('mauvais', h)));
  assert.ok(sec.passwordPolicyError('court'));
  assert.equal(sec.passwordPolicyError('Une phrase de passe solide 42'), null);
  const secret = sec.newTotpSecret();
  const step = Math.floor(Date.now() / 30_000);
  assert.equal(sec.verifyTotp(secret, sec.totpAt(secret, step)), step);
  assert.equal(sec.verifyTotp(secret, sec.totpAt(secret, step), step), null); // anti-rejeu
});

test('CSV : injection de formules neutralisée, aller-retour', () => {
  const csv = toCsv(['a', 'b'], [['=HYPERLINK("x")', 'ok;"q"']]);
  assert.ok(csv.includes("'=HYPERLINK"));
  assert.deepEqual(parseCsv(csv)[1], ["'=HYPERLINK(\"x\")", 'ok;"q"']);
});
