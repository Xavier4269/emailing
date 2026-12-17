const numFmt = new Intl.NumberFormat('fr-BE');

export const num = (n: number | null | undefined): string => numFmt.format(n ?? 0);
/** Pourcentage arrondi à une décimale : « 42,5 % ». */
export const pct = (part: number, total: number): string => (total ? `${numFmt.format(Math.round((part / total) * 1000) / 10)} %` : '—');
export const ratio = (part: number, total: number): number => (total ? part / total : 0);

export function bytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${numFmt.format(Math.round(n / 102.4) / 10)} Ko`;
  return `${numFmt.format(Math.round(n / 104857.6) / 10)} Mo`;
}

// ---------------------------------------------------------------------------
// Dates. Les horodatages sont des chaînes ISO 8601 UTC (renvoyées ainsi par la base).
// ---------------------------------------------------------------------------
const pad = (n: number) => String(n).padStart(2, '0');

/** Horodatage ISO UTC, éventuellement décalé (ms). Comparable lexicographiquement. */
export const isoNow = (offsetMs = 0): string => new Date(Date.now() + offsetMs).toISOString();

export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const TZ = 'Europe/Brussels';

/** Horodatage UTC -> date/heure locale (Europe/Brussels). */
export function fmtDateTime(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(/[zZ]|[+-]\d\d(:?\d\d)?$/.test(value) || !value.includes(':') ? value : `${value.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('fr-BE', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short' });
}

export function fmtDate(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value.length === 10 ? `${value}T12:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('fr-BE', { timeZone: TZ });
}

/** Valeur pour un champ <input type="datetime-local"> (heure de Bruxelles). */
export function toLocalInput(value: string | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('fr-BE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(d).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** « AAAA-MM-JJTHH:MM » saisi en heure de Bruxelles -> ISO UTC. Null si invalide. */
export function fromLocalInput(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const asUtc = new Date(`${value}:00Z`);
  if (Number.isNaN(asUtc.getTime())) return null;
  // Décalage de Bruxelles à cet instant (gère l'heure d'été)
  const local = new Date(asUtc.toLocaleString('en-US', { timeZone: TZ }));
  const utc = new Date(asUtc.toLocaleString('en-US', { timeZone: 'UTC' }));
  return new Date(asUtc.getTime() - (local.getTime() - utc.getTime())).toISOString();
}

const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
export const monthLabel = (ym: string): string => {
  const [y, m] = ym.split('-');
  return `${MONTHS[Number(m) - 1]} ${y.slice(2)}`;
};

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}

export const COUNTRIES: Record<string, string> = {
  BE: 'Belgique', FR: 'France', LU: 'Luxembourg', NL: 'Pays-Bas', DE: 'Allemagne', CH: 'Suisse',
  IT: 'Italie', ES: 'Espagne', PT: 'Portugal', GB: 'Royaume-Uni', MA: 'Maroc', CD: 'RD Congo', CA: 'Canada', OTHER: 'Autre',
};

export const LANGS: Record<string, string> = { fr: 'Français', nl: 'Néerlandais', en: 'Anglais', de: 'Allemand' };
