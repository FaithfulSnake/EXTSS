import test from 'node:test';
import assert from 'node:assert/strict';
import { chaveUrl, NomesPedidos, VALIDADE_PEDIDO_MS } from '../../extensao/lib/nomes.js';
import { urlDownload } from '../../extensao/lib/sharepoint.js';
import { sanitizarNome } from '../../extensao/lib/caminhos.js';

const WEB = 'https://fanjasadvogados.sharepoint.com/sites/operacional';
const SRU = "/sites/operacional/Documentos Compartilhados/Clientes/002. Cantinho/Arquivados/~$. Termo de Adesão (cópia) d'água.docx";

test('chaveUrl: o URL pedido e o que o navegador devolve (canonicalizado) dao a mesma chave', () => {
  const pedido = urlDownload(WEB, SRU);
  const devolvido = new URL(pedido).href; // o navegador escapa o que achar preciso
  assert.equal(chaveUrl(devolvido), chaveUrl(pedido));
  // maiusculas nao importam (o SharePoint nao diferencia)
  assert.equal(chaveUrl(pedido.replace('Documentos', 'DOCUMENTOS')), chaveUrl(pedido));
  // arquivos diferentes, chaves diferentes
  assert.notEqual(chaveUrl(urlDownload(WEB, SRU + 'x')), chaveUrl(pedido));
});

test('chaveUrl: data: (relatorios) sem guardar o URL inteiro', () => {
  const grande = 'data:application/json;charset=utf-8;base64,' + 'A'.repeat(500000);
  const k = chaveUrl(grande);
  assert.ok(k.length < 300);
  assert.equal(chaveUrl(grande), k);
  assert.notEqual(chaveUrl(grande + 'B'), k);
});

test('NomesPedidos: acha o pedido pelo URL (a pergunta chega antes do id) e consome', () => {
  const n = new NomesPedidos();
  const url = urlDownload(WEB, SRU);
  n.pedir(url, 'CD/Arquivados/_$. Termo.docx', 'uniquify');
  const p = n.tirar({ id: 7, url: new URL(url).href });
  assert.equal(p.filename, 'CD/Arquivados/_$. Termo.docx');
  assert.equal(p.conflictAction, 'uniquify');
  assert.equal(n.tirar({ id: 7, url }), null, 'consumido: nao responde duas vezes');
  assert.equal(n.tamanho, 0);
});

test('NomesPedidos: acha pelo id depois do download() devolver', () => {
  const n = new NomesPedidos();
  const p = n.pedir(urlDownload(WEB, '/a/b.pdf'), 'CD/b.pdf', 'overwrite');
  n.vincular(p, 42);
  const achado = n.tirar({ id: 42, url: 'https://outro/redirecionado' });
  assert.equal(achado.filename, 'CD/b.pdf');
  assert.equal(n.tamanho, 0);
});

test('NomesPedidos: pelo finalUrl quando o url nao bate', () => {
  const n = new NomesPedidos();
  const url = urlDownload(WEB, '/a/c.pdf');
  n.pedir(url, 'CD/c.pdf');
  assert.equal(n.tirar({ id: 1, url: 'https://x/y', finalUrl: url }).filename, 'CD/c.pdf');
});

test('NomesPedidos: download de outro URL nao recebe nome da Mirrorpoint', () => {
  const n = new NomesPedidos();
  n.pedir(urlDownload(WEB, '/a/d.pdf'), 'CD/d.pdf');
  assert.equal(n.tirar({ id: 3, url: 'https://exemplo.com/qualquer.zip' }), null);
  assert.equal(n.tamanho, 1);
});

test('NomesPedidos: terminou sem perguntar o nome (ex.: 403) -> esquece; velhos expiram', () => {
  let agora = 1_000_000;
  const n = new NomesPedidos(() => agora);
  const p = n.pedir(urlDownload(WEB, '/a/e.pdf'), 'CD/e.pdf');
  n.vincular(p, 9);
  n.esquecerId(9);
  assert.equal(n.tamanho, 0);
  n.pedir(urlDownload(WEB, '/a/f.pdf'), 'CD/f.pdf');
  agora += VALIDADE_PEDIDO_MS + 1;
  n.pedir(urlDownload(WEB, '/a/g.pdf'), 'CD/g.pdf');
  assert.equal(n.tirar({ id: 1, url: urlDownload(WEB, '/a/f.pdf') }), null, 'pedido velho expirou');
  assert.equal(n.tirar({ id: 2, url: urlDownload(WEB, '/a/g.pdf') }).filename, 'CD/g.pdf');
});

test('NomesPedidos: novo pedido do mesmo arquivo substitui o antigo (nova tentativa)', () => {
  const n = new NomesPedidos();
  const url = urlDownload(WEB, '/a/h.pdf');
  n.pedir(url, 'CD/h.pdf', 'uniquify');
  n.pedir(url, 'CD/h.pdf', 'overwrite');
  assert.equal(n.tirar({ id: 5, url }).conflictAction, 'overwrite');
});

test('sanitizarNome: "%" vira "_" (o Chromium faz o mesmo com o nome pedido)', () => {
  assert.equal(sanitizarNome('Reajuste 10%.pdf'), 'Reajuste 10_.pdf');
  assert.equal(sanitizarNome('%USERPROFILE%'), '_USERPROFILE_');
});

test('NomesPedidos: a pergunta chega antes do id; o id que chega depois nao deixa sobra', () => {
  const n = new NomesPedidos();
  const url = urlDownload(WEB, '/a/i.pdf');
  const p = n.pedir(url, 'CD/i.pdf');
  assert.equal(n.tirar({ id: 11, url }).filename, 'CD/i.pdf');
  n.vincular(p, 11);
  assert.equal(n.tamanho, 0);
});
