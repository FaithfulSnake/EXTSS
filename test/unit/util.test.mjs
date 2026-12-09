import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRetryAfter, hashCurto, utf8Base64, backoff, normalizador, dirname, basename } from '../../extensao/lib/util.js';

test('Retry-After em segundos e em data HTTP', () => {
  assert.equal(parseRetryAfter('120'), 120_000);
  assert.equal(parseRetryAfter(' 0 '), 0);
  const agora = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:30 GMT', agora), 30_000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter('lixo'), null);
});

test('backoff exponencial com teto', () => {
  assert.deepEqual([1, 2, 3, 4, 10].map((n) => backoff(n, 15_000, 600_000)), [15_000, 30_000, 60_000, 120_000, 600_000]);
});

test('hash curto deterministico', () => {
  assert.equal(hashCurto('a/b.pdf'), hashCurto('a/b.pdf'));
  assert.notEqual(hashCurto('a/b.pdf'), hashCurto('a/c.pdf'));
  assert.match(hashCurto('x'), /^[0-9a-z]{6}$/);
});

test('base64 de UTF-8', () => {
  const t = JSON.stringify({ nome: 'Petição nº 1 – ação 😀' });
  assert.equal(Buffer.from(utf8Base64(t), 'base64').toString('utf8'), t);
});

test('normalizador: barras, NFC e caixa', () => {
  const n = normalizador(true);
  assert.equal(n('C:\\Users\\X\\Downloads\\CD\\Ac\u0327a\u0303o.PDF'), 'c:/users/x/downloads/cd/ação.pdf');
  assert.equal(normalizador(false)('A\\B'), 'A/B');
  assert.equal(dirname('a/b/c'), 'a/b');
  assert.equal(dirname('c'), '');
  assert.equal(basename('a/b/c'), 'c');
});
