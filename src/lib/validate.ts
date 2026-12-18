export const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-zA-Z]{2,}$/;

/** Adresse e-mail normalisée (minuscules) ou null si invalide. */
export function normEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const e = v.trim().replace(/^mailto:/i, '').toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

/** Liste d'adresses séparées par virgule, point-virgule, espace ou retour à la ligne. */
export function parseEmailList(v: string, max = 50): { emails: string[]; invalid: string[] } {
  const emails: string[] = [];
  const invalid: string[] = [];
  for (const part of v.split(/[\s,;]+/).filter(Boolean).slice(0, max * 4)) {
    const e = normEmail(part);
    if (!e) invalid.push(part.slice(0, 80));
    else if (!emails.includes(e)) emails.push(e);
  }
  return { emails: emails.slice(0, max), invalid };
}

type Opts = { required?: boolean; max?: number; label?: string };

/** Lecture et validation des champs d'un formulaire (req.body). */
export class Form {
  readonly body: Record<string, unknown>;
  readonly errors: Record<string, string> = {};

  constructor(body: unknown) {
    this.body = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }

  get ok(): boolean {
    return Object.keys(this.errors).length === 0;
  }

  raw(key: string): string {
    const v = this.body[key];
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : '';
    return typeof v === 'string' ? v : '';
  }

  list(key: string): string[] {
    const v = this.body[key];
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    return typeof v === 'string' ? [v] : [];
  }

  ids(key: string): number[] {
    return [...new Set(this.list(key).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  }

  error(key: string, message: string): void {
    this.errors[key] ??= message;
  }

  text(key: string, opts: Opts = {}): string | null {
    const v = this.raw(key).replace(/\u0000/g, '').trim();
    const max = opts.max ?? 200;
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    if (v.length > max) this.error(key, `${max} caractères maximum.`);
    return v.slice(0, max);
  }

  /** Texte sur une seule ligne (objet, nom d'expéditeur : aucun retour à la ligne possible). */
  line(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, opts);
    return v ? v.replace(/[\r\n\t]+/g, ' ') : v;
  }

  email(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, { ...opts, max: 254 });
    if (v && !EMAIL_RE.test(v)) this.error(key, 'Adresse e-mail invalide.');
    return v ? v.toLowerCase() : null;
  }

  int(key: string, opts: Opts & { min?: number; max?: number } = {}): number | null {
    const v = this.raw(key).trim();
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    const n = Number(v);
    if (!Number.isInteger(n)) {
      this.error(key, 'Nombre entier attendu.');
      return null;
    }
    if (opts.min !== undefined && n < opts.min) this.error(key, `Minimum ${opts.min}.`);
    if (opts.max !== undefined && n > opts.max) this.error(key, `Maximum ${opts.max}.`);
    return n;
  }

  bool(key: string): boolean {
    const v = this.raw(key);
    return v === '1' || v === 'on' || v === 'true';
  }

  oneOf<T extends string>(key: string, values: readonly T[], opts: Opts = {}): T | null {
    const v = this.raw(key).trim();
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    if (!(values as readonly string[]).includes(v)) {
      this.error(key, 'Valeur invalide.');
      return null;
    }
    return v as T;
  }

  color(key: string, fallback = '#6366f1'): string {
    const v = this.raw(key).trim();
    return /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : fallback;
  }

  url(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, { ...opts, max: opts.max ?? 300 });
    if (v && !/^https?:\/\/[^\s<>"]+$/i.test(v)) this.error(key, 'Adresse web invalide (https://…).');
    return v;
  }
}

export const toInt = (v: unknown, fallback = 0): number => {
  const n = Number(Array.isArray(v) ? v[0] : v);
  return Number.isInteger(n) ? n : fallback;
};

export const qs = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
