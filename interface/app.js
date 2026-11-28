// Easy MCP web page: display only. Everything goes through the local server API (serveur.ps1). Styling is in themes.css.
const params = new URLSearchParams(location.search);
const JETON = params.get('t') || sessionStorage.getItem('jeton') || '';
sessionStorage.setItem('jeton', JETON);
history.replaceState(null, '', location.pathname);   // keep token out of the address bar

const $ = (s, r = document) => r.querySelector(s);
const nomDossier = p => (p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p || '-';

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
let mcpEtaitEnMarche = null;
let instancePort = Number(localStorage.getItem('instance_port') || '0');
let sessionFiltre = '';
let filtreAppelsMode = 'all';
let favorisDossiers = (() => { try { return JSON.parse(localStorage.getItem('dossiers_favoris') || '[]'); } catch { return []; } })();
let recentsListe = [];
const SESSION_COULEURS = ['#38bdf8', '#a855f7', '#10b981', '#f59e0b', '#ec4899', '#6366f1'];
const sessionMetaMap = new Map();
function couleurPourLabel(label) {
  const m = /^S(\d+)$/.exec(String(label || ''));
  const idx = m ? Math.max(0, Number(m[1]) - 1) : 0;
  return SESSION_COULEURS[idx % SESSION_COULEURS.length];
}
function syncSessionsMeta(sessList) {
  const actifs = new Set((sessList || []).map(s => s.id));
  for (const k of [...sessionMetaMap.keys()]) if (!actifs.has(k)) sessionMetaMap.delete(k);
  for (const s of (sessList || [])) {
    const label = s.label || 'S1';
    sessionMetaMap.set(s.id, { id: s.id, label, couleur: couleurPourLabel(label) });
  }
}
function infoSession(id) {
  if (!id) return null;
  if (sessionMetaMap.has(id)) return sessionMetaMap.get(id);
  const info = { id, label: 'S1', couleur: SESSION_COULEURS[0] };
  sessionMetaMap.set(id, info);
  return info;
}
function badgeSessionHtml(id) {
  const s = infoSession(id);
  return s ? `<span class="sess-tag" style="--sess-c:${s.couleur}">${s.label}</span>` : '';
}
function animerCopie(el) {
  if (!el) return;
  el.classList.add('copie-ok');
  setTimeout(() => el.classList.remove('copie-ok'), 1100);
}
function lancerOndeClic(ev) {
  if (!ANIME || !ev || !ev.isTrusted || ev.button !== 0) return;
  const cible = ev.target && ev.target.closest('button, summary, .interrupteur, .f.cliquable, .fil-item.cliquable, .chg-item, .inst-pill, .agent.cliquable');
  if (!cible || cible.disabled || cible.classList.contains('en-cours')) return;
  const o = Object.assign(document.createElement('span'), { className: 'clic-onde' });
  o.style.left = ev.clientX + 'px';
  o.style.top = ev.clientY + 'px';
  document.body.append(o);
  setTimeout(() => o.remove(), 450);
}
document.addEventListener('pointerdown', lancerOndeClic, { passive: true });
async function avecChargement(el, fn) {
  if (!el) return fn();
  el.classList.add('en-cours');
  el.setAttribute('aria-busy', 'true');
  try { return await fn(); }
  finally {
    el.classList.remove('en-cours');
    el.removeAttribute('aria-busy');
  }
}
function mcpQuery(extra = '') {
  const p = new URLSearchParams(extra);
  if (instancePort) p.set('port', String(instancePort));
  if (sessionFiltre) p.set('session', sessionFiltre);
  const s = p.toString();
  return s ? '?' + s : '';
}
function resetVueStudio() {
  arreterReflexion();
  effacerCurseurs();
  fichiersActifsParAgent.clear();
  directVu = false; etaitActifLive = false;
  racine = null; sceneDepuis = 0; sceneVue = false; rafraichirArbre = true;
  attente.length = 0; vus.clear();
  fichiersTouches.clear(); ordreOngletsEd.length = 0; fichierAffiche = null;
  $('#ed-onglets').replaceChildren(); $('#ed-code').replaceChildren(); $('#ed-vide').hidden = false;
  $('#ed-titre').textContent = t('ui.studio.editor_idle'); $('#ed-titre').className = '';
  if ($('#ed-sess-badge')) { $('#ed-sess-badge').hidden = true; $('#ed-sess-badge').innerHTML = ''; }
  if ($('#ed-badge')) { $('#ed-badge').hidden = true; $('#ed-badge').textContent = ''; }
  $('#ed-stats').hidden = true; $('#reperes').replaceChildren(); $('#ed-annuler').hidden = true;
  $('#fil-liste').replaceChildren(); nbFil = 0; $('#fil-compte').textContent = '0';
  nbTours = 0; dernierTourTs = 0; tourCourantEl = null; tourCourantCount = 0;
  if ($('#chg-liste')) $('#chg-liste').replaceChildren();
  if ($('#chg-compte')) $('#chg-compte').textContent = '0';
  historiqueScene.length = 0; timelineIdx = -1;
  if ($('#studio-timeline')) $('#studio-timeline').hidden = true;
  apercuBase = ''; apercuPage = '';
  if ($('#apercu-frame')) { $('#apercu-frame').hidden = true; $('#apercu-frame').removeAttribute('src'); }
  if ($('#apercu-vide')) $('#apercu-vide').hidden = false;
  if ($('#apercu-ouvrir')) $('#apercu-ouvrir').hidden = true;
  if ($('#insp-dot-apercu')) $('#insp-dot-apercu').hidden = true;
  $('#terminal').replaceChildren(); nbCmds = 0; $('#term-compte').textContent = '';
  $('#mcp-direct').replaceChildren(); $('#mcp-direct').dataset.vide = t('ui.studio.waiting');
}

function appliquerTextes() {
  document.documentElement.lang = langue;
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);
  for (const el of document.querySelectorAll('[data-t-title]')) el.title = t(el.dataset.tTitle);
  for (const el of document.querySelectorAll('[data-t-placeholder]')) el.placeholder = t(el.dataset.tPlaceholder);
  for (const el of document.querySelectorAll('[data-t-aria-label]')) el.setAttribute('aria-label', t(el.dataset.tAriaLabel));
  $('#agrandir').textContent = document.body.classList.contains('plein') ? t('ui.studio.shrink') : t('ui.studio.expand');
  libelleFilm();
  if (dernierEtat) afficherEtat(dernierEtat, true);
  if (dernierMcp) afficherMcp(dernierMcp);
  else $('#mcp-direct').dataset.vide = $('#mcp-direct').children.length ? '' : t('ui.studio.waiting');
  if (!$('#ed-titre').classList.contains('actif')) $('#ed-titre').textContent = t('ui.studio.editor_idle');
  const noteArbre = $('#arbre > p.doux');
  if (noteArbre && arbreCoupeActuel) noteArbre.textContent = t('ui.studio.tree_truncated', { count: arbreLongueur });
  if (arbreLongueur) $('#arbre-compte').textContent = t('ui.studio.files_count', { count: arbreLongueur });
  $('#terminal').dataset.vide = t('ui.studio.terminal_empty');
  $('#fil-liste').dataset.vide = t('ui.studio.feed_empty');
  if ($('#chg-liste')) $('#chg-liste').dataset.vide = t('ui.studio.changes_empty');
  if (nbCmds) $('#term-compte').textContent = t('ui.studio.cmd_count', { count: nbCmds });
  majBoutonSuivre();
  majStatutLive($('#zone-studio').classList.contains('travaille'));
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
function majLibelleEtat() {
  if (!dernierEtat) return;
  const simpleActif = dernierEtat.etat === 'eteint' && dernierMcp && dernierMcp.enMarche;
  $('#libelle').textContent = simpleActif
    ? t('ui.bar.simple_running')
    : (ETAT_CLES[dernierEtat.etat] ? ETAT_CLES[dernierEtat.etat]() : dernierEtat.etat);
}
function afficherEtat(e, depuisTexte = false) {
  dernierEtat = e;
  document.body.dataset.etat = e.etat;
  majLibelleEtat();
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
async function sonder() { try { afficherEtat(await api('etat')); afficherMcp(await api('mcp' + mcpQuery())); } catch { $('#connexion').hidden = false; } }

// ---- Live view: sleek animated strip + bridge during AI thinking phase ----
const ICONES = { read_file: '📖', read_files: '📚', write_file: '✍️', write_files: '✍️', edit_file: '✏️', search_files: '🔎', find_files: '🧭', list_directory: '📂', batch: '⚡', batch_read: '⚡', execute_command: '⌨️', start_job: '🚀', git_commit: '📦', git_push: '☁️', git_status: '🌿', git_diff: '🌿', fetch_url: '🌐', delete_path: '🗑️', move_path: '🚚', undo_change: '↩️' };
const vus = new Set();
let enReflexion = false, reflexionDebut = 0, reflexionMaxMs = 12000, reflexionTic = null, reflexionScanTic = null;
let derniereAction = { type: '', cible: '' }, etaitActifLive = false, directVu = false;

function texteReflexion(etape = 0) {
  const nom = derniereAction.cible ? derniereAction.cible.split('/').pop() : '';
  const cycle = [];
  if (derniereAction.type === 'lu' && nom) cycle.push(t('ui.studio.think_read', { file: nom }));
  else if (derniereAction.type === 'ecrit' && nom) cycle.push(t('ui.studio.think_edit', { file: nom }));
  else if (derniereAction.type === 'cmd') cycle.push(t('ui.studio.think_cmd'));
  cycle.push(t('ui.studio.think_scan'), t('ui.studio.think_plan'));
  return cycle[etape % cycle.length];
}
function nettoyerScan() {
  for (const el of document.querySelectorAll('#ed-code .ligne-scan')) el.classList.remove('ligne-scan');
}
function majReflexionUI() {
  if (!enReflexion) return;
  const ecoule = Date.now() - reflexionDebut;
  if (ecoule >= reflexionMaxMs) { arreterReflexion(true); return; }
  const sec = Math.max(1, Math.floor(ecoule / 1000));
  const msg = texteReflexion(Math.floor(sec / 4));
  $('#live-texte').textContent = t('ui.studio.status_thinking', { sec });
  const z = $('#mcp-direct');
  let pill = z.querySelector('.agent.reflexion');
  if (!pill) {
    pill = document.createElement('div');
    pill.className = 'agent reflexion';
    pill.innerHTML = '<span class="ico">✦</span><span class="agent-txt"><b></b><small></small></span>';
    z.prepend(pill);
  }
  pill.querySelector('b').textContent = `${t('ui.studio.think_badge')} · ${sec}s`;
  pill.querySelector('small').textContent = msg;
  z.dataset.vide = '';
}
function parcourirEnReflexion() {
  if (!enReflexion || !voirCurseur || !ANIME || ongletActuel !== 'studio') return;
  const lignes = [...$('#ed-code').children].filter(el => !el.classList.contains('saut'));
  const sec = Math.max(1, Math.floor((Date.now() - reflexionDebut) / 1000));
  const msg = texteReflexion(Math.floor(sec / 4));
  nettoyerScan();
  if (lignes.length) {
    const boite = $('#editeur');
    const visibles = lignes.filter(el => {
      const top = el.offsetTop - boite.scrollTop;
      return top >= 20 && top <= boite.clientHeight - 28;
    });
    const pool = visibles.length ? visibles : lignes;
    const cible = pool[Math.floor(Math.random() * pool.length)];
    cible.classList.add('ligne-scan');
    focusPanneau($('#cadre-editeur'));
    deplacerCurseurVers(cible, msg, false, true, derniereAction.sessionId || '');
    setCurseurClasse(derniereAction.sessionId || '', 'pense', true);
  } else if (voirArbre && racine) {
    const items = [...$('#arbre').querySelectorAll('.f:not([hidden])')];
    if (items.length) {
      const cible = items[Math.floor(Math.random() * Math.min(items.length, 18))];
      focusPanneau($('#pane-arbre'));
      deplacerCurseurVers(cible, msg, false, true, derniereAction.sessionId || '');
      setCurseurClasse(derniereAction.sessionId || '', 'pense', true);
    }
  }
}
function demarrerReflexion(type = derniereAction.type) {
  if (!dernierMcp || !dernierMcp.enMarche) return;
  // Honest mid-turn pause indicator: no fake random line jumping, just a calm breathing halo & timer.
  const duree = type === 'lu' ? 12000 : type === 'ecrit' ? 5000 : 0;
  if (!duree) { reposerCurseur(); return; }
  reflexionMaxMs = duree;
  if (enReflexion) { reflexionDebut = Date.now(); majReflexionUI(); return; }
  enReflexion = true;
  reflexionDebut = Date.now();
  $('#zone-studio').classList.add('pense');
  $('#badge-studio').hidden = false;
  setCurseurClasse(derniereAction.sessionId || '', 'pense', true);
  majReflexionUI();
  clearInterval(reflexionTic);
  reflexionTic = setInterval(majReflexionUI, 1000);
}
function arreterReflexion(reposer = false) {
  enReflexion = false;
  clearInterval(reflexionTic); reflexionTic = null;
  clearInterval(reflexionScanTic); reflexionScanTic = null;
  $('#zone-studio').classList.remove('pense');
  for (const cur of curseursAgents.values()) cur.classList.remove('pense');
  nettoyerScan();
  const z = $('#mcp-direct');
  if (z) {
    z.querySelectorAll('.agent.reflexion').forEach(e => e.remove());
    if (!z.children.length) z.dataset.vide = t('ui.studio.waiting');
  }
  if (reposer) {
    majStatutLive(false);
    reposerCurseur();
  }
}

function formaterMs(ms) {
  const n = Math.max(0, Number(ms) || 0);
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}
function categorieOutil(outil) {
  if (/^(execute_command|start_job|stop_job|list_jobs|job_status)$/.test(outil)) return 'cmd';
  if (/^git_/.test(outil)) return 'git';
  if (/^(write_file|write_files|edit_file|move_path|delete_path|undo_change|batch)$/.test(outil)) return 'write';
  if (/^fetch_url$/.test(outil)) return 'net';
  return 'read';
}
function carte(a, cls, multiSess = false) {
  const cat = categorieOutil(a.outil);
  const d = document.createElement('div'); d.className = `agent ${cls} op-${cat}`;
  if (a.id != null) d.dataset.callId = String(a.id);
  const sess = (multiSess && a.sessionId) ? infoSession(a.sessionId) : null;
  if (sess) {
    d.classList.add('avec-sess');
    d.style.setProperty('--sess-c', sess.couleur);
  }
  const sessHtml = sess ? badgeSessionHtml(a.sessionId) : '';
  let badgeTemps = '';
  if (cls === 'actif') {
    const t0 = a.debut ? Date.parse(a.debut) : Date.now();
    const sec = Math.max(0.1, (Date.now() - (isNaN(t0) ? Date.now() : t0)) / 1000).toFixed(1);
    badgeTemps = `<span class="agent-ms"><span class="agent-live-dot"></span>${sec}s</span>`;
  } else if (typeof a.ms === 'number') {
    const etatIco = cls === 'rate' ? '✗ ' : '✓ ';
    badgeTemps = `<span class="agent-ms">${etatIco}${formaterMs(a.ms)}</span>`;
  }
  const titreComplet = `${a.outil}${a.cible ? ' — ' + a.cible : ''}${typeof a.ms === 'number' ? ` (${formaterMs(a.ms)})` : ''}`;
  d.title = titreComplet;
  d.innerHTML = `<span class="ico">${ICONES[a.outil] || '🤖'}</span>${sessHtml}<span class="agent-txt"><b></b><small></small></span>${badgeTemps}`;
  d.querySelector('b').textContent = a.outil; d.querySelector('small').textContent = a.cible || '';
  const cheminCible = String(a.cible || '').replace(/:\d+(?:-\d+|\+)?$/, '').replace(/\s+\(\d+\s+(?:ln|edits)\)$/, '');
  if (cheminCible && fichiersTouches.has(cheminCible)) {
    d.classList.add('cliquable');
    d.addEventListener('click', () => {
      const info = fichiersTouches.get(cheminCible);
      if (!info) return;
      suivreDirect = ordreOngletsEd[0] === info.chemin;
      majBoutonSuivre();
      afficherFichierEditeur(info, false);
    });
  }
  return d;
}
function majStatutLive(actif, agentsActifs = []) {
  const multi = agentsActifs.length >= 2;
  $('#zone-studio').classList.toggle('travaille', actif);
  $('#zone-studio').classList.toggle('multi-actif', multi);
  if (actif) arreterReflexion(false);
  $('#badge-studio').hidden = !(actif || enReflexion);
  const dots = $('#live-agents-dots');
  if (dots) {
    if (multi) {
      dots.replaceChildren(...agentsActifs.map(id => {
        const s = infoSession(id);
        const dot = Object.assign(document.createElement('span'), { className: 'live-agent-dot', title: s ? s.label : 'Agent' });
        if (s) dot.style.setProperty('--agent-c', s.couleur);
        return dot;
      }));
    } else dots.replaceChildren();
  }
  if (!enReflexion) {
    $('#live-texte').textContent = multi
      ? t('ui.studio.status_multi', { count: agentsActifs.length })
      : actif ? t('ui.studio.status_working') : t('ui.studio.status_idle');
  }
}
function afficherDirect(m) {
  const z = $('#mcp-direct');
  const enCours = m.enCours || [];
  const idsActifs = [...new Set([
    ...enCours.map(a => a.sessionId).filter(Boolean),
    ...(m.sessions || []).filter(s => s.active > 0).map(s => s.id)
  ])];
  const multiSess = idsActifs.length >= 2 || (m.sessions || []).filter(s => s.calls > 0).length >= 2;
  // While a batch is running and already expanded into child calls, keep child calls prominent and show batch only if no children are active yet.
  const enCoursEnfants = enCours.filter(a => !a.isBatch);
  const enCoursAffiches = enCoursEnfants.length ? enCoursEnfants : enCours;
  const actifs = enCoursAffiches.map(a => carte(a, 'actif', multiSess));
  const brutsNeufs = (m.derniers || []).filter(a => {
    const k = a.id != null ? `id:${a.id}` : `${a.heure}|${a.outil}|${a.cible}|${a.ms}`;
    if (vus.has(k)) return false;
    vus.add(k);
    return true;
  });
  const aDesEnfants = brutsNeufs.some(a => !a.isBatch);
  const neufs = (aDesEnfants ? brutsNeufs.filter(a => !a.isBatch) : brutsNeufs).slice(0, 6);
  const premierPoll = !directVu;
  directVu = true;
  if (neufs.length && !premierPoll) {
    const dern = neufs[0];
    const tp = /read|search|find|list|git_status|git_diff|file_info/.test(dern.outil) ? 'lu' : /command|job/.test(dern.outil) ? 'cmd' : 'ecrit';
    derniereAction = { type: tp, cible: dern.cible || '', sessionId: dern.sessionId || '' };
  }
  const cartesNeuves = neufs.map(a => carte(a, a.ok ? 'fini' : 'rate', multiSess));
  z.querySelectorAll('.agent.actif').forEach(e => e.remove());
  if (actifs.length || cartesNeuves.length) {
    z.prepend(...actifs, ...cartesNeuves);
    z.scrollLeft = 0;
  }
  while (z.children.length > 7) z.lastChild.remove();
  synchroniserCurseursActifs(enCoursAffiches);
  const actif = actifs.length > 0 || enJeu || idsActifs.length > 0;
  z.classList.toggle('en-action', actif);
  z.classList.toggle('en-reflexion', !actif && enReflexion);
  if (actif) {
    etaitActifLive = true;
    majStatutLive(true, idsActifs);
  } else {
    if (!premierPoll && (etaitActifLive || neufs.length)) { etaitActifLive = false; demarrerReflexion(); }
    majStatutLive(false, []);
  }
  z.dataset.vide = z.children.length ? '' : t('ui.studio.waiting');
  return { actif, nouveauxAppels: !premierPoll && neufs.length > 0 };
}

// ---- Tabs, keyboard shortcuts, in-window fullscreen, recording ----
const ORDRE_ONGLETS = ['lancer', 'studio', 'seance', 'reglages'];
let ongletActuel = localStorage.getItem('onglet') || '';
function ouvrirOnglet(nom, memoriserChoix = true) {
  ongletActuel = nom;
  document.body.classList.toggle('vue-studio', nom === 'studio');
  for (const b of document.querySelectorAll('[data-onglet]')) b.setAttribute('aria-selected', b.dataset.onglet === nom);
  for (const p of document.querySelectorAll('[data-panneau]')) p.hidden = p.dataset.panneau !== nom;
  if (memoriserChoix) localStorage.setItem('onglet', nom);
}
for (const b of document.querySelectorAll('[data-onglet]')) b.addEventListener('click', () => ouvrirOnglet(b.dataset.onglet));
for (const b of document.querySelectorAll('[data-aller]')) b.addEventListener('click', () => ouvrirOnglet(b.dataset.aller));
ouvrirOnglet(ongletActuel || 'lancer', false);

function pleinEcran(oui) { document.body.classList.toggle('plein', oui); $('#agrandir').textContent = oui ? t('ui.studio.shrink') : t('ui.studio.expand'); }
$('#agrandir').addEventListener('click', () => pleinEcran(!document.body.classList.contains('plein')));
addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if ($('#studio-menu-pop') && !$('#studio-menu-pop').hidden) { $('#studio-menu-pop').hidden = true; $('#studio-menu-btn').setAttribute('aria-expanded', 'false'); return; }
    if (!$('#film-modal').hidden) { fermerModalFilm(); return; }
    if (!$('#ed-recherche').hidden) { fermerRechercheEditeur(); return; }
    if (document.body.classList.contains('plein') && !film) pleinEcran(false);
  }
  if (e.altKey && !e.ctrlKey && !e.shiftKey && /^[1-4]$/.test(e.key)) {
    e.preventDefault();
    ouvrirOnglet(ORDRE_ONGLETS[Number(e.key) - 1]);
  }
  if (ongletActuel === 'studio' && e.ctrlKey && !e.altKey && !e.shiftKey) {
    if (e.key.toLowerCase() === 'b') { e.preventDefault(); $('#toggle-arbre').click(); }
    else if (e.key.toLowerCase() === 'j') { e.preventDefault(); $('#toggle-terminal').click(); }
    else if (e.key.toLowerCase() === 'f') { e.preventDefault(); ouvrirRechercheEditeur(); }
  }
});

// ---- Studio layout presets, toggles, splitters & preferences (persisted) ----
let voirArbre = localStorage.getItem('studio_arbre') !== '0';
let voirTerminal = localStorage.getItem('studio_terminal') !== '0';
let voirFil = localStorage.getItem('studio_fil') !== '0';
let voirCurseur = localStorage.getItem('studio_curseur') !== '0';
let presetStudio = localStorage.getItem('studio_preset') || 'ide';
if (!['ide', 'code', 'focus', ''].includes(presetStudio)) presetStudio = 'ide';
let vitesseStudio = Number(localStorage.getItem('studio_vitesse') ?? '1');
let modeEditeur = localStorage.getItem('studio_mode') === 'code' ? 'code' : 'diff';
let wrapEditeur = localStorage.getItem('studio_wrap') === '1';
let taillePoliceEd = Math.max(10, Math.min(20, Number(localStorage.getItem('studio_font') || '12.5')));
let ratioCamera = localStorage.getItem('studio_ratio') || 'auto';
if (!['auto', '16:9', '9:16'].includes(ratioCamera)) ratioCamera = 'auto';
let ongletInspecteur = localStorage.getItem('studio_insp') || 'activite';
if (!['apercu', 'activite', 'changements'].includes(ongletInspecteur)) ongletInspecteur = 'activite';
let viewportApercu = localStorage.getItem('studio_vp') || 'desktop';
let apercuBase = '', apercuPage = '';
let nbTours = 0, dernierTourTs = 0, tourCourantEl = null, tourCourantCount = 0;
const historiqueScene = []; // chronological snapshots for timeline / replay scrubber
let timelineIdx = -1;
let seulementModifies = false;
let suivreDirect = true;
let nbCmds = 0;
let nbFil = 0;
let hunksActuels = [], hunkIndex = -1;

function majDispositionStudio() {
  const sh = $('#studio-shell');
  sh.classList.toggle('sans-arbre', !voirArbre);
  sh.classList.toggle('sans-terminal', !voirTerminal);
  sh.classList.toggle('sans-fil', !voirFil);
  sh.style.setProperty('--ed-font', taillePoliceEd + 'px');
  document.body.classList.toggle('ratio-16-9', ratioCamera === '16:9');
  document.body.classList.toggle('ratio-9-16', ratioCamera === '9:16');
  $('#toggle-arbre').setAttribute('aria-pressed', String(voirArbre));
  $('#toggle-terminal').setAttribute('aria-pressed', String(voirTerminal));
  $('#toggle-fil').setAttribute('aria-pressed', String(voirFil));
  if ($('#toggle-curseur')) $('#toggle-curseur').setAttribute('aria-pressed', String(voirCurseur));
  if ($('#agent-curseurs')) $('#agent-curseurs').hidden = !voirCurseur;
  for (const b of document.querySelectorAll('[data-ratio]')) b.setAttribute('aria-pressed', String(b.dataset.ratio === ratioCamera));
  for (const b of document.querySelectorAll('[data-insp]')) b.setAttribute('aria-selected', String(b.dataset.insp === ongletInspecteur));
  for (const p of document.querySelectorAll('[data-insp-panneau]')) p.hidden = p.dataset.inspPanneau !== ongletInspecteur;
  for (const b of document.querySelectorAll('[data-vp]')) b.setAttribute('aria-pressed', String(b.dataset.vp === viewportApercu));
  if ($('#apercu-frame')) {
    $('#apercu-frame').classList.toggle('vp-tablet', viewportApercu === 'tablet');
    $('#apercu-frame').classList.toggle('vp-mobile', viewportApercu === 'mobile');
  }
  $('#editeur').classList.toggle('wrap', wrapEditeur);
  if ($('#ed-wrap')) $('#ed-wrap').setAttribute('aria-pressed', String(wrapEditeur));
  $('#mode-diff').setAttribute('aria-pressed', String(modeEditeur === 'diff'));
  $('#mode-code').setAttribute('aria-pressed', String(modeEditeur === 'code'));
  if ($('#studio-vitesse')) $('#studio-vitesse').value = String(vitesseStudio);
  const aw = localStorage.getItem('studio_arbre_w'); if (aw) sh.style.setProperty('--arbre-w', aw);
  const fw = localStorage.getItem('studio_fil_w'); if (fw) sh.style.setProperty('--fil-w', fw);
  const th = localStorage.getItem('studio_term_h'); if (th) sh.style.setProperty('--term-h', th);
}
$('#toggle-arbre').addEventListener('click', () => { voirArbre = !voirArbre; localStorage.setItem('studio_arbre', voirArbre ? '1' : '0'); majDispositionStudio(); });
$('#toggle-terminal').addEventListener('click', () => { voirTerminal = !voirTerminal; localStorage.setItem('studio_terminal', voirTerminal ? '1' : '0'); majDispositionStudio(); });
$('#toggle-fil').addEventListener('click', () => { voirFil = !voirFil; localStorage.setItem('studio_fil', voirFil ? '1' : '0'); majDispositionStudio(); });
if ($('#toggle-curseur')) $('#toggle-curseur').addEventListener('click', () => { voirCurseur = !voirCurseur; localStorage.setItem('studio_curseur', voirCurseur ? '1' : '0'); majDispositionStudio(); });
if ($('#studio-vitesse')) $('#studio-vitesse').addEventListener('change', ev => { vitesseStudio = Number(ev.target.value); localStorage.setItem('studio_vitesse', String(vitesseStudio)); });
if ($('#ed-wrap')) $('#ed-wrap').addEventListener('click', () => { wrapEditeur = !wrapEditeur; localStorage.setItem('studio_wrap', wrapEditeur ? '1' : '0'); majDispositionStudio(); });
if ($('#ed-font-moins')) $('#ed-font-moins').addEventListener('click', () => { taillePoliceEd = Math.max(10, taillePoliceEd - 1); localStorage.setItem('studio_font', String(taillePoliceEd)); majDispositionStudio(); });
if ($('#ed-font-plus')) $('#ed-font-plus').addEventListener('click', () => { taillePoliceEd = Math.min(20, taillePoliceEd + 1); localStorage.setItem('studio_font', String(taillePoliceEd)); majDispositionStudio(); });
for (const b of document.querySelectorAll('[data-ratio]')) b.addEventListener('click', () => { ratioCamera = b.dataset.ratio; localStorage.setItem('studio_ratio', ratioCamera); majDispositionStudio(); });
for (const b of document.querySelectorAll('[data-insp]')) b.addEventListener('click', () => { ongletInspecteur = b.dataset.insp; localStorage.setItem('studio_insp', ongletInspecteur); majDispositionStudio(); });
for (const b of document.querySelectorAll('[data-vp]')) b.addEventListener('click', () => { viewportApercu = b.dataset.vp; localStorage.setItem('studio_vp', viewportApercu); majDispositionStudio(); });
if ($('#studio-menu-btn')) {
  $('#studio-menu-btn').addEventListener('click', ev => {
    ev.stopPropagation();
    const pop = $('#studio-menu-pop');
    const ouvert = !pop.hidden;
    pop.hidden = ouvert;
    $('#studio-menu-btn').setAttribute('aria-expanded', String(!ouvert));
  });
  document.addEventListener('click', ev => {
    const pop = $('#studio-menu-pop');
    if (pop && !pop.hidden && !ev.target.closest('.studio-menu-wrap')) {
      pop.hidden = true;
      $('#studio-menu-btn').setAttribute('aria-expanded', 'false');
    }
  });
}
function chargerApercu(base, page, flash = false) {
  if (!base || !page) return;
  const frame = $('#apercu-frame'), vide = $('#apercu-vide'), nom = $('#apercu-nom'), lien = $('#apercu-ouvrir'), dot = $('#insp-dot-apercu');
  if (!frame) return;
  const url = base + page.split('/').map(encodeURIComponent).join('/');
  apercuBase = base; apercuPage = page;
  if (nom) nom.textContent = page;
  if (lien) { lien.href = url; lien.hidden = false; }
  if (dot) dot.hidden = false;
  if (vide) vide.hidden = true;
  frame.hidden = false;
  frame.src = url + (url.includes('?') ? '&' : '?') + '_t=' + Date.now();
  if (flash) {
    frame.classList.remove('maj'); void frame.offsetWidth; frame.classList.add('maj');
    setTimeout(() => frame.classList.remove('maj'), 2400);
  }
}
if ($('#apercu-recharger')) $('#apercu-recharger').addEventListener('click', () => { if (apercuBase && apercuPage) chargerApercu(apercuBase, apercuPage, true); });
$('#mode-diff').addEventListener('click', () => { modeEditeur = 'diff'; localStorage.setItem('studio_mode', 'diff'); majDispositionStudio(); if (fichierAffiche) afficherFichierEditeur(fichierAffiche, false); });
$('#mode-code').addEventListener('click', () => { modeEditeur = 'code'; localStorage.setItem('studio_mode', 'code'); majDispositionStudio(); if (fichierAffiche) afficherFichierEditeur(fichierAffiche, false); });

function majHunks() {
  const lignes = [...$('#ed-code').children];
  hunksActuels = [];
  let dansHunk = false;
  for (const el of lignes) {
    const mod = el.classList.contains('plus') || el.classList.contains('moins');
    if (mod && !dansHunk) { hunksActuels.push(el); dansHunk = true; }
    else if (!mod) dansHunk = false;
  }
  hunkIndex = hunksActuels.length ? 0 : -1;
  const desactive = hunksActuels.length === 0;
  $('#ed-prev-hunk').disabled = desactive;
  $('#ed-next-hunk').disabled = desactive;
}
function allerHunk(delta) {
  if (!hunksActuels.length) return;
  hunkIndex = (hunkIndex + delta + hunksActuels.length) % hunksActuels.length;
  const cible = hunksActuels[hunkIndex];
  if (cible && cible.isConnected) centrer($('#editeur'), cible);
}
$('#ed-prev-hunk').addEventListener('click', () => allerHunk(-1));
$('#ed-next-hunk').addEventListener('click', () => allerHunk(1));

async function copierTexte(txt) {
  try { await navigator.clipboard.writeText(txt); toast(t('ui.studio.copied')); }
  catch { toast(t('ui.studio.copy_failed'), true); }
}
$('#ed-copier').addEventListener('click', () => {
  if (!fichierAffiche) return;
  const contenu = fichierAffiche.apres ?? fichierAffiche.avant ?? '';
  copierTexte(contenu);
});
$('#copier-terminal').addEventListener('click', () => {
  const txt = $('#terminal').innerText.trim();
  if (txt) copierTexte(txt);
});
$('#vider-terminal').addEventListener('click', () => {
  $('#terminal').replaceChildren();
  nbCmds = 0;
  $('#term-compte').textContent = '';
  $('#term-dot').className = 'term-dot';
  $('#stat-cmds').textContent = '0';
});

// Resizable splitters
function brancherPoignee(el, prop, storageKey, defaut, calc) {
  el.addEventListener('dblclick', () => { $('#studio-shell').style.setProperty(prop, defaut); localStorage.removeItem(storageKey); });
  el.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    el.setPointerCapture(ev.pointerId);
    document.body.classList.add('redim');
    el.classList.add('actif');
    const move = e => {
      const val = calc(e);
      if (val) { $('#studio-shell').style.setProperty(prop, val); localStorage.setItem(storageKey, val); }
    };
    const up = () => {
      document.body.classList.remove('redim');
      el.classList.remove('actif');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
}
brancherPoignee($('#poignee-arbre'), '--arbre-w', 'studio_arbre_w', '240px', e => {
  const r = $('#studio').getBoundingClientRect();
  return Math.round(Math.max(160, Math.min(460, e.clientX - r.left))) + 'px';
});
brancherPoignee($('#poignee-fil'), '--fil-w', 'studio_fil_w', '255px', e => {
  const r = $('#studio').getBoundingClientRect();
  return Math.round(Math.max(190, Math.min(420, r.right - e.clientX))) + 'px';
});
brancherPoignee($('#poignee-terminal'), '--term-h', 'studio_term_h', '185px', e => {
  const r = $('#studio-shell').getBoundingClientRect();
  return Math.round(Math.max(100, Math.min(r.height * 0.62, r.bottom - e.clientY))) + 'px';
});

// ---- Recording (Region Capture + codec fallback + live HUD + pause/resume + preview modal) ----
let film = null, compression = false, aFfmpeg = false;
let recDebut = 0, recPauseDebut = 0, recPauseTotal = 0, recOctets = 0, recChronoId = null;
let priseActuelle = null; // { blob, ext, url, duree, compresse }

const formaterDuree = ms => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
function majHudFilm() {
  const enCours = !!film;
  const enPause = enCours && film.state === 'paused';
  $('#rec-pill').hidden = !enCours;
  $('#rec-pill').classList.toggle('pause', enPause);
  $('#filmer-pause').hidden = !enCours;
  $('#filmer-pause').textContent = enPause ? t('ui.studio.resume_record') : t('ui.studio.pause_record');
  if (enCours) {
    const ecoule = (enPause ? recPauseDebut : Date.now()) - recDebut - recPauseTotal;
    $('#rec-chrono').textContent = enPause ? `${formaterDuree(ecoule)} · ${t('ui.studio.rec_paused')}` : formaterDuree(ecoule);
    $('#rec-taille').textContent = `${(recOctets / 1048576).toFixed(1)} MB`;
  }
}
function libelleFilm() {
  $('#filmer').textContent = film ? t('ui.studio.stop_record') : compression ? t('ui.studio.compressing') : t('ui.studio.record');
  $('#filmer').disabled = compression;
  majHudFilm();
}
function telecharger(video, ext) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(video), download: `easy-mcp-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.${ext}` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function compresser(prise) {
  const headers = { 'X-Token': JETON };
  const envoi = await fetch('/api/film', { method: 'POST', headers, body: prise }); if (!envoi.ok) throw new Error(envoi.statusText);
  const { id } = await envoi.json();
  let etat; do { await pause(900); etat = await api('film-etat', { id }); } while (!etat.fini);
  if (!etat.ok) throw new Error(etat.erreur);
  const r = await fetch('/api/film-fichier?id=' + id, { headers }); if (!r.ok) throw new Error(r.statusText);
  return { video: await r.blob(), encodeur: etat.encodeur };
}
function fermerModalFilm() {
  const v = $('#film-video');
  v.pause(); v.removeAttribute('src'); v.load();
  if (priseActuelle && priseActuelle.url) URL.revokeObjectURL(priseActuelle.url);
  priseActuelle = null;
  $('#film-modal').hidden = true;
}
async function lancerCompressionPrise() {
  if (!priseActuelle || compression) return;
  const ciblePrise = priseActuelle;
  const avantMo = (ciblePrise.blob.size / 1048576).toFixed(1);
  const btn = $('#film-compresser');
  compression = true; btn.disabled = true; btn.hidden = false; btn.textContent = t('ui.studio.compressing'); libelleFilm();
  try {
    const { video, encodeur } = await compresser(ciblePrise.blob);
    if (priseActuelle !== ciblePrise || !video.size) return;
    URL.revokeObjectURL(priseActuelle.url);
    priseActuelle.blob = video;
    priseActuelle.ext = 'mp4';
    priseActuelle.url = URL.createObjectURL(video);
    priseActuelle.compresse = true;
    const v = $('#film-video');
    v.src = priseActuelle.url;
    v.load();
    const apresMo = (video.size / 1048576).toFixed(1);
    if (video.size < ciblePrise.blob.size) {
      $('#film-modal-meta').textContent = t('ui.studio.modal_compressed', { size: apresMo, before: avantMo, encoder: encodeur });
      toast(t('ui.studio.record_compressed', { size: apresMo, before: avantMo, encoder: encodeur }));
    } else {
      $('#film-modal-meta').textContent = t('ui.studio.modal_meta', { dur: priseActuelle.duree, size: apresMo, fmt: `MP4 (${encodeur})` });
    }
    btn.hidden = true;
  } catch (e) {
    if (priseActuelle === ciblePrise) {
      btn.disabled = false; btn.hidden = false; btn.textContent = t('ui.studio.modal_compress');
      toast(t('ui.studio.compress_failed', { err: e.message }), true);
    }
  } finally {
    compression = false; libelleFilm();
  }
}
function ouvrirModalFilm(blob, ext, dureeMs) {
  if (priseActuelle && priseActuelle.url) URL.revokeObjectURL(priseActuelle.url);
  const url = URL.createObjectURL(blob);
  priseActuelle = { blob, ext, url, duree: formaterDuree(dureeMs), compresse: false };
  $('#film-video').src = url;
  $('#film-modal-meta').textContent = t('ui.studio.modal_meta', { dur: priseActuelle.duree, size: (blob.size / 1048576).toFixed(1), fmt: ext.toUpperCase() });
  const btnComp = $('#film-compresser');
  btnComp.hidden = !aFfmpeg;
  btnComp.disabled = false;
  btnComp.textContent = t('ui.studio.modal_compress');
  $('#film-modal').hidden = false;
  if (aFfmpeg) lancerCompressionPrise();
}
$('#film-modal-fermer').addEventListener('click', fermerModalFilm);
$('#film-supprimer').addEventListener('click', fermerModalFilm);
$('#film-modal').addEventListener('click', ev => { if (ev.target === $('#film-modal')) fermerModalFilm(); });
$('#film-telecharger').addEventListener('click', () => {
  if (!priseActuelle) return;
  telecharger(priseActuelle.blob, priseActuelle.ext);
  toast(t('ui.studio.record_saved'));
});
$('#film-compresser').addEventListener('click', lancerCompressionPrise);

function creerEnregistreur(flux, format) {
  const essais = [
    { mimeType: format.type, videoBitsPerSecond: format.debit, ext: format.ext },
    { mimeType: 'video/mp4;codecs=avc1.640033', videoBitsPerSecond: format.debit, ext: 'mp4' },
    { mimeType: 'video/webm;codecs=h264', videoBitsPerSecond: format.debit, ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: Math.min(format.debit, 4e6), ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: Math.min(format.debit, 4e6), ext: 'webm' },
    { mimeType: 'video/webm', videoBitsPerSecond: Math.min(format.debit, 4e6), ext: 'webm' },
    { mimeType: '', videoBitsPerSecond: undefined, ext: 'webm' },
  ];
  for (const c of essais) {
    if (c.mimeType && !MediaRecorder.isTypeSupported(c.mimeType)) continue;
    try {
      const opts = c.mimeType ? { mimeType: c.mimeType, videoBitsPerSecond: c.videoBitsPerSecond } : undefined;
      const rec = new MediaRecorder(flux, opts);
      return { rec, type: rec.mimeType || c.mimeType || 'video/webm', ext: (rec.mimeType || c.mimeType).startsWith('video/mp4') ? 'mp4' : c.ext };
    } catch {}
  }
  throw new Error('MediaRecorder unavailable');
}

addEventListener('beforeunload', e => { if (film || compression) e.preventDefault(); });
async function filmer() {
  if (film) {
    try { if (film.state !== 'inactive') film.stop(); } catch {}
    return;
  }
  let flux;
  try {
    flux = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 }, displaySurface: 'browser' },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
      surfaceSwitching: 'include',
    });
  } catch (e) { return toast(t('ui.studio.record_cancelled', { err: e.message }), true); }

  const piste = flux.getVideoTracks()[0];
  if ('contentHint' in piste) { try { piste.contentHint = 'motion'; } catch {} }
  // Region Capture API: crop cleanly to the Studio workspace when recording the current tab
  try {
    if (typeof window.CropTarget !== 'undefined' && typeof piste.cropTo === 'function') {
      const cible = await window.CropTarget.fromElement($('#zone-studio'));
      await piste.cropTo(cible);
    }
  } catch {}

  const { width = 1920, height = 1080 } = piste.getSettings();
  const pref = choisirFilm(m => MediaRecorder.isTypeSupported(m), aFfmpeg, width, height);
  let recObj;
  try { recObj = creerEnregistreur(flux, pref); }
  catch (e) { flux.getTracks().forEach(tr => tr.stop()); return toast(t('ui.studio.rec_error', { err: e.message }), true); }

  const morceaux = [];
  recDebut = Date.now(); recPauseDebut = 0; recPauseTotal = 0; recOctets = 0;
  film = recObj.rec;
  film.ondataavailable = e => { if (e.data && e.data.size) { morceaux.push(e.data); recOctets += e.data.size; } };
  film.onerror = e => { toast(t('ui.studio.rec_error', { err: (e.error && e.error.message) || 'error' }), true); };
  film.onstop = () => {
    clearInterval(recChronoId); recChronoId = null;
    const dureeMs = (recPauseDebut ? recPauseDebut : Date.now()) - recDebut - recPauseTotal;
    flux.getTracks().forEach(tr => tr.stop());
    film = null;
    document.body.classList.remove('filme');
    libelleFilm();
    const blob = new Blob(morceaux, { type: recObj.type });
    if (!blob.size) return toast(t('ui.studio.rec_empty'), true);
    ouvrirModalFilm(blob, recObj.ext, dureeMs);
  };
  piste.addEventListener('ended', () => { if (film && film.state !== 'inactive') film.stop(); });
  try {
    film.start(1000);
  } catch (e) {
    flux.getTracks().forEach(tr => tr.stop());
    film = null;
    return toast(t('ui.studio.rec_error', { err: e.message }), true);
  }
  document.body.classList.add('filme');
  libelleFilm();
  recChronoId = setInterval(majHudFilm, 500);
}
$('#filmer').addEventListener('click', filmer);
$('#filmer-pause').addEventListener('click', () => {
  if (!film) return;
  if (film.state === 'recording') { recPauseDebut = Date.now(); film.pause(); }
  else if (film.state === 'paused') { recPauseTotal += Date.now() - recPauseDebut; recPauseDebut = 0; film.resume(); }
  majHudFilm();
});

// ---- Studio: live file tree, live typed code, scrolling terminal (data: /api/scene; logic: scene-logique.js) ----
const { diffLignes, fenetre, surligner, choisirEntree, reperes, choisirFilm } = window.SceneLogique;
const ANIME = !matchMedia('(prefers-reduced-motion: reduce)').matches;
const FRAPPE_MS = 650, CONTEXTE = 40, TERMINAL_MAX = 400, RATTRAPAGE = 2;
const pause = ms => new Promise(r => setTimeout(r, ms));
let sceneDepuis = 0, sceneVue = false, attente = [], enJeu = false, racine = null, rafraichirArbre = false;
const centrer = (boite, el) => { boite.scrollTop = el.offsetTop - boite.clientHeight / 2; };

const EXT_COULEURS = { js: '#f7df1e', mjs: '#f7df1e', ts: '#3178c6', html: '#e34f26', htm: '#e34f26', css: '#38bdf8', json: '#a3e635', ps1: '#60a5fa', lua: '#818cf8', luau: '#818cf8', md: '#cbd5e1', py: '#facc15', sh: '#34d399' };
const fichiersTouches = new Map(); // chemin -> { chemin, outil, avant, apres, existe, erreur, plus, moins, etat }
const ordreOngletsEd = [];         // most-recently-edited first
let fichierAffiche = null;

function majBoutonSuivre() {
  const b = $('#ed-suivre');
  b.setAttribute('aria-pressed', String(suivreDirect));
  b.textContent = suivreDirect ? t('ui.studio.follow_live') : t('ui.studio.paused_live');
}
$('#ed-suivre').addEventListener('click', () => {
  suivreDirect = !suivreDirect;
  majBoutonSuivre();
  if (suivreDirect && ordreOngletsEd.length) {
    const dernier = fichiersTouches.get(ordreOngletsEd[0]);
    if (dernier && dernier !== fichierAffiche) afficherFichierEditeur(dernier, false);
  }
});

function insererTrie(parent, nom, noeud) {
  const suivant = [...parent.enfants.entries()].filter(([k]) => k.localeCompare(nom) > 0).sort(([x], [y]) => x.localeCompare(y))[0];
  parent.enfants.set(nom, noeud);
  parent.el.insertBefore(noeud.el, suivant ? suivant[1].el : null);
}
function appliquerEtatArbreNoeud(chemin, noeud) {
  const info = fichiersTouches.get(chemin);
  const el = noeud.el;
  el.classList.remove('touche-m', 'touche-n', 'touche-d', 'touche-r', 'cliquable', 'courant', 'agent-live');
  el.style.removeProperty('--agent-c');
  const oldTag = el.querySelector('.f-agent');
  if (oldTag) oldTag.remove();
  const badge = el.querySelector('.f-badge');
  if (info) {
    el.classList.add('cliquable', 'touche-' + info.etat);
    if (badge) badge.textContent = info.etat === 'n' ? '+' : info.etat === 'd' ? 'D' : info.etat === 'r' ? '👁' : 'M';
  } else if (badge) {
    badge.textContent = '';
  }
  const liveSid = fichiersActifsParAgent.get(chemin);
  if (liveSid) {
    const s = infoSession(liveSid);
    if (s) {
      el.classList.add('agent-live');
      el.style.setProperty('--agent-c', s.couleur);
      const tag = Object.assign(document.createElement('span'), { className: 'f-agent', textContent: s.label });
      tag.style.setProperty('--agent-c', s.couleur);
      el.insertBefore(tag, badge || null);
    }
  }
  if (fichierAffiche && fichierAffiche.chemin === chemin) el.classList.add('courant');
}
function ajouterFichier(chemin, neuf) {
  const parts = chemin.split('/'); let n = racine;
  for (const p of parts.slice(0, -1)) {
    if (!n.enfants.has(p)) { const d = document.createElement('details'); d.append(Object.assign(document.createElement('summary'), { textContent: '📁 ' + p })); insererTrie(n, p, { el: d, enfants: new Map() }); }
    n = n.enfants.get(p); if (!n.enfants) return null;
  }
  const nom = parts.at(-1); if (n.enfants.has(nom)) return n.enfants.get(nom);
  const el = Object.assign(document.createElement('div'), { className: 'f' + (neuf ? ' neuf' : ''), title: chemin });
  const ext = nom.split('.').pop().toLowerCase();
  const dot = Object.assign(document.createElement('span'), { className: 'f-ext' });
  if (EXT_COULEURS[ext]) dot.style.background = EXT_COULEURS[ext];
  const spanNom = Object.assign(document.createElement('span'), { className: 'f-nom', textContent: nom });
  const badge = Object.assign(document.createElement('span'), { className: 'f-badge' });
  el.append(dot, spanNom, badge);
  el.addEventListener('click', () => {
    const info = fichiersTouches.get(chemin);
    if (!info) return;
    suivreDirect = ordreOngletsEd[0] === chemin;
    majBoutonSuivre();
    afficherFichierEditeur(info, false);
  });
  const f = { el, enfants: null };
  insererTrie(n, nom, f);
  appliquerEtatArbreNoeud(chemin, f);
  return f;
}
function trouver(chemin) { let n = racine; for (const p of chemin.split('/')) { n = n && n.enfants && n.enfants.get(p); } return n || null; }
function filtrerArbre() {
  const q = ($('#filtre-arbre').value || '').trim().toLowerCase();
  if (!racine) return;
  const marcher = noeud => {
    let visible = false;
    for (const enfant of noeud.enfants.values()) {
      if (enfant.enfants) {
        const ok = marcher(enfant);
        enfant.el.hidden = !ok;
        if ((q || seulementModifies) && ok) enfant.el.open = true;
        if (ok) visible = true;
      } else {
        const chemin = enfant.el.title || '';
        const okTexte = !q || chemin.toLowerCase().includes(q);
        const okMod = !seulementModifies || fichiersTouches.has(chemin);
        const ok = okTexte && okMod;
        enfant.el.hidden = !ok;
        if (ok) visible = true;
      }
    }
    return visible;
  };
  marcher(racine);
}
$('#filtre-arbre').addEventListener('input', filtrerArbre);
function setFiltreArbreModifies(oui) {
  seulementModifies = oui;
  if ($('#arbre-tous')) $('#arbre-tous').setAttribute('aria-pressed', String(!oui));
  $('#arbre-modifies').setAttribute('aria-pressed', String(oui));
  filtrerArbre();
}
if ($('#arbre-tous')) $('#arbre-tous').addEventListener('click', () => setFiltreArbreModifies(false));
$('#arbre-modifies').addEventListener('click', () => setFiltreArbreModifies(true));
$('#arbre-deplier').addEventListener('click', () => { for (const d of $('#arbre').querySelectorAll('details')) d.open = true; });
$('#arbre-replier').addEventListener('click', () => { for (const d of $('#arbre').querySelectorAll('details')) d.open = false; });

function construireArbre(liste, coupe) {
  racine = { el: document.createElement('div'), enfants: new Map() };
  for (const c of [...liste].sort((x, y) => x.localeCompare(y))) ajouterFichier(c, false);
  $('#arbre').replaceChildren(racine.el);
  arbreCoupeActuel = !!coupe; arbreLongueur = liste.length;
  $('#arbre-compte').textContent = t('ui.studio.files_count', { count: liste.length });
  $('#stat-fichiers').textContent = String(liste.length);
  if (coupe) $('#arbre').append(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.studio.tree_truncated', { count: liste.length }) }));
  if ($('#filtre-arbre').value || seulementModifies) filtrerArbre();
}
// ---- Living Studio: multiplayer autonomous agent cursors, pane focus, progressive folder opening ----
const curseursAgents = new Map();
const reposTimersAgents = new Map();
const fichiersActifsParAgent = new Map();
const focusParSession = new Map();
function majFocusPanneaux() {
  const actifs = new Map();
  for (const { el, couleur } of focusParSession.values()) {
    if (el && el.isConnected) actifs.set(el, couleur || '');
  }
  for (const p of document.querySelectorAll('.pane-focus')) {
    if (!actifs.has(p)) {
      p.classList.remove('pane-focus');
      p.style.removeProperty('--pane-c');
    }
  }
  for (const [el, couleur] of actifs) {
    el.classList.add('pane-focus');
    if (couleur) el.style.setProperty('--pane-c', couleur);
    else el.style.removeProperty('--pane-c');
  }
}
function focusPanneau(el, sessionId = '') {
  const cle = cleCurseur(sessionId);
  if (!el) {
    if (!sessionId) focusParSession.clear();
    else focusParSession.delete(cle);
  } else {
    const sess = sessionId ? infoSession(sessionId) : null;
    focusParSession.set(cle, { el, couleur: sess ? sess.couleur : '' });
  }
  majFocusPanneaux();
}
function cleCurseur(sessionId) {
  if (!sessionId) return '__default__';
  const s = infoSession(sessionId);
  return (s && s.label) || sessionId;
}
function obtenirCurseur(sessionId = '') {
  const cont = $('#agent-curseurs');
  if (!cont) return null;
  const cle = cleCurseur(sessionId);
  const sess = sessionId ? infoSession(sessionId) : null;
  let cur = curseursAgents.get(cle);
  if (!cur) {
    cur = document.createElement('div');
    cur.className = 'agent-curseur';
    cur.dataset.session = cle;
    cur.innerHTML = `<svg class="agent-fleche" viewBox="0 0 24 24" width="22" height="22"><path d="M4 3l7.2 18 2.6-6.7L20.5 11.7 4 3z" fill="currentColor" stroke="#030712" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="agent-bulle"><span class="agent-bulle-ico">✦</span><span class="agent-bulle-sess" hidden></span><span class="agent-bulle-txt">Gemini</span></span>`;
    cont.append(cur);
    curseursAgents.set(cle, cur);
  }
  const badge = cur.querySelector('.agent-bulle-sess');
  if (sess) {
    cur.style.setProperty('--agent-c', sess.couleur);
    badge.textContent = sess.label;
    badge.hidden = false;
  } else {
    cur.style.removeProperty('--agent-c');
    badge.hidden = true;
  }
  return cur;
}
function setCurseurClasse(sessionId, cls, actif) {
  const cur = curseursAgents.get(cleCurseur(sessionId));
  if (cur) cur.classList.toggle(cls, actif);
}
function retirerCurseur(cle, delaiMs = 1300) {
  if (!curseursAgents.has(cle) || reposTimersAgents.has(cle)) return;
  reposTimersAgents.set(cle, setTimeout(() => {
    reposTimersAgents.delete(cle);
    const cur = curseursAgents.get(cle);
    if (!cur) return;
    cur.classList.remove('tape', 'pense');
    cur.classList.add('sortie');
    focusParSession.delete(cle);
    majFocusPanneaux();
    setTimeout(() => {
      if (cur.classList.contains('sortie') && curseursAgents.get(cle) === cur) {
        cur.remove();
        curseursAgents.delete(cle);
        if (!curseursAgents.size) focusPanneau(null);
      }
    }, 240);
  }, delaiMs));
}
function effacerCurseurs() {
  for (const tm of reposTimersAgents.values()) clearTimeout(tm);
  reposTimersAgents.clear();
  curseursAgents.clear();
  focusParSession.clear();
  majFocusPanneaux();
  if ($('#agent-curseurs')) $('#agent-curseurs').replaceChildren();
}
function ondeClic(x, y, couleur = '') {
  const cont = $('#agent-ondes');
  if (!cont) return;
  const o = Object.assign(document.createElement('span'), { className: 'agent-onde' });
  o.style.left = x + 'px'; o.style.top = y + 'px';
  if (couleur) o.style.setProperty('--agent-c', couleur);
  cont.append(o);
  setTimeout(() => o.remove(), 450);
}
async function deplacerCurseurVers(el, label, cliquer = false, vite = false, sessionId = '', ratioX = 0.35, suivre = true) {
  if (!voirCurseur || !ANIME || !el || ongletActuel !== 'studio') return;
  const zone = $('#zone-studio'), cur = obtenirCurseur(sessionId);
  if (!zone || !cur) return;
  const zr = zone.getBoundingClientRect(), er = el.getBoundingClientRect();
  if (!er.width && !er.height) return;
  const cle = cleCurseur(sessionId);
  if (reposTimersAgents.has(cle)) { clearTimeout(reposTimersAgents.get(cle)); reposTimersAgents.delete(cle); }
  cur.hidden = false;
  cur.classList.remove('repos', 'sortie', 'tape');
  const txt = cur.querySelector('.agent-bulle-txt');
  if (label && txt) txt.textContent = label;
  const idx = [...curseursAgents.keys()].indexOf(cle);
  const decalX = curseursAgents.size > 1 ? ((idx % 3) * 16) : 0;
  const decalY = curseursAgents.size > 1 ? ((idx % 3) * 12) : 0;
  const x = Math.max(8, Math.min(zr.width - 48, er.left - zr.left + Math.min(er.width * ratioX, 180) + decalX));
  const y = Math.max(8, Math.min(zr.height - 32, er.top - zr.top + er.height * 0.5 + decalY));
  if (suivre) {
    cur.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    const rapide = vite || attente.length > 0;
    if (!rapide) await pause(vitesseStudio === 2 ? 70 : 130);
    if (cliquer) {
      const sess = sessionId ? infoSession(sessionId) : null;
      cur.classList.add('clic');
      ondeClic(x, y, sess ? sess.couleur : '');
      if (!rapide) await pause(vitesseStudio === 2 ? 45 : 85);
      cur.classList.remove('clic');
    }
  }
}
function reposerCurseur(sessionId = '') {
  const cibles = sessionId ? [cleCurseur(sessionId)] : [...curseursAgents.keys()];
  for (const cle of cibles) retirerCurseur(cle, 1100);
}
function extraireCheminCible(cible) {
  let s = String(cible || '').trim();
  if (!s) return '';
  const mBatch = /^[a-z_]+\(([^)]+)\)/.exec(s);
  if (mBatch) s = mBatch[1].split(',')[0].trim();
  return s.replace(/:\d+(?:-\d+|\+)?$/, '').replace(/\s+\(\d+\s+(?:ln|edits)\)$/, '').replace(/\s+\[[^\]]+\]$/, '').trim();
}
function synchroniserCurseursActifs(enCours) {
  const anciensFichiers = new Set(fichiersActifsParAgent.keys());
  fichiersActifsParAgent.clear();
  const parSession = new Map();
  for (const a of enCours) {
    const sid = a.sessionId || '';
    const cle = cleCurseur(sid);
    if (!parSession.has(cle)) parSession.set(cle, { sid, a });
    const ch = extraireCheminCible(a.cible);
    if (ch && !ch.startsWith('@') && sid) fichiersActifsParAgent.set(ch, sid);
  }
  if (racine) {
    const aMaj = new Set([...anciensFichiers, ...fichiersActifsParAgent.keys()]);
    for (const ch of aMaj) {
      const n = trouver(ch);
      if (n && !n.enfants) appliquerEtatArbreNoeud(ch, n);
    }
  }
  const cleReflexion = enReflexion ? cleCurseur(derniereAction.sessionId || '') : '';
  for (const cle of [...curseursAgents.keys()]) {
    if (!parSession.has(cle) && !enJeu && cle !== cleReflexion) {
      retirerCurseur(cle, 1200);
    }
  }
  if (!parSession.size || !voirCurseur || !ANIME || ongletActuel !== 'studio') return;
  for (const { sid, a } of parSession.values()) {
    const ch = extraireCheminCible(a.cible);
    let cibleEl = null;
    let paneEl = null;
    if (/write|edit|delete|move/.test(a.outil)) {
      paneEl = $('#cadre-editeur');
      cibleEl = $('#ed-code .ligne-active') || $('#ed-titre');
    } else if (/command|job/.test(a.outil) && voirTerminal) {
      paneEl = $('#pane-terminal');
      cibleEl = $('#pane-terminal .onglet');
    } else if (/search_files|find_files/.test(a.outil) && voirArbre) {
      paneEl = $('#pane-arbre');
      const n = ch && ch !== '.' ? trouver(ch) : null;
      cibleEl = n ? (n.enfants ? n.el.firstChild : n.el) : $('#filtre-arbre');
    } else if (ch && ch !== '.' && racine && voirArbre) {
      const n = trouver(ch);
      if (n) {
        paneEl = $('#pane-arbre');
        cibleEl = n.enfants ? n.el.firstChild : n.el;
      }
    }
    if (!cibleEl && voirArbre && racine) {
      paneEl = $('#pane-arbre');
      cibleEl = $('#filtre-arbre');
    }
    if (!cibleEl) cibleEl = $('#live-statut');
    if (paneEl) focusPanneau(paneEl, sid);
    const nomCourt = ch && ch !== '.' ? ch.split('/').pop() : (a.cible || '');
    const lbl = nomCourt ? `${a.outil} · ${nomCourt}` : a.outil;
    const suivrePos = !/command|job/.test(a.outil);
    deplacerCurseurVers(cibleEl, lbl, false, true, sid, 0.35, suivrePos);
  }
}
async function ouvrirCheminVivant(chemin, labelFichier, vite, sessionId = '') {
  if (!racine || !voirArbre || chemin.startsWith('@')) return null;
  if (chemin === '.' || chemin === './') {
    focusPanneau($('#pane-arbre'), sessionId);
    const cibleRacine = $('#filtre-arbre') || $('#arbre');
    await deplacerCurseurVers(cibleRacine, labelFichier, true, vite, sessionId);
    return cibleRacine;
  }
  const n = trouver(chemin);
  if (!n) return null;
  focusPanneau($('#pane-arbre'), sessionId);
  const dossiers = [];
  for (let e = n.el.parentElement; e && e !== racine.el; e = e.parentElement) {
    if (e.tagName === 'DETAILS' && !e.open) dossiers.unshift(e);
  }
  for (const d of dossiers) {
    const sum = d.firstElementChild;
    if (sum && !vite && attente.length === 0) {
      centrer($('#arbre'), sum);
      await deplacerCurseurVers(sum, t('ui.studio.cursor_open_dir', { dir: sum.textContent.replace(/^📁\s*/, '') }), true, vite, sessionId);
    }
    d.open = true;
    d.classList.add('ouvre-live');
    setTimeout(() => d.classList.remove('ouvre-live'), 450);
    if (!vite && attente.length === 0) await pause(vitesseStudio === 2 ? 25 : 45);
  }
  const cible = n.enfants ? n.el.firstChild : n.el;
  centrer($('#arbre'), cible);
  await deplacerCurseurVers(cible, labelFichier, true, vite, sessionId);
  return cible;
}

function marquer(chemin, effet) {
  if (!racine || chemin.startsWith('@')) return;
  let n = trouver(chemin);
  if (!n && effet === 'ecrit') { n = ajouterFichier(chemin, true); effet = 'neuf'; }
  if (!n) return;
  for (let e = n.el.parentElement; e && e !== racine.el; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true;
  const cible = n.enfants ? n.el.firstChild : n.el;
  cible.classList.remove('lu', 'ecrit', 'neuf', 'parti'); void cible.offsetWidth; cible.classList.add(effet);
  if (!n.enfants) appliquerEtatArbreNoeud(chemin, n);
  centrer($('#arbre'), cible);
  if (effet === 'parti') setTimeout(() => { if (!trouver(chemin)) return; n.el.remove(); const parts = chemin.split('/'); (trouver(parts.slice(0, -1).join('/')) || racine).enfants.delete(parts.at(-1)); }, 1200);
}

function majOngletsEditeur() {
  const barre = $('#ed-onglets');
  barre.replaceChildren(...ordreOngletsEd.map(chemin => {
    const info = fichiersTouches.get(chemin);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ed-tab';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(!!(fichierAffiche && fichierAffiche.chemin === chemin)));
    b.title = chemin;
    const dot = Object.assign(document.createElement('span'), { className: 'ed-tab-dot' + (!info.existe ? ' del' : info.etat === 'r' ? ' lu' : '') });
    const nom = Object.assign(document.createElement('span'), { className: 'ed-tab-nom', textContent: chemin.split('/').pop() });
    b.append(dot);
    if (info.sessionId && sessionMetaMap.size >= 2) {
      const s = infoSession(info.sessionId);
      if (s) {
        const sp = Object.assign(document.createElement('span'), { className: 'ed-tab-sess', textContent: s.label });
        sp.style.setProperty('--sess-c', s.couleur);
        b.append(sp);
      }
    }
    b.append(nom);
    if (info.plus || info.moins) {
      b.append(Object.assign(document.createElement('span'), { className: 'ed-tab-diff', textContent: `+${info.plus}/-${info.moins}` }));
    }
    b.addEventListener('click', () => {
      suivreDirect = ordreOngletsEd[0] === chemin;
      majBoutonSuivre();
      afficherFichierEditeur(info, false);
    });
    return b;
  }));
  if (racine) {
    for (const [ch] of fichiersTouches) { const n = trouver(ch); if (n && !n.enfants) appliquerEtatArbreNoeud(ch, n); }
  }
}

const ligneCode = (o, ext) => {
  const d = document.createElement('div'); d.className = 'l' + (o.type === '+' ? ' plus' : o.type === '-' ? ' moins' : o.type === '…' ? ' saut' : '');
  d.dataset.n = o.type === '-' ? '−' : o.type === '…' ? '' : o.n;
  if (o.type === '…') d.textContent = t('ui.studio.skipped_lines', { count: o.saute }); else if (o.type !== '+') d.innerHTML = surligner(o.t, ext);
  return d;
};
function majStatsDiff(plus, moins) {
  const st = $('#ed-stats');
  if (!plus && !moins) { st.hidden = true; return; }
  st.hidden = false;
  st.innerHTML = `<span class="diff-plus">+${plus}</span><span class="diff-moins">−${moins}</span>`;
}
async function afficherFichierEditeur(e, animer) {
  fichierAffiche = e;
  $('#ed-vide').hidden = true;
  $('#ed-copier').disabled = e.avant === null && e.apres === null;
  const btnUndo = $('#ed-annuler');
  if (btnUndo) { btnUndo.hidden = !e.changeId; btnUndo.dataset.changeId = e.changeId ? String(e.changeId) : ''; }
  majOngletsEditeur();
  const titre = $('#ed-titre'), code = $('#ed-code'), boite = $('#editeur'), ext = e.chemin.split('.').pop().toLowerCase();
  const sessBadgeEl = $('#ed-sess-badge');
  if (sessBadgeEl) {
    if (e.sessionId && sessionMetaMap.size >= 2) {
      sessBadgeEl.innerHTML = badgeSessionHtml(e.sessionId);
      sessBadgeEl.hidden = false;
    } else {
      sessBadgeEl.hidden = true;
      sessBadgeEl.innerHTML = '';
    }
  }
  const badgeMode = $('#ed-badge');
  if (badgeMode) {
    const mapBadge = { r: ['badge-lu', 'ui.studio.badge_read'], m: ['badge-m', 'ui.studio.badge_edit'], n: ['badge-n', 'ui.studio.badge_new'], d: ['badge-d', 'ui.studio.badge_deleted'] };
    const cfg = mapBadge[e.etat];
    if (cfg) { badgeMode.className = 'ed-mode-badge ' + cfg[0]; badgeMode.textContent = t(cfg[1]); badgeMode.hidden = false; }
    else badgeMode.hidden = true;
  }
  titre.textContent = `${e.outil} → ${e.chemin}${e.existe ? '' : t('ui.studio.deleted_tag')}`; titre.className = 'actif';
  if (e.avant === null && e.apres === null) {
    majStatsDiff(0, 0);
    $('#reperes').replaceChildren();
    code.replaceChildren(Object.assign(document.createElement('div'), { className: 'l saut', textContent: e.erreur ? t('ui.studio.unreadable', { err: e.erreur }) : e.existe ? t('ui.studio.not_shown') : t('ui.studio.deleted_body') }));
    return;
  }
  majStatsDiff(e.plus, e.moins);

  // Clean full code mode (explicit Code view or Read-only file preview)
  if ((modeEditeur === 'code' || e.etat === 'r') && !animer) {
    const texte = e.existe ? (e.apres ?? '') : (e.avant ?? '');
    const lignesBrutes = texte === '' ? [] : texte.split('\n');
    const debutLu = Number(e.debut) || 0;
    const finLu = Number(e.fin) || (debutLu ? debutLu + 25 : 0);
    let premiereLue = null;
    code.replaceChildren(...lignesBrutes.map((txt, idx) => {
      const num = idx + 1;
      const d = document.createElement('div');
      const estLue = debutLu > 0 && num >= debutLu && num <= finLu;
      d.className = 'l' + (estLue ? ' ligne-lue' : '');
      d.dataset.n = num;
      d.innerHTML = surligner(txt, ext);
      if (estLue && !premiereLue) premiereLue = d;
      return d;
    }));
    $('#reperes').replaceChildren();
    majHunks();
    if (premiereLue) centrer(boite, premiereLue);
    else boite.scrollTop = 0;
    return premiereLue;
  }

  const diff = diffLignes(e.avant ?? '', e.apres ?? '');
  const ops = fenetre(diff, CONTEXTE);
  const lignes = ops.map(o => ({ o, el: ligneCode(o, ext) }));
  code.replaceChildren(...lignes.map(l => l.el));
  const retirees = lignes.filter(l => l.o.type === '-').map(l => l.el), ajouts = lignes.filter(l => l.o.type === '+');
  const premier = retirees[0] || (ajouts[0] && ajouts[0].el); if (premier) centrer(boite, premier);
  poserReperes(lignes.map(l => l.o.type), lignes.map(l => l.el));
  majHunks();
  const vite = !animer || vitesseStudio === 0;
  if (vite) {
    if (animer) retirees.forEach(l => l.remove());
    ajouts.forEach(l => { l.el.innerHTML = surligner(l.o.t, ext); });
    const visibles = [...code.children];
    poserReperes(visibles.map(el => el.classList.contains('plus') ? '+' : el.classList.contains('moins') ? '-' : ' '), visibles);
    majHunks();
    return ajouts[0] ? ajouts[0].el : premier;
  }
  const facteurFile = attente.length >= 2 ? 0.18 : attente.length >= 1 ? 0.38 : 0.85;
  const duree = Math.max(180, (vitesseStudio === 2 ? FRAPPE_MS * 0.45 : FRAPPE_MS) * facteurFile);
  if (retirees.length) {
    await pause(vitesseStudio === 2 ? 60 : Math.round(120 * facteurFile));
    retirees.forEach(l => l.classList.add('efface'));
    await pause(vitesseStudio === 2 ? 100 : Math.round(180 * facteurFile));
    retirees.forEach(l => l.remove());
  }
  const total = ajouts.reduce((s, l) => s + l.o.t.length + 1, 0), parTic = Math.max(2, Math.ceil(total / (duree / 16)));
  const curseur = Object.assign(document.createElement('span'), { className: 'curseur' });
  const nomCourt = e.chemin.split('/').pop();
  const lblFrappe = e.etat === 'n' ? t('ui.studio.cursor_create', { file: nomCourt }) : t('ui.studio.cursor_edit', { file: nomCourt });
  let derniereLigneSuivie = null;
  for (const { o, el } of ajouts) {
    if (fichierAffiche !== e) { curseur.remove(); el.classList.remove('ligne-active'); return; }
    el.classList.add('ligne-active');
    const txt = document.createTextNode(''); el.replaceChildren(txt, curseur); centrer(boite, el);
    if (el !== derniereLigneSuivie && e.sessionId !== undefined) {
      derniereLigneSuivie = el;
      deplacerCurseurVers(el, `${lblFrappe} :${o.n}`, false, true, e.sessionId || '', 0.22);
    }
    for (let i = 0; i < o.t.length; i += parTic) { if (fichierAffiche !== e) { curseur.remove(); el.classList.remove('ligne-active'); return; } txt.data = o.t.slice(0, i + parTic); await new Promise(requestAnimationFrame); }
    el.innerHTML = surligner(o.t, ext);
    el.classList.remove('ligne-active');
  }
  curseur.remove();
  const restantes = [...code.children]; poserReperes(restantes.map(el => el.classList.contains('plus') ? '+' : ' '), restantes);
  majHunks();
  return ajouts.at(-1)?.el || premier;
}
function ajouterFil(ico, titre, metaHtml, onClick) {
  const liste = $('#fil-liste');
  nbFil++;
  $('#fil-compte').textContent = String(nbFil);
  const now = Date.now();
  if (!tourCourantEl || now - dernierTourTs > 4500) {
    nbTours++;
    tourCourantCount = 1;
    tourCourantEl = document.createElement('div');
    tourCourantEl.className = 'fil-tour';
    tourCourantEl.textContent = t('ui.studio.turn_label', { n: nbTours, count: 1 });
    liste.prepend(tourCourantEl);
  } else {
    tourCourantCount++;
    tourCourantEl.textContent = t('ui.studio.turn_label', { n: nbTours, count: tourCourantCount });
  }
  dernierTourTs = now;
  const item = Object.assign(document.createElement('div'), { className: 'fil-item' + (onClick ? ' cliquable' : '') });
  const ic = Object.assign(document.createElement('span'), { className: 'fil-ico', textContent: ico });
  const corps = Object.assign(document.createElement('div'), { className: 'fil-corps' });
  const l1 = Object.assign(document.createElement('div'), { className: 'fil-ligne' });
  l1.append(
    Object.assign(document.createElement('span'), { className: 'fil-titre', textContent: titre, title: titre }),
    Object.assign(document.createElement('span'), { className: 'fil-heure', textContent: new Date().toLocaleTimeString().slice(0, 8) })
  );
  corps.append(l1);
  if (metaHtml) {
    const m = Object.assign(document.createElement('div'), { className: 'fil-meta' });
    m.innerHTML = metaHtml;
    corps.append(m);
  }
  item.append(ic, corps);
  if (onClick) item.addEventListener('click', onClick);
  tourCourantEl.after(item);
  while (liste.childElementCount > 180) liste.lastChild.remove();
}
function majListeChangements() {
  const cont = $('#chg-liste'), cpt = $('#chg-compte');
  if (!cont) return;
  const mods = [...fichiersTouches.values()].filter(f => f.etat !== 'r');
  if (cpt) cpt.textContent = String(mods.length);
  cont.replaceChildren(...mods.map(info => {
    const row = Object.assign(document.createElement('div'), { className: 'chg-item', title: info.chemin });
    const left = Object.assign(document.createElement('div'), { className: 'chg-item-info' });
    left.append(Object.assign(document.createElement('span'), { className: 'chg-item-nom', textContent: info.chemin }));
    const meta = Object.assign(document.createElement('div'), { className: 'chg-item-meta' });
    const stats = (info.plus || info.moins) ? `<span class="diff-plus">+${info.plus}</span><span class="diff-moins">−${info.moins}</span>` : '';
    meta.innerHTML = `${info.sessionId ? badgeSessionHtml(info.sessionId) : ''}${stats}<span>${info.outil}</span>`;
    left.append(meta);
    row.append(left);
    if (info.changeId) {
      const b = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.studio.undo_file') });
      b.addEventListener('click', async ev => {
        ev.stopPropagation();
        await avecChargement(b, async () => {
          const r = await api('mcp-annuler', { id: info.changeId, port: instancePort }).catch(err => ({ ok: false, message: err.message }));
          toast(r.message, !r.ok); await Promise.all([sonder(), sonderScene()]);
        });
      });
      row.append(b);
    }
    row.addEventListener('click', () => {
      suivreDirect = ordreOngletsEd[0] === info.chemin;
      majBoutonSuivre();
      afficherFichierEditeur(info, false);
    });
    return row;
  }));
}
function pousserTimeline(snap) {
  historiqueScene.push(snap);
  if (historiqueScene.length > 150) historiqueScene.shift();
  const bar = $('#studio-timeline'), rng = $('#tl-range'), info = $('#tl-info'), btnLive = $('#tl-live');
  if (!bar || !rng) return;
  if (historiqueScene.length >= 2) bar.hidden = false;
  rng.max = String(historiqueScene.length - 1);
  if (suivreDirect) {
    timelineIdx = historiqueScene.length - 1;
    rng.value = String(timelineIdx);
    if (info) info.textContent = `${t('ui.studio.timeline_step', { cur: timelineIdx + 1, total: historiqueScene.length })} · ${snap.label}`;
    if (btnLive) { btnLive.setAttribute('aria-pressed', 'true'); btnLive.textContent = t('ui.studio.timeline_live'); }
  }
}
function allerTimeline(idx) {
  if (!historiqueScene.length) return;
  const clamped = Math.max(0, Math.min(historiqueScene.length - 1, idx));
  timelineIdx = clamped;
  const snap = historiqueScene[clamped];
  const isLast = clamped === historiqueScene.length - 1;
  suivreDirect = isLast;
  majBoutonSuivre();
  if ($('#tl-range')) $('#tl-range').value = String(clamped);
  if ($('#tl-info')) $('#tl-info').textContent = `${t('ui.studio.timeline_step', { cur: clamped + 1, total: historiqueScene.length })} · ${snap.label}`;
  if ($('#tl-live')) {
    $('#tl-live').setAttribute('aria-pressed', String(isLast));
    $('#tl-live').textContent = isLast ? t('ui.studio.timeline_live') : t('ui.studio.timeline_replay');
  }
  if (snap.entree) afficherFichierEditeur(snap.entree, false);
  else if (snap.type === 'cmd' && !voirTerminal) $('#toggle-terminal').click();
}
if ($('#tl-range')) $('#tl-range').addEventListener('input', ev => allerTimeline(Number(ev.target.value)));
if ($('#tl-prev')) $('#tl-prev').addEventListener('click', () => allerTimeline((timelineIdx < 0 ? historiqueScene.length - 1 : timelineIdx) - 1));
if ($('#tl-next')) $('#tl-next').addEventListener('click', () => allerTimeline((timelineIdx < 0 ? 0 : timelineIdx) + 1));
if ($('#tl-live')) $('#tl-live').addEventListener('click', () => allerTimeline(historiqueScene.length - 1));
async function jouerEcrit(e, vite) {
  const diff = (e.avant === null && e.apres === null) ? [] : diffLignes(e.avant ?? '', e.apres ?? '');
  const entree = {
    chemin: e.chemin, outil: e.outil, avant: e.avant, apres: e.apres, existe: e.existe, erreur: e.erreur,
    changeId: e.changeId || 0, sessionId: e.sessionId || '',
    plus: diff.filter(o => o.type === '+').length,
    moins: diff.filter(o => o.type === '-').length,
    etat: !e.existe ? 'd' : e.avant === null ? 'n' : 'm',
  };
  fichiersTouches.set(e.chemin, entree);
  $('#stat-modifies').textContent = String([...fichiersTouches.values()].filter(f => f.etat !== 'r').length);
  majListeChangements();
  pousserTimeline({ type: 'ecrit', label: e.chemin.split('/').pop(), entree });
  if (apercuBase && /\.(html?|css|js|svg|json)$/i.test(e.chemin)) {
    const cibleHtml = /\.html?$/i.test(e.chemin) && e.existe ? e.chemin : apercuPage;
    if (cibleHtml) chargerApercu(apercuBase, cibleHtml, true);
  }
  const idx = ordreOngletsEd.indexOf(e.chemin);
  if (idx !== -1) ordreOngletsEd.splice(idx, 1);
  ordreOngletsEd.unshift(e.chemin);
  if (ordreOngletsEd.length > 20) ordreOngletsEd.pop();
  const sessBadge = e.sessionId ? badgeSessionHtml(e.sessionId) : '';
  const metaDiff = sessBadge + ((entree.plus || entree.moins) ? `<span class="diff-plus">+${entree.plus}</span><span class="diff-moins">−${entree.moins}</span><span>${e.outil}</span>` : `<span>${e.outil}</span>`);
  ajouterFil(e.existe ? (entree.etat === 'n' ? '✨' : '✏️') : '🗑️', e.chemin, metaDiff, () => {
    suivreDirect = ordreOngletsEd[0] === entree.chemin;
    majBoutonSuivre();
    afficherFichierEditeur(entree, false);
  });
  const nomCourt = e.chemin.split('/').pop();
  const lbl = !e.existe ? t('ui.studio.cursor_delete', { file: nomCourt })
    : entree.etat === 'n' ? t('ui.studio.cursor_create', { file: nomCourt })
    : t('ui.studio.cursor_edit', { file: nomCourt });
  if (!trouver(e.chemin) && e.existe) ajouterFichier(e.chemin, true);
  await ouvrirCheminVivant(e.chemin, lbl, vite || attente.length > 0, e.sessionId || '');
  marquer(e.chemin, e.existe ? 'ecrit' : 'parti');
  if (e.avant === null && e.apres === null && e.existe) rafraichirArbre = true;
  if (seulementModifies) filtrerArbre();
  if (suivreDirect) {
    focusPanneau($('#cadre-editeur'), e.sessionId || '');
    await deplacerCurseurVers($('#ed-titre'), lbl, false, true, e.sessionId || '');
    setCurseurClasse(e.sessionId || '', 'tape', true);
    await afficherFichierEditeur(entree, !vite);
    setCurseurClasse(e.sessionId || '', 'tape', false);
  } else majOngletsEditeur();
}
function poserReperes(types, els) {
  $('#reperes').replaceChildren(...reperes(types).map(r => {
    const i = Math.round(r.pos * types.length), m = document.createElement('i');
    m.className = r.t === '+' ? 'plus' : 'moins'; m.style.top = (r.pos * 100) + '%';
    m.addEventListener('click', () => { if (els[i] && els[i].isConnected) centrer($('#editeur'), els[i]); });
    return m;
  }));
}

async function jouerCmd(e, vite) {
  const term = $('#terminal');
  nbCmds++;
  $('#term-compte').textContent = t('ui.studio.cmd_count', { count: nbCmds });
  $('#stat-cmds').textContent = String(nbCmds);
  $('#term-dot').className = 'term-dot ' + (e.ok ? 'ok' : 'ko');
  ajouterFil('⌨️', e.commande, `${e.sessionId ? badgeSessionHtml(e.sessionId) : ''}<span class="term-badge ${e.ok ? 'ok' : 'ko'}">${e.ok ? 'OK' : 'ERR'}</span>`, () => {
    if (!voirTerminal) $('#toggle-terminal').click();
    $('#terminal').scrollTop = $('#terminal').scrollHeight;
  });
  if (voirTerminal) {
    focusPanneau($('#pane-terminal'), e.sessionId || '');
    const t0Cmd = Date.now();
    const blocCmd = Object.assign(document.createElement('div'), { className: 'term-bloc en-cours' });
    const entCmd = Object.assign(document.createElement('div'), { className: 'term-entete' });
    const invCmd = Object.assign(document.createElement('span'), { className: 'invite', textContent: '$ ' + e.commande });
    const spnCmd = Object.assign(document.createElement('span'), { className: 'term-chrono', textContent: '0.0s' });
    if (e.sessionId) { const s = infoSession(e.sessionId); const sp = Object.assign(document.createElement('span'), { className: 'sess-tag', textContent: s.label }); sp.style.setProperty('--sess-c', s.couleur); entCmd.append(sp); }
    entCmd.append(invCmd, spnCmd);
    blocCmd.append(entCmd);
    term.append(blocCmd);
    term.scrollTop = term.scrollHeight;
    await deplacerCurseurVers($('#pane-terminal .onglet'), `${t('ui.studio.cursor_cmd')} · ${e.commande.slice(0, 28)}`, false, true, e.sessionId || '', 0.35, false);
    setCurseurClasse(e.sessionId || '', 'tape', true);
    const ticCmd = setInterval(() => { spnCmd.textContent = `${((Date.now() - t0Cmd) / 1000).toFixed(1)}s`; }, 100);
    await pause(vite || vitesseStudio === 0 || attente.length > 0 ? 40 : 120);
    clearInterval(ticCmd);
    blocCmd.remove();
  }
  const bloc = Object.assign(document.createElement('div'), { className: 'term-bloc' });
  const entete = Object.assign(document.createElement('div'), { className: 'term-entete' });
  const invite = Object.assign(document.createElement('span'), { className: 'invite' + (e.ok ? '' : ' rate') });
  const heure = Object.assign(document.createElement('span'), { className: 'term-heure', textContent: new Date().toLocaleTimeString().slice(0, 8) });
  const badge = Object.assign(document.createElement('span'), { className: 'term-badge ' + (e.ok ? 'ok' : 'ko'), textContent: e.ok ? 'OK' : 'ERR' });
  const corps = Object.assign(document.createElement('div'), { className: 'term-sortie' });
  if (e.sessionId) { const s = infoSession(e.sessionId); const sp = Object.assign(document.createElement('span'), { className: 'sess-tag', textContent: s.label }); sp.style.setProperty('--sess-c', s.couleur); entete.append(sp); }
  entete.append(invite, heure, badge);
  bloc.append(entete, corps);
  term.append(bloc);
  while (term.childElementCount > TERMINAL_MAX) term.firstChild.remove();
  term.scrollTop = term.scrollHeight;
  const cmd = '$ ' + e.commande;
  if (vite || vitesseStudio === 0 || attente.length > 0) invite.textContent = cmd;
  else for (let i = 1; i <= cmd.length; i += Math.max(2, Math.ceil(cmd.length / 18))) { invite.textContent = cmd.slice(0, i); await pause(vitesseStudio === 2 ? 5 : 9); }
  invite.textContent = cmd;
  const sortie = e.sortie.replace(/\s+$/, '').split('\n'), delai = Math.min(vitesseStudio === 2 ? 8 : 16, 280 / Math.max(1, sortie.length));
  for (const l of sortie) {
    corps.append(Object.assign(document.createElement('div'), { className: (vite || vitesseStudio === 0) ? '' : 'neuf', textContent: l }));
    term.scrollTop = term.scrollHeight;
    if (!vite && vitesseStudio !== 0 && attente.length === 0) await pause(delai);
  }
}
async function jouerScene() {
  enJeu = true;
  arreterReflexion(false);
  majStatutLive(true);
  try {
    while (attente.length) {
      const e = attente.shift(), vite = !ANIME || vitesseStudio === 0 || attente.length >= RATTRAPAGE;
      if (e.type === 'lu') {
        derniereAction = { type: 'lu', cible: e.chemin, sessionId: e.sessionId || '' };
        const nomCourt = e.chemin === '.' ? '.' : e.chemin.split('/').pop();
        const plageTxt = e.debut ? `:${e.debut}${e.fin ? '-' + e.fin : '+'}` : '';
        const lblLu = e.motif
          ? `${e.outil === 'find_files' ? '🧭' : '🔎'} ${e.motif}`
          : t('ui.studio.cursor_read', { file: `${nomCourt}${plageTxt}` });
        let entreeLu = fichiersTouches.get(e.chemin);
        if (!entreeLu && e.contenu !== undefined) {
          entreeLu = { chemin: e.chemin, outil: e.outil, avant: e.contenu, apres: e.contenu, existe: true, erreur: '', changeId: 0, sessionId: e.sessionId || '', debut: e.debut || 0, fin: e.fin || 0, plus: 0, moins: 0, etat: 'r' };
          fichiersTouches.set(e.chemin, entreeLu);
          const idx = ordreOngletsEd.indexOf(e.chemin);
          if (idx !== -1) ordreOngletsEd.splice(idx, 1);
          ordreOngletsEd.unshift(e.chemin);
          if (ordreOngletsEd.length > 20) ordreOngletsEd.pop();
        } else if (entreeLu && e.debut) {
          entreeLu.debut = e.debut;
          entreeLu.fin = e.fin || 0;
        }
        await ouvrirCheminVivant(e.chemin, lblLu, vite || attente.length > 0, e.sessionId || '');
        marquer(e.chemin, 'lu');
        ajouterFil('📖', `${e.chemin}${plageTxt}`, `${e.sessionId ? badgeSessionHtml(e.sessionId) : ''}<span>${e.motif || e.outil || 'read'}</span>`, entreeLu ? () => {
          suivreDirect = ordreOngletsEd[0] === entreeLu.chemin;
          majBoutonSuivre();
          afficherFichierEditeur(entreeLu, false);
        } : null);
        if (entreeLu) {
          pousserTimeline({ type: 'lu', label: `${nomCourt}${plageTxt}`, entree: entreeLu });
          if (suivreDirect) {
            focusPanneau($('#cadre-editeur'), e.sessionId || '');
            const ligneCible = await afficherFichierEditeur(entreeLu, false);
            await deplacerCurseurVers(ligneCible || $('#ed-titre'), lblLu, false, true, e.sessionId || '', 0.25);
          } else majOngletsEditeur();
        }
        if (!vite && attente.length === 0) await pause(25);
      }
      else if (e.type === 'ecrit') { derniereAction = { type: 'ecrit', cible: e.chemin, sessionId: e.sessionId || '' }; await jouerEcrit(e, vite); }
      else if (e.type === 'cmd') { derniereAction = { type: 'cmd', cible: e.commande, sessionId: e.sessionId || '' }; pousserTimeline({ type: 'cmd', label: e.commande.slice(0, 32) }); await jouerCmd(e, vite); setCurseurClasse(e.sessionId || '', 'tape', false); }
    }
  } finally {
    enJeu = false;
    demarrerReflexion();
    majStatutLive(false);
  }
}
async function sonderScene() {
  const s = await api('scene' + mcpQuery(`depuis=${sceneDepuis}${!racine || rafraichirArbre ? '&arbre=1' : ''}`));
  if (s.absent || s.erreur) { racine = null; sceneDepuis = 0; sceneVue = false; return; }
  if (s.seq < sceneDepuis) { sceneDepuis = 0; sceneVue = false; racine = null; return; }
  if (s.sessions) syncSessionsMeta(s.sessions);
  if (s.arbre) {
    construireArbre(s.arbre, s.arbreCoupe); rafraichirArbre = false;
    if (s.apercu && !apercuPage) {
      const entreeHtml = choisirEntree(s.arbre);
      if (entreeHtml) chargerApercu(s.apercu, entreeHtml, false);
    }
  } else if (s.apercu && !apercuBase) {
    apercuBase = s.apercu;
  }
  sceneDepuis = s.seq;
  if (!sceneVue) { sceneVue = true; return; }
  attente.push(...s.evenements);
  if (!enJeu && attente.length) jouerScene();
}

// ---- Running Easy MCP ----
const li = (txt, cls) => Object.assign(document.createElement('li'), { textContent: txt, className: cls || '' });
function afficherMcp(m) {
  dernierMcp = m;
  document.body.dataset.mcp = m.enMarche ? 'oui' : 'non';
  majLibelleEtat();

  // Smart initial tab or auto-switch from Launch -> Studio when MCP comes online
  if (mcpEtaitEnMarche === null) {
    if (!localStorage.getItem('onglet')) ouvrirOnglet(m.enMarche ? 'studio' : 'lancer', false);
  } else if (!mcpEtaitEnMarche && m.enMarche && ongletActuel === 'lancer') {
    ouvrirOnglet('studio');
  }
  mcpEtaitEnMarche = !!m.enMarche;

  const badgeSeance = $('#badge-seance');
  const instBarre = $('#instances-barre'), instPilules = $('#instances-pilules'), sessPilules = $('#sessions-pilules');
  const carteInst = $('#carte-instances');
  if (!m.enMarche) {
    arreterReflexion(false);
    $('#mcp-resume').textContent = m.erreur || t('ui.bar.mcp_stopped_hint');
    $('#mcp-resume').title = '';
    badgeSeance.hidden = true;
    $('#badge-studio').hidden = true;
    instBarre.hidden = true; sessPilules.hidden = true; carteInst.hidden = true;
    majConfortBadges(null);
    return;
  }

  // Multi-folder interactive instance pills + Launch tab Running Instances card
  if (m.port && m.port !== instancePort) { instancePort = m.port; localStorage.setItem('instance_port', String(instancePort)); }
  const insts = m.instances || [];
  instBarre.hidden = insts.length === 0;
  const sigInst = insts.map(i => `${i.port}:${i.dossier}:${i.sandbox}:${i.port === m.port}`).join('|') + '|' + (m.enCours && m.enCours.length > 0 ? 1 : 0);
  if (instPilules.dataset.sig !== sigInst) {
    instPilules.dataset.sig = sigInst;
    instPilules.replaceChildren(...insts.map(i => {
      const actif = i.port === m.port;
      const p = document.createElement('div');
      p.className = 'inst-pill' + (actif ? ' actif' : '') + (actif && m.enCours && m.enCours.length ? ' travaille' : '');
      p.title = `${i.dossier} (port ${i.port})`;
      const dot = Object.assign(document.createElement('span'), { className: 'inst-dot' });
      const lbl = Object.assign(document.createElement('span'), { textContent: `${i.sandbox ? '🛡' : '📁'} ${nomDossier(i.dossier)}` });
      const bCopy = Object.assign(document.createElement('button'), { type: 'button', className: 'inst-act', textContent: '📋', title: t('ui.btn.copy_link') });
      bCopy.addEventListener('click', async ev => {
        ev.stopPropagation();
        await avecChargement(bCopy, async () => {
          const r = await api('action', { nom: 'lien', port: i.port }).catch(e => ({ ok: false, message: e.message }));
          if (r.ok) animerCopie(bCopy);
          toast(r.message, !r.ok);
        });
      });
      p.append(dot, lbl, bCopy);
      if (!i.sandbox) {
        const bStop = Object.assign(document.createElement('button'), { type: 'button', className: 'inst-act danger', textContent: '×', title: t('ui.bar.stop_instance_title') });
        bStop.addEventListener('click', async ev => {
          ev.stopPropagation();
          await avecChargement(bStop, async () => {
            const r = await api('action', { nom: 'arreter-instance', port: i.port }).catch(e => ({ ok: false, message: e.message }));
            toast(r.message, !r.ok); await sonder();
          });
        });
        p.append(bStop);
      }
      p.addEventListener('click', () => {
        if (instancePort === i.port) return;
        instancePort = i.port; localStorage.setItem('instance_port', String(instancePort));
        sessionFiltre = ''; resetVueStudio(); sonder(); sonderScene();
      });
      return p;
    }));
  }
  majCarteInstances(insts, m.port);

  // Multi-session colored pills (Studio) & Connected Sessions list (Session tab)
  const sessList = (m.sessions || []).filter(s => s.active > 0 || s.calls > 0);
  syncSessionsMeta(sessList);
  sessPilules.hidden = sessList.length < 2;
  if (sessList.length >= 2) {
    if (sessionFiltre && !sessList.some(s => s.id === sessionFiltre)) sessionFiltre = '';
    const enCoursParSess = new Map();
    for (const a of (m.enCours || [])) { if (a.sessionId && !enCoursParSess.has(a.sessionId)) enCoursParSess.set(a.sessionId, a.outil); }
    const sigS = sessList.map(s => `${s.id}:${s.label}:${s.calls}:${s.active}:${enCoursParSess.get(s.id) || ''}`).join('|') + '|' + sessionFiltre + '|' + langue;
    if (sessPilules.dataset.sig !== sigS) {
      sessPilules.dataset.sig = sigS;
      const bAll = Object.assign(document.createElement('button'), { type: 'button', className: 'sess-pill', textContent: t('ui.studio.all_sessions', { count: sessList.length }) });
      bAll.setAttribute('aria-pressed', String(!sessionFiltre));
      bAll.addEventListener('click', () => { if (!sessionFiltre) return; sessionFiltre = ''; resetVueStudio(); sonder(); sonderScene(); });
      sessPilules.replaceChildren(bAll, ...sessList.map(s => {
        const meta = infoSession(s.id);
        const liveTool = enCoursParSess.get(s.id) || '';
        const b = Object.assign(document.createElement('button'), { type: 'button', className: 'sess-pill' + ((s.active || liveTool) ? ' actif' : ''), title: `${s.client || 'MCP'} · ${s.calls} call(s)` });
        b.style.setProperty('--sess-c', meta.couleur);
        b.setAttribute('aria-pressed', String(sessionFiltre === s.id));
        b.innerHTML = `<span class="sess-dot"></span><span>${meta.label}</span>${liveTool ? `<span class="sess-pill-act">· ${liveTool}</span>` : `<small class="doux">(${s.calls})</small>`}`;
        b.addEventListener('click', () => { sessionFiltre = sessionFiltre === s.id ? '' : s.id; resetVueStudio(); sonder(); sonderScene(); });
        return b;
      }));
    }
  } else if (sessionFiltre) {
    sessionFiltre = '';
  }
  majSessionsSeance(sessList);
  majConfortBadges(m);

  $('#mcp-resume').textContent = t('ui.bar.mcp_summary', { folder: nomDossier(m.dossier), calls: m.appels, min: m.minutes });
  $('#mcp-resume').title = m.dossier;
  badgeSeance.textContent = String(m.appels);
  badgeSeance.hidden = !m.appels;

  // Session KPIs
  $('#kpi-dossier').textContent = nomDossier(m.dossier);
  $('#kpi-dossier').title = m.dossier;
  $('#kpi-tunnel').textContent = m.tunnel + (m.tunnelErreur ? t('ui.session.tunnel_error', { err: m.tunnelErreur }) : '');
  $('#kpi-lien').textContent = m.lien ? t('ui.session.link_ready') : t('ui.session.link_pending');
  $('#kpi-duree').textContent = `${m.minutes} min`;
  $('#kpi-appels').textContent = String(m.appels);
  $('#kpi-erreurs').textContent = t('ui.session.kpi_errors', { count: m.erreurs });

  const etats = { readOnly: m.lectureSeule, disableShell: !m.shell, skipJail: m.horsDossier };
  for (const c of document.querySelectorAll('input[data-mcp]')) {
    if (document.activeElement !== c) c.checked = c.dataset.inverse ? !etats[c.dataset.mcp] : etats[c.dataset.mcp];
  }
  $('#ligne-hors').classList.toggle('actif', !!m.horsDossier);

  $('#mcp-taches').replaceChildren(...(m.taches.length ? m.taches.map(job => {
    const l = li(''); const sp = Object.assign(document.createElement('span'), { textContent: job.commande });
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.session.stop_job') });
    b.addEventListener('click', () => avecChargement(b, async () => {
      const r = await api('mcp-arreter', { id: job.id, port: instancePort }).catch(e => ({ ok: false, message: e.message }));
      toast(r.message, !r.ok); await sonder();
    }));
    l.append(sp, b); return l;
  }) : [li(t('ui.session.none'), 'doux')]));

  $('#mcp-changements').replaceChildren(...(m.changements.length ? m.changements.map(c => {
    const l = li('', c.annule ? 'doux' : '');
    const sp = Object.assign(document.createElement('span'), { textContent: `${c.heure} #${c.id} ${c.resume}${c.annule ? t('ui.session.undone') : ''}` });
    l.append(sp);
    if (!c.annule) {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.session.undo') });
      b.addEventListener('click', () => avecChargement(b, async () => {
        const r = await api('mcp-annuler', { id: c.id, port: instancePort }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      }));
      l.append(b);
    }
    return l;
  }) : [li(t('ui.session.none_yet'), 'doux')]));

  afficherDirect(m);
  afficherAppelsFiltres(m.derniers || []);
}
function afficherAppelsFiltres(liste) {
  const q = ($('#filtre-appels') && $('#filtre-appels').value || '').trim().toLowerCase();
  const filtres = liste.filter(a => {
    if (filtreAppelsMode === 'errors' && a.ok) return false;
    if (q && !`${a.outil} ${a.cible || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
  $('#mcp-appels').replaceChildren(...(filtres.length ? filtres.map(a => {
    const l = li('', a.ok ? '' : 'refuse');
    const st = Object.assign(document.createElement('span'), { className: a.ok ? 'appel-ok' : 'appel-ko', textContent: a.ok ? '✓' : '✗' });
    const h = Object.assign(document.createElement('span'), { className: 'doux', textContent: a.heure });
    const nm = Object.assign(document.createElement('span'), { textContent: a.outil + (a.cible ? ' · ' + a.cible : '') });
    const ms = Object.assign(document.createElement('span'), { className: 'appel-ms', textContent: `${a.ms} ms` });
    if (a.sessionId) { const s = infoSession(a.sessionId); const sp = Object.assign(document.createElement('span'), { className: 'sess-tag', textContent: s.label }); sp.style.setProperty('--sess-c', s.couleur); l.append(sp); }
    l.append(st, h, nm, ms);
    return l;
  }) : [li(t('ui.session.none_yet'), 'doux')]));
}
function majCarteInstances(insts, actifPort) {
  const carte = $('#carte-instances'), cont = $('#liste-instances'), cpt = $('#instances-compte');
  if (!carte) return;
  carte.hidden = !insts.length;
  cpt.textContent = String(insts.length);
  cont.replaceChildren(...insts.map(i => {
    const c = Object.assign(document.createElement('div'), { className: 'instance-card' + (i.port === actifPort ? ' actif' : '') });
    const top = Object.assign(document.createElement('div'), { className: 'instance-card-top' });
    top.append(
      Object.assign(document.createElement('span'), { className: 'instance-card-nom', textContent: nomDossier(i.dossier), title: i.dossier }),
      Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: i.sandbox ? '🛡 Sandbox' : `📁 :${i.port}` })
    );
    const p = Object.assign(document.createElement('div'), { className: 'instance-card-path', textContent: i.dossier, title: i.dossier });
    const acts = Object.assign(document.createElement('div'), { className: 'instance-card-actions' });
    const bView = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.launch.view_studio') });
    bView.addEventListener('click', () => {
      if (instancePort !== i.port) { instancePort = i.port; localStorage.setItem('instance_port', String(instancePort)); sessionFiltre = ''; resetVueStudio(); }
      ouvrirOnglet('studio'); sonder(); sonderScene();
    });
    const bCopy = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.btn.copy_link') });
    bCopy.addEventListener('click', () => avecChargement(bCopy, async () => {
      const r = await api('action', { nom: 'lien', port: i.port }).catch(e => ({ ok: false, message: e.message }));
      if (r.ok) animerCopie(bCopy);
      toast(r.message, !r.ok);
    }));
    acts.append(bView, bCopy);
    if (!i.sandbox) {
      const bStop = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn danger', textContent: t('ui.bar.stop_instance') });
      bStop.addEventListener('click', () => avecChargement(bStop, async () => {
        const r = await api('action', { nom: 'arreter-instance', port: i.port }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      }));
      acts.append(bStop);
    }
    c.append(top, p, acts);
    return c;
  }));
}
function majSessionsSeance(sessList) {
  const cont = $('#mcp-sessions');
  if (!cont) return;
  if (!sessList.length) { cont.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.session.none_yet') })); return; }
  cont.replaceChildren(...sessList.map(s => {
    const meta = infoSession(s.id);
    const row = Object.assign(document.createElement('div'), { className: 'session-row' });
    const info = Object.assign(document.createElement('div'), { className: 'session-row-info' });
    const tag = Object.assign(document.createElement('span'), { className: 'sess-tag', textContent: meta.label });
    tag.style.setProperty('--sess-c', meta.couleur);
    const txt = Object.assign(document.createElement('span'), { textContent: `${s.client || 'MCP'} · ${s.calls} ${t('ui.session.kpi_calls').toLowerCase()}${s.errors ? ` (${s.errors} err)` : ''}` });
    info.append(tag, txt);
    const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: sessionFiltre === s.id ? t('ui.session.unfilter') : t('ui.session.filter_btn') });
    btn.setAttribute('aria-pressed', String(sessionFiltre === s.id));
    btn.addEventListener('click', () => { sessionFiltre = sessionFiltre === s.id ? '' : s.id; resetVueStudio(); sonder(); sonderScene(); });
    row.append(info, btn);
    return row;
  }));
}
function majConfortBadges(m) {
  const cont = $('#confort-badges');
  if (!cont) return;
  const pills = [
    { txt: '⚡ batch_read (0 prompt)', ok: true },
    { txt: '✍️ write_files / batch (1 prompt)', ok: true },
  ];
  if (m) {
    pills.push({ txt: (m.lectureSeule ? '🔒 ' : '✏️ ') + t('ui.session.read_only') + ': ' + (m.lectureSeule ? 'ON' : 'OFF'), ok: !m.lectureSeule });
    pills.push({ txt: '⌨️ ' + t('ui.session.shell') + ': ' + (m.shell ? 'ON' : 'OFF'), ok: m.shell });
  }
  cont.replaceChildren(...pills.map(p => Object.assign(document.createElement('span'), { className: 'confort-pill' + (p.ok ? ' ok' : ''), textContent: p.txt })));
}
// Studio in-editor search (Ctrl+F)
let edMatches = [], edMatchIdx = -1;
function nettoyerRechercheEditeur() {
  for (const m of $('#ed-code').querySelectorAll('mark.ed-match')) m.replaceWith(document.createTextNode(m.textContent));
  $('#ed-code').normalize();
  edMatches = []; edMatchIdx = -1;
}
function lancerRechercheEditeur() {
  nettoyerRechercheEditeur();
  const q = ($('#ed-recherche-input').value || '').trim();
  const cpt = $('#ed-recherche-compte');
  if (!q) { cpt.textContent = '0/0'; return; }
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const walker = document.createTreeWalker($('#ed-code'), NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const val = n.nodeValue;
    if (!re.test(val)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0, m;
    while ((m = re.exec(val)) !== null) {
      if (m.index > last) frag.append(document.createTextNode(val.slice(last, m.index)));
      const mk = Object.assign(document.createElement('mark'), { className: 'ed-match', textContent: m[0] });
      edMatches.push(mk);
      frag.append(mk);
      last = m.index + m[0].length;
    }
    if (last < val.length) frag.append(document.createTextNode(val.slice(last)));
    n.replaceWith(frag);
  }
  if (edMatches.length) allerMatchEditeur(0);
  else cpt.textContent = '0/0';
}
function allerMatchEditeur(idx) {
  if (!edMatches.length) return;
  if (edMatches[edMatchIdx]) edMatches[edMatchIdx].classList.remove('courant');
  edMatchIdx = (idx + edMatches.length) % edMatches.length;
  const cur = edMatches[edMatchIdx];
  cur.classList.add('courant');
  cur.scrollIntoView({ block: 'center', behavior: 'smooth' });
  $('#ed-recherche-compte').textContent = `${edMatchIdx + 1}/${edMatches.length}`;
}
function ouvrirRechercheEditeur() {
  $('#ed-recherche').hidden = false;
  $('#ed-recherche-input').focus();
  $('#ed-recherche-input').select();
  lancerRechercheEditeur();
}
function fermerRechercheEditeur() {
  $('#ed-recherche').hidden = true;
  nettoyerRechercheEditeur();
}
for (const c of document.querySelectorAll('input[data-mcp]')) c.addEventListener('change', async () => {
  if (c.dataset.mcp === 'skipJail' && c.checked && !confirm(t('ui.session.skip_jail_confirm'))) { c.checked = false; return; }
  await avecChargement(c, async () => {
    const r = await api('mcp-reglage', { port: instancePort, [c.dataset.mcp]: c.dataset.inverse ? !c.checked : c.checked }).catch(e => ({ ok: false, message: e.message }));
    toast(r.message, !r.ok); await sonder();
  });
});

// ---- Pinned favorites & recent folder chips ----
function sauverFavoris() { localStorage.setItem('dossiers_favoris', JSON.stringify(favorisDossiers)); }
function basculerFavori(chemin) {
  const norm = chemin.trim().toLowerCase();
  const idx = favorisDossiers.findIndex(f => f.trim().toLowerCase() === norm);
  if (idx >= 0) favorisDossiers.splice(idx, 1);
  else favorisDossiers.unshift(chemin);
  sauverFavoris();
  majPucesRecents(recentsListe);
}
function creerPuceDossier(chemin, courant) {
  const norm = chemin.trim().toLowerCase();
  const epingle = favorisDossiers.some(f => f.trim().toLowerCase() === norm);
  const wrap = Object.assign(document.createElement('div'), { className: 'puce-dossier-wrap' + (norm === courant ? ' actif' : ''), title: chemin });
  const b = Object.assign(document.createElement('button'), { type: 'button', className: 'puce-dossier', textContent: nomDossier(chemin), title: chemin });
  b.addEventListener('click', () => {
    $('#dos').value = chemin;
    $('#dos').dispatchEvent(new Event('change'));
  });
  const star = Object.assign(document.createElement('button'), { type: 'button', className: 'puce-etoile' + (epingle ? ' epingle' : ''), textContent: epingle ? '★' : '☆', title: t(epingle ? 'ui.launch.unpin' : 'ui.launch.pin') });
  star.addEventListener('click', ev => { ev.stopPropagation(); basculerFavori(chemin); });
  wrap.append(b, star);
  return wrap;
}
function majPucesRecents(liste) {
  recentsListe = liste || [];
  const courant = ($('#dos').value || '').trim().toLowerCase();
  const wrapFav = $('#bloc-favoris'), contFav = $('#favoris-chips');
  if (wrapFav && contFav) {
    wrapFav.hidden = !favorisDossiers.length;
    contFav.replaceChildren(...favorisDossiers.slice(0, 8).map(c => creerPuceDossier(c, courant)));
  }
  const wrap = $('#bloc-recents'), cont = $('#recents-chips');
  if (!recentsListe.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  cont.replaceChildren(...recentsListe.slice(0, 6).map(c => creerPuceDossier(c, courant)));
}

// ---- Browse dialog ----
async function choisirChemin(type, depart) {
  const { id } = await api('parcourir', { type, depart });
  for (;;) { await new Promise(r => setTimeout(r, 400)); const r = await api('parcourir-resultat', { id }); if (r.fini) return r.chemin; }
}
async function parcourirVers(bouton, champEl, type) {
  bouton.disabled = true; bouton.textContent = t('ui.launch.browsing');
  try { const c = await choisirChemin(type, champEl.value); if (c) { champEl.value = c; champEl.dispatchEvent(new Event('change')); } } catch (e) { toast(e.message, true); }
  bouton.disabled = false; bouton.textContent = t('ui.launch.browse');
}

// ---- Actions ----
document.addEventListener('click', async ev => {
  const b = ev.target.closest('[data-action]'); if (!b || b.disabled || b.classList.contains('en-cours')) return;
  if (b.dataset.action === 'restaurer' && !confirm(t('ui.settings.restore_confirm'))) return;
  await avecChargement(b, async () => {
    try {
      const r = await api('action', { nom: b.dataset.action, dossier: $('#dos').value, port: instancePort });
      if (r.ok && b.dataset.action === 'lien') animerCopie(b);
      toast(r.message, !r.ok);
      await sonder();
      if (r.recharger) await chargerConfig();
    } catch (e) { toast(e.message, true); }
  });
});
$('#parcourir-dos').addEventListener('click', ev => parcourirVers(ev.currentTarget, $('#dos'), 'dossier'));

// ---- Window state ----
const memoriser = corps => api('memoire', corps).catch(e => toast(t('ui.msg.memory_failed', { err: e.message }), true));
$('#dos').addEventListener('change', () => {
  memoriser({ dossier: $('#dos').value });
  const courant = ($('#dos').value || '').trim().toLowerCase();
  for (const p of document.querySelectorAll('.puce-dossier-wrap')) p.classList.toggle('actif', (p.title || '').trim().toLowerCase() === courant);
});
let fenetreMinuteur;
const noterFenetre = () => { clearTimeout(fenetreMinuteur); fenetreMinuteur = setTimeout(() => memoriser({ fenetre: { largeur: outerWidth, hauteur: outerHeight, x: screenX, y: screenY } }), 800); };
addEventListener('resize', noterFenetre);
let derniereplace = `${screenX},${screenY}`;
setInterval(() => { if (document.hidden) return; const p = `${screenX},${screenY}`; if (p !== derniereplace) { derniereplace = p; noterFenetre(); } }, 2500);

// ---- Settings (grouped cards + instant search) ----
function champ(c) {
  let el;
  if (c.type === 'oui-non') { el = Object.assign(document.createElement('input'), { type: 'checkbox', checked: c.valeur === 'True' }); el.className = 'interrupteur'; }
  else if (c.type === 'choix') { el = document.createElement('select'); for (const o of c.choix) el.add(new Option(o.l, o.v, false, o.v === c.valeur)); }
  else { el = Object.assign(document.createElement('input'), { type: c.type === 'nombre' ? 'number' : 'text', value: c.valeur }); if (c.type === 'nombre') { el.min = c.min; el.max = c.max; } }
  el.dataset.cle = c.k; el.dataset.type = c.type; el.id = 'c-' + c.k.replace(/\W/g, '_');
  return el;
}
function filtrerReglages() {
  const q = ($('#filtre-reglages').value || '').trim().toLowerCase();
  let visibles = 0;
  for (const g of $('#formulaire').querySelectorAll('.groupe-reglages')) {
    const titre = (g.dataset.groupe || '').toLowerCase();
    let dansGroupe = 0;
    for (const l of g.querySelectorAll('.ligne')) {
      const ok = !q || titre.includes(q) || (l.dataset.recherche || '').includes(q);
      l.hidden = !ok;
      if (ok) { dansGroupe++; visibles++; }
    }
    g.hidden = dansGroupe === 0;
  }
  $('#reglages-vide').hidden = visibles > 0;
}
$('#filtre-reglages').addEventListener('input', filtrerReglages);

function construireListeDossiersMap(c, ligne) {
  let map = {};
  try { const parsed = JSON.parse(c.valeur || '{}'); if (parsed && typeof parsed === 'object') map = parsed; } catch {}
  const wrap = Object.assign(document.createElement('div'), { className: 'dossiers-map-wrap' });
  const liste = Object.assign(document.createElement('div'), { className: 'liste-dossiers-map' });
  const vide = Object.assign(document.createElement('p'), { className: 'doux dossiers-map-vide', textContent: t('ui.settings.read_folders_empty') });
  const hidden = Object.assign(document.createElement('input'), { type: 'hidden', value: JSON.stringify(map) });
  hidden.dataset.cle = c.k; hidden.dataset.type = c.type; hidden.id = 'c-' + c.k.replace(/\W/g, '_');

  const syncEtSauver = () => {
    const out = {};
    let incomplets = 0;
    for (const row of liste.querySelectorAll('.item-dossier-map')) {
      const a = row.querySelector('.input-alias').value.trim();
      const p = row.querySelector('.input-chemin').value.trim();
      if (!a && !p) continue;
      if (!a || !p) { incomplets++; continue; }
      out[a] = p;
    }
    vide.hidden = liste.children.length > 0;
    if (incomplets > 0) return;
    hidden.value = JSON.stringify(out);
    enregistrerChamp(hidden, ligne);
  };

  const ajouterLigne = (alias = '', chemin = '', focus = false) => {
    const row = Object.assign(document.createElement('div'), { className: 'item-dossier-map' });
    const aliasWrap = Object.assign(document.createElement('div'), { className: 'alias-wrap' });
    aliasWrap.append(Object.assign(document.createElement('span'), { className: 'alias-prefix', textContent: '@' }));
    const inAlias = Object.assign(document.createElement('input'), {
      type: 'text', className: 'input-alias', value: alias,
      placeholder: t('ui.settings.alias_placeholder'), autocomplete: 'off', spellcheck: false
    });
    aliasWrap.append(inAlias);
    const inChemin = Object.assign(document.createElement('input'), {
      type: 'text', className: 'input-chemin', value: chemin,
      placeholder: t('ui.settings.path_placeholder'), autocomplete: 'off', spellcheck: false
    });
    const btnBrowse = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.launch.browse') });
    btnBrowse.addEventListener('click', () => parcourirVers(btnBrowse, inChemin, 'dossier'));
    const btnDel = Object.assign(document.createElement('button'), {
      type: 'button', className: 'btn-suppr-dossier', textContent: '✕', title: t('ui.settings.remove_folder')
    });
    btnDel.addEventListener('click', () => { row.remove(); syncEtSauver(); });
    inAlias.addEventListener('change', syncEtSauver);
    inChemin.addEventListener('change', syncEtSauver);
    row.append(aliasWrap, inChemin, btnBrowse, btnDel);
    liste.append(row);
    vide.hidden = true;
    if (focus) inAlias.focus();
  };

  for (const [alias, chemin] of Object.entries(map)) {
    if (alias && chemin) ajouterLigne(alias, String(chemin), false);
  }
  vide.hidden = liste.children.length > 0;

  const btnAdd = Object.assign(document.createElement('button'), {
    type: 'button', className: 'mini-btn btn-ajout-dossier', textContent: t('ui.settings.add_folder')
  });
  btnAdd.addEventListener('click', () => ajouterLigne('', '', true));
  wrap.append(hidden, vide, liste, btnAdd);
  return wrap;
}

function construireFormulaire(champs) {
  const f = $('#formulaire'); f.replaceChildren();
  let groupe = '', carte = null;
  for (const c of champs) {
    if (c.groupe !== groupe) {
      groupe = c.groupe;
      carte = Object.assign(document.createElement('div'), { className: 'carte groupe-reglages' });
      carte.dataset.groupe = groupe;
      carte.append(Object.assign(document.createElement('h2'), { textContent: groupe }));
      f.append(carte);
    }
    const l = document.createElement('div'); l.className = 'ligne';
    l.dataset.recherche = `${c.libelle} ${c.aide} ${c.k}`.toLowerCase();
    if (c.type === 'dossiers-map') {
      l.classList.add('ligne-dossiers-map');
      const lib = Object.assign(document.createElement('label'), { textContent: c.libelle });
      const widget = construireListeDossiersMap(c, l);
      l.append(lib, widget);
      l.append(Object.assign(document.createElement('p'), { className: 'aide doux', textContent: c.aide }));
      l.append(Object.assign(document.createElement('p'), { className: 'erreur-champ', hidden: true }));
      carte.append(l);
      continue;
    }
    const lib = Object.assign(document.createElement('label'), { textContent: c.libelle }); const el = champ(c); lib.htmlFor = el.id;
    if (c.k.startsWith('bac:') && !c.k.startsWith('bac:superviseur.')) {
      lib.append(Object.assign(document.createElement('span'), { className: 'badge-redemarrage', textContent: t('ui.settings.restart_badge'), title: t('ui.settings.restart_hint') }));
    }
    l.append(lib, el);
    if (c.type === 'dossier' || c.type === 'fichier') {
      const p = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.launch.browse') });
      p.addEventListener('click', () => parcourirVers(p, el, c.type));
      l.append(p);
    } else l.append(document.createElement('span'));
    l.append(Object.assign(document.createElement('p'), { className: 'aide doux', textContent: c.aide }));
    l.append(Object.assign(document.createElement('p'), { className: 'erreur-champ', hidden: true }));
    el.addEventListener('change', () => enregistrerChamp(el, l));
    carte.append(l);
  }
  if ($('#filtre-reglages').value) filtrerReglages();
}

// ---- Auto-save ----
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
  aFfmpeg = cfg.ffmpeg;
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
  majPucesRecents(cfg.recents);
  construireFormulaire(cfg.champs);
  appliquerTextes();
}
(async () => {
  try {
    majDispositionStudio();
    TEXTES = await fetch('/textes.json').then(r => r.json());
    await chargerConfig(); await sonder(); setInterval(() => { if (!document.hidden) sonder(); }, 3000);
    $('#ed-chercher').addEventListener('click', ouvrirRechercheEditeur);
    $('#ed-recherche-fermer').addEventListener('click', fermerRechercheEditeur);
    $('#ed-recherche-input').addEventListener('input', lancerRechercheEditeur);
    $('#ed-recherche-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); allerMatchEditeur(edMatchIdx + (e.shiftKey ? -1 : 1)); }
      else if (e.key === 'Escape') { e.preventDefault(); fermerRechercheEditeur(); }
    });
    $('#ed-recherche-prev').addEventListener('click', () => allerMatchEditeur(edMatchIdx - 1));
    $('#ed-recherche-next').addEventListener('click', () => allerMatchEditeur(edMatchIdx + 1));
    $('#ed-annuler').addEventListener('click', () => {
      const btn = $('#ed-annuler');
      const id = Number(btn.dataset.changeId);
      if (!id) return;
      avecChargement(btn, async () => {
        const r = await api('mcp-annuler', { id, port: instancePort }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await Promise.all([sonder(), sonderScene()]);
      });
    });
    $('#appels-tous').addEventListener('click', () => { filtreAppelsMode = 'all'; $('#appels-tous').setAttribute('aria-pressed', 'true'); $('#appels-erreurs').setAttribute('aria-pressed', 'false'); if (dernierMcp) afficherAppelsFiltres(dernierMcp.derniers || []); });
    $('#appels-erreurs').addEventListener('click', () => { filtreAppelsMode = 'errors'; $('#appels-tous').setAttribute('aria-pressed', 'false'); $('#appels-erreurs').setAttribute('aria-pressed', 'true'); if (dernierMcp) afficherAppelsFiltres(dernierMcp.derniers || []); });
    $('#filtre-appels').addEventListener('input', () => { if (dernierMcp) afficherAppelsFiltres(dernierMcp.derniers || []); });
    async function copierTexte(txt, btn) {
      if (!txt) { toast(t('ui.session.link_pending'), true); return; }
      try { await navigator.clipboard.writeText(txt); animerCopie(btn); toast(t('ui.session.connect_copied')); }
      catch { toast(t('ui.studio.copy_failed'), true); }
    }
    $('#copier-url-http').addEventListener('click', e => copierTexte(dernierMcp && dernierMcp.lien, e.currentTarget));
    $('#copier-url-sse').addEventListener('click', e => copierTexte(dernierMcp && dernierMcp.lienSse, e.currentTarget));
    $('#copier-config-json').addEventListener('click', e => {
      const url = dernierMcp && dernierMcp.lien;
      if (!url) { toast(t('ui.session.link_pending'), true); return; }
      const cfg = JSON.stringify({ mcpServers: { 'easy-mcp': { url } } }, null, 2);
      copierTexte(cfg, e.currentTarget);
    });
    let sondeScene = false, sceneTimer = null, directTimer = null, dernierActifTs = Date.now();
    async function declencherSondeScene() {
      if (sondeScene || document.hidden) return;
      sondeScene = true;
      try { await sonderScene(); }
      catch (e) { $('#ed-titre').textContent = t('ui.studio.live_interrupted', { err: e.message }); }
      finally { sondeScene = false; }
    }
    const boucleScene = async () => {
      if (document.hidden) { sceneTimer = null; return; }
      await declencherSondeScene();
      const actif = $('#zone-studio').classList.contains('travaille') || enJeu;
      if (actif) dernierActifTs = Date.now();
      const reposMs = Date.now() - dernierActifTs;
      const delai = actif ? 200 : (reposMs > 15000 ? 900 : 450);
      sceneTimer = setTimeout(boucleScene, delai);
    };
    boucleScene();

    const boucleDirect = async () => {
      if (document.hidden) { directTimer = null; return; }
      let actif = false;
      try {
        const res = afficherDirect(await api('mcp' + mcpQuery()));
        actif = !!(res && res.actif);
        if (actif) dernierActifTs = Date.now();
        if (res && res.nouveauxAppels) { dernierActifTs = Date.now(); declencherSondeScene(); }
      } catch {}
      const reposMs = Date.now() - dernierActifTs;
      const delai = actif ? 140 : (reposMs > 15000 ? 800 : 320);
      directTimer = setTimeout(boucleDirect, delai);
    };
    boucleDirect();

    document.addEventListener('visibilitychange', () => {
      const cache = document.hidden;
      document.body.classList.toggle('en-veille', cache);
      if (!cache) {
        dernierActifTs = Date.now();
        sonder();
        if (!sceneTimer) boucleScene();
        if (!directTimer) boucleDirect();
      }
    });
  } catch (e) {
    $('#connexion').hidden = false; $('#connexion').textContent = t('ui.banner.connect_failed', { err: e.message });
  }
})();
