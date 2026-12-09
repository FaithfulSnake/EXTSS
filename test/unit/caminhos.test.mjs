import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizarNome, sanitizarNomeAscii, encurtarNome, planejarCaminhos, cortar, caminhoEmergencia,
} from '../../extensao/lib/caminhos.js';

test('sanitiza caracteres proibidos, espaco/ponto no fim e casos que o Chrome recusa', () => {
  assert.equal(sanitizarNome('a\\b/c:d*e?f"g<h>i|j.pdf'), 'a_b_c_d_e_f_g_h_i_j.pdf');
  assert.equal(sanitizarNome('relatorio. '), 'relatorio');
  assert.equal(sanitizarNome('nome .  .'), 'nome');
  assert.equal(sanitizarNome('  inicio.txt'), 'inicio.txt');
  assert.equal(sanitizarNome('.keep'), '_keep');
  assert.equal(sanitizarNome('~$temp.docx'), '_$temp.docx');
  assert.equal(sanitizarNome('a\u200bb.txt'), 'ab.txt');
  assert.equal(sanitizarNome('CON.txt'), '_CON.txt');
  assert.equal(sanitizarNome('lpt1'), '_lpt1');
  assert.equal(sanitizarNome('atalho.lnk'), 'atalho.lnk_');
  assert.equal(sanitizarNome('...'), '_');
  // nao mexe no que e valido
  assert.equal(sanitizarNome('Petição nº 1 – “cópia” (2).pdf'), 'Petição nº 1 – “cópia” (2).pdf');
  assert.equal(sanitizarNome("Pasta d'Água"), "Pasta d'Água");
  assert.equal(sanitizarNome('a~b.txt'), 'a~b.txt');
});

test('versao ASCII remove acentos e simbolos', () => {
  assert.equal(sanitizarNomeAscii('Petição nº 1.pdf'), 'Peticao n_ 1.pdf');
});

test('cortar nao parte emoji', () => {
  assert.equal(cortar('ab😀cd', 3), 'ab');
  assert.equal(cortar('ab😀cd', 4), 'ab😀');
});

test('encurtar mantem extensao e anexa hash estavel', () => {
  const n = 'x'.repeat(300) + '.pdf';
  const a = encurtarNome(n, 50, 'Sub/' + n);
  const b = encurtarNome(n, 50, 'Sub/' + n);
  assert.equal(a, b);
  assert.ok(a.length <= 50);
  assert.match(a, /^x+_[0-9a-z]{6}\.pdf$/);
  assert.notEqual(encurtarNome(n, 50, 'Outra/' + n), a);
});

test('plano: colisao apos sanitizar, ponto final, e tudo fica abaixo de 200', () => {
  const longa = 'Pasta com nome bem comprido '.repeat(8).trim();
  const pastas = [
    { relPath: '' },
    { relPath: 'Colisoes' },
    { relPath: longa },
    { relPath: longa + '/' + longa },
  ];
  const arquivos = [
    { relPath: 'Colisoes/a_b.txt' },
    { relPath: 'Colisoes/a?b.txt' },
    { relPath: 'Colisoes/A_B.TXT' },
    { relPath: 'Colisoes/relatorio.' },
    { relPath: 'Colisoes/ok.pdf' },
    { relPath: longa + '/' + longa + '/' + 'arquivo '.repeat(30).trim() + '.docx' },
  ];
  const p = planejarCaminhos({ pastas, arquivos, raiz: 'CD', maxCaminho: 200, maxPasta: 160 });
  const locais = [...p.arquivoLocal.values()];
  // sem colisao (case-insensitive, como Windows)
  assert.equal(new Set(locais.map((x) => x.toLowerCase())).size, locais.length);
  // quem nao mudou mantem o nome
  assert.equal(p.arquivoLocal.get('Colisoes/a_b.txt'), 'Colisoes/a_b.txt');
  assert.equal(p.arquivoLocal.get('Colisoes/ok.pdf'), 'Colisoes/ok.pdf');
  assert.match(p.arquivoLocal.get('Colisoes/a?b.txt'), /^Colisoes\/a_b_[0-9a-z]{6}\.txt$/);
  assert.match(p.arquivoLocal.get('Colisoes/A_B.TXT'), /^Colisoes\/A_B_[0-9a-z]{6}\.TXT$/);
  assert.equal(p.arquivoLocal.get('Colisoes/relatorio.'), 'Colisoes/relatorio');
  for (const l of locais) assert.ok(('CD/' + l).length <= 200, l);
  for (const [, l] of p.pastaLocal) assert.ok(('CD/' + l).length <= 175, l);
  const fundo = p.arquivoLocal.get(arquivos[5].relPath);
  assert.ok(fundo.endsWith('.docx'));
  // todo arquivo com caminho diferente do original entra nos renomeados
  const ren = new Map(p.renomeados.map((r) => [r.original, r]));
  for (const a of arquivos) {
    const l = p.arquivoLocal.get(a.relPath);
    assert.equal(ren.has(a.relPath), l !== a.relPath, a.relPath);
  }
  assert.deepEqual(ren.get('Colisoes/a?b.txt').motivos, ['sanitizacao', 'colisao']);
  assert.deepEqual(ren.get(longa).motivos, ['tamanho']);
});

test('plano: pasta e arquivo com o mesmo nome no mesmo diretorio nao colidem', () => {
  const p = planejarCaminhos({
    pastas: [{ relPath: '' }, { relPath: 'x' }],
    arquivos: [{ relPath: 'X' }],
    raiz: 'CD', maxCaminho: 200, maxPasta: 160,
  });
  assert.equal(p.pastaLocal.get('x'), 'x');
  assert.notEqual(p.arquivoLocal.get('X').toLowerCase(), 'x');
});

test('caminho de emergencia fica curto', () => {
  const l = caminhoEmergencia('A/B/' + 'n'.repeat(150) + '.pdf', 'CD', 120, 'A/B/x');
  assert.ok(l.length < 60);
  assert.ok(l.endsWith('.pdf'));
});
