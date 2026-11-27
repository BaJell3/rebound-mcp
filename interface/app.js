// Easy MCP web page: display only. Everything goes through the local server API (serveur.ps1). Styling is in themes.css.
const params = new URLSearchParams(location.search);
const JETON = params.get('t') || sessionStorage.getItem('jeton') || '';
sessionStorage.setItem('jeton', JETON);
history.replaceState(null, '', location.pathname);   // keep token out of the address bar

const $ = (s, r = document) => r.querySelector(s);

// ---- Languages ----
let TEXTES = { fr: {}, en: {} };
let langue = localStorage.getItem('langue') || 'en';
function t(cle, vars = {}) {
  const dict = TEXTES[langue] || TEXTES.en || {};
  let s = dict[cle] ?? (TEXTES.en && TEXTES.en[cle]) ?? cle;
  for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
}

const ETAT_CLES = {
  eteint: () => t('ui.state.eteint'),
  allumage: () => t('ui.state.allumage'),
  allume: () => t('ui.state.allume'),
  extinction: () => t('ui.state.extinction'),
  nettoyage: () => t('ui.state.nettoyage'),
  erreur: () => t('ui.state.erreur'),
};
const RAISON_CLES = {
  allumer: () => t('ui.reason.allumer'),
  eteindre: () => t('ui.reason.eteindre'),
  garder: () => t('ui.reason.garder'),
  lien: () => t('ui.reason.lien'),
  cle: () => t('ui.reason.cle'),
  icone: () => t('ui.reason.icone'),
};

let dernierEtat = null, dernierMcp = null, arbreCoupeActuel = false, arbreLongueur = 0;
function appliquerTextes() {
  document.documentElement.lang = langue;
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);
  for (const el of document.querySelectorAll('[data-t-title]')) el.title = t(el.dataset.tTitle);
  for (const el of document.querySelectorAll('[data-t-placeholder]')) el.placeholder = t(el.dataset.tPlaceholder);
  for (const el of document.querySelectorAll('[data-t-aria-label]')) el.setAttribute('aria-label', t(el.dataset.tAriaLabel));
  $('#agrandir').textContent = document.body.classList.contains('plein') ? t('ui.studio.shrink') : t('ui.studio.expand');
  $('#filmer').textContent = film ? t('ui.studio.stop_record') : t('ui.studio.record');
  if (dernierEtat) afficherEtat(dernierEtat, true);
  if (dernierMcp) afficherMcp(dernierMcp);
  else $('#mcp-direct').dataset.vide = $('#mcp-direct').children.length ? '' : t('ui.studio.waiting');
  if (!$('#ed-titre').classList.contains('actif')) $('#ed-titre').textContent = t('ui.studio.editor_idle');
  $('#ap-titre').textContent = apercuEntree ? t('ui.studio.preview_file', { file: apercuEntree }) : t('ui.studio.preview');
  const noteArbre = $('#arbre > p.doux');
  if (noteArbre && arbreCoupeActuel) noteArbre.textContent = t('ui.studio.tree_truncated', { count: arbreLongueur });
  if (!$('#parcourir-dos').disabled) $('#parcourir-dos').textContent = t('ui.launch.browse');
  const selLang = $('#langue');
  if (selLang && selLang.options.length === 2) {
    selLang.options[0].text = t('ui.lang.fr');
    selLang.options[1].text = t('ui.lang.en');
  }
}

async function api(chemin, corps) {
  const r = await fetch('/api/' + chemin, {
    method: corps === undefined ? 'GET' : 'POST',
    headers: { 'X-Token': JETON, 'Content-Type': 'application/json' },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).erreur || r.statusText);
  return r.json();
}

let toastMinuteur;
function toast(texte, erreur = false) {
  const tEl = $('#toast'); tEl.textContent = texte; tEl.hidden = false; tEl.dataset.type = erreur ? 'erreur' : 'ok';
  clearTimeout(toastMinuteur); toastMinuteur = setTimeout(() => { tEl.hidden = true; }, erreur ? 9000 : 5000);
}

// ---- Theme ----
function appliquerTheme(id) { document.body.dataset.theme = id; localStorage.setItem('theme', id); }
const themeMemorise = localStorage.getItem('theme'); if (themeMemorise) appliquerTheme(themeMemorise);

// ---- Sandbox state ----
let dernierMsg = -1;
function afficherEtat(e, depuisTexte = false) {
  dernierEtat = e;
  document.body.dataset.etat = e.etat;
  $('#libelle').textContent = ETAT_CLES[e.etat] ? ETAT_CLES[e.etat]() : e.etat;
  const ul = $('#details'); ul.replaceChildren(...e.details.map(txt => Object.assign(document.createElement('li'), { textContent: txt })));
  for (const b of document.querySelectorAll('[data-action]')) {
    b.disabled = !e.boutons[b.dataset.action];
    b.title = b.disabled && RAISON_CLES[b.dataset.action] ? RAISON_CLES[b.dataset.action]() : '';
  }
  const a = $('#alerte');
  a.hidden = e.etat !== 'erreur'; if (!a.hidden) a.textContent = e.msg.texte || t('ui.alert.last_op_failed');
  if (!depuisTexte && e.msg.n !== dernierMsg) { if (dernierMsg !== -1 && e.msg.texte) toast(e.msg.texte, e.msg.erreur); dernierMsg = e.msg.n; }
  $('#connexion').hidden = true;
}
async function sonder() { try { afficherEtat(await api('etat')); afficherMcp(await api('mcp')); } catch { $('#connexion').hidden = false; } }

// ---- Live view: one animated card per active call, then finished calls fade out ----
const ICONES = { read_file: '📖', read_files: '📚', write_file: '✍️', write_files: '✍️', edit_file: '✏️', search_files: '🔎', find_files: '🧭', list_directory: '📂', batch: '⚡', execute_command: '⌨️', start_job: '🚀', git_commit: '📦', git_push: '☁️', git_status: '🌿', git_diff: '🌿', fetch_url: '🌐', delete_path: '🗑️', move_path: '🚚', undo_change: '↩️' };
const vus = new Set();
function carte(a, cls) { const d = document.createElement('div'); d.className = 'agent ' + cls;
  d.innerHTML = `<span class="ico">${ICONES[a.outil] || '🤖'}</span><b></b><small></small>`; d.querySelector('b').textContent = a.outil; d.querySelector('small').textContent = a.cible || ''; return d; }
function afficherDirect(m) {
  const z = $('#mcp-direct'); const actifs = (m.enCours || []).map(a => carte(a, 'actif'));
  const neufs = (m.derniers || []).filter(a => { const k = a.heure + a.outil + a.cible + a.ms; if (vus.has(k)) return false; vus.add(k); return true; }).slice(0, 6).map(a => carte(a, a.ok ? 'fini' : 'rate'));
  z.querySelectorAll('.agent.actif').forEach(e => e.remove());
  z.prepend(...actifs, ...neufs); while (z.children.length > 14) z.lastChild.remove();
  z.dataset.vide = z.children.length ? '' : t('ui.studio.waiting');
  $('#zone-studio').classList.toggle('travaille', actifs.length > 0 || enJeu); // Gemini-style halo and star
}

// ---- Tabs, in-window fullscreen, recording ----
function ouvrirOnglet(nom) {
  for (const b of document.querySelectorAll('[data-onglet]')) b.setAttribute('aria-selected', b.dataset.onglet === nom);
  for (const p of document.querySelectorAll('[data-panneau]')) p.hidden = p.dataset.panneau !== nom;
  localStorage.setItem('onglet', nom);
}
for (const b of document.querySelectorAll('[data-onglet]')) b.addEventListener('click', () => ouvrirOnglet(b.dataset.onglet));
ouvrirOnglet(localStorage.getItem('onglet') || 'studio');
function pleinEcran(oui) { document.body.classList.toggle('plein', oui); $('#agrandir').textContent = oui ? t('ui.studio.shrink') : t('ui.studio.expand'); }
$('#agrandir').addEventListener('click', () => pleinEcran(!document.body.classList.contains('plein')));
addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('plein') && !film) pleinEcran(false); });
// Recording: Windows/Edge asks what to share (this window is offered first); the video saves to Downloads.
let film = null, pleinAvantFilm = false;
async function filmer() {
  if (film) { film.stop(); return; }
  let flux; try { flux = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30, displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include' }); }
  catch (e) { return toast(t('ui.studio.record_cancelled', { err: e.message }), true); }
  const morceaux = [], type = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
  film = new MediaRecorder(flux, { mimeType: type, videoBitsPerSecond: 8e6 });
  film.ondataavailable = e => { if (e.data.size) morceaux.push(e.data); };
  film.onstop = () => {
    flux.getTracks().forEach(tr => tr.stop()); film = null; document.body.classList.remove('filme'); pleinEcran(pleinAvantFilm); $('#filmer').textContent = t('ui.studio.record');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(morceaux, { type: 'video/webm' })), download: `easy-mcp-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.webm` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); toast(t('ui.studio.record_saved'));
  };
  flux.getVideoTracks()[0].addEventListener('ended', () => film && film.stop()); // sharing stopped from Windows bar
  pleinAvantFilm = document.body.classList.contains('plein'); film.start(1000); document.body.classList.add('filme'); $('#filmer').textContent = t('ui.studio.stop_record'); pleinEcran(true);
}
$('#filmer').addEventListener('click', filmer);
// ---- Studio: live file tree, live typed code, scrolling terminal (data: /api/scene; logic: scene-logique.js) ----
const { diffLignes, fenetre, surligner, choisirEntree, reperes } = window.SceneLogique;
const ANIME = !matchMedia('(prefers-reduced-motion: reduce)').matches;
const FRAPPE_MS = 3500, CONTEXTE = 40, TERMINAL_MAX = 400, RATTRAPAGE = 8; // above RATTRAPAGE queued events: skip animation
const pause = ms => new Promise(r => setTimeout(r, ms));
let sceneDepuis = 0, sceneVue = false, attente = [], enJeu = false, racine = null, rafraichirArbre = false;
const centrer = (boite, el) => { boite.scrollTop = el.offsetTop - boite.clientHeight / 2; };

function insererTrie(parent, nom, noeud) {
  const suivant = [...parent.enfants.entries()].filter(([k]) => k.localeCompare(nom) > 0).sort(([x], [y]) => x.localeCompare(y))[0];
  parent.enfants.set(nom, noeud);
  parent.el.insertBefore(noeud.el, suivant ? suivant[1].el : null);
}
function ajouterFichier(chemin, neuf) {
  const parts = chemin.split('/'); let n = racine;
  for (const p of parts.slice(0, -1)) {
    if (!n.enfants.has(p)) { const d = document.createElement('details'); d.append(Object.assign(document.createElement('summary'), { textContent: '📁 ' + p })); insererTrie(n, p, { el: d, enfants: new Map() }); }
    n = n.enfants.get(p); if (!n.enfants) return null; // a file uses this name: inconsistent path, skip
  }
  const nom = parts.at(-1); if (n.enfants.has(nom)) return n.enfants.get(nom);
  const f = { el: Object.assign(document.createElement('div'), { className: 'f' + (neuf ? ' neuf' : ''), textContent: nom, title: chemin }), enfants: null };
  insererTrie(n, nom, f); return f;
}
function trouver(chemin) { let n = racine; for (const p of chemin.split('/')) { n = n && n.enfants && n.enfants.get(p); } return n || null; }
function construireArbre(liste, coupe) {
  racine = { el: document.createElement('div'), enfants: new Map() };
  for (const c of [...liste].sort((x, y) => x.localeCompare(y))) ajouterFichier(c, false);
  $('#arbre').replaceChildren(racine.el);
  arbreCoupeActuel = !!coupe; arbreLongueur = liste.length;
  if (coupe) $('#arbre').append(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.studio.tree_truncated', { count: liste.length }) }));
}
// Highlights a path: opens parent folders, centers it, replays animation (lu, ecrit, neuf, parti).
function marquer(chemin, effet) {
  if (!racine || chemin.startsWith('@')) return;
  let n = trouver(chemin);
  if (!n && effet === 'ecrit') { n = ajouterFichier(chemin, true); effet = 'neuf'; }
  if (!n) return;
  for (let e = n.el.parentElement; e && e !== racine.el; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true;
  const cible = n.enfants ? n.el.firstChild : n.el;
  cible.classList.remove('lu', 'ecrit', 'neuf', 'parti'); void cible.offsetWidth; cible.classList.add(effet);
  centrer($('#arbre'), cible);
  if (effet === 'parti') setTimeout(() => { if (!trouver(chemin)) return; n.el.remove(); const parts = chemin.split('/'); (trouver(parts.slice(0, -1).join('/')) || racine).enfants.delete(parts.at(-1)); }, 1200);
}

const ligneCode = (o, ext) => { const d = document.createElement('div'); d.className = 'l' + (o.type === '+' ? ' plus' : o.type === '-' ? ' moins' : o.type === '…' ? ' saut' : '');
  d.dataset.n = o.type === '-' ? '−' : o.type === '…' ? '' : o.n;
  if (o.type === '…') d.textContent = t('ui.studio.skipped_lines', { count: o.saute }); else if (o.type !== '+') d.innerHTML = surligner(o.t, ext);
  return d; };
async function jouerEcrit(e, vite) {
  marquer(e.chemin, e.existe ? 'ecrit' : 'parti');
  const titre = $('#ed-titre'), code = $('#ed-code'), boite = $('#editeur'), ext = e.chemin.split('.').pop().toLowerCase();
  titre.textContent = `${e.outil} → ${e.chemin}${e.existe ? '' : t('ui.studio.deleted_tag')}`; titre.className = 'onglet actif';
  if (e.avant === null && e.apres === null) {
    code.replaceChildren(Object.assign(document.createElement('div'), { className: 'l saut', textContent: e.erreur ? t('ui.studio.unreadable', { err: e.erreur }) : e.existe ? t('ui.studio.not_shown') : t('ui.studio.deleted_body') }));
    if (e.existe) rafraichirArbre = true; // folder created or moved: contents arrive via tree refresh
    return;
  }
  const ops = fenetre(diffLignes(e.avant ?? '', e.apres ?? ''), CONTEXTE);
  const lignes = ops.map(o => ({ o, el: ligneCode(o, ext) }));
  code.replaceChildren(...lignes.map(l => l.el));
  const retirees = lignes.filter(l => l.o.type === '-').map(l => l.el), ajouts = lignes.filter(l => l.o.type === '+');
  const premier = retirees[0] || (ajouts[0] && ajouts[0].el); if (premier) centrer(boite, premier);
  poserReperes(lignes.map(l => l.o.type), lignes.map(l => l.el));
  if (vite) { retirees.forEach(l => l.remove()); ajouts.forEach(l => { l.el.innerHTML = surligner(l.o.t, ext); }); poserReperes(ajouts.map(() => '+'), ajouts.map(l => l.el)); return; }
  if (retirees.length) { await pause(450); retirees.forEach(l => l.classList.add('efface')); await pause(650); retirees.forEach(l => l.remove()); }
  const total = ajouts.reduce((s, l) => s + l.o.t.length + 1, 0), parTic = Math.max(1, Math.ceil(total / (FRAPPE_MS / 16)));
  const curseur = Object.assign(document.createElement('span'), { className: 'curseur' });
  for (const { o, el } of ajouts) {
    const txt = document.createTextNode(''); el.replaceChildren(txt, curseur); centrer(boite, el);
    for (let i = 0; i < o.t.length; i += parTic) { txt.data = o.t.slice(0, i + parTic); await new Promise(requestAnimationFrame); }
    el.innerHTML = surligner(o.t, ext);
  }
  curseur.remove();
  const restantes = [...code.children]; poserReperes(restantes.map(el => el.classList.contains('plus') ? '+' : ' '), restantes);
}
// Change markers bar on the right of the editor: one mark per changed line; click scrolls to it.
function poserReperes(types, els) {
  $('#reperes').replaceChildren(...reperes(types).map(r => { const i = Math.round(r.pos * types.length), m = document.createElement('i');
    m.className = r.t === '+' ? 'plus' : 'moins'; m.style.top = (r.pos * 100) + '%';
    m.addEventListener('click', () => { if (els[i] && els[i].isConnected) centrer($('#editeur'), els[i]); }); return m; }));
}

// ---- Site preview: the project's page, reloaded on every write, outlined in blue when touched ----
let apercuBase = '', apercuEntree = '';
const EXT_SITE = /\.(html?|css|m?js|json|svg|png|jpe?g|gif|webp)$/i;
function afficherApercu(recharger) {
  const ap = $('#apercu'), actif = !!(apercuBase && apercuEntree);
  ap.hidden = !actif; $('#studio').classList.toggle('avec-apercu', actif);
  if (!actif) return;
  $('#ap-titre').textContent = t('ui.studio.preview_file', { file: apercuEntree });
  const src = apercuBase + apercuEntree.split('/').map(encodeURIComponent).join('/');
  if (recharger || !$('#ap-cadre').src.startsWith(src)) $('#ap-cadre').src = src + '?v=' + Date.now();
}
function apercuApresEcriture(e) {
  if (!apercuBase || !EXT_SITE.test(e.chemin)) return;
  if (e.existe && /\.html?$/i.test(e.chemin)) apercuEntree = e.chemin;
  else if (!e.existe && e.chemin === apercuEntree) apercuEntree = '';
  afficherApercu(true);
  const ap = $('#apercu'); ap.classList.remove('controle'); void ap.offsetWidth; ap.classList.add('controle');
}
async function jouerCmd(e, vite) {
  const term = $('#terminal'), ajout = (texte, cls) => { const d = Object.assign(document.createElement('div'), { className: cls || '', textContent: texte }); term.append(d); while (term.childElementCount > TERMINAL_MAX) term.firstChild.remove(); term.scrollTop = term.scrollHeight; return d; };
  const invite = ajout('', 'invite' + (e.ok ? '' : ' rate')), cmd = '$ ' + e.commande;
  if (vite) invite.textContent = cmd;
  else for (let i = 1; i <= cmd.length; i += Math.max(1, Math.ceil(cmd.length / 40))) { invite.textContent = cmd.slice(0, i); await pause(16); }
  invite.textContent = cmd;
  const sortie = e.sortie.replace(/\s+$/, '').split('\n'), delai = Math.min(40, 1500 / sortie.length);
  for (const l of sortie) { ajout(l, vite ? '' : 'neuf'); if (!vite) await pause(delai); }
}
async function jouerScene() {
  enJeu = true;
  try {
    while (attente.length) {
      const e = attente.shift(), vite = !ANIME || attente.length >= RATTRAPAGE;
      if (e.type === 'lu') { marquer(e.chemin, 'lu'); if (!vite) await pause(180); }
      else if (e.type === 'ecrit') { await jouerEcrit(e, vite); apercuApresEcriture(e); }
      else if (e.type === 'cmd') await jouerCmd(e, vite);
    }
  } finally { enJeu = false; }
}
async function sonderScene() {
  const s = await api(`scene?depuis=${sceneDepuis}${!racine || rafraichirArbre ? '&arbre=1' : ''}`);
  if (s.absent || s.erreur) { racine = null; sceneDepuis = 0; sceneVue = false; if (apercuBase) { apercuBase = ''; afficherApercu(false); } return; }
  if (s.seq < sceneDepuis) { sceneDepuis = 0; sceneVue = false; racine = null; return; } // Easy MCP restarted: re-sync on next poll
  if (s.arbre) { construireArbre(s.arbre, s.arbreCoupe); rafraichirArbre = false; if (!apercuEntree || !s.arbre.includes(apercuEntree)) apercuEntree = choisirEntree(s.arbre); }
  if (s.arbre || s.apercu !== apercuBase) { apercuBase = s.apercu; afficherApercu(false); }
  if (s.apercuErreur) $('#ap-titre').textContent = s.apercuErreur;
  sceneDepuis = s.seq;
  if (!sceneVue) { sceneVue = true; return; } // do not replay past events on open
  attente.push(...s.evenements);
  if (!enJeu) jouerScene();
}
// ---- Running Easy MCP (replaces the old dashboard) ----
const li = (txt, cls) => Object.assign(document.createElement('li'), { textContent: txt, className: cls || '' });
function afficherMcp(m) {
  dernierMcp = m;
  document.body.dataset.mcp = m.enMarche ? 'oui' : 'non';
  if (!m.enMarche) { $('#mcp-resume').textContent = m.erreur || t('ui.bar.mcp_stopped_hint'); return; }
  $('#mcp-resume').textContent = t('ui.bar.mcp_summary', { folder: m.dossier, calls: m.appels, min: m.minutes }); $('#mcp-resume').title = m.dossier;
  $('#mcp-details').replaceChildren(
    li(t('ui.session.folder', { dir: m.dossier })),
    li(t('ui.session.tunnel', { mode: m.tunnel }) + (m.tunnelErreur ? t('ui.session.tunnel_error', { err: m.tunnelErreur }) : '')),
    li(m.lien ? t('ui.session.link_ready') : t('ui.session.link_pending')),
    li(t('ui.session.uptime', { min: m.minutes, calls: m.appels, errs: m.erreurs }))
  );
  const etats = { readOnly: m.lectureSeule, disableShell: !m.shell, skipJail: m.horsDossier };
  for (const c of document.querySelectorAll('input[data-mcp]')) if (document.activeElement !== c) c.checked = c.dataset.inverse ? !etats[c.dataset.mcp] : etats[c.dataset.mcp];
  $('#mcp-taches').replaceChildren(...(m.taches.length ? m.taches.map(job => { const l = li(job.commande + ' '); const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.session.stop_job') });
    b.addEventListener('click', async () => { const r = await api('mcp-arreter', { id: job.id }).catch(e => ({ ok: false, message: e.message })); toast(r.message, !r.ok); }); l.append(b); return l; }) : [li(t('ui.session.none'), 'doux')]));
  $('#mcp-changements').replaceChildren(...(m.changements.length ? m.changements.map(c => { const l = li(`${c.heure} #${c.id} ${c.resume}${c.annule ? t('ui.session.undone') : ' '}`, c.annule ? 'doux' : '');
    if (!c.annule) { const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.session.undo') });
      b.addEventListener('click', async () => { const r = await api('mcp-annuler', { id: c.id }).catch(e => ({ ok: false, message: e.message })); toast(r.message, !r.ok); }); l.append(b); }
    return l; }) : [li(t('ui.session.none_yet'), 'doux')]));
  afficherDirect(m);
  $('#mcp-appels').replaceChildren(...(m.derniers.length ? m.derniers.map(a => li(`${a.heure} ${a.ok ? '✓' : '✗'} ${a.outil} (${a.ms} ms)`, a.ok ? '' : 'refuse')) : [li(t('ui.session.none_yet'), 'doux')]));
}
for (const c of document.querySelectorAll('input[data-mcp]')) c.addEventListener('change', async () => {
  if (c.dataset.mcp === 'skipJail' && c.checked && !confirm(t('ui.session.skip_jail_confirm'))) { c.checked = false; return; }
  const r = await api('mcp-reglage', { [c.dataset.mcp]: c.dataset.inverse ? !c.checked : c.checked }).catch(e => ({ ok: false, message: e.message }));
  toast(r.message, !r.ok); sonder();
});

// ---- Browse dialog: opened by the server in a separate process, page polls for result ----
async function choisirChemin(type, depart) {
  const { id } = await api('parcourir', { type, depart });
  for (;;) { await new Promise(r => setTimeout(r, 400)); const r = await api('parcourir-resultat', { id }); if (r.fini) return r.chemin; }
}
async function parcourirVers(bouton, champ, type) {
  bouton.disabled = true; bouton.textContent = t('ui.launch.browsing');
  try { const c = await choisirChemin(type, champ.value); if (c) { champ.value = c; champ.dispatchEvent(new Event('change')); } } catch (e) { toast(e.message, true); }
  bouton.disabled = false; bouton.textContent = t('ui.launch.browse');
}

// ---- Actions ----
document.addEventListener('click', async ev => {
  const b = ev.target.closest('[data-action]'); if (!b || b.disabled) return;
  try {
    const r = await api('action', { nom: b.dataset.action, dossier: $('#dos').value }); toast(r.message, !r.ok); sonder();
    if (r.recharger) chargerConfig();
  } catch (e) { toast(e.message, true); }
});
$('#parcourir-dos').addEventListener('click', ev => parcourirVers(ev.currentTarget, $('#dos'), 'dossier'));

// ---- Window state: selected folder and window bounds persisted across sessions ----
const memoriser = corps => api('memoire', corps).catch(e => toast(t('ui.msg.memory_failed', { err: e.message }), true));
$('#dos').addEventListener('change', () => memoriser({ dossier: $('#dos').value }));
let fenetreMinuteur;
const noterFenetre = () => { clearTimeout(fenetreMinuteur); fenetreMinuteur = setTimeout(() => memoriser({ fenetre: { largeur: outerWidth, hauteur: outerHeight, x: screenX, y: screenY } }), 800); };
addEventListener('resize', noterFenetre);
let derniereplace = `${screenX},${screenY}`;   // no event on window move: poll periodically
setInterval(() => { const p = `${screenX},${screenY}`; if (p !== derniereplace) { derniereplace = p; noterFenetre(); } }, 2000);

// ---- Settings (form built from server field list) ----
function champ(c) {
  let el;
  if (c.type === 'oui-non') { el = Object.assign(document.createElement('input'), { type: 'checkbox', checked: c.valeur === 'True' }); el.className = 'interrupteur'; }
  else if (c.type === 'choix') { el = document.createElement('select'); for (const o of c.choix) el.add(new Option(o.l, o.v, false, o.v === c.valeur)); }
  else { el = Object.assign(document.createElement('input'), { type: c.type === 'nombre' ? 'number' : 'text', value: c.valeur }); if (c.type === 'nombre') { el.min = c.min; el.max = c.max; } }
  el.dataset.cle = c.k; el.dataset.type = c.type; el.id = 'c-' + c.k.replace(/\W/g, '_');
  return el;
}
function construireFormulaire(champs) {
  const f = $('#formulaire'); f.replaceChildren(); let groupe = '';
  for (const c of champs) {
    if (c.groupe !== groupe) { groupe = c.groupe; f.append(Object.assign(document.createElement('h3'), { textContent: groupe })); }
    const l = document.createElement('div'); l.className = 'ligne';
    const lib = Object.assign(document.createElement('label'), { textContent: c.libelle }); const el = champ(c); lib.htmlFor = el.id;
    l.append(lib, el);
    if (c.type === 'dossier' || c.type === 'fichier') {
      const p = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.launch.browse') });
      p.addEventListener('click', () => parcourirVers(p, el, c.type));
      l.append(p);
    } else l.append(document.createElement('span'));
    l.append(Object.assign(document.createElement('p'), { className: 'aide doux', textContent: c.aide }));
    l.append(Object.assign(document.createElement('p'), { className: 'erreur-champ', hidden: true }));
    el.addEventListener('change', () => enregistrerChamp(el, l));
    f.append(l);
  }
}

// ---- Auto-save: each field saves on change; invalid input stays highlighted under the field ----
function etatSauve(texte, erreur = false) { const s = $('#sauve'); s.textContent = texte; s.dataset.type = erreur ? 'erreur' : 'ok'; }
async function enregistrerChamp(el, ligne) {
  const err = ligne.querySelector('.erreur-champ');
  etatSauve(t('ui.settings.saving'));
  try {
    const r = await api('reglages', { [el.dataset.cle]: el.type === 'checkbox' ? (el.checked ? 'True' : 'False') : el.value });
    err.hidden = r.ok; ligne.classList.toggle('refuse', !r.ok);
    if (r.ok) { etatSauve('✓ ' + r.message + ' (' + new Date().toLocaleTimeString().slice(0, 5) + ')'); }
    else { err.textContent = r.erreurs.join(' — '); etatSauve(t('ui.settings.save_error'), true); }
  } catch (e) { etatSauve(t('ui.settings.save_failed', { err: e.message }), true); }
}

// ---- Startup ----
let themeBranche = false, langueBranche = false;
async function chargerConfig() {
  const cfg = await api('config');
  if (cfg.langue) { langue = cfg.langue; localStorage.setItem('langue', langue); }
  const selLang = $('#langue'); selLang.replaceChildren();
  selLang.add(new Option(t('ui.lang.fr'), 'fr', false, langue === 'fr'));
  selLang.add(new Option(t('ui.lang.en'), 'en', false, langue === 'en'));
  if (!langueBranche) {
    langueBranche = true;
    selLang.addEventListener('change', async () => {
      langue = selLang.value; localStorage.setItem('langue', langue); appliquerTextes();
      try { await api('langue', { langue }); await Promise.all([chargerConfig(), sonder()]); }
      catch (e) { toast(e.message, true); }
    });
  }
  const sel = $('#theme'); sel.replaceChildren();
  for (const th of cfg.themes) sel.add(new Option(th.nom, th.id, false, th.id === cfg.theme));
  appliquerTheme(cfg.theme);
  if (!themeBranche) { themeBranche = true; sel.addEventListener('change', () => { appliquerTheme(sel.value); api('theme', { id: sel.value }).catch(e => toast(e.message, true)); }); }
  $('#recents').replaceChildren(...cfg.recents.map(r => new Option(r)));
  $('#dos').value = cfg.dossier || cfg.recents[0] || '';
  construireFormulaire(cfg.champs);
  appliquerTextes();
}
(async () => {
  try {
    TEXTES = await fetch('/textes.json').then(r => r.json());
    await chargerConfig(); await sonder(); setInterval(sonder, 3000);
    setInterval(async () => { try { afficherDirect(await api('mcp')); } catch {} }, 800);
    let sondeScene = false;
    setInterval(async () => { if (sondeScene) return; sondeScene = true; try { await sonderScene(); } catch (e) { $('#ed-titre').textContent = t('ui.studio.live_interrupted', { err: e.message }); } finally { sondeScene = false; } }, 700);
  } catch (e) {
    $('#connexion').hidden = false; $('#connexion').textContent = t('ui.banner.connect_failed', { err: e.message });
  }
})();
