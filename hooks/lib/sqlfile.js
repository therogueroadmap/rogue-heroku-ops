'use strict';
// Static inspection of a psql script file (pg_psql_file): lexical analysis of the SQL text and safety checks on the path.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isCredentialPath } = require('./policy');

const WRITE_WORDS = ['COMMIT', 'DELETE', 'UPDATE', 'INSERT', 'DROP', 'TRUNCATE', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'MERGE', 'DO', 'CALL', 'COPY', 'REFRESH', 'VACUUM', 'REINDEX', 'CLUSTER', 'LOCK', 'COMMENT'];
const TX_WORDS = ['BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT'];
const ALLOWED_META = ['set', 'unset', 'echo', 'qecho', 'timing', 'pset', 'x', 'if', 'elif', 'else', 'endif'];
const MAX_BYTES = 262144;

const isIdent = (c) => c !== undefined && /[A-Za-z0-9_$\x80-￿]/.test(c);

/** Scans the text once; returns the SQL with comments/literals/meta-commands blanked, and the forbidden meta-commands. */
function scan(text) {
  const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const n = src.length;
  let sql = '';
  const forbidden = [];
  const forbid = (m) => { if (!forbidden.includes(m)) forbidden.push(m); };
  let i = 0;
  let inMeta = false; // inside the argument list of a meta-command (until end of line)
  let conditional = false; // saw \if, \elif or \else: psql may skip any statement

  // Skips a quoted run starting at the opening quote; returns the index after the closing quote.
  // With stopAtNewline (meta-command arguments) an unterminated quote ends at the end of the line and fails closed.
  // Reaching EOF without a closing quote fails closed.
  const skipQuoted = (start, q, backslashEscapes, stopAtNewline = false) => {
    let j = start + 1;
    while (j < n) {
      if (stopAtNewline && src[j] === '\n') { forbid('<unterminated>'); return j; }
      if (backslashEscapes && src[j] === '\\') { j += stopAtNewline && src[j + 1] === '\n' ? 1 : 2; continue; }
      if (src[j] === q) {
        if (src[j + 1] === q) { j += 2; continue; }
        return j + 1;
      }
      j++;
    }
    forbid('<unterminated>');
    return n;
  };

  while (i < n) {
    const c = src[i];
    if (c === '\n') { inMeta = false; sql += c; i++; continue; }
    if (c === '\\') {
      let name = '';
      if ('!\\?'.includes(src[i + 1] || ' ')) name = src[i + 1];
      else { const m = /^[A-Za-z]+/.exec(src.slice(i + 1)); name = m ? m[0] : (src[i + 1] || ''); }
      if (!ALLOWED_META.includes(name)) forbid('\\' + name);
      if (['if', 'elif', 'else'].includes(name)) conditional = true;
      i += 1 + name.length;
      inMeta = true;
      sql += ' ';
      continue;
    }
    if (inMeta) {
      // psql meta-command arguments: "..." is a span where ' is literal ("" reopens a span).
      if (c === '"') { i = skipQuoted(i, '"', false, true); continue; }
      // Inside '...' a backslash quotes the next character.
      if (c === "'") { i = skipQuoted(i, "'", true, true); continue; }
      if (c === '`') forbid('`');
      i++;
      continue;
    }
    if (c === '-' && src[i + 1] === '-') {
      while (i < n && src[i] !== '\n') i++;
      sql += ' ';
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') { depth++; i += 2; }
        else if (src[i] === '*' && src[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      if (depth > 0) forbid('<unterminated>');
      sql += ' ';
      continue;
    }
    if (c === "'") {
      const escape = (src[i - 1] === 'E' || src[i - 1] === 'e') && !isIdent(src[i - 2]);
      i = skipQuoted(i, "'", escape);
      sql += ' ';
      continue;
    }
    if (c === '"') { i = skipQuoted(i, '"', false); sql += ' '; continue; }
    if (c === '$' && (!isIdent(src[i - 1]) || /[0-9]/.test(src[i - 1]))) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i));
      if (m) {
        // psql opens a dollar-quote after a digit; any ambiguity with the tokenizer is denied.
        if (isIdent(src[i - 1])) forbid('$');
        const end = src.indexOf(m[0], i + m[0].length);
        if (end === -1) forbid('<unterminated>');
        i = end === -1 ? n : end + m[0].length;
        sql += ' ';
        continue;
      }
    }
    // psql interpolates a bare :name in SQL; :'name', :"name" and :{?name} are allowed, :: is a cast.
    // Array slices such as a[1:n] are denied too (accepted false positive).
    if (c === ':') {
      if (src[i + 1] === ':') { sql += '::'; i += 2; continue; }
      const m = /^[A-Za-z0-9_\x80-￿]+/.exec(src.slice(i + 1));
      if (m) { forbid(':' + m[0]); i += 1 + m[0].length; sql += ' '; continue; }
    }
    sql += c;
    i++;
  }
  return { sql, forbidden, conditional };
}

// Only these forms open a transaction; any other BEGIN/START is treated as autocommit (fail closed).
// Isolation levels are listed explicitly (instead of [A-Z ]+) so the repetition cannot backtrack exponentially.
// Modes are separated by a comma or whitespace; a comma must be followed by a mode (a trailing comma is a PostgreSQL syntax error).
const TX_MODE = String.raw`(ISOLATION\s+LEVEL\s+(SERIALIZABLE|REPEATABLE\s+READ|READ\s+COMMITTED|READ\s+UNCOMMITTED)|READ\s+(ONLY|WRITE)|(NOT\s+)?DEFERRABLE)`;
const TX_OPEN = new RegExp(
  String.raw`^(BEGIN(\s+(WORK|TRANSACTION))?|START\s+TRANSACTION)(\s+` + TX_MODE +
  String.raw`(\s*,\s*` + TX_MODE + String.raw`|\s+` + TX_MODE + String.raw`)*)?$`, 'i');

function analyzeSqlText(text) {
  const { sql, forbidden, conditional } = scan(String(text));
  if (String(text).includes('\0') && !forbidden.includes('\\0')) forbidden.push('\\0');
  const writes = [];
  for (const m of sql.matchAll(/[A-Za-z_]+/g)) {
    const word = m[0].toUpperCase();
    if (WRITE_WORDS.includes(word) && !writes.includes(word)) writes.push(word);
  }
  const statements = sql.split(';').map((s) => s.trim()).filter(Boolean);
  const first = (s) => ((/^[A-Za-z_]+/.exec(s) || [''])[0]).toUpperCase();
  const commits = statements.some((s) => ['COMMIT', 'END'].includes(first(s)));
  const last = statements.length ? first(statements[statements.length - 1]) : '';
  // A write outside BEGIN/START ... COMMIT/END/ROLLBACK/ABORT is autocommitted by psql.
  // Any write word in the statement counts (not only the first word): WITH ... DELETE, EXPLAIN ANALYZE DELETE.
  let inTx = false;
  let writesOutsideTx = false;
  for (const s of statements) {
    const fw = first(s);
    if (fw === 'BEGIN' || fw === 'START') inTx = TX_OPEN.test(s.replace(/\s+/g, ' '));
    else if (TX_WORDS.includes(fw) || /^PREPARE\s+TRANSACTION\b/i.test(s)) inTx = false;
    else if (!inTx && (s.match(/[A-Za-z_]+/g) || []).some((x) => WRITE_WORDS.includes(x.toUpperCase()))) writesOutsideTx = true;
  }
  // Under \if/\elif/\else psql may skip a BEGIN, so any write may be autocommitted.
  if (conditional && writes.length > 0) writesOutsideTx = true;
  return { writes, commits, endsInRollback: last === 'ROLLBACK' || last === 'ABORT', writesOutsideTx, forbiddenMeta: forbidden };
}

function inspectSqlFile(file) {
  try {
    if (typeof file !== 'string' || file === '' || !path.isAbsolute(file)) return { ok: false, reason: 'file must be an absolute path' };
    if (/^[\\/]{2}/.test(file)) return { ok: false, reason: 'UNC paths are not allowed' };
    if (/[\x00-\x1f\x7f]/.test(file)) return { ok: false, reason: 'path contains control characters' };
    if (path.extname(file).toLowerCase() !== '.sql') return { ok: false, reason: 'file must have a .sql extension' };
    let real;
    try { real = fs.realpathSync(file); } catch { return { ok: false, reason: 'file does not exist' }; }
    if (/^[\\/]{2}/.test(real)) return { ok: false, reason: 'UNC paths are not allowed (resolved path)' };
    const st = fs.statSync(real);
    if (!st.isFile()) return { ok: false, reason: 'path is not a regular file' };
    if (isCredentialPath(path.basename(real)) || isCredentialPath(path.basename(file))) return { ok: false, reason: 'file looks like a credential file' };
    if (st.size === 0) return { ok: false, reason: 'file is empty' };
    if (st.size > MAX_BYTES) return { ok: false, reason: 'file is too large (max 256 KB)' };
    const bytes = fs.readFileSync(real);
    if (bytes.length === 0) return { ok: false, reason: 'file is empty' };
    if (bytes.length > MAX_BYTES) return { ok: false, reason: 'file is too large (max 256 KB)' };
    if (bytes.includes(0)) return { ok: false, reason: 'file contains NUL bytes' };
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return { ok: false, reason: 'file is not valid UTF-8' }; }
    const sha12 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    return { ok: true, real, size: bytes.length, sha12, analysis: analyzeSqlText(text) };
  } catch {
    return { ok: false, reason: 'file could not be inspected' };
  }
}

module.exports = { WRITE_WORDS, ALLOWED_META, analyzeSqlText, inspectSqlFile };
