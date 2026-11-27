// Page d'Easy MCP : affichage seulement. Tout passe par l'API du serveur local (serveur.ps1). L'habillage est dans themes.css.
const params = new URLSearchParams(location.search);
const JETON = params.get('t') || sessionStorage.getItem('jeton') || '';
sessionStorage.setItem('jeton', JETON);
history.replaceState(null, '', location.pathname);   // le jeton ne reste pas dans l'adresse

const $ = (s, r = document) => r.querySelector(s);
const LIBELLES = { eteint: 'Éteint', allumage: 'Allumage en cours…', allume: 'Allumé', extinction: 'Extinction en cours…', nettoyage: 'Nettoyage…', erreur: 'Éteint (dernière opération en erreur)' };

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
  const t = $('#toast'); t.textContent = texte; t.hidden = false; t.dataset.type = erreur ? 'erreur' : 'ok';
  clearTimeout(toastMinuteur); toastMinuteur = setTimeout(() => { t.hidden = true; }, erreur ? 9000 : 5000);
}

// ---- Thème ----
function appliquerTheme(id) { document.body.dataset.theme = id; localStorage.setItem('theme', id); }
const themeMemorise = localStorage.getItem('theme'); if (themeMemorise) appliquerTheme(themeMemorise);

// ---- État ----
let dernierMsg = -1;
const RAISONS = { allumer: 'Déjà allumé (ou une opération est en cours).', eteindre: 'Rien à éteindre : le bac à sable est éteint.', garder: 'Disponible quand le bac à sable est allumé.', lien: 'Disponible quand le bac à sable est allumé.', cle: "Éteins d'abord le bac à sable.", icone: "L'icône est déjà lancée près de l'horloge." };
function afficherEtat(e) {
  document.body.dataset.etat = e.etat;
  $('#libelle').textContent = LIBELLES[e.etat] || e.etat;
  const ul = $('#details'); ul.replaceChildren(...e.details.map(t => Object.assign(document.createElement('li'), { textContent: t })));
  for (const b of document.querySelectorAll('[data-action]')) { b.disabled = !e.boutons[b.dataset.action]; b.title = b.disabled ? RAISONS[b.dataset.action] : ''; }
  const a = $('#alerte');
  a.hidden = e.etat !== 'erreur'; if (!a.hidden) a.textContent = e.msg.texte || 'La dernière opération a échoué : ouvre le journal.';
  if (e.msg.n !== dernierMsg) { if (dernierMsg !== -1 && e.msg.texte) toast(e.msg.texte, e.msg.erreur); dernierMsg = e.msg.n; }
  $('#connexion').hidden = true;
}
async function sonder() { try { afficherEtat(await api('etat')); afficherMcp(await api('mcp')); } catch { $('#connexion').hidden = false; } }

// ---- Vue en direct : un « agent » animé par appel en cours, puis les appels finis qui s'envolent ----
const ICONES = { read_file: '📖', read_files: '📚', write_file: '✍️', write_files: '✍️', edit_file: '✏️', search_files: '🔎', find_files: '🧭', list_directory: '📂', batch: '⚡', execute_command: '⌨️', start_job: '🚀', git_commit: '📦', git_push: '☁️', git_status: '🌿', git_diff: '🌿', fetch_url: '🌐', delete_path: '🗑️', move_path: '🚚', undo_change: '↩️' };
const vus = new Set();
function carte(a, cls) { const d = document.createElement('div'); d.className = 'agent ' + cls;
  d.innerHTML = `<span class="ico">${ICONES[a.outil] || '🤖'}</span><b></b><small></small>`; d.querySelector('b').textContent = a.outil; d.querySelector('small').textContent = a.cible || ''; return d; }
function afficherDirect(m) {
  const z = $('#mcp-direct'); const actifs = (m.enCours || []).map(a => carte(a, 'actif'));
  const neufs = (m.derniers || []).filter(a => { const k = a.heure + a.outil + a.cible + a.ms; if (vus.has(k)) return false; vus.add(k); return true; }).slice(0, 6).map(a => carte(a, a.ok ? 'fini' : 'rate'));
  z.querySelectorAll('.agent.actif').forEach(e => e.remove());
  z.prepend(...actifs, ...neufs); while (z.children.length > 14) z.lastChild.remove();
  z.dataset.vide = z.children.length ? '' : 'Gemini attend ta demande…';
  $('#zone-studio').classList.toggle('travaille', actifs.length > 0 || enJeu); // halo et étoile façon Gemini
}

// ---- Onglets, plein écran dans la fenêtre, film ----
function ouvrirOnglet(nom) {
  for (const b of document.querySelectorAll('[data-onglet]')) b.setAttribute('aria-selected', b.dataset.onglet === nom);
  for (const p of document.querySelectorAll('[data-panneau]')) p.hidden = p.dataset.panneau !== nom;
  localStorage.setItem('onglet', nom);
}
for (const b of document.querySelectorAll('[data-onglet]')) b.addEventListener('click', () => ouvrirOnglet(b.dataset.onglet));
ouvrirOnglet(localStorage.getItem('onglet') || 'studio');
function pleinEcran(oui) { document.body.classList.toggle('plein', oui); $('#agrandir').textContent = oui ? '✕ Réduire' : '⛶ Agrandir'; }
$('#agrandir').addEventListener('click', () => pleinEcran(!document.body.classList.contains('plein')));
addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('plein') && !film) pleinEcran(false); });
// Film : Windows/Edge demande quoi partager (cette fenêtre est proposée d'abord) ; la vidéo part dans les téléchargements.
let film = null, pleinAvantFilm = false;
async function filmer() {
  if (film) { film.stop(); return; }
  let flux; try { flux = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30, displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include' }); }
  catch (e) { return toast('Film annulé : ' + e.message, true); }
  const morceaux = [], type = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
  film = new MediaRecorder(flux, { mimeType: type, videoBitsPerSecond: 8e6 });
  film.ondataavailable = e => { if (e.data.size) morceaux.push(e.data); };
  film.onstop = () => {
    flux.getTracks().forEach(t => t.stop()); film = null; document.body.classList.remove('filme'); pleinEcran(pleinAvantFilm); $('#filmer').textContent = '⏺ Filmer';
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(morceaux, { type: 'video/webm' })), download: `easy-mcp-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.webm` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); toast('Vidéo enregistrée dans tes téléchargements.');
  };
  flux.getVideoTracks()[0].addEventListener('ended', () => film && film.stop()); // partage arrêté depuis la barre de Windows
  pleinAvantFilm = document.body.classList.contains('plein'); film.start(1000); document.body.classList.add('filme'); $('#filmer').textContent = '⏹ Arrêter le film'; pleinEcran(true);
}
$('#filmer').addEventListener('click', filmer);
// ---- Studio : arbre vivant, code tapé en direct, terminal qui défile (données : /api/scene ; logique : scene-logique.js) ----
const { diffLignes, fenetre, surligner, choisirEntree, reperes } = window.SceneLogique;
const ANIME = !matchMedia('(prefers-reduced-motion: reduce)').matches;
const FRAPPE_MS = 3500, CONTEXTE = 40, TERMINAL_MAX = 400, RATTRAPAGE = 8; // au-delà de RATTRAPAGE événements en attente : sans animation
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
    n = n.enfants.get(p); if (!n.enfants) return null; // un fichier porte ce nom : chemin incohérent, rien à montrer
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
  if (coupe) $('#arbre').append(Object.assign(document.createElement('p'), { className: 'doux', textContent: `… (${liste.length} premiers fichiers)` }));
}
// Met en lumière un chemin : ouvre ses dossiers, le centre, rejoue l'animation (lu, ecrit, neuf, parti).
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
  if (o.type === '…') d.textContent = `⋯ ${o.saute} ligne(s) sans changement`; else if (o.type !== '+') d.innerHTML = surligner(o.t, ext);
  return d; };
async function jouerEcrit(e, vite) {
  marquer(e.chemin, e.existe ? 'ecrit' : 'parti');
  const titre = $('#ed-titre'), code = $('#ed-code'), boite = $('#editeur'), ext = e.chemin.split('.').pop().toLowerCase();
  titre.textContent = `${e.outil} → ${e.chemin}${e.existe ? '' : ' (supprimé)'}`; titre.className = 'onglet actif';
  if (e.avant === null && e.apres === null) {
    code.replaceChildren(Object.assign(document.createElement('div'), { className: 'l saut', textContent: e.erreur ? `Contenu non lu : ${e.erreur}` : e.existe ? 'Dossier, fichier binaire, trop gros ou de secrets : contenu non montré.' : 'Supprimé.' }));
    if (e.existe) rafraichirArbre = true; // dossier créé ou déplacé : son contenu arrive par l'arbre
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
// Barre des changements à droite du code : une marque par ligne changée ; un clic y amène.
function poserReperes(types, els) {
  $('#reperes').replaceChildren(...reperes(types).map(r => { const i = Math.round(r.pos * types.length), m = document.createElement('i');
    m.className = r.t === '+' ? 'plus' : 'moins'; m.style.top = (r.pos * 100) + '%';
    m.addEventListener('click', () => { if (els[i] && els[i].isConnected) centrer($('#editeur'), els[i]); }); return m; }));
}

// ---- Aperçu du site : la page du projet, rechargée à chaque écriture, bordée de bleu quand Gemini y touche ----
let apercuBase = '', apercuEntree = '';
const EXT_SITE = /\.(html?|css|m?js|json|svg|png|jpe?g|gif|webp)$/i;
function afficherApercu(recharger) {
  const ap = $('#apercu'), actif = !!(apercuBase && apercuEntree);
  ap.hidden = !actif; $('#studio').classList.toggle('avec-apercu', actif);
  if (!actif) return;
  $('#ap-titre').textContent = 'Aperçu → ' + apercuEntree;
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
  const t = $('#terminal'), ajout = (texte, cls) => { const d = Object.assign(document.createElement('div'), { className: cls || '', textContent: texte }); t.append(d); while (t.childElementCount > TERMINAL_MAX) t.firstChild.remove(); t.scrollTop = t.scrollHeight; return d; };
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
  if (s.seq < sceneDepuis) { sceneDepuis = 0; sceneVue = false; racine = null; return; } // Easy MCP relancé : tout reprendre au prochain passage
  if (s.arbre) { construireArbre(s.arbre, s.arbreCoupe); rafraichirArbre = false; if (!apercuEntree || !s.arbre.includes(apercuEntree)) apercuEntree = choisirEntree(s.arbre); }
  if (s.arbre || s.apercu !== apercuBase) { apercuBase = s.apercu; afficherApercu(false); }
  if (s.apercuErreur) $('#ap-titre').textContent = s.apercuErreur;
  sceneDepuis = s.seq;
  if (!sceneVue) { sceneVue = true; return; } // à l'ouverture, on ne rejoue pas le passé
  attente.push(...s.evenements);
  if (!enJeu) jouerScene();
}
// ---- Easy MCP en marche (remplace son ancien tableau de bord) ----
const li = (t, cls) => Object.assign(document.createElement('li'), { textContent: t, className: cls || '' });
function afficherMcp(m) {
  document.body.dataset.mcp = m.enMarche ? 'oui' : 'non';
  if (!m.enMarche) { $('#mcp-resume').textContent = m.erreur || 'Easy MCP ne tourne pas : onglet « Lancer ».'; return; }
  $('#mcp-resume').textContent = `${m.dossier} · ${m.appels} appel(s) · ${m.minutes} min`; $('#mcp-resume').title = m.dossier;
  $('#mcp-details').replaceChildren(li('Dossier vu par Gemini : ' + m.dossier), li('Passage par Internet : ' + m.tunnel + (m.tunnelErreur ? ' — erreur : ' + m.tunnelErreur : '')),
    li(m.lien ? 'Lien MCP prêt (bouton « Copier le lien MCP »)' : 'Pas encore de lien public'), li(`En marche depuis ${m.minutes} min · ${m.appels} appel(s), ${m.erreurs} erreur(s)`));
  const etats = { readOnly: m.lectureSeule, disableShell: !m.shell, skipJail: m.horsDossier };
  for (const c of document.querySelectorAll('[data-mcp]')) if (document.activeElement !== c) c.checked = c.dataset.inverse ? !etats[c.dataset.mcp] : etats[c.dataset.mcp];
  $('#mcp-taches').replaceChildren(...(m.taches.length ? m.taches.map(t => { const l = li(t.commande + ' '); const b = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Arrêter' });
    b.addEventListener('click', async () => { const r = await api('mcp-arreter', { id: t.id }).catch(e => ({ ok: false, message: e.message })); toast(r.message, !r.ok); }); l.append(b); return l; }) : [li('Aucune.', 'doux')]));
  $('#mcp-changements').replaceChildren(...(m.changements.length ? m.changements.map(c => { const l = li(`${c.heure} #${c.id} ${c.resume}${c.annule ? ' (annulé)' : ' '}`, c.annule ? 'doux' : '');
    if (!c.annule) { const b = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Annuler' });
      b.addEventListener('click', async () => { const r = await api('mcp-annuler', { id: c.id }).catch(e => ({ ok: false, message: e.message })); toast(r.message, !r.ok); }); l.append(b); }
    return l; }) : [li('Aucun pour l\'instant.', 'doux')]));
  afficherDirect(m);
  $('#mcp-appels').replaceChildren(...(m.derniers.length ? m.derniers.map(a => li(`${a.heure} ${a.ok ? '✓' : '✗'} ${a.outil} (${a.ms} ms)`, a.ok ? '' : 'refuse')) : [li('Aucun pour l\'instant.', 'doux')]));
}
for (const c of document.querySelectorAll('[data-mcp]')) c.addEventListener('change', async () => {
  if (c.dataset.mcp === 'skipJail' && c.checked && !confirm('Gemini pourra lire, écrire et lancer des commandes partout sur cette machine. Continuer ?')) { c.checked = false; return; }
  const r = await api('mcp-reglage', { [c.dataset.mcp]: c.dataset.inverse ? !c.checked : c.checked }).catch(e => ({ ok: false, message: e.message }));
  toast(r.message, !r.ok); sonder();
});

// ---- Boîte « Parcourir » : le serveur l'ouvre dans un processus à part, la page attend le choix ----
async function choisirChemin(type, depart) {
  const { id } = await api('parcourir', { type, depart });
  for (;;) { await new Promise(r => setTimeout(r, 400)); const r = await api('parcourir-resultat', { id }); if (r.fini) return r.chemin; }
}
async function parcourirVers(bouton, champ, type) {
  bouton.disabled = true; bouton.textContent = 'Choisis dans la fenêtre…';
  try { const c = await choisirChemin(type, champ.value); if (c) { champ.value = c; champ.dispatchEvent(new Event('change')); } } catch (e) { toast(e.message, true); }
  bouton.disabled = false; bouton.textContent = 'Parcourir…';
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

// ---- Mémoire : dossier choisi et place de la fenêtre, retenus d'une ouverture à l'autre ----
const memoriser = corps => api('memoire', corps).catch(e => toast('Mémoire non enregistrée : ' + e.message, true));
$('#dos').addEventListener('change', () => memoriser({ dossier: $('#dos').value }));
let fenetreMinuteur;
const noterFenetre = () => { clearTimeout(fenetreMinuteur); fenetreMinuteur = setTimeout(() => memoriser({ fenetre: { largeur: outerWidth, hauteur: outerHeight, x: screenX, y: screenY } }), 800); };
addEventListener('resize', noterFenetre);
let derniereplace = `${screenX},${screenY}`;   // aucun évènement quand on déplace la fenêtre : on regarde de temps en temps
setInterval(() => { const p = `${screenX},${screenY}`; if (p !== derniereplace) { derniereplace = p; noterFenetre(); } }, 2000);

// ---- Réglages (formulaire généré depuis la liste de champs du serveur) ----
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
      const p = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Parcourir…' });
      p.addEventListener('click', () => parcourirVers(p, el, c.type));
      l.append(p);
    } else l.append(document.createElement('span'));
    l.append(Object.assign(document.createElement('p'), { className: 'aide doux', textContent: c.aide }));
    l.append(Object.assign(document.createElement('p'), { className: 'erreur-champ', hidden: true }));
    el.addEventListener('change', () => enregistrerChamp(el, l));
    f.append(l);
  }
}

// ---- Enregistrement automatique : chaque champ part dès qu'il change ; une saisie refusée reste affichée sous le champ ----
function etatSauve(texte, erreur = false) { const s = $('#sauve'); s.textContent = texte; s.dataset.type = erreur ? 'erreur' : 'ok'; }
async function enregistrerChamp(el, ligne) {
  const err = ligne.querySelector('.erreur-champ');
  etatSauve('Enregistrement…');
  try {
    const r = await api('reglages', { [el.dataset.cle]: el.type === 'checkbox' ? (el.checked ? 'True' : 'False') : el.value });
    err.hidden = r.ok; ligne.classList.toggle('refuse', !r.ok);
    if (r.ok) { etatSauve('✓ ' + r.message + ' (' + new Date().toLocaleTimeString().slice(0, 5) + ')'); }
    else { err.textContent = r.erreurs.join(' — '); etatSauve('Non enregistré : corrige le champ en rouge.', true); }
  } catch (e) { etatSauve('Non enregistré : ' + e.message, true); }
}

// ---- Démarrage ----
let themeBranche = false;
async function chargerConfig() {
  const cfg = await api('config');
  const sel = $('#theme'); sel.replaceChildren();
  for (const t of cfg.themes) sel.add(new Option(t.nom, t.id, false, t.id === cfg.theme));
  appliquerTheme(cfg.theme);
  if (!themeBranche) { themeBranche = true; sel.addEventListener('change', () => { appliquerTheme(sel.value); api('theme', { id: sel.value }).catch(e => toast(e.message, true)); }); }
  $('#recents').replaceChildren(...cfg.recents.map(r => new Option(r)));
  $('#dos').value = cfg.dossier || cfg.recents[0] || '';
  construireFormulaire(cfg.champs);
}
(async () => {
  try { await chargerConfig(); await sonder(); setInterval(sonder, 3000); setInterval(async () => { try { afficherDirect(await api('mcp')); } catch {} }, 800);
    let sondeScene = false; setInterval(async () => { if (sondeScene) return; sondeScene = true; try { await sonderScene(); } catch (e) { $('#ed-titre').textContent = 'Vue en direct interrompue : ' + e.message; } finally { sondeScene = false; } }, 700); }
  catch (e) { $('#connexion').hidden = false; $('#connexion').textContent = 'Impossible de joindre le serveur local : ' + e.message; }
})();
