'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeSqlText, inspectSqlFile, WRITE_WORDS, ALLOWED_META } = require('../lib/sqlfile');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlfile-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const w = (name, content) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
};

test('exports the constant lists', () => {
  assert.deepEqual(WRITE_WORDS, ['COMMIT', 'DELETE', 'UPDATE', 'INSERT', 'DROP', 'TRUNCATE', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'MERGE', 'DO', 'CALL', 'COPY', 'REFRESH', 'VACUUM', 'REINDEX', 'CLUSTER', 'LOCK', 'COMMENT']);
  assert.deepEqual(ALLOWED_META, ['set', 'unset', 'echo', 'qecho', 'timing', 'pset', 'x', 'if', 'elif', 'else', 'endif']);
});

test('analyze: comments and literals are ignored', () => {
  const r = analyzeSqlText("-- COMMIT\n/* DELETE /* x */ y */ SELECT 'DROP TABLE a', \"UPDATE\", $t$ INSERT $t$;");
  assert.deepEqual(r.writes, []);
  assert.equal(r.commits, false);
});

test('analyze: write words found in order without duplicates', () => {
  const r = analyzeSqlText('BEGIN; update a set x=1; INSERT INTO b VALUES (1); delete from c; update d set y=2; ROLLBACK;');
  assert.deepEqual(r.writes, ['UPDATE', 'INSERT', 'DELETE']);
  assert.equal(r.endsInRollback, true);
  assert.equal(r.commits, false);
});

test('analyze: COMMIT in the middle', () => {
  const r = analyzeSqlText('BEGIN; DELETE FROM a; COMMIT; BEGIN; SELECT 1; ROLLBACK;');
  assert.equal(r.commits, true);
  assert.equal(r.endsInRollback, true);
});

test('analyze: ends in COMMIT', () => {
  const r = analyzeSqlText('BEGIN; UPDATE a SET x=1;\nCOMMIT;\n-- fin\n');
  assert.equal(r.endsInRollback, false);
  assert.equal(r.commits, true);
});

test('analyze: END and ABORT', () => {
  assert.equal(analyzeSqlText('BEGIN; SELECT 1; END;').commits, true);
  assert.equal(analyzeSqlText('BEGIN; SELECT 1; ABORT;').endsInRollback, true);
  assert.equal(analyzeSqlText('SELECT CASE WHEN true THEN 1 END; ROLLBACK;').commits, false);
});

test('analyze: trailing meta-command lines are ignored for the last statement', () => {
  assert.equal(analyzeSqlText('BEGIN; SELECT 1; ROLLBACK;\n\\echo done\n').endsInRollback, true);
});

test('analyze: allowed meta-commands pass', () => {
  const r = analyzeSqlText("\\set a 'x'\n\\echo :a\n\\if :{?a}\n\\endif\nSELECT :'a';");
  assert.deepEqual(r.forbiddenMeta, []);
});

test('analyze: forbidden meta-commands', () => {
  for (const t of ['\\! ls', '\\i other.sql', '\\o out.txt', "\\copy t to 'f'", 'SELECT 1 \\g', '\\echo a \\! x', '\\set a `date`', '\\\\']) {
    assert.ok(analyzeSqlText(t).forbiddenMeta.length >= 1, t);
  }
  assert.deepEqual(analyzeSqlText('\\! ls\n\\! pwd\n\\i x').forbiddenMeta, ['\\!', '\\i']);
});

test('analyze: backslash inside a quoted literal is not a meta-command', () => {
  assert.deepEqual(analyzeSqlText("SELECT 'a\\!b', E'c\\'d';").forbiddenMeta, []);
});

test('analyze: CRLF and BOM', () => {
  const lf = "\\set a 'x'\nBEGIN;\nDELETE FROM t;\nROLLBACK;\n";
  const crlf = '﻿' + lf.replace(/\n/g, '\r\n');
  assert.deepEqual(analyzeSqlText(crlf), analyzeSqlText(lf));
  assert.equal(analyzeSqlText(crlf).endsInRollback, true);
});

test('inspect: ok for a plain .sql', () => {
  const p = w('plain.sql', 'BEGIN; SELECT 1; ROLLBACK;');
  const r = inspectSqlFile(p);
  assert.equal(r.ok, true);
  assert.equal(r.real, fs.realpathSync(p));
  assert.equal(r.size, 26);
  assert.match(r.sha12, /^[0-9a-f]{12}$/);
  assert.equal(r.analysis.endsInRollback, true);
});

test('inspect: a.SQL is accepted', () => {
  assert.equal(inspectSqlFile(w('a.SQL', 'SELECT 1;')).ok, true);
});

test('inspect: rejects', () => {
  const rej = (v, re) => {
    const r = inspectSqlFile(v);
    assert.equal(r.ok, false, String(v));
    assert.match(r.reason, re, String(v));
  };
  rej(undefined, /absolute/);
  rej('', /absolute/);
  rej(['x.sql'], /absolute/);
  rej('rel/a.sql', /absolute/);
  if (process.platform === 'win32') rej('\\\\srv\\share\\a.sql', /UNC/);
  rej(path.join(dir, 'a\nb.sql'), /control characters/);
  rej(w('a.txt', 'SELECT 1;'), /\.sql/);
  rej(path.join(dir, 'missing.sql'), /exist/);
  fs.mkdirSync(path.join(dir, 'x.sql'));
  rej(path.join(dir, 'x.sql'), /regular file/);
  rej(w('empty.sql', ''), /empty/);
  rej(w('big.sql', Buffer.alloc(262144 + 1, 0x20)), /too large/);
  assert.equal(inspectSqlFile(w('max.sql', Buffer.alloc(262144, 0x20))).ok, true);
  rej(w('bad.sql', Buffer.from([0xff, 0xfe])), /UTF-8/);
  rej(w('prod.env.sql', 'SELECT 1;'), /credential/);
});

test('inspect: symlink to a credential file is rejected', (t) => {
  const target = w('.env', 'X=1');
  const link = path.join(dir, 'ok.sql');
  try { fs.symlinkSync(target, link); } catch { t.skip('symlink not permitted'); return; }
  const r = inspectSqlFile(link);
  assert.equal(r.ok, false);
  assert.match(r.reason, /credential/);
});

test('analyze: dollar-quote after a digit is forbidden', () => {
  assert.notDeepEqual(analyzeSqlText("SELECT 1$$ ' $$\n\\! id\n; SELECT '").forbiddenMeta, []);
});

test('analyze: NUL byte is forbidden', () => {
  assert.ok(analyzeSqlText("SELECT 1 \0'\n\\! id\n'").forbiddenMeta.length >= 1);
});

test('inspect: rejects mixed-separator UNC', (t) => {
  if (process.platform !== 'win32') { t.skip('win32 only'); return; }
  const r = inspectSqlFile('/\\srv\\share\\a.sql');
  assert.equal(r.ok, false);
  assert.match(r.reason, /UNC/);
});

test('inspect: rejects a file containing NUL bytes', () => {
  const r = inspectSqlFile(w('nul.sql', Buffer.from('SELECT 1;\0\n')));
  assert.equal(r.ok, false);
  assert.match(r.reason, /NUL/);
});

test('analyze: unterminated quote in meta-command line does not swallow the next line', () => {
  assert.ok(analyzeSqlText("\\echo 'x\n\\! id\n").forbiddenMeta.includes('\\!'));
  assert.ok(analyzeSqlText("\\echo 'x\n\\! id\n'\n").forbiddenMeta.includes('\\!'));
});

test('analyze: unterminated literal at EOF is forbidden', () => {
  for (const t of ["SELECT 'abc", 'SELECT "abc', 'SELECT 1 /* abc', 'SELECT $a$ abc']) {
    assert.ok(analyzeSqlText(t).forbiddenMeta.includes('<unterminated>'), t);
  }
  assert.deepEqual(analyzeSqlText('SELECT 1;').forbiddenMeta, []);
  assert.deepEqual(analyzeSqlText("SELECT 'a'").forbiddenMeta, []);
});

test('analyze: backslash escapes the quote inside a meta-command argument (C1)', () => {
  const r = analyzeSqlText(String.raw`\echo '\'' \! id` + '\nSELECT 1;');
  assert.ok(r.forbiddenMeta.includes('\\!') || r.forbiddenMeta.includes('<unterminated>'), JSON.stringify(r.forbiddenMeta));
});

test('analyze: unterminated quote in a meta-command line is forbidden (C1)', () => {
  assert.ok(analyzeSqlText(String.raw`\echo 'x` + '\nSELECT 1;').forbiddenMeta.includes('<unterminated>'));
  assert.ok(analyzeSqlText("\\echo 'x\\\nSELECT 1;").forbiddenMeta.includes('<unterminated>'));
  assert.deepEqual(analyzeSqlText(String.raw`\set a 'it''s'` + '\n' + String.raw`\echo 'a\'b'` + '\nSELECT 1;').forbiddenMeta, []);
});

test('analyze: bare psql variable interpolation in SQL is forbidden (C2)', () => {
  assert.ok(analyzeSqlText(String.raw`\set q 'DELETE FROM users'` + '\n:q;\n').forbiddenMeta.includes(':q'));
  const ab = String.raw`\set a 'COMM'` + '\n' + String.raw`\set b 'IT'` + '\nBEGIN; UPDATE t SET x=1; ROLLBACK; :a:b;\n';
  assert.ok(analyzeSqlText(ab).forbiddenMeta.includes(':a'));
  assert.ok(analyzeSqlText(String.raw`\set x '\\! id'` + '\n:x\n').forbiddenMeta.includes(':x'));
  assert.ok(analyzeSqlText('SELECT :1;').forbiddenMeta.includes(':1'));
});

test('analyze: quoted variables, casts and existence tests stay clean (C2)', () => {
  const clean = [
    "SELECT :'id';", 'SELECT :"col" FROM t;', 'SELECT x::int FROM t;', "SELECT '1'::int;",
    String.raw`\if :{?a}` + '\n' + String.raw`\endif` + '\nSELECT 1;', 'SELECT :{?a};',
    String.raw`\set a 'x'` + '\n' + String.raw`\echo :a` + '\nSELECT 1;',
  ];
  for (const t of clean) assert.deepEqual(analyzeSqlText(t).forbiddenMeta, [], t);
});

test('analyze: writes outside a transaction are autocommitted (I1)', () => {
  assert.equal(analyzeSqlText('DELETE FROM users; ROLLBACK;').writesOutsideTx, true);
  assert.equal(analyzeSqlText('WITH d AS (DELETE FROM users RETURNING 1) SELECT 1; ROLLBACK;').writesOutsideTx, true);
  assert.equal(analyzeSqlText('BEGIN; DELETE FROM users; ROLLBACK;').writesOutsideTx, false);
  assert.equal(analyzeSqlText('START TRANSACTION; DELETE FROM a; ROLLBACK; DELETE FROM b;').writesOutsideTx, true);
  assert.equal(analyzeSqlText('SELECT 1; ROLLBACK;').writesOutsideTx, false);
});

test('analyze: double quotes in a meta-command argument do not hide a backslash command (N1)', () => {
  const echo = String.raw`\echo "'" \! id #'` + '\nSELECT 1;';
  assert.ok(analyzeSqlText(echo).forbiddenMeta.includes('\\!'), JSON.stringify(analyzeSqlText(echo).forbiddenMeta));
  const set = String.raw`\set v "'" \! touch /tmp/pwn #'` + '\nSELECT 1;';
  assert.ok(analyzeSqlText(set).forbiddenMeta.includes('\\!'), JSON.stringify(analyzeSqlText(set).forbiddenMeta));
  const reopened = analyzeSqlText(String.raw`\echo "a\"b" \! x` + '\nSELECT 1;').forbiddenMeta;
  assert.ok(reopened.includes('\\!') || reopened.includes('<unterminated>'), JSON.stringify(reopened));
});

test('analyze: double-quoted meta-command arguments stay clean (N1)', () => {
  assert.deepEqual(analyzeSqlText(String.raw`\echo "a b"` + '\nSELECT 1;').forbiddenMeta, []);
  assert.deepEqual(analyzeSqlText(String.raw`\set a "x y"` + '\nSELECT 1;').forbiddenMeta, []);
});

test('analyze: conditional blocks around BEGIN count as autocommit (N2)', () => {
  const t = String.raw`\if false` + '\nBEGIN;\n' + String.raw`\endif` + '\nDELETE FROM users;\nROLLBACK;\n';
  assert.equal(analyzeSqlText(t).writesOutsideTx, true);
  const e = String.raw`\if true` + '\nSELECT 1;\n' + String.raw`\else` + '\nSELECT 2;\n' + String.raw`\endif` + '\nBEGIN; DELETE FROM users; ROLLBACK;\n';
  assert.equal(analyzeSqlText(e).writesOutsideTx, true);
  assert.equal(analyzeSqlText(String.raw`\if true` + '\n' + String.raw`\endif` + '\nSELECT 1;\n').writesOutsideTx, false);
});

test('analyze: a malformed BEGIN does not open a transaction (N2)', () => {
  assert.equal(analyzeSqlText('BEGIN garbage; DELETE FROM users; ROLLBACK;').writesOutsideTx, true);
  for (const b of ['BEGIN', 'begin', 'BEGIN TRANSACTION', 'BEGIN WORK', 'START TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'BEGIN READ ONLY',
    'BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE', 'START  TRANSACTION\n  READ ONLY  NOT DEFERRABLE']) {
    assert.equal(analyzeSqlText(`${b}; DELETE FROM users; ROLLBACK;`).writesOutsideTx, false, b);
  }
  // A trailing comma is a PostgreSQL syntax error, so BEGIN does nothing and the write autocommits (N2b).
  for (const b of ['BEGIN READ ONLY,', 'BEGIN READ ONLY ,', 'BEGIN READ ONLY , ']) {
    assert.equal(analyzeSqlText(`${b}; DELETE FROM users; ROLLBACK;`).writesOutsideTx, true, b);
  }
  assert.equal(analyzeSqlText('BEGIN ISOLATION LEVEL SERIALIZABLE,READ ONLY; DELETE FROM users; ROLLBACK;').writesOutsideTx, false);
  // Must not backtrack exponentially (a [A-Z ]+ isolation level would hang here).
  const slow = 'BEGIN' + ' ISOLATION LEVEL READ ONLY'.repeat(40) + ' 1; DELETE FROM users; ROLLBACK;';
  assert.equal(analyzeSqlText(slow).writesOutsideTx, true);
});

test('analyze: PREPARE TRANSACTION ends the transaction (N2)', () => {
  assert.equal(analyzeSqlText("BEGIN; DELETE FROM a; PREPARE TRANSACTION 'x'; DELETE FROM b; ROLLBACK;").writesOutsideTx, true);
});

test('analyze: COPY and other write words (I2)', () => {
  assert.deepEqual(analyzeSqlText('COPY t FROM STDIN;\n1\tx\n').writes, ['COPY']);
  for (const word of ['REFRESH', 'VACUUM', 'REINDEX', 'CLUSTER', 'LOCK', 'COMMENT']) {
    assert.ok(analyzeSqlText(`${word} x;`).writes.includes(word), word);
  }
});

test('inspect: UNC path after realpath is rejected (M1)', (t) => {
  const f = w('m1.sql', 'SELECT 1;\n');
  t.mock.method(fs, 'realpathSync', () => String.raw`\\srv\share\m1.sql`);
  const r = inspectSqlFile(f);
  assert.equal(r.ok, false);
  assert.match(r.reason, /UNC/);
});
