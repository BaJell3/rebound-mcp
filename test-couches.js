// Layer check (AGENTS.md, Architecture): the MCP server never imports the window (interface/) nor the supervisor.
// Node side: server.js and easy-mcp.js; Rust side: every module but ui.rs, supervisor.rs, sandbox.rs and main.rs (which wires them).
const fs = require('fs');
const path = require('path');

const RUST_HORS_SERVEUR = new Set(['ui.rs', 'native_ui.rs', 'supervisor.rs', 'sandbox.rs', 'main.rs']);
const INTERDIT_NODE = /require\([^)]*(interface|superviseur)\/|from\s+['"][^'"]*(interface|superviseur)\//;
const INTERDIT_RUST = /crate::(ui|supervisor)\b|include_(bytes|str)!\([^)]*(interface|superviseur)\//;

function violations(texte, motif) {
  return texte.split(/\r?\n/)
    .map((l, i) => [i + 1, l])
    .filter(([, l]) => !/^\s*(\/\/|\*|#)/.test(l) && motif.test(l));
}

// self-check: the patterns catch a real violation and ignore comments
console.assert(violations("const x = require('./interface/app.js');", INTERDIT_NODE).length === 1);
console.assert(violations('// see interface/serveur.ps1', INTERDIT_NODE).length === 0);
console.assert(violations('use crate::supervisor::read_box_state;', INTERDIT_RUST).length === 1);

const fichiers = [
  ...['server.js', 'easy-mcp.js'].map(f => [f, INTERDIT_NODE]),
  ...fs.readdirSync(path.join(__dirname, 'rust', 'src'))
    .filter(f => f.endsWith('.rs') && !RUST_HORS_SERVEUR.has(f))
    .map(f => [path.join('rust', 'src', f), INTERDIT_RUST]),
];
let echecs = 0;
for (const [f, motif] of fichiers) {
  for (const [n, l] of violations(fs.readFileSync(path.join(__dirname, f), 'utf8'), motif)) {
    echecs++;
    console.log(`FAIL ${f}:${n} ${l.trim()}`);
  }
}
console.log(echecs ? `${echecs} layer violation(s)` : `OK   layers: ${fichiers.length} server files import neither the window nor the supervisor`);

// Version parity check: package.json, rust/Cargo.toml and (in workshop) publish.json must match.
const pkgVer = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
const cargoToml = fs.readFileSync(path.join(__dirname, 'rust', 'Cargo.toml'), 'utf8');
const cargoMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
const cargoVer = cargoMatch ? cargoMatch[1] : '';
const pubPath = path.join(__dirname, 'publish.json');
const pubVer = fs.existsSync(pubPath) ? JSON.parse(fs.readFileSync(pubPath, 'utf8')).version : pkgVer;
if (!pkgVer || pkgVer !== cargoVer || pkgVer !== pubVer) {
  console.log(`FAIL version mismatch: package.json=${pkgVer} rust/Cargo.toml=${cargoVer} publish.json=${pubVer}`);
  echecs++;
} else {
  console.log(`OK   versions aligned (${pkgVer})`);
}
process.exit(echecs ? 1 : 0);
