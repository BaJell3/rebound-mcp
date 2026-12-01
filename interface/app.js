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
let filtreAppelsMode = 'all';
const appelsOuverts = new Set();
let appVersion = '';
let dernierUpdate = null;
let updateDismissedVer = sessionStorage.getItem('upd_dismissed') || '';
let densiteCompacte = URL_DENSITY ? URL_DENSITY === 'compact' : localStorage.getItem('densite') === 'compact';
let animationsReduites = localStorage.getItem('reduced_motion') === '1';
let confirmCallback = null;
let hostTasksListe = [];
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
function badgeSessionHtml(id) {
  const s = infoSession(id);
  return s ? `<span class="sess-tag" style="--sess-c:${s.couleur}">${s.label}</span>` : '';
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
function spawnTrailSpark(x, y, couleur = '', scale = 1) {
  if (!ANIME || document.hidden || animationsReduites) return;
  const zone = $('#zone-studio');
  if (!zone) return;
  let trail = zone.querySelector('.curseur-trainee-layer');
  if (!trail) {
    trail = document.createElement('div');
    trail.className = 'curseur-trainee-layer';
    trail.setAttribute('aria-hidden', 'true');
    zone.append(trail);
  }
  while (trail.childElementCount >= 20) trail.firstChild.remove();
  const dot = document.createElement('span');
  dot.className = 'curseur-etincelle';
  dot.style.left = Math.round(x) + 'px';
  dot.style.top = Math.round(y) + 'px';
  if (scale !== 1) dot.style.setProperty('--spark-s', scale.toFixed(2));
  if (couleur) dot.style.setProperty('--agent-c', couleur);
  trail.append(dot);
  setTimeout(() => dot.remove(), 440);
}
function spawnCursorArc(x1, y1, x2, y2, couleur = '') {
  if (!ANIME || document.hidden || animationsReduites) return;
  const zone = $('#zone-studio');
  if (!zone) return;
  const dx = x2 - x1, dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 68) return;
  let svg = zone.querySelector('.curseur-arc-layer');
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'curseur-arc-layer');
    svg.setAttribute('aria-hidden', 'true');
    zone.append(svg);
  }
  while (svg.childElementCount >= 6) svg.firstChild.remove();
  const bend = Math.min(48, dist * 0.22) * (dx >= 0 ? -1 : 1);
  const cx = (x1 + x2) * 0.5 + (-dy / dist) * bend;
  const cy = (y1 + y2) * 0.5 + (dx / dist) * bend;
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('class', 'curseur-arc');
  p.setAttribute('d', `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`);
  const len = Math.round(dist * 1.15);
  p.style.strokeDasharray = String(len);
  p.style.setProperty('--arc-len', String(len));
  if (couleur) p.style.setProperty('--agent-c', couleur);
  svg.append(p);
  setTimeout(() => p.remove(), 540);
}
function spawnTrailComet(x1, y1, x2, y2, couleur = '') {
  const dist = Math.hypot(x2 - x1, y2 - y1);
  if (dist < 40) return;
  const steps = dist > 260 ? 5 : dist > 140 ? 4 : 3;
  for (let i = 1; i <= steps; i++) {
    const t = i / (steps + 1);
    const sx = x1 + (x2 - x1) * t;
    const sy = y1 + (y2 - y1) * t;
    const sc = 0.55 + t * 0.65;
    setTimeout(() => spawnTrailSpark(sx, sy, couleur, sc), (i - 1) * 26);
  }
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
let sondeEnCours = false;
async function sonder() {
  if (sondeEnCours) return;
  sondeEnCours = true;
  try {
    const [etat, mcp] = await Promise.all([api('etat'), fetchMcpLatest()]);
    afficherEtat(etat);
    if (mcp) afficherMcp(mcp);
  } catch { $('#connexion').hidden = false; }
  finally { sondeEnCours = false; }
}

// ---- Live view: sleek animated strip + bridge during AI thinking phase ----
const ICONES = { read_file: '📖', read_files: '📚', write_file: '✍️', write_files: '✍️', edit_file: '✏️', search_files: '🔎', find_files: '🧭', list_directory: '📂', batch: '⚡', batch_read: '⚡', execute_command: '⌨️', start_job: '🚀', git_commit: '📦', git_push: '☁️', git_status: '🌿', git_diff: '🌿', fetch_url: '🌐', delete_path: '🗑️', move_path: '🚚', undo_change: '↩️' };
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
function majStatutLive(actif, agentsActifs = []) {
  const multi = agentsActifs.length >= 2;
  $('#zone-studio').classList.toggle('travaille', actif);
  $('#zone-studio').classList.toggle('multi-actif', multi);
  if (actif) arreterReflexion(false);
  $('#badge-studio').hidden = !(actif || enReflexion);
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
    $('#live-texte').textContent = multi
      ? t('ui.studio.status_multi', { count: agentsActifs.length })
      : actif ? t('ui.studio.status_working') : t('ui.studio.status_idle');
  }
}
function synchroniserTerminalActif(enCours) {
  const term = $('#terminal');
  if (!term) return;
  const cmdsActives = enCours.filter(a => /^(execute_command|start_job)$/.test(a.outil));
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
    const chrono = Object.assign(document.createElement('span'), { className: 'term-chrono', textContent: formaterChronoActif(t0) });
    entete.append(invite, chrono);
    bloc.append(entete);
    term.append(bloc);
    ajoute = true;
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
  if (nom === 'credits') nom = 'reglages';
  if (!ORDRE_ONGLETS.includes(nom)) nom = 'lancer';
  ongletActuel = nom;
  document.body.classList.toggle('vue-studio', nom === 'studio');
  for (const b of document.querySelectorAll('[data-onglet]')) b.setAttribute('aria-selected', b.dataset.onglet === nom);
  for (const p of document.querySelectorAll('[data-panneau]')) p.hidden = p.dataset.panneau !== nom;
  if (memoriserChoix) localStorage.setItem('onglet', nom);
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
  if ($('#ed-wrap')) $('#ed-wrap').checked = !!wrapEditeur;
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
if ($('#toggle-curseur')) $('#toggle-curseur').addEventListener('change', ev => {
  voirCurseur = !!ev.currentTarget.checked;
  localStorage.setItem('studio_curseur', voirCurseur ? '1' : '0');
  majDispositionStudio();
  api('prefs', { showCursor: voirCurseur }).catch(() => {});
});
if ($('#studio-vitesse')) $('#studio-vitesse').addEventListener('change', ev => { vitesseStudio = Number(ev.target.value); localStorage.setItem('studio_vitesse', String(vitesseStudio)); });
if ($('#ed-wrap')) $('#ed-wrap').addEventListener('change', ev => { wrapEditeur = !!ev.currentTarget.checked; localStorage.setItem('studio_wrap', wrapEditeur ? '1' : '0'); majDispositionStudio(); });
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
    const corps = $('#apercu-corps');
    pulseElement(frame, 'maj', 2400);
    if (corps) pulseElement(corps, 'maj', 900);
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
    const r = await api('scene-file' + mcpQuery(`path=${encodeURIComponent(fichierAffiche.chemin)}`)).catch(() => null);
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
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(video), download: `rebound-mcp-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.${ext}` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function compresser(prise) {
  const headers = { 'X-Token': JETON };
  const envoi = await fetch('./api/film', { method: 'POST', headers, body: prise }); if (!envoi.ok) throw new Error(envoi.statusText);
  const { id } = await envoi.json();
  let etat; do { await pause(900); etat = await api('film-etat', { id }); } while (!etat.fini);
  if (!etat.ok) throw new Error(etat.erreur);
  const r = await fetch('./api/film-fichier?id=' + id, { headers }); if (!r.ok) throw new Error(r.statusText);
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
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    return toast(t('ui.studio.rec_error', { err: 'Screen capture API unavailable in this window' }), true);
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
    cur.innerHTML = `<svg class="agent-fleche" viewBox="0 0 24 24" width="22" height="22"><path d="M4 3l7.2 18 2.6-6.7L20.5 11.7 4 3z" fill="currentColor" stroke="#030712" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="agent-bulle"><span class="agent-bulle-ico">✦</span><span class="agent-bulle-sess" hidden></span><span class="agent-bulle-txt">Gemini</span></span>`;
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
  const o1 = Object.assign(document.createElement('span'), { className: 'agent-onde' });
  o1.style.left = x + 'px'; o1.style.top = y + 'px';
  const o2 = Object.assign(document.createElement('span'), { className: 'agent-onde agent-onde-2' });
  o2.style.left = x + 'px'; o2.style.top = y + 'px';
  if (couleur) {
    o1.style.setProperty('--agent-c', couleur);
    o2.style.setProperty('--agent-c', couleur);
  }
  cont.append(o1, o2);
  setTimeout(() => { o1.remove(); o2.remove(); }, 760);
}
async function deplacerCurseurVers(el, label, cliquer = false, vite = false, sessionId = '', ratioX = 0.35, suivre = true, garderTape = false) {
  if (!voirCurseur || !ANIME || !el || ongletActuel !== 'studio') return;
  const zone = $('#zone-studio'), cur = obtenirCurseur(sessionId);
  if (!zone || !cur) return;
  const zr = zone.getBoundingClientRect(), er = el.getBoundingClientRect();
  if (!er.width && !er.height) return;
  const cle = cleCurseur(sessionId);
  if (reposTimersAgents.has(cle)) { clearTimeout(reposTimersAgents.get(cle)); reposTimersAgents.delete(cle); }
  cur.hidden = false;
  cur.classList.remove('repos', 'sortie');
  if (!garderTape) cur.classList.remove('tape');
  const txt = cur.querySelector('.agent-bulle-txt');
  if (label && txt && txt.textContent !== label) {
    txt.textContent = label;
    pulseElement(cur, 'bulle-maj', 240);
  }
  const idx = [...curseursAgents.keys()].indexOf(cle);
  const decalX = curseursAgents.size > 1 ? ((idx % 3) * 16) : 0;
  const decalY = curseursAgents.size > 1 ? ((idx % 3) * 12) : 0;
  const x = Math.max(8, Math.min(zr.width - 48, er.left - zr.left + Math.min(er.width * ratioX, 180) + decalX));
  const y = Math.max(8, Math.min(zr.height - 32, er.top - zr.top + er.height * 0.5 + decalY));
  if (suivre) {
    const posSig = `${Math.round(x)},${Math.round(y)}|${label || ''}`;
    if (cur.dataset.posSig === posSig && !cliquer) return;
    const hasPrev = cur.dataset.cx !== undefined && cur.dataset.cy !== undefined;
    const prevX = hasPrev ? Number(cur.dataset.cx) : x;
    const prevY = hasPrev ? Number(cur.dataset.cy) : y;
    cur.dataset.cx = String(Math.round(x));
    cur.dataset.cy = String(Math.round(y));
    cur.dataset.posSig = posSig;
    const dx = x - prevX, dy = y - prevY;
    const dist = Math.hypot(dx, dy);
    const rapide = vite || attente.length >= RATTRAPAGE;
    const durMs = (rapide && dist < 48)
      ? 95
      : Math.round(Math.max(120, Math.min(340, 105 + dist * 0.42)) * (vitesseStudio === 2 ? 0.65 : 1));
    cur.style.setProperty('--cur-dur', durMs + 'ms');
    cur.classList.toggle('flip-x', x > zr.width - 210);
    if (dist > 18) {
      const tilt = Math.max(-14, Math.min(14, dx * 0.06));
      cur.style.setProperty('--cur-tilt', tilt.toFixed(1) + 'deg');
      clearTimeout(cur._tiltTm);
      cur._tiltTm = setTimeout(() => { if (cur.isConnected) cur.style.setProperty('--cur-tilt', '0deg'); }, durMs);
    }
    cur.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    if (hasPrev && dist > 40 && vitesseStudio !== 0 && attente.length < RATTRAPAGE) {
      const sess = sessionId ? infoSession(sessionId) : null;
      const c = sess ? sess.couleur : '';
      spawnCursorArc(prevX, prevY, x, y, c);
      spawnTrailComet(prevX, prevY, x, y, c);
    }
    if (!rapide && vitesseStudio !== 0) await pause(Math.min(120, Math.round(durMs * 0.42)));
    if (cliquer) {
      const sess = sessionId ? infoSession(sessionId) : null;
      cur.classList.add('clic');
      ondeClic(x, y, sess ? sess.couleur : '');
      if (!rapide && vitesseStudio !== 0) await pause(vitesseStudio === 2 ? 32 : 55);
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
async function afficherFichierEditeur(e, animer) {
  const precedentChemin = fichierAffiche ? fichierAffiche.chemin : '';
  fichierAffiche = e;
  $('#ed-vide').hidden = true;
  $('#ed-copier').disabled = e.avant === null && e.apres === null && !e.ops && !e.lignesHtml;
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
  if (e.avant === null && e.apres === null && !e.ops && !e.lignesHtml) {
    if (e.existe) {
      const fetched = await api('scene-file' + mcpQuery(`path=${encodeURIComponent(e.chemin)}`)).catch(() => null);
      if (fichierAffiche !== e) return null;
      if (fetched && fetched.ok && Array.isArray(fetched.lignesHtml)) {
        e.lignesHtml = fetched.lignesHtml;
        if (typeof fetched.texte === 'string' && fetched.texte.length <= 49152) e.apres = fetched.texte;
      }
    }
    if (e.avant === null && e.apres === null && !e.ops && !e.lignesHtml) {
      majStatsDiff(0, 0);
      $('#reperes').replaceChildren();
      code.replaceChildren(Object.assign(document.createElement('div'), { className: 'l saut', textContent: e.erreur ? t('ui.studio.unreadable', { err: e.erreur }) : e.existe ? t('ui.studio.not_shown') : t('ui.studio.deleted_body') }));
      return;
    }
  }
  majStatsDiff(e.plus, e.moins);

  // Clean full code mode (explicit Code view or Read-only file preview)
  if ((modeEditeur === 'code' || e.etat === 'r') && !animer) {
    if (!e.lignesHtml && e.apres === null && e.avant === null && e.existe) {
      const fetched = await api('scene-file' + mcpQuery(`path=${encodeURIComponent(e.chemin)}`)).catch(() => null);
      if (fichierAffiche !== e) return null;
      if (fetched && fetched.ok && Array.isArray(fetched.lignesHtml)) {
        e.lignesHtml = fetched.lignesHtml;
        if (typeof fetched.texte === 'string' && fetched.texte.length <= 49152) e.apres = fetched.texte;
      }
    }
    const debutLu = Number(e.debut) || 0;
    const finLu = Number(e.fin) || (debutLu ? debutLu + 25 : 0);
    let premiereLue = null;
    const frag = document.createDocumentFragment();
    if (Array.isArray(e.lignesHtml)) {
      for (let idx = 0; idx < e.lignesHtml.length; idx++) {
        const num = idx + 1;
        const d = document.createElement('div');
        const estLue = debutLu > 0 && num >= debutLu && num <= finLu;
        d.className = 'l' + (estLue ? ' ligne-lue' : '');
        d.dataset.n = num;
        d.innerHTML = e.lignesHtml[idx];
        if (estLue && !premiereLue) premiereLue = d;
        frag.append(d);
      }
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
  const totalLines = ajouts.length;
  const queueLen = attente.length;
  const queueFactor = queueLen >= 6 ? 0.14 : queueLen >= 3 ? 0.28 : queueLen >= 1 ? 0.55 : 1;
  const sizeFactor = totalChars > 600 ? 0.55 : totalChars > 220 ? 0.78 : totalChars < 60 ? 1.2 : 1;
  const speedMult = vitesseStudio === 2 ? 0.45 : 1;
  const rawBudget = FRAPPE_MS * queueFactor * sizeFactor * speedMult;
  const duree = Math.max(110, Math.min(520, rawBudget));
  if (retirees.length) {
    const delPause = Math.max(25, Math.round((vitesseStudio === 2 ? 36 : 80) * queueFactor));
    await pause(delPause);
    retirees.forEach(l => l.classList.add('efface'));
    await pause(Math.max(45, Math.round((vitesseStudio === 2 ? 65 : 140) * queueFactor)));
    retirees.forEach(l => l.remove());
  }
  const perTickMs = Math.max(10, duree / Math.max(1, Math.min(totalLines * 3, 28)));
  const parTic = Math.max(2, Math.min(80, Math.ceil(totalChars / (duree / perTickMs))));
  const curseur = Object.assign(document.createElement('span'), { className: 'curseur' });
  const nomCourt = e.chemin.split('/').pop();
  const lblFrappe = e.etat === 'n' ? t('ui.studio.cursor_create', { file: nomCourt }) : t('ui.studio.cursor_edit', { file: nomCourt });
  let derniereLigneSuivie = null;
  const animStart = performance.now();
  code.classList.add('en-frappe');
  try {
    for (const { o, text, el } of ajouts) {
      if (fichierAffiche !== e) { curseur.remove(); el.classList.remove('ligne-active'); return; }
      if (performance.now() - animStart > duree + 180 || attente.length >= RATTRAPAGE) {
        el.innerHTML = o.h !== undefined ? o.h : surligner(text, ext);
        el.classList.remove('ligne-active');
        continue;
      }
      el.classList.add('ligne-active');
      const txt = document.createTextNode(''); el.replaceChildren(txt, curseur); centrer(boite, el);
      if (el !== derniereLigneSuivie && e.sessionId !== undefined) {
        derniereLigneSuivie = el;
        deplacerCurseurVers(el, `${lblFrappe} :${o.n}`, false, true, e.sessionId || '', 0.22, true, true);
      }
      for (let i = 0; i < text.length; i += parTic) {
        if (fichierAffiche !== e) { curseur.remove(); el.classList.remove('ligne-active'); return; }
        txt.data = text.slice(0, i + parTic);
        await new Promise(requestAnimationFrame);
        if (performance.now() - animStart > duree + 150) { txt.data = text; break; }
      }
      el.innerHTML = o.h !== undefined ? o.h : surligner(text, ext);
      el.classList.remove('ligne-active');
      pulseElement(el, 'ligne-ecrite', 660);
    }
  } finally {
    code.classList.remove('en-frappe');
    curseur.remove();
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
    pulseElement($('#cadre-editeur'), 'editeur-flash', 750);
    await deplacerCurseurVers($('#ed-titre'), lbl, false, vite, e.sessionId || '');
    setCurseurClasse(e.sessionId || '', 'tape', true);
    await afficherFichierEditeur(entree, !vite);
    setCurseurClasse(e.sessionId || '', 'tape', false);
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
  if (voirTerminal) {
    focusPanneau($('#pane-terminal'), e.sessionId || '');
    await deplacerCurseurVers($('#pane-terminal .onglet'), `${t('ui.studio.cursor_cmd')} · ${e.commande.slice(0, 28)}`, false, true, e.sessionId || '', 0.35, false);
    setCurseurClasse(e.sessionId || '', 'tape', true);
  }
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
  if (!blocExistant) term.append(bloc);
  while (term.childElementCount > TERMINAL_MAX) term.firstChild.remove();
  term.scrollTop = term.scrollHeight;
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
        const aContenu = e.contenu !== undefined || Array.isArray(e.lignesHtml);
        if (!entreeLu && aContenu) {
          entreeLu = {
            chemin: e.chemin, outil: e.outil,
            avant: null, apres: e.contenu ?? null,
            ops: null, lignesHtml: Array.isArray(e.lignesHtml) ? e.lignesHtml : null,
            existe: true, erreur: '', changeId: 0, sessionId: e.sessionId || '',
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
        await ouvrirCheminVivant(e.chemin, lblLu, vite || attente.length >= RATTRAPAGE, e.sessionId || '');
        marquer(e.chemin, 'lu');
        const cheminLu = e.chemin;
        ajouterFil('📖', `${cheminLu}${plageTxt}`, `${e.sessionId ? badgeSessionHtml(e.sessionId) : ''}<span>${e.motif || e.outil || 'read'}</span>`, entreeLu ? () => ouvrirFichierParChemin(cheminLu) : null);
        if (entreeLu) {
          pousserTimeline({ type: 'lu', label: `${nomCourt}${plageTxt}`, chemin: cheminLu, entree: entreeLu });
          if (suivreDirect) {
            focusPanneau($('#cadre-editeur'), e.sessionId || '');
            const ligneCible = await afficherFichierEditeur(entreeLu, false);
            await deplacerCurseurVers(ligneCible || $('#ed-titre'), lblLu, false, vite, e.sessionId || '', 0.25);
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
      const aContenu = e.contenu !== undefined || Array.isArray(e.lignesHtml);
      if (!entreeLu && aContenu) {
        entreeLu = {
          chemin: e.chemin, outil: e.outil,
          avant: null, apres: e.contenu ?? null,
          ops: null, lignesHtml: Array.isArray(e.lignesHtml) ? e.lignesHtml : null,
          existe: true, erreur: '', changeId: 0, sessionId: e.sessionId || '',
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
    arreterReflexion(false);
    $('#mcp-resume').textContent = m.erreur || t('ui.bar.mcp_stopped_hint');
    $('#mcp-resume').title = '';
    const btnLien = document.querySelector('[data-action="lien"]');
    if (btnLien) btnLien.textContent = t('ui.btn.copy_link');
    badgeSeance.hidden = true;
    $('#badge-studio').hidden = true;
    if (instBarre) instBarre.hidden = true;
    sessPilules.hidden = true;
    majConfortBadges(null);
    return;
  }

  // Top-bar active project indicator: static pill for 1 project, direct <select> for 2+ projects
  if (m.port && m.port !== instancePort) { instancePort = m.port; localStorage.setItem('instance_port', String(instancePort)); }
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
  $('#kpi-duree').textContent = `${m.minutes} min`;
  $('#kpi-appels').textContent = String(m.appels);
  $('#kpi-erreurs').textContent = t('ui.session.kpi_errors', { count: m.erreurs });
  $('#kpi-erreurs').classList.toggle('err', Number(m.erreurs) > 0);

  const etats = { readOnly: m.lectureSeule, disableShell: !m.shell, skipJail: m.horsDossier };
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
function majCartePermanentes(perms, insts = [], actifPort = 0) {
  const cont = $('#liste-permanentes'), cpt = $('#permanentes-compte');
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
      lienApercu: p.lienApercu || `/${p.slug}/mcp/•••`,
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
      lienApercu: '',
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
  if (cpt) cpt.textContent = String(entries.length);
  if (btnAll) btnAll.hidden = !perms.some(p => !p.actif);
  if (btnStopAll) btnStopAll.hidden = runningPermCount < 2;
  if (filtreEl) {
    filtreEl.hidden = entries.length < 5;
    if (filtreEl.hidden && filtreEl.value) filtreEl.value = '';
  }

  const q = (filtreEl && !filtreEl.hidden ? filtreEl.value : '').trim().toLowerCase();
  const visibles = q
    ? entries.filter(e => `${nomDossier(e.dossier)} ${e.slug} ${e.dossier}`.toLowerCase().includes(q))
    : entries;

  const sig = visibles.map(e => `${e.key}:${e.slug}:${e.dossier}:${e.port}:${e.actif ? 1 : 0}:${e.isSandbox ? 1 : 0}:${e.isSelected ? 1 : 0}:${e.tunnelOk ? 1 : 0}:${e.autostart ? 1 : 0}:${e.lienApercu}`).join('|') + '|' + (sandboxCanStart ? 1 : 0) + '|' + q + '|' + langue;
  if (cont.dataset.sig === sig) return;
  cont.dataset.sig = sig;
  if (!visibles.length) {
    cont.replaceChildren(Object.assign(document.createElement('p'), { className: 'doux perm-vide', textContent: q ? t('ui.settings.no_match') : t('ui.proj.empty') }));
    return;
  }
  cont.replaceChildren(...visibles.map(p => {
    const card = Object.assign(document.createElement('div'), {
      className: 'perm-card' + (p.actif ? ' actif' : '') + (p.isSelected ? ' selectionne' : '')
    });
    const top = Object.assign(document.createElement('div'), { className: 'perm-card-top' });
    if (p.actif) {
      top.addEventListener('click', () => {
        if (instancePort === p.port) return;
        instancePort = p.port; localStorage.setItem('instance_port', String(instancePort));
        sessionFiltre = ''; resetVueStudio(); sonder(); sonderScene();
      });
    }
    const left = Object.assign(document.createElement('div'), { className: 'perm-card-ident' });
    const dot = Object.assign(document.createElement('span'), { className: 'perm-dot' + (p.actif ? ' on' : '') });
    const nom = Object.assign(document.createElement('strong'), { className: 'perm-card-nom', textContent: nomDossier(p.dossier), title: p.dossier });
    left.append(dot, nom);
    if (p.slug) {
      left.append(Object.assign(document.createElement('code'), { className: 'perm-slug-badge', textContent: `/${p.slug}` }));
    }

    const badges = Object.assign(document.createElement('span'), { className: 'instance-card-badges' });
    if (insts.length > 1 && p.isSelected) {
      badges.append(Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: '● ' + t('ui.proj.viewing') }));
    }
    if (p.actif && !p.tunnelOk) {
      badges.append(Object.assign(document.createElement('span'), { className: 'tunnel-down-badge', textContent: '⚠ ' + t('ui.perm.tunnel_down') }));
    }
    if (p.isSandbox) {
      badges.append(Object.assign(document.createElement('span'), { className: 'instance-badge-actif', textContent: `🛡 ${t('ui.launch.mode_sandbox')}` }));
    } else if (!p.isPerm) {
      badges.append(Object.assign(document.createElement('span'), { className: 'badge-mode', textContent: `${t('ui.proj.temp_badge')} · :${p.port}` }));
    } else {
      badges.append(Object.assign(document.createElement('span'), {
        className: p.actif ? 'instance-badge-actif' : 'badge-mode',
        textContent: `${p.actif ? t('ui.perm.running') : t('ui.perm.stopped')} · :${p.port}`
      }));
    }
    top.append(left, badges);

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

    const acts = Object.assign(document.createElement('div'), { className: 'instance-card-actions' });
    const bOpen = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn mini-ico', textContent: '📂', title: t('ui.launch.open_folder') });
    bOpen.addEventListener('click', () => avecChargement(bOpen, async () => {
      const r = await api('action', { nom: 'ouvrir-dossier', dossier: p.dossier }).catch(e => ({ ok: false, message: e.message }));
      toast(r.message, !r.ok);
    }));

    if (p.actif) {
      // Primary actions first: Copy link & Studio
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
        if (instancePort !== p.port) { instancePort = p.port; localStorage.setItem('instance_port', String(instancePort)); sessionFiltre = ''; resetVueStudio(); }
        ouvrirOnglet('studio'); sonder(); sonderScene();
      });

      acts.append(bCopy, bStudio);
      if (p.isPerm && !p.tunnelOk) {
        const bRepair = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn principal', textContent: t('ui.perm.repair_tunnel') });
        bRepair.addEventListener('click', () => avecChargement(bRepair, async () => {
          const r = await api('action', { nom: 'reparer-tunnel', id: p.id }).catch(e => ({ ok: false, message: e.message }));
          toast(r.message, !r.ok); await sonder();
        }));
        acts.append(bRepair);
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
        acts.append(bSave);
      }
      acts.append(bOpen);
    } else {
      const bStart = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn principal',
        textContent: t('ui.perm.start')
      });
      bStart.addEventListener('click', () => avecChargement(bStart, async () => {
        const r = await api('action', { nom: 'demarrer-permanente', id: p.id }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      }));

      const bSandbox = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn',
        textContent: t('ui.proj.start_sandbox_btn'),
        title: t('ui.proj.start_sandbox_title'),
        disabled: !sandboxCanStart
      });
      bSandbox.addEventListener('click', () => avecChargement(bSandbox, async () => {
        const r = await api('action', { nom: 'allumer', dossier: p.dossier }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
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

      acts.append(bStart, bSandbox, bCopyStopped, bOpen);
    }

    if (p.isPerm) {
      const lblAuto = Object.assign(document.createElement('label'), { className: 'perm-auto-lbl', title: t('ui.perm.auto_title') });
      const cbAuto = Object.assign(document.createElement('input'), { type: 'checkbox', checked: p.autostart });
      cbAuto.addEventListener('change', async () => {
        const r = await api('action', { nom: 'basculer-autostart', id: p.id, autostart: cbAuto.checked }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      });
      lblAuto.append(cbAuto, Object.assign(document.createElement('span'), { textContent: t('ui.perm.auto') }));
      acts.append(lblAuto);
    }

    if (p.actif) {
      const bStop = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mini-btn danger',
        textContent: p.isSandbox ? t('ui.proj.stop_sandbox') : t('ui.perm.stop')
      });
      if (!p.isPerm) bStop.style.marginLeft = 'auto';
      bStop.addEventListener('click', () => avecChargement(bStop, async () => {
        const payload = p.isSandbox
          ? { nom: 'eteindre' }
          : (p.isPerm ? { nom: 'arreter-permanente', id: p.id } : { nom: 'arreter-instance', port: p.port });
        const r = await api('action', payload).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok); await sonder();
      }));
      acts.append(bStop);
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
      acts.append(bDel);
    }

    card.append(top, meta, acts);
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
  $('#perm-dos').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#btn-ajouter-perm')?.click(); } });
  if ($('#perm-slug')) {
    $('#perm-slug').addEventListener('input', () => { $('#perm-slug').dataset.auto = '0'; });
    $('#perm-slug').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#btn-ajouter-perm')?.click(); } });
  }
}
$('#filtre-projets')?.addEventListener('input', () => {
  if (dernierMcp) majCartePermanentes(dernierMcp.permanentes || [], dernierMcp.instances || [], dernierMcp.port || 0);
});
if ($('#btn-ajouter-perm')) {
  $('#btn-ajouter-perm').addEventListener('click', async () => {
    const btn = $('#btn-ajouter-perm');
    // Several folders at once: separated by ";" or new lines (link name is then automatic for each).
    const dossiers = ($('#perm-dos').value || '').split(/[;\r\n]+/).map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
    const slug = dossiers.length > 1 ? '' : ($('#perm-slug').value || '').trim();
    await avecChargement(btn, async () => {
      try {
        let ok = 0; const erreurs = [];
        let dernier = null;
        for (const dossier of dossiers.length ? dossiers : ['']) {
          dernier = await api('action', { nom: 'ajouter-permanente', dossier, slug, demarrer: false, autostart: true });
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
  });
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
  const app = $('#carte-apparence');
  if (app) cibles.push({ el: app, label: app.querySelector('h2')?.textContent || '' });
  for (const g of $('#formulaire').querySelectorAll('details.groupe-reglages')) {
    cibles.push({ el: g, label: g.dataset.groupe || g.querySelector('h2')?.textContent || '' });
  }
  for (const id of ['carte-taches-hote', 'carte-mises-a-jour', 'carte-credits']) {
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
    if (q && dansGroupe > 0) g.open = true;
  }
  for (const id of ['carte-apparence', 'carte-confort', 'carte-taches-hote', 'carte-mises-a-jour', 'carte-credits']) {
    const el = $('#' + id);
    if (!el) continue;
    const match = !q || (el.textContent || '').toLowerCase().includes(q);
    el.hidden = !match;
    if (match) {
      visibles++;
      if (q && el.tagName === 'DETAILS') el.open = true;
    }
  }
  if ($('#reglages-sauts')) $('#reglages-sauts').hidden = !!q;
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
    if (el.type !== 'checkbox' && el.tagName !== 'SELECT') {
      el.addEventListener('input', () => { champsEnCoursEdition.add(c.k); majBandeauNonEnregistre(); });
    }
    el.addEventListener('change', () => enregistrerChamp(el, l));
    carte.append(l);
  }
  if (countPill) countPill.textContent = String(count);
  construireSautsReglages();
  if ($('#filtre-reglages').value) filtrerReglages();
}

// ---- Auto-save ----
function etatSauve(texte, erreur = false) { const s = $('#sauve'); s.textContent = texte; s.dataset.type = erreur ? 'erreur' : 'ok'; }
async function enregistrerChamp(el, ligne) {
  const err = ligne.querySelector('.erreur-champ');
  champsEnCoursEdition.delete(el.dataset.cle);
  majBandeauNonEnregistre();
  etatSauve(t('ui.settings.saving'));
  try {
    const r = await api('reglages', { [el.dataset.cle]: el.type === 'checkbox' ? (el.checked ? 'True' : 'False') : el.value });
    err.hidden = r.ok; ligne.classList.toggle('refuse', !r.ok);
    if (r.ok) { etatSauve('✓ ' + r.message + ' (' + new Date().toLocaleTimeString().slice(0, 5) + ')'); }
    else { err.textContent = r.erreurs.join(' — '); etatSauve(t('ui.settings.save_error'), true); }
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
    const acts = Object.assign(document.createElement('div'), { className: 'tache-hote-actions' });
    const outPre = Object.assign(document.createElement('pre'), { className: 'tache-test-out', hidden: true });
    const bTest = Object.assign(document.createElement('button'), { type: 'button', className: 'mini-btn', textContent: t('ui.settings.task_test') });
    bTest.addEventListener('click', () => avecChargement(bTest, async () => {
      const r = await api('action', { nom: 'tester-tache', tache: task.name }).catch(e => ({ ok: false, stderr: e.message }));
      const parts = [];
      if (r.exitCode !== undefined && r.exitCode !== null) parts.push(`exit ${r.exitCode}`);
      if (r.stdout) parts.push(r.stdout.trimEnd());
      if (r.stderr) parts.push(r.stderr.trimEnd());
      if (!parts.length && r.message) parts.push(r.message);
      outPre.textContent = parts.join('\n') || '(no output)';
      outPre.hidden = false;
      toast(r.ok ? `${task.name}: OK` : `${task.name}: ERR`, !r.ok);
    }));
    const bDel = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'mini-btn mini-ico btn-suppr-ico',
      textContent: '✕',
      title: t('ui.settings.task_remove'),
      'aria-label': t('ui.settings.task_remove')
    });
    bDel.addEventListener('click', () => {
      confirmerAction(t('ui.settings.task_remove_confirm', { name: task.name }), () => avecChargement(bDel, async () => {
        const r = await api('action', { nom: 'supprimer-tache', tache: task.name }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
        if (r.ok) await chargerConfig();
      }));
    });
    acts.append(bTest, bDel);
    row.append(info, acts);
    box.append(row, outPre);
    return box;
  }));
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
    await avecChargement(btn, async () => {
      toast(t('ui.upd.installing'));
      try {
        const r = await api('update/install', {});
        toast(r.message || 'OK', !r.ok);
      } catch (e) { toast(e.message, true); }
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

// ---- Startup ----
let themeBranche = false, langueBranche = false;
async function chargerConfig() {
  const cfg = await api('config');
  appVersion = cfg.version || appVersion || '';
  aFfmpeg = cfg.ffmpeg;
  if (!URL_LANG && cfg.langue) { langue = cfg.langue; localStorage.setItem('langue', langue); }
  if (Array.isArray(cfg.favoris)) {
    favorisDossiers = cfg.favoris;
    localStorage.setItem('dossiers_favoris', JSON.stringify(favorisDossiers));
  }
  if (cfg.prefs) {
    if (!URL_DENSITY && typeof cfg.prefs.density === 'string') {
      densiteCompacte = cfg.prefs.density === 'compact';
      localStorage.setItem('densite', densiteCompacte ? 'compact' : 'comfort');
    }
    if (typeof cfg.prefs.reducedMotion === 'boolean') {
      animationsReduites = cfg.prefs.reducedMotion;
      localStorage.setItem('reduced_motion', animationsReduites ? '1' : '0');
    }
    if (typeof cfg.prefs.showCursor === 'boolean') {
      voirCurseur = cfg.prefs.showCursor;
      localStorage.setItem('studio_curseur', voirCurseur ? '1' : '0');
    }
    if (Array.isArray(cfg.prefs.collapsedSections)) {
      sectionsRepliees = cfg.prefs.collapsedSections;
      localStorage.setItem('sections_repliees', JSON.stringify(sectionsRepliees));
    }
  }
  appliquerPrefsUI();
  hostTasksListe = Array.isArray(cfg.hostTasks) ? cfg.hostTasks : [];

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
  construireFormulaire(cfg.champs);
  if (cfg.update) majAffichageUpdate(cfg.update);
  appliquerTextes();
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
      localStorage.setItem('studio_arbre', '1');
      localStorage.setItem('studio_terminal', '1');
      localStorage.setItem('studio_fil', '1');
      majDispositionStudio();
      if ($('#studio-menu-pop')) $('#studio-menu-pop').hidden = true;
      $('#studio-menu-btn')?.setAttribute('aria-expanded', 'false');
    });
    $('#select-instance')?.addEventListener('change', ev => {
      const nextPort = Number(ev.currentTarget.value || '0');
      if (!nextPort || nextPort === instancePort) return;
      instancePort = nextPort;
      localStorage.setItem('instance_port', String(instancePort));
      sessionFiltre = '';
      resetVueStudio();
      sonder();
      sonderScene();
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
        const r = await api('action', { nom: 'ajouter-tache', name, program, args, policy }).catch(e => ({ ok: false, message: e.message }));
        toast(r.message, !r.ok);
        if (r.ok) {
          if ($('#tache-nom')) $('#tache-nom').value = '';
          if ($('#tache-prog')) $('#tache-prog').value = '';
          if ($('#tache-args')) $('#tache-args').value = '';
          await chargerConfig();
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
    const setFiltreAppels = mode => {
      filtreAppelsMode = mode;
      $('#appels-tous')?.setAttribute('aria-pressed', String(mode === 'all'));
      $('#appels-erreurs')?.setAttribute('aria-pressed', String(mode === 'errors'));
      $('#appels-lecture')?.setAttribute('aria-pressed', String(mode === 'read'));
      $('#appels-ecriture')?.setAttribute('aria-pressed', String(mode === 'write'));
      if (dernierMcp) afficherAppelsFiltres(dernierMcp.derniers || []);
    };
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
      await declencherSondeScene();
      const actif = $('#zone-studio').classList.contains('travaille') || enJeu;
      if (actif) dernierActifTs = Date.now();
      const reposMs = Date.now() - dernierActifTs;
      const surStudio = ongletActuel === 'studio';
      const delai = !surStudio ? 3000 : (actif ? 400 : (reposMs > 15000 ? 2000 : 1000));
      sceneTimer = setTimeout(boucleScene, delai);
    };
    boucleScene();

    const boucleDirect = async () => {
      if (document.hidden) { directTimer = null; return; }
      let actif = false;
      try {
        const mcpData = await fetchMcpLatest();
        const res = mcpData ? afficherDirect(mcpData) : null;
        actif = !!(res && res.actif);
        if (actif) dernierActifTs = Date.now();
        if (res && res.nouveauxAppels) { dernierActifTs = Date.now(); declencherSondeScene(); }
      } catch {}
      const reposMs = Date.now() - dernierActifTs;
      const delai = actif ? 350 : (reposMs > 15000 ? 2500 : 1200);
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
