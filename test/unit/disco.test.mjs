import test from 'node:test';
import assert from 'node:assert/strict';
import { compararComDisco, varrerPasta } from '../../extensao/lib/disco.js';
import { conferirArquivo } from '../../extensao/lib/conferencia.js';
import { linhasVisuais, linhasVisuaisDisco } from '../../extensao/lib/relatorios.js';
import { tabelaPorPasta } from '../../extensao/lib/conferencia.js';
import { normalizador } from '../../extensao/lib/util.js';

const norm = normalizador(true);

// Arvore original: raiz com 1 arquivo, A (2 arquivos, subpasta vazia), B/C (1 arquivo), Vazia
const manifest = {
  pastas: [
    { relPath: '', qtdArquivos: 1, qtdSubpastas: 3, somaBytes: 5 },
    { relPath: 'A', qtdArquivos: 2, qtdSubpastas: 1, somaBytes: 30 },
    { relPath: 'A/Oca', qtdArquivos: 0, qtdSubpastas: 0, somaBytes: 0 },
    { relPath: 'B', qtdArquivos: 0, qtdSubpastas: 1, somaBytes: 0 },
    { relPath: 'B/C', qtdArquivos: 1, qtdSubpastas: 0, somaBytes: 7 },
    { relPath: 'Vazia', qtdArquivos: 0, qtdSubpastas: 0, somaBytes: 0 },
  ],
  arquivos: [
    { relPath: 'raiz.txt', size: 5 },
    { relPath: 'A/um.pdf', size: 10 },
    { relPath: 'A/dois?.pdf', size: 20 },
    { relPath: 'B/C/tres.pdf', size: 7 },
  ],
};
const localDe = (rel) => (rel === 'A/dois?.pdf' ? 'A/dois_.pdf' : rel);
const pastaLocalDe = (rel) => rel;
const comparar = (varredura, esperadoDe) =>
  compararComDisco({ manifest, localDe, pastaLocalDe, esperadoDe, varredura, norm });

const tudoCerto = {
  arquivos: [['raiz.txt', 5], ['A/um.pdf', 10], ['A/dois_.pdf', 20], ['B/C/tres.pdf', 7], ['_manifest.json', 999], ['_conferencia.json', 50]],
  pastas: ['A', 'B', 'B/C'],
};

test('disco igual a arvore original: tudo ok, so pastas vazias faltando', () => {
  const r = comparar(tudoCerto);
  assert.equal(r.resumo.ok, true);
  assert.deepEqual(r.resumo.arquivos, { esperado: 4, ok: 4, ausentes: 0, tamanho: 0, zero: 0 });
  assert.deepEqual(r.resumo.bytes, { esperado: 42, obtido: 42 });
  assert.equal(r.resumo.extras, 0, 'relatorios CD/_*.json nao contam como sobra');
  assert.equal(r.porArquivo.get('A/dois?.pdf').local, 'A/dois_.pdf', 'usa o nome local sanitizado');
  const linha = (rel) => r.linhas.find((l) => l.relPath === rel);
  assert.equal(linha('A').soVazia, true, 'A so diverge pela subpasta vazia A/Oca');
  assert.equal(linha('A/Oca').existe, false);
  assert.equal(linha('B').ok, true, 'pasta so com subpastas nao aparece incompleta');
  assert.equal(linha('B/C').ok, true);
  assert.equal(r.resumo.pastas.vaziasFaltando, 2);
  assert.equal(r.resumo.pastas.divergentes, 0);
});

test('pastas vazias criadas a mao: tudo bate', () => {
  const r = comparar({ ...tudoCerto, pastas: [...tudoCerto.pastas, 'A/Oca', 'Vazia'] });
  assert.equal(r.resumo.pastas.ok, 6);
  assert.equal(r.resumo.limpo, true);
});

test('ausente, tamanho errado, sobras, .crdownload e maiusculas do Windows', () => {
  const r = comparar({
    arquivos: [['RAIZ.TXT', 5], ['A/um.pdf', 9], ['A/um (1).pdf', 10], ['B/C/tres.pdf.crdownload', 3], ['Outra/x.txt', 1], ['A/.keep', 0]],
    pastas: ['A', 'B', 'B/C', 'Outra', 'Outra/Dentro'],
  });
  assert.equal(r.porArquivo.get('raiz.txt').ok, true, 'Windows: maiusculas nao importam');
  assert.equal(r.porArquivo.get('A/um.pdf').tipo, 'tamanho');
  assert.equal(r.porArquivo.get('A/dois?.pdf').tipo, 'ausente');
  assert.equal(r.porArquivo.get('B/C/tres.pdf').tipo, 'ausente');
  assert.deepEqual(r.extras.map((e) => e.caminho).sort(), ['A/um (1).pdf', 'Outra/x.txt']);
  assert.deepEqual(r.incompletos.map((e) => e.caminho), ['B/C/tres.pdf.crdownload']);
  assert.deepEqual(r.pastasExtras, ['Outra'], 'so a pasta extra mais alta');
  assert.equal(r.resumo.ok, false);
  assert.equal(r.resumo.arquivos.ausentes, 2);
  assert.equal(r.resumo.arquivos.tamanho, 1);
  assert.equal(r.linhas.find((l) => l.relPath === 'A').soVazia, false);
});

test('origem mudou durante a rodada: compara com o tamanho da versao atual', () => {
  const r = comparar({ ...tudoCerto, arquivos: tudoCerto.arquivos.map(([c, b]) => [c, c === 'A/um.pdf' ? 12 : b]) }, (rel) =>
    rel === 'A/um.pdf' ? 12 : manifest.arquivos.find((a) => a.relPath === rel).size,
  );
  assert.equal(r.porArquivo.get('A/um.pdf').ok, true);
});

test('varrerPasta le nomes e tamanhos de toda a arvore', async () => {
  const arq = (name, size) => ({ kind: 'file', name, getFile: async () => ({ size }) });
  const dir = (name, filhos) => ({
    kind: 'directory',
    name,
    async *values() {
      for (const f of filhos) yield f;
    },
  });
  const raiz = dir('CD', [arq('raiz.txt', 5), dir('A', [arq('um.pdf', 10), dir('Oca', [])]), dir('B', [dir('C', [arq('tres.pdf', 7)])])]);
  const v = await varrerPasta(raiz);
  assert.deepEqual(v.arquivos.sort(), [['A/um.pdf', 10], ['B/C/tres.pdf', 7], ['raiz.txt', 5]]);
  assert.deepEqual(v.pastas.sort(), ['A', 'A/Oca', 'B', 'B/C']);
});

test('arquivo aproveitado de copia anterior e conferido pelo disco, sem download', () => {
  const a = { relPath: 'A/um.pdf', size: 10 };
  const r = conferirArquivo({ a, st: { status: 'feito', adotado: true, dlId: null, bytes: 10 }, raizNorm: null, raizLocal: 'CD', localRel: 'A/um.pdf', norm });
  assert.equal(r.ok, true);
  assert.equal(r.viaDisco, true);
  assert.equal(conferirArquivo({ a, st: { status: 'feito', adotado: true, dlId: null, bytes: 9 }, localRel: 'A/um.pdf', norm }).ok, false);
});

test('linhas visuais: pasta vazia e mudanca na origem nao viram "falta"', () => {
  const resultados = new Map([
    ['raiz.txt', { ok: true, bytes: 5 }],
    ['A/um.pdf', { ok: true, bytes: 10 }],
    ['A/dois?.pdf', { ok: false, motivo: 'acesso_negado_403' }],
    ['B/C/tres.pdf', { ok: true, bytes: 9, versaoNova: true }],
  ]);
  const linhas = tabelaPorPasta({ manifest, resultados, keepOk: new Set(), pastaLocal: (r) => r });
  const v = linhasVisuais({ manifest, linhas, resultados });
  const e = Object.fromEntries(v.linhas.map((l) => [l.r, l.e]));
  assert.equal(e['B/C'], 'origem', 'so diverge pela versao nova');
  assert.equal(e['B'], 'ok');
  assert.equal(e['A'], 'falta');
  assert.equal(e['A/Oca'], 'vazia');
  assert.equal(e['Vazia'], 'vazia');
  assert.equal(e[''], 'vazia', 'raiz so perde a pasta Vazia');
  assert.deepEqual(v.contagem, { ok: 1, vazia: 3, origem: 1, falta: 1 });
  const d = linhasVisuaisDisco(comparar(tudoCerto).linhas);
  assert.equal(d.contagem.falta, 0);
  assert.equal(d.contagem.vazia, 4);
});
