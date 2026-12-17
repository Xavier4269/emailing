import { config } from '../config.ts';
import { settings } from '../db/index.ts';
import { escapeHtml } from './html.ts';

/**
 * Construction des e-mails : personnalisation, suivi des liens, enveloppe HTML compatible
 * avec les messageries (tableaux, styles en ligne), version texte et en-têtes de désinscription.
 */

// ---------------------------------------------------------------------------
// Variables de personnalisation
// ---------------------------------------------------------------------------
export const VARIABLES: [string, string][] = [
  ['prenom', 'Prénom du destinataire'],
  ['nom', 'Nom du destinataire'],
  ['nom_complet', 'Prénom et nom'],
  ['email', 'Adresse e-mail du destinataire'],
  ['organisation', 'Organisation du destinataire'],
  ['civilite', 'Civilité (contacts) ou colonne autre1'],
  ['fonction', 'Fonction (contacts) ou colonne autre2'],
  ['ville', 'Ville (contacts) ou colonne autre3'],
  ['autre1', 'Champ libre n°1 (import CSV)'],
  ['autre2', 'Champ libre n°2'],
  ['autre3', 'Champ libre n°3'],
  ['autre4', 'Champ libre n°4'],
  ['signature', 'Signature de l’auteur de la campagne'],
  ['organisation_expeditrice', 'Nom de votre organisation'],
  ['date', 'Date du jour'],
  ['lien_desinscription', 'Lien de désinscription'],
  ['lien_navigateur', 'Lien « voir dans le navigateur »'],
];

/** Alias des substitutions Dolibarr (__FIRSTNAME__…) pour reprendre des modèles existants. */
const DOLIBARR_ALIASES: Record<string, string> = {
  FIRSTNAME: 'prenom', LASTNAME: 'nom', EMAIL: 'email', OTHER1: 'autre1', OTHER2: 'autre2', OTHER3: 'autre3', OTHER4: 'autre4',
  USER_SIGNATURE: 'signature', UNSUBSCRIBE: 'lien_desinscription', UNSUBSCRIBE_URL: 'lien_desinscription', ONLINE_LINK: 'lien_navigateur',
  MYCOMPANY_NAME: 'organisation_expeditrice', THIRDPARTY_NAME: 'organisation',
};

export interface RecipientData {
  id: number;
  email: string;
  first_name: string | null;
  last_name: string | null;
  organisation: string | null;
  other1: string | null;
  other2: string | null;
  other3: string | null;
  other4: string | null;
}

export interface MailingData {
  id: number;
  subject: string;
  preheader: string;
  body_html: string;
  bg_color: string;
  from_name: string | null;
  from_email: string | null;
  reply_to: string | null;
  errors_to: string | null;
  statutory: boolean;
  track_opens: boolean;
  track_clicks: boolean;
}

export type Mode = 'html' | 'text' | 'url';

const enc = (v: string, mode: Mode) => (mode === 'html' ? escapeHtml(v) : mode === 'url' ? encodeURIComponent(v) : v);

/** Remplace {{variable}} et __VARIABLE__ ; les valeurs sont échappées selon le contexte. */
export function personalize(tpl: string, vars: Record<string, string>, mode: Mode): string {
  return tpl
    .replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (m, k: string) => {
      const v = vars[k.toLowerCase()];
      return v === undefined ? m : k.toLowerCase().startsWith('lien_') || k.toLowerCase() === 'signature' ? v : enc(v, mode);
    })
    .replace(/__([A-Z0-9_]+)__/g, (m, k: string) => {
      const key = DOLIBARR_ALIASES[k];
      const v = key ? vars[key] : undefined;
      return v === undefined ? m : key!.startsWith('lien_') || key === 'signature' ? v : enc(v, mode);
    });
}

export function recipientVars(r: RecipientData): Record<string, string> {
  const s = settings();
  const full = [r.first_name, r.last_name].filter(Boolean).join(' ');
  return {
    prenom: r.first_name ?? '', nom: r.last_name ?? '', nom_complet: full, email: r.email, organisation: r.organisation ?? '',
    civilite: r.other1 ?? '', fonction: r.other2 ?? '', ville: r.other3 ?? '',
    autre1: r.other1 ?? '', autre2: r.other2 ?? '', autre3: r.other3 ?? '', autre4: r.other4 ?? '',
    organisation_expeditrice: s.org_name, date: new Date().toLocaleDateString('fr-BE', { timeZone: 'Europe/Brussels' }),
  };
}

// ---------------------------------------------------------------------------
// Liens suivis
// ---------------------------------------------------------------------------
const decodeAttr = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const HREF_RE = /(<a\b[^>]*?\shref=")([^"]*)(")/gi;

/** URL http(s) des liens du message, dans l'ordre, sans doublon. */
export function extractLinks(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(HREF_RE)) {
    const url = decodeAttr(m[2]).trim();
    if (/^https?:\/\//i.test(url) && url.length <= 2000 && !out.includes(url)) out.push(url);
  }
  return out;
}

/** Remplace les liens connus par des liens de redirection suivis. */
export function rewriteLinks(html: string, links: Map<string, number>, makeUrl: (linkId: number) => string): string {
  return html.replace(HREF_RE, (all, a: string, href: string, b: string) => {
    const id = links.get(decodeAttr(href).trim());
    return id ? `${a}${escapeHtml(makeUrl(id))}${b}` : all;
  });
}

/** Dernier contrôle : tout lien qui n'est pas http(s), mailto ou tel devient inerte. */
export function finalizeHrefs(html: string): string {
  return html.replace(/(\s(?:href|src)=")([^"]*)(")/gi, (all, a: string, v: string, b: string) =>
    /^(https?:|mailto:|tel:|#)/i.test(decodeAttr(v).trim()) ? all : `${a}#${b}`);
}

// ---------------------------------------------------------------------------
// Version texte
// ---------------------------------------------------------------------------
export function htmlToText(html: string): string {
  return decodeAttr(
    html
      .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
      .replace(/<div style="display:none[^>]*>[\s\S]*?<\/div>/i, '')
      .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => {
        const t = text.replace(/<[^>]+>/g, '').trim();
        const u = decodeAttr(href);
        return !t || t === u || u.startsWith('#') ? u : `${t} (${u})`;
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n • ')
      .replace(/<\/(p|div|h[1-6]|tr|table|blockquote|ul|ol)>/gi, '\n\n')
      .replace(/<hr[^>]*>/gi, '\n----------\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' '),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// Message complet
// ---------------------------------------------------------------------------
export interface BuildOpts {
  /** Jeton de suivi du destinataire (null : test ou aperçu, sans suivi). */
  token: string | null;
  links?: Map<string, number>;
  signatureHtml?: string;
  /** Rendu « voir dans le navigateur » : sans pixel ni texte d'aperçu. */
  web?: boolean;
}

export interface BuiltMessage {
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  unsubscribeUrl: string;
}

export const trackingUrls = (token: string) => ({
  open: `${config.baseUrl}/t/o/${token}`,
  view: `${config.baseUrl}/v/${token}`,
  unsubscribe: `${config.baseUrl}/u/${token}`,
  click: (linkId: number) => `${config.baseUrl}/t/c/${token}/${linkId}`,
});

export function buildMessage(m: MailingData, r: RecipientData, opts: BuildOpts): BuiltMessage {
  const s = settings();
  const urls = opts.token ? trackingUrls(opts.token) : null;
  const unsubscribeUrl = urls?.unsubscribe ?? `${config.baseUrl}/u/test`;
  const viewUrl = urls?.view ?? '#';
  const vars = {
    ...recipientVars(r),
    signature: opts.signatureHtml ?? '',
    lien_desinscription: unsubscribeUrl,
    lien_navigateur: viewUrl,
  };

  let body = m.body_html;
  if (urls && m.track_clicks && opts.links?.size) body = rewriteLinks(body, opts.links, urls.click);
  body = finalizeHrefs(personalize(body, vars, 'html'));
  const subject = personalize(m.subject, vars, 'text').replace(/[\r\n]+/g, ' ').slice(0, 250);
  const preheader = personalize(m.preheader || '', vars, 'text');

  const address = [s.org_address, [s.org_postal_code, s.org_city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const reason = m.statutory
    ? `Communication statutaire de ${s.org_name}, adressée à tous les destinataires concernés.`
    : `Vous recevez cet e-mail car vous êtes en relation avec ${s.org_name}.`;
  const bg = /^#[0-9a-fA-F]{6}$/.test(m.bg_color) ? m.bg_color : '#f4f5f7';
  const accent = /^#[0-9a-fA-F]{6}$/.test(s.org_color) ? s.org_color : '#4f46e5';
  const font = 'font-family:Arial,Helvetica,sans-serif';

  const html = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(subject)}</title>
<style>body{margin:0;padding:0}img{max-width:100%;height:auto;border:0}a{color:${accent}}h1{font-size:24px;line-height:1.25;margin:0 0 14px}h2{font-size:19px;line-height:1.3;margin:22px 0 10px}h3{font-size:16px;margin:18px 0 8px}p{margin:0 0 14px}ul,ol{margin:0 0 14px;padding-left:22px}blockquote{margin:0 0 14px;padding:4px 0 4px 14px;border-left:3px solid #d1d5db;color:#4b5563}@media (max-width:620px){.wrap{padding:20px 18px!important}}</style>
</head><body style="margin:0;padding:0;background-color:${bg}">
${!opts.web && preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all">${escapeHtml(preheader)}${'&#847;&zwnj;&nbsp;'.repeat(30)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${bg}"><tr><td align="center" style="padding:20px 12px">
${!opts.web && urls ? `<p style="margin:0 0 10px;${font};font-size:12px;color:#6b7280">Le message ne s’affiche pas correctement ? <a href="${escapeHtml(viewUrl)}" style="color:#6b7280">Voir dans le navigateur</a></p>` : ''}
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border-radius:8px">
<tr><td class="wrap" style="padding:32px 36px;${font};font-size:15px;line-height:1.6;color:#1f2937">${body}</td></tr>
</table>
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">
<tr><td style="padding:18px 24px;${font};font-size:12px;line-height:1.55;color:#6b7280;text-align:center">
<strong style="color:#374151">${escapeHtml(s.org_name)}</strong>${address ? ` · ${escapeHtml(address)}` : ''}<br>
${s.footer_text ? `${escapeHtml(s.footer_text)}<br>` : ''}${escapeHtml(reason)}<br>
<a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280">Se désinscrire</a>${s.org_website ? ` · <a href="${escapeHtml(s.org_website)}" style="color:#6b7280">${escapeHtml(s.org_website.replace(/^https?:\/\//, ''))}</a>` : ''}
</td></tr></table>
</td></tr></table>
${!opts.web && urls && m.track_opens ? `<img src="${escapeHtml(urls.open)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">` : ''}
</body></html>`;

  const text = `${htmlToText(body)}\n\n--\n${s.org_name}${address ? `\n${address}` : ''}\n${reason}\nSe désinscrire : ${unsubscribeUrl}${urls ? `\nVoir dans le navigateur : ${viewUrl}` : ''}`;

  const headers: Record<string, string> = {
    'List-Unsubscribe': `<${unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    Precedence: 'bulk',
    'X-Auto-Response-Suppress': 'OOF, AutoReply',
    'X-Mailing-Id': String(m.id),
  };
  return { subject, html, text, headers, unsubscribeUrl };
}

/** Données fictives pour un aperçu ou un test sans destinataire. */
export const SAMPLE_RECIPIENT: RecipientData = {
  id: 0, email: 'prenom.nom@example.org', first_name: 'Camille', last_name: 'Dupont', organisation: 'Organisation exemple',
  other1: 'Madame', other2: 'Directrice', other3: 'Bruxelles', other4: '',
};
