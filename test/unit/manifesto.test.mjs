import test from 'node:test';
import assert from 'node:assert/strict';
import { montarManifesto, compactar, descompactar, diffSnapshots } from '../../extensao/lib/manifesto.js';

const ALVO = '/sites/x/Docs/Alvo';
const arq = (relPath, uniqueId, size = 10, etag = '"{A},1"', extra = {}) => ({
  relPath, name: relPath.split('/').pop(), size, lastModified: '2026-01-01T00:00:00Z', uniqueId, etag,
  serverRelativeUrl: ALVO + '/' + relPath, ...extra,
});

test('manifest no formato pedido e compactacao sem perda', () => {
  const m = montarManifesto({
    pastaAlvo: ALVO,
    geradoEm: '2026-12-09T00:00:00Z',
    pastas: [{ relPath: '', qtdArquivos: 1, qtdSubpastas: 1, somaBytes: 10 }, { relPath: 'A', qtdArquivos: 1, qtdSubpastas: 0, somaBytes: 5 }],
    arquivos: [arq('x.pdf', 'id1'), arq('A/y.pdf', 'id2', 5, '"{B},2"', { serverRelativeUrl: '/fora/do/padrao.pdf' })],
  });
  assert.deepEqual(Object.keys(m).slice(0, 5), ['geradoEm', 'pastaAlvo', 'pastas', 'arquivos', 'totais']);
  assert.deepEqual(Object.keys(m.pastas[0]), ['relPath', 'vazia', 'qtdArquivos', 'qtdSubpastas', 'somaBytes']);
  assert.deepEqual(Object.keys(m.arquivos[0]), ['relPath', 'name', 'size', 'lastModified', 'uniqueId', 'etag', 'serverRelativeUrl']);
  assert.deepEqual(m.totais, { pastas: 2, arquivos: 2, bytes: 15 });
  assert.deepEqual(descompactar(JSON.parse(JSON.stringify(compactar(m)))), m);
});

test('diff por UniqueId: adicionado, removido, renomeado, movido, modificado', () => {
  const base = { pastaAlvo: ALVO, pastas: [{ relPath: '', qtdArquivos: 0, qtdSubpastas: 0, somaBytes: 0 }] };
  const m1 = montarManifesto({ ...base, geradoEm: 't1', arquivos: [
    arq('a.pdf', 'A'), arq('b.pdf', 'B'), arq('c.pdf', 'C'), arq('d.pdf', 'D'), arq('e.pdf', 'E'),
  ] });
  const m2 = montarManifesto({ ...base, geradoEm: 't2', arquivos: [
    arq('a.pdf', 'A'),
    arq('b-novo.pdf', 'B'),
    arq('Sub/c.pdf', 'C'),
    arq('d.pdf', 'D', 99, '"{A},2"'),
    arq('f.pdf', 'F'),
  ] });
  const d = diffSnapshots(m1, m2);
  assert.deepEqual(d.totais, { adicionados: 1, removidos: 1, renomeados: 2, modificados: 1 });
  assert.equal(d.adicionados[0].relPath, 'f.pdf');
  assert.equal(d.removidos[0].relPath, 'e.pdf');
  assert.deepEqual(d.renomeados.map((r) => [r.de, r.para, r.tipo]), [['b.pdf', 'b-novo.pdf', 'renomeado'], ['c.pdf', 'Sub/c.pdf', 'movido']]);
  assert.equal(d.modificados[0].depois.size, 99);
});
