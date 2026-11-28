#!/usr/bin/env node
'use strict';
// PreToolUse guard. Reads the hook event JSON on stdin and decides allow / ask / deny.
//  - DENY : Read/Edit/Write on secret files (crypto_bot.env, .env*, keypairs, .pem)
//  - DENY : shell commands that actually READ, COPY, STAGE or WRITE those files
//           (cat, cp, source, git add, redirects, interpreters, recursive grep over their folder...)
//           Merely MENTIONING a name (echo, heredoc text, commit messages, ls, grep for the string) is fine.
//  - DENY : shell commands that hit Jupiter's live order endpoint (unless VOLHAWK_ALLOW_LIVE=1)
//  - ASK  : edits that add a live submitOrder( call outside trigger.js
// Fails open on parse errors so a hook bug never blocks all work.
// This guards against accidents, not a determined workaround.

const fs = require('fs');
const path = require('path');

const SECRET_FILE = /(^|[\\/])(crypto_bot\.env|\.env(\.(?!example|sample)[\w.-]*)?|id\.json|[\w.-]*keypair[\w.-]*\.json|[\w.-]*\.pem)$/i;
const LIVE_ORDER = /(trigger\/v2\/orders|submitOrder\s*\()/i;

// Commands that read file contents or move them around: a secret path among their args is blocked.
const READERS = new Set(('cat less more head tail tac nl bat view vi vim nano emacs cp mv scp rsync ln ' +
  'base64 xxd od hexdump strings cut sort uniq tr paste awk sed diff cmp comm source . dd tee ' +
  'curl wget openssl gpg zip tar 7z ' +
  'node nodejs python python3 ruby perl php bash sh zsh jq').split(' '));
const INTERPRETERS = new Set('node nodejs python python3 ruby perl php bash sh zsh jq'.split(' '));
// Search tools: the string appearing as a PATTERN is fine; an existing secret file (or a folder holding one) is not.
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
// git subcommands that stage or print file contents (not commit: its -m text is just words).
const GIT_READ = new Set(['add', 'mv', 'diff', 'show', 'stash', 'cat-file', 'archive', 'restore', 'checkout']);

function isSecretTok(t) {
  if (!t) return false;
  if (SECRET_FILE.test(t)) return true;
  return /[*?]/.test(t) && /(env|keypair|id\.json|\.pem)/i.test(t); // e.g. *.env
}
const clean = t => t.replace(/^["'`(]+|["'`);]+$/g, '').replace(/^@/, '');

function stripHeredocs(cmd) {
  return cmd.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, ' ');
}

function secretAccessInShell(command) {
  const cmd = stripHeredocs(command);
  for (const seg of cmd.split(/;|&&|\|\||\||&|\n/)) {
    const toks = seg.trim().split(/\s+/).map(clean).filter(Boolean);
    while (toks.length && /^\w+=/.test(toks[0])) toks.shift();          // VAR=value prefixes
    while (toks.length && ['sudo', 'time', 'nohup', 'command', 'exec'].includes(toks[0])) toks.shift();
    if (!toks.length) continue;
    const bin = path.basename(toks[0]);
    const args = toks.slice(1);

    // redirects: `< secret` reads, `> secret` / `>> secret` writes
    if (/(^|[^<])<\s*\S*(crypto_bot\.env|\.env(?![\w.-]*(example|sample))\b|keypair\S*\.json|id\.json|\.pem)/i.test(seg) && !/<</.test(seg)) return 'reads';
    if (/>>?\s*\S*(crypto_bot\.env|\.env(?![\w.-]*(example|sample))\b|keypair\S*\.json|id\.json|\.pem)/i.test(seg)) return 'writes';

    if (READERS.has(bin) && args.some(isSecretTok)) return 'reads or copies';
    // interpreters run arbitrary code: a secret name anywhere in their arguments counts
    if (INTERPRETERS.has(bin) && /(crypto_bot\.env|\.env(?![\w.-]*(example|sample))\b|keypair[\w.-]*\.json|id\.json|\.pem)/i.test(args.join(' '))) return 'runs code that may read';
    if (bin === 'git' && GIT_READ.has(args[0]) && args.slice(1).some(isSecretTok)) return 'stages or prints';
    if (SEARCHERS.has(bin)) {
      for (const a of args) {
        if (a.startsWith('-')) continue;
        let st;
        try { st = fs.statSync(a); } catch { continue; }
        if (st.isFile() && isSecretTok(a)) return 'searches the contents of';
        if (st.isDirectory()) {
          try { if (fs.readdirSync(a).some(f => SECRET_FILE.test(f))) return 'recursively searches a folder containing'; } catch {}
        }
      }
    }
  }
  return null;
}

function decide(ev) {
  const tool = ev.tool_name || '';
  const input = ev.tool_input || {};

  if (['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const p = input.file_path || input.notebook_path || '';
    if (SECRET_FILE.test(p)) return ['deny', `Blocked: ${p} looks like a secrets/keypair file. Never read or write these; use .env.example for templates.`];
    const added = [input.new_string, input.content, ...(input.edits || []).map(e => e.new_string)].filter(Boolean).join('\n');
    if (/submitOrder\s*\(/.test(added) && !/[\\/]trigger\.js$/.test(p)) {
      return ['ask', 'This edit adds a live submitOrder() call. That can place real Jupiter orders. Confirm it is gated behind an explicit live-trading flag.'];
    }
  }

  if (tool === 'Bash') {
    const cmd = input.command || '';
    const how = secretAccessInShell(cmd);
    if (how) return ['deny', `Blocked: this command ${how} a secrets/keypair file (env file, keypair, .pem). Mentioning the name is fine; accessing it is not.`];
    if (LIVE_ORDER.test(stripHeredocs(cmd)) && process.env.VOLHAWK_ALLOW_LIVE !== '1') {
      return ['deny', 'Blocked: command would hit Jupiter live order submission. Set VOLHAWK_ALLOW_LIVE=1 deliberately to allow it.'];
    }
  }
  return null;
}

module.exports = { decide };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', c => (raw += c));
  process.stdin.on('end', () => {
    let ev;
    try { ev = JSON.parse(raw); } catch { process.exit(0); }
    let r;
    try { r = decide(ev); } catch { process.exit(0); }
    if (r) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: r[0], permissionDecisionReason: r[1] } }));
    process.exit(0);
  });
}
