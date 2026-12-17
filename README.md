# Socius E-mailing

Application web sécurisée d'e-mailing (campagnes d'e-mails groupés), reprenant toutes les fonctions du module [EMailing de Dolibarr](https://www.dolibarr.org/presentation-emailing.php), avec le même design et la même architecture que **Socius** (gestion d'association).

## Déploiement : Supabase + Vercel

1. **Supabase** : créez un projet (région Europe, par exemple Francfort).
   - Les tables sont créées **automatiquement** au premier déploiement (`npm run migrate`).
   - Vous pouvez aussi coller le script vous-même : [supabase/migrations/0001_init.sql](supabase/migrations/0001_init.sql) dans **SQL Editor › New query › Run**. Le script est rejouable sans risque et s'enregistre lui-même : le déploiement ne le rejouera pas.
2. **Vercel** : importez le dépôt GitHub, puis renseignez les variables d'environnement décrites dans [.env.example](.env.example) :
   - `DATABASE_URL` : chaîne « Transaction pooler » (port 6543) ;
   - `SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` : pièces jointes (bucket privé) et images (bucket public) ;
   - `SECRET_KEY` et `CRON_SECRET` : à générer (commandes dans le fichier) ;
   - `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` : votre serveur d'envoi ;
   - `DKIM_*` : facultatif (signature DKIM si votre fournisseur ne signe pas déjà).
3. **Déployez.** Le build exécute `npm run migrate` (migrations automatiques), `npm run schedule` (planification Supabase, voir plus bas), puis compile l'application.
4. **Créez le premier administrateur** depuis votre PC, avec la même `DATABASE_URL` dans `.env` :
   ```powershell
   npm run create-admin -- vous@votre-domaine.be "Prénom Nom"
   ```
   La commande affiche un lien d'activation pour choisir le mot de passe. La double authentification est obligatoire par défaut.
5. Dans l'application : **Expéditeurs** (déclarez l'adresse d'envoi), **Paramètres** (adresse postale du pied de page, cadence d'envoi), puis importez vos contacts.

**Migrations automatiques.** Toute évolution du schéma s'ajoute dans un nouveau fichier `supabase/migrations/0002_….sql`, sans jamais modifier un fichier déjà appliqué. Les migrations sont appliquées dans l'ordre, une seule fois, chacune dans une transaction, et suivies dans la table `schema_migrations`. Un verrou empêche deux déploiements simultanés de migrer en même temps.

### Envoi des campagnes

L'envoi se fait **par lots**, comme dans Dolibarr (« envoi par le web » et « envoi en ligne de commande ») :

| Moteur | Quand |
|---|---|
| **Navigateur** | Après « Envoyer », la page enchaîne les lots et affiche la progression. |
| **Supabase Cron** | Toutes les minutes, `pg_cron` + `pg_net` appellent `/taches/envoi`. Configuré **automatiquement** au déploiement en production (`npm run schedule`), si les extensions sont disponibles. Gratuit, même avec le plan Hobby de Vercel. Désactivation : `SUPABASE_CRON=0`. |
| **Vercel Cron** | Une fois par jour (limite du plan Hobby). Avec Vercel Pro, passez `schedule` à `*/5 * * * *` dans [vercel.json](vercel.json). |

La base garantit qu'**aucun destinataire ne reçoit deux fois le même e-mail**, même si plusieurs moteurs travaillent en même temps (réservation `FOR UPDATE SKIP LOCKED`). Les **quotas** horaire et journalier (Paramètres) sont respectés globalement. Si le serveur SMTP est injoignable ou refuse l'authentification, la campagne passe **en pause** sans rien perdre ; vous la reprenez d'un clic.

## Fonctionnalités

| Domaine | Fonctions |
|---|---|
| **Campagnes** | Brouillon → validée → programmée → envoi en cours / en pause → envoyée (ou annulée). Titre interne, objet, texte d'aperçu, couleur de fond, expéditeur autorisé (nom, réponse à, retour des erreurs). Contenu figé à la validation, retour en brouillon tant que rien n'est parti |
| **Éditeur** | Éditeur visuel (WYSIWYG) ou HTML : titres, gras, couleurs, listes, alignement, liens, boutons, images (envoi ou URL), séparateurs, variables. Aperçu ordinateur / mobile |
| **Personnalisation** | `{{prenom}}`, `{{nom}}`, `{{email}}`, `{{organisation}}`, `{{civilite}}`, `{{fonction}}`, `{{ville}}`, `{{autre1}}`…`{{autre4}}`, `{{signature}}` (signature de l'auteur), `{{lien_desinscription}}`, `{{lien_navigateur}}`… Les substitutions Dolibarr (`__FIRSTNAME__`, `__LASTNAME__`, `__EMAIL__`, `__OTHER1__`, `__USER_SIGNATURE__`, `__UNSUBSCRIBE__`…) sont reconnues |
| **Destinataires** | Sources cumulables : contacts (catégories, type d'organisation, langue, pays, consentement), organisations, utilisateurs de l'application, fichier CSV (`email;nom;prénom;organisation;autre1…`), saisie manuelle. Doublons écartés automatiquement, liste d'exclusion respectée. Liste filtrable, export CSV |
| **Test** | Envoi à 5 adresses de test en un clic, objet préfixé `[TEST]`, sans suivi |
| **Programmation** | Date et heure d'envoi (heure de Bruxelles) |
| **Pièces jointes** | PDF, images, Office, texte (10 Mo au total), contrôle de la signature binaire |
| **Suivi** | Ouvertures (pixel invisible), clics par lien (redirection uniquement vers les liens enregistrés), version « voir dans le navigateur », statut par destinataire (à envoyer, envoyé, erreur, exclu, ouvert, cliqué, désinscrit) |
| **Désinscription** | Lien dans chaque e-mail + désinscription **en un clic** depuis Gmail, Outlook, Yahoo (en-têtes `List-Unsubscribe` et `List-Unsubscribe-Post`, RFC 8058). Réabonnement possible par la personne elle-même |
| **Erreurs** | Classement automatique : adresse invalide (ajoutée à la liste d'exclusion), refus temporaire (3 tentatives), panne du serveur (pause). Relance des erreurs en un clic |
| **Duplication** | Copie du contenu, avec ou sans destinataires et pièces jointes |
| **Statistiques** | Par campagne : taux d'ouverture, de clic, de désinscription, erreurs, activité heure par heure, clics par lien, domaines. Globales : évolution mensuelle, comparaison des campagnes |
| **Modèles** | Modèles réutilisables, création d'une campagne depuis un modèle, enregistrement d'une campagne comme modèle |
| **Contacts** | Contacts et organisations (clients, prospects, fournisseurs, partenaires), catégories, consentement RGPD horodaté avec son origine, historique des envois par contact, import CSV (colonnes reconnues automatiquement, organisations créées, contacts complétés sans doublon), export CSV |
| **Liste d'exclusion** | Désinscrits, adresses invalides, plaintes, exclusions manuelles ; ajout, import, export |
| **Administration** | Paramètres, expéditeurs autorisés, utilisateurs et rôles, journal d'audit, historique des données, journal des e-mails unitaires, export complet |

### Rôles

| Rôle | Droits |
|---|---|
| Administrateur | Tout, y compris paramètres, expéditeurs, utilisateurs et journal d'audit |
| Responsable des envois | Contacts, campagnes, validation et **lancement de l'envoi**, liste d'exclusion, exports |
| Rédacteur | Rédige les campagnes et les modèles, choisit les destinataires, envoie des tests, valide. **Ne peut pas lancer l'envoi** |
| Lecture seule | Consultation des campagnes, statistiques et contacts |

## Sécurité et fiabilité

- **Authentification** : mots de passe hachés avec scrypt (12 caractères minimum, refus des mots de passe courants), verrouillage après 5 échecs, limitation de débit partagée entre instances, double authentification TOTP obligatoire par défaut, anti-rejeu des codes.
- **Sessions** : jeton aléatoire dont seule l'empreinte est stockée, cookie `HttpOnly`, `SameSite=Lax`, `Secure`/`__Host-` en HTTPS, expiration après inactivité et au bout de 12 h.
- **Autorisations** : rôles vérifiés côté serveur sur chaque route. Seuls les **expéditeurs déclarés** par un administrateur peuvent apparaître en « De : ».
- **CSRF** : jeton par session et contrôle de l'en-tête `Origin` sur chaque requête POST.
- **XSS** : gabarits échappés par défaut ; HTML des e-mails nettoyé par **liste blanche** (balises, attributs, styles, protocoles) à l'enregistrement et à la validation ; aperçus affichés dans un cadre isolé (`sandbox`, aucun script autorisé) ; Content-Security-Policy stricte.
- **Liens suivis** : la redirection ne vise que les URL enregistrées à la validation (pas de redirection ouverte) ; jetons de suivi aléatoires (144 bits), stockés uniquement sous forme d'empreinte.
- **En-têtes e-mail** : objet et nom d'expéditeur sans retour à la ligne (contrainte en base), accès fichiers et URL désactivés dans le moteur d'envoi.
- **Intégrité garantie par la base** : transitions de statut autorisées, contenu figé après validation, destinataires déjà envoyés non supprimables, doublons impossibles, quotas sérialisés.
- **Traçabilité** : journal d'audit (connexions, envois, exports, désinscriptions) et historique automatique de chaque modification (valeur avant/après), tous deux en ajout seul.
- **RGPD** : consentement horodaté avec son origine, désinscription en un clic, liste d'exclusion, aucune adresse IP conservée pour le suivi, export complet des données.
- **Supabase** : toutes les tables sont fermées à l'API publique (RLS sans politique + `REVOKE`), y compris celles créées par les migrations futures.
- **Exports** : neutralisation des formules dans les CSV (injection CSV).

### Délivrabilité (à faire une fois chez votre hébergeur de domaine)

1. **SPF** : autorisez votre fournisseur SMTP dans l'enregistrement TXT du domaine.
2. **DKIM** : activez la signature chez votre fournisseur (ou renseignez `DKIM_DOMAIN`, `DKIM_SELECTOR`, `DKIM_PRIVATE_KEY`).
3. **DMARC** : publiez au moins `v=DMARC1; p=none; rua=mailto:dmarc@votre-domaine.be`.
4. Respectez les quotas de votre fournisseur (Paramètres › Cadence d'envoi) et n'envoyez qu'aux contacts ayant consenti.

## Développement local

Prérequis : **Node.js 24 ou plus récent**. Une base Postgres locale est fournie (PGlite, rien à installer).

```powershell
npm install
```

```powershell
npm run db:local  # terminal 1 : Postgres local sur le port 5434
```

Dans un second terminal, avec `.env` contenant `DATABASE_URL=postgres://postgres@127.0.0.1:5434/postgres` et `DATABASE_POOL_MAX=1` :

```powershell
npm run seed      # tables + données de démonstration (facultatif)
```

```powershell
npm start         # http://localhost:3000
```

Comptes de démonstration créés par `npm run seed` : `demo@emailing.test` (administrateur), `responsable@emailing.test`, `redacteur@emailing.test`. Le mot de passe est défini dans [src/db/seed.ts](src/db/seed.ts) (variable `DEMO_PASSWORD`). Sans SMTP, chaque e-mail est écrit dans `data/outbox/*.eml` : rien ne part réellement.

```powershell
npm run typecheck  # vérification TypeScript
```

```powershell
npm test           # tests unitaires + test de bout en bout sur une vraie base Postgres
```

Architecture : Node.js (TypeScript), Express 5 et PostgreSQL (Supabase) via `postgres`, nodemailer pour l'envoi, sanitize-html pour le nettoyage. Le rendu se fait côté serveur, sans framework front-end. Sur Vercel, l'application compilée (`dist/`) est servie par une seule fonction (`api/index.js`).

```
src/
  app.ts             en-têtes de sécurité, routes, tâche planifiée /taches/envoi
  config.ts          configuration (.env)
  db/                accès base, migrations, planification Supabase, démo, création d'administrateur
  lib/               sécurité, authentification, nettoyage HTML, rendu des e-mails, envoi SMTP, stockage
  services/          campagnes (cycle de vie), ciblage des destinataires, moteur d'envoi
  routes/            un fichier par module (campagnes, suivi public, contacts, modèles, administration…)
  views/             mise en page et composants (identiques à Socius)
public/              CSS, JavaScript (éditeur visuel, envoi par lots)
supabase/migrations/ schéma SQL
test/                tests unitaires et de bout en bout
```
