import test from 'node:test';
import assert from 'node:assert/strict';
import { conferirArquivo, tabelaPorPasta, extrasLocais } from '../../extensao/lib/conferencia.js';
import { normalizador } from '../../extensao/lib/util.js';
import { veredito, classificarFalta, indexarDiff, relatorioPastasVazias } from '../../extensao/lib/relatorios.js';

const norm = normalizador(true);
const RAIZ = 'c:/users/carlos/downloads/';
const base = { raizNorm: RAIZ, raizLocal: 'CD', norm };
const item = (over) => ({ id: 1, state: 'complete', exists: true, fileSize: 10, bytesReceived: 10, filename: 'C:\\Users\\carlos\\Downloads\\CD\\A\\B\\x.pdf', ...over });

test('confere estado, existencia, tamanho e caminho real', () => {
  const a = { relPath: 'A/B/x.pdf', size: 10 };
  const st = { status: 'feito', dlId: 1 };
  assert.equal(conferirArquivo({ ...base, a, st, item: item(), localRel: 'A/B/x.pdf' }).ok, true);
  // uniquify do Chrome: nome diferente, mesma pasta -> ok
  assert.equal(conferirArquivo({ ...base, a, st, item: item({ filename: 'C:\\Users\\carlos\\Downloads\\CD\\A\\B\\x (1).pdf' }), localRel: 'A/B/x.pdf' }).ok, true);
  assert.equal(conferirArquivo({ ...base, a, st, item: item({ exists: false }), localRel: 'A/B/x.pdf' }).motivo, 'nao_existe_no_disco');
  assert.equal(conferirArquivo({ ...base, a, st, item: item({ fileSize: 9 }), localRel: 'A/B/x.pdf' }).motivo, 'tamanho_divergente');
  assert.equal(conferirArquivo({ ...base, a, st, item: item({ state: 'interrupted' }), localRel: 'A/B/x.pdf' }).motivo, 'estado_interrupted');
  assert.equal(conferirArquivo({ ...base, a, st, item: undefined, localRel: 'A/B/x.pdf' }).motivo, 'sem_registro_no_chrome');
  // arvore achatada
  assert.equal(conferirArquivo({ ...base, a, st, item: item({ filename: 'C:\\Users\\carlos\\Downloads\\x.pdf' }), localRel: 'A/B/x.pdf' }).motivo, 'fora_da_arvore');
  // 0 byte: ok, mas sinalizado
  const z = conferirArquivo({ ...base, a: { relPath: 'A/B/x.pdf', size: 0 }, st, item: item({ fileSize: 0 }), localRel: 'A/B/x.pdf' });
  assert.equal(z.ok, true);
  assert.equal(z.zero, true);
  // versao mais nova aceita na origem
  const v = conferirArquivo({ ...base, a, st: { ...st, tamanhoOrigem: 12 }, item: item({ fileSize: 12 }), localRel: 'A/B/x.pdf' });
  assert.equal(v.ok, true);
  assert.equal(v.versaoNova, true);
  assert.equal(conferirArquivo({ ...base, a, st: { status: 'falhou', motivo: 'acesso_negado_403' }, localRel: 'A/B/x.pdf' }).motivo, 'acesso_negado_403');
});

test('tabela por pasta separa arquivos e subpastas (nao usa ItemCount)', () => {
  const manifest = {
    pastas: [
      { relPath: '', qtdArquivos: 1, qtdSubpastas: 2, somaBytes: 1 },
      { relPath: 'A', qtdArquivos: 2, qtdSubpastas: 1, somaBytes: 30 },
      { relPath: 'A/Vazia', qtdArquivos: 0, qtdSubpastas: 0, somaBytes: 0 },
      { relPath: 'B', qtdArquivos: 0, qtdSubpastas: 0, somaBytes: 0 },
    ],
    arquivos: [{ relPath: 'r.txt', size: 1 }, { relPath: 'A/1.pdf', size: 10 }, { relPath: 'A/2.pdf', size: 20 }],
  };
  const resultados = new Map([
    ['r.txt', { ok: true, bytes: 1 }],
    ['A/1.pdf', { ok: true, bytes: 10 }],
    ['A/2.pdf', { ok: false, motivo: 'acesso_negado_403' }],
  ]);
  const t = Object.fromEntries(tabelaPorPasta({ manifest, resultados, keepOk: new Set(['B']) }).map((l) => [l.relPath, l]));
  assert.deepEqual(t.A.arquivos, { esperado: 2, obtido: 1 });
  assert.deepEqual(t.A.bytes, { esperado: 30, obtido: 10 });
  assert.deepEqual(t.A.subpastas, { esperado: 1, obtido: 0 }); // A/Vazia nao existe localmente
  assert.deepEqual(t.A.faltando, ['2.pdf']);
  assert.deepEqual(t[''].subpastas, { esperado: 2, obtido: 2 }); // A (tem arquivo) e B (.keep)
  assert.equal(t[''].ok, true);
  assert.equal(t.A.ok, false);
});

test('arquivos locais fora do manifest ignoram CD/_*.json e .keep', () => {
  const todos = [
    { id: 1, state: 'complete', exists: true, filename: 'C:\\Users\\carlos\\Downloads\\CD\\A\\x.pdf' },
    { id: 2, state: 'complete', exists: true, filename: 'C:\\Users\\carlos\\Downloads\\CD\\A\\x (1).pdf', fileSize: 3 },
    { id: 3, state: 'complete', exists: true, filename: 'C:\\Users\\carlos\\Downloads\\CD\\_manifest.json' },
    { id: 4, state: 'complete', exists: true, filename: 'C:\\Users\\carlos\\Downloads\\CD\\V\\.keep' },
    { id: 5, state: 'complete', exists: false, filename: 'C:\\Users\\carlos\\Downloads\\CD\\A\\apagado.pdf' },
    { id: 6, state: 'complete', exists: true, filename: 'C:\\Users\\carlos\\Downloads\\outra.pdf' },
    { id: 7, state: 'complete', exists: true, filename: 'C:\\Users\\carlos\\Downloads\\CD\\A\\_nao_e_relatorio.json' },
  ];
  const ex = extrasLocais({ todos, idsManifesto: new Set([1]), reaisManifesto: new Set([norm(todos[0].filename)]), raizNorm: RAIZ, raizLocal: 'CD', norm });
  assert.deepEqual(ex.map((e) => e.downloadId), [2, 7]);
});

test('veredito separa faltou baixar de mudou na origem', () => {
  assert.equal(veredito({ total: 10, conferidos: 10, faltando: [], dif: null, snapshot2: true }), 'COMPLETO: 10/10 arquivos conferidos');
  const dif = { totais: { adicionados: 2, removidos: 0, renomeados: 0, modificados: 0 } };
  assert.equal(
    veredito({ total: 10, conferidos: 10, faltando: [], dif, versaoNova: 1 }),
    'COMPLETO: 10/10 arquivos conferidos | mudou na origem: +2 adicionado(s) depois, 1 baixado(s) em versao mais nova',
  );
  assert.equal(
    veredito({ total: 10, conferidos: 7, faltando: [{ classe: 'faltou_baixar' }, { classe: 'faltou_baixar' }, { classe: 'mudou_na_origem' }], dif }),
    'FALTANDO 3 arquivos: faltou baixar 2 | mudou na origem 1',
  );
  const d = indexarDiff({ totais: {}, removidos: [{ uniqueId: '{AB}' }], renomeados: [], modificados: [] });
  assert.equal(classificarFalta({ a: { uniqueId: 'ab' }, st: {}, dif: d }).classe, 'mudou_na_origem');
  assert.equal(classificarFalta({ a: { uniqueId: 'cd' }, st: { motivo: 'acesso_negado_403' }, dif: d }).classe, 'faltou_baixar');
});

test('pastas vazias: so as folhas sem conteudo vao para criacao manual', () => {
  const m1 = {
    pastas: [
      { relPath: '', vazia: false, qtdArquivos: 1, qtdSubpastas: 2 },
      { relPath: 'A', vazia: true, qtdArquivos: 0, qtdSubpastas: 1 },
      { relPath: 'A/B', vazia: false, qtdArquivos: 1, qtdSubpastas: 0 },
      { relPath: "O'Note", vazia: true, qtdArquivos: 0, qtdSubpastas: 1 },
      { relPath: "O'Note/Sec", vazia: true, qtdArquivos: 0, qtdSubpastas: 0 },
    ],
  };
  const r = relatorioPastasVazias({ m1, pastaLocal: (x) => x, keep: { suportado: false, feitos: [] }, raizLocal: 'CD', raizExibicao: 'C:/Users/c/Downloads/', geradoEm: 't' });
  const s = Object.fromEntries(r.pastas.map((p) => [p.relPath, p.situacao]));
  assert.equal(s.A, 'criada_pelo_conteudo_das_subpastas');
  assert.equal(s["O'Note"], 'criar_manualmente');
  assert.deepEqual(r.criarManualmente, ["CD/O'Note/Sec"]);
  assert.match(r.comandoPowerShell, /Set-Location -LiteralPath 'C:\\Users\\c\\Downloads'/);
  assert.match(r.comandoPowerShell, /'CD\\O''Note\\Sec'/);
});
