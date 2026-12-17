import { Router, type Request, type Response } from 'express';
import { all, get, run } from '../db/index.ts';
import { audit, can, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { fmtDateTime } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { buildMessage, SAMPLE_RECIPIENT, VARIABLES } from '../lib/render.ts';
import { sanitizeEmailHtml } from '../lib/sanitize.ts';
import { Form } from '../lib/validate.ts';
import { appPage } from '../views/layout.ts';
import { btn, card, csrf, empty, field, icon, input, pageHeader, postBtn } from '../views/ui.ts';

/** Modèles d'e-mail réutilisables (point de départ des nouvelles campagnes). */
const r = Router();

interface Template { id: number; name: string; subject: string; preheader: string; body_html: string; bg_color: string; created_at: string; updated_at: string }

const load = async (id: unknown): Promise<Template> => {
  const n = Number(id);
  const t = Number.isInteger(n) && n > 0 ? await get<Template>('SELECT * FROM email_templates WHERE id = ?', n) : undefined;
  if (!t) throw new NotFoundError('Modèle');
  return t;
};

r.get('/', requirePerm('mailing:read'), async (req, res) => {
  const rows = await all<Template>('SELECT * FROM email_templates ORDER BY updated_at DESC');
  res.send(appPage(req, res, 'Modèles', html`
    ${pageHeader('Modèles d’e-mail', { subtitle: 'Mises en page réutilisables pour démarrer une campagne en quelques clics.', actions: can(req.user, 'mailing:write') ? btn('Nouveau modèle', '/modeles/nouveau', { icon: 'plus', tone: 'primary' }) : '' })}
    ${rows.length ? html`<div class="tpl-grid">${rows.map((t) => html`<article class="tpl-card">
        <a class="tpl-thumb" href="/modeles/${t.id}"><iframe src="/modeles/${t.id}/apercu" title="${t.name}" sandbox loading="lazy" tabindex="-1"></iframe></a>
        <div class="tpl-body"><a href="/modeles/${t.id}"><strong>${t.name}</strong></a><span class="muted small">${t.subject || '(sans objet)'}</span><span class="muted small">Modifié le ${fmtDateTime(t.updated_at)}</span></div>
        ${can(req.user, 'mailing:write') ? html`<div class="tpl-actions">${btn('Utiliser', `/emailings/nouveau?modele=${t.id}`, { tone: 'primary', icon: 'send' })}${btn('Modifier', `/modeles/${t.id}`, { tone: 'ghost', icon: 'edit' })}</div>` : ''}
      </article>`)}</div>` : card('', empty('Aucun modèle', 'Créez un modèle, ou enregistrez une campagne existante comme modèle.'))}`));
});

function form(req: Request, res: Response, t: Partial<Template>, errors: Record<string, string> = {}): string {
  return appPage(req, res, t.id ? t.name ?? 'Modèle' : 'Nouveau modèle', html`
    ${pageHeader(t.id ? `Modèle : ${t.name}` : 'Nouveau modèle', { crumbs: [['Modèles', '/modeles']],
      actions: t.id && can(req.user, 'mailing:write') ? html`${btn('Créer une campagne', `/emailings/nouveau?modele=${t.id}`, { icon: 'send', tone: 'primary' })}${postBtn(req, `/modeles/${t.id}/supprimer`, '', { tone: 'ghost', icon: 'trash', confirm: 'Supprimer ce modèle ?' })}` : '' })}
    ${Object.keys(errors).length ? html`<div class="flash flash-error">${icon('alert')}<span>${Object.values(errors)[0]}</span></div>` : ''}
    <form method="post" action="${t.id ? `/modeles/${t.id}` : '/modeles/nouveau'}" class="stack" data-unsaved>${csrf(req)}
      <div class="card card-body grid-3">
        ${field('Nom du modèle', input('name', t.name, { required: true, maxlength: 120 }), { required: true, error: errors.name })}
        ${field('Objet proposé', input('subject', t.subject, { maxlength: 200 }))}
        ${field('Couleur de fond', input('bg_color', t.bg_color ?? '#f4f5f7', { type: 'color' }))}
      </div>
      <div class="card card-body">${field('Texte d’aperçu', input('preheader', t.preheader, { maxlength: 250 }))}</div>
      <div class="card"><header class="card-head"><h2>Contenu</h2></header><div class="card-body">
        <textarea name="body_html" id="f-body_html" rows="22" maxlength="500000" class="code-area" data-editor data-vars="${JSON.stringify(VARIABLES)}" data-upload="/media">${t.body_html ?? ''}</textarea>
      </div></div>
      ${can(req.user, 'mailing:write') ? html`<div class="form-actions sticky"><button class="btn btn-primary" type="submit">${icon('check')}Enregistrer le modèle</button><a class="btn btn-ghost" href="/modeles">Annuler</a></div>` : ''}
    </form>`, { scripts: ['editor.js'] });
}

const parse = (f: Form) => ({
  name: f.line('name', { required: true, max: 120 }) ?? '',
  subject: f.line('subject', { max: 200 }) ?? '',
  preheader: f.line('preheader', { max: 250 }) ?? '',
  body_html: sanitizeEmailHtml(f.raw('body_html')),
  bg_color: f.color('bg_color', '#f4f5f7'),
});

r.get('/nouveau', requirePerm('mailing:write'), (req, res) => void res.send(form(req, res, {})));

r.post('/nouveau', requirePerm('mailing:write'), async (req, res) => {
  const f = new Form(req.body);
  const t = parse(f);
  if (!f.ok) return void res.status(400).send(form(req, res, t, f.errors));
  const id = (await run('INSERT INTO email_templates (name, subject, preheader, body_html, bg_color, created_by) VALUES (?, ?, ?, ?, ?, ?)', t.name, t.subject, t.preheader, t.body_html, t.bg_color, req.user!.id)).id;
  await audit(req, 'template.created', 'template', id);
  flash(res, 'success', 'Modèle enregistré.');
  res.redirect(`/modeles/${id}`);
});

r.get('/:id', requirePerm('mailing:read'), async (req, res) => void res.send(form(req, res, await load(req.params.id))));

r.get('/:id/apercu', requirePerm('mailing:read'), async (req, res) => {
  const t = await load(req.params.id);
  const msg = buildMessage({ id: 0, subject: t.subject, preheader: t.preheader, body_html: t.body_html, bg_color: t.bg_color, from_name: null, from_email: null, reply_to: null, errors_to: null, statutory: false, track_opens: false, track_clicks: false },
    SAMPLE_RECIPIENT, { token: null, signatureHtml: req.user!.signature_html });
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox");
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.type('html').send(msg.html);
});

r.post('/:id', requirePerm('mailing:write'), async (req, res) => {
  const existing = await load(req.params.id);
  const f = new Form(req.body);
  const t = parse(f);
  if (!f.ok) return void res.status(400).send(form(req, res, { ...t, id: existing.id }, f.errors));
  await run('UPDATE email_templates SET name = ?, subject = ?, preheader = ?, body_html = ?, bg_color = ? WHERE id = ?', t.name, t.subject, t.preheader, t.body_html, t.bg_color, existing.id);
  await audit(req, 'template.updated', 'template', existing.id);
  flash(res, 'success', 'Modèle enregistré.');
  res.redirect(`/modeles/${existing.id}`);
});

r.post('/:id/supprimer', requirePerm('mailing:write'), async (req, res) => {
  const t = await load(req.params.id);
  await run('DELETE FROM email_templates WHERE id = ?', t.id);
  await audit(req, 'template.deleted', 'template', t.id, { name: t.name });
  flash(res, 'success', 'Modèle supprimé.');
  res.redirect('/modeles');
});

export default r;
