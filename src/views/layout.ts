import type { Request, Response } from 'express';
import { can, readFlash, ROLE_LABELS, type Perm } from '../lib/auth.ts';
import { html, raw, safeColor, type SafeHtml } from '../lib/html.ts';
import { initials } from '../lib/format.ts';
import { settings } from '../db/index.ts';
import { csrf, icon } from './ui.ts';
import { profileMenu, spaceBanner, type Space, type SpaceKey } from './spaces.ts';
import { botidScriptTag } from '../lib/botid.ts';

type NavItem = { label: string; href: string; icon: string; perm?: Perm; count?: 'active' | 'drafts' };

const NAV: { title: string; items: NavItem[] }[] = [
  {
    title: 'Pilotage',
    items: [{ label: 'Tableau de bord', href: '/', icon: 'home' }],
  },
  {
    title: 'E-mailing',
    items: [
      { label: 'Campagnes', href: '/emailings', icon: 'mail', perm: 'mailing:read', count: 'active' },
      { label: 'Modèles', href: '/modeles', icon: 'template', perm: 'mailing:read' },
      { label: 'Statistiques', href: '/statistiques', icon: 'chart', perm: 'mailing:read' },
    ],
  },
  {
    title: 'Destinataires',
    items: [
      { label: 'Contacts', href: '/contacts', icon: 'users', perm: 'contacts:read' },
      { label: 'Organisations', href: '/organisations', icon: 'building', perm: 'contacts:read' },
      { label: 'Catégories', href: '/categories', icon: 'tag', perm: 'contacts:read' },
      { label: 'Liste d’exclusion', href: '/exclusions', icon: 'ban', perm: 'contacts:read' },
    ],
  },
  {
    title: 'Administration',
    items: [
      { label: 'Paramètres', href: '/parametres', icon: 'sliders', perm: 'settings' },
      { label: 'Expéditeurs', href: '/expediteurs', icon: 'send', perm: 'settings' },
      { label: 'Utilisateurs', href: '/utilisateurs', icon: 'shield', perm: 'users' },
      { label: "Journal d'audit", href: '/audit', icon: 'lock', perm: 'audit' },
      { label: 'Journal des e-mails', href: '/journal', icon: 'inbox', perm: 'settings' },
    ],
  },
];

function head(title: string, org: Record<string, string>, scripts: string[] = []): SafeHtml {
  return html`<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${title} · ${org.org_name}</title>
  <link rel="stylesheet" href="/static/app.css?v=2">
  <link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
  <script src="/static/app.js?v=2" defer></script>
  ${raw(botidScriptTag())}
  ${scripts.map((s) => html`<script src="/static/${s}" defer></script>`)}
</head>`;
}

function flashBox(req: Request, res: Response): SafeHtml {
  const f = readFlash(req, res);
  if (!f) return html``;
  return html`<div class="flash flash-${f.type}" role="status">${icon(f.type === 'error' ? 'alert' : 'check')}<span>${f.text}</span><button type="button" class="flash-close" data-dismiss aria-label="Fermer">${icon('x')}</button></div>`;
}

function isActive(req: Request, href: string): boolean {
  const p = req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';
  if (href === '/') return p === '/';
  return p === href || p.startsWith(`${href}/`);
}

/** Page de l'espace de gestion (barre latérale). */
// ---------------------------------------------------------------------------
// Sélecteur d'espace (menu du profil)
// ---------------------------------------------------------------------------
// Pas d'espace personnel : le sélecteur relie l'espace de travail et l'administration.
const ADMIN_PATHS = ['/parametres', '/expediteurs', '/utilisateurs', '/audit', '/journal'];

function userSpaces(req: Request): Space[] {
  const user = req.user!;
  const spaces: Space[] = [{ key: 'gestion', label: 'Espace e-mailing', hint: 'Campagnes, modèles, destinataires', href: '/', icon: 'layers' }];
  if (can(user, 'settings') || can(user, 'users')) {
    spaces.push({ key: 'admin', label: 'Administration', hint: 'Paramètres, utilisateurs, journaux', href: can(user, 'settings') ? '/parametres' : '/utilisateurs', icon: 'shield' });
  }
  return spaces;
}

function currentSpace(req: Request): SpaceKey {
  const p = req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';
  return ADMIN_PATHS.some((a) => p === a || p.startsWith(`${a}/`)) ? 'admin' : 'gestion';
}

/** Menu du profil (comptes qui ont au moins deux espaces), sinon le lien habituel vers le compte. */
function meBlock(req: Request, spaces: Space[], space: SpaceKey): SafeHtml {
  const user = req.user!;
  if (spaces.length < 2) {
    return html`<a class="me" href="/compte/securite">
        <span class="avatar">${initials(user.name)}</span>
        <span class="me-text"><strong>${user.name}</strong><small>${ROLE_LABELS[user.role]}</small></span>
      </a>`;
  }
  return profileMenu(req, {
    name: user.name, role: ROLE_LABELS[user.role], avatar: html`<span class="avatar">${initials(user.name)}</span>`,
    spaces, current: space, placement: 'up',
    links: [{ label: 'Mon compte et sécurité', href: '/compte/securite', icon: 'lock' }],
  });
}

export function appPage(req: Request, res: Response, title: string, body: unknown, opts: { scripts?: string[] } = {}): string {
  const org = settings();
  const user = req.user!;
  const spaces = userSpaces(req);
  const space = currentSpace(req);
  const nav = NAV.map((g) => {
    const items = g.items.filter((i) => !i.perm || can(user, i.perm));
    if (!items.length) return '';
    return html`<div class="nav-group"><span class="nav-title">${g.title}</span>
      ${items.map((i) => {
        const n = i.count ? (req.navCounts?.[i.count] ?? 0) : 0;
        return html`<a href="${i.href}" class="nav-item ${isActive(req, i.href) ? 'active' : ''}">${icon(i.icon)}<span>${i.label}</span>${n ? html`<b class="nav-count" title="Campagnes en cours, programmées ou en pause">${n}</b>` : ''}</a>`;
      })}</div>`;
  });

  return '<!doctype html>' + html`<html lang="fr" style="--accent:${safeColor(org.org_color, '#4f46e5')}">
${head(title, org, opts.scripts)}
<body class="app">
  <aside class="sidebar" id="sidebar">
    <a class="brand" href="/">
      <span class="brand-logo">${initials(org.org_name) || 'E'}</span>
      <span class="brand-text"><strong>${org.org_name}</strong><small>E-mailing</small></span>
    </a>
    <nav class="nav">${nav}</nav>
    <div class="sidebar-foot">
      ${meBlock(req, spaces, space)}
      <form method="post" action="/deconnexion">${csrf(req)}<button class="icon-btn" title="Se déconnecter" aria-label="Se déconnecter">${icon('logout')}</button></form>
    </div>
  </aside>
  <div class="main">
    ${spaceBanner(req, spaces, space, 'gestion')}
    <header class="topbar">
      <button class="icon-btn mobile-only" type="button" data-toggle-sidebar aria-label="Menu">${icon('menu')}</button>
      ${can(user, 'contacts:read')
        ? html`<form class="search" action="/contacts" method="get" role="search">${icon('search')}<input name="q" type="search" placeholder="Rechercher un contact (nom, e-mail, organisation)…" maxlength="100" aria-label="Rechercher"></form>`
        : html`<div></div>`}
      <div class="topbar-actions">
        ${can(user, 'mailing:write') ? html`<a class="btn btn-primary btn-sm" href="/emailings/nouveau">${icon('plus')}<span>Nouvelle campagne</span></a>` : ''}
      </div>
    </header>
    <main class="content">
      ${flashBox(req, res)}
      ${body}
    </main>
  </div>
</body>
</html>`.value;
}

/** Pages publiques (désinscription, message dans le navigateur). */
export function publicPage(req: Request, res: Response, title: string, body: unknown): string {
  const org = settings();
  return '<!doctype html>' + html`<html lang="fr" style="--accent:${safeColor(org.org_color, '#4f46e5')}">
${head(title, org)}
<body class="public">
  <header class="public-head">
    <span class="brand"><span class="brand-logo">${initials(org.org_name) || 'E'}</span><span class="brand-text"><strong>${org.org_name}</strong><small>Préférences e-mail</small></span></span>
  </header>
  <main class="public-main">
    ${flashBox(req, res)}
    ${body}
  </main>
  <footer class="public-foot">
    <span>${org.org_name}${org.org_city ? ` · ${org.org_city}` : ''}</span>
    ${org.org_website ? html`<a href="${/^https?:\/\//.test(org.org_website) ? org.org_website : '#'}" rel="noopener">${org.org_website.replace(/^https?:\/\//, '')}</a>` : ''}
  </footer>
</body>
</html>`.value;
}

/** Pages d'authentification (carte centrée). */
export function authPage(req: Request, res: Response, title: string, body: unknown): string {
  const org = settings();
  return '<!doctype html>' + html`<html lang="fr" style="--accent:${safeColor(org.org_color, '#4f46e5')}">
${head(title, org)}
<body class="auth">
  <main class="auth-box">
    <div class="auth-brand"><span class="brand-logo lg">${initials(org.org_name) || 'E'}</span><strong>${org.org_name}</strong></div>
    ${flashBox(req, res)}
    ${body}
  </main>
  <p class="auth-foot">${icon('lock')} Connexion chiffrée · Socius E-mailing</p>
</body>
</html>`.value;
}

export { raw };
