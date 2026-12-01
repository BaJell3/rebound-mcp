// Studio "Gemini Live" logic (no DOM): line diff, syntax highlighting, visible window.
// Loaded by the page (classic script) and by Node (test-scene.js).
(function (racine) {
  const LCS_MAX = 250000; // shortcut: above this n*m grid size, the changed middle is shown as all-removed then all-added; switch to Myers if needed

  // Line-by-line operations from avant to apres: { type: ' ' | '-' | '+', t, n } (n = 1-based line number in apres).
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
        else if (i < ma.length && (j >= mb.length || L[(i + 1) * w + j] >= L[i * w + j + 1])) milieu.push(['-', ma[i++]]); // removals first
        else milieu.push(['+', mb[j++]]);
      }
    } else { for (const t of ma) milieu.push(['-', t]); for (const t of mb) milieu.push(['+', t]); }
    const ops = []; let n = 0;
    for (const t of b.slice(0, debut)) ops.push({ type: ' ', t, n: ++n });
    for (const [type, t] of milieu) ops.push({ type, t, n: type === '-' ? 0 : ++n });
    for (const t of b.slice(b.length - fin)) ops.push({ type: ' ', t, n: ++n });
    return ops;
  }

  // Keep lines within `autour` of a change; each gap becomes { type: '…', saute }.
  function fenetre(ops, autour) {
    const proche = new Uint8Array(ops.length);
    ops.forEach((o, i) => { if (o.type !== ' ') for (let k = Math.max(0, i - autour); k <= Math.min(ops.length - 1, i + autour); k++) proche[k] = 1; });
    if (!proche.includes(1)) return ops.slice(0, autour * 2);
    const out = []; let trou = 0;
    ops.forEach((o, i) => { if (proche[i]) { if (trou) out.push({ type: '…', saute: trou }); trou = 0; out.push(o); } else trou++; });
    if (trou) out.push({ type: '…', saute: trou });
    return out;
  }

  const MOTS = new Set('function const let var local end then if else elseif for while return import from export class def async await new true false nil null None True False in of do and or not self this try catch except with yield break continue switch case match fn pub use struct impl type interface enum extends implements static readonly private public protected'.split(' '));
  const COMMENTAIRE = { lua: '--', luau: '--', sql: '--', hs: '--', py: '#', sh: '#', ps1: '#', psm1: '#', rb: '#', yml: '#', yaml: '#', toml: '#', r: '#', ini: ';' };
  const echappe = t => t.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const regexCache = {};
  function jetons(ext) {
    if (ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'svg') {
      return regexCache._html ||= /(<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z][\w:-]*|\/?>|"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|\b[A-Za-z_:][\w:-]*(?==))/g;
    }
    if (ext === 'css' || ext === 'scss') {
      return regexCache._css ||= /(\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|#[0-9a-fA-F]{3,8}\b|--[\w-]+|\b\d[\d._]*(?:px|em|rem|%|vh|vw|s|ms|deg|fr)?\b|[A-Za-z-]+(?=\s*:)|@[A-Za-z-]+)/g;
    }
    if (ext === 'json') {
      return regexCache._json ||= /("(?:[^"\\]|\\.)*"\s*(?=:)|"(?:[^"\\]|\\.)*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
    }
    const c = COMMENTAIRE[ext] || '//';
    return regexCache[c] ||= new RegExp(`(${c.replace(/[/]/g, '\\/')}.*$|"(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|\`[^\`]*\`?|\\b\\d[\\d._]*\\b|[A-Za-z_]\\w*)`, 'g');
  }
  // Syntax-highlighted HTML for one line; all text goes through echappe (content comes from AI-edited files).
  const SURLIGNER_MAX_LIGNE = 2000;
  function surligner(ligne, ext) {
    if (!ligne) return '';
    if (ligne.length > SURLIGNER_MAX_LIGNE) return echappe(ligne);
    let out = '', i = 0;
    const isHtml = ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'svg';
    const isCss = ext === 'css' || ext === 'scss';
    const isJson = ext === 'json';
    for (const m of ligne.matchAll(jetons(ext))) {
      const s = m[0];
      let cls = '';
      if (isHtml) {
        cls = s.startsWith('<!--') ? 'c' : s.startsWith('<') || s.endsWith('>') ? 'k' : /^["']/.test(s) ? 's' : 'n';
      } else if (isCss) {
        cls = s.startsWith('/*') ? 'c' : /^["']/.test(s) ? 's' : /^#|^\d/.test(s) ? 'n' : 'k';
      } else if (isJson) {
        cls = /^"/.test(s) ? (ligne[m.index + s.length] === ':' ? 'k' : 's') : /^-?\d/.test(s) ? 'n' : 'k';
      } else {
        cls = /^["'`]/.test(s) ? 's' : /^\d/.test(s) ? 'n' : MOTS.has(s) ? 'k' : /^[A-Za-z_]/.test(s) ? '' : 'c';
      }
      out += echappe(ligne.slice(i, m.index)) + (cls ? `<span class="${cls}">${echappe(s)}</span>` : echappe(s));
      i = m.index + s.length;
    }
    return out + echappe(ligne.slice(i));
  }

  // Entry page for site preview: shallowest .html, preferring index.html; '' if none.
  function choisirEntree(liste) {
    const pages = liste.filter(c => /\.html?$/i.test(c) && !/(^|\/)(node_modules|\.git)\//.test(c));
    const rang = c => [c.split('/').length, /(^|\/)index\.html?$/i.test(c) ? 0 : 1, c];
    pages.sort((x, y) => { const a = rang(x), b = rang(y); return a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]); });
    return pages[0] || '';
  }
  // Change markers for scrollbar: position (0 to 1) and kind of each changed line.
  const reperes = types => types.map((t, i) => ({ t, pos: i / Math.max(1, types.length) })).filter(r => r.t === '+' || r.t === '-');

  // Recording format: prefer hardware-accelerated H.264 (avc3 allows window resize without crashing MediaRecorder),
  // avoiding CPU-heavy browser AV1/VP9 that drop frames on screen capture. Bitrate is capped for UI/code content.
  function choisirFilm(supporte, ffmpeg, largeur, hauteur) {
    const H264_AVC3 = 'video/mp4;codecs=avc3.640033', H264_AVC1 = 'video/mp4;codecs=avc1.640033';
    const H264_WEBM = 'video/webm;codecs=h264', VP8 = 'video/webm;codecs=vp8', VP9 = 'video/webm;codecs=vp9';
    const choix = [H264_AVC3, H264_AVC1, H264_WEBM, VP8, VP9, 'video/webm'];
    const type = choix.find(m => supporte(m)) || 'video/webm';
    const pixels = Math.max(1, (largeur || 1920) * (hauteur || 1080));
    const debit = ffmpeg
      ? Math.min(6e6, Math.max(2.5e6, Math.round(pixels * 2.5)))
      : Math.min(3.5e6, Math.max(1.5e6, Math.round(pixels * 1.4)));
    return { type, ext: type.startsWith('video/mp4') ? 'mp4' : 'webm', debit };
  }

  const api = { diffLignes, fenetre, surligner, echappe, choisirEntree, reperes, choisirFilm };
  if (typeof module !== 'undefined') module.exports = api; else racine.SceneLogique = api;
})(this);
