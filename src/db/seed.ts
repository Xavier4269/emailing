/**
 * Données de démonstration (développement uniquement) :  npm run seed
 * Toutes les adresses sont fictives (domaines réservés example.org / example.net / example.com).
 */
import { config } from '../config.ts';
import { all, get, run, scalar, setSetting, sql } from './index.ts';
import { migrate } from './migrate.ts';
import { hashPassword, randomToken, sha256 } from '../lib/security.ts';

export const DEMO_PASSWORD = 'Demo-Emailing-2026!';

if (config.isProd) {
  console.error('Refusé : pas de données de démonstration en production.');
  process.exit(1);
}

await migrate();
if (await scalar('SELECT COUNT(*) FROM contacts')) {
  console.log('Des contacts existent déjà : données de démonstration non ajoutées.');
  await sql.end();
  process.exit(0);
}

const settingsDemo: Record<string, string> = {
  org_name: 'Atelier Démo ASBL', org_address: 'Rue de l’Exemple 12', org_postal_code: '1000', org_city: 'Bruxelles',
  org_email: 'contact@example.org', org_website: 'https://example.org', footer_text: 'BCE 0123.456.789 · Vos données sont traitées conformément au RGPD.',
  enforce_staff_2fa: '0', test_emails: 'test@example.org',
};
for (const [k, v] of Object.entries(settingsDemo)) await setSetting(k, v);

const pw = await hashPassword(DEMO_PASSWORD);
const users: [string, string, string][] = [
  ['demo@emailing.test', 'Camille Martin', 'admin'],
  ['responsable@emailing.test', 'Sacha Dubois', 'responsable'],
  ['redacteur@emailing.test', 'Alex Lambert', 'redacteur'],
];
for (const [email, name, role] of users) {
  await run("INSERT INTO users (email, name, role, password_hash, signature_html) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING",
    email, name, role, pw, `<strong>${name}</strong><br>Atelier Démo ASBL<br><a href="https://example.org">example.org</a>`);
}
const adminId = (await get<{ id: number }>("SELECT id FROM users WHERE email = 'demo@emailing.test'"))!.id;

await run("INSERT INTO sender_profiles (label, from_name, from_email, reply_to, is_default) VALUES ('Lettre d’information', 'Atelier Démo ASBL', 'news@example.org', 'contact@example.org', true), ('Secrétariat', 'Secrétariat — Atelier Démo', 'secretariat@example.org', NULL, false)");
const senderId = (await get<{ id: number }>('SELECT id FROM sender_profiles WHERE is_default'))!.id;

const tagIds: number[] = [];
for (const [label, color] of [['Bénévoles', '#10b981'], ['Presse', '#f59e0b'], ['Partenaires', '#4f46e5'], ['Donateurs', '#ef4444']]) {
  tagIds.push((await run('INSERT INTO tags (label, color) VALUES (?, ?)', label, color)).id);
}

const orgs: [string, string, string, string][] = [
  ['Imprimerie du Parc', 'is_supplier', 'Bruxelles', 'info@example.com'],
  ['Fondation Horizon', 'is_partner', 'Namur', 'contact@example.net'],
  ['Commune de Démoville', 'is_partner', 'Liège', 'accueil@example.net'],
  ['Café Solidaire', 'is_customer', 'Bruxelles', 'bonjour@example.com'],
  ['Le Journal Local', 'is_prospect', 'Mons', 'redaction@example.com'],
  ['Studio Graphique Nova', 'is_supplier', 'Gand', 'hello@example.com'],
];
const orgIds: number[] = [];
for (const [name, kind, city, email] of orgs) {
  orgIds.push((await run(`INSERT INTO organisations (name, ${kind}, city, email, newsletter, consent_at, created_by) VALUES (?, true, ?, ?, true, now(), ?)`, name, city, email, adminId)).id);
}

const first = ['Camille', 'Lucas', 'Emma', 'Noah', 'Léa', 'Louis', 'Chloé', 'Adam', 'Manon', 'Hugo', 'Inès', 'Arthur', 'Sarah', 'Jules', 'Zoé', 'Nathan', 'Lina', 'Théo', 'Julie', 'Mehdi'];
const last = ['Dupont', 'Janssens', 'Peeters', 'Maes', 'Lambert', 'Dubois', 'Mertens', 'Willems', 'Claes', 'Goossens', 'Leroy', 'Martin', 'Simon', 'Laurent', 'Hermans'];
const domains = ['example.org', 'example.net', 'example.com'];
const cities = ['Bruxelles', 'Namur', 'Liège', 'Charleroi', 'Mons', 'Wavre', 'Louvain-la-Neuve'];
const contactIds: number[] = [];
for (let i = 0; i < 64; i++) {
  const f = first[i % first.length];
  const l = last[(i * 7) % last.length];
  const email = `${f}.${l}${i > 30 ? i : ''}@${domains[i % 3]}`.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const consent = i % 5 !== 0;
  const id = (await run(
    `INSERT INTO contacts (civility, first_name, last_name, email, organisation_id, job_title, city, lang, newsletter, consent_at, consent_source, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? THEN now() - interval '90 days' END, ?, ?)`,
    i % 2 ? 'Monsieur' : 'Madame', f, l, email, i % 4 === 0 ? orgIds[i % orgIds.length] : null, i % 3 === 0 ? 'Coordinateur·rice' : null,
    cities[i % cities.length], i % 9 === 0 ? 'nl' : 'fr', consent, consent, consent ? 'form' : null, adminId)).id;
  contactIds.push(id);
  if (i % 3 === 0) await run('INSERT INTO contact_tags (contact_id, tag_id) VALUES (?, ?)', id, tagIds[0]);
  if (i % 7 === 0) await run('INSERT INTO contact_tags (contact_id, tag_id) VALUES (?, ?)', id, tagIds[1]);
  if (i % 4 === 1) await run('INSERT INTO contact_tags (contact_id, tag_id) VALUES (?, ?)', id, tagIds[3]);
}

await run("INSERT INTO suppressions (email, reason, detail) VALUES ('ancien.membre@example.org', 'unsubscribe', 'Désinscription depuis le lien de l’e-mail'), ('adresse.inexistante@example.net', 'bounce', '550 5.1.1 User unknown')");

// Campagne envoyée, avec statistiques réalistes
const body = `<h1>Bonjour {{prenom}},</h1><p>Merci pour votre soutien tout au long de l’année ! Voici les temps forts de notre association.</p>
<h2>Notre fête de fin d’année</h2><p>Rendez-vous le <strong>14 décembre</strong> à la salle communale. Inscription gratuite mais obligatoire.</p>
<p><a href="https://example.org/fete" style="display:inline-block;padding:12px 22px;background-color:#4f46e5;color:#ffffff;border-radius:6px;text-decoration:none;font-weight:600">Je m’inscris</a></p>
<h2>Appel aux bénévoles</h2><p>Nous cherchons des bras pour l’accueil et le bar. <a href="https://example.org/benevoles">Proposer mon aide</a>.</p><p>Bien cordialement,</p><p>{{signature}}</p>`;
const sentId = (await run(
  "INSERT INTO mailings (title, subject, preheader, sender_profile_id, from_name, from_email, reply_to, body_html, created_by) VALUES (?, ?, ?, ?, 'Atelier Démo ASBL', 'news@example.org', 'contact@example.org', ?, ?)",
  'Lettre de novembre', 'Fête de fin d’année et appel aux bénévoles', 'Le 14 décembre, on compte sur vous !', senderId, body, adminId)).id;
await run(`INSERT INTO mailing_recipients (mailing_id, email, first_name, last_name, source, contact_id)
           SELECT ?, c.email, c.first_name, c.last_name, 'contact', c.id FROM contacts c WHERE c.newsletter ORDER BY c.id`, sentId);
await run("UPDATE mailings SET status = 'validated', validated_at = now() - interval '10 days', validated_by = ? WHERE id = ?", adminId, sentId);
const l1 = (await run("INSERT INTO mailing_links (mailing_id, url, position) VALUES (?, 'https://example.org/fete', 0)", sentId)).id;
const l2 = (await run("INSERT INTO mailing_links (mailing_id, url, position) VALUES (?, 'https://example.org/benevoles', 1)", sentId)).id;
await run("UPDATE mailings SET status = 'sending', started_at = now() - interval '10 days' WHERE id = ?", sentId);
const recips = await all<{ id: number }>('SELECT id FROM mailing_recipients WHERE mailing_id = ? ORDER BY id', sentId);
for (const [i, rcp] of recips.entries()) {
  const err = i === 5;
  await run(`UPDATE mailing_recipients SET status = ?, attempts = 1, sent_at = now() - interval '10 days' + make_interval(secs => ?), token_hash = ?, error = ? WHERE id = ?`,
    err ? 'error' : 'sent', i * 4, sha256(randomToken(18)), err ? '550 5.1.1 Mailbox unavailable' : null, rcp.id);
  if (err) continue;
  if (i % 3 !== 2) {
    const h = (i * 37) % 40;
    await run("UPDATE mailing_recipients SET opened_at = now() - interval '10 days' + make_interval(hours => ?), open_count = 1 + (? % 3) WHERE id = ?", h, i, rcp.id);
    await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, at) VALUES (?, ?, 'open', now() - interval '10 days' + make_interval(hours => ?))", sentId, rcp.id, h);
    if (i % 4 === 0) {
      const link = i % 8 === 0 ? l2 : l1;
      await run("UPDATE mailing_recipients SET clicked_at = now() - interval '10 days' + make_interval(hours => ?), click_count = 1 WHERE id = ?", h + 1, rcp.id);
      await run('UPDATE mailing_links SET click_count = click_count + 1 WHERE id = ?', link);
      await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, link_id, at) VALUES (?, ?, 'click', ?, now() - interval '10 days' + make_interval(hours => ?))", sentId, rcp.id, link, h + 1);
    }
  }
  if (i === 9) {
    await run("UPDATE mailing_recipients SET unsubscribed_at = now() - interval '9 days' WHERE id = ?", rcp.id);
    await run("INSERT INTO mailing_events (mailing_id, recipient_id, type, at) VALUES (?, ?, 'unsubscribe', now() - interval '9 days')", sentId, rcp.id);
  }
}
await run("UPDATE mailings SET status = 'sent', finished_at = now() - interval '10 days' + interval '20 minutes' WHERE id = ?", sentId);

// Brouillon prêt à être complété
const draftId = (await run(
  "INSERT INTO mailings (title, subject, preheader, sender_profile_id, body_html, created_by) VALUES ('Lettre de décembre', 'Nos vœux et le programme de janvier, {{prenom}}', 'Une nouvelle année pleine de projets.', ?, ?, ?)",
  senderId, '<h1>Bonjour {{prenom}},</h1><p>Toute l’équipe vous souhaite de belles fêtes de fin d’année.</p><p>{{signature}}</p>', adminId)).id;
await run(`INSERT INTO mailing_recipients (mailing_id, email, first_name, last_name, source, contact_id)
           SELECT ?, c.email, c.first_name, c.last_name, 'contact', c.id FROM contacts c
            WHERE c.newsletter AND EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag_id = ?)
              AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email = c.email)`, draftId, tagIds[0]);

console.log(`\nDonnées de démonstration créées : ${contactIds.length} contacts, ${orgIds.length} organisations, 2 campagnes.`);
console.log(`Comptes : ${users.map((u) => u[0]).join(', ')} — mot de passe : voir DEMO_PASSWORD dans src/db/seed.ts\n`);
await sql.end();
