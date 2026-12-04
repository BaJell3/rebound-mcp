// Language check for published files (from publish.json -> include):
// 1. No published file other than interface/textes.json and LISEZ-MOI.txt may contain a French accented letter or guillemets.
// 2. interface/textes.json must have the exact same keys (and placeholders) in both "fr" and "en".
// 3. Every data-t*, t(), Get-Texte, and settings field key used in code must exist in interface/textes.json.
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
// publish.json only exists in the workshop; a public clone or the kit checks every file it has.
const walk = d => fs.readdirSync(path.join(ROOT, d), { withFileTypes: true }).flatMap(e =>
  e.name === '.git' || e.name === 'node_modules' ? [] : e.isDirectory() ? walk(path.posix.join(d, e.name)) : [path.posix.join(d, e.name)]);
const pub = fs.existsSync(path.join(ROOT, 'publish.json'))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, 'publish.json'), 'utf8')).include
  : walk('.').map(f => f.replace(/^\.\//, ''));
const ALLOWED_FR = new Set(['interface/textes.json', 'LISEZ-MOI.txt']);
const BINARY = /\.(png|ico|gif|mp4|jpg|webp)$/i; // images hold random bytes, not text
const FR_CHARS = /[\u00e9\u00e8\u00e0\u00f9\u00e7\u00ea\u00e2\u00ee\u00f4\u00fb\u0153\u00ef\u00eb\u00fc\u00c9\u00c8\u00c0\u00d9\u00c7\u00ca\u00c2\u00ce\u00d4\u00db\u0152\u00cf\u00cb\u00dc\u00ab\u00bb]/;

const errors = [];

// 1. Scan published files for stray French characters
for (const rel of pub) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) { errors.push(`${rel}:1: published file missing on disk`); continue; }
  if (ALLOWED_FR.has(rel) || BINARY.test(rel)) continue;
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (FR_CHARS.test(line)) {
      errors.push(`${rel}:${idx + 1}: French accented letter or guillemet found -> ${line.trim().slice(0, 120)}`);
    }
  });
}

// 2. Validate interface/textes.json parity between fr and en
const textesPath = path.join(ROOT, 'interface/textes.json');
let textes = {};
try {
  textes = JSON.parse(fs.readFileSync(textesPath, 'utf8'));
} catch (e) {
  errors.push(`interface/textes.json:1: invalid JSON (${e.message})`);
}
const frKeys = textes.fr ? Object.keys(textes.fr) : [];
const enKeys = textes.en ? Object.keys(textes.en) : [];
if (!textes.fr || !textes.en) {
  errors.push('interface/textes.json:1: must contain both "fr" and "en" objects');
} else {
  const frSet = new Set(frKeys), enSet = new Set(enKeys);
  const textesLines = fs.readFileSync(textesPath, 'utf8').split(/\r?\n/);
  const findKeyLine = k => {
    const idx = textesLines.findIndex(l => l.includes(`"${k}"`));
    return idx >= 0 ? idx + 1 : 1;
  };
  for (const k of frKeys) {
    if (!enSet.has(k)) errors.push(`interface/textes.json:${findKeyLine(k)}: key "${k}" missing in "en"`);
  }
  for (const k of enKeys) {
    if (!frSet.has(k)) errors.push(`interface/textes.json:${findKeyLine(k)}: key "${k}" missing in "fr"`);
  }
  const placeholders = s => [...String(s).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort().join(',');
  for (const k of frKeys) {
    if (!enSet.has(k)) continue;
    if (typeof textes.fr[k] !== 'string' || typeof textes.en[k] !== 'string') {
      errors.push(`interface/textes.json:${findKeyLine(k)}: key "${k}" value must be a string in both languages`);
      continue;
    }
    if (placeholders(textes.fr[k]) !== placeholders(textes.en[k])) {
      errors.push(`interface/textes.json:${findKeyLine(k)}: placeholder mismatch for "${k}" (fr: {${placeholders(textes.fr[k])}}, en: {${placeholders(textes.en[k])}})`);
    }
  }
}

// 3. Check all key references in published code exist in textes.json
const frSet = new Set(frKeys), enSet = new Set(enKeys);
let keyRefs = 0;
function checkKey(rel, lineNum, key) {
  keyRefs++;
  if (!frSet.has(key) || !enSet.has(key)) {
    errors.push(`${rel}:${lineNum}: key "${key}" missing from interface/textes.json`);
  }
}

for (const rel of pub) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    const n = idx + 1;
    if (/\.(html|js)$/.test(rel)) {
      for (const m of line.matchAll(/data-t(?:-[a-z-]+)?="([^"]+)"/g)) checkKey(rel, n, m[1]);
      for (const m of line.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) checkKey(rel, n, m[1]);
    }
    if (/\.ps1$/.test(rel)) {
      for (const m of line.matchAll(/Get-Texte\s+['"]([^'"]+)['"]/g)) checkKey(rel, n, m[1]);
      if (rel === 'reglages/donnees.ps1') {
        for (const m of line.matchAll(/\b(?:Groupe|Libelle|Aide)\s*=\s*['"]([^'"]+)['"]/g)) checkKey(rel, n, m[1]);
        for (const m of line.matchAll(/['"](cfg\.(?:tunnel|trust_mode|funnel_port|sandbox_engine|sandbox_wsl_net)\.[a-z0-9_]+)['"]/g)) checkKey(rel, n, m[1]);
      }
    }
  });
}

if (errors.length) {
  for (const e of errors) console.log('FAIL  ' + e);
  process.exit(1);
}
console.log(`OK    ${pub.length} published files clean; ${frKeys.length} keys balanced in fr/en; ${keyRefs} code key references verified`);
