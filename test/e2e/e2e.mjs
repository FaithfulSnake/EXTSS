// Teste ponta a ponta: Chromium real + extensao + SharePoint simulado em HTTPS.
// Cobre: teste obrigatorio de arvore, 3 simultaneos, 429 com Retry-After, 403, 500,
// tamanho divergente, arquivo movido/removido/modificado no meio, Chrome fechado e
// reaberto no meio da rodada, conferencia, snapshot 2 e todos os relatorios.
// Uso: node test/e2e/e2e.mjs   (CHROME=/caminho/do/chrome para outro binario)
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { SharePointSimulado } from '../sp-simulado.mjs';
import { criarServidor } from './servidor.mjs';

const RAIZ_REPO = path.resolve(import.meta.dirname, '../..');
const CHROME = process.env.CHROME || '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome';
const ALVO = '/sites/operacional/Documentos Compartilhados/Clientes/002. Cantinho Distribuidora Ltda';
const TMP = fs.mkdtempSync(path.join(process.env.E2E_TMP || os.tmpdir(), 'espelho-e2e-'));
const DL = path.join(TMP, 'Downloads');
const UD = path.join(TMP, 'perfil');
const EXT = path.join(TMP, 'extensao');
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const logChrome = fs.createWriteStream(path.join(TMP, 'chrome.log'));
const logSw = [];

function passo(t) {
  console.log(`\n== ${t}`);
}

// ------------------------------------------------------------ preparo

function prepararExtensao() {
  fs.cpSync(path.join(RAIZ_REPO, 'extensao'), EXT, { recursive: true });
  // Esperas curtas so na copia de teste (producao: 30s, 2min, 5min, 10min).
  const cfg = path.join(EXT, 'lib/config.js');
  let s = fs.readFileSync(cfg, 'utf8');
  s = s.replace(/ESPERAS_RODADA_MS = \[[^\]]*\]/, 'ESPERAS_RODADA_MS = [1000, 1500, 2000, 2500]');
  s = s.replace(/BACKOFF_BASE_MS = [\d_]+/, 'BACKOFF_BASE_MS = 500');
  fs.writeFileSync(cfg, s);
}

function certificado() {
  const key = path.join(TMP, 'key.pem');
  const cert = path.join(TMP, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2',
    '-subj', '/CN=fanjasadvogados.sharepoint.com', '-addext', 'subjectAltName=DNS:fanjasadvogados.sharepoint.com',
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function montarArvore() {
  const sp = new SharePointSimulado({ raiz: ALVO });
  const f = {};
  const a = (rel, o) => (f[rel] = sp.criarArquivo(rel, o));
  a('Contratos/2023/Contrato Locação.pdf', { tamanho: 1500 });
  a('Contratos/2023/Aditivo nº 1 – “cópia”.docx', { tamanho: 2300 });
  a('Contratos/2024/Distrato.pdf', { tamanho: 900 });
  a('Fiscal/ICMS/Autos de Infração/AI 123.pdf', { tamanho: 4000 });
  a('Fiscal/ICMS/Autos de Infração/Defesa.pdf', { tamanho: 5000 });
  sp.criarPasta(ALVO + '/Fiscal/Vazia Folha');
  a('OneNote/Seção 1.one', { tamanho: 700 });
  a('OneNote/Seção 2.one', { tamanho: 800 });
  a("Pasta d'Água/Memorando.txt", { tamanho: 300 });
  a('Home.aspx', { tamanho: 50 });
  a('Link.url', { tamanho: 20 });
  a('Planilha.xlsx', { tamanho: 2000 });
  a('zero.txt', { tamanho: 0 });
  a('NOTAS.TXT', { tamanho: 120 });
  a('LEIAME', { tamanho: 90 });
  a('Grande/arquivo grande.bin', { tamanho: 3 * 1024 * 1024 });
  a('Colisoes/a_b.txt', { tamanho: 11 });
  a('Colisoes/a?b.txt', { tamanho: 12 });
  a('Colisoes/relatorio.', { tamanho: 13 });
  a('Colisoes/.oculto', { tamanho: 14 });
  a('Colisoes/~$temp.docx', { tamanho: 15 });
  const p1 = 'Pasta de nome longo para estourar o limite de caminho do Windows ' + 'x'.repeat(55);
  const p2 = 'Subpasta igualmente longa com muitos caracteres no nome ' + 'y'.repeat(60);
  a(`Longos/${p1}/${p2}/` + 'Documento com nome enorme '.repeat(6).trim() + '.pdf', { tamanho: 777 });
  for (let i = 1; i <= 40; i++) a(`Lote/doc-${String(i).padStart(3, '0')}.pdf`, { tamanho: 200 + i * 10 });
  a('Falhas/proibido.pdf', { tamanho: 100, modo: '403' });
  a('Falhas/instavel.pdf', { tamanho: 100, modo: 'falhar:1' });
  a('Falhas/tamanho_errado.pdf', { tamanho: 100, modo: 'servirBytes:50' });
  a('Falhas/modificado.pdf', { tamanho: 100 });
  a('Falhas/sumido.pdf', { tamanho: 100 });
  a('Falhas/renomeado.pdf', { tamanho: 100 });
  return { sp, f };
}

// ------------------------------------------------------------ Chrome + CDP

function idExtensao(p) {
  const h = crypto.createHash('sha256').update(fs.realpathSync(p)).digest('hex').slice(0, 32);
  return [...h].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pend = new Map();
    this.ouvintes = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pend.has(m.id)) {
        const p = this.pend.get(m.id);
        this.pend.delete(m.id);
        if (m.error) p.j(new Error(JSON.stringify(m.error)));
        else p.r(m.result);
      } else if (m.method) for (const f of this.ouvintes) f(m);
    };
  }
  static async conectar(url) {
    const ws = new WebSocket(url);
    await new Promise((r, j) => {
      ws.onopen = r;
      ws.onerror = j;
    });
    return new Cdp(ws);
  }
  enviar(method, params = {}, sessionId) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((r, j) => this.pend.set(id, { r, j }));
  }
  async avaliar(sessionId, expressao) {
    const res = await this.enviar('Runtime.evaluate', { expression: expressao, awaitPromise: true, returnByValue: true }, sessionId);
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 500));
    return res.result.value;
  }
  async abrir(url) {
    const { targetId } = await this.enviar('Target.createTarget', { url });
    const { sessionId } = await this.enviar('Target.attachToTarget', { targetId, flatten: true });
    return { targetId, sessionId };
  }
}

async function lancarChrome(portaSp, portaDebug) {
  const proc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${UD}`,
    `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--host-resolver-rules=MAP fanjasadvogados.sharepoint.com 127.0.0.1:${portaSp}`,
    '--ignore-certificate-errors',
    '--no-proxy-server', // o host simulado e local; nao passa por proxy do ambiente
    `--remote-debugging-port=${portaDebug}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
  proc.stderr.pipe(logChrome, { end: false });
  let ws;
  for (let i = 0; i < 100 && !ws; i++) {
    try {
      ws = (await (await fetch(`http://127.0.0.1:${portaDebug}/json/version`)).json()).webSocketDebuggerUrl;
    } catch {
      await dormir(200);
    }
  }
  assert.ok(ws, 'Chrome nao subiu');
  const cdp = await Cdp.conectar(ws);
  // Console do service worker (para diagnostico).
  await cdp.enviar('Target.setDiscoverTargets', { discover: true });
  const id = idExtensao(EXT);
  const anexados = new Set();
  const anexarSw = async (info) => {
    if (info.type !== 'service_worker' || !info.url.startsWith(`chrome-extension://${id}/`) || anexados.has(info.targetId)) return;
    anexados.add(info.targetId);
    try {
      const { sessionId } = await cdp.enviar('Target.attachToTarget', { targetId: info.targetId, flatten: true });
      await cdp.enviar('Runtime.enable', {}, sessionId);
      await cdp.enviar('Runtime.runIfWaitingForDebugger', {}, sessionId);
    } catch {
      /* sw morreu */
    }
  };
  cdp.ouvintes.push((m) => {
    if (m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') anexarSw(m.params.targetInfo);
    if (m.method === 'Runtime.consoleAPICalled') {
      logSw.push(`[${new Date().toISOString()}] ${m.params.type}: ${m.params.args.map((x) => x.value ?? x.description ?? '').join(' ')}`);
    }
    if (m.method === 'Runtime.exceptionThrown') logSw.push('EXCECAO: ' + JSON.stringify(m.params.exceptionDetails).slice(0, 800));
  });
  const { targetInfos } = await cdp.enviar('Target.getTargets');
  for (const t of targetInfos) await anexarSw(t);
  return { proc, cdp, id };
}

async function fecharChrome(ch) {
  try {
    await ch.cdp.enviar('Browser.close');
  } catch {
    /* ja fechou */
  }
  await new Promise((r) => {
    if (ch.proc.exitCode !== null) return r();
    ch.proc.once('exit', r);
    setTimeout(() => {
      ch.proc.kill('SIGKILL');
      r();
    }, 15000);
  });
}

async function abrirPaginas(ch) {
  const sp = await ch.cdp.abrir('https://fanjasadvogados.sharepoint.com/sites/operacional/Documentos%20Compartilhados/Forms/AllItems.aspx');
  await dormir(1500);
  const popup = await ch.cdp.abrir(`chrome-extension://${ch.id}/popup.html`);
  await dormir(800);
  return { sp, popup };
}

const statusDe = (ch, pg) => ch.cdp.avaliar(pg.popup.sessionId, "chrome.runtime.sendMessage({tipo:'status'})");
const storageDe = (ch, pg) => ch.cdp.avaliar(pg.popup.sessionId, 'chrome.storage.local.get(null)');

async function esperar(ch, pg, cond, rotulo, ms = 180_000) {
  const ini = Date.now();
  let s;
  let ultimaLinha = '';
  while (Date.now() - ini < ms) {
    s = await statusDe(ch, pg);
    const linha = `  [${s.fase}${s.pausado ? ' PAUSADO' : ''}] rodada ${s.rodada} feito ${s.feitos}/${s.total} falhas ${s.qtdFalhas} | ${s.mensagem}`;
    if (linha !== ultimaLinha) console.log(linha.slice(0, 220));
    ultimaLinha = linha;
    if (cond(s)) return s;
    await dormir(300);
  }
  throw new Error(`timeout esperando: ${rotulo}; ultimo status: ${JSON.stringify(s).slice(0, 1500)}`);
}

// ------------------------------------------------------------ roteiro

async function main() {
  console.log('tmp:', TMP);
  prepararExtensao();
  fs.mkdirSync(path.join(UD, 'Default'), { recursive: true });
  fs.writeFileSync(
    path.join(UD, 'Default', 'Preferences'),
    JSON.stringify({ download: { default_directory: DL, prompt_for_download: false, directory_upgrade: true } }),
  );
  const { sp, f } = montarArvore();
  const { servidor, log, estado } = criarServidor({
    sp,
    ...certificado(),
    throttleNoDownload: { n: 9, ms: 3000 },
    aoPrimeiroDownload: () => {
      // Muda a origem depois do snapshot 1.
      sp.removerArquivo(f['Falhas/sumido.pdf']);
      sp.renomearArquivo(f['Falhas/renomeado.pdf'], 'renomeado-v2.pdf');
      sp.modificarArquivo(f['Falhas/modificado.pdf'], 120);
      sp.criarArquivo('Novos/novo.pdf', { tamanho: 64 });
    },
  });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  const portaSp = servidor.address().port;

  passo('1. Chrome com a extensao; Iniciar');
  let ch = await lancarChrome(portaSp, 9351);
  let pg = await abrirPaginas(ch);
  const r0 = await ch.cdp.avaliar(pg.popup.sessionId, "chrome.runtime.sendMessage({tipo:'iniciar'})");
  assert.deepEqual(r0, { ok: true }, JSON.stringify(r0));

  passo('2. Teste obrigatorio + rodada 1 ate ~15 arquivos feitos; entao fecha o Chrome no meio');
  let s = await esperar(ch, pg, (x) => x.fase === 'baixando' && x.feitos >= 15, 'metade da rodada 1');
  assert.equal(s.teste, 'aprovado');
  const antes = await storageDe(ch, pg);
  const feitosAntes = Object.entries(antes).filter(([k, v]) => k.startsWith('st:') && v.status === 'feito').map(([k]) => k.slice(3));
  console.log(`  ${feitosAntes.length} feitos antes de fechar`);
  const tFechou = Date.now();
  await fecharChrome(ch);

  passo('3. Reabre o Chrome: tem de RETOMAR do estado salvo');
  ch = await lancarChrome(portaSp, 9352);
  pg = await abrirPaginas(ch);
  s = await esperar(ch, pg, (x) => x.fase === 'concluido', 'concluir', 240_000);
  const depois = await storageDe(ch, pg);
  await fecharChrome(ch);
  servidor.close();

  passo('4. Conferencias');
  const ctl = depois.ctl;
  const st = (rel) => depois['st:' + rel];
  const CD = path.join(DL, 'CD');
  const ler = (n) => JSON.parse(fs.readFileSync(path.join(CD, n), 'utf8'));
  const ok = (cond, msg) => {
    assert.ok(cond, msg);
    console.log('  ok -', msg);
  };

  // Somente leitura
  ok(log.every((e) => e.metodo === 'GET'), `todas as ${log.length} requisicoes ao SharePoint foram GET`);
  ok(log.every((e) => !Object.keys(e.cabecalhos).some((h) => /digest|x-http-method/i.test(h))), 'nenhum X-RequestDigest / X-HTTP-Method');
  const dls = log.filter((e) => e.caminho.includes('download.aspx'));
  ok(dls.filter((e) => e.status === 200).every((e) => /FedAuth=sessao-ok/.test(e.cabecalhos.cookie || '')), 'downloads feitos com a sessao do usuario (cookie)');
  const semCookie = dls.filter((e) => !/FedAuth=sessao-ok/.test(e.cabecalhos.cookie || ''));
  ok(semCookie.every((e) => e.t > tFechou) && semCookie.length <= 3, `so ${semCookie.length} download(s) sem cookie, logo apos reabrir o Chrome (cookie de sessao some)`);

  // Teste obrigatorio
  ok(ctl.teste.status === 'aprovado' && ctl.teste.resultado.every((r) => r.profundidade >= 2), 'teste: 3 arquivos em 2 niveis de subpasta, aprovado');
  for (const r of ctl.teste.resultado) ok(r.real.replace(/\\/g, '/').endsWith('/' + r.pedido), `  arvore criada: ${r.pedido}`);

  // Veredito
  ok(s.veredito === 'FALTANDO 3 arquivos: faltou baixar 2 | mudou na origem 1', `veredito: ${s.veredito}`);

  // Retomada: nada que estava feito foi baixado de novo
  const sucessos = new Map();
  for (const e of log) if (e.caminho.includes('download.aspx') && e.status === 200) sucessos.set(e.arquivo, (sucessos.get(e.arquivo) || 0) + 1);
  const idDe = (rel) => (f[rel] ? f[rel].UniqueId : null);
  const rebaixados = feitosAntes.filter((rel) => log.some((e) => e.t > tFechou && e.arquivo === idDe(rel)));
  ok(rebaixados.length === 0, `retomada: nenhum dos ${feitosAntes.length} feitos antes de fechar foi pedido de novo (${rebaixados.join(', ')})`);

  // 429: Retry-After ao pe da letra
  ok(estado.throttleInicio > 0, '429 disparado');
  const durante = log.filter((e) => e.caminho.includes('download.aspx') && e.t > estado.throttleInicio + 1500 && e.t < estado.throttleAte);
  ok(durante.length === 0, `nenhum download pedido durante a janela do Retry-After (${durante.length})`);
  const depois429 = log.filter((e) => e.caminho.includes('download.aspx') && e.t >= estado.throttleAte);
  ok(depois429.length > 0, 'downloads voltaram depois do Retry-After');

  // Estados finais
  ok(st('Falhas/proibido.pdf').status === 'falhou' && st('Falhas/proibido.pdf').motivo === 'acesso_negado_403', '403 -> falhou e seguiu');
  ok(st('Falhas/instavel.pdf').status === 'feito' && st('Falhas/instavel.pdf').tentTotal === 2, '500 na 1a tentativa -> feito na rodada seguinte');
  ok(st('Falhas/tamanho_errado.pdf').status === 'falhou' && st('Falhas/tamanho_errado.pdf').motivo === 'tamanho_divergente', 'tamanho divergente -> falhou');
  ok(st('Falhas/sumido.pdf').motivo === 'removido_na_origem', 'removido na origem detectado por UniqueId');
  ok(st('Falhas/renomeado.pdf').status === 'feito' && st('Falhas/renomeado.pdf').origem === 'movido', 'renomeado na origem: baixado pelo UniqueId');
  ok(st('Falhas/modificado.pdf').status === 'feito' && st('Falhas/modificado.pdf').tamanhoOrigem === 120, 'modificado na origem: veio a versao atual');
  ok(ctl.rodada >= 3, `rodadas: ${ctl.rodada}`);

  // Disco: arvore e tamanhos
  const tam = (rel) => fs.statSync(path.join(CD, rel)).size;
  ok(tam('Contratos/2023/Contrato Locação.pdf') === 1500, 'arvore recriada com subpastas e acentos');
  ok(tam('Contratos/2023/Aditivo nº 1 – “cópia”.docx') === 2300, 'nome com nº, travessao e aspas curvas');
  ok(tam("Pasta d'Água/Memorando.txt") === 300, 'pasta com apostrofo');
  ok(tam('Grande/arquivo grande.bin') === 3 * 1024 * 1024, 'arquivo de 3 MB');
  ok(tam('zero.txt') === 0, 'arquivo de 0 byte');
  ok(tam('Falhas/renomeado.pdf') === 100, 'renomeado na origem gravado no caminho original');
  ok(!fs.existsSync(path.join(CD, 'Falhas/tamanho_errado.pdf')), 'copia com tamanho errado foi descartada');
  ok(!fs.existsSync(path.join(CD, 'Falhas/proibido.pdf')), '403 nao deixou arquivo');

  const todos = fs.readdirSync(CD, { recursive: true }).map(String).filter((x) => fs.statSync(path.join(CD, x)).isFile());
  ok(!todos.some((x) => /\(\d+\)\.[^/]*$/.test(x)), 'nenhuma duplicata "(1)" no disco');
  ok(!todos.some((x) => /\.crdownload$/.test(x)), 'nenhum .crdownload sobrando');

  // Relatorios
  const man = ler('_manifest.json');
  ok(man.pastaAlvo === ALVO && man.totais.arquivos === 63 && man.ignorados.length === 4, `manifest: ${man.totais.arquivos} arquivos, ${man.totais.pastas} pastas, 4 ignorados`);
  ok(man.pastas.find((p) => p.relPath === 'OneNote').vazia === true, 'OneNote fica vazia depois de excluir os .one');
  const locaisEsperados = new Set();
  const ren = ler('_renomeados.json');
  for (const a of man.arquivos) locaisEsperados.add(ren.mapa[a.relPath] || a.relPath);
  const reais = new Set(todos.filter((x) => !/^_.*\.json$/.test(x)));
  const faltandoNoDisco = [...locaisEsperados].filter((x) => !reais.has(x));
  ok(
    faltandoNoDisco.sort().join('|') === ['Falhas/proibido.pdf', 'Falhas/sumido.pdf', 'Falhas/tamanho_errado.pdf'].join('|'),
    `manifest + _renomeados.json batem com o disco (faltam so: ${faltandoNoDisco.join(', ')})`,
  );
  const extras = [...reais].filter((x) => !locaisEsperados.has(x));
  ok(extras.length === 0, `nenhum arquivo no disco fora do manifest (${extras.join(', ')})`);
  ok(/^Colisoes\/a_b_[0-9a-z]{6}\.txt$/.test(ren.mapa['Colisoes/a?b.txt']), `colisao apos sanitizar: ${ren.mapa['Colisoes/a?b.txt']}`);
  ok(ren.mapa['Colisoes/.oculto'] === 'Colisoes/_oculto' && ren.mapa['Colisoes/relatorio.'] === 'Colisoes/relatorio', 'ponto no inicio/fim sanitizado');
  const longo = Object.entries(ren.mapa).find(([k]) => k.startsWith('Longos/'));
  ok(longo && ('CD/' + longo[1]).length <= 200 && longo[1].endsWith('.pdf'), `caminho longo encurtado para ${('CD/' + longo[1]).length} caracteres`);
  const notas = ren.detalhes.find((d) => d.original === 'NOTAS.TXT');
  console.log('  info - NOTAS.TXT gravado como:', notas ? notas.local + ' ' + notas.motivos.join(',') : 'NOTAS.TXT (sem ajuste do Chrome)');

  const vaz = ler('_pastas_vazias.json');
  ok(vaz.placeholderKeep.funciona === false, `.keep testado: o Chrome recusa (${vaz.placeholderKeep.teste && vaz.placeholderKeep.teste.erro})`);
  ok(vaz.criarManualmente.includes('CD/OneNote') && vaz.criarManualmente.includes('CD/Fiscal/Vazia Folha'), 'pastas vazias listadas para criacao manual');

  const conf = ler('_conferencia.json');
  ok(conf.final === true && conf.veredito === s.veredito, '_conferencia.json final');
  const linha = (rel) => conf.pastas.find((p) => p.relPath === rel);
  ok(linha('Contratos').arquivos.esperado === 0 && linha('Contratos').subpastas.obtido === 2 && linha('Contratos').ok, 'pasta so com subpastas nao aparece incompleta');
  ok(!linha('Falhas').ok && linha('Falhas').arquivos.obtido === 3, 'pasta Falhas: 3 de 6 conferidos');
  ok(conf.arquivosZeroByte.length === 1 && conf.arquivosZeroByte[0].relPath === 'zero.txt', 'arquivo de 0 byte sinalizado');
  ok(conf.arquivosLocaisForaDoManifest.length === 0, 'conferencia: nenhum arquivo local fora do manifest');

  const falhas = ler('_falhas.json');
  ok(falhas.total === 3 && falhas.faltouBaixar === 2 && falhas.mudouNaOrigem === 1, '_falhas.json separa faltou baixar / mudou na origem');

  const mud = ler('_mudancas.json');
  ok(mud.totais.adicionados === 1 && mud.adicionados[0].relPath === 'Novos/novo.pdf', 'mudancas: adicionado');
  ok(mud.totais.removidos === 1 && mud.removidos[0].relPath === 'Falhas/sumido.pdf', 'mudancas: removido');
  ok(mud.renomeados.length === 1 && mud.renomeados[0].para === 'Falhas/renomeado-v2.pdf', 'mudancas: renomeado (por UniqueId)');
  ok(mud.modificados.some((m) => m.relPath === 'Falhas/modificado.pdf'), 'mudancas: modificado');

  // Concorrencia: nunca mais de 3 downloads no servidor ao mesmo tempo
  const eventos = [];
  for (const e of log) if (e.caminho.includes('download.aspx') && e.status === 200) eventos.push([e.t, 1], [e.t + 80, -1]);
  eventos.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let atual = 0;
  let pico = 0;
  for (const [, d] of eventos) pico = Math.max(pico, (atual += d));
  ok(pico <= 3, `no maximo 3 downloads simultaneos (pico ${pico})`);

  console.log(`\nE2E OK. ${log.length} requisicoes, ${log.filter((e) => e.caminho.includes('download.aspx')).length} downloads.`);
}

main()
  .catch((e) => {
    console.error('\nE2E FALHOU:', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.writeFileSync(path.join(TMP, 'service-worker.log'), logSw.join('\n'));
    console.log('logs em', TMP);
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  });
