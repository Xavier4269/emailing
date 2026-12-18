import sanitizeHtml from 'sanitize-html';

/**
 * Nettoyage du HTML des e-mails par liste blanche (balises, attributs, styles, protocoles).
 * Tout le reste est supprimé : scripts, gestionnaires d'événements (onclick…), iframes, formulaires,
 * styles dangereux (url(), expression()), liens javascript:/data:.
 * Appliqué à l'enregistrement ET à la validation de chaque campagne, modèle et signature.
 */
const SAFE_VALUE = /^(?!.*(?:url|expression|javascript|vbscript|@import|behavior|-moz-binding)\s*[(:]).{0,200}$/i;
const STYLE_PROPS = [
  'color', 'background-color', 'font-size', 'font-weight', 'font-style', 'font-family', 'text-align', 'text-decoration',
  'text-transform', 'line-height', 'letter-spacing', 'vertical-align', 'white-space',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-color', 'border-width', 'border-style',
  'border-radius', 'border-collapse', 'width', 'max-width', 'min-width', 'height', 'max-height', 'display',
];
const allowedStyles = Object.fromEntries(STYLE_PROPS.map((p) => [p, [SAFE_VALUE]]));

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'h1', 'h2', 'h3', 'h4', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'sup', 'sub', 'small',
    'a', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'img', 'div', 'span', 'center',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'target', 'style'],
    img: ['src', 'alt', 'title', 'width', 'height', 'style'],
    table: ['width', 'align', 'cellpadding', 'cellspacing', 'border', 'bgcolor', 'role', 'style'],
    td: ['colspan', 'rowspan', 'align', 'valign', 'width', 'bgcolor', 'style'],
    th: ['colspan', 'rowspan', 'align', 'valign', 'width', 'bgcolor', 'style'],
    '*': ['style', 'align', 'dir'],
  },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesByTag: { img: ['http', 'https'] },
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: false,
  allowedStyles: { '*': allowedStyles },
  disallowedTagsMode: 'discard',
  enforceHtmlBoundary: true,
  transformTags: {
    // target="_blank" sans fuite de la page d'origine
    a: (tagName, attribs) => ({ tagName, attribs: attribs.target ? { ...attribs, target: '_blank' } : attribs }),
  },
};

export function sanitizeEmailHtml(input: string): string {
  return sanitizeHtml(String(input ?? '').slice(0, 500_000), OPTIONS).trim();
}

/** Texte brut : supprime toute balise. */
export const stripTags = (input: string): string => sanitizeHtml(String(input ?? ''), { allowedTags: [], allowedAttributes: {} });
