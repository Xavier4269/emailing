// Socius E-mailing — améliorations progressives (l'application fonctionne aussi sans JavaScript).
(function () {
  'use strict';

  // Confirmation avant les actions sensibles
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var msg = form.getAttribute('data-confirm') || (e.submitter && e.submitter.getAttribute('data-confirm'));
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    // Évite le double envoi d'un formulaire (double clic)
    if (form.dataset.submitted) { e.preventDefault(); return; }
    form.dataset.submitted = '1';
    setTimeout(function () { delete form.dataset.submitted; }, 4000);
    dirty = false;
  });

  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target : null;
    if (!t) return;

    // Lignes de tableau cliquables
    var row = t.closest('tr[data-href]');
    if (row && !t.closest('a, button, input, select, form, summary, details')) {
      window.location.href = row.getAttribute('data-href');
      return;
    }
    // Fermer un message
    var dismiss = t.closest('[data-dismiss]');
    if (dismiss) { dismiss.parentElement.remove(); return; }
    // Copier dans le presse-papiers
    var copy = t.closest('[data-copy]');
    if (copy && navigator.clipboard) {
      navigator.clipboard.writeText(copy.getAttribute('data-copy')).then(function () {
        copy.classList.add('copied');
        copy.setAttribute('title', 'Copié !');
      });
      return;
    }
    if (t.closest('[data-toggle-sidebar]')) { document.getElementById('sidebar').classList.toggle('open'); return; }

    // Aperçu ordinateur / mobile
    var size = t.closest('[data-preview-size]');
    if (size) {
      var frame = document.querySelector('[data-preview]');
      if (frame) frame.classList.toggle('mobile', size.getAttribute('data-preview-size') === 'mobile');
      document.querySelectorAll('[data-preview-size]').forEach(function (b) { b.classList.toggle('active', b === size); });
    }
  });

  // Filtres qui se soumettent automatiquement
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-autosubmit]')) e.target.form && e.target.form.submit();
  });

  // Fermer les menus déroulants en cliquant ailleurs
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.menu[open]').forEach(function (d) {
      if (!d.contains(e.target)) d.removeAttribute('open');
    });
  });

  // Avertir avant de quitter une page avec des modifications non enregistrées
  var dirty = false;
  document.querySelectorAll('form[data-unsaved]').forEach(function (f) {
    f.addEventListener('input', function () { dirty = true; });
    f.addEventListener('change', function () { dirty = true; });
  });
  window.addEventListener('beforeunload', function (e) {
    if (!dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // Rafraîchissement automatique (suivi d'un envoi en lecture seule)
  var refresh = document.querySelector('[data-refresh]');
  if (refresh) setTimeout(function () { window.location.reload(); }, Math.max(5, Number(refresh.getAttribute('data-refresh')) || 15) * 1000);
})();

// Menu latéral : chaque clic recharge la page, ce qui ramenait le menu tout en haut
// et faisait disparaître l'onglet ouvert quand il était en bas de la liste.
// On garde la position de défilement du menu d'une page à l'autre (dans l'onglet du
// navigateur) et on s'assure que l'onglet ouvert reste visible.
(function () {
  'use strict';
  var nav = document.querySelector('#sidebar .nav');
  if (!nav) return;
  var KEY = 'menu-lateral-defilement';

  try {
    var saved = sessionStorage.getItem(KEY);
    if (saved !== null) nav.scrollTop = Number(saved) || 0;
  } catch (err) { /* stockage indisponible : le menu repart simplement du haut */ }

  // Lien direct, menu plus court… : l'onglet ouvert est ramené au milieu s'il est caché
  var active = nav.querySelector('.nav-item.active');
  if (active) {
    var box = nav.getBoundingClientRect();
    var item = active.getBoundingClientRect();
    if (item.top < box.top || item.bottom > box.bottom) {
      nav.scrollTop += item.top - box.top - (box.height - item.height) / 2;
    }
  }

  function save() {
    try { sessionStorage.setItem(KEY, String(Math.round(nav.scrollTop))); } catch (err) { /* rien à faire */ }
  }
  nav.addEventListener('click', save);
  window.addEventListener('pagehide', save);
})();
