// Restricao dura: a extensao nunca escreve no SharePoint.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve(import.meta.dirname, '../../extensao');
const arquivos = fs.readdirSync(DIR, { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join(DIR, f));

test('nenhum metodo de escrita nem digest no codigo da extensao', () => {
  for (const f of arquivos) {
    const s = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(s, /\b(POST|PUT|DELETE|MERGE|PATCH)\b/, f);
    assert.doesNotMatch(s, /RequestDigest|X-HTTP-Method|_api\/contextinfo|IF-MATCH/i, f);
    assert.doesNotMatch(s, /XMLHttpRequest|sendBeacon/, f);
  }
});

test('o unico fetch e o GET do content script', () => {
  const comFetch = arquivos.filter((f) => /\bfetch\(/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(comFetch.map((f) => path.basename(f)), ['content.js']);
  const s = fs.readFileSync(path.join(DIR, 'content.js'), 'utf8');
  assert.equal((s.match(/method:/g) || []).length, 1);
  assert.match(s, /method: 'GET'/);
  assert.doesNotMatch(s, /body:/);
});

test('manifest pede so downloads + storage e o host do tenant', () => {
  const m = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
  assert.equal(m.manifest_version, 3);
  assert.deepEqual(m.permissions, ['downloads', 'storage']);
  assert.deepEqual(m.host_permissions, ['https://fanjasadvogados.sharepoint.com/*']);
});

test('o disco tambem so e lido: nada abre arquivo para escrita, cria ou apaga', () => {
  for (const f of arquivos) {
    const s = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(s, /createWritable|createSyncAccessHandle|removeEntry|\.move\(|create:\s*true/, f);
    assert.doesNotMatch(s, /mode:\s*['"]readwrite['"]/, f);
  }
  const popup = fs.readFileSync(path.join(DIR, 'popup.js'), 'utf8');
  for (const m of popup.matchAll(/showDirectoryPicker\(\{([^}]*)\}/g)) assert.match(m[1], /mode:\s*'read'/);
  assert.match(popup, /const o = \{ mode: 'read' \};/);
});
