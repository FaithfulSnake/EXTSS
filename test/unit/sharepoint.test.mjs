import test from 'node:test';
import assert from 'node:assert/strict';
import * as SP from '../../extensao/lib/sharepoint.js';
import { SharePointSimulado, getFalso } from '../sp-simulado.mjs';

const WEB = 'https://fanjasadvogados.sharepoint.com/sites/operacional';
const ALVO = '/sites/operacional/Documentos Compartilhados/Clientes/002. Cantinho Distribuidora Ltda';

test('URLs exatamente como especificado, apostrofo duplicado', () => {
  assert.equal(
    SP.urlColecao(SP.urlPasta(WEB, "/sites/operacional/Docs/Pasta d'Água"), 'Files', SP.SELECT_ARQUIVOS, 5000, 0),
    WEB + "/_api/web/GetFolderByServerRelativeUrl('%2Fsites%2Foperacional%2FDocs%2FPasta%20d''%C3%81gua')/Files" +
      '?$select=Name,ServerRelativeUrl,Length,TimeLastModified,UniqueId,ETag&$top=5000',
  );
  assert.equal(
    SP.urlColecao(SP.urlPasta(WEB, '/a'), 'Folders', SP.SELECT_PASTAS, 5000, 10000),
    WEB + "/_api/web/GetFolderByServerRelativeUrl('%2Fa')/Folders?$select=Name,ServerRelativeUrl,ItemCount&$top=5000&$skip=10000",
  );
  assert.equal(
    SP.urlDownload(WEB, '/sites/operacional/Docs/a b#1%.pdf'),
    WEB + '/_layouts/15/download.aspx?SourceUrl=%2Fsites%2Foperacional%2FDocs%2Fa%20b%231%25.pdf',
  );
});

function arvore(opts) {
  const sp = new SharePointSimulado({ raiz: ALVO, ...opts });
  sp.criarArquivo('raiz.pdf', { tamanho: 10 });
  sp.criarArquivo('Home.aspx', { tamanho: 5 });
  sp.criarArquivo('atalho.url', { tamanho: 1 });
  sp.criarArquivo("Pasta d'Água/Sub/x.docx", { tamanho: 20 });
  sp.criarArquivo('OneNote/Secao 1.one', { tamanho: 7 });
  sp.criarPasta(ALVO + '/Vazia/MaisVazia');
  return sp;
}

test('enumera em largura, ignora .aspx/.one/.url, registra pastas vazias', async () => {
  const sp = arvore();
  const log = [];
  const r = await SP.enumerar(getFalso(sp, SP.ErroHttp, log), { web: WEB, pastaAlvo: ALVO, top: 5000 });
  assert.equal(r.pastaAlvo, ALVO);
  assert.deepEqual(r.arquivos.map((a) => a.relPath).sort(), ["Pasta d'Água/Sub/x.docx", 'raiz.pdf']);
  assert.deepEqual(r.ignorados.map((a) => a.relPath).sort(), ['Home.aspx', 'OneNote/Secao 1.one', 'atalho.url']);
  const p = Object.fromEntries(r.pastas.map((x) => [x.relPath, x]));
  assert.deepEqual(Object.keys(p).sort(), ['', 'OneNote', "Pasta d'Água", "Pasta d'Água/Sub", 'Vazia', 'Vazia/MaisVazia']);
  assert.equal(p[''].qtdArquivos, 1); // Home.aspx e atalho.url ignorados
  assert.equal(p[''].qtdSubpastas, 3);
  assert.equal(p[''].somaBytes, 10);
  assert.equal(p.OneNote.vazia, true); // vazia depois de excluir o .one
  assert.equal(p['Vazia/MaisVazia'].vazia, true);
  assert.equal(p["Pasta d'Água"].vazia, true);
  assert.equal(p["Pasta d'Água/Sub"].qtdArquivos, 1);
  assert.equal(r.avisos.length, 0);
  // largura: a raiz e listada antes das subpastas
  assert.ok(r.pastas[0].relPath === '');
  assert.ok(log.every((u) => u.startsWith(WEB + '/_api/web/')));
  const a = r.arquivos.find((x) => x.relPath === 'raiz.pdf');
  assert.equal(a.size, 10);
  assert.match(a.etag, /^"\{.*\},1"$/);
});

test('pasta com mais de 5000 arquivos pagina com $skip', async () => {
  const sp = new SharePointSimulado({ raiz: ALVO });
  for (let i = 0; i < 12_003; i++) sp.criarArquivo(`Grande/f${i}.txt`, { tamanho: 1 });
  const log = [];
  const r = await SP.enumerar(getFalso(sp, SP.ErroHttp, log), { web: WEB, pastaAlvo: ALVO, top: 5000 });
  assert.equal(r.arquivos.length, 12_003);
  assert.equal(new Set(r.arquivos.map((a) => a.uniqueId)).size, 12_003);
  assert.ok(log.some((u) => u.includes('/Files?') && u.endsWith('&$skip=10000')));
});

test('$skip ignorado pelo servidor: detecta e cai para a varredura da lista', async () => {
  const sp = new SharePointSimulado({ raiz: ALVO, honrarSkip: false });
  for (let i = 0; i < 5_200; i++) sp.criarArquivo(`Grande/f${i}.txt`, { tamanho: 1 });
  sp.criarArquivo('Grande/Sub/y.txt', { tamanho: 3 });
  sp.criarArquivo('outro.txt', { tamanho: 2 });
  const log = [];
  const r = await SP.enumerar(getFalso(sp, SP.ErroHttp, log), {
    web: WEB, pastaAlvo: ALVO, top: 5000, listId: '7519B1D4-A15A-4797-9660-662439E22C89',
  });
  assert.equal(r.arquivos.length, 5_202);
  assert.ok(r.arquivos.some((a) => a.relPath === 'Grande/Sub/y.txt'));
  assert.ok(r.avisos.some((x) => /varredura da lista/.test(x.aviso)));
  assert.ok(log.some((u) => u.includes("/lists(guid'7519B1D4")));
});

test('limite de exibicao (5000) tambem cai para a varredura da lista', async () => {
  const sp = new SharePointSimulado({ raiz: ALVO, limiteLista: 5000 });
  for (let i = 0; i < 5_001; i++) sp.criarArquivo(`Grande/f${i}.txt`, { tamanho: 1 });
  const r = await SP.enumerar(getFalso(sp, SP.ErroHttp), {
    web: WEB, pastaAlvo: ALVO, top: 5000, listId: '7519B1D4-A15A-4797-9660-662439E22C89',
  });
  assert.equal(r.arquivos.length, 5_001);
});

test('pasta alvo inexistente falha com 404', async () => {
  const sp = new SharePointSimulado({ raiz: ALVO });
  await assert.rejects(
    SP.enumerar(getFalso(sp, SP.ErroHttp), { web: WEB, pastaAlvo: ALVO + 'X', top: 5000 }),
    (e) => e instanceof SP.ErroHttp && e.status === 404,
  );
});

test('interrompe quando pausado', async () => {
  const sp = arvore();
  await assert.rejects(
    SP.enumerar(getFalso(sp, SP.ErroHttp), { web: WEB, pastaAlvo: ALVO, deveParar: () => true }),
    SP.Interrompido,
  );
});
