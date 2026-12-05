// rebound-mcp web page: display only. Everything goes through the local server API. Styling is in themes.css.
const params = new URLSearchParams(location.search);
const JETON = params.get('t') || sessionStorage.getItem('jeton') || '';
sessionStorage.setItem('jeton', JETON);
const EMBED_MODE = params.get('embed') === '1' || params.get('embed') === 'true';
const NATIVE_MODE = params.get('native') === '1';
const URL_TAB = params.get('tab') || '';
const URL_THEME = params.get('theme') || '';
const URL_LANG = params.get('lang') || '';
const URL_DENSITY = params.get('density') || '';
const URL_INSTANCE = Number(params.get('instance') || '0');
if (params.has('t')) {
  params.delete('t');
  const qs = params.toString();
  history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);   // keep token out of the address bar
}
if (EMBED_MODE) document.body.classList.add('mode-embed');

const $ = (s, r = document) => r.querySelector(s);
const nomDossier = p => (p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p || '-';

// ---- Languages ----
let TEXTES = { fr: {}, en: {} };
let langue = (URL_LANG === 'fr' || URL_LANG === 'en') ? URL_LANG : (localStorage.getItem('langue') || 'en');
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
let instancePort = URL_INSTANCE || Number(localStorage.getItem('instance_port') || '0');
let sessionFiltre = '';
let vueMultiPref = localStorage.getItem('studio_vue_multi') === '1';
let vueMultiLayout = ['grid', 'cols', 'rows'].includes(localStorage.getItem('studio_multi_layout'))
  ? localStorage.getItem('studio_multi_layout')
  : 'grid';
let vueMultiActifsSeulement = localStorage.getItem('studio_multi_actifs') === '1';
let vueMultiActive = false;
let instancesConnues = [];
let filtreAppelsMode = ['all', 'errors', 'read', 'write'].includes(localStorage.getItem('seance_filtre_appels'))
  ? localStorage.getItem('seance_filtre_appels')
  : 'all';
const appelsOuverts = new Set();
function sauverPrefs(patch) {
  if (!patch || typeof patch !== 'object' || !Object.keys(patch).length) return;
  api('prefs', patch).catch(() => {});
}
let appVersion = '';
let dernierUpdate = null;
let updateDismissedVer = sessionStorage.getItem('upd_dismissed') || '';
let densiteCompacte = URL_DENSITY ? URL_DENSITY === 'compact' : localStorage.getItem('densite') === 'compact';
let animationsReduites = localStorage.getItem('reduced_motion') === '1';
let confirmCallback = null;
let hostTasksListe = [];
let mcpServersListe = [];
let discoveredMcpListe = [];
let computerUsePresetsListe = [];
let computerUseEnvInfo = null;
let lspServersListe = [];
let detectedLspListe = [];
let mcpHarnessFiltre = '';
let reglagesProjet = '';
let reglagesProjetsListe = [];
let filtreModifiesSeulement = false;
async function ouvrirReglagesProjet(dossier) {
  reglagesProjet = dossier || '';
  filtreModifiesSeulement = false;
  if ($('#cb-filtre-modifies')) $('#cb-filtre-modifies').checked = false;
  ouvrirOnglet('reglages');
  await chargerConfig();
}
let favorisDossiers = (() => { try { return JSON.parse(localStorage.getItem('dossiers_favoris') || '[]'); } catch { return []; } })();
let recentsListe = [];
const SESSION_COULEURS = ['#38bdf8', '#a855f7', '#10b981', '#f59e0b', '#ec4899', '#6366f1'];
const sessionMetaMap = new Map();
let nextSessionColorIdx = 0;
function couleurPourLabel(label, fallbackIdx = null) {
  const s = String(label || '');
  const mS = /^S(\d+)$/.exec(s);
  if (mS) return SESSION_COULEURS[Math.max(0, Number(mS[1]) - 1) % SESSION_COULEURS.length];
  const mHash = /#(\d+)$/.exec(s);
  if (mHash) return SESSION_COULEURS[Math.max(0, Number(mHash[1]) - 1) % SESSION_COULEURS.length];
  if (typeof fallbackIdx === 'number') return SESSION_COULEURS[fallbackIdx % SESSION_COULEURS.length];
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return SESSION_COULEURS[h % SESSION_COULEURS.length];
}
function syncSessionsMeta(sessList) {
  const actifs = new Set((sessList || []).map(s => s.id));
  for (const k of [...sessionMetaMap.keys()]) if (!actifs.has(k)) sessionMetaMap.delete(k);
  const usedColors = new Set([...sessionMetaMap.values()].map(v => v.couleur));
  for (const s of (sessList || [])) {
    const label = s.label || 'S1';
    const prev = sessionMetaMap.get(s.id);
    if (prev) {
      prev.label = label;
      continue;
    }
    let couleur = SESSION_COULEURS.find(c => !usedColors.has(c));
    if (!couleur) couleur = couleurPourLabel(label, nextSessionColorIdx++);
    usedColors.add(couleur);
    sessionMetaMap.set(s.id, { id: s.id, label, couleur });
  }
}
function infoSession(id) {
  if (!id) return null;
  if (sessionMetaMap.has(id)) return sessionMetaMap.get(id);
  const info = { id, label: 'S1', couleur: SESSION_COULEURS[0] };
  sessionMetaMap.set(id, info);
  return info;
}
const echappeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function badgeSessionHtml(id) {
  const s = infoSession(id);
  return s ? `<span class="sess-tag" style="--sess-c:${echappeHtml(s.couleur)}">${echappeHtml(s.label)}</span>` : '';
}
function animerCopie(el) {
  if (!el) return;
  el.classList.add('copie-ok');
  setTimeout(() => el.classList.remove('copie-ok'), 1100);
}
function pulseElement(el, cls, ms = 650) {
  if (!ANIME || !el || !el.isConnected) return;
  const timers = el._pulseTimers || (el._pulseTimers = {});
  if (timers[cls]) { clearTimeout(timers[cls]); delete timers[cls]; }
  const arm = () => {
    if (!el.isConnected) return;
    el.classList.add(cls);
    timers[cls] = setTimeout(() => {
      delete timers[cls];
      if (el.isConnected) el.classList.remove(cls);
    }, ms);
  };
  if (el.classList.contains(cls)) {
    el.classList.remove(cls);
    requestAnimationFrame(arm);
  } else {
    arm();
  }
}
const projTransitions = new Map();
let updInstalling = false;
function majGlobalProgress() {
  const bar = $('#global-progress');
  if (!bar) return;
  const etatBusy = !!(dernierEtat && ['allumage', 'extinction', 'nettoyage'].includes(dernierEtat.etat));
  bar.hidden = !(etatBusy || compression || updInstalling || projTransitions.size > 0);
}
function majSandboxStepper(e) {
  const box = $('#sandbox-stepper');
  if (!box) return;
  const visible = e && ['allumage', 'allume', 'extinction', 'nettoyage', 'erreur'].includes(e.etat);
  box.hidden = !visible;
  if (!visible) return;
  const steps = [...box.querySelectorAll('[data-sb-step]')];
  const txt = `${(e.details || []).join(' ')} ${(e.msg && e.msg.texte) || ''}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let activeIdx = 1;
  if (/drive|synchro|rclone/.test(txt)) activeIdx = 0;
  else if (/garde|guard|reseau|network/.test(txt)) activeIdx = 2;
  else if (/pret|ready|allume/.test(txt)) activeIdx = 3;
  for (const el of steps) {
    const idx = Number(el.dataset.sbStep);
    el.classList.remove('done', 'active', 'err');
    if (e.etat === 'allume') el.classList.add('done');
    else if (e.etat === 'allumage') {
      if (idx < activeIdx) el.classList.add('done');
      else if (idx === activeIdx) el.classList.add('active');
    } else if (e.etat === 'extinction' || e.etat === 'nettoyage') {
      if (idx < 3) el.classList.add('done');
      else el.classList.add('active');
    } else if (e.etat === 'erreur') {
      if (idx < activeIdx) el.classList.add('done');
      else if (idx === activeIdx) el.classList.add('err');
    }
  }
}
function majHealthUI(state, ms = 0) {
  const pill = $('#seance-health-pill'), txt = $('#seance-health-txt');
  if (!pill || !txt) return;
  pill.className = 'health-pill ' + state;
  if (state === 'ok') txt.textContent = t('ui.session.health_ok', { ms: Math.max(1, Math.round(ms)) });
  else if (state === 'warn') txt.textContent = t('ui.session.health_reconnecting');
  else txt.textContent = t('ui.session.health_offline');
}
function lancerOndeClic(ev) {
  if (!ANIME || !ev || !ev.isTrusted || ev.button !== 0) return;
  const cible = ev.target && ev.target.closest('button, summary, .interrupteur, .f.cliquable, .fil-item.cliquable, .chg-item, .inst-pill, .agent.cliquable, .ed-tab, .insp-tab');
  if (!cible || cible.disabled || cible.classList.contains('en-cours')) return;
  const o = Object.assign(document.createElement('span'), { className: 'clic-onde' });
  o.style.left = ev.clientX + 'px';
  o.style.top = ev.clientY + 'px';
  document.body.append(o);
  pulseElement(cible, 'micro-rebond', 280);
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
  activeStartTimes.clear();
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
  if (typeof majVueMultiUI === 'function') majVueMultiUI(true);
  if ($('#parcourir-perm') && !$('#parcourir-perm').disabled) $('#parcourir-perm').textContent = t('ui.launch.browse');
  for (const b of document.querySelectorAll('[data-lang-choice]')) {
    b.setAttribute('aria-pressed', String(b.dataset.langChoice === langue));
  }
  if (dernierUpdate) majAffichageUpdate(dernierUpdate);
  if ($('#credits-version') && appVersion) $('#credits-version').textContent = t('ui.credits.version_label', { ver: appVersion });
  afficherTachesHote();
}

function confirmerAction(message, onOk) {
  const box = $('#bandeau-confirm'), txt = $('#confirm-texte');
  if (!box || !txt) return;
  confirmCallback = onOk;
  txt.textContent = message;
  box.hidden = false;
  box.scrollIntoView({ block: 'nearest', behavior: ANIME ? 'smooth' : 'auto' });
}
function fermerConfirm() {
  confirmCallback = null;
  if ($('#bandeau-confirm')) $('#bandeau-confirm').hidden = true;
}
$('#btn-confirm-ok')?.addEventListener('click', async () => {
  const fn = confirmCallback;
  fermerConfirm();
  if (fn) await fn();
});
$('#btn-confirm-cancel')?.addEventListener('click', fermerConfirm);

async function api(chemin, corps) {
  const opts = {
    method: corps === undefined ? 'GET' : 'POST',
    headers: { 'X-Token': JETON, 'Content-Type': 'application/json' },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    opts.signal = AbortSignal.timeout(10000);
  }
  const r = await fetch('./api/' + chemin, opts);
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
  if (!dernierEtat || !$('#libelle')) return;
  $('#libelle').textContent = ETAT_CLES[dernierEtat.etat] ? ETAT_CLES[dernierEtat.etat]() : dernierEtat.etat;
}
function afficherEtat(e, depuisTexte = false) {
  dernierEtat = e;
  document.body.dataset.etat = e.etat;
  majLibelleEtat();
  const ul = $('#details');
  const sigDetails = (e.details || []).join('\n');
  if (ul.dataset.sig !== sigDetails) {
    ul.dataset.sig = sigDetails;
    ul.replaceChildren(...e.details.map(txt => Object.assign(document.createElement('li'), { textContent: txt })));
  }
  for (const b of document.querySelectorAll('[data-action]')) {
    if (!Object.prototype.hasOwnProperty.call(e.boutons, b.dataset.action)) continue;
    b.disabled = !e.boutons[b.dataset.action];
    b.title = b.disabled && RAISON_CLES[b.dataset.action]
      ? RAISON_CLES[b.dataset.action]()
      : (b.dataset.tTitle ? t(b.dataset.tTitle) : '');
  }
  const tiroir = document.querySelector('.tiroir-outils');
  if (tiroir && ['allumage', 'extinction', 'nettoyage', 'erreur'].includes(e.etat)) {
    tiroir.open = true;
  }
  const a = $('#alerte');
  a.hidden = e.etat !== 'erreur'; if (!a.hidden) a.textContent = e.msg.texte || t('ui.alert.last_op_failed');
  if (!depuisTexte && e.msg.n !== dernierMsg) { if (dernierMsg !== -1 && e.msg.texte) toast(e.msg.texte, e.msg.erreur); dernierMsg = e.msg.n; }
  if (e.update) majAffichageUpdate(e.update);
  majSandboxStepper(e);
  majGlobalProgress();
  $('#connexion').hidden = true;
}
let mcpReqSeq = 0, mcpAppliedSeq = 0;
async function fetchMcpLatest() {
  const seq = ++mcpReqSeq;
  const mcp = await api('mcp' + mcpQuery());
  if (seq < mcpAppliedSeq) return null;
  mcpAppliedSeq = seq;
  return mcp;
}
let sondeEnCours = false, sondeEchecs = 0;
async function sonder() {
  if (sondeEnCours) return;
  sondeEnCours = true;
  const t0 = performance.now();
  try {
    const [etat, mcp] = await Promise.all([api('etat'), fetchMcpLatest()]);
    sondeEchecs = 0;
    majHealthUI('ok', performance.now() - t0);
    afficherEtat(etat);
    if (mcp) afficherMcp(mcp);
  } catch {
    sondeEchecs++;
    majHealthUI(sondeEchecs === 1 ? 'warn' : 'err');
    $('#connexion').hidden = false;
  }
  finally { sondeEnCours = false; }
}

// ---- Live view: sleek animated strip + bridge during AI thinking phase ----
const ICONES = { read_file: '📖', read_files: '📚', write_file: '✍️', write_files: '✍️', edit_file: '✏️', search_files: '🔎', find_files: '🧭', list_directory: '📂', batch: '⚡', batch_read: '⚡', execute_command: '⌨️', start_job: '🚀', interact_job: '⌨️', run_task: '▶️', git_commit: '📦', git_push: '☁️', git_status: '🌿', git_diff: '🌿', fetch_url: '🌐', delete_path: '🗑️', move_path: '🚚', undo_change: '↩️' };
const vus = new Set();
let enReflexion = false, reflexionDebut = 0, reflexionMaxMs = 12000, reflexionTic = null;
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
function demarrerReflexion(type = derniereAction.type) {
  if (!dernierMcp || !dernierMcp.enMarche || vueMultiActive) return;
  // Honest mid-turn pause indicator: calm breathing cursor anchored near the last touched element.
  const duree = type === 'lu' ? 12000 : type === 'ecrit' ? 5000 : 0;
  if (!duree) { reposerCurseur(); return; }
  reflexionMaxMs = duree;
  if (enReflexion) { reflexionDebut = Date.now(); majReflexionUI(); return; }
  enReflexion = true;
  reflexionDebut = Date.now();
  $('#zone-studio').classList.add('pense');
  $('#badge-studio').hidden = false;
  const sid = derniereAction.sessionId || '';
  setCurseurMode(sid, 'think');
  setCurseurClasse(sid, 'pense', true);
  const ancre = $('#ed-code .ligne-ecrite, #ed-code .ligne-lue') || $('#terminal .term-bloc:last-child');
  if (ancre && voirCurseur && ANIME && ongletActuel === 'studio') {
    deplacerCurseurVers(ancre, texteReflexion(0), false, true, sid, 0.28, true, false, 'think');
  }
  majReflexionUI();
  clearInterval(reflexionTic);
  reflexionTic = setInterval(majReflexionUI, 1000);
}
function arreterReflexion(reposer = false) {
  enReflexion = false;
  clearInterval(reflexionTic); reflexionTic = null;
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
  if (/^(execute_command|start_job|stop_job|list_jobs|job_status|interact_job|run_task)$/.test(outil)) return 'cmd';
  if (/^git_/.test(outil)) return 'git';
  if (/^(write_file|write_files|edit_file|move_path|delete_path|undo_change|batch)$/.test(outil)) return 'write';
  if (/^fetch_url$/.test(outil)) return 'net';
  return 'read';
}
const activeStartTimes = new Map();
function cleAppelActif(a) {
  return a.id != null ? `id:${a.id}` : `${a.sessionId || ''}:${a.outil}:${a.cible || ''}`;
}
function debutAppelMs(a, key) {
  if (activeStartTimes.has(key)) return activeStartTimes.get(key);
  const parsed = a.debut ? Date.parse(a.debut) : NaN;
  const now = Date.now();
  const t0 = !isNaN(parsed) && parsed <= now + 2000 ? parsed : now;
  activeStartTimes.set(key, t0);
  return t0;
}
function formaterChronoActif(t0) {
  const sec = Math.max(0.1, (Date.now() - t0) / 1000);
  return `${sec.toFixed(1)}s`;
}
function majChronosDirect() {
  if (document.hidden || !activeStartTimes.size) return;
  for (const el of document.querySelectorAll('#mcp-direct .agent.actif[data-call-key]')) {
    const t0 = activeStartTimes.get(el.dataset.callKey);
    const sp = el.querySelector('.agent-chrono');
    if (t0 && sp) sp.textContent = formaterChronoActif(t0);
  }
  for (const el of document.querySelectorAll('#terminal .term-bloc.en-cours[data-live-cmd-key]:not([data-finishing])')) {
    const t0 = activeStartTimes.get(el.dataset.liveCmdKey);
    const sp = el.querySelector('.term-chrono');
    if (t0 && sp) sp.textContent = formaterChronoActif(t0);
  }
}
setInterval(() => { if (!document.hidden) majChronosDirect(); }, 500);

function carte(a, cls, multiSess = false, callKey = '') {
  const cat = categorieOutil(a.outil);
  const d = document.createElement('div'); d.className = `agent ${cls} op-${cat}`;
  if (a.id != null) d.dataset.callId = String(a.id);
  if (callKey) d.dataset.callKey = callKey;
  const sess = (multiSess && a.sessionId) ? infoSession(a.sessionId) : null;
  if (sess) {
    d.classList.add('avec-sess');
    d.style.setProperty('--sess-c', sess.couleur);
  }
  const sessHtml = sess ? badgeSessionHtml(a.sessionId) : '';
  let badgeTemps = '';
  if (cls === 'actif') {
    const key = callKey || cleAppelActif(a);
    const t0 = debutAppelMs(a, key);
    badgeTemps = `<span class="agent-ms"><span class="agent-live-dot"></span><span class="agent-chrono">${formaterChronoActif(t0)}</span></span>`;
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
function majStatutLive(actif, agentsActifs = [], actionType = '') {
  if (vueMultiActive) return;
  const multi = agentsActifs.length >= 2;
  $('#zone-studio').classList.toggle('travaille', actif);
  $('#zone-studio').classList.toggle('multi-actif', multi);
  if (actif) arreterReflexion(false);
  $('#badge-studio').hidden = !(actif || enReflexion);
  const agentsPill = $('#barre-agents-pill');
  if (agentsPill) {
    const nb = agentsActifs.length || (actif ? 1 : 0);
    agentsPill.hidden = nb === 0;
    if (nb > 0) agentsPill.textContent = t('ui.bar.agents_active', { count: nb });
  }
  const dots = $('#live-agents-dots');
  if (dots) {
    const sigDots = multi ? agentsActifs.join(',') : '';
    if (dots.dataset.sig !== sigDots) {
      dots.dataset.sig = sigDots;
      if (multi) {
        dots.replaceChildren(...agentsActifs.map(id => {
          const s = infoSession(id);
          const dot = Object.assign(document.createElement('span'), { className: 'live-agent-dot', title: s ? s.label : 'Agent' });
          if (s) dot.style.setProperty('--agent-c', s.couleur);
          return dot;
        }));
      } else dots.replaceChildren();
    }
  }
  if (!enReflexion) {
    const actKey = actionType === 'read' ? 'ui.studio.status_reading'
      : actionType === 'write' ? 'ui.studio.status_editing'
      : actionType === 'cmd' ? 'ui.studio.status_running'
      : 'ui.studio.status_working';
    $('#live-texte').textContent = multi
      ? t('ui.studio.status_multi', { count: agentsActifs.length })
      : actif ? t(actKey) : t('ui.studio.status_idle');
  }
}
function synchroniserTerminalActif(enCours) {
  const term = $('#terminal');
  if (!term) return;
  const cmdsActives = enCours.filter(a => /^(execute_command|start_job|run_task)$/.test(a.outil));
  const cles = new Map();
  for (const a of cmdsActives) {
    const k = cleAppelActif(a);
    cles.set(k, a);
  }
  for (const bloc of term.querySelectorAll('.term-bloc.en-cours[data-live-cmd-key]')) {
    const k = bloc.dataset.liveCmdKey;
    if (!cles.has(k)) {
      // Keep block briefly so the imminent scene "cmd" event converts it in-place without flicker
      if (!bloc.dataset.finishing) {
        bloc.dataset.finishing = '1';
        setTimeout(() => { if (bloc.isConnected && bloc.classList.contains('en-cours') && bloc.dataset.finishing === '1') bloc.remove(); }, 1500);
      }
    } else if (bloc.dataset.finishing) {
      delete bloc.dataset.finishing;
    }
  }
  let ajoute = false;
  for (const [k, a] of cles) {
    let bloc = null;
    for (const el of term.querySelectorAll('.term-bloc.en-cours[data-live-cmd-key]')) {
      if (el.dataset.liveCmdKey === k) { bloc = el; break; }
    }
    if (bloc) continue;
    const t0 = debutAppelMs(a, k);
    bloc = Object.assign(document.createElement('div'), { className: 'term-bloc en-cours' });
    bloc.dataset.liveCmdKey = k;
    bloc.dataset.cmdText = String(a.cible || '');
    const entete = Object.assign(document.createElement('div'), { className: 'term-entete' });
    if (a.sessionId) {
      const s = infoSession(a.sessionId);
      const sp = Object.assign(document.createElement('span'), { className: 'sess-tag', textContent: s.label });
      sp.style.setProperty('--sess-c', s.couleur);
      entete.append(sp);
    }
    const invite = Object.assign(document.createElement('span'), { className: 'invite', textContent: '$ ' + (a.cible || a.outil) });
    const badgeRun = Object.assign(document.createElement('span'), { className: 'term-badge run', textContent: t('ui.studio.term_badge_running') });
    const chrono = Object.assign(document.createElement('span'), { className: 'term-chrono', textContent: formaterChronoActif(t0) });
    entete.append(invite, badgeRun, chrono);
    bloc.append(entete);
    term.append(bloc);
    pulseElement(bloc, 'term-entree', 250);
    ajoute = true;
  }
  const runPill = $('#term-running-pill');
  if (runPill) {
    runPill.hidden = cles.size === 0;
    if (cles.size > 0) runPill.textContent = t('ui.studio.term_running', { count: cles.size });
  }
  if (ajoute) term.scrollTop = term.scrollHeight;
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
  const clesActives = new Set();
  const entreesActives = enCoursAffiches.map(a => {
    const k = cleAppelActif(a);
    clesActives.add(k);
    debutAppelMs(a, k);
    return { a, k };
  });
  for (const k of [...activeStartTimes.keys()]) {
    if (!clesActives.has(k)) activeStartTimes.delete(k);
  }
  const brutsNeufs = (m.derniers || []).filter(a => {
    const k = a.id != null ? `id:${a.id}` : `${a.heure}|${a.outil}|${a.cible}|${a.ms}`;
    if (vus.has(k)) return false;
    vus.add(k);
    if (vus.size > 500) vus.delete(vus.values().next().value);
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

  // Reconcile active pills in-place by call key so running commands & timers never re-animate or spam
  const existants = new Map();
  for (const el of [...z.querySelectorAll('.agent.actif')]) {
    const k = el.dataset.callKey || '';
    if (!k || !clesActives.has(k)) el.remove();
    else existants.set(k, el);
  }
  const nouveauxActifs = [];
  for (const { a, k } of entreesActives) {
    if (!existants.has(k)) nouveauxActifs.push(carte(a, 'actif', multiSess, k));
  }
  if (nouveauxActifs.length) z.prepend(...nouveauxActifs);
  if (cartesNeuves.length) {
    const apresActifs = [...z.querySelectorAll('.agent.actif')].at(-1);
    if (apresActifs) apresActifs.after(...cartesNeuves);
    else z.prepend(...cartesNeuves);
    z.scrollLeft = 0;
  }
  while (z.children.length > 7) z.lastChild.remove();
  synchroniserTerminalActif(enCoursAffiches);
  synchroniserCurseursActifs(enCoursAffiches);
  const actif = entreesActives.length > 0 || enJeu || idsActifs.length > 0;
  z.classList.toggle('en-action', actif);
  z.classList.toggle('en-reflexion', !actif && enReflexion);
  if (actif) {
    etaitActifLive = true;
    const catAct = enCoursAffiches[0] ? categorieOutil(enCoursAffiches[0].outil) : '';
    majStatutLive(true, idsActifs, catAct);
  } else {
    if (!premierPoll && (etaitActifLive || neufs.length)) { etaitActifLive = false; demarrerReflexion(); }
    majStatutLive(false, [], '');
  }
  z.dataset.vide = z.children.length ? '' : t('ui.studio.waiting');
  return { actif, nouveauxAppels: !premierPoll && neufs.length > 0 };
}

// ---- Tabs, keyboard shortcuts, in-window fullscreen, recording ----
const ORDRE_ONGLETS = ['lancer', 'studio', 'seance', 'reglages'];
let ongletActuel = localStorage.getItem('onglet') || '';
function ouvrirOnglet(nom, memoriserChoix = true) {
  if (nom === 'credits') nom = 'reglages';
  if (!ORDRE_ONGLETS.includes(nom)) nom = 'lancer';
  ongletActuel = nom;
  document.body.classList.toggle('vue-studio', nom === 'studio');
  for (const b of document.querySelectorAll('[data-onglet]')) b.setAttribute('aria-selected', b.dataset.onglet === nom);
  for (const p of document.querySelectorAll('[data-panneau]')) p.hidden = p.dataset.panneau !== nom;
  if (memoriserChoix) {
    localStorage.setItem('onglet', nom);
    sauverPrefs({ activeTab: nom });
  }
  if (nom === 'studio' && vueMultiActive) {
    if (typeof appliquerGeometrieMulti === 'function') requestAnimationFrame(appliquerGeometrieMulti);
    if (typeof sonderMultiMaintenant === 'function') sonderMultiMaintenant();
  }
}
for (const b of document.querySelectorAll('[data-onglet]')) b.addEventListener('click', () => ouvrirOnglet(b.dataset.onglet));
for (const b of document.querySelectorAll('[data-aller]')) b.addEventListener('click', () => ouvrirOnglet(b.dataset.aller));
ouvrirOnglet(URL_TAB || ongletActuel || 'lancer', false);

function pleinEcran(oui) { document.body.classList.toggle('plein', oui); $('#agrandir').textContent = oui ? t('ui.studio.shrink') : t('ui.studio.expand'); }
$('#agrandir').addEventListener('click', () => pleinEcran(!document.body.classList.contains('plein')));
addEventListener('keydown', e => {
  const tag = (e.target && e.target.tagName || '').toLowerCase();
  const dansChamp = tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable);
  if (e.key === 'Escape') {
    if ($('#bandeau-confirm') && !$('#bandeau-confirm').hidden) { fermerConfirm(); return; }
    if ($('#modal-integrer') && !$('#modal-integrer').hidden) { $('#modal-integrer').hidden = true; return; }
    if ($('#modal-raccourcis') && !$('#modal-raccourcis').hidden) { $('#modal-raccourcis').hidden = true; return; }
    if ($('#studio-menu-pop') && !$('#studio-menu-pop').hidden) { $('#studio-menu-pop').hidden = true; $('#studio-menu-btn').setAttribute('aria-expanded', 'false'); return; }
    if (!$('#film-modal').hidden) { fermerModalFilm(); return; }
    if (!$('#ed-recherche').hidden) { fermerRechercheEditeur(); return; }
    if (document.body.classList.contains('plein') && !film) pleinEcran(false);
  }
  if (!dansChamp && e.key === '?') {
    e.preventDefault();
    if ($('#modal-raccourcis')) $('#modal-raccourcis').hidden = !$('#modal-raccourcis').hidden;
    return;
  }
  if (e.key === 'F11' && ongletActuel === 'studio') {
    e.preventDefault();
    pleinEcran(!document.body.classList.contains('plein'));
    return;
  }
  if (e.altKey && !e.ctrlKey && !e.shiftKey && /^[1-4]$/.test(e.key)) {
    e.preventDefault();
    ouvrirOnglet(ORDRE_ONGLETS[Number(e.key) - 1]);
  }
  if (ongletActuel === 'studio' && e.ctrlKey && !e.altKey && !e.shiftKey) {
    if (e.key.toLowerCase() === 'b') { e.preventDefault(); $('#toggle-arbre').click(); }
    else if (e.key.toLowerCase() === 'j') { e.preventDefault(); $('#toggle-terminal').click(); }
    else if (e.key.toLowerCase() === 'f') { e.preventDefault(); ouvrirRechercheEditeur(); }
    else if (e.key.toLowerCase() === 'm' && instancesConnues.length >= 2) {
      e.preventDefault();
      basculerVueMulti(!vueMultiActive);
    }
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
let seulementModifies = localStorage.getItem('studio_tree_mod') === '1';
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
  if ($('#toggle-curseur')) $('#toggle-curseur').checked = !!voirCurseur;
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
  const mg = $('#studio-multi-grid');
  if (mg) {
    mg.style.setProperty('--ed-font', taillePoliceEd + 'px');
    mg.classList.toggle('wrap', wrapEditeur);
    if (vueMultiActive) {
      for (const st of multiStates.values()) {
        const refs = multiTileEls.get(st.port);
        if (refs) appliquerPanneauxTuileMulti(refs, st);
      }
    }
  }
  if ($('#ed-wrap')) $('#ed-wrap').checked = !!wrapEditeur;
  $('#mode-diff').setAttribute('aria-pressed', String(modeEditeur === 'diff'));
  $('#mode-code').setAttribute('aria-pressed', String(modeEditeur === 'code'));
  if ($('#studio-vitesse')) $('#studio-vitesse').value = String(vitesseStudio);
  const aw = localStorage.getItem('studio_arbre_w'); if (aw) sh.style.setProperty('--arbre-w', aw);
  const fw = localStorage.getItem('studio_fil_w'); if (fw) sh.style.setProperty('--fil-w', fw);
  const th = localStorage.getItem('studio_term_h'); if (th) sh.style.setProperty('--term-h', th);
}
$('#toggle-arbre').addEventListener('click', () => {
  voirArbre = !voirArbre;
  localStorage.setItem('studio_arbre', voirArbre ? '1' : '0');
  for (const st of multiStates.values()) st.panes.tree = null;
  majDispositionStudio();
  sauverPrefs({ showTree: voirArbre });
});
$('#toggle-terminal').addEventListener('click', () => {
  voirTerminal = !voirTerminal;
  localStorage.setItem('studio_terminal', voirTerminal ? '1' : '0');
  for (const st of multiStates.values()) st.panes.term = null;
  majDispositionStudio();
  sauverPrefs({ showTerminal: voirTerminal });
});
$('#toggle-fil').addEventListener('click', () => {
  voirFil = !voirFil;
  localStorage.setItem('studio_fil', voirFil ? '1' : '0');
  for (const st of multiStates.values()) st.panes.insp = null;
  majDispositionStudio();
  sauverPrefs({ showInspector: voirFil });
});
if ($('#toggle-curseur')) $('#toggle-curseur').addEventListener('change', ev => {
  voirCurseur = !!ev.currentTarget.checked;
  localStorage.setItem('studio_curseur', voirCurseur ? '1' : '0');
  majDispositionStudio();
  sauverPrefs({ showCursor: voirCurseur });
});
if ($('#studio-vitesse')) $('#studio-vitesse').addEventListener('change', ev => { vitesseStudio = Number(ev.target.value); localStorage.setItem('studio_vitesse', String(vitesseStudio)); sauverPrefs({ studioSpeed: vitesseStudio }); });
if ($('#ed-wrap')) $('#ed-wrap').addEventListener('change', ev => { wrapEditeur = !!ev.currentTarget.checked; localStorage.setItem('studio_wrap', wrapEditeur ? '1' : '0'); majDispositionStudio(); sauverPrefs({ editorWrap: wrapEditeur }); });
if ($('#ed-font-moins')) $('#ed-font-moins').addEventListener('click', () => { taillePoliceEd = Math.max(10, taillePoliceEd - 1); localStorage.setItem('studio_font', String(taillePoliceEd)); majDispositionStudio(); sauverPrefs({ editorFontSize: taillePoliceEd }); });
if ($('#ed-font-plus')) $('#ed-font-plus').addEventListener('click', () => { taillePoliceEd = Math.min(20, taillePoliceEd + 1); localStorage.setItem('studio_font', String(taillePoliceEd)); majDispositionStudio(); sauverPrefs({ editorFontSize: taillePoliceEd }); });
for (const b of document.querySelectorAll('[data-ratio]')) b.addEventListener('click', () => { ratioCamera = b.dataset.ratio; localStorage.setItem('studio_ratio', ratioCamera); majDispositionStudio(); sauverPrefs({ cameraRatio: ratioCamera }); });
for (const b of document.querySelectorAll('[data-insp]')) b.addEventListener('click', () => { ongletInspecteur = b.dataset.insp; localStorage.setItem('studio_insp', ongletInspecteur); majDispositionStudio(); sauverPrefs({ inspectorTab: ongletInspecteur }); });
for (const b of document.querySelectorAll('[data-vp]')) b.addEventListener('click', () => { viewportApercu = b.dataset.vp; localStorage.setItem('studio_vp', viewportApercu); majDispositionStudio(); sauverPrefs({ previewViewport: viewportApercu }); });
if ($('#studio-menu-btn')) {
  $('#studio-menu-btn').addEventListener('click', ev => {
    ev.stopPropagation();
    const pop = $('#studio-menu-pop');
    const ouvert = !pop.hidden;
    pop.hidden = ouvert;
    $('#studio-menu-btn').setAttribute('aria-expanded', String(!ouvert));
  });
}
document.addEventListener('click', ev => {
  const sPop = $('#studio-menu-pop');
  if (sPop && !sPop.hidden && !ev.target.closest('.studio-menu-wrap')) {
    sPop.hidden = true;
    $('#studio-menu-btn')?.setAttribute('aria-expanded', 'false');
  }
});
function chargerApercu(base, page, flash = false) {
  if (!base || !page) return;
  const frame = $('#apercu-frame'), vide = $('#apercu-vide'), nom = $('#apercu-nom'), lien = $('#apercu-ouvrir'), dot = $('#insp-dot-apercu'), st = $('#apercu-statut');
  if (!frame) return;
  if (!frame._loadBound) {
    frame._loadBound = true;
    frame.addEventListener('load', () => {
      if ($('#insp-dot-apercu')) $('#insp-dot-apercu').classList.remove('loading');
      const s = $('#apercu-statut');
      if (s && !frame.hidden) {
        s.hidden = false;
        s.className = 'apercu-statut ok';
        s.textContent = t('ui.studio.preview_ready', { time: new Date().toLocaleTimeString().slice(0, 8) });
      }
    });
  }
  const url = base + page.split('/').map(encodeURIComponent).join('/');
  apercuBase = base; apercuPage = page;
  if (nom) nom.textContent = page;
  if (lien) { lien.href = url; lien.hidden = false; }
  if (dot) { dot.hidden = false; dot.classList.add('loading'); }
  if (st) { st.hidden = false; st.className = 'apercu-statut loading'; st.textContent = t('ui.studio.preview_loading'); }
  if (vide) vide.hidden = true;
  frame.hidden = false;
  frame.src = url + (url.includes('?') ? '&' : '?') + '_t=' + Date.now();
  if (flash) {
    pulseElement(frame, 'maj', 1800);
  }
}
if ($('#apercu-recharger')) $('#apercu-recharger').addEventListener('click', () => { if (apercuBase && apercuPage) chargerApercu(apercuBase, apercuPage, true); });
$('#mode-diff').addEventListener('click', () => { modeEditeur = 'diff'; localStorage.setItem('studio_mode', 'diff'); majDispositionStudio(); sauverPrefs({ editorMode: 'diff' }); if (fichierAffiche) afficherFichierEditeur(fichierAffiche, false); });
$('#mode-code').addEventListener('click', () => { modeEditeur = 'code'; localStorage.setItem('studio_mode', 'code'); majDispositionStudio(); sauverPrefs({ editorMode: 'code' }); if (fichierAffiche) afficherFichierEditeur(fichierAffiche, false); });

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
  $('#ed-prev-hunk').hidden = desactive;
  $('#ed-next-hunk').hidden = desactive;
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
$('#ed-copier').addEventListener('click', async () => {
  if (!fichierAffiche) return;
  let contenu = fichierAffiche.apres ?? fichierAffiche.avant ?? null;
  if (contenu === null && fichierAffiche.existe) {
    const r = await api('scene-file' + mcpQuery(`path=${encodeURIComponent(fichierAffiche.chemin)}&raw=1`)).catch(() => null);
    if (r && r.ok && typeof r.texte === 'string') contenu = r.texte;
  }
  if (contenu !== null) copierTexte(contenu);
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
function brancherPoignee(el, prop, storageKey, prefKey, defaut, calc) {
  el.addEventListener('dblclick', () => {
    $('#studio-shell').style.setProperty(prop, defaut);
    localStorage.removeItem(storageKey);
    sauverPrefs({ [prefKey]: null });
  });
  el.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    el.setPointerCapture(ev.pointerId);
    document.body.classList.add('redim');
    el.classList.add('actif');
    let lastVal = null;
    const move = e => {
      const val = calc(e);
      if (val) {
        lastVal = val;
        $('#studio-shell').style.setProperty(prop, val);
        localStorage.setItem(storageKey, val);
      }
    };
    const up = () => {
      document.body.classList.remove('redim');
      el.classList.remove('actif');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (lastVal) sauverPrefs({ [prefKey]: lastVal });
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
}
brancherPoignee($('#poignee-arbre'), '--arbre-w', 'studio_arbre_w', 'treeWidth', '240px', e => {
  const r = $('#studio').getBoundingClientRect();
  return Math.round(Math.max(160, Math.min(460, e.clientX - r.left))) + 'px';
});
brancherPoignee($('#poignee-fil'), '--fil-w', 'studio_fil_w', 'inspectorWidth', '255px', e => {
  const r = $('#studio').getBoundingClientRect();
  return Math.round(Math.max(190, Math.min(420, r.right - e.clientX))) + 'px';
});
brancherPoignee($('#poignee-terminal'), '--term-h', 'studio_term_h', 'terminalHeight', '185px', e => {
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
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(video), download: `rebound-mcp-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.${ext}` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function compresser(prise) {
  const headers = { 'X-Token': JETON };
  const envoi = await fetch('./api/film', { method: 'POST', headers, body: prise });
  if (!envoi.ok) throw new Error((await envoi.json().catch(() => ({}))).erreur || envoi.statusText || `HTTP ${envoi.status}`);
  const { id } = await envoi.json();
  let etat; do { await pause(900); etat = await api('film-etat', { id }); } while (!etat.fini);
  if (!etat.ok) throw new Error(etat.erreur);
  const r = await fetch('./api/film-fichier?id=' + id, { headers });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).erreur || r.statusText || `HTTP ${r.status}`);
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
  const avantTaille = ciblePrise.blob.size;
  const avantMo = (avantTaille / 1048576).toFixed(1);
  const btn = $('#film-compresser'), fp = $('#film-progress'), fpTxt = $('#film-progress-txt');
  compression = true; btn.disabled = true; btn.hidden = false; btn.textContent = t('ui.studio.compressing'); libelleFilm();
  majGlobalProgress();
  const compStart = Date.now();
  if (fp) fp.hidden = false;
  if (fpTxt) fpTxt.textContent = t('ui.studio.compress_progress', { sec: 0 });
  const compTic = setInterval(() => {
    if (fpTxt) fpTxt.textContent = t('ui.studio.compress_progress', { sec: Math.floor((Date.now() - compStart) / 1000) });
  }, 500);
  try {
    const { video, encodeur } = await compresser(ciblePrise.blob);
    if (priseActuelle !== ciblePrise || !video.size) return;
    if (video.size < avantTaille || ciblePrise.ext !== 'mp4') {
      URL.revokeObjectURL(priseActuelle.url);
      priseActuelle.blob = video;
      priseActuelle.ext = 'mp4';
      priseActuelle.url = URL.createObjectURL(video);
      priseActuelle.compresse = true;
      const v = $('#film-video');
      v.src = priseActuelle.url;
      v.load();
      const apresMo = (video.size / 1048576).toFixed(1);
      if (video.size < avantTaille) {
        $('#film-modal-meta').textContent = t('ui.studio.modal_compressed', { size: apresMo, before: avantMo, encoder: encodeur });
        toast(t('ui.studio.record_compressed', { size: apresMo, before: avantMo, encoder: encodeur }));
      } else {
        $('#film-modal-meta').textContent = t('ui.studio.modal_meta', { dur: priseActuelle.duree, size: apresMo, fmt: `MP4 (${encodeur})` });
      }
    } else {
      priseActuelle.compresse = true;
      $('#film-modal-meta').textContent = t('ui.studio.modal_meta', { dur: priseActuelle.duree, size: avantMo, fmt: ciblePrise.ext.toUpperCase() });
    }
    btn.hidden = true;
  } catch (e) {
    if (priseActuelle === ciblePrise) {
      btn.disabled = false; btn.hidden = false; btn.textContent = t('ui.studio.modal_compress');
      toast(t('ui.studio.compress_failed', { err: e.message }), true);
    }
  } finally {
    clearInterval(compTic);
    if (fp) fp.hidden = true;
    compression = false; libelleFilm(); majGlobalProgress();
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
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    return toast(t('ui.studio.rec_error', { err: 'Screen capture API unavailable in this window' }), true);
  }
  let flux;
  try {
    flux = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 }, displaySurface: 'browser' },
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

// ---- Studio: live file tree, live typed code, scrolling terminal (data: /api/scene?pre=1; fallback: scene-logique.js) ----
const { diffLignes, fenetre, surligner, choisirEntree, reperes, choisirFilm } = window.SceneLogique;
let ANIME = !animationsReduites && !matchMedia('(prefers-reduced-motion: reduce)').matches;
const FRAPPE_MS = 380, CONTEXTE = 40, TERMINAL_MAX = 80, FICHIERS_MAX = 25, FIL_MAX = 100, TIMELINE_MAX = 60, RATTRAPAGE = 8, MEM_BUDGET_TEXTE = 4 * 1024 * 1024;
const pause = ms => new Promise(r => setTimeout(r, ms));
let sceneDepuis = 0, sceneVue = false, attente = [], enJeu = false, racine = null, rafraichirArbre = false;
const centrer = (boite, el, smooth = false) => {
  if (!boite || !el) return;
  const relTop = el.offsetTop - boite.scrollTop;
  if (relTop >= boite.clientHeight * 0.18 && relTop <= boite.clientHeight * 0.78) return;
  const target = Math.max(0, el.offsetTop - boite.clientHeight / 2);
  if (smooth && ANIME && vitesseStudio !== 0 && attente.length < 3) {
    boite.scrollTo({ top: target, behavior: 'smooth' });
  } else {
    boite.scrollTop = target;
  }
};

const EXT_COULEURS = { js: '#f7df1e', mjs: '#f7df1e', ts: '#3178c6', html: '#e34f26', htm: '#e34f26', css: '#38bdf8', json: '#a3e635', ps1: '#60a5fa', lua: '#818cf8', luau: '#818cf8', md: '#cbd5e1', py: '#facc15', sh: '#34d399' };
const fichiersTouches = new Map(); // chemin -> { chemin, outil, avant, apres, ops, lignesHtml, existe, erreur, plus, moins, etat }
const ordreOngletsEd = [];         // most-recently-edited first
let fichierAffiche = null;

function estimerTailleEntree(info) {
  if (!info) return 0;
  let n = 0;
  if (typeof info.avant === 'string') n += info.avant.length;
  if (typeof info.apres === 'string') n += info.apres.length;
  if (Array.isArray(info.lignesHtml)) n += info.lignesHtml.length * 80;
  if (Array.isArray(info.ops)) n += info.ops.length * 90;
  return n;
}
function elaguerMemoireFichiers() {
  while (fichiersTouches.size > FICHIERS_MAX) {
    const oldest = fichiersTouches.keys().next().value;
    if (fichierAffiche && oldest === fichierAffiche.chemin && fichiersTouches.size > 1) {
      const it = fichiersTouches.keys();
      it.next();
      fichiersTouches.delete(it.next().value);
    } else {
      fichiersTouches.delete(oldest);
    }
  }
  let total = 0;
  for (const v of fichiersTouches.values()) total += estimerTailleEntree(v);
  if (total <= MEM_BUDGET_TEXTE) return;
  const keys = [...fichiersTouches.keys()];
  const keepTail = Math.max(0, keys.length - 4);
  for (let i = 0; i < keepTail && total > MEM_BUDGET_TEXTE; i++) {
    const k = keys[i];
    if (fichierAffiche && k === fichierAffiche.chemin) continue;
    const v = fichiersTouches.get(k);
    const sz = estimerTailleEntree(v);
    if (sz > 0) {
      v.avant = null;
      v.apres = null;
      v.lignesHtml = null;
      v.ops = null;
      total -= sz;
    }
  }
}
function ouvrirFichierParChemin(chemin) {
  const info = fichiersTouches.get(chemin);
  if (!info) return;
  suivreDirect = ordreOngletsEd[0] === chemin;
  majBoutonSuivre();
  afficherFichierEditeur(info, false);
}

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

function insererTrie(parent, nom, noeud, appendDirect = false) {
  parent.enfants.set(nom, noeud);
  if (appendDirect) {
    parent.el.append(noeud.el);
    return;
  }
  let avantEl = null;
  for (const [k, v] of parent.enfants) {
    if (k !== nom && k.localeCompare(nom) > 0) {
      if (!avantEl || k.localeCompare(avantEl.k) < 0) avantEl = { k, el: v.el };
    }
  }
  parent.el.insertBefore(noeud.el, avantEl ? avantEl.el : null);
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
function ajouterFichier(chemin, neuf, appendDirect = false) {
  const parts = chemin.split('/'); let n = racine;
  for (const p of parts.slice(0, -1)) {
    if (!n.enfants.has(p)) { const d = document.createElement('details'); d.append(Object.assign(document.createElement('summary'), { textContent: '📁 ' + p })); insererTrie(n, p, { el: d, enfants: new Map() }, appendDirect); }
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
  const f = { el, enfants: null };
  insererTrie(n, nom, f, appendDirect);
  appliquerEtatArbreNoeud(chemin, f);
  if (neuf) {
    arbreLongueur++;
    $('#arbre-compte').textContent = t('ui.studio.files_count', { count: arbreLongueur });
    $('#stat-fichiers').textContent = String(arbreLongueur);
  }
  return f;
}
$('#arbre').addEventListener('click', ev => {
  const row = ev.target && ev.target.closest('.f');
  if (!row || !row.title) return;
  ouvrirFichierParChemin(row.title);
});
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
let filtreArbreTm = null;
$('#filtre-arbre').addEventListener('input', () => { clearTimeout(filtreArbreTm); filtreArbreTm = setTimeout(filtrerArbre, 80); });
function setFiltreArbreModifies(oui, memoriser = true) {
  seulementModifies = !!oui;
  localStorage.setItem('studio_tree_mod', seulementModifies ? '1' : '0');
  if (memoriser) sauverPrefs({ treeModifiedOnly: seulementModifies });
  if ($('#arbre-tous')) $('#arbre-tous').setAttribute('aria-pressed', String(!seulementModifies));
  $('#arbre-modifies').setAttribute('aria-pressed', String(seulementModifies));
  filtrerArbre();
}
if ($('#arbre-tous')) $('#arbre-tous').addEventListener('click', () => setFiltreArbreModifies(false));
$('#arbre-modifies').addEventListener('click', () => setFiltreArbreModifies(true));
$('#arbre-deplier').addEventListener('click', () => { for (const d of $('#arbre').querySelectorAll('details')) d.open = true; });
$('#arbre-replier').addEventListener('click', () => { for (const d of $('#arbre').querySelectorAll('details')) d.open = false; });

function construireArbre(liste, coupe) {
  racine = { el: document.createElement('div'), enfants: new Map() };
  for (const c of [...liste].sort((x, y) => x.localeCompare(y))) ajouterFichier(c, false, true);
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
const CURSEUR_MODE_ICOS = { nav: '✦', edit: '✏️', read: '📖', search: '🔎', cmd: '⌨️', access: '🔒', think: '✦' };
const CURSEUR_SVG_HTML = `<svg class="agent-fleche" viewBox="0 0 24 24" width="22" height="22">
      <g class="cur-shape cur-shape-nav"><path d="M4 3l7.2 18 2.6-6.7L20.5 11.7 4 3z" fill="currentColor" stroke="#030712" stroke-width="1.5" stroke-linejoin="round"/></g>
      <g class="cur-shape cur-shape-edit"><path d="M8.5 4h7M12 4v16M8.5 20h7" fill="none" stroke="#030712" stroke-width="4.2" stroke-linecap="round"/><path d="M8.5 4h7M12 4v16M8.5 20h7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></g>
      <g class="cur-shape cur-shape-read"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" fill="currentColor" fill-opacity=".22" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.8" fill="currentColor"/></g>
      <g class="cur-shape cur-shape-search"><circle cx="10.5" cy="10.5" r="5.5" fill="currentColor" fill-opacity=".2" stroke="currentColor" stroke-width="2"/><path d="M15 15l5 5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></g>
      <g class="cur-shape cur-shape-cmd"><rect x="2.5" y="4.5" width="19" height="15" rx="3" fill="#030712" fill-opacity=".75" stroke="currentColor" stroke-width="1.7"/><path d="M6.5 9.5l3.2 2.5-3.2 2.5M12 14.5h5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></g>
      <g class="cur-shape cur-shape-access"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5" fill="currentColor" fill-opacity=".22" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></g>
      <g class="cur-shape cur-shape-think"><path d="M12 2.5l2.2 6.3 6.3 2.2-6.3 2.2L12 19.5l-2.2-6.3-6.3-2.2 6.3-2.2z" fill="currentColor" stroke="#030712" stroke-width="1.2" stroke-linejoin="round"/></g>
    </svg><span class="agent-bulle"><span class="agent-bulle-ico">✦</span><span class="agent-bulle-sess" hidden></span><span class="agent-bulle-txt">Gemini</span><span class="agent-bulle-verdict" hidden></span></span>`;
function modeCurseurPourOutil(outil = '') {
  if (/write|edit|delete|move/.test(outil)) return 'edit';
  if (/command|job|run_task/.test(outil)) return 'cmd';
  if (/search_files|find_files/.test(outil)) return 'search';
  if (/request_access/.test(outil)) return 'access';
  if (/read_file|list_directory|get_file_info/.test(outil)) return 'read';
  return 'nav';
}
function obtenirCurseur(sessionId = '') {
  const cont = $('#agent-curseurs');
  if (!cont) return null;
  const cle = cleCurseur(sessionId);
  const sess = sessionId ? infoSession(sessionId) : null;
  let cur = curseursAgents.get(cle);
  if (!cur) {
    cur = document.createElement('div');
    cur.className = 'agent-curseur entree';
    cur.dataset.session = cle;
    cur.dataset.mode = 'nav';
    cur.innerHTML = CURSEUR_SVG_HTML;
    cont.append(cur);
    curseursAgents.set(cle, cur);
    setTimeout(() => cur.classList.remove('entree'), 280);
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
function setCurseurMode(sessionId, mode = 'nav', verdict = '', verdictCls = '') {
  const cur = curseursAgents.get(cleCurseur(sessionId));
  if (!cur) return;
  const m = CURSEUR_MODE_ICOS[mode] ? mode : 'nav';
  cur.dataset.mode = m;
  const ico = cur.querySelector('.agent-bulle-ico');
  if (ico) ico.textContent = CURSEUR_MODE_ICOS[m];
  const v = cur.querySelector('.agent-bulle-verdict');
  if (v) {
    if (verdict) {
      v.textContent = verdict;
      v.className = 'agent-bulle-verdict ' + (verdictCls || 'ok');
      v.hidden = false;
      clearTimeout(cur._verdictTm);
      cur._verdictTm = setTimeout(() => { if (v.isConnected) v.hidden = true; }, 1100);
    } else if (verdict === null) {
      v.hidden = true;
    }
  }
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
  setTimeout(() => o.remove(), 380);
}
function animerTrajectoireCurseur(cur, prevX, prevY, x, y, durMs, courbe) {
  if (cur._arcAnim) {
    try { cur._arcAnim.cancel(); } catch {}
    cur._arcAnim = null;
  }
  const rx = Math.round(x), ry = Math.round(y);
  if (courbe && typeof cur.animate === 'function') {
    const dx = x - prevX, dy = y - prevY;
    const dist = Math.hypot(dx, dy) || 1;
    let nx = -dy / dist, ny = dx / dist;
    if (ny > 0) { nx = -nx; ny = -ny; }
    const lift = Math.min(34, Math.max(12, dist * 0.09));
    const cx = (prevX + x) * 0.5 + nx * lift;
    const cy = (prevY + y) * 0.5 + ny * lift;
    const frames = [0, 0.25, 0.5, 0.75, 1].map(t => {
      const u = 1 - t;
      const px = Math.round(u * u * prevX + 2 * u * t * cx + t * t * x);
      const py = Math.round(u * u * prevY + 2 * u * t * cy + t * t * y);
      return { transform: `translate3d(${px}px, ${py}px, 0)` };
    });
    cur.style.transition = 'none';
    cur.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;
    const anim = cur.animate(frames, { duration: durMs, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    cur._arcAnim = anim;
    anim.onfinish = () => {
      if (cur._arcAnim === anim) {
        cur._arcAnim = null;
        if (cur.isConnected) cur.style.removeProperty('transition');
      }
    };
    return;
  }
  cur.style.removeProperty('transition');
  cur.style.setProperty('--cur-dur', durMs + 'ms');
  cur.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;
}
function preparerFrappeColoree(el, html, curseur) {
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const segs = [];
  const collect = node => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        if (c.data.length) {
          segs.push({ tn: c, full: c.data });
          c.data = '';
        }
      } else if (c.nodeType === 1) {
        collect(c);
      }
    }
  };
  collect(tmp);
  const frag = document.createDocumentFragment();
  while (tmp.firstChild) frag.append(tmp.firstChild);
  el.replaceChildren(frag);
  let total = 0;
  for (const s of segs) { s.start = total; total += s.full.length; s.end = total; }
  if (segs.length) segs[0].tn.after(curseur);
  else el.append(curseur);
  let lastSegIdx = 0;
  return {
    total,
    setPos(pos) {
      const clamped = Math.max(0, Math.min(total, pos));
      let activeIdx = 0;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (clamped >= s.end) {
          if (s.tn.data.length !== s.full.length) s.tn.data = s.full;
          activeIdx = i;
        } else if (clamped > s.start) {
          s.tn.data = s.full.slice(0, clamped - s.start);
          activeIdx = i;
        } else {
          if (s.tn.data.length) s.tn.data = '';
        }
      }
      if (segs.length && activeIdx !== lastSegIdx) {
        lastSegIdx = activeIdx;
        segs[activeIdx].tn.after(curseur);
      }
    },
    finish() {
      for (const s of segs) if (s.tn.data.length !== s.full.length) s.tn.data = s.full;
      curseur.remove();
    }
  };
}
function animerDefilementLecture(scrollBox, linesContainer, lignes, opts = {}) {
  return new Promise(resolve => {
    if (!scrollBox || !linesContainer || !lignes || !lignes.length) { resolve(); return; }
    const first = lignes[0];
    const last = lignes[lignes.length - 1];
    if (!first || !last || !first.isConnected || !last.isConnected) { resolve(); return; }
    const speedMult = opts.speedMult || 1;
    const qFactor = opts.qFactor || 1;
    const isCancelled = opts.isCancelled || (() => false);
    const onLine = opts.onLine || null;

    const startY = first.offsetTop;
    const endY = Math.max(startY, last.offsetTop + Math.max(0, last.offsetHeight - 16));
    const travelPx = Math.max(0, endY - startY);
    const baseMs = Math.min(2200, Math.max(520, 320 + lignes.length * 16 + travelPx * 0.35));
    const durMs = Math.max(220, Math.round(baseMs * qFactor * speedMult));

    // Position viewport at the start of the read range before gliding down
    const initTarget = Math.max(0, startY - Math.round(scrollBox.clientHeight * 0.22));
    if (Math.abs(scrollBox.scrollTop - initTarget) > scrollBox.clientHeight * 0.45) {
      scrollBox.scrollTop = initTarget;
    }

    const beam = Object.assign(document.createElement('div'), { className: 'ed-scan-beam' });
    beam.style.opacity = '1';
    beam.style.transform = `translate3d(0, ${Math.round(startY)}px, 0)`;
    linesContainer.append(beam);

    let activeLine = null;
    let lastTrackTs = 0;
    const t0 = performance.now();
    const maxScroll = () => Math.max(0, scrollBox.scrollHeight - scrollBox.clientHeight);

    const cleanup = () => {
      if (activeLine && activeLine.isConnected) activeLine.classList.remove('ligne-scan-lu');
      if (beam.isConnected) beam.remove();
      resolve();
    };

    const step = now => {
      if (isCancelled() || !first.isConnected || !last.isConnected) { cleanup(); return; }
      const raw = Math.min(1, (now - t0) / durMs);
      // Gentle ease-in/out at edges, steady reading velocity across the document body
      const p = raw < 0.08
        ? (raw / 0.08) * (raw / 0.08) * 0.06
        : raw > 0.92
          ? 0.94 + (1 - Math.pow((1 - raw) / 0.08, 2)) * 0.06
          : 0.06 + ((raw - 0.08) / 0.84) * 0.88;

      const curY = startY + (endY - startY) * p;
      beam.style.transform = `translate3d(0, ${Math.round(curY)}px, 0)`;
      beam.style.opacity = raw < 0.06 ? String((raw / 0.06).toFixed(2)) : raw > 0.92 ? String(((1 - raw) / 0.08).toFixed(2)) : '1';

      // Smoothly scroll the container so the scanned line glides through the reading band
      const desiredScroll = Math.max(0, Math.min(maxScroll(), curY - scrollBox.clientHeight * 0.38));
      if (Math.abs(desiredScroll - scrollBox.scrollTop) > 1) {
        scrollBox.scrollTop += (desiredScroll - scrollBox.scrollTop) * 0.28;
      }

      const idx = Math.min(lignes.length - 1, Math.floor(p * lignes.length));
      const curLine = lignes[idx];
      if (curLine && curLine !== activeLine) {
        if (activeLine && activeLine.isConnected) activeLine.classList.remove('ligne-scan-lu');
        activeLine = curLine;
        activeLine.classList.add('ligne-scan-lu');
      }
      if (onLine && curLine && (now - lastTrackTs >= 90 || raw === 1)) {
        lastTrackTs = now;
        onLine(curLine, idx, lignes.length);
      }

      if (raw < 1) requestAnimationFrame(step);
      else cleanup();
    };
    requestAnimationFrame(step);
  });
}
async function deplacerCurseurVers(el, label, cliquer = false, vite = false, sessionId = '', ratioX = 0.35, suivre = true, garderTape = false, mode = '', durOverride = 0) {
  if (!voirCurseur || !ANIME || !el || ongletActuel !== 'studio' || vueMultiActive) return;
  const zone = $('#zone-studio'), cur = obtenirCurseur(sessionId);
  if (!zone || !cur) return;
  if (mode) setCurseurMode(sessionId, mode);
  const zr = zone.getBoundingClientRect(), er = el.getBoundingClientRect();
  if (!er.width && !er.height) return;
  const cle = cleCurseur(sessionId);
  if (reposTimersAgents.has(cle)) { clearTimeout(reposTimersAgents.get(cle)); reposTimersAgents.delete(cle); }
  cur.hidden = false;
  cur.classList.remove('repos', 'sortie');
  if (!garderTape) cur.classList.remove('tape');
  const txt = cur.querySelector('.agent-bulle-txt');
  if (label && txt && txt.textContent !== label) txt.textContent = label;
  const idx = [...curseursAgents.keys()].indexOf(cle);
  const decalX = curseursAgents.size > 1 ? ((idx % 3) * 16) : 0;
  const decalY = curseursAgents.size > 1 ? ((idx % 3) * 12) : 0;
  const scrollParent = el.closest('#arbre, #editeur, #terminal');
  let targetTop = er.top + er.height * 0.5;
  if (scrollParent) {
    const sr = scrollParent.getBoundingClientRect();
    targetTop = Math.max(sr.top + 12, Math.min(sr.bottom - 12, targetTop));
  }
  const x = Math.max(8, Math.min(zr.width - 48, er.left - zr.left + Math.min(er.width * ratioX, 180) + decalX));
  const y = Math.max(8, Math.min(zr.height - 32, targetTop - zr.top + decalY));
  if (suivre) {
    const posSig = `${Math.round(x)},${Math.round(y)}|${label || ''}`;
    if (cur.dataset.posSig === posSig && !cliquer) return;
    const hasPrev = cur.dataset.cx !== undefined && cur.dataset.cy !== undefined;
    const prevX = hasPrev ? Number(cur.dataset.cx) : x;
    const prevY = hasPrev ? Number(cur.dataset.cy) : y;
    cur.dataset.cx = String(Math.round(x));
    cur.dataset.cy = String(Math.round(y));
    cur.dataset.posSig = posSig;
    const dist = Math.hypot(x - prevX, y - prevY);
    const rapide = vite || attente.length >= RATTRAPAGE;
    const durMs = durOverride > 0
      ? Math.round(durOverride)
      : (rapide && dist < 48)
        ? 90
        : Math.round(Math.max(115, Math.min(280, 100 + dist * 0.34)) * (vitesseStudio === 2 ? 0.65 : 1));
    cur.classList.toggle('flip-x', x > zr.width - 210);
    cur.classList.toggle('flip-y', y > zr.height - 62);
    if (!hasPrev) {
      cur.style.transition = 'none';
      cur.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      cur.classList.add('pret');
      requestAnimationFrame(() => { if (cur.isConnected) cur.style.removeProperty('transition'); });
    } else {
      animerTrajectoireCurseur(cur, prevX, prevY, x, y, durMs, dist > 130 && !rapide && vitesseStudio !== 0 && !durOverride);
      cur.classList.add('pret');
    }
    if (!rapide && vitesseStudio !== 0) {
      const waitMs = durOverride > 0 ? durMs : (cliquer ? Math.min(220, Math.round(durMs * 0.85)) : Math.min(110, Math.round(durMs * 0.4)));
      await pause(waitMs);
    }
    if (cliquer) {
      const sess = sessionId ? infoSession(sessionId) : null;
      cur.classList.add('clic');
      ondeClic(x, y, sess ? sess.couleur : '');
      if (!rapide && vitesseStudio !== 0) await pause(vitesseStudio === 2 ? 28 : 48);
      cur.classList.remove('clic');
    }
  } else {
    cur.dataset.posSig = `stay|${label || ''}`;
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
  const anciensFichiers = new Map(fichiersActifsParAgent);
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
    const aMaj = new Set([...anciensFichiers.keys(), ...fichiersActifsParAgent.keys()]);
    for (const ch of aMaj) {
      if (anciensFichiers.get(ch) === fichiersActifsParAgent.get(ch)) continue;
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
  if (!parSession.size || !voirCurseur || !ANIME || ongletActuel !== 'studio' || vueMultiActive) return;
  const cleSceneActive = enJeu ? cleCurseur(derniereAction.sessionId || '') : '';
  for (const { sid, a } of parSession.values()) {
    if (enJeu && (!sid || cleCurseur(sid) === cleSceneActive)) continue;
    const ch = extraireCheminCible(a.cible);
    const mode = modeCurseurPourOutil(a.outil);
    let cibleEl = null;
    let paneEl = null;
    if (mode === 'edit') {
      paneEl = $('#cadre-editeur');
      cibleEl = $('#ed-code .curseur') || $('#ed-code .ligne-active') || $('#ed-titre');
    } else if (mode === 'cmd' && voirTerminal) {
      paneEl = $('#pane-terminal');
      cibleEl = $('#terminal .term-bloc.en-cours') || $('#pane-terminal .onglet');
    } else if (mode === 'search' && voirArbre) {
      paneEl = $('#pane-arbre');
      const n = ch && ch !== '.' ? trouver(ch) : null;
      cibleEl = n ? (n.enfants ? n.el.firstChild : n.el) : $('#filtre-arbre');
    } else if (mode === 'access' && $('#bandeau-acces') && !$('#bandeau-acces').hidden) {
      cibleEl = $('#bandeau-acces');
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
    const suivrePos = mode !== 'cmd' || !!$('#terminal .term-bloc.en-cours');
    deplacerCurseurVers(cibleEl, lbl, false, true, sid, 0.35, suivrePos, false, mode);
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

function marquer(chemin, effet, centrerNoeud = true) {
  if (!racine || chemin.startsWith('@')) return;
  let n = trouver(chemin);
  if (!n && effet === 'ecrit') { n = ajouterFichier(chemin, true); effet = 'neuf'; }
  if (!n) return;
  for (let e = n.el.parentElement; e && e !== racine.el; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true;
  const cible = n.enfants ? n.el.firstChild : n.el;
  cible.classList.remove('lu', 'ecrit', 'neuf', 'parti');
  requestAnimationFrame(() => { if (cible.isConnected) cible.classList.add(effet); });
  if (!n.enfants) appliquerEtatArbreNoeud(chemin, n);
  if (centrerNoeud) centrer($('#arbre'), cible);
  if (effet === 'parti') setTimeout(() => {
    if (!trouver(chemin)) return;
    n.el.remove();
    const parts = chemin.split('/');
    (trouver(parts.slice(0, -1).join('/')) || racine).enfants.delete(parts.at(-1));
    if (arbreLongueur > 0) {
      arbreLongueur--;
      $('#arbre-compte').textContent = t('ui.studio.files_count', { count: arbreLongueur });
      $('#stat-fichiers').textContent = String(arbreLongueur);
    }
  }, 1000);
}

function majOngletsEditeur() {
  const barre = $('#ed-onglets');
  const actifChemin = fichierAffiche ? fichierAffiche.chemin : '';
  const sig = ordreOngletsEd.map(ch => {
    const info = fichiersTouches.get(ch);
    return info ? `${ch}:${info.etat}:${info.existe ? 1 : 0}:${info.plus}:${info.moins}:${info.sessionId || ''}` : ch;
  }).join('|') + '|' + (sessionMetaMap.size >= 2 ? 1 : 0);
  if (barre.dataset.sig === sig) {
    for (const b of barre.children) {
      b.setAttribute('aria-selected', String(b.title === actifChemin));
    }
  } else {
    barre.dataset.sig = sig;
    barre.replaceChildren(...ordreOngletsEd.map(chemin => {
      const info = fichiersTouches.get(chemin);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ed-tab';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(actifChemin === chemin));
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
  }
  if (racine) {
    for (const [ch] of fichiersTouches) { const n = trouver(ch); if (n && !n.enfants) appliquerEtatArbreNoeud(ch, n); }
  }
}

const ligneCode = (o, ext) => {
  const type = o.type || o.t;
  const d = document.createElement('div'); d.className = 'l' + (type === '+' ? ' plus' : type === '-' ? ' moins' : type === '…' ? ' saut' : '');
  d.dataset.n = type === '-' ? '−' : type === '…' ? '' : (o.n ?? '');
  if (type === '…') d.textContent = t('ui.studio.skipped_lines', { count: o.saute ?? o.s ?? 0 });
  else if (type !== '+') d.innerHTML = o.h !== undefined ? o.h : surligner(o.t ?? o.x ?? '', ext);
  return d;
};
function majStatsDiff(plus, moins) {
  const st = $('#ed-stats');
  if (!plus && !moins) { st.hidden = true; st.dataset.sig = ''; return; }
  st.hidden = false;
  const sig = `${plus}:${moins}`;
  st.innerHTML = `<span class="diff-plus">+${plus}</span><span class="diff-moins">−${moins}</span>`;
  if (st.dataset.sig !== sig) {
    st.dataset.sig = sig;
    pulseElement(st, 'stats-pop', 340);
  }
}
const SCENE_CHUNK_LINES = 300;
function formaterTailleOctets(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} o`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} Ko`;
  return `${(v / 1048576).toFixed(1)} Mo`;
}
function raisonTexteStudio(e) {
  if (e.erreur) return t('ui.studio.unreadable', { err: e.erreur });
  if (!e.existe || e.raison === 'missing') return t('ui.studio.deleted_body');
  if (e.raison === 'secret') return t('ui.studio.hidden_secret');
  if (e.raison === 'binary') return t('ui.studio.hidden_binary', { size: formaterTailleOctets(e.taille) });
  if (e.raison === 'dir') return t('ui.studio.hidden_dir');
  return t('ui.studio.not_shown');
}
async function chargerFenetreFichier(e, offset = 1, limit = SCENE_CHUNK_LINES, port = 0) {
  const base = `path=${encodeURIComponent(e.chemin)}&offset=${Math.max(1, offset)}&limit=${Math.max(1, limit)}`;
  const qs = port ? `?${base}&port=${encodeURIComponent(port)}` : mcpQuery(base);
  const fetched = await api('scene-file' + qs).catch(() => null);
  if (!fetched) return null;
  if (fetched.ok && Array.isArray(fetched.lignesHtml)) {
    e.raison = '';
    e.erreur = '';
    if (typeof fetched.taille === 'number') e.taille = fetched.taille;
    if (fetched.totalLignes !== undefined) e.totalLignes = fetched.totalLignes;
    if (typeof fetched.texte === 'string' && fetched.texte.length <= 49152) e.apres = fetched.texte;
    return fetched;
  }
  if (fetched.raison) e.raison = fetched.raison;
  if (fetched.erreur) e.erreur = fetched.erreur;
  if (typeof fetched.taille === 'number') e.taille = fetched.taille;
  if (fetched.existe === false) e.existe = false;
  return fetched;
}
function creerBarreChunk(e, dir) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ed-chunk-bar';
  btn.dataset.dir = dir;
  if (dir === 'prev') {
    const start = e.winDebut || 1;
    const count = Math.min(SCENE_CHUNK_LINES, Math.max(1, start - 1));
    btn.textContent = t('ui.studio.load_prev', { count, line: start });
  } else {
    const fin = e.winFin || (e.lignesHtml ? e.lignesHtml.length : 0);
    const total = e.totalLignes ? ` / ${e.totalLignes}` : '';
    const count = e.totalLignes ? Math.min(SCENE_CHUNK_LINES, Math.max(1, e.totalLignes - fin)) : SCENE_CHUNK_LINES;
    btn.textContent = t('ui.studio.load_next', { count, line: fin, total });
  }
  btn.addEventListener('click', () => chargerChunkEditeur(e, dir));
  return btn;
}
async function chargerChunkEditeur(e, dir) {
  if (!e || e.loadingChunk || fichierAffiche !== e) return;
  if (dir === 'prev' && !e.hasPrev) return;
  if (dir === 'next' && !e.hasMore) return;
  const code = $('#ed-code'), boite = $('#editeur');
  const bar = code.querySelector(`.ed-chunk-bar[data-dir="${dir}"]`);
  if (bar) { bar.disabled = true; bar.textContent = t('ui.studio.loading_chunk'); }
  e.loadingChunk = true;
  try {
    const curStart = e.winDebut || 1;
    const curEnd = e.winFin || (curStart + (e.lignesHtml ? e.lignesHtml.length : 0) - 1);
    const reqOffset = dir === 'prev' ? Math.max(1, curStart - SCENE_CHUNK_LINES) : curEnd + 1;
    const reqLimit = dir === 'prev' ? (curStart - reqOffset) : SCENE_CHUNK_LINES;
    if (reqLimit <= 0) { if (dir === 'prev') e.hasPrev = false; return; }
    const fetched = await chargerFenetreFichier(e, reqOffset, reqLimit);
    if (fichierAffiche !== e || !fetched || !fetched.ok || !Array.isArray(fetched.lignesHtml)) return;
    const debutLu = Number(e.debut) || 0;
    const finLu = Number(e.fin) || (debutLu ? debutLu + 25 : 0);
    const newLines = fetched.lignesHtml;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < newLines.length; i++) {
      const num = fetched.debut + i;
      const d = document.createElement('div');
      const estLue = debutLu > 0 && num >= debutLu && num <= finLu;
      d.className = 'l' + (estLue ? ' ligne-lue' : '');
      d.dataset.n = num;
      d.innerHTML = newLines[i];
      frag.append(d);
    }
    if (dir === 'prev') {
      const prevHeight = boite.scrollHeight;
      const prevTop = boite.scrollTop;
      e.lignesHtml = newLines.concat(e.lignesHtml || []);
      e.winDebut = fetched.debut;
      e.hasPrev = !!fetched.hasPrev;
      if (bar) {
        bar.after(frag);
        if (e.hasPrev) {
          bar.replaceWith(creerBarreChunk(e, 'prev'));
        } else {
          bar.remove();
        }
      } else {
        code.prepend(frag);
      }
      boite.scrollTop = prevTop + (boite.scrollHeight - prevHeight);
    } else {
      e.lignesHtml = (e.lignesHtml || []).concat(newLines);
      e.winFin = fetched.fin;
      e.hasMore = !!fetched.hasMore;
      if (bar) {
        bar.before(frag);
        if (e.hasMore) {
          bar.replaceWith(creerBarreChunk(e, 'next'));
        } else {
          bar.remove();
        }
      } else {
        code.append(frag);
      }
    }
  } finally {
    e.loadingChunk = false;
  }
}
$('#editeur').addEventListener('scroll', () => {
  const e = fichierAffiche;
  if (!e || e.loadingChunk || !Array.isArray(e.lignesHtml)) return;
  if (modeEditeur !== 'code' && e.etat !== 'r') return;
  const boite = $('#editeur');
  if (e.hasMore && (boite.scrollHeight - boite.scrollTop - boite.clientHeight) < 220) {
    chargerChunkEditeur(e, 'next');
  } else if (e.hasPrev && boite.scrollTop < 140) {
    chargerChunkEditeur(e, 'prev');
  }
}, { passive: true });

async function afficherFichierEditeur(e, animer) {
  const precedentChemin = fichierAffiche ? fichierAffiche.chemin : '';
  fichierAffiche = e;
  $('#ed-vide').hidden = true;
  $('#ed-copier').disabled = e.avant === null && e.apres === null && !e.ops && !e.lignesHtml && (!e.existe || !!e.raison);
  const btnUndo = $('#ed-annuler');
  if (btnUndo) { btnUndo.hidden = !e.changeId; btnUndo.dataset.changeId = e.changeId ? String(e.changeId) : ''; }
  majOngletsEditeur();
  const titre = $('#ed-titre'), code = $('#ed-code'), boite = $('#editeur'), ext = e.chemin.split('.').pop().toLowerCase();
  if (precedentChemin !== e.chemin) pulseElement(code, 'ed-code-entree', 220);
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
  const debutLuInit = Number(e.debut) || 0;
  const horsFenetre = Array.isArray(e.lignesHtml) && debutLuInit > 0
    && (debutLuInit < (e.winDebut || 1) || debutLuInit > (e.winFin || e.lignesHtml.length));
  if ((e.avant === null && e.apres === null && !e.ops && !e.lignesHtml) || (horsFenetre && (modeEditeur === 'code' || e.etat === 'r'))) {
    if (e.existe) {
      const targetOffset = debutLuInit > 0 ? Math.max(1, debutLuInit - 40) : 1;
      const fetched = await chargerFenetreFichier(e, targetOffset, SCENE_CHUNK_LINES);
      if (fichierAffiche !== e) return null;
      if (fetched && fetched.ok && Array.isArray(fetched.lignesHtml)) {
        e.lignesHtml = fetched.lignesHtml;
        e.winDebut = fetched.debut || 1;
        e.winFin = fetched.fin || (e.winDebut + e.lignesHtml.length - 1);
        e.hasPrev = !!fetched.hasPrev;
        e.hasMore = !!fetched.hasMore;
        $('#ed-copier').disabled = false;
      }
    }
    if (e.avant === null && e.apres === null && !e.ops && !e.lignesHtml) {
      majStatsDiff(0, 0);
      $('#reperes').replaceChildren();
      $('#ed-copier').disabled = true;
      code.replaceChildren(Object.assign(document.createElement('div'), { className: 'l saut', textContent: raisonTexteStudio(e) }));
      return;
    }
  }
  majStatsDiff(e.plus, e.moins);

  // Clean full code mode (explicit Code view or Read-only file preview)
  if ((modeEditeur === 'code' || e.etat === 'r') && !animer) {
    if (!e.lignesHtml && e.apres === null && e.avant === null && e.existe) {
      const targetOffset = debutLuInit > 0 ? Math.max(1, debutLuInit - 40) : 1;
      const fetched = await chargerFenetreFichier(e, targetOffset, SCENE_CHUNK_LINES);
      if (fichierAffiche !== e) return null;
      if (fetched && fetched.ok && Array.isArray(fetched.lignesHtml)) {
        e.lignesHtml = fetched.lignesHtml;
        e.winDebut = fetched.debut || 1;
        e.winFin = fetched.fin || (e.winDebut + e.lignesHtml.length - 1);
        e.hasPrev = !!fetched.hasPrev;
        e.hasMore = !!fetched.hasMore;
        $('#ed-copier').disabled = false;
      }
    }
    const debutLu = Number(e.debut) || 0;
    const finLu = Number(e.fin) || (debutLu ? debutLu + 25 : 0);
    let premiereLue = null;
    const frag = document.createDocumentFragment();
    if (Array.isArray(e.lignesHtml)) {
      const baseNum = e.winDebut || 1;
      if (e.hasPrev) frag.append(creerBarreChunk(e, 'prev'));
      for (let idx = 0; idx < e.lignesHtml.length; idx++) {
        const num = baseNum + idx;
        const d = document.createElement('div');
        const estLue = debutLu > 0 && num >= debutLu && num <= finLu;
        d.className = 'l' + (estLue ? ' ligne-lue' : '');
        d.dataset.n = num;
        d.innerHTML = e.lignesHtml[idx];
        if (estLue && !premiereLue) premiereLue = d;
        frag.append(d);
      }
      if (e.hasMore) frag.append(creerBarreChunk(e, 'next'));
    } else {
      const texte = e.existe ? (e.apres ?? '') : (e.avant ?? '');
      const lignesBrutes = texte === '' ? [] : texte.split('\n');
      const maxL = Math.min(lignesBrutes.length, 2000);
      for (let idx = 0; idx < maxL; idx++) {
        const num = idx + 1;
        const d = document.createElement('div');
        const estLue = debutLu > 0 && num >= debutLu && num <= finLu;
        d.className = 'l' + (estLue ? ' ligne-lue' : '');
        d.dataset.n = num;
        d.innerHTML = surligner(lignesBrutes[idx], ext);
        if (estLue && !premiereLue) premiereLue = d;
        frag.append(d);
      }
    }
    code.replaceChildren(frag);
    $('#reperes').replaceChildren();
    majHunks();
    if (premiereLue) centrer(boite, premiereLue, true);
    else boite.scrollTop = 0;
    if ($('#ed-recherche') && !$('#ed-recherche').hidden && $('#ed-recherche-input').value.trim()) lancerRechercheEditeur();
    return premiereLue;
  }

  let ops = e.ops;
  if (!Array.isArray(ops)) {
    const diff = diffLignes(e.avant ?? '', e.apres ?? '');
    ops = fenetre(diff, CONTEXTE);
    e.ops = ops;
  }
  const lignes = ops.map(o => ({ o, type: o.type || o.t, text: o.t !== undefined && o.type ? o.t : (o.x ?? ''), el: ligneCode(o, ext) }));
  const fragOps = document.createDocumentFragment();
  for (const l of lignes) fragOps.append(l.el);
  code.replaceChildren(fragOps);
  const retirees = lignes.filter(l => l.type === '-').map(l => l.el), ajouts = lignes.filter(l => l.type === '+');
  const premier = retirees[0] || (ajouts[0] && ajouts[0].el); if (premier) centrer(boite, premier, animer);
  poserReperes(lignes.map(l => l.type), lignes.map(l => l.el));
  majHunks();
  const vite = !animer || vitesseStudio === 0;
  if (vite) {
    if (animer) retirees.forEach(l => l.remove());
    ajouts.forEach(l => { l.el.innerHTML = l.o.h !== undefined ? l.o.h : surligner(l.text, ext); });
    const visibles = [...code.children];
    poserReperes(visibles.map(el => el.classList.contains('plus') ? '+' : el.classList.contains('moins') ? '-' : ' '), visibles);
    majHunks();
    return ajouts[0] ? ajouts[0].el : premier;
  }
  const totalChars = ajouts.reduce((s, l) => s + l.text.length + 1, 0);
  const queueLen = attente.length;
  const queueFactor = queueLen >= 6 ? 0.16 : queueLen >= 3 ? 0.34 : queueLen >= 1 ? 0.6 : 1;
  const speedMult = vitesseStudio === 2 ? 0.45 : 1;
  const rawBudget = Math.min(820, Math.max(180, 140 + totalChars * 2.1)) * queueFactor * speedMult;
  const duree = Math.max(120, Math.min(820, rawBudget));
  if (retirees.length) {
    if (e.sessionId !== undefined) {
      await deplacerCurseurVers(retirees[0], `${t('ui.studio.cursor_edit', { file: e.chemin.split('/').pop() })} -${retirees.length}`, false, true, e.sessionId || '', 0.28, true, true, 'edit');
    }
    const delPause = Math.max(25, Math.round((vitesseStudio === 2 ? 36 : 80) * queueFactor));
    await pause(delPause);
    const effaceDur = Math.max(90, Math.round((vitesseStudio === 2 ? 120 : 210) * queueFactor));
    const stagger = retirees.length > 1 ? Math.min(18, Math.round(110 / retirees.length)) : 0;
    retirees.forEach((l, i) => {
      l.style.setProperty('--efface-dur', effaceDur + 'ms');
      l.style.setProperty('--efface-delay', (i * stagger) + 'ms');
      l.classList.add('efface');
    });
    await pause(effaceDur + (retirees.length - 1) * stagger + 20);
    retirees.forEach(l => l.remove());
  }
  // Frame-rate independent typing speed (chars/ms), identical on 60Hz, 144Hz, and 240Hz displays
  const charsPerMs = Math.max(0.08, totalChars / duree);
  const curseur = Object.assign(document.createElement('span'), { className: 'curseur' });
  const nomCourt = e.chemin.split('/').pop();
  const lblFrappe = e.etat === 'n' ? t('ui.studio.cursor_create', { file: nomCourt }) : t('ui.studio.cursor_edit', { file: nomCourt });
  let derniereLigneSuivie = null;
  let lastCaretTrack = 0;
  const animStart = performance.now();
  code.classList.add('en-frappe');
  const edProg = $('#ed-progress'), edProgFill = $('#ed-progress-fill');
  if (edProg && ajouts.length) { edProg.hidden = false; if (edProgFill) edProgFill.style.width = '5%'; }
  let doneLines = 0;
  try {
    for (let idx = 0; idx < ajouts.length; idx++) {
      const { o, text, el } = ajouts[idx];
      if (fichierAffiche !== e) { curseur.remove(); el.classList.remove('ligne-active'); return; }
      const htmlLigne = o.h !== undefined ? o.h : surligner(text, ext);
      if (performance.now() - animStart > duree + 120 || attente.length >= RATTRAPAGE) {
        const restant = ajouts.length - idx;
        const parFrame = Math.max(3, Math.ceil(restant / 4));
        for (let k = idx; k < ajouts.length; k += parFrame) {
          if (fichierAffiche !== e) { curseur.remove(); return; }
          const finLot = Math.min(ajouts.length, k + parFrame);
          for (let j = k; j < finLot; j++) {
            const it = ajouts[j];
            it.el.innerHTML = it.o.h !== undefined ? it.o.h : surligner(it.text, ext);
            it.el.classList.remove('ligne-active');
            doneLines++;
          }
          const dernierEl = ajouts[finLot - 1].el;
          pulseElement(dernierEl, 'ligne-ecrite', 480);
          centrer(boite, dernierEl, false);
          if (edProgFill && ajouts.length) edProgFill.style.width = `${Math.round((doneLines / ajouts.length) * 100)}%`;
          if (finLot < ajouts.length) await new Promise(requestAnimationFrame);
        }
        break;
      }
      el.classList.add('ligne-active');
      const stepper = preparerFrappeColoree(el, htmlLigne, curseur);
      centrer(boite, el);
      let needTrack = el !== derniereLigneSuivie && e.sessionId !== undefined;
      if (needTrack) derniereLigneSuivie = el;
      if (stepper.total > 0) {
        let pos = 0;
        let lastFrame = performance.now();
        while (pos < stepper.total) {
          await new Promise(requestAnimationFrame);
          if (fichierAffiche !== e) { curseur.remove(); el.classList.remove('ligne-active'); return; }
          const now = performance.now();
          // Read cursor geometry at the start of rAF (before mutating DOM) to avoid forced synchronous layout
          if ((needTrack || now - lastCaretTrack >= 95) && e.sessionId !== undefined) {
            needTrack = false;
            lastCaretTrack = now;
            deplacerCurseurVers(curseur, `${lblFrappe} :${o.n}`, false, true, e.sessionId || '', 0.5, true, true, 'edit');
          }
          const dt = Math.min(64, Math.max(4, now - lastFrame));
          lastFrame = now;
          pos = Math.min(stepper.total, pos + Math.max(1, Math.round(charsPerMs * dt)));
          stepper.setPos(pos);
          if (edProgFill && ajouts.length) {
            const pct = Math.max(4, Math.min(100, Math.round(((doneLines + pos / stepper.total) / ajouts.length) * 100)));
            edProgFill.style.width = `${pct}%`;
          }
          if (now - animStart > duree + 180) { stepper.setPos(stepper.total); break; }
        }
      }
      stepper.finish();
      el.classList.remove('ligne-active');
      pulseElement(el, 'ligne-ecrite', 660);
      doneLines++;
      if (edProgFill && ajouts.length) edProgFill.style.width = `${Math.round((doneLines / ajouts.length) * 100)}%`;
    }
  } finally {
    code.classList.remove('en-frappe');
    curseur.remove();
    if (edProg) edProg.hidden = true;
    if (edProgFill) edProgFill.style.width = '0%';
  }
  const restantes = [...code.children]; poserReperes(restantes.map(el => el.classList.contains('plus') ? '+' : ' '), restantes);
  majHunks();
  if ($('#ed-recherche') && !$('#ed-recherche').hidden && $('#ed-recherche-input').value.trim()) lancerRechercheEditeur();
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
  while (liste.childElementCount > FIL_MAX) liste.lastChild.remove();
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
    meta.innerHTML = `${info.sessionId ? badgeSessionHtml(info.sessionId) : ''}${stats}<span>${echappeHtml(info.outil)}</span>`;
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
  if (historiqueScene.length > TIMELINE_MAX) historiqueScene.shift();
  // Retain full diff snapshots only on the latest 12 entries; older ones resolve via fichiersTouches by chemin
  if (historiqueScene.length > 12) {
    const old = historiqueScene[historiqueScene.length - 13];
    if (old && old.entree) { old.chemin = old.entree.chemin; old.entree = null; }
  }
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
  const cibleEntree = snap.entree || (snap.chemin ? fichiersTouches.get(snap.chemin) : null);
  if (cibleEntree) afficherFichierEditeur(cibleEntree, false);
  else if (snap.type === 'cmd' && !voirTerminal) $('#toggle-terminal').click();
}
if ($('#tl-range')) $('#tl-range').addEventListener('input', ev => allerTimeline(Number(ev.target.value)));
if ($('#tl-prev')) $('#tl-prev').addEventListener('click', () => allerTimeline((timelineIdx < 0 ? historiqueScene.length - 1 : timelineIdx) - 1));
if ($('#tl-next')) $('#tl-next').addEventListener('click', () => allerTimeline((timelineIdx < 0 ? 0 : timelineIdx) + 1));
if ($('#tl-live')) $('#tl-live').addEventListener('click', () => allerTimeline(historiqueScene.length - 1));

function construireEntreeEcrit(e) {
  let ops = Array.isArray(e.ops) ? e.ops : null;
  let plus = typeof e.plus === 'number' ? e.plus : 0;
  let moins = typeof e.moins === 'number' ? e.moins : 0;
  if (!ops && (e.avant !== null || e.apres !== null)) {
    const diff = diffLignes(e.avant ?? '', e.apres ?? '');
    plus = diff.filter(o => o.type === '+').length;
    moins = diff.filter(o => o.type === '-').length;
    ops = fenetre(diff, CONTEXTE);
  }
  const estNeuf = typeof e.estNeuf === 'boolean' ? e.estNeuf : e.avant === null;
  return {
    chemin: e.chemin, outil: e.outil,
    avant: ops ? null : (e.avant ?? null),
    apres: e.apres ?? null,
    ops,
    lignesHtml: null,
    existe: e.existe, erreur: e.erreur,
    changeId: e.changeId || 0, sessionId: e.sessionId || '',
    plus, moins,
    etat: !e.existe ? 'd' : estNeuf ? 'n' : 'm',
  };
}
async function jouerEcrit(e, vite) {
  const entree = construireEntreeEcrit(e);
  fichiersTouches.delete(e.chemin);
  fichiersTouches.set(e.chemin, entree);
  elaguerMemoireFichiers();
  $('#stat-modifies').textContent = String([...fichiersTouches.values()].filter(f => f.etat !== 'r').length);
  majListeChangements();
  pousserTimeline({ type: 'ecrit', label: e.chemin.split('/').pop(), chemin: e.chemin, entree });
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
  const cheminFil = e.chemin;
  ajouterFil(e.existe ? (entree.etat === 'n' ? '✨' : '✏️') : '🗑️', cheminFil, metaDiff, () => ouvrirFichierParChemin(cheminFil));
  const nomCourt = e.chemin.split('/').pop();
  const lbl = !e.existe ? t('ui.studio.cursor_delete', { file: nomCourt })
    : entree.etat === 'n' ? t('ui.studio.cursor_create', { file: nomCourt })
    : t('ui.studio.cursor_edit', { file: nomCourt });
  if (!trouver(e.chemin) && e.existe) ajouterFichier(e.chemin, true);
  await ouvrirCheminVivant(e.chemin, lbl, vite || attente.length >= RATTRAPAGE, e.sessionId || '');
  marquer(e.chemin, e.existe ? 'ecrit' : 'parti');
  if (e.avant === null && e.apres === null && !e.ops && e.existe) rafraichirArbre = true;
  if (seulementModifies) filtrerArbre();
  if (suivreDirect) {
    focusPanneau($('#cadre-editeur'), e.sessionId || '');
    await deplacerCurseurVers($('#ed-titre'), lbl, false, vite, e.sessionId || '', 0.35, true, false, 'edit');
    setCurseurClasse(e.sessionId || '', 'tape', true);
    await afficherFichierEditeur(entree, !vite);
    setCurseurClasse(e.sessionId || '', 'tape', false);
    if (entree.plus || entree.moins) {
      setCurseurMode(e.sessionId || '', 'edit', `+${entree.plus}/-${entree.moins}`, 'diff');
    }
  } else majOngletsEditeur();
}
let reperesEls = [];
$('#reperes').addEventListener('click', ev => {
  const m = ev.target && ev.target.closest('i[data-idx]');
  if (!m) return;
  const el = reperesEls[Number(m.dataset.idx)];
  if (el && el.isConnected) centrer($('#editeur'), el, true);
});
function poserReperes(types, els) {
  reperesEls = els;
  const liste = reperes(types);
  const step = liste.length > 120 ? Math.ceil(liste.length / 120) : 1;
  const frag = document.createDocumentFragment();
  for (let k = 0; k < liste.length; k += step) {
    const r = liste[k];
    const i = Math.round(r.pos * types.length);
    const m = document.createElement('i');
    m.className = r.t === '+' ? 'plus' : 'moins';
    m.style.top = (r.pos * 100) + '%';
    m.dataset.idx = String(i);
    frag.append(m);
  }
  $('#reperes').replaceChildren(frag);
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
  // Reuse any live in-progress command block in place so there is zero layout jump or duplicate block
  const liveBlocs = [...term.querySelectorAll('.term-bloc.en-cours')];
  const blocExistant = liveBlocs.find(b => b.dataset.cmdText && e.commande.startsWith(b.dataset.cmdText)) || liveBlocs[0] || null;
  const bloc = blocExistant || Object.assign(document.createElement('div'), { className: 'term-bloc' });
  bloc.classList.remove('en-cours');
  delete bloc.dataset.liveCmdKey;
  delete bloc.dataset.cmdText;
  delete bloc.dataset.finishing;
  const entete = Object.assign(document.createElement('div'), { className: 'term-entete' });
  const invite = Object.assign(document.createElement('span'), { className: 'invite' + (e.ok ? '' : ' rate') });
  const heure = Object.assign(document.createElement('span'), { className: 'term-heure', textContent: new Date().toLocaleTimeString().slice(0, 8) });
  const badge = Object.assign(document.createElement('span'), { className: 'term-badge ' + (e.ok ? 'ok' : 'ko'), textContent: e.ok ? 'OK' : 'ERR' });
  const corps = Object.assign(document.createElement('div'), { className: 'term-sortie' });
  if (e.sessionId) { const s = infoSession(e.sessionId); const sp = Object.assign(document.createElement('span'), { className: 'sess-tag', textContent: s.label }); sp.style.setProperty('--sess-c', s.couleur); entete.append(sp); }
  entete.append(invite, heure, badge);
  bloc.replaceChildren(entete, corps);
  if (!blocExistant) {
    term.append(bloc);
    if (!vite && vitesseStudio !== 0) pulseElement(bloc, 'term-entree', 250);
  }
  while (term.childElementCount > TERMINAL_MAX) term.firstChild.remove();
  term.scrollTop = term.scrollHeight;
  if (voirTerminal) {
    focusPanneau($('#pane-terminal'), e.sessionId || '');
    await deplacerCurseurVers(bloc, `${t('ui.studio.cursor_cmd')} · ${e.commande.slice(0, 28)}`, false, vite, e.sessionId || '', 0.25, true, false, 'cmd');
    setCurseurClasse(e.sessionId || '', 'tape', true);
  }
  const cmd = '$ ' + e.commande;
  if (vite || vitesseStudio === 0 || attente.length > 0) invite.textContent = cmd;
  else for (let i = 1; i <= cmd.length; i += Math.max(2, Math.ceil(cmd.length / 18))) { invite.textContent = cmd.slice(0, i); await pause(vitesseStudio === 2 ? 5 : 9); }
  invite.textContent = cmd;
  const sortie = e.sortie.replace(/\s+$/, '').split('\n');
  if (vite || vitesseStudio === 0 || attente.length >= RATTRAPAGE || sortie.length > 35) {
    const frag = document.createDocumentFragment();
    for (const l of sortie) frag.append(Object.assign(document.createElement('div'), { textContent: l }));
    corps.append(frag);
    term.scrollTop = term.scrollHeight;
  } else {
    const delai = Math.min(vitesseStudio === 2 ? 8 : 16, 260 / Math.max(1, sortie.length));
    for (const l of sortie) {
      corps.append(Object.assign(document.createElement('div'), { className: 'neuf', textContent: l }));
      if (attente.length === 0) {
        term.scrollTop = term.scrollHeight;
        await pause(delai);
      }
    }
    term.scrollTop = term.scrollHeight;
  }
  if (!vite && vitesseStudio !== 0) pulseElement(bloc, e.ok ? 'term-ok' : 'term-ko', 660);
  if (voirTerminal) setCurseurMode(e.sessionId || '', 'cmd', e.ok ? '✓' : '✗', e.ok ? 'ok' : 'ko');
}
async function animerLectureEditeur(ligneDebut, vite, sessionId, lbl) {
  const code = $('#ed-code');
  const scrollBox = $('#editeur');
  if (!code || !scrollBox || vite || !ANIME || vitesseStudio === 0 || attente.length >= RATTRAPAGE || vueMultiActive) {
    await deplacerCurseurVers(ligneDebut || $('#ed-titre'), lbl, false, vite, sessionId, 0.25, true, false, 'read');
    return;
  }
  const lues = [...code.querySelectorAll('.l.ligne-lue')];
  const allL = [...code.querySelectorAll('.l')];
  let cibleLines;
  if (lues.length) {
    cibleLines = lues.slice(0, 160);
  } else if (allL.length) {
    const startIdx = ligneDebut ? Math.max(0, allL.indexOf(ligneDebut)) : 0;
    cibleLines = allL.slice(startIdx, startIdx + 120);
  } else {
    cibleLines = [];
  }
  if (!cibleLines.length) {
    await deplacerCurseurVers($('#ed-titre'), lbl, false, vite, sessionId, 0.25, true, false, 'read');
    return;
  }
  const first = cibleLines[0];
  if (cibleLines.length === 1) {
    first.classList.add('ligne-scan-lu');
    await deplacerCurseurVers(first, lbl, false, false, sessionId, 0.24, true, false, 'read');
    await pause(vitesseStudio === 2 ? 45 : 85);
    first.classList.remove('ligne-scan-lu');
    return;
  }
  await deplacerCurseurVers(first, lbl, false, false, sessionId, 0.22, true, false, 'read');
  if (attente.length >= RATTRAPAGE || !first.isConnected) return;
  const qFactor = attente.length >= 4 ? 0.35 : attente.length >= 2 ? 0.65 : 1;
  const speedMult = vitesseStudio === 2 ? 0.52 : 1;
  await animerDefilementLecture(scrollBox, code, cibleLines, {
    speedMult,
    qFactor,
    isCancelled: () => attente.length >= RATTRAPAGE || vueMultiActive || ongletActuel !== 'studio',
    onLine: lineEl => {
      deplacerCurseurVers(lineEl, lbl, false, true, sessionId, 0.22, true, false, 'read');
    }
  });
}
async function jouerScene() {
  enJeu = true;
  arreterReflexion(false);
  let qDone = 0, qTotal = attente.length;
  const qPill = $('#live-queue-pill'), qTxt = $('#live-queue-txt'), qFill = $('#live-queue-fill');
  const majQueue = () => {
    qTotal = Math.max(qTotal, qDone + attente.length);
    if (!qPill) return;
    if (qTotal >= 2) {
      qPill.hidden = false;
      if (qTxt) qTxt.textContent = t('ui.studio.queue_progress', { done: Math.min(qDone + 1, qTotal), total: qTotal });
      if (qFill) qFill.style.width = `${Math.round((Math.min(qDone + 1, qTotal) / qTotal) * 100)}%`;
    } else {
      qPill.hidden = true;
    }
  };
  majStatutLive(true);
  try {
    while (attente.length) {
      majQueue();
      const e = attente.shift(), vite = !ANIME || vitesseStudio === 0 || attente.length >= RATTRAPAGE;
      const actType = e.type === 'lu' ? 'read' : e.type === 'ecrit' ? 'write' : 'cmd';
      majStatutLive(true, e.sessionId ? [e.sessionId] : [], actType);
      if (e.type === 'lu') {
        derniereAction = { type: 'lu', cible: e.chemin, sessionId: e.sessionId || '' };
        const nomCourt = e.chemin === '.' ? '.' : e.chemin.split('/').pop();
        const plageTxt = e.debut ? `:${e.debut}${e.fin ? '-' + e.fin : '+'}` : '';
        const lblLu = e.motif
          ? `${e.outil === 'find_files' ? '🧭' : '🔎'} ${e.motif}`
          : t('ui.studio.cursor_read', { file: `${nomCourt}${plageTxt}` });
        let entreeLu = fichiersTouches.get(e.chemin);
        const aContenu = e.contenu !== undefined || Array.isArray(e.lignesHtml)
          || (e.ok !== false && (e.outil === 'read_file' || e.outil === 'read_files') && e.chemin && e.chemin !== '.');
        if (!entreeLu && aContenu) {
          const lh = Array.isArray(e.lignesHtml) ? e.lignesHtml : null;
          entreeLu = {
            chemin: e.chemin, outil: e.outil,
            avant: null, apres: e.contenu ?? null,
            ops: null, lignesHtml: lh,
            winDebut: lh ? 1 : 0, winFin: lh ? lh.length : 0,
            totalLignes: e.totalLignes || null,
            hasPrev: false, hasMore: !!(lh && e.totalLignes && lh.length < e.totalLignes),
            existe: true, erreur: '', raison: '', changeId: 0, sessionId: e.sessionId || '',
            debut: e.debut || 0, fin: e.fin || 0, plus: 0, moins: 0, etat: 'r'
          };
          fichiersTouches.delete(e.chemin);
          fichiersTouches.set(e.chemin, entreeLu);
          elaguerMemoireFichiers();
          const idx = ordreOngletsEd.indexOf(e.chemin);
          if (idx !== -1) ordreOngletsEd.splice(idx, 1);
          ordreOngletsEd.unshift(e.chemin);
          if (ordreOngletsEd.length > 20) ordreOngletsEd.pop();
        } else if (entreeLu) {
          if (entreeLu.etat === 'r') {
            if (Array.isArray(e.lignesHtml)) entreeLu.lignesHtml = e.lignesHtml;
            if (e.contenu !== undefined) entreeLu.apres = e.contenu;
          }
          if (e.debut) {
            entreeLu.debut = e.debut;
            entreeLu.fin = e.fin || 0;
          }
        }
        const modeLu = e.motif ? 'search' : 'read';
        setCurseurMode(e.sessionId || '', modeLu);
        const noeudLu = await ouvrirCheminVivant(e.chemin, lblLu, vite || attente.length >= RATTRAPAGE, e.sessionId || '');
        if (e.motif && noeudLu) pulseElement(noeudLu, 'arbre-match-pulse', 950);
        marquer(e.chemin, 'lu');
        const cheminLu = e.chemin;
        ajouterFil(e.motif ? '🔎' : '📖', `${cheminLu}${plageTxt}`, `${e.sessionId ? badgeSessionHtml(e.sessionId) : ''}<span>${e.motif || e.outil || 'read'}</span>`, entreeLu ? () => ouvrirFichierParChemin(cheminLu) : null);
        if (entreeLu) {
          pousserTimeline({ type: 'lu', label: `${nomCourt}${plageTxt}`, chemin: cheminLu, entree: entreeLu });
          if (suivreDirect) {
            focusPanneau($('#cadre-editeur'), e.sessionId || '');
            const ligneCible = await afficherFichierEditeur(entreeLu, false);
            await animerLectureEditeur(ligneCible, vite, e.sessionId || '', lblLu);
          } else majOngletsEditeur();
        }
        if (!vite && attente.length === 0) await pause(25);
      }
      else if (e.type === 'ecrit') { derniereAction = { type: 'ecrit', cible: e.chemin, sessionId: e.sessionId || '' }; await jouerEcrit(e, vite); }
      else if (e.type === 'cmd') { derniereAction = { type: 'cmd', cible: e.commande, sessionId: e.sessionId || '' }; pousserTimeline({ type: 'cmd', label: e.commande.slice(0, 32) }); await jouerCmd(e, vite); setCurseurClasse(e.sessionId || '', 'tape', false); }
      qDone++;
    }
  } finally {
    enJeu = false;
    if (qPill) qPill.hidden = true;
    demarrerReflexion();
    majStatutLive(false);
  }
}
function hydraterScene(events) {
  let dernierEntree = null;
  let dernierHtml = '';
  const term = $('#terminal');
  const termFrag = document.createDocumentFragment();
  for (const e of events.slice(-50)) {
    if (e.type === 'lu') {
      const nomCourt = e.chemin === '.' ? '.' : e.chemin.split('/').pop();
      const plageTxt = e.debut ? `:${e.debut}${e.fin ? '-' + e.fin : '+'}` : '';
      let entreeLu = fichiersTouches.get(e.chemin);
      const aContenu = e.contenu !== undefined || Array.isArray(e.lignesHtml)
        || (e.ok !== false && (e.outil === 'read_file' || e.outil === 'read_files') && e.chemin && e.chemin !== '.');
      if (!entreeLu && aContenu) {
        const lh = Array.isArray(e.lignesHtml) ? e.lignesHtml : null;
        entreeLu = {
          chemin: e.chemin, outil: e.outil,
          avant: null, apres: e.contenu ?? null,
          ops: null, lignesHtml: lh,
          winDebut: lh ? 1 : 0, winFin: lh ? lh.length : 0,
          totalLignes: e.totalLignes || null,
          hasPrev: false, hasMore: !!(lh && e.totalLignes && lh.length < e.totalLignes),
          existe: true, erreur: '', raison: '', changeId: 0, sessionId: e.sessionId || '',
          debut: e.debut || 0, fin: e.fin || 0, plus: 0, moins: 0, etat: 'r'
        };
        fichiersTouches.delete(e.chemin);
        fichiersTouches.set(e.chemin, entreeLu);
        const idx = ordreOngletsEd.indexOf(e.chemin);
        if (idx !== -1) ordreOngletsEd.splice(idx, 1);
        ordreOngletsEd.unshift(e.chemin);
        if (ordreOngletsEd.length > 20) ordreOngletsEd.pop();
      }
      const cheminLu = e.chemin;
      ajouterFil('📖', `${cheminLu}${plageTxt}`, `${e.sessionId ? badgeSessionHtml(e.sessionId) : ''}<span>${e.motif || e.outil || 'read'}</span>`, entreeLu ? () => ouvrirFichierParChemin(cheminLu) : null);
      if (entreeLu) {
        pousserTimeline({ type: 'lu', label: `${nomCourt}${plageTxt}`, chemin: cheminLu, entree: entreeLu });
        dernierEntree = entreeLu;
      }
    } else if (e.type === 'ecrit') {
      const entree = construireEntreeEcrit(e);
      fichiersTouches.delete(e.chemin);
      fichiersTouches.set(e.chemin, entree);
      const idx = ordreOngletsEd.indexOf(e.chemin);
      if (idx !== -1) ordreOngletsEd.splice(idx, 1);
      ordreOngletsEd.unshift(e.chemin);
      if (ordreOngletsEd.length > 20) ordreOngletsEd.pop();
      const sessBadge = e.sessionId ? badgeSessionHtml(e.sessionId) : '';
      const metaDiff = sessBadge + ((entree.plus || entree.moins) ? `<span class="diff-plus">+${entree.plus}</span><span class="diff-moins">−${entree.moins}</span><span>${e.outil}</span>` : `<span>${e.outil}</span>`);
      const cheminFil = e.chemin;
      ajouterFil(e.existe ? (entree.etat === 'n' ? '✨' : '✏️') : '🗑️', cheminFil, metaDiff, () => ouvrirFichierParChemin(cheminFil));
      pousserTimeline({ type: 'ecrit', label: e.chemin.split('/').pop(), chemin: cheminFil, entree });
      if (!trouver(e.chemin) && e.existe) ajouterFichier(e.chemin, false);
      if (apercuBase && /\.(html?|css|js|svg|json)$/i.test(e.chemin)) {
        dernierHtml = /\.html?$/i.test(e.chemin) && e.existe ? e.chemin : (dernierHtml || apercuPage);
      }
      dernierEntree = entree;
    } else if (e.type === 'cmd') {
      nbCmds++;
      ajouterFil('⌨️', e.commande, `${e.sessionId ? badgeSessionHtml(e.sessionId) : ''}<span class="term-badge ${e.ok ? 'ok' : 'ko'}">${e.ok ? 'OK' : 'ERR'}</span>`, () => {
        if (!voirTerminal) $('#toggle-terminal').click();
        $('#terminal').scrollTop = $('#terminal').scrollHeight;
      });
      pousserTimeline({ type: 'cmd', label: e.commande.slice(0, 32) });
      const bloc = Object.assign(document.createElement('div'), { className: 'term-bloc' });
      const entete = Object.assign(document.createElement('div'), { className: 'term-entete' });
      const invite = Object.assign(document.createElement('span'), { className: 'invite' + (e.ok ? '' : ' rate'), textContent: '$ ' + e.commande });
      const badge = Object.assign(document.createElement('span'), { className: 'term-badge ' + (e.ok ? 'ok' : 'ko'), textContent: e.ok ? 'OK' : 'ERR' });
      const corps = Object.assign(document.createElement('div'), { className: 'term-sortie', textContent: (e.sortie || '').replace(/\s+$/, '') });
      entete.append(invite, badge);
      bloc.append(entete, corps);
      termFrag.append(bloc);
    }
  }
  elaguerMemoireFichiers();
  if (nbCmds) {
    $('#term-compte').textContent = t('ui.studio.cmd_count', { count: nbCmds });
    $('#stat-cmds').textContent = String(nbCmds);
    term.append(termFrag);
    while (term.childElementCount > TERMINAL_MAX) term.firstChild.remove();
    term.scrollTop = term.scrollHeight;
  }
  $('#stat-modifies').textContent = String([...fichiersTouches.values()].filter(f => f.etat !== 'r').length);
  majListeChangements();
  if (seulementModifies) filtrerArbre();
  if (dernierHtml && apercuBase) chargerApercu(apercuBase, dernierHtml, false);
  if (dernierEntree && suivreDirect) afficherFichierEditeur(dernierEntree, false);
  else majOngletsEditeur();
}
let dernierSigAcces = '';
function afficherDemandesAcces(reqs) {
  const box = $('#bandeau-acces');
  if (!box) return;
  const pending = (reqs || []).filter(r => r && r.status === 'pending');
  const sig = pending.map(r => `${r.id}:${r.kind}:${r.target}`).join('|');
  if (sig === dernierSigAcces) return;
  dernierSigAcces = sig;
  if (!pending.length) { box.hidden = true; box.replaceChildren(); return; }
  box.hidden = false;
  box.replaceChildren(...pending.map(r => {
    const row = document.createElement('div');
    row.className = 'acces-item';
    const info = document.createElement('div');
    info.className = 'acces-info';
    const cmd = r.program ? ` (${r.program}${r.args && r.args.length ? ' ' + r.args.join(' ') : ''})` : '';
    const strong = Object.assign(document.createElement('strong'), { textContent: `[${r.kind}] ${r.target}${cmd}` });
    const p = Object.assign(document.createElement('span'), { className: 'doux', textContent: ' — ' + (r.reason || '') });
    info.append(strong, p);
    const acts = document.createElement('div');
    acts.className = 'acces-actions';
    const mkBtn = (label, decision, cls) => {
      const b = Object.assign(document.createElement('button'), { type: 'button', className: cls, textContent: label });
      b.addEventListener('click', async () => {
        b.disabled = true;
        await api('access-decide', { id: r.id, decision, port: instancePort || 0 });
        dernierSigAcces = '';
        sonderScene();
      });
      return b;
    };
    acts.append(
      mkBtn(t('ui.access.allow_session'), 'session', 'mini-btn principal'),
      mkBtn(t('ui.access.allow_always'), 'always', 'mini-btn'),
      mkBtn(t('ui.access.deny'), 'deny', 'mini-btn danger'),
    );
    row.append(info, acts);
    return row;
  }));
  if (!vueMultiActive && ongletActuel === 'studio' && voirCurseur && ANIME && pending[0]) {
    deplacerCurseurVers(box, `[${pending[0].kind}] ${pending[0].target}`, false, true, '', 0.25, true, false, 'access');
  }
}

async function sonderScene() {
  const s = await api('scene' + mcpQuery(`depuis=${sceneDepuis}&pre=1${!racine || rafraichirArbre ? '&arbre=1' : ''}`));
  if (s.absent || s.erreur) { racine = null; sceneDepuis = 0; sceneVue = false; afficherDemandesAcces([]); return; }
  if (s.seq < sceneDepuis) { sceneDepuis = 0; sceneVue = false; racine = null; return; }
  if (s.sessions) syncSessionsMeta(s.sessions);
  afficherDemandesAcces(s.accessRequests || []);
  if (s.arbre) {
    construireArbre(s.arbre, s.arbreCoupe); rafraichirArbre = false;
    if (s.apercu && !apercuPage) {
      const entreeHtml = s.entreeApercu || choisirEntree(s.arbre);
      if (entreeHtml) chargerApercu(s.apercu, entreeHtml, false);
    }
  } else if (s.apercu && !apercuBase) {
    apercuBase = s.apercu;
  }
  sceneDepuis = s.seq;
  if (!sceneVue) {
    sceneVue = true;
    // Hydrate Studio immediately after page refresh (F5) in one fast batch (no freeze, no speed mutation)
    if (s.evenements && s.evenements.length) hydraterScene(s.evenements);
    return;
  }
  attente.push(...s.evenements);
  if (!enJeu && attente.length) jouerScene();
}

// ---- Studio Multi-Project Live View ----
const multiStates = new Map();
const multiTileEls = new Map();
const MULTI_FILES_MAX = 12;
const MULTI_LINES_MAX = 180;
const MULTI_FEED_MAX = 24;
const MULTI_CMDS_MAX = 40;
let multiSondeEnCours = false;
let multiTimer = null;
let multiResizeObs = null;

function obtenirEtatMulti(inst) {
  let st = multiStates.get(inst.port);
  if (!st) {
    st = {
      port: inst.port,
      dossier: inst.dossier || '',
      sandbox: !!inst.sandbox,
      seq: 0,
      mcp: null,
      files: new Map(),
      tabOrder: [],
      feed: [],
      cmds: [],
      tree: null,
      treeTruncated: false,
      treeLoaded: false,
      treeFilter: '',
      treeModifiedOnly: false,
      apercuBase: '',
      apercuPage: '',
      apercuLoadedUrl: '',
      apercuDirty: false,
      editorMode: modeEditeur,
      inspTab: ongletInspecteur,
      panes: { tree: null, term: null, insp: null },
      selectedFile: '',
      followLive: true,
      lastCmd: null,
      accessRequests: [],
      lastEventTs: 0,
      editedCount: 0,
      cmdCount: 0,
      dirtyCode: true,
      dirtyTabs: true,
      dirtyFeed: true,
      dirtyTree: true,
      dirtyTerm: true,
      dirtyAccess: true,
      animQueue: [],
      animating: false,
      curHideTm: null,
      thinkTm: null,
      codeRenderToken: 0,
    };
    multiStates.set(inst.port, st);
  } else {
    st.dossier = inst.dossier || st.dossier;
    st.sandbox = !!inst.sandbox;
  }
  return st;
}

function appliquerGeometrieMulti() {
  const grid = $('#studio-multi-grid');
  if (!grid || !vueMultiActive) return;
  const tiles = [...grid.querySelectorAll(':scope > .multi-tile')];
  const n = tiles.length;
  for (const el of tiles) {
    el.style.gridColumn = '';
    el.style.gridRow = '';
  }
  if (!n) {
    grid.classList.remove('multi-scroll', 'multi-scroll-x');
    grid.style.setProperty('--multi-cols', '1');
    grid.style.setProperty('--multi-rows', '1');
    return;
  }

  const W = grid.clientWidth || window.innerWidth;
  const H = grid.clientHeight || Math.max(300, window.innerHeight - 130);
  const gap = (W < 640 || H < 460 || n >= 5) ? 6 : 9;
  grid.style.setProperty('--multi-gap', gap + 'px');

  let cols = 1, rows = n, scrollY = false, scrollX = false;
  if (vueMultiLayout === 'cols') {
    const minColW = 240;
    const fitCols = Math.max(1, Math.floor((W + gap) / (minColW + gap)));
    if (n <= fitCols) {
      cols = n;
      rows = 1;
    } else {
      cols = n;
      rows = 1;
      scrollX = true;
      grid.style.setProperty('--multi-min-col', Math.max(240, Math.round(W / Math.min(3, fitCols))) + 'px');
    }
  } else if (vueMultiLayout === 'rows') {
    const minRowH = 145;
    cols = 1;
    rows = n;
    if ((H - gap * (n - 1)) / n < minRowH) {
      scrollY = true;
      grid.style.setProperty('--multi-min-row', minRowH + 'px');
    }
  } else {
    // Smart adaptive solver: maximize usable tile area & match natural aspect ratio for any W x H
    const minW = W < 520 ? 155 : 210;
    const minH = H < 420 ? 115 : 135;
    const targetRatio = W >= H ? 1.4 : 1.15;
    let best = null;
    for (let c = 1; c <= n; c++) {
      const r = Math.ceil(n / c);
      const tw = (W - gap * (c - 1)) / c;
      const th = (H - gap * (r - 1)) / r;
      if (tw < minW || th < minH) continue;
      const ratio = tw / Math.max(1, th);
      const ratioPenalty = Math.exp(-Math.pow(Math.log(ratio / targetRatio), 2) * 0.55);
      const wasted = (c * r - n) / (c * r);
      const effArea = Math.min(tw, th * 2.5) * Math.min(th, tw * 2.0);
      const score = effArea * (0.62 + 0.38 * ratioPenalty) * (1 - wasted * 0.14);
      if (!best || score > best.score) best = { cols: c, rows: r, score };
    }
    if (best) {
      cols = best.cols;
      rows = best.rows;
    } else {
      cols = Math.max(1, Math.min(n, Math.floor((W + gap) / (minW + gap))));
      rows = Math.ceil(n / cols);
      scrollY = true;
      grid.style.setProperty('--multi-min-row', Math.max(150, minH + 20) + 'px');
    }
  }

  grid.classList.toggle('multi-scroll', scrollY);
  grid.classList.toggle('multi-scroll-x', scrollX);
  grid.style.setProperty('--multi-cols', String(cols));
  grid.style.setProperty('--multi-rows', String(rows));

  // Zero-hole Bento spanning when fitting all tiles in viewport
  if (!scrollY && !scrollX && cols * rows > n && cols >= 2 && rows >= 2) {
    const extra = cols * rows - n;
    if (extra === 1 && cols === 2 && rows === 2 && W >= H * 1.12) {
      tiles[0].style.gridRow = 'span 2';
    } else if (extra > 0 && extra < cols) {
      tiles[0].style.gridColumn = `span ${extra + 1}`;
    }
  }
}

function brancherResizeMulti() {
  if (multiResizeObs) return;
  const grid = $('#studio-multi-grid');
  if (!grid || typeof ResizeObserver === 'undefined') return;
  let rafId = 0;
  multiResizeObs = new ResizeObserver(() => {
    if (!vueMultiActive) return;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      appliquerGeometrieMulti();
    });
  });
  multiResizeObs.observe(grid);
}

function majStatutGlobalMulti() {
  if (!vueMultiActive) return;
  const total = instancesConnues.length;
  let actifs = 0, totalAgents = 0;
  for (const inst of instancesConnues) {
    const st = multiStates.get(inst.port);
    const n = (st && st.mcp && Array.isArray(st.mcp.enCours)) ? st.mcp.enCours.length : 0;
    if (n > 0) { actifs++; totalAgents += n; }
  }
  const zone = $('#zone-studio');
  if (zone) {
    zone.classList.toggle('travaille', actifs > 0);
    zone.classList.toggle('multi-actif', actifs >= 2);
  }
  if ($('#badge-studio')) $('#badge-studio').hidden = actifs === 0;
  const agentsPill = $('#barre-agents-pill');
  if (agentsPill) {
    agentsPill.hidden = totalAgents === 0;
    if (totalAgents > 0) agentsPill.textContent = t('ui.bar.agents_active', { count: totalAgents });
  }
  if ($('#live-texte')) {
    $('#live-texte').textContent = actifs > 0
      ? t('ui.studio.multi_status_active', { active: actifs, total })
      : t('ui.studio.multi_status_idle', { total });
  }
}

function majVueMultiUI(forceRender = false) {
  const canMulti = instancesConnues.length >= 2;
  const sw = $('#studio-vue-switch');
  if (sw) sw.hidden = !canMulti;
  if ($('#studio-multi-count')) $('#studio-multi-count').textContent = String(instancesConnues.length);
  const nextActive = canMulti && vueMultiPref;
  const changed = nextActive !== vueMultiActive;
  vueMultiActive = nextActive;

  const zone = $('#zone-studio');
  const grid = $('#studio-multi-grid');
  const ctrls = $('#studio-multi-controls');
  if (zone) zone.classList.toggle('vue-multi', vueMultiActive);
  document.body.classList.toggle('vue-studio-multi', vueMultiActive);
  if (grid) grid.hidden = !vueMultiActive;
  if (ctrls) ctrls.hidden = !vueMultiActive;
  if ($('#studio-vue-solo')) $('#studio-vue-solo').setAttribute('aria-pressed', String(!vueMultiActive));
  if ($('#studio-vue-multi')) $('#studio-vue-multi').setAttribute('aria-pressed', String(vueMultiActive));
  if (vueMultiActive && $('#studio-multi-dot')) $('#studio-multi-dot').hidden = true;
  for (const b of document.querySelectorAll('[data-multi-layout]')) {
    b.setAttribute('aria-pressed', String(b.dataset.multiLayout === vueMultiLayout));
  }
  if ($('#studio-multi-actifs')) $('#studio-multi-actifs').setAttribute('aria-pressed', String(vueMultiActifsSeulement));

  if (vueMultiActive) {
    brancherResizeMulti();
    arreterReflexion(false);
    effacerCurseurs();
    if (changed || forceRender) rendreGrilleMulti(true);
    appliquerGeometrieMulti();
    majStatutGlobalMulti();
  } else if (changed) {
    for (const [p, refs] of multiTileEls.entries()) cacherCurseurTuile(refs, multiStates.get(p));
    majStatutLive(false, [], '');
  }
}

function basculerVueMulti(oui) {
  if (oui && instancesConnues.length < 2) return;
  vueMultiPref = !!oui;
  localStorage.setItem('studio_vue_multi', vueMultiPref ? '1' : '0');
  sauverPrefs({ studioMulti: vueMultiPref });
  majVueMultiUI(true);
  if (vueMultiActive) {
    sonderMultiMaintenant();
  } else {
    sonder();
    sonderScene();
  }
}

function focusProjetDepuisMulti(port) {
  if (!port) return;
  const changedPort = port !== instancePort;
  instancePort = port;
  localStorage.setItem('instance_port', String(instancePort));
  vueMultiPref = false;
  localStorage.setItem('studio_vue_multi', '0');
  sauverPrefs({ selectedPort: instancePort, studioMulti: false });
  majVueMultiUI(false);
  if (changedPort) {
    sessionFiltre = '';
    resetVueStudio();
  }
  sonder();
  sonderScene();
}

function majMultiInstances(insts) {
  const list = Array.isArray(insts) ? insts : [];
  const prevSig = instancesConnues.map(i => `${i.port}:${i.dossier}:${i.sandbox}`).join('|');
  const nextSig = list.map(i => `${i.port}:${i.dossier}:${i.sandbox}`).join('|');
  instancesConnues = list;

  const alivePorts = new Set(list.map(i => i.port));
  for (const p of [...multiStates.keys()]) {
    if (!alivePorts.has(p)) multiStates.delete(p);
  }
  for (const [p, refs] of [...multiTileEls.entries()]) {
    if (!alivePorts.has(p)) {
      if (refs.root && refs.root.isConnected) refs.root.remove();
      multiTileEls.delete(p);
    }
  }
  for (const inst of list) obtenirEtatMulti(inst);

  if (dernierMcp && dernierMcp.port && multiStates.has(dernierMcp.port)) {
    multiStates.get(dernierMcp.port).mcp = dernierMcp;
  }
  majVueMultiUI(prevSig !== nextSig);
  if (vueMultiActive && prevSig !== nextSig) sonderMultiMaintenant();
}

function ingererSceneMulti(st, s) {
  if (!s || s.absent || s.erreur) return false;
  if (typeof s.seq === 'number' && s.seq < st.seq) {
    st.seq = 0;
    st.files.clear();
    st.tabOrder.length = 0;
    st.feed.length = 0;
    st.cmds.length = 0;
    st.animQueue.length = 0;
    st.tree = null;
    st.treeLoaded = false;
    st.selectedFile = '';
    st.lastCmd = null;
    st.editedCount = 0;
    st.cmdCount = 0;
    st.dirtyCode = true;
    st.dirtyTabs = true;
    st.dirtyFeed = true;
    st.dirtyTree = true;
    st.dirtyTerm = true;
  }
  if (Array.isArray(s.arbre)) {
    st.tree = s.arbre.slice();
    st.treeTruncated = !!s.arbreCoupe;
    st.treeLoaded = true;
    st.dirtyTree = true;
    if (s.apercu && !st.apercuPage) {
      const entreeHtml = s.entreeApercu || choisirEntree(s.arbre);
      if (entreeHtml) {
        st.apercuBase = s.apercu;
        st.apercuPage = entreeHtml;
        st.apercuDirty = true;
      }
    }
  } else if (s.apercu && !st.apercuBase) {
    st.apercuBase = s.apercu;
  }
  const reqs = Array.isArray(s.accessRequests) ? s.accessRequests.filter(r => r && r.status === 'pending') : [];
  const prevReqSig = st.accessRequests.map(r => r.id).join(',');
  const nextReqSig = reqs.map(r => r.id).join(',');
  if (prevReqSig !== nextReqSig) {
    st.accessRequests = reqs;
    st.dirtyAccess = true;
  }
  const evs = Array.isArray(s.evenements) ? s.evenements : [];
  const hadPrevSeq = st.seq > 0;
  if (typeof s.seq === 'number') st.seq = s.seq;
  if (!evs.length) return false;

  let touched = false;
  for (const e of evs.slice(-40)) {
    if (e.type === 'lu') {
      const aContenu = e.contenu !== undefined || Array.isArray(e.lignesHtml)
        || (e.ok !== false && (e.outil === 'read_file' || e.outil === 'read_files') && e.chemin && e.chemin !== '.');
      let entree = st.files.get(e.chemin);
      if (!entree && aContenu) {
        const lh = Array.isArray(e.lignesHtml) ? e.lignesHtml : null;
        entree = {
          chemin: e.chemin, outil: e.outil || 'read_file',
          avant: null, apres: e.contenu ?? null,
          ops: null, lignesHtml: lh,
          winDebut: lh ? 1 : 0, winFin: lh ? lh.length : 0,
          existe: true, erreur: '', raison: '', changeId: 0, plus: 0, moins: 0,
          debut: e.debut || 0, fin: e.fin || 0, etat: 'r'
        };
        st.files.set(e.chemin, entree);
        const idx = st.tabOrder.indexOf(e.chemin);
        if (idx !== -1) st.tabOrder.splice(idx, 1);
        st.tabOrder.unshift(e.chemin);
        if (st.tabOrder.length > MULTI_FILES_MAX) {
          const drop = st.tabOrder.pop();
          st.files.delete(drop);
        }
      } else if (entree) {
        if (entree.etat === 'r') {
          if (Array.isArray(e.lignesHtml)) entree.lignesHtml = e.lignesHtml;
          if (e.contenu !== undefined) entree.apres = e.contenu;
        }
        if (e.debut) { entree.debut = e.debut; entree.fin = e.fin || 0; }
      }
      if (entree) {
        if (st.followLive || !st.selectedFile) st.selectedFile = e.chemin;
        st.dirtyTabs = true;
        st.dirtyCode = true;
        st.dirtyTree = true;
        touched = true;
      }
      const plage = e.debut ? `:${e.debut}${e.fin ? '-' + e.fin : '+'}` : '';
      st.feed.unshift({ ico: '📖', txt: (e.chemin.split('/').pop() || e.chemin) + plage, meta: e.outil || 'read', chemin: e.chemin });
      if (st.feed.length > MULTI_FEED_MAX) st.feed.pop();
      st.dirtyFeed = true;
    } else if (e.type === 'ecrit') {
      const entree = construireEntreeEcrit(e);
      st.files.delete(e.chemin);
      st.files.set(e.chemin, entree);
      const idx = st.tabOrder.indexOf(e.chemin);
      if (idx !== -1) st.tabOrder.splice(idx, 1);
      st.tabOrder.unshift(e.chemin);
      if (st.tabOrder.length > MULTI_FILES_MAX) {
        const drop = st.tabOrder.pop();
        st.files.delete(drop);
      }
      if (Array.isArray(st.tree)) {
        const ti = st.tree.indexOf(e.chemin);
        if (e.existe && ti === -1) st.tree.push(e.chemin);
        else if (!e.existe && ti !== -1) st.tree.splice(ti, 1);
      }
      if (st.apercuBase && /\.(html?|css|js|svg|json)$/i.test(e.chemin)) {
        const cibleHtml = /\.html?$/i.test(e.chemin) && e.existe ? e.chemin : st.apercuPage;
        if (cibleHtml) {
          st.apercuPage = cibleHtml;
          st.apercuDirty = true;
        }
      }
      st.editedCount = [...st.files.values()].filter(f => f.etat !== 'r').length;
      if (st.followLive || !st.selectedFile) st.selectedFile = e.chemin;
      st.dirtyTabs = true;
      st.dirtyCode = true;
      st.dirtyTree = true;
      const meta = (entree.plus || entree.moins) ? `+${entree.plus}/-${entree.moins}` : (e.outil || 'edit');
      st.feed.unshift({ ico: e.existe ? (entree.etat === 'n' ? '✨' : '✏️') : '🗑️', txt: e.chemin.split('/').pop() || e.chemin, meta, chemin: e.chemin });
      if (st.feed.length > MULTI_FEED_MAX) st.feed.pop();
      st.dirtyFeed = true;
      touched = true;
    } else if (e.type === 'cmd') {
      st.cmdCount++;
      const cmdObj = {
        commande: e.commande || '',
        ok: !!e.ok,
        running: false,
        sortie: (e.sortie || '').replace(/\s+$/, ''),
        time: new Date().toLocaleTimeString().slice(0, 8),
      };
      st.lastCmd = cmdObj;
      st.cmds.push(cmdObj);
      if (st.cmds.length > MULTI_CMDS_MAX) st.cmds.shift();
      st.dirtyTerm = true;
      st.feed.unshift({ ico: '⌨️', txt: e.commande || 'cmd', meta: e.ok ? 'OK' : 'ERR', chemin: '' });
      if (st.feed.length > MULTI_FEED_MAX) st.feed.pop();
      st.dirtyFeed = true;
      touched = true;
    }
  }
  if (touched && hadPrevSeq) {
    st.lastEventTs = Date.now();
    if (vueMultiActive && ongletActuel === 'studio' && ANIME && vitesseStudio !== 0) {
      for (const e of evs.slice(-12)) {
        if (e.type === 'lu' || e.type === 'ecrit' || e.type === 'cmd') {
          st.animQueue.push(e);
        }
      }
      if (st.animQueue.length > 16) st.animQueue.splice(0, st.animQueue.length - 16);
      if (!st.animating && st.animQueue.length) jouerSceneTuileMulti(st);
    }
  }
  return touched;
}

function setCurseurTuileMode(refs, mode = 'nav', verdict = '', verdictCls = '') {
  const cur = refs && refs.cursor;
  if (!cur) return;
  const m = CURSEUR_MODE_ICOS[mode] ? mode : 'nav';
  cur.dataset.mode = m;
  const ico = cur.querySelector('.agent-bulle-ico');
  if (ico) ico.textContent = CURSEUR_MODE_ICOS[m];
  const v = cur.querySelector('.agent-bulle-verdict');
  if (v) {
    if (verdict) {
      v.textContent = verdict;
      v.className = 'agent-bulle-verdict ' + (verdictCls || 'ok');
      v.hidden = false;
      clearTimeout(cur._verdictTm);
      cur._verdictTm = setTimeout(() => { if (v.isConnected) v.hidden = true; }, 1100);
    } else if (verdict === null) {
      v.hidden = true;
    }
  }
}

function ondeClicTuile(refs, x, y) {
  if (!ANIME || !refs || !refs.ondes) return;
  const o = Object.assign(document.createElement('span'), { className: 'agent-onde' });
  o.style.left = Math.round(x) + 'px';
  o.style.top = Math.round(y) + 'px';
  refs.ondes.append(o);
  setTimeout(() => o.remove(), 380);
}

function cacherCurseurTuile(refs, st) {
  if (st) {
    clearTimeout(st.curHideTm); st.curHideTm = null;
    clearTimeout(st.thinkTm); st.thinkTm = null;
  }
  if (!refs || !refs.cursor) return;
  refs.root.classList.remove('pense');
  refs.cursor.classList.remove('pret', 'tape', 'pense', 'clic');
  refs.cursor.classList.add('sortie');
  if (refs.codePin) majPinTuileMulti(refs, st);
}

function programmerReposCurseurTuile(refs, st, modeApres = '') {
  if (!refs || !refs.cursor || !st) return;
  clearTimeout(st.curHideTm);
  clearTimeout(st.thinkTm);
  if (modeApres === 'read' || modeApres === 'edit') {
    refs.root.classList.add('pense');
    refs.cursor.classList.remove('tape');
    refs.cursor.classList.add('pense');
    setCurseurTuileMode(refs, 'think');
    st.thinkTm = setTimeout(() => {
      refs.root.classList.remove('pense');
      refs.cursor.classList.remove('pense');
      cacherCurseurTuile(refs, st);
    }, modeApres === 'read' ? 5000 : 2800);
  } else {
    st.curHideTm = setTimeout(() => cacherCurseurTuile(refs, st), 1500);
  }
}

async function deplacerCurseurTuile(refs, st, el, label, opts = {}) {
  if (!voirCurseur || !ANIME || !vueMultiActive || ongletActuel !== 'studio' || !refs || !refs.cursor || !el || !el.isConnected) return;
  const tile = refs.root, cur = refs.cursor;
  const tr = tile.getBoundingClientRect(), er = el.getBoundingClientRect();
  if ((!tr.width && !tr.height) || (!er.width && !er.height)) return;
  clearTimeout(st.curHideTm); st.curHideTm = null;
  clearTimeout(st.thinkTm); st.thinkTm = null;
  tile.classList.remove('pense');
  cur.hidden = false;
  cur.classList.remove('repos', 'sortie', 'pense');
  if (!opts.garderTape) cur.classList.remove('tape');
  if (opts.mode) setCurseurTuileMode(refs, opts.mode);
  if (refs.codePin) refs.codePin.hidden = true;
  const txt = cur.querySelector('.agent-bulle-txt');
  if (label && txt && txt.textContent !== label) txt.textContent = label;

  const ratioX = opts.ratioX ?? 0.3;
  const scrollParent = el.closest('.multi-tile-code, .multi-side-feed');
  let targetTop = er.top + er.height * 0.5;
  if (scrollParent) {
    const sr = scrollParent.getBoundingClientRect();
    targetTop = Math.max(sr.top + 10, Math.min(sr.bottom - 10, targetTop));
  }
  const x = Math.max(8, Math.min(tr.width - 34, er.left - tr.left + Math.min(er.width * ratioX, 130)));
  const y = Math.max(8, Math.min(tr.height - 26, targetTop - tr.top));
  const hasPrev = cur.dataset.cx !== undefined && cur.dataset.cy !== undefined;
  const prevX = hasPrev ? Number(cur.dataset.cx) : x;
  const prevY = hasPrev ? Number(cur.dataset.cy) : y;
  cur.dataset.cx = String(Math.round(x));
  cur.dataset.cy = String(Math.round(y));
  const dist = Math.hypot(x - prevX, y - prevY);
  const durMs = opts.durOverride > 0
    ? Math.round(opts.durOverride)
    : (opts.vite && dist < 44)
      ? 85
      : Math.round(Math.max(105, Math.min(250, 95 + dist * 0.34)) * (vitesseStudio === 2 ? 0.65 : 1));
  cur.classList.toggle('flip-x', x > tr.width - 175);
  cur.classList.toggle('flip-y', y > tr.height - 56);
  if (!hasPrev) {
    cur.style.transition = 'none';
    cur.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    cur.classList.add('pret');
    requestAnimationFrame(() => { if (cur.isConnected) cur.style.removeProperty('transition'); });
  } else {
    animerTrajectoireCurseur(cur, prevX, prevY, x, y, durMs, dist > 110 && !opts.vite && vitesseStudio !== 0 && !opts.durOverride);
    cur.classList.add('pret');
  }
  if (!opts.vite && vitesseStudio !== 0) {
    const waitMs = opts.durOverride > 0 ? durMs : (opts.cliquer ? Math.min(180, Math.round(durMs * 0.8)) : Math.min(95, Math.round(durMs * 0.4)));
    await pause(waitMs);
  }
  if (opts.cliquer) {
    cur.classList.add('clic');
    ondeClicTuile(refs, x, y);
    if (!opts.vite && vitesseStudio !== 0) await pause(vitesseStudio === 2 ? 24 : 42);
    cur.classList.remove('clic');
  }
}

async function animerCodeTuileMulti(refs, st, info, vite) {
  const code = refs.code;
  const token = ++st.codeRenderToken;
  const ext = (info.chemin.split('.').pop() || '').toLowerCase();
  const ops = Array.isArray(info.ops) ? info.ops : null;
  if (!ops || !ops.length || vite || !ANIME || vitesseStudio === 0) {
    rendreCodeTuileMulti(refs, st);
    return;
  }
  let startIdx = 0;
  if (ops.length > MULTI_LINES_MAX) {
    const firstChg = ops.findIndex(o => o.type === '+' || o.type === '-');
    startIdx = firstChg >= 0 ? Math.max(0, firstChg - 12) : 0;
  }
  const slice = ops.slice(startIdx, startIdx + MULTI_LINES_MAX);
  const frag = document.createDocumentFragment();
  const retirees = [], ajouts = [];
  let premier = null;
  for (const o of slice) {
    const d = document.createElement('div');
    if (o.type === 'saut') {
      d.className = 'l saut';
      d.textContent = '...';
    } else {
      const text = o.t !== undefined && o.type ? o.t : (o.ligne ?? o.x ?? '');
      d.className = 'l' + (o.type === '+' ? ' plus' : o.type === '-' ? ' moins' : '');
      d.dataset.n = o.n || '';
      if (o.type === '+') {
        ajouts.push({ o, text, el: d });
        if (!premier) premier = d;
      } else {
        d.innerHTML = o.h !== undefined ? o.h : surligner(text, ext);
        if (o.type === '-') {
          retirees.push(d);
          if (!premier) premier = d;
        }
      }
    }
    frag.append(d);
  }
  code.replaceChildren(refs.codePin, frag);
  if (premier) code.scrollTop = Math.max(0, premier.offsetTop - code.clientHeight * 0.28);

  const nomCourt = info.chemin.split('/').pop();
  const lbl = info.etat === 'n' ? t('ui.studio.cursor_create', { file: nomCourt }) : t('ui.studio.cursor_edit', { file: nomCourt });
  const qFactor = st.animQueue.length >= 3 ? 0.25 : st.animQueue.length >= 1 ? 0.55 : 1;
  const speedMult = vitesseStudio === 2 ? 0.48 : 1;

  if (retirees.length) {
    await deplacerCurseurTuile(refs, st, retirees[0], `${lbl} -${retirees.length}`, { mode: 'edit', vite: false, ratioX: 0.24, garderTape: true });
    if (st.codeRenderToken !== token) return;
    await pause(Math.max(25, Math.round(65 * qFactor * speedMult)));
    const effaceDur = Math.max(85, Math.round(180 * qFactor * speedMult));
    const stagger = retirees.length > 1 ? Math.min(16, Math.round(90 / retirees.length)) : 0;
    retirees.forEach((l, i) => {
      l.style.setProperty('--efface-dur', effaceDur + 'ms');
      l.style.setProperty('--efface-delay', (i * stagger) + 'ms');
      l.classList.add('efface');
    });
    await pause(effaceDur + (retirees.length - 1) * stagger + 20);
    retirees.forEach(l => l.remove());
  }

  if (!ajouts.length) return;
  const totalChars = ajouts.reduce((s, l) => s + l.text.length + 1, 0);
  const duree = Math.max(110, Math.min(540, (110 + totalChars * 1.8) * qFactor * speedMult));
  const charsPerMs = Math.max(0.12, totalChars / duree);
  const caret = Object.assign(document.createElement('span'), { className: 'curseur' });
  const animStart = performance.now();
  let lastTrack = 0;
  code.classList.add('en-frappe');
  if (refs.cursor) refs.cursor.classList.add('tape');
  try {
    for (let idx = 0; idx < ajouts.length; idx++) {
      const { o, text, el } = ajouts[idx];
      if (st.codeRenderToken !== token || !vueMultiActive) { caret.remove(); el.classList.remove('ligne-active'); return; }
      const htmlLigne = o.h !== undefined ? o.h : surligner(text, ext);
      if (performance.now() - animStart > duree + 120 || st.animQueue.length >= 4) {
        const restant = ajouts.length - idx;
        const parFrame = Math.max(3, Math.ceil(restant / 3));
        for (let k = idx; k < ajouts.length; k += parFrame) {
          if (st.codeRenderToken !== token || !vueMultiActive) { caret.remove(); return; }
          const finLot = Math.min(ajouts.length, k + parFrame);
          for (let j = k; j < finLot; j++) {
            const it = ajouts[j];
            it.el.innerHTML = it.o.h !== undefined ? it.o.h : surligner(it.text, ext);
            it.el.classList.remove('ligne-active');
          }
          const dernierEl = ajouts[finLot - 1].el;
          pulseElement(dernierEl, 'ligne-ecrite', 460);
          centrer(code, dernierEl, false);
          if (finLot < ajouts.length) await new Promise(requestAnimationFrame);
        }
        break;
      }
      el.classList.add('ligne-active');
      const stepper = preparerFrappeColoree(el, htmlLigne, caret);
      centrer(code, el, false);
      let needTrack = true;
      if (stepper.total > 0) {
        let pos = 0, lastFrame = performance.now();
        while (pos < stepper.total) {
          await new Promise(requestAnimationFrame);
          if (st.codeRenderToken !== token || !vueMultiActive) { caret.remove(); el.classList.remove('ligne-active'); return; }
          const now = performance.now();
          if (needTrack || now - lastTrack >= 110) {
            needTrack = false;
            lastTrack = now;
            deplacerCurseurTuile(refs, st, caret, `${lbl} :${o.n || ''}`, { mode: 'edit', vite: true, ratioX: 0.5, garderTape: true });
          }
          const dt = Math.min(64, Math.max(4, now - lastFrame));
          lastFrame = now;
          pos = Math.min(stepper.total, pos + Math.max(1, Math.round(charsPerMs * dt)));
          stepper.setPos(pos);
          if (now - animStart > duree + 140) { stepper.setPos(stepper.total); break; }
        }
      }
      stepper.finish();
      el.classList.remove('ligne-active');
      pulseElement(el, 'ligne-ecrite', 620);
    }
  } finally {
    code.classList.remove('en-frappe');
    caret.remove();
    if (refs.cursor) refs.cursor.classList.remove('tape');
  }
}

async function jouerSceneTuileMulti(st) {
  if (st.animating) return;
  st.animating = true;
  let dernierMode = '';
  try {
    while (st.animQueue.length && vueMultiActive && ongletActuel === 'studio') {
      const e = st.animQueue.shift();
      const refs = multiTileEls.get(st.port);
      if (!refs || !refs.root.isConnected) continue;
      const vite = !ANIME || vitesseStudio === 0 || st.animQueue.length >= 4;

      if (e.type === 'ecrit') {
        dernierMode = 'edit';
        const info = st.files.get(e.chemin);
        if (!info) continue;
        if (st.followLive) st.selectedFile = e.chemin;
        const nomCourt = e.chemin.split('/').pop();
        const lbl = info.etat === 'n' ? t('ui.studio.cursor_create', { file: nomCourt }) : t('ui.studio.cursor_edit', { file: nomCourt });
        st.dirtyTabs = true;
        st.dirtyCode = false;
        majTuileMulti(st, false);
        const tabEl = [...refs.tabs.children].find(b => b.title === e.chemin);
        if (tabEl) await deplacerCurseurTuile(refs, st, tabEl, lbl, { cliquer: true, mode: 'edit', vite, ratioX: 0.45 });
        await animerCodeTuileMulti(refs, st, info, vite);
        if (info.plus || info.moins) setCurseurTuileMode(refs, 'edit', `+${info.plus}/-${info.moins}`, 'diff');
      } else if (e.type === 'lu') {
        const modeLu = e.motif ? 'search' : 'read';
        dernierMode = 'read';
        const info = st.files.get(e.chemin);
        const nomCourt = e.chemin === '.' ? '.' : e.chemin.split('/').pop();
        const plage = e.debut ? `:${e.debut}${e.fin ? '-' + e.fin : '+'}` : '';
        const lbl = e.motif
          ? `${e.outil === 'find_files' ? '🧭' : '🔎'} ${e.motif}`
          : t('ui.studio.cursor_read', { file: `${nomCourt}${plage}` });
        if (info) {
          if (st.followLive) st.selectedFile = e.chemin;
          st.dirtyTabs = true;
          st.dirtyCode = false;
          majTuileMulti(st, false);
          rendreCodeTuileMulti(refs, st);
          const tabEl = [...refs.tabs.children].find(b => b.title === e.chemin);
          if (tabEl) await deplacerCurseurTuile(refs, st, tabEl, lbl, { cliquer: true, mode: modeLu, vite, ratioX: 0.45 });
          const lues = [...refs.code.querySelectorAll('.l.ligne-lue')];
          const allL = [...refs.code.querySelectorAll('.l')];
          const lignes = lues.length ? lues.slice(0, 140) : allL.slice(0, 100);
          if (lignes.length && !vite) {
            const first = lignes[0];
            if (lignes.length === 1) {
              first.classList.add('ligne-scan-lu');
              await deplacerCurseurTuile(refs, st, first, lbl, { mode: modeLu, vite: false, ratioX: 0.22 });
              await pause(vitesseStudio === 2 ? 40 : 75);
              first.classList.remove('ligne-scan-lu');
            } else {
              await deplacerCurseurTuile(refs, st, first, lbl, { mode: modeLu, vite: false, ratioX: 0.22 });
              if (st.animQueue.length < 4 && vueMultiActive && first.isConnected) {
                const qFactor = st.animQueue.length >= 2 ? 0.5 : 1;
                const speedMult = vitesseStudio === 2 ? 0.52 : 1;
                await animerDefilementLecture(refs.code, refs.code, lignes, {
                  speedMult,
                  qFactor,
                  isCancelled: () => !vueMultiActive || ongletActuel !== 'studio' || st.animQueue.length >= 4,
                  onLine: lineEl => {
                    deplacerCurseurTuile(refs, st, lineEl, lbl, { mode: modeLu, vite: true, ratioX: 0.22 });
                  }
                });
              }
            }
          }
        } else {
          await deplacerCurseurTuile(refs, st, refs.direct, lbl, { mode: modeLu, vite, ratioX: 0.35 });
        }
      } else if (e.type === 'cmd') {
        dernierMode = 'cmd';
        majTuileMulti(st, false);
        const target = (refs.termPane && refs.termPane.offsetHeight > 0) ? refs.termBody : refs.foot;
        await deplacerCurseurTuile(refs, st, target, `${t('ui.studio.cursor_cmd')} · ${(e.commande || '').slice(0, 24)}`, { mode: 'cmd', vite, ratioX: 0.25 });
        setCurseurTuileMode(refs, 'cmd', e.ok ? '✓' : '✗', e.ok ? 'ok' : 'ko');
        if (!vite) pulseElement(refs.foot, e.ok ? 'term-ok' : 'term-ko', 660);
      }
    }
  } finally {
    st.animating = false;
    const refs = multiTileEls.get(st.port);
    if (refs && refs.root.isConnected) programmerReposCurseurTuile(refs, st, dernierMode);
  }
}

function ouvrirFichierTuileMulti(st, chemin) {
  if (!st || !chemin) return;
  let info = st.files.get(chemin);
  if (!info) {
    info = {
      chemin, outil: 'read_file',
      avant: null, apres: null, ops: null, lignesHtml: null,
      winDebut: 0, winFin: 0,
      existe: true, erreur: '', raison: '', changeId: 0, plus: 0, moins: 0,
      debut: 0, fin: 0, etat: 'r'
    };
    st.files.set(chemin, info);
    const idx = st.tabOrder.indexOf(chemin);
    if (idx !== -1) st.tabOrder.splice(idx, 1);
    st.tabOrder.unshift(chemin);
    if (st.tabOrder.length > MULTI_FILES_MAX) {
      const drop = st.tabOrder.pop();
      if (drop !== chemin) st.files.delete(drop);
    }
  }
  st.codeRenderToken++;
  st.selectedFile = chemin;
  st.followLive = st.tabOrder[0] === chemin;
  st.dirtyTabs = true;
  st.dirtyCode = true;
  st.dirtyTree = true;
  majTuileMulti(st);
}

function appliquerPanneauxTuileMulti(refs, st) {
  if (!refs || !st) return;
  const setMode = (key, globalOn) => {
    const ov = st.panes[key];
    const pin = ov === true;
    const off = ov === false || (ov === null && !globalOn);
    const auto = ov === null && globalOn;
    refs.root.classList.toggle(`tile-${key}-pin`, pin);
    refs.root.classList.toggle(`tile-${key}-off`, off);
    refs.root.classList.toggle(`tile-${key}-auto`, auto);
    return pin || auto;
  };
  const treeOn = setMode('tree', voirArbre);
  const termOn = setMode('term', voirTerminal);
  const inspOn = setMode('insp', voirFil);
  if (refs.bTree) refs.bTree.setAttribute('aria-pressed', String(treeOn));
  if (refs.bTerm) refs.bTerm.setAttribute('aria-pressed', String(termOn));
  if (refs.bInsp) refs.bInsp.setAttribute('aria-pressed', String(inspOn));
  for (const b of refs.inspTabs) {
    b.setAttribute('aria-selected', String(b.dataset.multiInsp === st.inspTab));
  }
  for (const p of refs.inspPanes) {
    p.hidden = p.dataset.multiInspPane !== st.inspTab;
  }
}

function chargerApercuTuileMulti(refs, st, flash = false) {
  if (!refs || !st || !st.apercuBase || !st.apercuPage) return;
  const url = st.apercuBase + st.apercuPage.split('/').map(encodeURIComponent).join('/');
  refs.apercuNom.textContent = st.apercuPage;
  refs.apercuOpen.href = url;
  refs.apercuOpen.hidden = false;
  refs.inspDotApercu.hidden = false;
  refs.apercuEmpty.hidden = true;
  refs.apercuFrame.hidden = false;
  const bustUrl = url + (url.includes('?') ? '&' : '?') + '_t=' + Date.now();
  st.apercuLoadedUrl = url;
  refs.apercuFrame.src = bustUrl;
  if (flash) pulseElement(refs.apercuFrame, 'maj', 1400);
}

function rendreArbreTuileMulti(refs, st) {
  const list = Array.isArray(st.tree) ? st.tree : [];
  const q = (st.treeFilter || '').trim().toLowerCase();
  const onlyMod = !!st.treeModifiedOnly;
  refs.treeCount.textContent = t('ui.studio.files_count', { count: list.length });
  refs.treeAllBtn.setAttribute('aria-pressed', String(!onlyMod));
  refs.treeModBtn.setAttribute('aria-pressed', String(onlyMod));

  const filtered = list.filter(ch => {
    if (q && !ch.toLowerCase().includes(q)) return false;
    if (onlyMod && !st.files.has(ch)) return false;
    return true;
  });

  if (!filtered.length) {
    refs.treeList.replaceChildren(Object.assign(document.createElement('div'), {
      className: 'multi-tree-empty',
      textContent: list.length ? t('ui.settings.no_match') : t('ui.studio.multi_waiting')
    }));
    return;
  }

  const rootNode = { el: document.createDocumentFragment(), enfants: new Map() };
  const sorted = [...filtered].sort((a, b) => a.localeCompare(b));
  for (const ch of sorted) {
    const parts = ch.split('/');
    let cur = rootNode;
    for (const dir of parts.slice(0, -1)) {
      if (!cur.enfants.has(dir)) {
        const d = document.createElement('details');
        if (q || onlyMod || parts.length <= 2) d.open = true;
        d.append(Object.assign(document.createElement('summary'), { textContent: '📁 ' + dir }));
        cur.el.append(d);
        cur.enfants.set(dir, { el: d, enfants: new Map() });
      }
      cur = cur.enfants.get(dir);
    }
    const name = parts.at(-1);
    const row = Object.assign(document.createElement('div'), { className: 'f cliquable', title: ch });
    const info = st.files.get(ch);
    if (info) row.classList.add('touche-' + info.etat);
    if (st.selectedFile === ch) row.classList.add('courant');
    const ext = name.split('.').pop().toLowerCase();
    const dot = Object.assign(document.createElement('span'), { className: 'f-ext' });
    if (EXT_COULEURS[ext]) dot.style.background = EXT_COULEURS[ext];
    const nomS = Object.assign(document.createElement('span'), { className: 'f-nom', textContent: name });
    const badge = Object.assign(document.createElement('span'), { className: 'f-badge' });
    if (info) badge.textContent = info.etat === 'n' ? '+' : info.etat === 'd' ? 'D' : info.etat === 'r' ? '👁' : 'M';
    row.append(dot, nomS, badge);
    row.addEventListener('click', () => ouvrirFichierTuileMulti(st, ch));
    cur.el.append(row);
  }
  refs.treeList.replaceChildren(rootNode.el);
}

function rendreChangementsTuileMulti(refs, st) {
  const mods = [...st.files.values()].filter(f => f.etat !== 'r');
  refs.inspChgCount.textContent = String(mods.length);
  if (!mods.length) {
    refs.chgList.replaceChildren(Object.assign(document.createElement('div'), {
      className: 'multi-tree-empty',
      textContent: t('ui.studio.changes_empty')
    }));
    return;
  }
  refs.chgList.replaceChildren(...mods.map(info => {
    const row = Object.assign(document.createElement('div'), { className: 'chg-item', title: info.chemin });
    const left = Object.assign(document.createElement('div'), { className: 'chg-item-info' });
    left.append(Object.assign(document.createElement('span'), { className: 'chg-item-nom', textContent: info.chemin }));
    const meta = Object.assign(document.createElement('div'), { className: 'chg-item-meta' });
    const stats = (info.plus || info.moins) ? `<span class="diff-plus">+${info.plus}</span><span class="diff-moins">−${info.moins}</span>` : '';
    meta.innerHTML = `${stats}<span>${echappeHtml(info.outil || 'edit')}</span>`;
    left.append(meta);
    row.append(left);
    if (info.changeId) {
      const b = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.studio.undo_file') });
      b.addEventListener('click', async ev => {
        ev.stopPropagation();
        await avecChargement(b, async () => {
          const r = await api('mcp-annuler', { id: info.changeId, port: st.port }).catch(err => ({ ok: false, message: err.message }));
          toast(r.message, !r.ok);
          sonderMultiMaintenant();
        });
      });
      row.append(b);
    }
    row.addEventListener('click', () => ouvrirFichierTuileMulti(st, info.chemin));
    return row;
  }));
}

function rendreTerminalTuileMulti(refs, st) {
  const enCours = (st.mcp && Array.isArray(st.mcp.enCours)) ? st.mcp.enCours : [];
  const liveCmd = enCours.find(a => categorieOutil(a.outil) === 'cmd');
  refs.termCount.textContent = st.cmds.length ? t('ui.studio.cmd_count', { count: st.cmds.length }) : '';
  const last = st.cmds.at(-1);
  refs.termDot.className = 'term-dot' + (liveCmd ? ' run' : last ? (last.ok ? ' ok' : ' ko') : '');
  const frag = document.createDocumentFragment();
  for (const c of st.cmds) {
    const bloc = Object.assign(document.createElement('div'), { className: 'term-bloc' });
    const ent = Object.assign(document.createElement('div'), { className: 'term-entete' });
    const inv = Object.assign(document.createElement('span'), { className: 'invite' + (c.ok ? '' : ' rate'), textContent: '$ ' + c.commande });
    const hr = Object.assign(document.createElement('span'), { className: 'term-heure', textContent: c.time || '' });
    const bd = Object.assign(document.createElement('span'), { className: 'term-badge ' + (c.ok ? 'ok' : 'ko'), textContent: c.ok ? 'OK' : 'ERR' });
    ent.append(inv, hr, bd);
    bloc.append(ent);
    if (c.sortie) {
      bloc.append(Object.assign(document.createElement('div'), { className: 'term-sortie', textContent: c.sortie }));
    }
    frag.append(bloc);
  }
  if (liveCmd) {
    const bloc = Object.assign(document.createElement('div'), { className: 'term-bloc en-cours' });
    const ent = Object.assign(document.createElement('div'), { className: 'term-entete' });
    ent.append(
      Object.assign(document.createElement('span'), { className: 'invite', textContent: '$ ' + (liveCmd.cible || liveCmd.outil) }),
      Object.assign(document.createElement('span'), { className: 'term-badge run', textContent: t('ui.studio.term_badge_running') })
    );
    bloc.append(ent);
    frag.append(bloc);
  }
  refs.termBody.dataset.vide = t('ui.studio.terminal_empty');
  refs.termBody.replaceChildren(frag);
  refs.termBody.scrollTop = refs.termBody.scrollHeight;
}

function creerTuileMulti(st) {
  const root = document.createElement('article');
  root.className = 'multi-tile';
  root.dataset.port = String(st.port);

  const head = document.createElement('div');
  head.className = 'multi-tile-head';
  head.addEventListener('dblclick', () => focusProjetDepuisMulti(st.port));

  const ident = document.createElement('div');
  ident.className = 'multi-tile-ident';
  const dot = document.createElement('span');
  dot.className = 'multi-tile-dot ok';
  const ico = document.createElement('span');
  ico.className = 'multi-tile-ico';
  ico.setAttribute('aria-hidden', 'true');
  const nom = document.createElement('strong');
  nom.className = 'multi-tile-nom';
  const portEl = document.createElement('span');
  portEl.className = 'multi-tile-port';
  portEl.textContent = ':' + st.port;
  ident.append(dot, ico, nom, portEl);

  const status = document.createElement('span');
  status.className = 'multi-tile-status';

  const paneBtns = document.createElement('div');
  paneBtns.className = 'multi-tile-panes';
  const mkPaneToggle = (key, icon, titleKey, globalGetter) => {
    const b = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'mini-btn mini-ico multi-pane-btn',
      textContent: icon,
      title: t(titleKey)
    });
    b.addEventListener('click', ev => {
      ev.stopPropagation();
      const cur = multiStates.get(st.port);
      const r = multiTileEls.get(st.port);
      if (!cur || !r) return;
      const paneEl = key === 'tree' ? r.treePane : key === 'term' ? r.termPane : r.sidePane;
      const currentlyShown = paneEl && paneEl.offsetWidth > 0 && paneEl.offsetHeight > 0;
      cur.panes[key] = !currentlyShown;
      appliquerPanneauxTuileMulti(r, cur);
      if (key === 'tree' && cur.panes.tree && !cur.treeLoaded) sonderMultiMaintenant();
    });
    return b;
  };
  const bTree = mkPaneToggle('tree', '📁', 'ui.studio.toggle_tree', () => voirArbre);
  const bTerm = mkPaneToggle('term', '⌨', 'ui.studio.toggle_terminal', () => voirTerminal);
  const bInsp = mkPaneToggle('insp', '✦', 'ui.studio.toggle_inspector', () => voirFil);
  paneBtns.append(bTree, bTerm, bInsp);

  const acts = document.createElement('div');
  acts.className = 'multi-tile-acts';
  const bCopy = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'mini-btn mini-ico',
    textContent: '🔗',
    title: t('ui.studio.multi_copy_link')
  });
  bCopy.addEventListener('click', ev => {
    ev.stopPropagation();
    const cur = multiStates.get(st.port);
    const link = cur && cur.mcp && cur.mcp.lien;
    if (!link) { toast(t('ui.session.link_pending'), true); return; }
    copierTexte(link);
    animerCopie(bCopy);
  });
  const bFocus = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'mini-btn principal',
    textContent: '↗ ' + t('ui.studio.multi_focus'),
    title: t('ui.studio.multi_focus_title')
  });
  bFocus.addEventListener('click', ev => {
    ev.stopPropagation();
    focusProjetDepuisMulti(st.port);
  });
  acts.append(paneBtns, bCopy, bFocus);
  head.append(ident, status, acts);

  const accessBox = document.createElement('div');
  accessBox.className = 'multi-tile-access';
  accessBox.hidden = true;

  const direct = document.createElement('div');
  direct.className = 'multi-tile-direct';
  direct.dataset.vide = t('ui.studio.waiting');

  // Solo-parity upper workspace: File Tree | Editor | 3-Tab Inspector
  const body = document.createElement('div');
  body.className = 'multi-tile-body';

  // 1. Per-project File Tree
  const treePane = document.createElement('aside');
  treePane.className = 'multi-tile-tree';
  const treeHead = document.createElement('div');
  treeHead.className = 'multi-tree-head';
  const treeFilter = Object.assign(document.createElement('input'), {
    type: 'search',
    className: 'multi-tree-filter',
    placeholder: t('ui.studio.filter_files'),
    autocomplete: 'off'
  });
  treeFilter.addEventListener('input', () => {
    const cur = multiStates.get(st.port);
    const r = multiTileEls.get(st.port);
    if (!cur || !r) return;
    cur.treeFilter = treeFilter.value || '';
    rendreArbreTuileMulti(r, cur);
  });
  const treeMeta = document.createElement('div');
  treeMeta.className = 'multi-tree-meta';
  const treeCount = Object.assign(document.createElement('span'), { className: 'compte-pill' });
  const treeSeg = Object.assign(document.createElement('div'), { className: 'seg-group' });
  const treeAllBtn = Object.assign(document.createElement('button'), {
    type: 'button', className: 'mini-btn seg-btn', textContent: t('ui.studio.tree_all')
  });
  const treeModBtn = Object.assign(document.createElement('button'), {
    type: 'button', className: 'mini-btn seg-btn', textContent: t('ui.studio.only_touched')
  });
  treeAllBtn.addEventListener('click', () => {
    const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
    if (!cur || !r) return;
    cur.treeModifiedOnly = false;
    rendreArbreTuileMulti(r, cur);
  });
  treeModBtn.addEventListener('click', () => {
    const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
    if (!cur || !r) return;
    cur.treeModifiedOnly = true;
    rendreArbreTuileMulti(r, cur);
  });
  treeSeg.append(treeAllBtn, treeModBtn);
  treeMeta.append(treeCount, treeSeg);
  treeHead.append(treeFilter, treeMeta);
  const treeList = document.createElement('div');
  treeList.className = 'multi-tree-list arbre';
  treePane.append(treeHead, treeList);

  // 2. Per-project Editor (tabs + compact toolbar + code/diff)
  const mainPane = document.createElement('div');
  mainPane.className = 'multi-tile-main';
  const tabs = document.createElement('div');
  tabs.className = 'multi-tile-tabs';
  tabs.setAttribute('role', 'tablist');

  const edBar = document.createElement('div');
  edBar.className = 'multi-ed-bar';
  const edTitleWrap = document.createElement('div');
  edTitleWrap.className = 'multi-ed-title-wrap';
  const edTitle = Object.assign(document.createElement('span'), {
    className: 'multi-ed-title',
    textContent: t('ui.studio.editor_idle')
  });
  const edStats = Object.assign(document.createElement('span'), { className: 'diff-stats', hidden: true });
  edTitleWrap.append(edTitle, edStats);

  const edTools = document.createElement('div');
  edTools.className = 'mini-actions multi-ed-tools';
  const modeSeg = Object.assign(document.createElement('div'), { className: 'seg-group' });
  const bDiff = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn seg-btn', textContent: t('ui.studio.view_diff') });
  const bCode = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn seg-btn', textContent: t('ui.studio.view_code') });
  bDiff.addEventListener('click', () => {
    const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
    if (!cur || !r) return;
    cur.editorMode = 'diff';
    rendreCodeTuileMulti(r, cur);
  });
  bCode.addEventListener('click', () => {
    const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
    if (!cur || !r) return;
    cur.editorMode = 'code';
    rendreCodeTuileMulti(r, cur);
  });
  modeSeg.append(bDiff, bCode);

  const bUndo = Object.assign(document.createElement('button'), {
    type: 'button', className: 'mini-btn', hidden: true, textContent: t('ui.studio.undo_file'), title: t('ui.studio.undo_file_title')
  });
  bUndo.addEventListener('click', async () => {
    const cur = multiStates.get(st.port);
    const info = cur && cur.selectedFile ? cur.files.get(cur.selectedFile) : null;
    if (!info || !info.changeId) return;
    await avecChargement(bUndo, async () => {
      const r = await api('mcp-annuler', { id: info.changeId, port: st.port }).catch(err => ({ ok: false, message: err.message }));
      toast(r.message, !r.ok);
      sonderMultiMaintenant();
    });
  });
  const bCopyCode = Object.assign(document.createElement('button'), {
    type: 'button', className: 'mini-btn', disabled: true, textContent: t('ui.studio.copy_code')
  });
  bCopyCode.addEventListener('click', async () => {
    const cur = multiStates.get(st.port);
    const info = cur && cur.selectedFile ? cur.files.get(cur.selectedFile) : null;
    if (!info) return;
    let txt = info.apres ?? info.avant ?? null;
    if (txt === null && info.existe) {
      const r = await api(`scene-file?path=${encodeURIComponent(info.chemin)}&raw=1&port=${encodeURIComponent(st.port)}`).catch(() => null);
      if (r && r.ok && typeof r.texte === 'string') txt = r.texte;
    }
    if (txt !== null) copierTexte(txt);
  });
  const bFollow = Object.assign(document.createElement('button'), {
    type: 'button', className: 'mini-btn btn-suivre', textContent: t('ui.studio.follow_live'), title: t('ui.studio.follow_live_title')
  });
  bFollow.addEventListener('click', () => {
    const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
    if (!cur || !r) return;
    cur.followLive = !cur.followLive;
    if (cur.followLive && cur.tabOrder.length && cur.selectedFile !== cur.tabOrder[0]) {
      cur.selectedFile = cur.tabOrder[0];
      cur.dirtyTabs = true;
      cur.dirtyCode = true;
      majTuileMulti(cur);
    } else {
      bFollow.setAttribute('aria-pressed', String(cur.followLive));
      bFollow.textContent = cur.followLive ? t('ui.studio.follow_live') : t('ui.studio.paused_live');
    }
  });
  edTools.append(modeSeg, bUndo, bCopyCode, bFollow);
  edBar.append(edTitleWrap, edTools);

  const code = document.createElement('div');
  code.className = 'multi-tile-code';
  const codePin = document.createElement('div');
  codePin.className = 'multi-code-pin';
  codePin.hidden = true;
  mainPane.append(tabs, edBar, code);

  // 3. Per-project 3-Tab Inspector (Preview / Activity / Changes)
  const sidePane = document.createElement('aside');
  sidePane.className = 'multi-tile-side';
  const inspTabsWrap = document.createElement('div');
  inspTabsWrap.className = 'insp-onglets multi-insp-tabs';
  inspTabsWrap.setAttribute('role', 'tablist');

  const mkInspTab = (key, labelKey, extraEl) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'insp-tab' });
    b.setAttribute('role', 'tab');
    b.dataset.multiInsp = key;
    const lbl = Object.assign(document.createElement('span'), { textContent: t(labelKey) });
    b.append(lbl);
    if (extraEl) b.append(extraEl);
    b.addEventListener('click', () => {
      const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
      if (!cur || !r) return;
      cur.inspTab = key;
      appliquerPanneauxTuileMulti(r, cur);
      if (key === 'apercu' && cur.apercuBase && cur.apercuPage && !r.apercuFrame.src) {
        chargerApercuTuileMulti(r, cur, false);
      }
    });
    return b;
  };
  const inspDotApercu = Object.assign(document.createElement('span'), { className: 'insp-dot', hidden: true });
  const inspActCount = Object.assign(document.createElement('span'), { className: 'compte-pill', textContent: '0' });
  const inspChgCount = Object.assign(document.createElement('span'), { className: 'compte-pill', textContent: '0' });
  const tabApercu = mkInspTab('apercu', 'ui.studio.tab_preview', inspDotApercu);
  const tabActivite = mkInspTab('activite', 'ui.studio.tab_activity', inspActCount);
  const tabChg = mkInspTab('changements', 'ui.studio.tab_changes', inspChgCount);
  inspTabsWrap.append(tabApercu, tabActivite, tabChg);

  // Inspector pane: Preview
  const paneApercu = document.createElement('div');
  paneApercu.className = 'insp-panneau multi-insp-pane';
  paneApercu.dataset.multiInspPane = 'apercu';
  const apercuBar = document.createElement('div');
  apercuBar.className = 'apercu-barre';
  const apercuNom = Object.assign(document.createElement('span'), { className: 'apercu-nom doux', textContent: t('ui.studio.preview') });
  const apercuActs = Object.assign(document.createElement('div'), { className: 'mini-actions' });
  const apercuReload = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn mini-ico', textContent: '↻', title: t('ui.studio.reload_preview') });
  apercuReload.addEventListener('click', () => {
    const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
    if (cur && r && cur.apercuBase && cur.apercuPage) chargerApercuTuileMulti(r, cur, true);
  });
  const apercuOpen = Object.assign(document.createElement('a'), { className: 'mini-btn mini-ico', target: '_blank', rel: 'noopener', hidden: true, textContent: '↗', title: t('ui.studio.open_preview') });
  apercuActs.append(apercuReload, apercuOpen);
  apercuBar.append(apercuNom, apercuActs);
  const apercuCorps = document.createElement('div');
  apercuCorps.className = 'apercu-corps';
  const apercuEmpty = Object.assign(document.createElement('p'), { className: 'doux apercu-vide', textContent: t('ui.studio.preview_empty') });
  const apercuFrame = Object.assign(document.createElement('iframe'), { className: 'apercu-frame', hidden: true, title: t('ui.studio.preview_title') });
  apercuFrame.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin');
  apercuCorps.append(apercuEmpty, apercuFrame);
  paneApercu.append(apercuBar, apercuCorps);

  // Inspector pane: Activity
  const paneActivite = document.createElement('div');
  paneActivite.className = 'insp-panneau multi-insp-pane';
  paneActivite.dataset.multiInspPane = 'activite';
  const sideFeed = document.createElement('div');
  sideFeed.className = 'multi-side-feed';
  paneActivite.append(sideFeed);

  // Inspector pane: Changes
  const paneChg = document.createElement('div');
  paneChg.className = 'insp-panneau multi-insp-pane';
  paneChg.dataset.multiInspPane = 'changements';
  const chgList = document.createElement('div');
  chgList.className = 'chg-liste multi-chg-list';
  paneChg.append(chgList);

  sidePane.append(inspTabsWrap, paneApercu, paneActivite, paneChg);
  body.append(treePane, mainPane, sidePane);

  // 4. Per-project bottom Terminal pane
  const termPane = document.createElement('div');
  termPane.className = 'multi-tile-term';
  const termHead = document.createElement('div');
  termHead.className = 'multi-term-head';
  const termTitleWrap = Object.assign(document.createElement('div'), { className: 'term-titre-wrap' });
  const termDot = Object.assign(document.createElement('span'), { className: 'term-dot' });
  const termTitle = Object.assign(document.createElement('span'), { textContent: t('ui.studio.terminal_title') });
  const termCount = Object.assign(document.createElement('span'), { className: 'compte-pill' });
  termTitleWrap.append(termDot, termTitle, termCount);
  const termActs = Object.assign(document.createElement('div'), { className: 'mini-actions' });
  const bCopyTerm = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.studio.copy_terminal') });
  bCopyTerm.addEventListener('click', () => {
    const txt = termBody.innerText.trim();
    if (txt) copierTexte(txt);
  });
  const bClearTerm = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.studio.clear_terminal') });
  bClearTerm.addEventListener('click', () => {
    const cur = multiStates.get(st.port), r = multiTileEls.get(st.port);
    if (!cur || !r) return;
    cur.cmds.length = 0;
    cur.lastCmd = null;
    cur.dirtyTerm = true;
    rendreTerminalTuileMulti(r, cur);
  });
  termActs.append(bCopyTerm, bClearTerm);
  termHead.append(termTitleWrap, termActs);
  const termBody = document.createElement('div');
  termBody.className = 'terminal multi-term-body';
  termBody.dataset.vide = t('ui.studio.terminal_empty');
  termPane.append(termHead, termBody);

  const foot = document.createElement('div');
  foot.className = 'multi-tile-foot';
  const cmdWrap = document.createElement('div');
  cmdWrap.className = 'multi-tile-cmd';
  const stats = document.createElement('span');
  stats.className = 'multi-tile-stats';
  foot.append(cmdWrap, stats);

  const cursor = document.createElement('div');
  cursor.className = 'agent-curseur multi-tile-curseur sortie';
  cursor.dataset.mode = 'nav';
  cursor.setAttribute('aria-hidden', 'true');
  cursor.innerHTML = CURSEUR_SVG_HTML;

  const ondes = document.createElement('div');
  ondes.className = 'multi-tile-ondes';
  ondes.setAttribute('aria-hidden', 'true');

  root.append(head, accessBox, direct, body, termPane, foot, ondes, cursor);
  const refs = {
    root, dot, ico, nom, status, bTree, bTerm, bInsp, bCopy, bFocus,
    accessBox, direct,
    treePane, treeFilter, treeCount, treeAllBtn, treeModBtn, treeList,
    tabs, edTitle, edStats, bDiff, bCode, bUndo, bCopyCode, bFollow, code, codePin,
    sidePane, inspTabs: [tabApercu, tabActivite, tabChg], inspPanes: [paneApercu, paneActivite, paneChg],
    inspDotApercu, inspActCount, inspChgCount,
    apercuNom, apercuOpen, apercuEmpty, apercuFrame,
    sideFeed, chgList,
    termPane, termDot, termCount, termBody,
    foot, cmdWrap, stats, cursor, ondes,
    directSig: '', footSig: ''
  };
  appliquerPanneauxTuileMulti(refs, st);
  multiTileEls.set(st.port, refs);
  return refs;
}

function majPinTuileMulti(refs, st) {
  const pin = refs.codePin;
  if (!pin) return;
  if (voirCurseur && ANIME && refs.cursor && refs.cursor.classList.contains('pret') && !refs.cursor.classList.contains('sortie')) {
    pin.hidden = true;
    return;
  }
  const enCours = (st.mcp && Array.isArray(st.mcp.enCours)) ? st.mcp.enCours : [];
  const info = st.selectedFile ? st.files.get(st.selectedFile) : null;
  let mode = '', label = '';
  if (enCours.length > 0) {
    const a = enCours[0];
    const m = modeCurseurPourOutil(a.outil);
    mode = (m === 'edit' || m === 'read' || m === 'search' || m === 'cmd') ? m : 'read';
    const cible = a.cible ? (String(a.cible).split(/[\\/]/).pop() || a.cible) : a.outil;
    label = `${CURSEUR_MODE_ICOS[mode] || '✦'} ${cible}`;
  } else if (info && st.lastEventTs && (Date.now() - st.lastEventTs < 8000)) {
    if (info.etat === 'r') {
      mode = 'read';
      const plage = info.debut ? `:${info.debut}${info.fin ? '-' + info.fin : '+'}` : '';
      label = `📖 ${info.chemin.split('/').pop()}${plage}`;
    } else {
      mode = 'edit';
      const diffTxt = (info.plus || info.moins) ? ` +${info.plus}/-${info.moins}` : '';
      label = `✏️ ${info.chemin.split('/').pop()}${diffTxt}`;
    }
  }
  if (!label) {
    pin.hidden = true;
    return;
  }
  pin.hidden = false;
  pin.className = `multi-code-pin mode-${mode}`;
  pin.textContent = label;
}

function rendreCodeTuileMulti(refs, st) {
  const code = refs.code;
  const info = st.selectedFile ? st.files.get(st.selectedFile) : null;
  if (refs.bDiff) refs.bDiff.setAttribute('aria-pressed', String(st.editorMode !== 'code'));
  if (refs.bCode) refs.bCode.setAttribute('aria-pressed', String(st.editorMode === 'code'));
  if (refs.bFollow) {
    refs.bFollow.setAttribute('aria-pressed', String(st.followLive));
    refs.bFollow.textContent = st.followLive ? t('ui.studio.follow_live') : t('ui.studio.paused_live');
  }
  if (!info) {
    if (refs.edTitle) { refs.edTitle.textContent = t('ui.studio.editor_idle'); refs.edTitle.title = ''; }
    if (refs.edStats) refs.edStats.hidden = true;
    if (refs.bUndo) refs.bUndo.hidden = true;
    if (refs.bCopyCode) refs.bCopyCode.disabled = true;
    code.replaceChildren(refs.codePin, Object.assign(document.createElement('div'), {
      className: 'multi-code-vide',
      textContent: t('ui.studio.multi_waiting')
    }));
    majPinTuileMulti(refs, st);
    return;
  }
  if (refs.edTitle) { refs.edTitle.textContent = info.chemin; refs.edTitle.title = info.chemin; }
  if (refs.edStats) {
    if (info.plus || info.moins) {
      refs.edStats.hidden = false;
      refs.edStats.innerHTML = `<span class="diff-plus">+${info.plus}</span><span class="diff-moins">−${info.moins}</span>`;
    } else {
      refs.edStats.hidden = true;
    }
  }
  if (refs.bUndo) refs.bUndo.hidden = !info.changeId;
  if (refs.bCopyCode) refs.bCopyCode.disabled = info.avant === null && info.apres === null && !info.ops && !info.lignesHtml && (!info.existe || !!info.raison);

  const ext = (info.chemin.split('.').pop() || '').toLowerCase();
  const frag = document.createDocumentFragment();
  let scrollTarget = null;
  const wantDiff = st.editorMode !== 'code';

  if (wantDiff && Array.isArray(info.ops) && info.ops.length) {
    let startIdx = 0;
    if (info.ops.length > MULTI_LINES_MAX) {
      const firstChg = info.ops.findIndex(o => o.type === '+' || o.type === '-');
      startIdx = firstChg >= 0 ? Math.max(0, firstChg - 15) : 0;
    }
    const slice = info.ops.slice(startIdx, startIdx + MULTI_LINES_MAX);
    for (const o of slice) {
      const d = document.createElement('div');
      if (o.type === 'saut') {
        d.className = 'l saut';
        d.textContent = '...';
      } else {
        d.className = 'l' + (o.type === '+' ? ' plus' : o.type === '-' ? ' moins' : '');
        d.dataset.n = o.n || '';
        d.innerHTML = o.h !== undefined ? o.h : surligner(o.ligne ?? o.t ?? o.x ?? '', ext);
        if (!scrollTarget && (o.type === '+' || o.type === '-')) scrollTarget = d;
      }
      frag.append(d);
    }
  } else if (!wantDiff && Array.isArray(info.ops) && info.ops.length && !info.lignesHtml && info.apres === null) {
    const cleanOps = info.ops.filter(o => o.type !== '-' && o.type !== 'saut').slice(0, MULTI_LINES_MAX);
    for (const o of cleanOps) {
      const d = document.createElement('div');
      d.className = 'l';
      d.dataset.n = o.n || '';
      d.innerHTML = o.h !== undefined ? o.h : surligner(o.ligne ?? o.t ?? o.x ?? '', ext);
      frag.append(d);
    }
  } else if (Array.isArray(info.lignesHtml) && info.lignesHtml.length) {
    const baseNum = info.winDebut || 1;
    const debut = Number(info.debut) || 0;
    const fin = Number(info.fin) || (debut ? debut + 25 : 0);
    const relDebut = debut >= baseNum ? (debut - baseNum) : 0;
    const startIdx = relDebut > 10 ? Math.max(0, relDebut - 8) : 0;
    const endIdx = Math.min(info.lignesHtml.length, startIdx + MULTI_LINES_MAX);
    for (let i = startIdx; i < endIdx; i++) {
      const num = baseNum + i;
      const d = document.createElement('div');
      const estLue = debut > 0 && num >= debut && num <= fin;
      d.className = 'l' + (estLue ? ' ligne-lue' : '');
      d.dataset.n = num;
      d.innerHTML = info.lignesHtml[i];
      if (estLue && !scrollTarget) scrollTarget = d;
      frag.append(d);
    }
  } else {
    const txt = info.existe ? (info.apres ?? '') : (info.avant ?? '');
    if (!txt) {
      if (info.existe && !info.raison && !info.erreur && !info._multiFetching) {
        info._multiFetching = true;
        const targetOffset = (Number(info.debut) || 0) > 0 ? Math.max(1, Number(info.debut) - 20) : 1;
        code.replaceChildren(refs.codePin, Object.assign(document.createElement('div'), {
          className: 'multi-code-vide',
          textContent: t('ui.studio.loading_chunk')
        }));
        majPinTuileMulti(refs, st);
        chargerFenetreFichier(info, targetOffset, MULTI_LINES_MAX, st.port).then(fetched => {
          info._multiFetching = false;
          if (fetched && fetched.ok && Array.isArray(fetched.lignesHtml)) {
            info.lignesHtml = fetched.lignesHtml;
            info.winDebut = fetched.debut || 1;
            info.winFin = fetched.fin || (info.winDebut + info.lignesHtml.length - 1);
          } else if (!info.raison && !info.erreur) {
            info.raison = 'unknown';
          }
          if (st.selectedFile === info.chemin) rendreCodeTuileMulti(refs, st);
        });
        return;
      }
      code.replaceChildren(refs.codePin, Object.assign(document.createElement('div'), {
        className: 'multi-code-vide',
        textContent: raisonTexteStudio(info)
      }));
      majPinTuileMulti(refs, st);
      return;
    }
    const lines = txt.split('\n');
    const maxL = Math.min(lines.length, MULTI_LINES_MAX);
    for (let i = 0; i < maxL; i++) {
      const d = document.createElement('div');
      d.className = 'l';
      d.dataset.n = i + 1;
      d.innerHTML = surligner(lines[i], ext);
      frag.append(d);
    }
  }
  if (scrollTarget) scrollTarget.classList.add('multi-line-active');
  code.replaceChildren(refs.codePin, frag);
  majPinTuileMulti(refs, st);
  if (scrollTarget) {
    code.scrollTop = Math.max(0, scrollTarget.offsetTop - code.clientHeight * 0.25);
  }
}

function majTuileMulti(st, forceAll = false) {
  let refs = multiTileEls.get(st.port);
  if (!refs) refs = creerTuileMulti(st);
  const m = st.mcp;
  const enCours = (m && Array.isArray(m.enCours)) ? m.enCours : [];
  const derniers = (m && Array.isArray(m.derniers)) ? m.derniers : [];
  const isActif = enCours.length > 0;
  const isErr = !!(m && m.tunnelErreur);
  const isFlash = st.lastEventTs && (Date.now() - st.lastEventTs < 1200);

  refs.root.classList.toggle('actif', isActif);
  refs.root.classList.toggle('selectionne', st.port === instancePort);
  refs.root.classList.toggle('flash', !isActif && isFlash);
  refs.ico.textContent = st.sandbox ? '🛡' : '📁';
  refs.nom.textContent = nomDossier(st.dossier);
  refs.nom.title = st.dossier;
  refs.bCopy.title = t('ui.studio.multi_copy_link');
  refs.bCopy.disabled = !(m && m.lien);
  refs.bFocus.textContent = '↗ ' + t('ui.studio.multi_focus');
  refs.bFocus.title = t('ui.studio.multi_focus_title');

  refs.dot.className = 'multi-tile-dot ' + (isActif ? 'actif' : isErr ? 'err' : 'ok');
  let statusTxt = t('ui.studio.status_idle');
  let statusCls = 'multi-tile-status';
  if (isActif) {
    const cat = categorieOutil(enCours[0].outil);
    const key = cat === 'read' ? 'ui.studio.status_reading'
      : cat === 'write' ? 'ui.studio.status_editing'
      : cat === 'cmd' ? 'ui.studio.status_running'
      : 'ui.studio.status_working';
    statusTxt = enCours.length >= 2 ? t('ui.studio.status_multi', { count: enCours.length }) : t(key);
    statusCls += ' actif';
  } else if (isErr) {
    statusTxt = t('ui.bar.tunnel_error');
    statusCls += ' err';
  }
  refs.status.className = statusCls;
  refs.status.textContent = statusTxt;

  // Pending access requests inline
  if (st.dirtyAccess || forceAll) {
    st.dirtyAccess = false;
    if (!st.accessRequests.length) {
      refs.accessBox.hidden = true;
      refs.accessBox.replaceChildren();
    } else {
      refs.accessBox.hidden = false;
      refs.accessBox.replaceChildren(...st.accessRequests.map(r => {
        const row = document.createElement('div');
        row.className = 'multi-access-row';
        const info = document.createElement('span');
        const strong = Object.assign(document.createElement('strong'), { textContent: `[${r.kind}] ${r.target}` });
        const reason = Object.assign(document.createElement('span'), { className: 'doux', textContent: r.reason ? ' — ' + r.reason : '' });
        info.append(strong, reason);
        const btns = document.createElement('div');
        btns.className = 'multi-access-btns';
        const mk = (lbl, decision, cls) => {
          const b = Object.assign(document.createElement('button'), { type: 'button', className: cls, textContent: lbl });
          b.addEventListener('click', async () => {
            b.disabled = true;
            await api('access-decide', { id: r.id, decision, port: st.port }).catch(() => {});
            st.dirtyAccess = true;
            sonderMultiMaintenant();
          });
          return b;
        };
        btns.append(
          mk(t('ui.access.allow_session'), 'session', 'mini-btn principal'),
          mk(t('ui.access.allow_always'), 'always', 'mini-btn'),
          mk(t('ui.access.deny'), 'deny', 'mini-btn danger'),
        );
        row.append(info, btns);
        return row;
      }));
    }
  }

  // Live tool strip
  refs.direct.dataset.vide = t('ui.studio.waiting');
  const pillsData = [
    ...enCours.map(a => ({ cls: 'actif', a })),
    ...derniers.slice(0, 6).map(a => ({ cls: a.ok ? 'fait' : 'rate', a }))
  ];
  const dSig = pillsData.map(x => `${x.cls}:${x.a.id ?? ''}:${x.a.outil}:${x.a.cible || ''}:${x.a.ms ?? ''}`).join('|');
  if (refs.directSig !== dSig || isActif) {
    refs.directSig = dSig;
    refs.direct.replaceChildren(...pillsData.map(({ cls, a }) => {
      const cat = categorieOutil(a.outil);
      const el = document.createElement('span');
      el.className = `multi-pill ${cls} op-${cat}`;
      el.title = `${a.outil}${a.cible ? ' — ' + a.cible : ''}`;
      const icoEl = document.createElement('span');
      icoEl.textContent = ICONES[a.outil] || '🤖';
      const bEl = Object.assign(document.createElement('b'), { textContent: a.outil });
      el.append(icoEl, bEl);
      if (a.cible) {
        const nomCible = String(a.cible).split(/[\\/]/).pop() || a.cible;
        el.append(Object.assign(document.createElement('small'), { textContent: nomCible }));
      }
      if (cls === 'actif') {
        const key = `${st.port}:${cleAppelActif(a)}`;
        const t0 = debutAppelMs(a, key);
        el.append(Object.assign(document.createElement('span'), { className: 'multi-ms', textContent: formaterChronoActif(t0) }));
      } else if (typeof a.ms === 'number') {
        el.append(Object.assign(document.createElement('span'), { className: 'multi-ms', textContent: `${cls === 'rate' ? '✗' : '✓'} ${formaterMs(a.ms)}` }));
      }
      const chCible = String(a.cible || '').replace(/:\d+(?:-\d+|\+)?$/, '').replace(/\s+\(\d+\s+(?:ln|edits)\)$/, '');
      if (chCible && st.files.has(chCible)) {
        el.classList.add('cliquable');
        el.addEventListener('click', () => {
          st.codeRenderToken++;
          st.selectedFile = chCible;
          st.followLive = st.tabOrder[0] === chCible;
          st.dirtyTabs = true;
          st.dirtyCode = true;
          majTuileMulti(st);
        });
      }
      return el;
    }));
  }

  // File tree (left pane)
  if (st.dirtyTree || forceAll) {
    st.dirtyTree = false;
    rendreArbreTuileMulti(refs, st);
  }

  // 3-tab Inspector (Preview / Activity / Changes)
  if (st.apercuDirty || (forceAll && st.apercuBase && st.apercuPage && !st.apercuLoadedUrl)) {
    st.apercuDirty = false;
    chargerApercuTuileMulti(refs, st, !!st.apercuLoadedUrl);
  }
  if (st.dirtyFeed || forceAll) {
    st.dirtyFeed = false;
    if (refs.inspActCount) refs.inspActCount.textContent = String(st.feed.length);
    refs.sideFeed.replaceChildren(...st.feed.map(item => {
      const row = document.createElement('div');
      row.className = 'multi-side-item' + (item.chemin && st.files.has(item.chemin) ? ' cliquable' : '');
      row.title = item.chemin || item.txt;
      const icoS = document.createElement('span');
      icoS.textContent = item.ico;
      const txtS = Object.assign(document.createElement('span'), { className: 'multi-side-txt', textContent: item.txt });
      const metaS = Object.assign(document.createElement('span'), { className: 'multi-side-meta', textContent: item.meta });
      row.append(icoS, txtS, metaS);
      if (item.chemin && st.files.has(item.chemin)) {
        row.addEventListener('click', () => ouvrirFichierTuileMulti(st, item.chemin));
      }
      return row;
    }));
    rendreChangementsTuileMulti(refs, st);
  }

  // Bottom Terminal pane
  const hasLiveCmd = enCours.some(a => categorieOutil(a.outil) === 'cmd');
  if (st.dirtyTerm || forceAll || hasLiveCmd) {
    st.dirtyTerm = false;
    rendreTerminalTuileMulti(refs, st);
  }
  appliquerPanneauxTuileMulti(refs, st);

  // File tabs
  if (st.dirtyTabs || forceAll) {
    st.dirtyTabs = false;
    refs.tabs.replaceChildren(...st.tabOrder.slice(0, 8).map(ch => {
      const info = st.files.get(ch);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'multi-tab';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(st.selectedFile === ch));
      b.title = ch;
      const dotF = Object.assign(document.createElement('span'), { className: 'ed-tab-dot' + (!info.existe ? ' del' : info.etat === 'r' ? ' lu' : '') });
      const nomF = Object.assign(document.createElement('span'), { textContent: ch.split('/').pop() });
      b.append(dotF, nomF);
      if (info && (info.plus || info.moins)) {
        b.append(Object.assign(document.createElement('span'), { className: 'multi-tab-diff', textContent: `+${info.plus}/-${info.moins}` }));
      }
      b.addEventListener('click', () => {
        st.codeRenderToken++;
        st.selectedFile = ch;
        st.followLive = st.tabOrder[0] === ch;
        st.dirtyTabs = true;
        st.dirtyCode = true;
        majTuileMulti(st);
      });
      return b;
    }));
  }

  // Code / diff preview (skip clobbering while tile is mid-typing animation)
  if ((st.dirtyCode || forceAll) && !st.animating) {
    st.dirtyCode = false;
    rendreCodeTuileMulti(refs, st);
  } else if (!st.animating) {
    majPinTuileMulti(refs, st);
  }

  // Live in-flight cursor tracking inside tile when an agent tool call or access request is active
  if (!st.animating && vueMultiActive && ongletActuel === 'studio' && voirCurseur && ANIME) {
    if (st.accessRequests.length > 0 && !refs.accessBox.hidden) {
      const r0 = st.accessRequests[0];
      deplacerCurseurTuile(refs, st, refs.accessBox, `[${r0.kind}] ${r0.target}`, { mode: 'access', vite: true, ratioX: 0.25 });
    } else if (enCours.length > 0) {
      const a = enCours[0];
      const mode = modeCurseurPourOutil(a.outil);
      const nomCible = a.cible ? (String(a.cible).split(/[\\/]/).pop() || a.cible) : '';
      const lbl = nomCible ? `${a.outil} · ${nomCible}` : a.outil;
      let cibleEl = refs.direct.querySelector('.multi-pill.actif') || refs.direct;
      if (mode === 'edit') cibleEl = refs.code.querySelector('.multi-line-active') || refs.code;
      else if (mode === 'cmd') cibleEl = (refs.termPane && refs.termPane.offsetHeight > 0) ? refs.termBody : refs.foot;
      else if (mode === 'read') cibleEl = refs.code.querySelector('.ligne-lue, .multi-line-active') || refs.code;
      deplacerCurseurTuile(refs, st, cibleEl, lbl, { mode, vite: true, ratioX: 0.28 });
    }
  }

  // Footer: latest command + stats
  const liveCmd = enCours.find(a => categorieOutil(a.outil) === 'cmd');
  const cmdInfo = liveCmd
    ? { commande: liveCmd.cible || liveCmd.outil, running: true, ok: true, sortie: '' }
    : st.lastCmd;
  const callsCount = (m && typeof m.appels === 'number') ? m.appels : 0;
  const fSig = `${cmdInfo ? cmdInfo.commande + ':' + cmdInfo.running + ':' + cmdInfo.ok : ''}|${st.editedCount}|${st.cmdCount}|${callsCount}|${langue}`;
  if (refs.footSig !== fSig || forceAll) {
    refs.footSig = fSig;
    refs.cmdWrap.replaceChildren();
    if (cmdInfo) {
      const badge = Object.assign(document.createElement('span'), {
        className: 'term-badge ' + (cmdInfo.running ? 'run' : (cmdInfo.ok ? 'ok' : 'ko')),
        textContent: cmdInfo.running ? t('ui.studio.term_badge_running') : (cmdInfo.ok ? 'OK' : 'ERR')
      });
      const txt = Object.assign(document.createElement('span'), {
        className: 'multi-tile-cmd-txt',
        textContent: '$ ' + cmdInfo.commande,
        title: cmdInfo.sortie ? `$ ${cmdInfo.commande}\n${cmdInfo.sortie.slice(0, 240)}` : '$ ' + cmdInfo.commande
      });
      refs.cmdWrap.append(badge, txt);
    }
    refs.stats.textContent = t('ui.studio.multi_stats', {
      edited: st.editedCount,
      cmds: st.cmdCount,
      calls: callsCount
    });
  }
}

const MULTI_ACTIVE_IDLE_MS = 60000;
function rendreGrilleMulti(forceAll = false) {
  const grid = $('#studio-multi-grid');
  if (!grid || !vueMultiActive) return;

  const visibles = instancesConnues.filter(inst => {
    if (!vueMultiActifsSeulement) return true;
    const st = multiStates.get(inst.port);
    if (!st) return false;
    const enCours = (st.mcp && Array.isArray(st.mcp.enCours)) ? st.mcp.enCours.length : 0;
    const recent = st.lastEventTs && (Date.now() - st.lastEventTs < MULTI_ACTIVE_IDLE_MS);
    return enCours > 0 || recent || st.accessRequests.length > 0;
  });

  if (!visibles.length) {
    grid.replaceChildren(Object.assign(document.createElement('div'), {
      className: 'studio-multi-vide',
      textContent: t('ui.studio.multi_no_active')
    }));
    return;
  }

  // Keep existing tile DOM nodes in order without detaching them unnecessarily
  const emptyEl = grid.querySelector('.studio-multi-vide');
  if (emptyEl) emptyEl.remove();

  const desiredNodes = visibles.map(inst => {
    const st = obtenirEtatMulti(inst);
    majTuileMulti(st, forceAll);
    return multiTileEls.get(inst.port).root;
  });
  const desiredSet = new Set(desiredNodes);
  for (const child of [...grid.children]) {
    if (!desiredSet.has(child)) child.remove();
  }
  desiredNodes.forEach((node, idx) => {
    if (grid.children[idx] !== node) grid.insertBefore(node, grid.children[idx] || null);
  });
  appliquerGeometrieMulti();
}

async function sonderMultiMaintenant() {
  if (multiSondeEnCours || document.hidden || instancesConnues.length < 2) return false;
  multiSondeEnCours = true;
  let anyActive = false;
  try {
    if (vueMultiActive) {
      await Promise.allSettled(instancesConnues.map(async inst => {
        const st = obtenirEtatMulti(inst);
        const [mcpRes, sceneRes] = await Promise.allSettled([
          api(`mcp?port=${inst.port}`),
          api(`scene?port=${inst.port}&depuis=${st.seq}&pre=1&arbre=${st.treeLoaded ? 0 : 1}`)
        ]);
        if (mcpRes.status === 'fulfilled' && mcpRes.value) {
          st.mcp = mcpRes.value;
          if (Array.isArray(st.mcp.enCours) && st.mcp.enCours.length > 0) {
            st.lastEventTs = Date.now();
            anyActive = true;
          }
        }
        if (sceneRes.status === 'fulfilled' && sceneRes.value) {
          if (ingererSceneMulti(st, sceneRes.value)) anyActive = true;
        }
      }));
      rendreGrilleMulti(false);
      majStatutGlobalMulti();
    } else if (ongletActuel === 'studio') {
      // Solo mode with 2+ instances: lightweight check on background instances for the alert dot
      const others = instancesConnues.filter(i => i.port !== instancePort);
      const activeNames = [];
      await Promise.allSettled(others.map(async inst => {
        const m = await api(`mcp?port=${inst.port}`);
        if (m && Array.isArray(m.enCours) && m.enCours.length > 0) {
          activeNames.push(nomDossier(inst.dossier));
        }
      }));
      const dot = $('#studio-multi-dot');
      const btn = $('#studio-vue-multi');
      if (dot) dot.hidden = activeNames.length === 0;
      if (btn) btn.title = activeNames.length ? t('ui.studio.multi_other_active', { projects: activeNames.join(', ') }) : '';
    }
  } finally {
    multiSondeEnCours = false;
  }
  return anyActive;
}

// ---- Running rebound-mcp ----
const li = (txt, cls) => Object.assign(document.createElement('li'), { textContent: txt, className: cls || '' });
function afficherMcp(m) {
  dernierMcp = m;
  document.body.dataset.mcp = m.enMarche ? 'oui' : 'non';
  majLibelleEtat();

  // Smart initial tab only on first load (no forced switch while managing projects)
  if (mcpEtaitEnMarche === null) {
    if (!localStorage.getItem('onglet')) ouvrirOnglet(m.enMarche ? 'studio' : 'lancer', false);
  }
  mcpEtaitEnMarche = !!m.enMarche;

  const badgeSeance = $('#badge-seance');
  const badgeProjets = $('#badge-projets');
  const instBarre = $('#instances-barre'), selInst = $('#select-instance'), singleLbl = $('#inst-single-label'), sessPilules = $('#sessions-pilules');
  const insts = m.instances || [];
  if (badgeProjets) {
    badgeProjets.textContent = String(insts.length);
    badgeProjets.hidden = insts.length === 0;
  }
  majCartePermanentes(m.permanentes || [], insts, m.port || 0);
  if (!m.enMarche) {
    majMultiInstances([]);
    arreterReflexion(false);
    $('#mcp-resume').textContent = m.erreur || t('ui.bar.mcp_stopped_hint');
    $('#mcp-resume').title = '';
    const btnLien = document.querySelector('[data-action="lien"]');
    if (btnLien) btnLien.textContent = t('ui.btn.copy_link');
    badgeSeance.hidden = true;
    $('#badge-studio').hidden = true;
    if ($('#barre-tunnel-pill')) $('#barre-tunnel-pill').hidden = true;
    if ($('#barre-agents-pill')) $('#barre-agents-pill').hidden = true;
    if (instBarre) instBarre.hidden = true;
    sessPilules.hidden = true;
    majConfortBadges(null);
    return;
  }

  // Top-bar active project indicator: static pill for 1 project, direct <select> for 2+ projects
  if (m.port && m.port !== instancePort) { instancePort = m.port; localStorage.setItem('instance_port', String(instancePort)); }
  majMultiInstances(insts);
  if (instBarre && selInst) {
    instBarre.hidden = insts.length === 0;
    instBarre.classList.toggle('travaille', !!(m.enCours && m.enCours.length > 0));
    const multiInst = insts.length > 1;
    if (singleLbl) {
      singleLbl.hidden = multiInst;
      selInst.hidden = !multiInst;
      if (!multiInst && insts[0]) {
        singleLbl.textContent = `${insts[0].sandbox ? '🛡 ' : '📁 '}${nomDossier(insts[0].dossier)}`;
        singleLbl.title = insts[0].dossier;
      }
    }
    const sigInst = insts.map(i => `${i.port}:${i.dossier}:${i.sandbox}:${i.port === m.port}`).join('|') + '|' + langue;
    if (selInst.dataset.sig !== sigInst) {
      selInst.dataset.sig = sigInst;
      selInst.replaceChildren(...insts.map(i => {
        const portTxt = multiInst ? ` (:${i.port})` : '';
        const opt = new Option(`${i.sandbox ? '🛡 ' : '📁 '}${nomDossier(i.dossier)}${portTxt}`, String(i.port), false, i.port === m.port);
        opt.title = i.dossier;
        return opt;
      }));
    }
    selInst.value = String(m.port);
  }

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
      const lblAgents = Object.assign(document.createElement('span'), { className: 'sessions-label doux', textContent: t('ui.studio.agents_label') });
      const bAll = Object.assign(document.createElement('button'), { type: 'button', className: 'sess-pill', textContent: t('ui.studio.all_sessions', { count: sessList.length }) });
      bAll.setAttribute('aria-pressed', String(!sessionFiltre));
      bAll.addEventListener('click', () => { if (!sessionFiltre) return; sessionFiltre = ''; resetVueStudio(); sonder(); sonderScene(); });
      sessPilules.replaceChildren(lblAgents, bAll, ...sessList.map(s => {
        const meta = infoSession(s.id);
        const liveTool = enCoursParSess.get(s.id) || '';
        const b = Object.assign(document.createElement('button'), { type: 'button', className: 'sess-pill' + ((s.active || liveTool) ? ' actif' : ''), title: `${s.client || 'MCP'} · ${s.calls} call(s)` });
        b.style.setProperty('--sess-c', meta.couleur);
        b.setAttribute('aria-pressed', String(sessionFiltre === s.id));
        b.innerHTML = `<span class="sess-dot"></span><span>${echappeHtml(meta.label)}</span>${liveTool ? `<span class="sess-pill-act">· ${echappeHtml(liveTool)}</span>` : `<small class="doux">(${Number(s.calls) || 0})</small>`}`;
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
  const btnLien = document.querySelector('[data-action="lien"]');
  if (btnLien) {
    btnLien.textContent = insts.length > 1
      ? t('ui.bar.copy_link_folder', { folder: nomDossier(m.dossier) })
      : t('ui.btn.copy_link');
  }
  badgeSeance.textContent = String(m.appels);
  badgeSeance.hidden = !m.appels;

  // Session KPIs
  $('#kpi-dossier').textContent = nomDossier(m.dossier);
  $('#kpi-dossier').title = m.dossier;
  if ($('#kpi-mode')) {
    const modeTxt = m.sandbox ? `🛡 ${t('ui.launch.mode_sandbox')}` : `📁 ${t('ui.launch.mode_server')}`;
    $('#kpi-mode').textContent = m.port ? `${modeTxt} · :${m.port}` : modeTxt;
  }
  $('#kpi-tunnel').textContent = m.tunnel + (m.tunnelErreur ? t('ui.session.tunnel_error', { err: m.tunnelErreur }) : '');
  $('#kpi-lien').textContent = m.lien ? t('ui.session.link_ready') : t('ui.session.link_pending');
  if ($('#kpi-copier-lien')) $('#kpi-copier-lien').hidden = !m.lien;
  const kpiTunnelCarte = $('#kpi-carte-tunnel');
  if (kpiTunnelCarte) {
    kpiTunnelCarte.classList.toggle('kpi-err', !!m.tunnelErreur);
    kpiTunnelCarte.classList.toggle('kpi-ok', !m.tunnelErreur && !!m.lien);
    kpiTunnelCarte.classList.toggle('kpi-warn', !m.tunnelErreur && !m.lien);
  }
  const tpPill = $('#barre-tunnel-pill'), tpTxt = $('#barre-tunnel-txt');
  if (tpPill && tpTxt) {
    tpPill.hidden = false;
    const mode = String(m.tunnel || '').toLowerCase();
    if (m.tunnelErreur) {
      tpPill.className = 'barre-statut-pill si-mcp err';
      tpTxt.textContent = t('ui.bar.tunnel_error');
      tpPill.title = m.tunnelErreur;
    } else if (mode === 'none' || mode === 'local') {
      tpPill.className = 'barre-statut-pill si-mcp local';
      tpTxt.textContent = t('ui.bar.tunnel_local');
      tpPill.title = '';
    } else if (m.lien) {
      tpPill.className = 'barre-statut-pill si-mcp ok';
      tpTxt.textContent = m.tunnel ? `${m.tunnel}` : t('ui.bar.tunnel_ready');
      tpPill.title = t('ui.bar.tunnel_ready');
    } else {
      tpPill.className = 'barre-statut-pill si-mcp warn';
      tpTxt.textContent = t('ui.bar.tunnel_pending');
      tpPill.title = '';
    }
  }
  $('#kpi-duree').textContent = `${m.minutes} min`;
  $('#kpi-appels').textContent = String(m.appels);
  $('#kpi-erreurs').textContent = t('ui.session.kpi_errors', { count: m.erreurs });
  $('#kpi-erreurs').classList.toggle('err', Number(m.erreurs) > 0);
  const rTrack = $('#kpi-ratio-track'), rOk = $('#kpi-ratio-ok'), rErr = $('#kpi-ratio-err');
  if (rTrack && rOk && rErr) {
    const totalCalls = Number(m.appels) || 0;
    const totalErrs = Math.min(totalCalls, Number(m.erreurs) || 0);
    rTrack.hidden = totalCalls === 0;
    if (totalCalls > 0) {
      const okPct = ((totalCalls - totalErrs) / totalCalls) * 100;
      const errPct = 100 - okPct;
      rOk.style.width = okPct.toFixed(1) + '%';
      rErr.style.width = errPct.toFixed(1) + '%';
      rTrack.title = t('ui.session.ratio_ok', { pct: Math.round(okPct) });
    }
  }

  const etats = { readOnly: m.lectureSeule, disableShell: !m.shell, skipJail: m.horsDossier, allowPrivateNetwork: !!m.reseauLocal };
  for (const c of document.querySelectorAll('input[data-mcp]')) {
    if (document.activeElement !== c) c.checked = c.dataset.inverse ? !etats[c.dataset.mcp] : etats[c.dataset.mcp];
  }
  if ($('#ligne-lecture')) $('#ligne-lecture').classList.toggle('actif', !!m.lectureSeule);
  if ($('#ligne-shell')) $('#ligne-shell').classList.toggle('actif', !m.sandbox && !!m.shell);
  if ($('#mcp-shell')) $('#mcp-shell').disabled = !!m.sandbox;
  if ($('#ligne-hors')) {
    $('#ligne-hors').hidden = !!m.sandbox;
    $('#ligne-hors').classList.toggle('actif', !!m.horsDossier);
  }
  if ($('#ligne-reseau')) $('#ligne-reseau').classList.toggle('actif', !!m.reseauLocal);
  if ($('#taches-compte')) $('#taches-compte').textContent = String((m.taches || []).length);
  if ($('#sessions-compte')) $('#sessions-compte').textContent = String(sessList.length);
  if ($('#changements-compte')) $('#changements-compte').textContent = String((m.changements || []).filter(c => !c.annule).length);

  const ulTaches = $('#mcp-taches');
  const sigTaches = m.taches.map(j => `${j.id}:${j.commande}`).join('|') + '|' + langue;
  if (ulTaches.dataset.sig !== sigTaches) {
    ulTaches.dataset.sig = sigTaches;
    ulTaches.replaceChildren(...(m.taches.length ? m.taches.map(job => {
      const l = li(''); const sp = Object.assign(document.createElement('span'), { textContent: job.commande });
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t('ui.session.stop_job') });
      b.addEventListener('click', () => avecChargement(b, async () => {
        const r = await api('mcp-arreter', { id: job.id, port: instancePort }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      }));
      l.append(sp, b); return l;
    }) : [li(t('ui.session.none'), 'doux')]));
  }

  const ulChg = $('#mcp-changements');
  const sigChg = m.changements.map(c => `${c.id}:${c.annule ? 1 : 0}:${c.heure}:${c.resume}`).join('|') + '|' + langue;
  if (ulChg.dataset.sig !== sigChg) {
    ulChg.dataset.sig = sigChg;
    ulChg.replaceChildren(...(m.changements.length ? m.changements.map(c => {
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
  }

  afficherDirect(m);
  afficherAppelsFiltres(m.derniers || []);
}
function afficherAppelsFiltres(liste) {
  const ul = $('#mcp-appels');
  const q = ($('#filtre-appels') && $('#filtre-appels').value || '').trim().toLowerCase();
  const filtres = liste.filter(a => {
    if (filtreAppelsMode === 'errors' && a.ok) return false;
    if (filtreAppelsMode === 'read' && categorieOutil(a.outil) !== 'read') return false;
    if (filtreAppelsMode === 'write' && categorieOutil(a.outil) !== 'write') return false;
    if (q && !`${a.outil} ${a.cible || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
  if ($('#appels-compte')) $('#appels-compte').textContent = filtres.length === liste.length ? String(liste.length) : `${filtres.length}/${liste.length}`;
  const sig = filtres.map(a => `${a.id ?? ''}:${a.heure}:${a.outil}:${a.cible || ''}:${a.ok ? 1 : 0}:${a.ms}:${a.sessionId || ''}:${appelsOuverts.has(String(a.id ?? a.heure + a.outil)) ? 1 : 0}`).join('|') + '|' + langue + '|' + filtreAppelsMode;
  if (ul.dataset.sig === sig) return;
  ul.dataset.sig = sig;
  const scrollY = ul.scrollTop;
  ul.replaceChildren(...(filtres.length ? filtres.map(a => {
    const callKey = String(a.id ?? `${a.heure}:${a.outil}:${a.cible || ''}`);
    const estOuvert = appelsOuverts.has(callKey);
    const l = li('', 'appel-item' + (a.ok ? '' : ' refuse'));
    const row = Object.assign(document.createElement('div'), { className: 'appel-resume' });
    const st = Object.assign(document.createElement('span'), { className: a.ok ? 'appel-ok' : 'appel-ko', textContent: a.ok ? '✓' : '✗' });
    const h = Object.assign(document.createElement('span'), { className: 'doux', textContent: a.heure });
    const nm = Object.assign(document.createElement('span'), { textContent: a.outil + (a.cible ? ' · ' + a.cible : '') });
    const ms = Object.assign(document.createElement('span'), { className: 'appel-ms', textContent: `${a.ms} ms` });
    if (a.sessionId) { const s = infoSession(a.sessionId); const sp = Object.assign(document.createElement('span'), { className: 'sess-tag', textContent: s.label }); sp.style.setProperty('--sess-c', s.couleur); row.append(sp); }
    row.append(st, h, nm, ms);
    l.append(row);
    const det = Object.assign(document.createElement('pre'), { className: 'appel-detail', hidden: !estOuvert });
    det.textContent = `${a.outil}${a.cible ? '\n' + a.cible : ''}\n${a.ok ? 'OK' : 'ERROR'} · ${a.ms} ms · ${a.heure}${a.sessionId ? ' · ' + (infoSession(a.sessionId)?.label || a.sessionId) : ''}`;
    l.append(det);
    l.addEventListener('click', () => {
      if (appelsOuverts.has(callKey)) appelsOuverts.delete(callKey);
      else {
        appelsOuverts.add(callKey);
        if (appelsOuverts.size > 200) appelsOuverts.delete(appelsOuverts.values().next().value);
      }
      det.hidden = !appelsOuverts.has(callKey);
    });
    return l;
  }) : [li(t('ui.session.none_yet'), 'doux')]));
  ul.scrollTop = scrollY;
}
function slugifierDossier(chemin) {
  return nomDossier(chemin)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}
let permDossiersNorm = new Set();
let projEtatFiltre = 'tous';
function majCartePermanentes(perms, insts = [], actifPort = 0) {
  const cont = $('#liste-permanentes'), cpt = $('#permanentes-compte');
  const actifsPill = $('#projets-actifs-pill'), btnMulti = $('#btn-proj-multi');
  const filtreEtatEl = $('#filtre-projets-etat');
  const btnAll = $('#btn-perm-all'), btnStopAll = $('#btn-perm-stop-all'), filtreEl = $('#filtre-projets');
  if (!cont) return;
  const normPath = s => String(s || '').trim().replace(/[\\/]+$/, '').toLowerCase();
  const sandboxCanStart = !(dernierEtat && dernierEtat.boutons && dernierEtat.boutons.allumer === false);

  const nextPermSet = new Set(perms.map(p => normPath(p.dossier)));
  if (nextPermSet.size !== permDossiersNorm.size || [...nextPermSet].some(k => !permDossiersNorm.has(k))) {
    permDossiersNorm = nextPermSet;
    majPucesRecents(recentsListe);
  }

  // Merge permanent projects with live running instances (sandbox or temporary CLI servers) into one unified list.
  const usedInstPorts = new Set();
  const entries = perms.map(p => {
    const matchInst = insts.find(i => i.port === p.port) || insts.find(i => normPath(i.dossier) === normPath(p.dossier));
    if (matchInst) usedInstPorts.add(matchInst.port);
    const actif = p.actif || !!matchInst;
    const isSandbox = !!(matchInst && matchInst.sandbox);
    const activePort = matchInst ? matchInst.port : p.port;
    return {
      key: `perm:${p.id}`,
      isPerm: true,
      id: p.id,
      slug: p.slug,
      dossier: p.dossier,
      port: activePort,
      autostart: !!p.autostart,
      actif,
      isSandbox,
      isSelected: actif && activePort === actifPort,
      tunnelOk: isSandbox ? true : (p.tunnelOk !== false),
      tunnelRepairing: isSandbox ? false : !!p.tunnelRepairing,
      lienApercu: p.lienApercu || `/${p.slug}/mcp/•••`,
      overrideCount: Number(p.overrideCount || 0),
      overrideBadges: Array.isArray(p.overrideBadges) ? p.overrideBadges : [],
    };
  });
  for (const i of insts) {
    if (usedInstPorts.has(i.port)) continue;
    entries.push({
      key: `inst:${i.port}`,
      isPerm: false,
      id: '',
      slug: '',
      dossier: i.dossier,
      port: i.port,
      autostart: false,
      actif: true,
      isSandbox: !!i.sandbox,
      isSelected: i.port === actifPort,
      tunnelOk: true,
      tunnelRepairing: false,
      lienApercu: '',
      overrideCount: Number(i.overrideCount || 0),
      overrideBadges: Array.isArray(i.overrideBadges) ? i.overrideBadges : [],
    });
  }
  // Active projects first, then stopped projects
  entries.sort((a, b) => Number(b.actif) - Number(a.actif));

  // Populate quick-start project buttons inside Studio & Session empty states
  const stoppedPerms = perms.filter(p => !p.actif).slice(0, 4);
  const quickSig = stoppedPerms.map(p => `${p.id}:${p.slug}:${p.dossier}`).join('|') + '|' + langue;
  for (const wrap of document.querySelectorAll('[data-vide-quick]')) {
    const listEl = wrap.querySelector('.vide-quick-list');
    if (!listEl) continue;
    wrap.hidden = stoppedPerms.length === 0;
    if (listEl.dataset.sig === quickSig) continue;
    listEl.dataset.sig = quickSig;
    listEl.replaceChildren(...stoppedPerms.map(p => {
      const b = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn',
        textContent: `▶ ${nomDossier(p.dossier)}`,
        title: p.dossier
      });
      b.addEventListener('click', () => avecChargement(b, async () => {
        const r = await api('action', { nom: 'demarrer-permanente', id: p.id }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      }));
      return b;
    }));
  }

  const runningPermCount = perms.filter(p => p.actif).length;
  const runningCount = entries.filter(e => e.actif).length;
  const stoppedCount = entries.length - runningCount;
  if (cpt) cpt.textContent = String(entries.length);
  if (actifsPill) {
    actifsPill.hidden = runningCount === 0;
    actifsPill.textContent = t('ui.proj.active_count', { active: runningCount });
  }
  if (btnMulti) btnMulti.hidden = insts.length < 2;
  if (btnAll) btnAll.hidden = !perms.some(p => !p.actif);
  if (btnStopAll) btnStopAll.hidden = runningPermCount < 2;
  if (filtreEtatEl) {
    const showStateFilter = runningCount > 0 && stoppedCount > 0;
    filtreEtatEl.hidden = !showStateFilter;
    if (!showStateFilter && projEtatFiltre !== 'tous') {
      projEtatFiltre = 'tous';
      for (const b of filtreEtatEl.querySelectorAll('[data-proj-filtre]')) {
        b.setAttribute('aria-pressed', String(b.dataset.projFiltre === 'tous'));
      }
    }
  }
  if (filtreEl) {
    filtreEl.hidden = entries.length < 3;
    if (filtreEl.hidden && filtreEl.value) filtreEl.value = '';
  }

  const q = (filtreEl && !filtreEl.hidden ? filtreEl.value : '').trim().toLowerCase();
  const visibles = entries.filter(e => {
    if (projEtatFiltre === 'actifs' && !e.actif) return false;
    if (projEtatFiltre === 'arretes' && e.actif) return false;
    if (q && !`${nomDossier(e.dossier)} ${e.slug} ${e.dossier}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const transSig = [...projTransitions.entries()].map(([k, v]) => `${k}=${v}`).join(',');
  const sig = visibles.map(e => `${e.key}:${e.slug}:${e.dossier}:${e.port}:${e.actif ? 1 : 0}:${e.isSandbox ? 1 : 0}:${e.isSelected ? 1 : 0}:${e.tunnelOk ? 1 : 0}:${e.tunnelRepairing ? 1 : 0}:${e.autostart ? 1 : 0}:${e.lienApercu}:${e.overrideCount}:${(e.overrideBadges || []).join(',')}`).join('|') + '|' + (sandboxCanStart ? 1 : 0) + '|' + q + '|' + projEtatFiltre + '|' + langue + '|' + transSig;
  if (cont.dataset.sig === sig) return;
  cont.dataset.sig = sig;
  if (!visibles.length) {
    cont.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux perm-vide', textContent: (q || projEtatFiltre !== 'tous') ? t('ui.settings.no_match') : t('ui.proj.empty') }));
    return;
  }
  const setCardTransition = (key, phase) => {
    if (phase) projTransitions.set(key, phase);
    else projTransitions.delete(key);
    majGlobalProgress();
    if (dernierMcp) majCartePermanentes(dernierMcp.permanentes || [], dernierMcp.instances || [], dernierMcp.port || 0);
  };
  cont.replaceChildren(...visibles.map(p => {
    const tr = projTransitions.get(p.key) || '';
    const card = Object.assign(document.createElement('div'), {
      className: 'perm-card' + (p.actif ? ' actif' : '') + (p.isSelected ? ' selectionne' : '') + (tr ? ' en-transition' : '')
    });
    const top = Object.assign(document.createElement('div'), { className: 'perm-card-top' });
    if (p.actif) {
      top.addEventListener('click', () => {
        if (instancePort === p.port) return;
        instancePort = p.port; localStorage.setItem('instance_port', String(instancePort));
        sauverPrefs({ selectedPort: instancePort });
        sessionFiltre = ''; resetVueStudio(); sonder(); sonderScene();
      });
    }
    const left = Object.assign(document.createElement('div'), { className: 'perm-card-ident' });
    const dot = Object.assign(document.createElement('span'), { className: 'perm-dot' + (tr ? ' busy' : (p.actif ? ' on' : '')) });
    const nom = Object.assign(document.createElement('strong'), { className: 'perm-card-nom', textContent: nomDossier(p.dossier), title: p.dossier });
    left.append(dot, nom);
    if (p.slug) {
      left.append(Object.assign(document.createElement('code'), { className: 'perm-slug-badge', textContent: `/${p.slug}` }));
    }

    const statusWrap = Object.assign(document.createElement('span'), { className: 'perm-card-status' });
    if (tr) {
      const trKey = tr === 'starting' ? 'ui.proj.state_starting' : tr === 'stopping' ? 'ui.proj.state_stopping' : tr === 'repairing' ? 'ui.proj.state_repairing' : 'ui.proj.state_sandbox';
      statusWrap.append(Object.assign(document.createElement('span'), { className: 'badge-transition', textContent: t(trKey) }));
    } else if (p.isSandbox) {
      statusWrap.append(Object.assign(document.createElement('span'), { className: 'instance-badge-actif', textContent: `🛡 ${t('ui.launch.mode_sandbox')}` }));
    } else if (!p.isPerm) {
      statusWrap.append(Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: `${t('ui.proj.temp_badge')} · :${p.port}` }));
    } else {
      statusWrap.append(Object.assign(document.createElement('span'), {
        className: p.actif ? 'instance-badge-actif' : 'badge-mode',
        textContent: `${p.actif ? t('ui.perm.running') : t('ui.perm.stopped')} · :${p.port}`
      }));
    }
    top.append(left, statusWrap);

    const meta = Object.assign(document.createElement('div'), { className: 'perm-card-meta' });
    meta.append(Object.assign(document.createElement('div'), { className: 'instance-card-path', textContent: p.dossier, title: p.dossier }));
    if (p.lienApercu) {
      const linkCode = Object.assign(document.createElement('code'), {
        className: 'perm-link-preview cliquable',
        textContent: p.lienApercu,
        title: t('ui.proj.click_copy')
      });
      linkCode.addEventListener('click', () => avecChargement(linkCode, async () => {
        const payload = (p.isPerm && !p.isSandbox) ? { nom: 'lien-permanente', id: p.id } : { nom: 'lien', port: p.port };
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        if (r.ok) animerCopie(linkCode);
        toast(r.message, !r.ok);
      }));
      meta.append(linkCode);
    }

    const tags = Object.assign(document.createElement('div'), { className: 'perm-card-tags' });
    if (insts.length > 1 && p.isSelected) {
      tags.append(Object.assign(document.createElement('span'), { className: 'badge-mode badge-viewing', textContent: '● ' + t('ui.proj.viewing') }));
    }
    if (p.actif && !p.tunnelOk && p.tunnelRepairing) {
      tags.append(Object.assign(document.createElement('span'), { className: 'tunnel-repairing-badge', textContent: '↻ ' + t('ui.proj.state_repairing') }));
    } else if (p.actif && !p.tunnelOk) {
      tags.append(Object.assign(document.createElement('span'), { className: 'tunnel-down-badge', textContent: '⚠ ' + t('ui.perm.tunnel_down') }));
    }
    if (p.overrideCount > 0) {
      const ovBtn = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'badge-mode badge-proj-ov cliquable',
        textContent: t('ui.proj.badge_overrides', { count: p.overrideCount }),
        title: t('ui.proj.settings_title')
      });
      ovBtn.addEventListener('click', () => ouvrirReglagesProjet(p.dossier));
      tags.append(ovBtn);
      for (const b of (p.overrideBadges || [])) {
        const lbl = b === 'ro' ? '🔒 RO'
          : b === 'shell' ? '🐚 shell'
          : b === 'lan' ? '🌐 LAN'
          : b === 'no-jail' ? '🔓 no-jail'
          : b === 'trust:undoable' ? '↺ undoable'
          : b === 'trust:full' ? '⚡ full'
          : b === 'trust:standard' ? 'standard'
          : b === 'tasks' ? '⚙ tasks'
          : b === 'mcp' ? '🔌 mcp'
          : b === 'lsp' ? '🧠 lsp'
          : b === 'sandbox' ? '🛡 sandbox'
          : b === 'worktree' ? '🌿 worktree'
          : '';
        if (lbl) tags.append(Object.assign(document.createElement('span'), { className: 'badge-mode badge-proj-ov', textContent: lbl }));
      }
    }

    const foot = Object.assign(document.createElement('div'), { className: 'perm-card-foot' });
    const mainActs = Object.assign(document.createElement('div'), { className: 'perm-foot-main' });
    const utilActs = Object.assign(document.createElement('div'), { className: 'perm-foot-utils' });

    const bOpen = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn mini-ico', textContent: '📂', title: t('ui.launch.open_folder') });
    bOpen.addEventListener('click', () => avecChargement(bOpen, async () => {
      const r = await api('action', { nom: 'ouvrir-dossier', dossier: p.dossier }).catch(e => ({ ok: false, message: e.message }));
      toast(r.message, !r.ok);
    }));
    const bCfg = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'mini-btn mini-ico',
      textContent: t('ui.proj.settings_btn'),
      title: t('ui.proj.settings_title')
    });
    bCfg.addEventListener('click', () => ouvrirReglagesProjet(p.dossier));

    if (p.actif) {
      const bCopy = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn principal',
        textContent: t('ui.btn.copy_link')
      });
      bCopy.addEventListener('click', () => avecChargement(bCopy, async () => {
        const payload = (p.isPerm && !p.isSandbox) ? { nom: 'lien-permanente', id: p.id } : { nom: 'lien', port: p.port };
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        if (r.ok) animerCopie(bCopy);
        toast(r.message, !r.ok);
      }));

      const bStudio = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.launch.view_studio') });
      bStudio.addEventListener('click', () => {
        if (instancePort !== p.port) { instancePort = p.port; localStorage.setItem('instance_port', String(instancePort)); sauverPrefs({ selectedPort: instancePort }); sessionFiltre = ''; resetVueStudio(); }
        ouvrirOnglet('studio'); sonder(); sonderScene();
      });

      mainActs.append(bCopy, bStudio);
      if (p.isPerm && !p.tunnelOk && !p.tunnelRepairing) {
        const bRepair = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn principal', textContent: t('ui.perm.repair_tunnel') });
        bRepair.addEventListener('click', () => avecChargement(bRepair, async () => {
          setCardTransition(p.key, 'repairing');
          try {
            const r = await api('action', { nom: 'reparer-tunnel', id: p.id }).catch(e => ({ ok: false, message: e.message }));
            toast(r.message, !r.ok); await sonder();
          } finally { setCardTransition(p.key, ''); }
        }));
        mainActs.append(bRepair);
      }
      if (!p.isPerm) {
        const bSave = Object.assign(document.createElement('button'), {
          type: 'button',
          className: 'mini-btn',
          textContent: t('ui.proj.save_perm'),
          title: t('ui.proj.save_perm_title')
        });
        bSave.addEventListener('click', () => avecChargement(bSave, async () => {
          const r = await api('action', { nom: 'ajouter-permanente', dossier: p.dossier, slug: '', demarrer: false, autostart: true }).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok); await sonder();
        }));
        mainActs.append(bSave);
      }
    } else {
      const bStart = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn principal',
        textContent: t('ui.perm.start')
      });
      bStart.addEventListener('click', () => avecChargement(bStart, async () => {
        setCardTransition(p.key, 'starting');
        try {
          const r = await api('action', { nom: 'demarrer-permanente', id: p.id }).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok); await sonder();
        } finally { setCardTransition(p.key, ''); }
      }));

      const bSandbox = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn',
        textContent: t('ui.proj.start_sandbox_btn'),
        title: t('ui.proj.start_sandbox_title'),
        disabled: !sandboxCanStart
      });
      bSandbox.addEventListener('click', () => avecChargement(bSandbox, async () => {
        setCardTransition(p.key, 'sandbox');
        try {
          const r = await api('action', { nom: 'allumer', dossier: p.dossier }).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok); await sonder();
        } finally { setCardTransition(p.key, ''); }
      }));

      const bCopyStopped = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn',
        textContent: t('ui.btn.copy_link')
      });
      bCopyStopped.addEventListener('click', () => avecChargement(bCopyStopped, async () => {
        const r = await api('action', { nom: 'lien-permanente', id: p.id }).catch(e => ({ ok: false, message: e.message }));
        if (r.ok) animerCopie(bCopyStopped);
        toast(r.message, !r.ok);
      }));

      mainActs.append(bStart, bSandbox, bCopyStopped);
    }

    if (p.isPerm) {
      const lblAuto = Object.assign(document.createElement('label'), { className: 'perm-auto-lbl', title: t('ui.perm.auto_title') });
      const cbAuto = Object.assign(document.createElement('input'), { type: 'checkbox', checked: p.autostart });
      cbAuto.addEventListener('change', async () => {
        const r = await api('action', { nom: 'basculer-autostart', id: p.id, autostart: cbAuto.checked }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      });
      lblAuto.append(cbAuto, Object.assign(document.createElement('span'), { textContent: t('ui.perm.auto') }));
      utilActs.append(lblAuto);
    }

    utilActs.append(bCfg, bOpen);

    if (p.actif) {
      const bStop = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn danger',
        textContent: p.isSandbox ? t('ui.proj.stop_sandbox') : t('ui.perm.stop')
      });
      bStop.addEventListener('click', () => avecChargement(bStop, async () => {
        setCardTransition(p.key, 'stopping');
        try {
          const payload = p.isSandbox
            ? { nom: 'eteindre' }
            : (p.isPerm ? { nom: 'arreter-permanente', id: p.id } : { nom: 'arreter-instance', port: p.port });
          const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok); await sonder();
        } finally { setCardTransition(p.key, ''); }
      }));
      utilActs.append(bStop);
    }

    if (p.isPerm) {
      const bDel = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn mini-ico btn-suppr-ico',
        textContent: '✕',
        title: t('ui.perm.remove'),
        'aria-label': t('ui.perm.remove')
      });
      bDel.addEventListener('click', () => {
        confirmerAction(t('ui.perm.remove_confirm', { slug: p.slug }), () => avecChargement(bDel, async () => {
          const r = await api('action', { nom: 'supprimer-permanente', id: p.id }).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok); await sonder();
        }));
      });
      utilActs.append(bDel);
    }

    foot.append(mainActs, utilActs);
    if (tags.childElementCount > 0) card.append(top, meta, tags, foot);
    else card.append(top, meta, foot);
    return card;
  }));
}
function majSessionsSeance(sessList) {
  const cont = $('#mcp-sessions');
  if (!cont) return;
  const sig = sessList.map(s => `${s.id}:${s.label}:${s.client || ''}:${s.calls}:${s.errors}:${sessionFiltre === s.id ? 1 : 0}`).join('|') + '|' + langue;
  if (cont.dataset.sig === sig) return;
  cont.dataset.sig = sig;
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
  const tm = (m && m.trustMode) || 'standard';
  const sig = (m ? `${m.lectureSeule ? 1 : 0}:${m.shell ? 1 : 0}:${tm}` : 'off') + '|' + langue;
  if (cont.dataset.sig === sig) return;
  cont.dataset.sig = sig;
  const pills = [
    { txt: '⚡ batch_read (0 prompt)', ok: true },
    { txt: '✍️ write_files / batch (1 prompt)', ok: true },
  ];
  if (m) {
    const tmKey = tm === 'full' ? 'ui.settings.trust_badge_full' : (tm === 'undoable' ? 'ui.settings.trust_badge_undoable' : 'ui.settings.trust_badge_standard');
    pills.push({ txt: '🛡 ' + t(tmKey), ok: tm !== 'standard' });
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
  const ED_MATCH_MAX = 500;
  for (const n of nodes) {
    if (edMatches.length >= ED_MATCH_MAX) break;
    const val = n.nodeValue;
    if (!re.test(val)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0, m;
    while ((m = re.exec(val)) !== null) {
      if (edMatches.length >= ED_MATCH_MAX) break;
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
  cur.scrollIntoView({ block: 'center', behavior: 'auto' });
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
  const execChange = () => avecChargement(c, async () => {
    const r = await api('mcp-reglage', { port: instancePort, [c.dataset.mcp]: c.dataset.inverse ? !c.checked : c.checked }).catch(e => ({ ok: false, message: e.message }));
    toast(r.message, !r.ok); await sonder();
  });
  if (c.dataset.mcp === 'skipJail' && c.checked) {
    c.checked = false;
    confirmerAction(t('ui.session.skip_jail_confirm'), async () => { c.checked = true; await execChange(); });
    return;
  }
  await execChange();
});

// ---- Pinned favorites & recent folder chips ----
function sauverFavoris() {
  localStorage.setItem('dossiers_favoris', JSON.stringify(favorisDossiers));
  api('favoris', { favoris: favorisDossiers }).catch(() => {});
}
function basculerFavori(chemin) {
  const norm = chemin.trim().toLowerCase();
  const idx = favorisDossiers.findIndex(f => f.trim().toLowerCase() === norm);
  const ajout = idx < 0;
  if (idx >= 0) favorisDossiers.splice(idx, 1);
  else favorisDossiers.unshift(chemin);
  localStorage.setItem('dossiers_favoris', JSON.stringify(favorisDossiers));
  api('favoris', { dossier: chemin, action: ajout ? 'add' : 'remove' }).catch(() => {});
  majPucesRecents(recentsListe);
}
function creerPuceDossier(chemin, courant) {
  const norm = chemin.trim().toLowerCase();
  const epingle = favorisDossiers.some(f => f.trim().toLowerCase() === norm);
  const wrap = Object.assign(document.createElement('div'), { className: 'puce-dossier-wrap' + (norm === courant ? ' actif' : ''), title: chemin });
  const b = Object.assign(document.createElement('button'), { type: 'button', className: 'puce-dossier', textContent: nomDossier(chemin), title: chemin });
  b.addEventListener('click', () => {
    const inp = $('#perm-dos');
    if (inp) {
      inp.value = chemin;
      inp.dispatchEvent(new Event('change'));
      inp.focus();
    }
  });
  const star = Object.assign(document.createElement('button'), { type: 'button', className: 'puce-etoile' + (epingle ? ' epingle' : ''), textContent: epingle ? '★' : '☆', title: t(epingle ? 'ui.launch.unpin' : 'ui.launch.pin') });
  star.addEventListener('click', ev => { ev.stopPropagation(); basculerFavori(chemin); });
  wrap.append(b, star);
  return wrap;
}
function majPucesRecents(liste) {
  recentsListe = liste || [];
  const norm = s => String(s || '').trim().replace(/[\\/]+$/, '').toLowerCase();
  const courant = norm($('#perm-dos')?.value || '');
  const wrapFav = $('#bloc-favoris'), contFav = $('#favoris-chips');
  if (wrapFav && contFav) {
    wrapFav.hidden = !favorisDossiers.length;
    contFav.replaceChildren(...favorisDossiers.slice(0, 8).map(c => creerPuceDossier(c, courant)));
  }
  const wrap = $('#bloc-recents'), cont = $('#recents-chips');
  const recentsDispo = recentsListe.filter(c => !permDossiersNorm.has(norm(c)));
  if (!recentsDispo.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  cont.replaceChildren(...recentsDispo.slice(0, 6).map(c => creerPuceDossier(c, courant)));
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
  const execAction = () => avecChargement(b, async () => {
    try {
      const r = await api('action', { nom: b.dataset.action, dossier: $('#perm-dos')?.value || '', port: instancePort });
      if (r.ok && b.dataset.action === 'lien') animerCopie(b);
      toast(r.message, !r.ok);
      await sonder();
      if (r.recharger) await chargerConfig();
    } catch (e) { toast(e.message, true); }
  });
  if (b.dataset.action === 'restaurer') {
    confirmerAction(t('ui.settings.restore_confirm'), execAction);
    return;
  }
  if (b.dataset.action === 'arreter-toutes-permanentes') {
    confirmerAction(t('ui.perm.stop_all_confirm'), execAction);
    return;
  }
  if ((b.dataset.action === 'allumer' || b.dataset.action === 'simple') && !($('#perm-dos')?.value || '').trim()) {
    $('#perm-dos')?.focus();
    toast(t('srv.err.folder_missing'), true);
    return;
  }
  await execAction();
});
if ($('#parcourir-perm')) {
  $('#parcourir-perm').addEventListener('click', ev => parcourirVers(ev.currentTarget, $('#perm-dos'), 'dossier'));
}
if ($('#perm-dos')) {
  const majSlugAuto = () => {
    const slugEl = $('#perm-slug');
    if (slugEl && (!slugEl.value.trim() || slugEl.dataset.auto === '1')) {
      slugEl.value = slugifierDossier($('#perm-dos').value);
      slugEl.dataset.auto = '1';
    }
  };
  $('#perm-dos').addEventListener('change', majSlugAuto);
  $('#perm-dos').addEventListener('input', majSlugAuto);
  $('#perm-dos').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ($('#btn-ajouter-demarrer-perm') || $('#btn-ajouter-perm'))?.click(); } });
  if ($('#perm-slug')) {
    $('#perm-slug').addEventListener('input', () => { $('#perm-slug').dataset.auto = '0'; });
    $('#perm-slug').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ($('#btn-ajouter-demarrer-perm') || $('#btn-ajouter-perm'))?.click(); } });
  }
}
$('#filtre-projets')?.addEventListener('input', () => {
  if (dernierMcp) majCartePermanentes(dernierMcp.permanentes || [], dernierMcp.instances || [], dernierMcp.port || 0);
});
$('#filtre-projets-etat')?.addEventListener('click', ev => {
  const b = ev.target.closest('[data-proj-filtre]');
  if (!b) return;
  projEtatFiltre = b.dataset.projFiltre || 'tous';
  for (const btn of $('#filtre-projets-etat').querySelectorAll('[data-proj-filtre]')) {
    btn.setAttribute('aria-pressed', String(btn === b));
  }
  if (dernierMcp) majCartePermanentes(dernierMcp.permanentes || [], dernierMcp.instances || [], dernierMcp.port || 0);
});
$('#btn-proj-multi')?.addEventListener('click', () => {
  ouvrirOnglet('studio');
  basculerVueMulti(true);
});
async function ajouterProjetsPermanents(btn, demarrer) {
  // Several folders at once: separated by ";" or new lines (link name is then automatic for each).
  const dossiers = ($('#perm-dos').value || '').split(/[;\r\n]+/).map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const slug = dossiers.length > 1 ? '' : ($('#perm-slug').value || '').trim();
  await avecChargement(btn, async () => {
    try {
      let ok = 0; const erreurs = [];
      let dernier = null;
      for (const dossier of dossiers.length ? dossiers : ['']) {
        dernier = await api('action', { nom: 'ajouter-permanente', dossier, slug, demarrer: !!demarrer, autostart: true });
        if (dernier.ok) ok++; else erreurs.push(`${dossier || '—'} (${dernier.message})`);
      }
      if (dossiers.length > 1) toast(t('ui.perm.batch_done', { ok, ko: erreurs.length, err: erreurs.join(', ') || '—' }), erreurs.length > 0);
      else toast(dernier.message, !dernier.ok);
      if (erreurs.length === 0) {
        $('#perm-dos').value = '';
        $('#perm-slug').value = '';
        $('#perm-slug').dataset.auto = '1';
      }
      await sonder();
    } catch (e) { toast(e.message, true); }
  });
}
if ($('#btn-ajouter-demarrer-perm')) {
  $('#btn-ajouter-demarrer-perm').addEventListener('click', ev => ajouterProjetsPermanents(ev.currentTarget, true));
}
if ($('#btn-ajouter-perm')) {
  $('#btn-ajouter-perm').addEventListener('click', ev => ajouterProjetsPermanents(ev.currentTarget, false));
}

// ---- Window state ----
const memoriser = corps => api('memoire', corps).catch(e => toast(t('ui.msg.memory_failed', { err: e.message }), true));
$('#perm-dos')?.addEventListener('change', () => {
  const val = ($('#perm-dos').value || '').trim();
  if (val) memoriser({ dossier: val });
  const courant = val.toLowerCase();
  for (const p of document.querySelectorAll('.puce-dossier-wrap')) p.classList.toggle('actif', (p.title || '').trim().toLowerCase() === courant);
});
let fenetreMinuteur;
const noterFenetre = () => { clearTimeout(fenetreMinuteur); fenetreMinuteur = setTimeout(() => memoriser({ fenetre: { largeur: outerWidth, hauteur: outerHeight, x: screenX, y: screenY } }), 800); };
if (!NATIVE_MODE) {
  addEventListener('resize', noterFenetre);
  let derniereplace = `${screenX},${screenY}`;
  setInterval(() => { if (document.hidden) return; const p = `${screenX},${screenY}`; if (p !== derniereplace) { derniereplace = p; noterFenetre(); } }, 2500);
}

// ---- Settings (grouped cards + instant search) ----
function champ(c) {
  let el;
  if (c.type === 'oui-non') { el = Object.assign(document.createElement('input'), { type: 'checkbox', checked: c.valeur === 'True' }); el.className = 'interrupteur'; }
  else if (c.type === 'choix') { el = document.createElement('select'); for (const o of c.choix) el.add(new Option(o.l, o.v, false, o.v === c.valeur)); }
  else if (c.type === 'texte-long') { el = Object.assign(document.createElement('textarea'), { rows: 3, value: c.valeur || '' }); el.className = 'champ-texte-long'; }
  else { el = Object.assign(document.createElement('input'), { type: c.type === 'nombre' ? 'number' : 'text', value: c.valeur }); if (c.type === 'nombre') { el.min = c.min; el.max = c.max; } }
  el.dataset.cle = c.k; el.dataset.type = c.type; el.id = 'c-' + c.k.replace(/\W/g, '_');
  return el;
}
function construireSautsReglages() {
  const cont = $('#reglages-sauts');
  if (!cont) return;
  const cibles = [];
  if (!reglagesProjet) {
    const app = $('#carte-apparence');
    if (app) cibles.push({ el: app, label: app.querySelector('h2')?.textContent || '' });
  }
  for (const g of $('#formulaire').querySelectorAll('details.groupe-reglages')) {
    cibles.push({ el: g, label: g.dataset.groupe || g.querySelector('h2')?.textContent || '' });
  }
  const extraIds = reglagesProjet
    ? ['carte-mcp-externes', 'carte-lsp-serveurs', 'carte-taches-hote']
    : ['carte-mcp-externes', 'carte-lsp-serveurs', 'carte-taches-hote', 'carte-mises-a-jour', 'carte-credits'];
  for (const id of extraIds) {
    const el = $('#' + id);
    if (el) cibles.push({ el, label: el.querySelector('h2')?.textContent || '' });
  }
  cont.replaceChildren(...cibles.filter(c => c.label).map(c => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'reglages-saut-btn', textContent: c.label });
    b.addEventListener('click', () => {
      if (c.el.tagName === 'DETAILS') c.el.open = true;
      c.el.scrollIntoView({ behavior: ANIME ? 'smooth' : 'auto', block: 'start' });
    });
    return b;
  }));
}
function filtrerReglages() {
  const q = ($('#filtre-reglages').value || '').trim().toLowerCase();
  const onlyOv = !!reglagesProjet && filtreModifiesSeulement;
  let visibles = 0;
  for (const g of $('#formulaire').querySelectorAll('.groupe-reglages')) {
    const titre = (g.dataset.groupe || '').toLowerCase();
    let dansGroupe = 0;
    for (const l of g.querySelectorAll('.ligne')) {
      const matchText = !q || titre.includes(q) || (l.dataset.recherche || '').includes(q);
      const matchOv = !onlyOv || l.dataset.overridden === '1';
      const ok = matchText && matchOv;
      l.hidden = !ok;
      if (ok) { dansGroupe++; visibles++; }
    }
    g.hidden = dansGroupe === 0;
    if ((q || onlyOv) && dansGroupe > 0) g.open = true;
  }
  const globalOnlyIds = new Set(['carte-apparence', 'carte-confort', 'carte-mises-a-jour', 'carte-credits']);
  for (const id of ['carte-apparence', 'carte-confort', 'carte-mcp-externes', 'carte-lsp-serveurs', 'carte-taches-hote', 'carte-mises-a-jour', 'carte-credits']) {
    const el = $('#' + id);
    if (!el) continue;
    if (reglagesProjet && globalOnlyIds.has(id)) {
      el.hidden = true;
      continue;
    }
    if (onlyOv && id === 'carte-mcp-externes') {
      const hasProjMcp = mcpServersListe.some(s => !s.inherited);
      el.hidden = !hasProjMcp;
      if (hasProjMcp) visibles++;
      continue;
    }
    if (onlyOv && id === 'carte-lsp-serveurs') {
      const hasProjLsp = lspServersListe.some(s => !s.inherited);
      el.hidden = !hasProjLsp;
      if (hasProjLsp) visibles++;
      continue;
    }
    if (onlyOv && id === 'carte-taches-hote') {
      const hasProjTask = hostTasksListe.some(tk => !tk.inherited);
      el.hidden = !hasProjTask;
      if (hasProjTask) visibles++;
      continue;
    }
    const match = !q || (el.textContent || '').toLowerCase().includes(q);
    el.hidden = !match;
    if (match) {
      visibles++;
      if (q && el.tagName === 'DETAILS') el.open = true;
    }
  }
  if ($('#reglages-sauts')) $('#reglages-sauts').hidden = !!q || onlyOv;
  $('#reglages-vide').hidden = visibles > 0;
}
$('#filtre-reglages').addEventListener('input', filtrerReglages);
$('#filtre-reglages').addEventListener('keydown', e => {
  if (e.key === 'Escape' && e.currentTarget.value) {
    e.currentTarget.value = '';
    filtrerReglages();
  }
});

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

let sectionsRepliees = (() => { try { return JSON.parse(localStorage.getItem('sections_repliees') || 'null'); } catch { return null; } })();
const champsEnCoursEdition = new Set();
function majBandeauNonEnregistre() {
  if ($('#bandeau-non-enregistre')) $('#bandeau-non-enregistre').hidden = champsEnCoursEdition.size === 0;
}

function construireFormulaire(champs) {
  const f = $('#formulaire'); f.replaceChildren();
  champsEnCoursEdition.clear(); majBandeauNonEnregistre();
  const hasCustomCollapse = Array.isArray(sectionsRepliees);
  const collapsedSet = new Set(hasCustomCollapse ? sectionsRepliees : []);
  let groupe = '', carte = null, countPill = null, count = 0;
  for (const c of champs) {
    if (c.groupe !== groupe) {
      if (countPill) countPill.textContent = String(count);
      groupe = c.groupe;
      count = 0;
      const gKey = (c.k.split(':')[0] || '') + ':' + groupe;
      const isAdvancedDefault = c.k.startsWith('easy:rules.') || c.k.startsWith('bac:');
      const shouldOpen = hasCustomCollapse ? !collapsedSet.has(gKey) : !isAdvancedDefault;
      carte = Object.assign(document.createElement('details'), { className: 'carte groupe-reglages', open: shouldOpen });
      carte.dataset.groupe = groupe;
      const sum = document.createElement('summary');
      sum.append(Object.assign(document.createElement('h2'), { textContent: groupe }));
      countPill = Object.assign(document.createElement('span'), { className: 'compte-pill', textContent: '0' });
      sum.append(countPill);
      carte.append(sum);
      carte.addEventListener('toggle', () => {
        const cur = new Set(Array.isArray(sectionsRepliees) ? sectionsRepliees : []);
        if (carte.open) cur.delete(gKey);
        else cur.add(gKey);
        sectionsRepliees = [...cur];
        localStorage.setItem('sections_repliees', JSON.stringify(sectionsRepliees));
        api('prefs', { collapsedSections: sectionsRepliees }).catch(() => {});
      });
      f.append(carte);
    }
    count++;
    const l = document.createElement('div'); l.className = 'ligne';
    l.dataset.recherche = `${c.libelle} ${c.aide} ${c.k}`.toLowerCase();
    const estSurcharge = !!reglagesProjet && !!c.overridden;
    l.dataset.overridden = estSurcharge ? '1' : '0';
    if (estSurcharge) l.classList.add('est-surcharge');
    const ajouterBadgesPortee = (libEl) => {
      if (!reglagesProjet) return;
      if (estSurcharge) {
        libEl.append(Object.assign(document.createElement('span'), {
          className: 'badge-surcharge',
          textContent: t('ui.settings.badge_overridden')
        }));
        const bReset = Object.assign(document.createElement('button'), {
          type: 'button',
          className: 'mini-btn btn-reset-champ',
          textContent: t('ui.settings.reset_field'),
          title: t('ui.settings.reset_field_title')
        });
        bReset.addEventListener('click', (ev) => {
          ev.preventDefault();
          avecChargement(bReset, async () => {
            const r = await api('reglages', { _project: reglagesProjet, _resetKey: c.k }).catch(e => ({ ok: false, erreurs: [e.message] }));
            if (r.ok) { etatSauve('✓ ' + r.message); await chargerConfig(); sonder(); }
            else toast((r.erreurs || [r.message]).join(' — '), true);
          });
        });
        libEl.append(bReset);
      } else {
        libEl.append(Object.assign(document.createElement('span'), {
          className: 'badge-herite',
          textContent: t('ui.settings.badge_inherited')
        }));
      }
    };
    if (c.type === 'dossiers-map') {
      l.classList.add('ligne-dossiers-map');
      const lib = Object.assign(document.createElement('label'), { textContent: c.libelle });
      ajouterBadgesPortee(lib);
      const widget = construireListeDossiersMap(c, l);
      l.append(lib, widget);
      l.append(Object.assign(document.createElement('p'), { className: 'aide doux', textContent: c.aide }));
      l.append(Object.assign(document.createElement('p'), { className: 'erreur-champ', hidden: true }));
      carte.append(l);
      continue;
    }
    const lib = Object.assign(document.createElement('label'), { textContent: c.libelle }); const el = champ(c); lib.htmlFor = el.id;
    ajouterBadgesPortee(lib);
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
    if (el.type !== 'checkbox' && el.tagName !== 'SELECT') {
      el.addEventListener('input', () => { champsEnCoursEdition.add(c.k); majBandeauNonEnregistre(); });
    }
    el.addEventListener('change', () => enregistrerChamp(el, l));
    carte.append(l);
  }
  if (countPill) countPill.textContent = String(count);
  construireSautsReglages();
  filtrerReglages();
}

// ---- Auto-save ----
function etatSauve(texte, erreur = false) { const s = $('#sauve'); s.textContent = texte; s.dataset.type = erreur ? 'erreur' : 'ok'; }
async function enregistrerChamp(el, ligne) {
  const err = ligne.querySelector('.erreur-champ');
  champsEnCoursEdition.delete(el.dataset.cle);
  majBandeauNonEnregistre();
  etatSauve(t('ui.settings.saving'));
  try {
    const body = { [el.dataset.cle]: el.type === 'checkbox' ? (el.checked ? 'True' : 'False') : el.value };
    if (reglagesProjet) body._project = reglagesProjet;
    const r = await api('reglages', body);
    err.hidden = r.ok; ligne.classList.toggle('refuse', !r.ok);
    if (r.ok) {
      etatSauve('✓ ' + r.message + ' (' + new Date().toLocaleTimeString().slice(0, 5) + ')');
      if (reglagesProjet) { await chargerConfig(); sonder(); }
    } else { err.textContent = r.erreurs.join(' — '); etatSauve(t('ui.settings.save_error'), true); }
  } catch (e) { etatSauve(t('ui.settings.save_failed', { err: e.message }), true); }
}

// ---- Prefs sync, Host Tasks, GitHub Releases Updater, Integrate & Shortcuts ----
function appliquerPrefsUI() {
  ANIME = !animationsReduites && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.body.classList.toggle('densite-compacte', densiteCompacte);
  document.body.classList.toggle('animations-reduites', animationsReduites);
  if ($('#btn-densite-confort')) $('#btn-densite-confort').setAttribute('aria-pressed', String(!densiteCompacte));
  if ($('#btn-densite-compact')) $('#btn-densite-compact').setAttribute('aria-pressed', String(densiteCompacte));
  if ($('#ed-reduced-motion')) $('#ed-reduced-motion').checked = !!animationsReduites;
  if ($('#toggle-curseur')) $('#toggle-curseur').checked = !!voirCurseur;
  if ($('#agent-curseurs')) $('#agent-curseurs').hidden = !voirCurseur;
}

function afficherTachesHote() {
  const cont = $('#liste-taches-hote');
  if ($('#taches-hote-compte')) $('#taches-hote-compte').textContent = String(hostTasksListe.length);
  if (!cont) return;
  if (!hostTasksListe.length) {
    cont.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.settings.tasks_empty') }));
    return;
  }
  cont.replaceChildren(...hostTasksListe.map(task => {
    const box = Object.assign(document.createElement('div'), { className: 'tache-hote-item' });
    const row = Object.assign(document.createElement('div'), { className: 'tache-hote-row' });
    const info = Object.assign(document.createElement('div'), { className: 'tache-hote-info' });
    const nm = Object.assign(document.createElement('strong'), { textContent: task.name });
    const cmd = Object.assign(document.createElement('code'), { textContent: `${task.program}${task.args ? ' ' + task.args : ''}` });
    const pol = Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: task.policy === 'auto' ? 'auto' : 'ask' });
    info.append(nm, cmd, pol);
    if (reglagesProjet) {
      const originKey = task.inherited ? 'ui.settings.task_inherited' : (task.overridden ? 'ui.settings.task_overridden' : 'ui.settings.task_project');
      info.append(Object.assign(document.createElement('span'), {
        className: task.inherited ? 'badge-herite' : 'badge-surcharge',
        textContent: t(originKey)
      }));
    }
    const acts = Object.assign(document.createElement('div'), { className: 'tache-hote-actions' });
    const outPre = Object.assign(document.createElement('pre'), { className: 'tache-test-out', hidden: true });
    const bTest = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.settings.task_test') });
    bTest.addEventListener('click', () => avecChargement(bTest, async () => {
      const payload = { nom: 'tester-tache', tache: task.name };
      if (reglagesProjet) payload.project = reglagesProjet;
      const r = await api('action', payload).catch(e => ({ ok: false, stderr: e.message }));
      const parts = [];
      if (r.exitCode !== undefined && r.exitCode !== null) parts.push(`exit ${r.exitCode}`);
      if (r.stdout) parts.push(r.stdout.trimEnd());
      if (r.stderr) parts.push(r.stderr.trimEnd());
      if (!parts.length && r.message) parts.push(r.message);
      outPre.textContent = parts.join('\n') || '(no output)';
      outPre.hidden = false;
      toast(r.ok ? `${task.name}: OK` : `${task.name}: ERR`, !r.ok);
    }));
    acts.append(bTest);
    if (!reglagesProjet || !task.inherited) {
      const bDel = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn mini-ico btn-suppr-ico',
        textContent: '✕',
        title: t('ui.settings.task_remove'),
        'aria-label': t('ui.settings.task_remove')
      });
      bDel.addEventListener('click', () => {
        confirmerAction(t('ui.settings.task_remove_confirm', { name: task.name }), () => avecChargement(bDel, async () => {
          const payload = { nom: 'supprimer-tache', tache: task.name };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok);
          if (r.ok) { await chargerConfig(); sonder(); }
        }));
      });
      acts.append(bDel);
    }
    row.append(info, acts);
    box.append(row, outPre);
    return box;
  }));
}

function afficherServeursLsp() {
  const confEl = $('#liste-lsp-configures');
  const detEl = $('#liste-lsp-detectes');
  if ($('#lsp-srv-compte')) $('#lsp-srv-compte').textContent = String(lspServersListe.length);

  if (confEl) {
    if (!lspServersListe.length) {
      confEl.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.settings.lsp_empty') }));
    } else {
      confEl.replaceChildren(...lspServersListe.map(srv => {
        const card = Object.assign(document.createElement('div'), {
          className: 'mcp-srv-card' + (!srv.enabled ? ' disabled' : '') + (reglagesProjet && !srv.inherited ? ' est-surcharge' : '')
        });
        const top = Object.assign(document.createElement('div'), { className: 'mcp-srv-top' });
        const ident = Object.assign(document.createElement('div'), { className: 'mcp-srv-ident' });
        ident.append(Object.assign(document.createElement('strong'), { textContent: srv.name }));
        if (Array.isArray(srv.extensions) && srv.extensions.length) {
          ident.append(Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: srv.extensions.join(' ') }));
        }
        if (reglagesProjet) {
          const origKey = srv.inherited ? 'ui.settings.task_inherited' : (srv.overridden ? 'ui.settings.task_overridden' : 'ui.settings.task_project');
          ident.append(Object.assign(document.createElement('span'), {
            className: srv.inherited ? 'badge-herite' : 'badge-surcharge',
            textContent: t(origKey)
          }));
        }

        const acts = Object.assign(document.createElement('div'), { className: 'mcp-srv-acts' });
        const lblEn = Object.assign(document.createElement('label'), { className: 'perm-auto-lbl' });
        const cbEn = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!srv.enabled });
        cbEn.addEventListener('change', async () => {
          const payload = { nom: 'basculer-lsp', name: srv.name, enabled: cbEn.checked };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok);
          if (r.ok) { await chargerConfig(); sonder(); }
        });
        lblEn.append(cbEn, Object.assign(document.createElement('span'), { textContent: t('ui.settings.mcp_enabled') }));

        const outPre = Object.assign(document.createElement('pre'), { className: 'mcp-test-out', hidden: true });
        const bTest = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.settings.mcp_test') });
        bTest.addEventListener('click', () => avecChargement(bTest, async () => {
          const payload = { nom: 'tester-lsp', name: srv.name };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, error: e.message }));
          const msg = r.ok && r.server
            ? t('ui.settings.lsp_test_ok', { name: srv.name, command: r.server.command || srv.command, pid: r.server.pid ?? '-' })
            : (r.error || r.message || 'ERR');
          outPre.textContent = msg;
          outPre.hidden = false;
          toast(msg, !r.ok);
        }));
        acts.append(lblEn, bTest);

        if (!reglagesProjet || !srv.inherited) {
          const isRevert = !!reglagesProjet && !!srv.overridden;
          const bDel = Object.assign(document.createElement('button'), {
            type: 'button',
            className: isRevert ? 'mini-btn' : 'mini-btn mini-ico btn-suppr-ico',
            textContent: isRevert ? t('ui.settings.mcp_revert') : '✕',
            title: isRevert ? t('ui.settings.mcp_revert') : t('ui.settings.mcp_remove'),
            'aria-label': isRevert ? t('ui.settings.mcp_revert') : t('ui.settings.mcp_remove')
          });
          bDel.addEventListener('click', () => {
            const msgKey = isRevert ? 'ui.settings.lsp_revert_confirm' : 'ui.settings.lsp_remove_confirm';
            confirmerAction(t(msgKey, { name: srv.name }), () => avecChargement(bDel, async () => {
              const payload = { nom: 'supprimer-lsp', name: srv.name };
              if (reglagesProjet) payload.project = reglagesProjet;
              const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
              toast(r.message, !r.ok);
              if (r.ok) { await chargerConfig(); sonder(); }
            }));
          });
          acts.append(bDel);
        }

        top.append(ident, acts);
        const cmdTxt = [srv.command, ...(srv.args || [])].filter(Boolean).join(' ');
        const cmdEl = Object.assign(document.createElement('code'), { className: 'mcp-srv-cmd', textContent: cmdTxt });
        card.append(top, cmdEl, outPre);
        return card;
      }));
    }
  }

  if (detEl) {
    if (!detectedLspListe.length) {
      detEl.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.settings.lsp_detected_empty') }));
    } else {
      detEl.replaceChildren(...detectedLspListe.map(d => {
        const card = Object.assign(document.createElement('div'), { className: 'mcp-srv-card mcp-disc-card' });
        const top = Object.assign(document.createElement('div'), { className: 'mcp-srv-top' });
        const ident = Object.assign(document.createElement('div'), { className: 'mcp-srv-ident' });
        ident.append(
          Object.assign(document.createElement('strong'), { textContent: d.name }),
          Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: (d.extensions || []).join(' ') })
        );
        const acts = Object.assign(document.createElement('div'), { className: 'mcp-srv-acts' });
        if (d.alreadyConfigured) {
          acts.append(Object.assign(document.createElement('span'), { className: 'badge-herite', textContent: t('ui.settings.mcp_imported_badge') }));
        } else {
          const bImp = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn principal', textContent: t('ui.settings.lsp_import_btn') });
          bImp.addEventListener('click', () => avecChargement(bImp, async () => {
            const payload = { nom: 'importer-lsp', name: d.name };
            if (reglagesProjet) payload.project = reglagesProjet;
            const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
            toast(r.message, !r.ok);
            if (r.ok) { await chargerConfig(); sonder(); }
          }));
          acts.append(bImp);
        }
        top.append(ident, acts);
        const cmdEl = Object.assign(document.createElement('code'), {
          className: 'mcp-srv-cmd',
          textContent: [d.command, ...(d.args || [])].filter(Boolean).join(' ')
        });
        card.append(top, cmdEl);
        return card;
      }));
    }
  }
}

function formaterTestMcp(r) {
  if (!r || !r.ok) return (r && (r.error || r.message)) || 'Error';
  const header = t('ui.settings.mcp_tools_found', { count: r.count ?? (r.tools ? r.tools.length : 0) });
  const lines = (r.tools || []).map(x => `• ${x.name}${x.description ? ' — ' + x.description : ''}`);
  return [header, ...lines].join('\n');
}

function afficherServeursMcp() {
  const confEl = $('#liste-mcp-configures');
  const discEl = $('#liste-mcp-decouverts');
  const pillsEl = $('#mcp-harness-pills');
  if ($('#mcp-ext-compte')) $('#mcp-ext-compte').textContent = String(mcpServersListe.length);
  const unconfCount = discoveredMcpListe.filter(d => !d.alreadyConfigured).length;
  const discBadge = $('#mcp-disc-compte');
  if (discBadge) {
    discBadge.hidden = unconfCount === 0;
    discBadge.textContent = `+${unconfCount}`;
  }
  const bImportAll = $('#btn-mcp-import-all');
  if (bImportAll) bImportAll.hidden = unconfCount === 0;

  if (confEl) {
    if (!mcpServersListe.length) {
      confEl.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.settings.mcp_empty') }));
    } else {
      confEl.replaceChildren(...mcpServersListe.map(srv => {
        const card = Object.assign(document.createElement('div'), {
          className: 'mcp-srv-card' + (!srv.enabled ? ' disabled' : '') + (reglagesProjet && !srv.inherited ? ' est-surcharge' : '')
        });
        const top = Object.assign(document.createElement('div'), { className: 'mcp-srv-top' });
        const ident = Object.assign(document.createElement('div'), { className: 'mcp-srv-ident' });
        ident.append(
          Object.assign(document.createElement('strong'), { textContent: srv.name }),
          Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: srv.transport || 'stdio' })
        );
        if (reglagesProjet) {
          const origKey = srv.inherited ? 'ui.settings.task_inherited' : (srv.overridden ? 'ui.settings.task_overridden' : 'ui.settings.task_project');
          ident.append(Object.assign(document.createElement('span'), {
            className: srv.inherited ? 'badge-herite' : 'badge-surcharge',
            textContent: t(origKey)
          }));
        }
        if (Array.isArray(srv.envKeys) && srv.envKeys.length) {
          ident.append(Object.assign(document.createElement('span'), {
            className: 'badge-herite',
            textContent: t('ui.settings.mcp_env_keys', { keys: srv.envKeys.join(', ') })
          }));
        }

        const acts = Object.assign(document.createElement('div'), { className: 'mcp-srv-acts' });
        const lblEn = Object.assign(document.createElement('label'), { className: 'perm-auto-lbl' });
        const cbEn = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!srv.enabled });
        cbEn.addEventListener('change', async () => {
          const payload = { nom: 'basculer-mcp', name: srv.name, enabled: cbEn.checked };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok);
          if (r.ok) { await chargerConfig(); sonder(); }
        });
        lblEn.append(cbEn, Object.assign(document.createElement('span'), { textContent: t('ui.settings.mcp_enabled') }));

        const selPol = document.createElement('select');
        for (const [val, key] of [['ask', 'ui.settings.mcp_policy_ask'], ['auto', 'ui.settings.mcp_policy_auto'], ['deny', 'ui.settings.mcp_policy_deny']]) {
          selPol.add(new Option(t(key), val, false, srv.policy === val));
        }
        selPol.addEventListener('change', async () => {
          const payload = { nom: 'basculer-mcp', name: srv.name, policy: selPol.value };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok);
          if (r.ok) { await chargerConfig(); sonder(); }
        });

        const outPre = Object.assign(document.createElement('pre'), { className: 'mcp-test-out', hidden: true });
        const bTest = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.settings.mcp_test') });
        bTest.addEventListener('click', () => avecChargement(bTest, async () => {
          const payload = { nom: 'tester-mcp', name: srv.name };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, error: e.message }));
          outPre.textContent = formaterTestMcp(r);
          outPre.hidden = false;
          toast(r.ok ? `${srv.name}: ${r.count} tool(s)` : `${srv.name}: ${r.error || 'ERR'}`, !r.ok);
        }));

        const rulesBox = Object.assign(document.createElement('div'), { className: 'mcp-srv-rules', hidden: true });
        const bRules = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.settings.mcp_rules_btn') });
        bRules.addEventListener('click', () => { rulesBox.hidden = !rulesBox.hidden; });

        acts.append(lblEn, selPol, bTest, bRules);

        if (!reglagesProjet || !srv.inherited) {
          const isRevert = !!reglagesProjet && !!srv.overridden;
          const bDel = Object.assign(document.createElement('button'), {
            type: 'button',
            className: isRevert ? 'mini-btn' : 'mini-btn mini-ico btn-suppr-ico',
            textContent: isRevert ? t('ui.settings.mcp_revert') : '✕',
            title: isRevert ? t('ui.settings.mcp_revert') : t('ui.settings.mcp_remove'),
            'aria-label': isRevert ? t('ui.settings.mcp_revert') : t('ui.settings.mcp_remove')
          });
          bDel.addEventListener('click', () => {
            const msgKey = isRevert ? 'ui.settings.mcp_revert_confirm' : 'ui.settings.mcp_remove_confirm';
            confirmerAction(t(msgKey, { name: srv.name }), () => avecChargement(bDel, async () => {
              const payload = { nom: 'supprimer-mcp', name: srv.name };
              if (reglagesProjet) payload.project = reglagesProjet;
              const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
              toast(r.message, !r.ok);
              if (r.ok) { await chargerConfig(); sonder(); }
            }));
          });
          acts.append(bDel);
        }

        top.append(ident, acts);
        const cmdTxt = srv.transport === 'http'
          ? srv.url
          : [srv.command, ...(srv.args || [])].filter(Boolean).join(' ');
        const cmdEl = Object.assign(document.createElement('code'), { className: 'mcp-srv-cmd', textContent: cmdTxt });

        const grid = Object.assign(document.createElement('div'), { className: 'mcp-srv-rules-grid' });
        const mkRuleInput = (lblKey, val, type = 'text') => {
          const lb = document.createElement('label');
          lb.append(document.createTextNode(t(lblKey)));
          const inp = Object.assign(document.createElement('input'), { type, value: val });
          lb.append(inp);
          grid.append(lb);
          return inp;
        };
        const inAllow = mkRuleInput('ui.settings.mcp_allow_tools', (srv.allowTools || []).join(', '));
        const inDeny = mkRuleInput('ui.settings.mcp_deny_tools', (srv.denyTools || []).join(', '));
        const inAuto = mkRuleInput('ui.settings.mcp_auto_tools', (srv.autoTools || []).join(', '));
        const inTimeout = mkRuleInput('ui.settings.mcp_timeout', String(srv.timeoutMs || 10000), 'number');
        const foot = Object.assign(document.createElement('div'), { className: 'mcp-form-foot' });
        const bSaveR = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn principal', textContent: t('ui.settings.mcp_save_rules') });
        bSaveR.addEventListener('click', () => avecChargement(bSaveR, async () => {
          const payload = {
            nom: 'basculer-mcp',
            name: srv.name,
            allowTools: inAllow.value,
            denyTools: inDeny.value,
            autoTools: inAuto.value,
            timeoutMs: Number(inTimeout.value) || 10000
          };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok);
          if (r.ok) { await chargerConfig(); sonder(); }
        }));
        foot.append(bSaveR);
        rulesBox.append(grid, foot);

        card.append(top, cmdEl, rulesBox, outPre);
        return card;
      }));
    }
  }

  const presetsEl = $('#liste-mcp-presets');
  const envBadge = $('#mcp-cua-env');
  if (envBadge && computerUseEnvInfo) {
    envBadge.hidden = false;
    if (computerUseEnvInfo.interactiveDesktop) {
      const ocrLabel = computerUseEnvInfo.ocrEngine || t('ui.settings.mcp_cua_ocr_none');
      envBadge.textContent = t('ui.settings.mcp_cua_env_ok', { ocr: ocrLabel });
      envBadge.className = 'badge-mode';
    } else {
      envBadge.textContent = t('ui.settings.mcp_cua_env_headless');
      envBadge.className = 'badge-mode badge-surcharge';
    }
  }
  if (presetsEl) {
    presetsEl.replaceChildren(...computerUsePresetsListe.map(p => {
      const card = Object.assign(document.createElement('div'), { className: 'mcp-srv-card' });
      const top = Object.assign(document.createElement('div'), { className: 'mcp-srv-top' });
      const ident = Object.assign(document.createElement('div'), { className: 'mcp-srv-ident' });
      const catKey = p.category === 'desktop' ? 'ui.settings.mcp_preset_cat_desktop' : 'ui.settings.mcp_preset_cat_browser';
      ident.append(
        Object.assign(document.createElement('strong'), { textContent: p.id }),
        Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: t(catKey) }),
        Object.assign(document.createElement('span'), {
          className: p.available ? 'badge-herite' : 'badge-surcharge',
          textContent: p.available ? t('ui.settings.mcp_preset_ready') : t('ui.settings.mcp_preset_missing', { bin: p.requires || '' }),
          title: p.installHint || ''
        })
      );
      const acts = Object.assign(document.createElement('div'), { className: 'mcp-srv-acts' });
      if (p.alreadyConfigured) {
        acts.append(Object.assign(document.createElement('span'), { className: 'badge-mode badge-proj-ov', textContent: t('ui.settings.mcp_imported_badge') }));
      } else {
        const bAdd = Object.assign(document.createElement('button'), {
          type: 'button',
          className: 'mini-btn principal',
          textContent: t('ui.settings.mcp_preset_add'),
          title: p.installHint || ''
        });
        bAdd.addEventListener('click', () => avecChargement(bAdd, async () => {
          const payload = { nom: 'installer-preset-mcp', id: p.id, policy: 'ask' };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok);
          if (r.ok) { await chargerConfig(); sonder(); }
        }));
        acts.append(bAdd);
      }
      top.append(ident, acts);
      const descEl = Object.assign(document.createElement('p'), { className: 'doux', textContent: t(p.descKey) });
      const cmdTxt = [p.command, ...(p.args || [])].filter(Boolean).join(' ');
      const cmdEl = Object.assign(document.createElement('code'), { className: 'mcp-srv-cmd', textContent: cmdTxt });
      card.append(top, descEl, cmdEl);
      return card;
    }));
  }

  if (pillsEl) {
    const harnesses = [...new Set(discoveredMcpListe.map(d => d.harness).filter(Boolean))];
    if (mcpHarnessFiltre && !harnesses.includes(mcpHarnessFiltre)) mcpHarnessFiltre = '';
    pillsEl.hidden = harnesses.length <= 1;
    if (harnesses.length > 1) {
      const mkPill = (label, val) => {
        const b = Object.assign(document.createElement('button'), {
          type: 'button',
          className: 'mini-btn mcp-harness-pill',
          textContent: label
        });
        b.setAttribute('aria-pressed', String(mcpHarnessFiltre === val));
        b.addEventListener('click', () => { mcpHarnessFiltre = val; afficherServeursMcp(); });
        return b;
      };
      pillsEl.replaceChildren(
        mkPill(`${t('ui.settings.mcp_filter_all')} (${discoveredMcpListe.length})`, ''),
        ...harnesses.map(h => mkPill(`${h} (${discoveredMcpListe.filter(d => d.harness === h).length})`, h))
      );
    }
  }

  if (discEl) {
    const q = ($('#filtre-mcp-decouverts')?.value || '').trim().toLowerCase();
    const filtered = discoveredMcpListe.filter(d => {
      if (mcpHarnessFiltre && d.harness !== mcpHarnessFiltre) return false;
      if (!q) return true;
      return `${d.name} ${d.harness} ${d.command || ''} ${d.url || ''}`.toLowerCase().includes(q);
    });
    if (!filtered.length) {
      discEl.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux', textContent: t('ui.settings.mcp_discovered_empty') }));
    } else {
      discEl.replaceChildren(...filtered.map(d => {
        const card = Object.assign(document.createElement('div'), { className: 'mcp-srv-card' });
        const top = Object.assign(document.createElement('div'), { className: 'mcp-srv-top' });
        const ident = Object.assign(document.createElement('div'), { className: 'mcp-srv-ident' });
        ident.append(
          Object.assign(document.createElement('strong'), { textContent: d.name }),
          Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: d.harness, title: d.sourcePath || '' }),
          Object.assign(document.createElement('span'), { className: 'badge-herite', textContent: d.transport || 'stdio' })
        );
        if (d.projectMatch) {
          ident.append(Object.assign(document.createElement('span'), { className: 'badge-surcharge', textContent: t('ui.settings.mcp_project_match') }));
        }
        const acts = Object.assign(document.createElement('div'), { className: 'mcp-srv-acts' });
        const outPre = Object.assign(document.createElement('pre'), { className: 'mcp-test-out', hidden: true });
        const bTest = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.settings.mcp_test') });
        bTest.addEventListener('click', () => avecChargement(bTest, async () => {
          const payload = { nom: 'tester-mcp', name: d.name };
          if (reglagesProjet) payload.project = reglagesProjet;
          const r = await api('action', payload).catch(e => ({ ok: false, error: e.message }));
          outPre.textContent = formaterTestMcp(r);
          outPre.hidden = false;
          toast(r.ok ? `${d.name}: ${r.count} tool(s)` : `${d.name}: ${r.error || 'ERR'}`, !r.ok);
        }));
        acts.append(bTest);
        if (d.alreadyConfigured) {
          acts.append(Object.assign(document.createElement('span'), { className: 'badge-mode badge-proj-ov', textContent: t('ui.settings.mcp_imported_badge') }));
        } else {
          const bImp = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn principal', textContent: t('ui.settings.mcp_import_btn') });
          bImp.addEventListener('click', () => avecChargement(bImp, async () => {
            const payload = { nom: 'importer-mcp', name: d.name, policy: 'ask' };
            if (reglagesProjet) payload.project = reglagesProjet;
            const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
            toast(r.message, !r.ok);
            if (r.ok) { await chargerConfig(); sonder(); }
          }));
          acts.append(bImp);
        }
        top.append(ident, acts);
        const cmdTxt = d.transport === 'http'
          ? d.url
          : [d.command, ...(d.args || [])].filter(Boolean).join(' ');
        card.append(top, Object.assign(document.createElement('code'), { className: 'mcp-srv-cmd', textContent: cmdTxt }), outPre);
        return card;
      }));
    }
  }
}

function majAffichageUpdate(upd) {
  if (!upd) return;
  dernierUpdate = upd;
  const curVer = upd.currentVersion || appVersion || '';
  if (curVer && !appVersion) appVersion = curVer;
  const avail = !!upd.updateAvailable && !!upd.latestVersion;
  const banner = $('#bandeau-update');
  if (banner) {
    banner.hidden = !avail || updateDismissedVer === upd.latestVersion;
    if (avail) {
      $('#update-banner-txt').textContent = t('ui.upd.banner', { latest: upd.latestVersion, current: curVer || '?' });
      const ln = $('#btn-update-notes');
      if (ln) { ln.hidden = !upd.releaseUrl; if (upd.releaseUrl) ln.href = upd.releaseUrl; }
    }
  }
  if ($('#upd-current-ver')) $('#upd-current-ver').textContent = t('ui.upd.current_version', { ver: curVer || '?' });
  if ($('#upd-status-txt')) {
    $('#upd-status-txt').textContent = upd.error ? upd.error
      : avail ? t('ui.upd.available', { latest: upd.latestVersion })
      : t('ui.upd.up_to_date', { ver: curVer || '?' });
  }
  if ($('#btn-upd-install')) $('#btn-upd-install').hidden = !avail;
  if ($('#upd-notes-link')) {
    $('#upd-notes-link').hidden = !upd.releaseUrl;
    if (upd.releaseUrl) $('#upd-notes-link').href = upd.releaseUrl;
  }
  if ($('#upd-notes-pre')) {
    $('#upd-notes-pre').hidden = !(avail && upd.releaseNotes);
    if (avail && upd.releaseNotes) $('#upd-notes-pre').textContent = upd.releaseNotes;
  }
  if ($('#credits-version') && curVer) $('#credits-version').textContent = t('ui.credits.version_label', { ver: curVer });
  const sumBadge = $('#upd-summary-badge');
  if (sumBadge) {
    sumBadge.classList.toggle('avail', avail);
    sumBadge.textContent = avail
      ? t('ui.upd.badge_new', { latest: upd.latestVersion })
      : `v${curVer || '?'} · ✓ ${t('ui.upd.badge_ok')}`;
  }
  if (avail && $('#carte-mises-a-jour')) $('#carte-mises-a-jour').open = true;
}

async function verifierMiseAJour(btn) {
  const orig = btn ? btn.textContent : '';
  if (btn) btn.textContent = t('ui.upd.checking');
  await avecChargement(btn, async () => {
    try {
      const upd = await api('update/check', {});
      updateDismissedVer = '';
      sessionStorage.removeItem('upd_dismissed');
      sauverPrefs({ dismissedUpdate: null });
      majAffichageUpdate(upd);
      if (upd.error) toast(upd.error, true);
      else if (upd.updateAvailable) toast(t('ui.upd.available', { latest: upd.latestVersion }));
      else toast(t('ui.upd.up_to_date', { ver: upd.currentVersion || appVersion || '?' }));
    } catch (e) { toast(e.message, true); }
  });
  if (btn) btn.textContent = t('ui.upd.check') || orig;
}

async function installerMiseAJour(btn) {
  const execInstall = async () => {
    const box = $('#upd-progress');
    const setStep = (active, state = 'active') => {
      if (!box) return;
      box.hidden = false;
      for (const el of box.querySelectorAll('[data-upd-step]')) {
        const idx = Number(el.dataset.updStep);
        el.classList.remove('done', 'active', 'err');
        if (state === 'done') el.classList.add('done');
        else if (idx < active) el.classList.add('done');
        else if (idx === active) el.classList.add(state);
      }
    };
    await avecChargement(btn, async () => {
      updInstalling = true;
      majGlobalProgress();
      setStep(0, 'active');
      const t1 = setTimeout(() => setStep(1, 'active'), 1800);
      const t2 = setTimeout(() => setStep(2, 'active'), 3600);
      toast(t('ui.upd.installing'));
      try {
        const r = await api('update/install', {});
        clearTimeout(t1); clearTimeout(t2);
        setStep(2, r.ok ? 'done' : 'err');
        toast(r.message || 'OK', !r.ok);
      } catch (e) {
        clearTimeout(t1); clearTimeout(t2);
        setStep(2, 'err');
        toast(e.message, true);
      } finally {
        updInstalling = false;
        majGlobalProgress();
      }
    });
  };
  if (dernierMcp && dernierMcp.enMarche) {
    confirmerAction(t('ui.upd.confirm_running', { latest: (dernierUpdate && dernierUpdate.latestVersion) || '' }), execInstall);
    return;
  }
  await execInstall();
}

let integrerOngletActif = 0;
async function ouvrirModalIntegrer() {
  const modal = $('#modal-integrer'), cont = $('#integrer-blocs');
  if (!modal || !cont) return;
  modal.hidden = false;
  let snips = null;
  try { snips = await api('snippets' + (instancePort ? '?port=' + instancePort : '')); }
  catch {
    const u = (dernierMcp && dernierMcp.lien) || '';
    const s = (dernierMcp && dernierMcp.lienSse) || '';
    const embedUrl = location.origin + location.pathname + '?embed=1&tab=studio';
    snips = {
      mcpUrl: u,
      sseUrl: s,
      claudeDesktop: u ? JSON.stringify({ mcpServers: { 'rebound-mcp': { type: 'http', url: u } } }, null, 2) : '',
      vscode: u ? JSON.stringify({ servers: { 'rebound-mcp': { type: 'http', url: u } } }, null, 2) : '',
      iframeHtml: `<iframe src="${embedUrl}" style="width:100%;height:720px;border:0;border-radius:12px" allow="clipboard-write"></iframe>`,
    };
  }
  const sections = [
    { titre: t('ui.integrate.tab_mcp'), val: snips.mcpUrl || t('ui.session.link_pending'), vide: !snips.mcpUrl },
    { titre: t('ui.integrate.tab_claude'), val: snips.claudeDesktop || t('ui.session.link_pending'), vide: !snips.claudeDesktop },
    { titre: t('ui.integrate.tab_vscode'), val: snips.vscode || t('ui.session.link_pending'), vide: !snips.vscode },
    { titre: t('ui.integrate.tab_sse'), val: snips.sseUrl || t('ui.session.link_pending'), vide: !snips.sseUrl },
    { titre: t('ui.integrate.tab_iframe'), val: snips.iframeHtml || '', vide: !snips.iframeHtml },
  ];
  if (integrerOngletActif >= sections.length) integrerOngletActif = 0;

  const tabsRow = Object.assign(document.createElement('div'), { className: 'integrer-tabs', role: 'tablist' });
  const card = Object.assign(document.createElement('div'), { className: 'integrer-item' });
  const top = Object.assign(document.createElement('div'), { className: 'integrer-entete' });
  const titleEl = document.createElement('strong');
  const bCopy = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn principal', textContent: t('ui.integrate.copy') });
  const pre = Object.assign(document.createElement('pre'), { className: 'integrer-pre' });
  top.append(titleEl, bCopy);
  card.append(top, pre);

  const afficherTab = idx => {
    integrerOngletActif = idx;
    const sec = sections[idx];
    for (const [i, btn] of [...tabsRow.children].entries()) btn.setAttribute('aria-selected', String(i === idx));
    titleEl.textContent = sec.titre;
    pre.textContent = sec.val;
    bCopy.disabled = sec.vide;
  };
  bCopy.addEventListener('click', async () => {
    const sec = sections[integrerOngletActif];
    if (!sec || sec.vide) return;
    try { await navigator.clipboard.writeText(sec.val); animerCopie(bCopy); toast(t('ui.session.connect_copied')); }
    catch { toast(t('ui.studio.copy_failed'), true); }
  });
  tabsRow.replaceChildren(...sections.map((sec, idx) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', role: 'tab', className: 'integrer-tab-btn', textContent: sec.titre });
    b.addEventListener('click', () => afficherTab(idx));
    return b;
  }));
  cont.replaceChildren(tabsRow, card);
  afficherTab(integrerOngletActif);
}

function setFiltreAppels(mode, memoriser = true) {
  filtreAppelsMode = ['all', 'errors', 'read', 'write'].includes(mode) ? mode : 'all';
  localStorage.setItem('seance_filtre_appels', filtreAppelsMode);
  if (memoriser) sauverPrefs({ callsFilter: filtreAppelsMode });
  $('#appels-tous')?.setAttribute('aria-pressed', String(filtreAppelsMode === 'all'));
  $('#appels-erreurs')?.setAttribute('aria-pressed', String(filtreAppelsMode === 'errors'));
  $('#appels-lecture')?.setAttribute('aria-pressed', String(filtreAppelsMode === 'read'));
  $('#appels-ecriture')?.setAttribute('aria-pressed', String(filtreAppelsMode === 'write'));
  if (dernierMcp) afficherAppelsFiltres(dernierMcp.derniers || []);
}

// ---- Startup ----
let themeBranche = false, langueBranche = false, prefsInitialisees = false, scopeBranche = false;
function majBarrePorteeReglages(cfg) {
  reglagesProjetsListe = Array.isArray(cfg.projects) ? cfg.projects : [];
  const isProj = cfg.scope === 'project' && !!cfg.project;
  if (isProj) reglagesProjet = cfg.project;
  const sel = $('#select-scope-projet');
  if (sel) {
    sel.replaceChildren();
    sel.add(new Option(t('ui.settings.scope_global'), '', false, !isProj));
    for (const p of reglagesProjetsListe) {
      const ovTxt = p.overrideCount > 0 ? ` (⚙ ${p.overrideCount})` : '';
      const slugTxt = p.slug ? ` /${p.slug}` : '';
      sel.add(new Option(`${p.name}${slugTxt}${ovTxt}`, p.path, false, isProj && normPath(p.path) === normPath(reglagesProjet)));
    }
  }
  const pill = $('#scope-override-pill');
  if (pill) {
    pill.hidden = !isProj;
    if (isProj) {
      const n = Number(cfg.overrideCount || 0);
      pill.textContent = n > 0 ? t('ui.settings.scope_overrides_count', { count: n }) : t('ui.settings.scope_overrides_none');
      pill.classList.toggle('badge-proj-ov', n > 0);
    }
  }
  if ($('#scope-hint')) {
    $('#scope-hint').textContent = t(isProj ? 'ui.settings.scope_hint_project' : 'ui.settings.scope_hint_global');
  }
  if ($('#wrap-filtre-modifies')) $('#wrap-filtre-modifies').hidden = !isProj;
  if ($('#btn-reset-all-projet')) {
    $('#btn-reset-all-projet').hidden = !isProj || Number(cfg.overrideCount || 0) === 0;
  }
  if ($('#reglages-project-tools')) $('#reglages-project-tools').hidden = false;
  if ($('#reglages-clone')) $('#reglages-clone').hidden = !isProj;
  const inheritBtn = document.querySelector('[data-preset="inherit"]');
  if (inheritBtn) inheritBtn.hidden = !isProj;
  const cloneSel = $('#select-clone-projet');
  if (cloneSel) {
    cloneSel.replaceChildren();
    cloneSel.add(new Option(t('ui.settings.clone_placeholder'), ''));
    for (const p of reglagesProjetsListe) {
      if (isProj && normPath(p.path) === normPath(reglagesProjet)) continue;
      if (p.overrideCount > 0) {
        cloneSel.add(new Option(`${p.name} (⚙ ${p.overrideCount})`, p.path));
      }
    }
    if ($('#btn-clone-projet')) $('#btn-clone-projet').disabled = cloneSel.options.length <= 1;
  }
  if (!scopeBranche) {
    scopeBranche = true;
    sel?.addEventListener('change', async () => {
      reglagesProjet = sel.value || '';
      filtreModifiesSeulement = false;
      if ($('#cb-filtre-modifies')) $('#cb-filtre-modifies').checked = false;
      await chargerConfig();
    });
    $('#cb-filtre-modifies')?.addEventListener('change', ev => {
      filtreModifiesSeulement = !!ev.currentTarget.checked;
      filtrerReglages();
    });
    $('#btn-reset-all-projet')?.addEventListener('click', () => {
      if (!reglagesProjet) return;
      confirmerAction(t('ui.settings.reset_all_confirm', { name: nomDossier(reglagesProjet) }), async () => {
        const r = await api('reglages', { _project: reglagesProjet, _resetAll: true }).catch(e => ({ ok: false, erreurs: [e.message] }));
        if (r.ok) { etatSauve('✓ ' + r.message); await chargerConfig(); sonder(); }
        else toast((r.erreurs || [r.message]).join(' — '), true);
      });
    });
    for (const b of document.querySelectorAll('[data-preset]')) {
      b.addEventListener('click', () => {
        const preset = b.dataset.preset;
        if (preset === 'inherit' && !reglagesProjet) return;
        const runPreset = () => avecChargement(b, async () => {
          const body = reglagesProjet ? { _project: reglagesProjet, _preset: preset } : { _preset: preset };
          const r = await api('reglages', body).catch(e => ({ ok: false, erreurs: [e.message] }));
          if (r.ok) { etatSauve('✓ ' + r.message); await chargerConfig(); sonder(); }
          else toast((r.erreurs || [r.message]).join(' — '), true);
        });
        if (preset === 'unrestricted') {
          confirmerAction(t('ui.settings.preset_unrestricted_confirm'), runPreset);
          return;
        }
        runPreset();
      });
    }
    $('#btn-clone-projet')?.addEventListener('click', () => {
      const src = ($('#select-clone-projet')?.value || '').trim();
      if (!reglagesProjet || !src) return;
      const b = $('#btn-clone-projet');
      avecChargement(b, async () => {
        const r = await api('reglages', { _project: reglagesProjet, _cloneFrom: src }).catch(e => ({ ok: false, erreurs: [e.message] }));
        if (r.ok) { etatSauve('✓ ' + r.message); await chargerConfig(); sonder(); }
        else toast((r.erreurs || [r.message]).join(' — '), true);
      });
    });
  }
}

async function chargerConfig() {
  const endpoint = reglagesProjet ? `config?project=${encodeURIComponent(reglagesProjet)}` : 'config';
  const cfg = await api(endpoint);
  appVersion = cfg.version || appVersion || '';
  aFfmpeg = cfg.ffmpeg;
  if (!URL_LANG && cfg.langue) { langue = cfg.langue; localStorage.setItem('langue', langue); }
  if (Array.isArray(cfg.favoris)) {
    favorisDossiers = cfg.favoris;
    localStorage.setItem('dossiers_favoris', JSON.stringify(favorisDossiers));
  }
  if (cfg.prefs) {
    const p = cfg.prefs;
    if (!prefsInitialisees) {
      prefsInitialisees = true;
      if (!URL_TAB && typeof p.activeTab === 'string' && ORDRE_ONGLETS.includes(p.activeTab)) {
        localStorage.setItem('onglet', p.activeTab);
        ouvrirOnglet(p.activeTab, false);
      }
      if (!URL_INSTANCE && typeof p.selectedPort === 'number' && p.selectedPort > 0) {
        instancePort = p.selectedPort;
        localStorage.setItem('instance_port', String(instancePort));
      }
    }
    if (!URL_DENSITY && typeof p.density === 'string') {
      densiteCompacte = p.density === 'compact';
      localStorage.setItem('densite', densiteCompacte ? 'compact' : 'comfort');
    }
    if (typeof p.reducedMotion === 'boolean') {
      animationsReduites = p.reducedMotion;
      localStorage.setItem('reduced_motion', animationsReduites ? '1' : '0');
    }
    if (typeof p.studioMulti === 'boolean') {
      vueMultiPref = p.studioMulti;
      localStorage.setItem('studio_vue_multi', vueMultiPref ? '1' : '0');
    }
    if (typeof p.studioMultiLayout === 'string' && ['grid', 'cols', 'rows'].includes(p.studioMultiLayout)) {
      vueMultiLayout = p.studioMultiLayout;
      localStorage.setItem('studio_multi_layout', vueMultiLayout);
    }
    if (typeof p.studioMultiActiveOnly === 'boolean') {
      vueMultiActifsSeulement = p.studioMultiActiveOnly;
      localStorage.setItem('studio_multi_actifs', vueMultiActifsSeulement ? '1' : '0');
    }
    if (typeof p.showTree === 'boolean') {
      voirArbre = p.showTree;
      localStorage.setItem('studio_arbre', voirArbre ? '1' : '0');
    }
    if (typeof p.showTerminal === 'boolean') {
      voirTerminal = p.showTerminal;
      localStorage.setItem('studio_terminal', voirTerminal ? '1' : '0');
    }
    if (typeof p.showInspector === 'boolean') {
      voirFil = p.showInspector;
      localStorage.setItem('studio_fil', voirFil ? '1' : '0');
    }
    if (typeof p.showCursor === 'boolean') {
      voirCurseur = p.showCursor;
      localStorage.setItem('studio_curseur', voirCurseur ? '1' : '0');
    }
    if (typeof p.studioSpeed === 'number' && Number.isFinite(p.studioSpeed)) {
      vitesseStudio = p.studioSpeed;
      localStorage.setItem('studio_vitesse', String(vitesseStudio));
    }
    if (p.editorMode === 'code' || p.editorMode === 'diff') {
      modeEditeur = p.editorMode;
      localStorage.setItem('studio_mode', modeEditeur);
    }
    if (typeof p.editorWrap === 'boolean') {
      wrapEditeur = p.editorWrap;
      localStorage.setItem('studio_wrap', wrapEditeur ? '1' : '0');
    }
    if (typeof p.editorFontSize === 'number' && Number.isFinite(p.editorFontSize)) {
      taillePoliceEd = Math.max(10, Math.min(20, p.editorFontSize));
      localStorage.setItem('studio_font', String(taillePoliceEd));
    }
    if (typeof p.cameraRatio === 'string' && ['auto', '16:9', '9:16'].includes(p.cameraRatio)) {
      ratioCamera = p.cameraRatio;
      localStorage.setItem('studio_ratio', ratioCamera);
    }
    if (typeof p.inspectorTab === 'string' && ['apercu', 'activite', 'changements'].includes(p.inspectorTab)) {
      ongletInspecteur = p.inspectorTab;
      localStorage.setItem('studio_insp', ongletInspecteur);
    }
    if (typeof p.previewViewport === 'string' && ['desktop', 'tablet', 'mobile'].includes(p.previewViewport)) {
      viewportApercu = p.previewViewport;
      localStorage.setItem('studio_vp', viewportApercu);
    }
    if (typeof p.treeWidth === 'string' && /^\d+(?:\.\d+)?px$/.test(p.treeWidth)) {
      localStorage.setItem('studio_arbre_w', p.treeWidth);
    }
    if (typeof p.inspectorWidth === 'string' && /^\d+(?:\.\d+)?px$/.test(p.inspectorWidth)) {
      localStorage.setItem('studio_fil_w', p.inspectorWidth);
    }
    if (typeof p.terminalHeight === 'string' && /^\d+(?:\.\d+)?px$/.test(p.terminalHeight)) {
      localStorage.setItem('studio_term_h', p.terminalHeight);
    }
    if (typeof p.treeModifiedOnly === 'boolean') {
      setFiltreArbreModifies(p.treeModifiedOnly, false);
    }
    if (typeof p.callsFilter === 'string' && ['all', 'errors', 'read', 'write'].includes(p.callsFilter)) {
      setFiltreAppels(p.callsFilter, false);
    }
    if (Array.isArray(p.collapsedSections)) {
      sectionsRepliees = p.collapsedSections;
      localStorage.setItem('sections_repliees', JSON.stringify(sectionsRepliees));
    }
    if (typeof p.dismissedUpdate === 'string') {
      updateDismissedVer = p.dismissedUpdate;
      sessionStorage.setItem('upd_dismissed', updateDismissedVer);
    }
  }
  appliquerPrefsUI();
  majDispositionStudio();
  majVueMultiUI(false);
  hostTasksListe = Array.isArray(cfg.hostTasks) ? cfg.hostTasks : [];
  mcpServersListe = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [];
  discoveredMcpListe = Array.isArray(cfg.discoveredMcpServers) ? cfg.discoveredMcpServers : [];
  computerUsePresetsListe = Array.isArray(cfg.computerUsePresets) ? cfg.computerUsePresets : [];
  computerUseEnvInfo = cfg.computerUseEnv || null;
  lspServersListe = Array.isArray(cfg.lspServers) ? cfg.lspServers : [];
  detectedLspListe = Array.isArray(cfg.detectedLspServers) ? cfg.detectedLspServers : [];

  for (const b of document.querySelectorAll('[data-lang-choice]')) {
    b.setAttribute('aria-pressed', String(b.dataset.langChoice === langue));
  }
  if (!langueBranche) {
    langueBranche = true;
    for (const b of document.querySelectorAll('[data-lang-choice]')) {
      b.addEventListener('click', async () => {
        const next = b.dataset.langChoice;
        if (!next || next === langue) return;
        langue = next; localStorage.setItem('langue', langue); appliquerTextes();
        try { await api('langue', { langue }); await Promise.all([chargerConfig(), sonder()]); }
        catch (e) { toast(e.message, true); }
      });
    }
  }
  const themeChoisi = (URL_THEME && cfg.themes.some(th => th.id === URL_THEME)) ? URL_THEME : cfg.theme;
  const sel = $('#theme'); sel.replaceChildren();
  for (const th of cfg.themes) sel.add(new Option(th.nom, th.id, false, th.id === themeChoisi));
  appliquerTheme(themeChoisi);
  if (!themeBranche) { themeBranche = true; sel.addEventListener('change', () => { appliquerTheme(sel.value); api('theme', { id: sel.value }).catch(e => toast(e.message, true)); }); }
  $('#recents').replaceChildren(...cfg.recents.map(r => new Option(r)));
  majPucesRecents(cfg.recents);
  majBarrePorteeReglages(cfg);
  construireFormulaire(cfg.champs);
  afficherServeursMcp();
  afficherServeursLsp();
  afficherTachesHote();
  if (cfg.update) majAffichageUpdate(cfg.update);
  appliquerTextes();
  majBarrePorteeReglages(cfg);
  afficherServeursMcp();
  afficherServeursLsp();
}
(async () => {
  try {
    appliquerPrefsUI();
    majDispositionStudio();
    const setDensite = compact => {
      if (densiteCompacte === compact) return;
      densiteCompacte = compact;
      localStorage.setItem('densite', densiteCompacte ? 'compact' : 'comfort');
      appliquerPrefsUI();
      api('prefs', { density: densiteCompacte ? 'compact' : 'comfort' }).catch(() => {});
    };
    $('#btn-densite-confort')?.addEventListener('click', () => setDensite(false));
    $('#btn-densite-compact')?.addEventListener('click', () => setDensite(true));
    $('#inst-single-label')?.addEventListener('click', () => ouvrirOnglet('lancer'));
    $('#studio-reset-panes')?.addEventListener('click', () => {
      localStorage.removeItem('studio_arbre_w');
      localStorage.removeItem('studio_fil_w');
      localStorage.removeItem('studio_term_h');
      const sh = $('#studio-shell');
      if (sh) {
        sh.style.removeProperty('--arbre-w');
        sh.style.removeProperty('--fil-w');
        sh.style.removeProperty('--term-h');
      }
      voirArbre = true; voirTerminal = true; voirFil = true;
      for (const st of multiStates.values()) st.panes = { tree: null, term: null, insp: null };
      localStorage.setItem('studio_arbre', '1');
      localStorage.setItem('studio_terminal', '1');
      localStorage.setItem('studio_fil', '1');
      majDispositionStudio();
      sauverPrefs({ treeWidth: null, inspectorWidth: null, terminalHeight: null, showTree: true, showTerminal: true, showInspector: true });
      if ($('#studio-menu-pop')) $('#studio-menu-pop').hidden = true;
      $('#studio-menu-btn')?.setAttribute('aria-expanded', 'false');
    });
    $('#select-instance')?.addEventListener('change', ev => {
      const nextPort = Number(ev.currentTarget.value || '0');
      if (!nextPort || nextPort === instancePort) return;
      instancePort = nextPort;
      localStorage.setItem('instance_port', String(instancePort));
      sauverPrefs({ selectedPort: instancePort });
      sessionFiltre = '';
      resetVueStudio();
      sonder();
      sonderScene();
    });
    $('#studio-vue-solo')?.addEventListener('click', () => basculerVueMulti(false));
    $('#studio-vue-multi')?.addEventListener('click', () => basculerVueMulti(true));
    for (const b of document.querySelectorAll('[data-multi-layout]')) {
      b.addEventListener('click', () => {
        const next = b.dataset.multiLayout;
        vueMultiLayout = ['grid', 'cols', 'rows'].includes(next) ? next : 'grid';
        localStorage.setItem('studio_multi_layout', vueMultiLayout);
        sauverPrefs({ studioMultiLayout: vueMultiLayout });
        majVueMultiUI(false);
      });
    }
    $('#studio-multi-actifs')?.addEventListener('click', () => {
      vueMultiActifsSeulement = !vueMultiActifsSeulement;
      localStorage.setItem('studio_multi_actifs', vueMultiActifsSeulement ? '1' : '0');
      sauverPrefs({ studioMultiActiveOnly: vueMultiActifsSeulement });
      majVueMultiUI(false);
      rendreGrilleMulti(false);
    });
    $('#ed-reduced-motion')?.addEventListener('change', ev => {
      animationsReduites = !!ev.currentTarget.checked;
      localStorage.setItem('reduced_motion', animationsReduites ? '1' : '0');
      appliquerPrefsUI();
      api('prefs', { reducedMotion: animationsReduites }).catch(() => {});
    });
    $('#kpi-ouvrir-dos')?.addEventListener('click', ev => {
      const dos = dernierMcp && dernierMcp.dossier;
      if (!dos) return;
      avecChargement(ev.currentTarget, async () => {
        const r = await api('action', { nom: 'ouvrir-dossier', dossier: dos }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
      });
    });
    const basculerTousGroupes = open => {
      for (const d of document.querySelectorAll('[data-panneau="reglages"] details.groupe-reglages')) d.open = open;
    };
    $('#btn-reglages-deplier')?.addEventListener('click', () => basculerTousGroupes(true));
    $('#btn-reglages-replier')?.addEventListener('click', () => basculerTousGroupes(false));
    for (const id of ['#tache-nom', '#tache-prog', '#tache-args']) {
      $(id)?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#btn-ajouter-tache')?.click(); } });
    }
    $('#btn-raccourcis')?.addEventListener('click', () => { if ($('#modal-raccourcis')) $('#modal-raccourcis').hidden = false; });
    $('#raccourcis-fermer')?.addEventListener('click', () => { if ($('#modal-raccourcis')) $('#modal-raccourcis').hidden = true; });
    $('#modal-raccourcis')?.addEventListener('click', ev => { if (ev.target === $('#modal-raccourcis')) $('#modal-raccourcis').hidden = true; });
    $('#btn-integrer')?.addEventListener('click', ouvrirModalIntegrer);
    $('#integrer-fermer')?.addEventListener('click', () => { if ($('#modal-integrer')) $('#modal-integrer').hidden = true; });
    $('#modal-integrer')?.addEventListener('click', ev => { if (ev.target === $('#modal-integrer')) $('#modal-integrer').hidden = true; });
    $('#btn-update-dismiss')?.addEventListener('click', () => {
      updateDismissedVer = (dernierUpdate && dernierUpdate.latestVersion) || 'dismissed';
      sessionStorage.setItem('upd_dismissed', updateDismissedVer);
      sauverPrefs({ dismissedUpdate: updateDismissedVer });
      if ($('#bandeau-update')) $('#bandeau-update').hidden = true;
    });
    $('#btn-update-install')?.addEventListener('click', ev => installerMiseAJour(ev.currentTarget));
    $('#btn-upd-install')?.addEventListener('click', ev => installerMiseAJour(ev.currentTarget));
    $('#btn-upd-check')?.addEventListener('click', ev => verifierMiseAJour(ev.currentTarget));
    $('#btn-ajouter-tache')?.addEventListener('click', () => {
      const b = $('#btn-ajouter-tache');
      const name = ($('#tache-nom')?.value || '').trim();
      const program = ($('#tache-prog')?.value || '').trim();
      const args = ($('#tache-args')?.value || '').trim();
      const policy = $('#tache-auto')?.checked ? 'auto' : 'ask';
      avecChargement(b, async () => {
        const payload = { nom: 'ajouter-tache', name, program, args, policy };
        if (reglagesProjet) payload.project = reglagesProjet;
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
        if (r.ok) {
          if ($('#tache-nom')) $('#tache-nom').value = '';
          if ($('#tache-prog')) $('#tache-prog').value = '';
          if ($('#tache-args')) $('#tache-args').value = '';
          await chargerConfig();
          sonder();
        }
      });
    });

    // External MCP servers controls
    $('#filtre-mcp-decouverts')?.addEventListener('input', afficherServeursMcp);
    $('#btn-mcp-rescan')?.addEventListener('click', () => avecChargement($('#btn-mcp-rescan'), async () => {
      await chargerConfig();
    }));
    $('#btn-mcp-import-all')?.addEventListener('click', () => {
      const b = $('#btn-mcp-import-all');
      const names = discoveredMcpListe.filter(d => !d.alreadyConfigured && (!mcpHarnessFiltre || d.harness === mcpHarnessFiltre)).map(d => d.name);
      if (!names.length) return;
      avecChargement(b, async () => {
        const payload = { nom: 'importer-mcp', names, policy: 'ask' };
        if (reglagesProjet) payload.project = reglagesProjet;
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
        if (r.ok) { await chargerConfig(); sonder(); }
      });
    });
    const setMcpAddTab = (tab) => {
      const isJson = tab === 'json';
      $('#tab-mcp-form')?.setAttribute('aria-pressed', String(!isJson));
      $('#tab-mcp-json')?.setAttribute('aria-pressed', String(isJson));
      if ($('#pane-mcp-form')) $('#pane-mcp-form').hidden = isJson;
      if ($('#pane-mcp-json')) $('#pane-mcp-json').hidden = !isJson;
    };
    $('#tab-mcp-form')?.addEventListener('click', () => setMcpAddTab('form'));
    $('#tab-mcp-json')?.addEventListener('click', () => setMcpAddTab('json'));
    $('#mcp-in-transport')?.addEventListener('change', () => {
      const isHttp = $('#mcp-in-transport').value === 'http';
      if ($('#mcp-stdio-fields')) $('#mcp-stdio-fields').hidden = isHttp;
      if ($('#mcp-http-fields')) $('#mcp-http-fields').hidden = !isHttp;
      if ($('#mcp-in-env')) $('#mcp-in-env').hidden = isHttp;
      if ($('#mcp-in-headers')) $('#mcp-in-headers').hidden = !isHttp;
    });
    $('#btn-mcp-save-form')?.addEventListener('click', () => {
      const b = $('#btn-mcp-save-form');
      const payload = {
        nom: 'enregistrer-mcp',
        name: ($('#mcp-in-name')?.value || '').trim(),
        transport: $('#mcp-in-transport')?.value || 'stdio',
        command: ($('#mcp-in-cmd')?.value || '').trim(),
        args: ($('#mcp-in-args')?.value || '').trim(),
        cwd: ($('#mcp-in-cwd')?.value || '').trim(),
        url: ($('#mcp-in-url')?.value || '').trim(),
        policy: $('#mcp-in-policy')?.value || 'ask',
        timeoutMs: Number($('#mcp-in-timeout')?.value) || 10000,
        allowTools: ($('#mcp-in-allow')?.value || '').trim(),
        denyTools: ($('#mcp-in-deny')?.value || '').trim(),
        autoTools: ($('#mcp-in-auto')?.value || '').trim(),
        env: $('#mcp-in-env')?.value || '',
        headers: $('#mcp-in-headers')?.value || '',
        enabled: true
      };
      if (reglagesProjet) payload.project = reglagesProjet;
      avecChargement(b, async () => {
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
        if (r.ok) {
          for (const id of ['#mcp-in-name', '#mcp-in-cmd', '#mcp-in-args', '#mcp-in-cwd', '#mcp-in-url', '#mcp-in-allow', '#mcp-in-deny', '#mcp-in-auto', '#mcp-in-env', '#mcp-in-headers']) {
            if ($(id)) $(id).value = '';
          }
          await chargerConfig();
          sonder();
        }
      });
    });
    $('#btn-mcp-import-json')?.addEventListener('click', () => {
      const b = $('#btn-mcp-import-json');
      const raw = ($('#mcp-in-json')?.value || '').trim();
      const policy = $('#mcp-json-policy')?.value || 'ask';
      const payload = { nom: 'importer-mcp-json', raw, policy };
      if (reglagesProjet) payload.project = reglagesProjet;
      avecChargement(b, async () => {
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
        if (r.ok) {
          if ($('#mcp-in-json')) $('#mcp-in-json').value = '';
          await chargerConfig();
          sonder();
        }
      });
    });

    $('#btn-lsp-save')?.addEventListener('click', () => {
      const b = $('#btn-lsp-save');
      const payload = {
        nom: 'enregistrer-lsp',
        name: ($('#lsp-in-name')?.value || '').trim(),
        command: ($('#lsp-in-cmd')?.value || '').trim(),
        args: ($('#lsp-in-args')?.value || '').trim(),
        extensions: ($('#lsp-in-ext')?.value || '').trim(),
        languageIds: ($('#lsp-in-lang')?.value || '').trim(),
        cwd: ($('#lsp-in-cwd')?.value || '').trim(),
        timeoutMs: Number($('#lsp-in-timeout')?.value) || 12000,
        enabled: true
      };
      if (reglagesProjet) payload.project = reglagesProjet;
      avecChargement(b, async () => {
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
        if (r.ok) {
          for (const id of ['#lsp-in-name', '#lsp-in-cmd', '#lsp-in-args', '#lsp-in-ext', '#lsp-in-lang', '#lsp-in-cwd']) {
            if ($(id)) $(id).value = '';
          }
          await chargerConfig();
          sonder();
        }
      });
    });

    // Drag & Drop folder onto window (loads Launch folder without auto-starting)
    let dragDepth = 0;
    addEventListener('dragenter', ev => {
      if (!ev.dataTransfer) return;
      dragDepth++;
      if ($('#drop-overlay')) $('#drop-overlay').hidden = false;
    });
    addEventListener('dragover', ev => { if (ev.dataTransfer) ev.preventDefault(); });
    addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 && $('#drop-overlay')) $('#drop-overlay').hidden = true;
    });
    addEventListener('drop', ev => {
      ev.preventDefault();
      dragDepth = 0;
      if ($('#drop-overlay')) $('#drop-overlay').hidden = true;
      const dt = ev.dataTransfer;
      if (!dt) return;
      const txt = (dt.getData && (dt.getData('text/plain') || dt.getData('text/uri-list'))) || '';
      const f = dt.files && dt.files[0];
      let chemin = '';
      if (f && f.path) chemin = f.path;
      else if (txt && !/^https?:/i.test(txt.trim())) chemin = txt.trim().replace(/^file:\/\/\//i, '').replace(/\//g, '\\').replace(/^"|"$/g, '');
      if (chemin) {
        if ($('#perm-dos')) {
          $('#perm-dos').value = chemin;
          $('#perm-dos').dispatchEvent(new Event('change'));
        }
        ouvrirOnglet('lancer');
        toast(nomDossier(chemin));
      } else if (f) {
        ouvrirOnglet('lancer');
        $('#perm-dos')?.focus();
      }
    });

    $('#ed-chercher').addEventListener('click', ouvrirRechercheEditeur);
    $('#ed-recherche-fermer').addEventListener('click', fermerRechercheEditeur);
    let edRechTm = null;
    $('#ed-recherche-input').addEventListener('input', () => { clearTimeout(edRechTm); edRechTm = setTimeout(lancerRechercheEditeur, 120); });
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
    $('#appels-tous')?.addEventListener('click', () => setFiltreAppels('all'));
    $('#appels-erreurs')?.addEventListener('click', () => setFiltreAppels('errors'));
    $('#appels-lecture')?.addEventListener('click', () => setFiltreAppels('read'));
    $('#appels-ecriture')?.addEventListener('click', () => setFiltreAppels('write'));
    $('#filtre-appels').addEventListener('input', () => { if (dernierMcp) afficherAppelsFiltres(dernierMcp.derniers || []); });
    $('#filtre-appels').addEventListener('keydown', e => {
      if (e.key === 'Escape' && e.currentTarget.value) {
        e.currentTarget.value = '';
        if (dernierMcp) afficherAppelsFiltres(dernierMcp.derniers || []);
      }
    });

    TEXTES = await fetch('./textes.json').then(r => r.json());
    await chargerConfig(); await sonder(); setInterval(() => { if (!document.hidden) sonder(); }, 4000);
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
      if (!vueMultiActive) await declencherSondeScene();
      const actif = $('#zone-studio').classList.contains('travaille') || enJeu;
      if (actif) dernierActifTs = Date.now();
      const reposMs = Date.now() - dernierActifTs;
      const surStudio = ongletActuel === 'studio';
      const delai = (!surStudio || vueMultiActive) ? 3000 : (actif ? 400 : (reposMs > 15000 ? 2000 : 1000));
      sceneTimer = setTimeout(boucleScene, delai);
    };
    boucleScene();

    const boucleMulti = async () => {
      if (document.hidden) { multiTimer = null; return; }
      let actif = false;
      if (ongletActuel === 'studio' && instancesConnues.length >= 2) {
        try { actif = await sonderMultiMaintenant(); } catch {}
      }
      const delai = vueMultiActive
        ? (actif ? 600 : 1600)
        : (ongletActuel === 'studio' && instancesConnues.length >= 2 ? 3500 : 4000);
      multiTimer = setTimeout(boucleMulti, delai);
    };
    boucleMulti();

    const boucleDirect = async () => {
      if (document.hidden) { directTimer = null; return; }
      let actif = false;
      if (!vueMultiActive) {
        try {
          const mcpData = await fetchMcpLatest();
          const res = mcpData ? afficherDirect(mcpData) : null;
          actif = !!(res && res.actif);
          if (actif) dernierActifTs = Date.now();
          if (res && res.nouveauxAppels) { dernierActifTs = Date.now(); declencherSondeScene(); }
        } catch {}
      }
      const reposMs = Date.now() - dernierActifTs;
      const delai = vueMultiActive ? 2500 : (actif ? 350 : (reposMs > 15000 ? 2500 : 1200));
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
        if (!multiTimer) boucleMulti();
      }
    });
  } catch (e) {
    $('#connexion').hidden = false; $('#connexion').textContent = t('ui.banner.connect_failed', { err: e.message });
  }
})();
