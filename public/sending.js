// Socius E-mailing — envoi par lots depuis le navigateur (« envoi par le web » de Dolibarr).
// Chaque appel envoie un lot côté serveur ; la base garantit qu'un destinataire n'est jamais envoyé deux fois,
// même si la tâche planifiée travaille en même temps.
(function () {
  'use strict';
  var box = document.querySelector('[data-send-loop]');
  if (!box) return;
  var url = box.getAttribute('data-send-loop');
  var csrf = box.getAttribute('data-csrf');
  var status = box.querySelector('[data-send-status]');
  var failures = 0;
  var fmt = new Intl.NumberFormat('fr-BE');

  function set(name, value) {
    var n = document.querySelector('[data-stat="' + name + '"]');
    if (n) n.textContent = value;
  }
  function update(s) {
    if (!s) return;
    set('sent', fmt.format(s.sent) + ' / ' + fmt.format(s.total));
    set('pending', fmt.format(s.pending + s.sending));
    set('errors', fmt.format(s.errors));
    var bar = document.querySelector('.progress');
    if (bar && s.total) {
      var parts = bar.children;
      var values = [s.sent, s.errors, s.skipped];
      for (var i = 0; i < parts.length && i < values.length; i++) parts[i].style.width = (values[i] / s.total * 100).toFixed(2) + '%';
      if (!parts.length) {
        ['green', 'red', 'violet'].forEach(function (tone, k) {
          var span = document.createElement('span');
          span.className = 'progress-' + tone;
          span.style.width = (values[k] / s.total * 100).toFixed(2) + '%';
          bar.appendChild(span);
        });
      }
    }
  }

  function tick() {
    fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-CSRF-Token': csrf, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '',
    })
      .then(function (r) {
        if (r.status === 403) throw new Error('forbidden');
        return r.json();
      })
      .then(function (j) {
        failures = 0;
        update(j.stats);
        if (j.done) {
          status.textContent = j.status === 'sent' ? 'Envoi terminé.' : (j.paused ? 'Envoi interrompu : ' + j.paused : 'Envoi arrêté.');
          setTimeout(function () { window.location.reload(); }, 1200);
          return;
        }
        if (j.quota) {
          status.textContent = 'Quota d’envoi atteint (heure ou jour) : l’envoi reprendra automatiquement.';
          setTimeout(tick, 60000);
          return;
        }
        status.textContent = 'Envoi en cours… ' + fmt.format(j.stats.sent) + ' envoyé(s). Vous pouvez fermer la page : la tâche planifiée prend le relais.';
        setTimeout(tick, 300);
      })
      .catch(function (e) {
        if (e.message === 'forbidden') { status.textContent = 'Envoi en cours (suivi en lecture seule).'; return; }
        failures++;
        status.textContent = 'Connexion interrompue, nouvelle tentative… (' + failures + ')';
        if (failures < 20) setTimeout(tick, Math.min(30000, 2000 * failures));
      });
  }
  tick();
})();
