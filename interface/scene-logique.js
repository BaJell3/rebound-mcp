// Logique du studio « Gemini en direct », sans affichage : différence de lignes, coloration du code, lignes à montrer.
// Chargée par la page (script classique) et par node (test-scene.js).
(function (racine) {
  const LCS_MAX = 250000; // shortcut: au-delà (cases n×m), le milieu changé s'affiche tout retiré puis tout ajouté ; passer à Myers si ça gêne

  // Opérations ligne à ligne pour passer de avant à apres : { type: ' ' | '-' | '+', t, n } (n = numéro dans apres).
  function diffLignes(avant, apres) {
    const a = avant === '' ? [] : avant.split('\n'), b = apres === '' ? [] : apres.split('\n');
    let debut = 0; while (debut < a.length && debut < b.length && a[debut] === b[debut]) debut++;
    let fin = 0; while (fin < a.length - debut && fin < b.length - debut && a[a.length - 1 - fin] === b[b.length - 1 - fin]) fin++;
    const ma = a.slice(debut, a.length - fin), mb = b.slice(debut, b.length - fin), milieu = [];
    if (ma.length * mb.length <= LCS_MAX) {
      const L = new Uint32Array((ma.length + 1) * (mb.length + 1)), w = mb.length + 1;
      for (let i = ma.length - 1; i >= 0; i--) for (let j = mb.length - 1; j >= 0; j--)
        L[i * w + j] = ma[i] === mb[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
      let i = 0, j = 0;
      while (i < ma.length || j < mb.length) {
        if (i < ma.length && j < mb.length && ma[i] === mb[j]) { milieu.push([' ', mb[j]]); i++; j++; }
        else if (i < ma.length && (j >= mb.length || L[(i + 1) * w + j] >= L[i * w + j + 1])) milieu.push(['-', ma[i++]]); // retraits d'abord
        else milieu.push(['+', mb[j++]]);
      }
    } else { for (const t of ma) milieu.push(['-', t]); for (const t of mb) milieu.push(['+', t]); }
    const ops = []; let n = 0;
    for (const t of b.slice(0, debut)) ops.push({ type: ' ', t, n: ++n });
    for (const [type, t] of milieu) ops.push({ type, t, n: type === '-' ? 0 : ++n });
    for (const t of b.slice(b.length - fin)) ops.push({ type: ' ', t, n: ++n });
    return ops;
  }

  // Garde les lignes à moins de `autour` d'un changement ; chaque trou devient { type: '…', saute }.
  function fenetre(ops, autour) {
    const proche = new Uint8Array(ops.length);
    ops.forEach((o, i) => { if (o.type !== ' ') for (let k = Math.max(0, i - autour); k <= Math.min(ops.length - 1, i + autour); k++) proche[k] = 1; });
    if (!proche.includes(1)) return ops.slice(0, autour * 2);
    const out = []; let trou = 0;
    ops.forEach((o, i) => { if (proche[i]) { if (trou) out.push({ type: '…', saute: trou }); trou = 0; out.push(o); } else trou++; });
    if (trou) out.push({ type: '…', saute: trou });
    return out;
  }

  const MOTS = new Set('function const let var local end then if else elseif for while return import from export class def async await new true false nil null None True False in of do and or not self this try catch except with yield break continue switch case match fn pub use struct impl'.split(' '));
  const COMMENTAIRE = { lua: '--', luau: '--', sql: '--', hs: '--', py: '#', sh: '#', ps1: '#', psm1: '#', rb: '#', yml: '#', yaml: '#', toml: '#', r: '#', ini: ';' };
  const echappe = t => t.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const regexCache = {};
  function jetons(ext) {
    const c = COMMENTAIRE[ext] || '//';
    return regexCache[c] ||= new RegExp(`(${c.replace(/[/]/g, '\\/')}.*$|"(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|\`[^\`]*\`?|\\b\\d[\\d._]*\\b|[A-Za-z_]\\w*)`, 'g');
  }
  // HTML coloré d'une ligne ; tout texte passe par echappe (le contenu vient des fichiers de Gemini).
  function surligner(ligne, ext) {
    let out = '', i = 0;
    for (const m of ligne.matchAll(jetons(ext))) {
      const s = m[0], cls = /^["'`]/.test(s) ? 's' : /^\d/.test(s) ? 'n' : MOTS.has(s) ? 'k' : /^[A-Za-z_]/.test(s) ? '' : 'c';
      out += echappe(ligne.slice(i, m.index)) + (cls ? `<span class="${cls}">${echappe(s)}</span>` : echappe(s));
      i = m.index + s.length;
    }
    return out + echappe(ligne.slice(i));
  }

  // Page à montrer dans l'aperçu : le .html le moins profond, index.html d'abord ; '' s'il n'y en a pas.
  function choisirEntree(liste) {
    const pages = liste.filter(c => /\.html?$/i.test(c) && !/(^|\/)(node_modules|\.git)\//.test(c));
    const rang = c => [c.split('/').length, /(^|\/)index\.html?$/i.test(c) ? 0 : 1, c];
    pages.sort((x, y) => { const a = rang(x), b = rang(y); return a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]); });
    return pages[0] || '';
  }
  // Marques de la barre des changements : position (0 à 1) et sorte de chaque ligne changée, à partir des sortes des lignes affichées.
  const reperes = types => types.map((t, i) => ({ t, pos: i / Math.max(1, types.length) })).filter(r => r.t === '+' || r.t === '-');

  const api = { diffLignes, fenetre, surligner, echappe, choisirEntree, reperes };
  if (typeof module !== 'undefined') module.exports = api; else racine.SceneLogique = api;
})(this);
