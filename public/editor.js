// Socius E-mailing — éditeur visuel (WYSIWYG) avec mode HTML.
// Amélioration progressive : sans JavaScript, le champ HTML reste utilisable tel quel.
// Le contenu est toujours nettoyé côté serveur (liste blanche) : l'éditeur ne fait pas foi.
(function () {
  'use strict';
  var ta = document.querySelector('textarea[data-editor]');
  if (!ta || !document.execCommand) return;

  var vars = [];
  try { vars = JSON.parse(ta.getAttribute('data-vars') || '[]'); } catch (e) { vars = []; }
  var uploadUrl = ta.getAttribute('data-upload');
  var csrfInput = ta.form && ta.form.querySelector('input[name=_csrf]');
  var csrf = csrfInput ? csrfInput.value : '';
  var accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#4f46e5';

  function el(tag, cls, attrs) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (attrs) Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    return n;
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function svg(path) {
    return '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';
  }

  var wrap = el('div', 'editor');
  var bar = el('div', 'editor-bar', { role: 'toolbar', 'aria-label': 'Mise en forme' });
  var area = el('div', 'editor-area', { contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Message', spellcheck: 'true' });
  var mode = 'visual';
  area.innerHTML = ta.value;
  ta.parentNode.insertBefore(wrap, ta);
  wrap.appendChild(bar);
  wrap.appendChild(area);
  wrap.appendChild(ta);
  ta.classList.add('editor-source');
  ta.hidden = true;

  try { document.execCommand('styleWithCSS', false, true); } catch (e) { /* ancien navigateur */ }

  function exec(cmd, value) {
    area.focus();
    document.execCommand(cmd, false, value === undefined ? null : value);
    sync();
  }
  function insertHtml(h) { exec('insertHTML', h); }
  function sync() {
    if (mode === 'visual') ta.value = area.innerHTML;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function askUrl(message, def) {
    var url = window.prompt(message, def || 'https://');
    if (!url) return null;
    url = url.trim();
    if (/^(https?:\/\/|mailto:|tel:)/i.test(url) || /^\{\{[a-z_]+\}\}$/.test(url)) return url;
    if (/^[\w.-]+\.[a-z]{2,}/i.test(url)) return 'https://' + url;
    window.alert('Adresse invalide : elle doit commencer par https://, mailto: ou tel:');
    return null;
  }

  function uploadImage() {
    var input = el('input', '', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp' });
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) { window.alert('Image trop lourde (2 Mo maximum).'); return; }
      var fd = new FormData();
      fd.append('_csrf', csrf);
      fd.append('file', file);
      wrap.classList.add('busy');
      fetch(uploadUrl, { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf, Accept: 'application/json' } })
        .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Échec de l’envoi'); return j; }); })
        .then(function (j) {
          var alt = window.prompt('Texte alternatif (décrit l’image si elle ne s’affiche pas) :', '') || '';
          insertHtml('<img src="' + esc(j.url) + '" alt="' + esc(alt) + '" style="max-width:100%;height:auto">');
        })
        .catch(function (e) { window.alert(e.message); })
        .then(function () { wrap.classList.remove('busy'); });
    });
    input.click();
  }

  var tools = [
    ['block', 'p', 'Paragraphe', 'P'],
    ['block', 'h1', 'Titre 1', 'H1'],
    ['block', 'h2', 'Titre 2', 'H2'],
    ['sep'],
    ['cmd', 'bold', 'Gras (Ctrl+B)', svg('<path d="M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z"/>')],
    ['cmd', 'italic', 'Italique (Ctrl+I)', svg('<path d="M10 5h8M6 19h8M14 5 10 19"/>')],
    ['cmd', 'underline', 'Souligné (Ctrl+U)', svg('<path d="M7 4v7a5 5 0 0 0 10 0V4M5 20h14"/>')],
    ['cmd', 'strikeThrough', 'Barré', svg('<path d="M5 12h14M16 6.5C15.3 5 13.8 4 12 4c-2.5 0-4 1.4-4 3.2 0 4.6 8.5 2.6 8.5 7.4 0 2-1.9 3.4-4.5 3.4-2 0-3.7-1-4.4-2.6"/>')],
    ['color', '', 'Couleur du texte', ''],
    ['sep'],
    ['cmd', 'insertUnorderedList', 'Liste à puces', svg('<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>')],
    ['cmd', 'insertOrderedList', 'Liste numérotée', svg('<path d="M10 6h10M10 12h10M10 18h10M4 5h1.5v4M4 9h3M4 15.5c0-.8.7-1.5 1.5-1.5s1.5.6 1.5 1.3c0 1.2-3 1.7-3 3.7h3"/>')],
    ['cmd', 'justifyLeft', 'Aligner à gauche', svg('<path d="M4 6h16M4 10h10M4 14h16M4 18h10"/>')],
    ['cmd', 'justifyCenter', 'Centrer', svg('<path d="M4 6h16M7 10h10M4 14h16M7 18h10"/>')],
    ['cmd', 'justifyRight', 'Aligner à droite', svg('<path d="M4 6h16M10 10h10M4 14h16M10 18h10"/>')],
    ['sep'],
    ['link', '', 'Insérer un lien', svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>')],
    ['cmd', 'unlink', 'Retirer le lien', svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7M4 4l16 16"/>')],
    ['button', '', 'Insérer un bouton', svg('<rect x="3" y="7" width="18" height="10" rx="3"/><path d="M8 12h8"/>')],
    ['image', '', 'Insérer une image', svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>')],
    ['cmd', 'insertHorizontalRule', 'Ligne de séparation', svg('<path d="M3 12h18"/>')],
    ['sep'],
    ['vars', '', 'Insérer une variable', ''],
    ['sep'],
    ['cmd', 'removeFormat', 'Effacer la mise en forme', svg('<path d="M6 4h12M12 4l-4 16M4 20l16-16"/>')],
    ['cmd', 'undo', 'Annuler (Ctrl+Z)', svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>')],
    ['cmd', 'redo', 'Rétablir', svg('<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>')],
    ['source', '', 'Afficher le code HTML', '&lt;/&gt;'],
  ];

  var sourceBtn;
  tools.forEach(function (t) {
    var kind = t[0];
    if (kind === 'sep') { bar.appendChild(el('span', 'editor-sep')); return; }
    if (kind === 'vars') {
      var sel = el('select', 'editor-vars', { title: t[2], 'aria-label': t[2] });
      sel.appendChild(new Option('{{ } Variable…', ''));
      vars.forEach(function (v) { sel.appendChild(new Option(v[1] + ' — {{' + v[0] + '}}', v[0])); });
      sel.addEventListener('change', function () {
        if (!sel.value) return;
        var token = '{{' + sel.value + '}}';
        if (mode === 'visual') exec('insertText', token);
        else { insertAtCursor(ta, token); sync(); }
        sel.value = '';
      });
      bar.appendChild(sel);
      return;
    }
    if (kind === 'color') {
      var color = el('input', 'editor-color', { type: 'color', value: '#1f2937', title: t[2], 'aria-label': t[2] });
      color.addEventListener('input', function () { exec('foreColor', color.value); });
      bar.appendChild(color);
      return;
    }
    var b = el('button', 'editor-btn', { type: 'button', title: t[2], 'aria-label': t[2] });
    b.innerHTML = t[3];
    b.addEventListener('mousedown', function (e) { e.preventDefault(); }); // garde la sélection
    b.addEventListener('click', function () {
      if (kind !== 'source' && mode !== 'visual') return;
      if (kind === 'cmd') exec(t[1]);
      else if (kind === 'block') exec('formatBlock', '<' + t[1] + '>');
      else if (kind === 'link') { var u = askUrl('Adresse du lien :'); if (u) exec('createLink', u); }
      else if (kind === 'button') {
        var label = window.prompt('Texte du bouton :', 'En savoir plus');
        if (!label) return;
        var href = askUrl('Adresse du lien du bouton :');
        if (!href) return;
        insertHtml('<p><a href="' + esc(href) + '" style="display:inline-block;padding:12px 22px;background-color:' + esc(accent) + ';color:#ffffff;border-radius:6px;text-decoration:none;font-weight:600">' + esc(label) + '</a></p><p></p>');
      } else if (kind === 'image') {
        if (uploadUrl && window.confirm('Envoyer une image depuis votre ordinateur ?\n(Annuler pour indiquer l’adresse d’une image en ligne)')) uploadImage();
        else { var src = askUrl('Adresse de l’image (https://…) :'); if (src) insertHtml('<img src="' + esc(src) + '" alt="" style="max-width:100%;height:auto">'); }
      } else if (kind === 'source') toggleSource();
    });
    if (kind === 'source') sourceBtn = b;
    bar.appendChild(b);
  });

  function toggleSource() {
    if (mode === 'visual') {
      ta.value = area.innerHTML;
      area.hidden = true;
      ta.hidden = false;
      mode = 'source';
      sourceBtn.classList.add('active');
      wrap.classList.add('is-source');
      ta.focus();
    } else {
      area.innerHTML = ta.value;
      ta.hidden = true;
      area.hidden = false;
      mode = 'visual';
      sourceBtn.classList.remove('active');
      wrap.classList.remove('is-source');
      area.focus();
    }
  }

  function insertAtCursor(field, text) {
    var s = field.selectionStart, e = field.selectionEnd;
    field.value = field.value.slice(0, s) + text + field.value.slice(e);
    field.selectionStart = field.selectionEnd = s + text.length;
    field.focus();
  }

  // Collage : texte brut par défaut (évite le code parasite de Word) ; Ctrl+Maj+V conserve la mise en forme
  var keepFormat = false;
  area.addEventListener('keydown', function (e) { keepFormat = e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v'; });
  area.addEventListener('paste', function (e) {
    if (keepFormat || !e.clipboardData) return;
    var text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    var htmlText = text.split(/\r?\n\r?\n/).map(function (p) { return '<p>' + esc(p).replace(/\r?\n/g, '<br>') + '</p>'; }).join('');
    insertHtml(htmlText);
  });

  area.addEventListener('input', sync);
  ta.form.addEventListener('submit', function () { if (mode === 'visual') ta.value = area.innerHTML; });
  if (!area.innerHTML.trim()) area.innerHTML = '<p><br></p>';
})();
