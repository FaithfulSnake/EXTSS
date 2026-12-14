// Teste ponta a ponta: Chromium real + extensao + SharePoint simulado em HTTPS.
// Cobre: teste obrigatorio de arvore, 3 simultaneos, 429 com Retry-After, 403, 500,
// tamanho divergente, arquivo movido/removido/modificado no meio, Chrome fechado e
// reaberto no meio da rodada, conferencia, snapshot 2 e todos os relatorios. Tambem a
// disputa pelo nome dos downloads: rival que decide o nome de tudo (antes e depois da
// Mirrorpoint) e vizinho que baixa em subpasta (a Mirrorpoint nao pode apagar o nome dele).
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
// Extensao rival que decide o nome de todo download (como gerenciadores de download fazem).
// Carregada ANTES da Mirrorpoint, por padrao em todas as etapas. E2E_RIVAL=0 desliga.
const RIVAL = process.env.E2E_RIVAL === '0' ? null : path.join(TMP, 'rival');
const EXTS = RIVAL ? `${RIVAL},${EXT}` : EXT;
// Outra extensao que baixa em subpasta (sem ouvinte de nome): a Mirrorpoint nao pode apagar o nome dela.
const VIZINHO = path.join(TMP, 'vizinho');
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const logChrome = fs.createWriteStream(path.join(TMP, 'chrome.log'));
const processos = new Set(); // todo Chrome lancado; morto no fim mesmo se o teste falhar
const logSw = [];

function passo(t) {
  console.log(`\n== ${t}`);
}

// ------------------------------------------------------------ preparo

function prepararExtensao() {
  fs.cpSync(path.join(RAIZ_REPO, 'extensao'), EXT, { recursive: true });
  if (RIVAL) fs.cpSync(path.join(RAIZ_REPO, 'test/e2e/rival'), RIVAL, { recursive: true });
  fs.cpSync(path.join(RAIZ_REPO, 'test/e2e/vizinho'), VIZINHO, { recursive: true });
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

async function lancarChrome(portaSp, portaDebug, { ud = UD, exts = EXTS } = {}) {
  const ocupada = await fetch(`http://127.0.0.1:${portaDebug}/json/version`).then(() => true, () => false);
  assert.ok(!ocupada, `porta ${portaDebug} ja tem um Chrome (sobra de outra execucao?): feche-o antes`);
  const proc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${ud}`,
    `--load-extension=${exts}`, `--disable-extensions-except=${exts}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--host-resolver-rules=MAP fanjasadvogados.sharepoint.com 127.0.0.1:${portaSp}`,
    '--ignore-certificate-errors',
    '--no-proxy-server', // o host simulado e local; nao passa por proxy do ambiente
    `--remote-debugging-port=${portaDebug}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
  proc.stderr.pipe(logChrome, { end: false });
  processos.add(proc);
  proc.once('exit', () => processos.delete(proc));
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

/** Abre uma pagina da extensao e so devolve quando ela carregou de fato (apos um reload, a primeira pode cair em erro). */
async function abrirExtensao(ch, caminho) {
  for (let i = 0; i < 30; i++) {
    const alvo = await ch.cdp.abrir(`chrome-extension://${ch.id}/${caminho}`);
    await dormir(600);
    const pronto = await ch.cdp
      .avaliar(alvo.sessionId, "location.protocol === 'chrome-extension:' && typeof chrome.runtime?.sendMessage === 'function'")
      .catch(() => false);
    if (pronto) return alvo;
    await ch.cdp.enviar('Target.closeTarget', { targetId: alvo.targetId }).catch(() => {});
    await dormir(500);
  }
  throw new Error('a extensao nao voltou depois do reload: ' + caminho);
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
      f['Novos/novo.pdf'] = sp.criarArquivo('Novos/novo.pdf', { tamanho: 64 });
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
  const sugeridosRival = RIVAL ? await lerRival(ch) : null;
  await fecharChrome(ch);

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

  // Nenhum nome trocado a toa (fechar o Chrome no meio nao e "nome recusado pelo sistema").
  const recusados = ler('_renomeados.json').detalhes.filter((x) => x.motivos.includes('nome_recusado_pelo_sistema'));
  ok(recusados.length === 0, `nenhum arquivo renomeado por "nome recusado" (${recusados.map((x) => x.original).join(', ')})`);

  // Outra extensao decidindo o nome de todo download (o caso do Edge): a Mirrorpoint vence.
  if (RIVAL) ok(sugeridosRival >= 20, `rival decidiu o nome de ${sugeridosRival} downloads, e mesmo assim a arvore saiu certa`);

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

  // Relatorio visual guardado para o popup
  ok(depois.rel && depois.rel.final && depois.rel.veredito === s.veredito && depois.rel.linhas.length === 17, 'relatorio visual salvo (rel) com a tabela das 17 pastas');
  ok(depois.rel.arquivos.faltouBaixar === 2 && depois.rel.arquivos.mudouNaOrigem === 1, 'rel separa faltou baixar / mudou na origem');

  await etapaDisco({ portaSp, log, f, CD, ok, veredito: s.veredito });
  await etapaReinstalar({ portaSp, log, f, CD, ok });
  await etapaRivalMaisNova({ portaSp, ok });
  await etapaVizinho({ portaSp, ok });
  servidor.close();

  console.log(`\nE2E OK. ${log.length} requisicoes, ${log.filter((e) => e.caminho.includes('download.aspx')).length} downloads.`);
}

// ------------------------------------------------------------ disco (File System Access)

/** Arquivos reais de CD: [[caminho, bytes]] e pastas. */
function lerCD(CD) {
  const arquivos = [];
  const pastas = [];
  for (const x of fs.readdirSync(CD, { recursive: true }).map(String)) {
    const st = fs.statSync(path.join(CD, x));
    if (st.isDirectory()) pastas.push(x);
    else arquivos.push([x, st.size]);
  }
  return { arquivos, pastas };
}

/**
 * Monta no OPFS da pagina um espelho da pasta CD (mesmos nomes e tamanhos) e devolve
 * o diretorio em window.__cd. O seletor de pasta do sistema nao e automatizavel; o OPFS
 * tem a mesma API (FileSystemDirectoryHandle), entao a extensao le pelo mesmo caminho.
 */
async function esperarPainel(ch, sessao) {
  for (let i = 0; i < 100; i++) {
    const pronto = await ch.cdp
      .avaliar(sessao, "location.protocol === 'chrome-extension:' && document.readyState === 'complete' && !!window.mirrorpoint && !!navigator.storage")
      .catch(() => false);
    if (pronto) return;
    await dormir(100);
  }
  const estado = await ch.cdp
    .avaliar(sessao, "JSON.stringify({ href: location.href, rs: document.readyState, mp: typeof window.mirrorpoint, st: typeof navigator.storage })")
    .catch((e) => String(e));
  throw new Error('painel nao carregou: ' + estado);
}

async function montarEspelho(ch, sessao, { arquivos, pastas }) {
  await esperarPainel(ch, sessao);
  const js = `(async () => {
    const lista = ${JSON.stringify(arquivos)};
    const pastas = ${JSON.stringify(pastas)};
    const raiz = await navigator.storage.getDirectory();
    try { await raiz.removeEntry('CD', { recursive: true }); } catch {}
    const cd = await raiz.getDirectoryHandle('CD', { create: true });
    const dir = async (rel) => { let d = cd; for (const p of rel.split('/').filter(Boolean)) d = await d.getDirectoryHandle(p, { create: true }); return d; };
    for (const p of pastas) await dir(p);
    for (const [c, n] of lista) {
      const partes = c.split('/'); const nome = partes.pop();
      const h = await (await dir(partes.join('/'))).getFileHandle(nome, { create: true });
      const w = await h.createWritable(); await w.write(new Uint8Array(n)); await w.close();
    }
    window.__cd = cd;
    return lista.length;
  })()`;
  return ch.cdp.avaliar(sessao, js);
}

async function etapaDisco({ portaSp, log, f, CD, ok, veredito }) {
  passo('5. Verificar no disco: le a pasta CD e confronta com a arvore original');
  const ch = await lancarChrome(portaSp, 9353);
  const pg = await abrirPaginas(ch);
  const painel = await ch.cdp.abrir(`chrome-extension://${ch.id}/popup.html?aba=1`);
  await dormir(800);
  const real = lerCD(CD);
  // No espelho: um arquivo some, outro muda de tamanho, sobra um "(1)" e um .crdownload,
  // e as pastas vazias foram criadas a mao.
  const esp = {
    arquivos: real.arquivos
      .filter(([c]) => c !== 'Lote/doc-001.pdf')
      .map(([c, n]) => [c, c === 'Lote/doc-002.pdf' ? n + 1 : n])
      .concat([['Lote/doc-001 (1).pdf', 210], ['Lote/parcial.pdf.crdownload', 5]]),
    pastas: real.pastas.concat(['OneNote', 'Fiscal/Vazia Folha']),
  };
  await montarEspelho(ch, painel.sessionId, esp);
  const tAntes = Date.now();
  await ch.cdp.avaliar(painel.sessionId, 'mirrorpoint.verificarDisco(window.__cd)');
  const est = await ch.cdp.avaliar(painel.sessionId, 'mirrorpoint.estado()');
  ok(est.estado === 'feito' && !est.erro, `leitura do disco concluida (${est.texto})`);
  const st0 = await storageDe(ch, pg);
  const d = st0.disco;
  ok(d && d.modo === 'verificar', 'resultado do disco salvo');
  ok(d.resumo.arquivos.ausentes === 4 && d.resumo.arquivos.tamanho === 1, `disco: 4 ausentes (3 ja em falha + doc-001) e 1 com tamanho errado (${JSON.stringify(d.resumo.arquivos)})`);
  ok(d.resumo.extras === 1 && d.extras[0].caminho === 'Lote/doc-001 (1).pdf', 'disco: sobra "(1)" detectada');
  ok(d.resumo.incompletos === 1, 'disco: .crdownload detectado');
  ok(d.resumo.pastas.vaziasFaltando === 0, 'disco: pastas vazias criadas a mao foram vistas');
  ok(d.acoes.divergentes === 2, 'disco: as 2 divergencias em arquivos "feitos" voltaram para a fila');
  ok(fs.existsSync(path.join(CD, '_verificacao_disco.json')), 'CD/_verificacao_disco.json gravado');
  const s = await esperar(ch, pg, (x) => x.fase === 'concluido', 'concluir depois da verificacao no disco', 120_000);
  const pedidos = log.filter((e) => e.t > tAntes && e.caminho.includes('download.aspx')).map((e) => e.arquivo);
  // A nova rodada leva os 2 divergentes e, pela regra das rodadas, as falhas antigas que ainda tem tentativa.
  const permitidos = ['Lote/doc-001.pdf', 'Lote/doc-002.pdf', 'Falhas/proibido.pdf', 'Falhas/tamanho_errado.pdf'].map((r) => f[r].UniqueId);
  ok(
    pedidos.includes(f['Lote/doc-001.pdf'].UniqueId) && pedidos.includes(f['Lote/doc-002.pdf'].UniqueId) && pedidos.every((id) => permitidos.includes(id)),
    `baixados de novo: os 2 divergentes (+ falhas antigas com tentativa sobrando); nenhum arquivo certo (${pedidos.length} pedidos)`,
  );
  const todos = lerCD(CD).arquivos.map(([c]) => c);
  ok(!todos.some((x) => /\(\d+\)\.[^/]*$/.test(x)), 'baixados por cima: nenhum "(1)" no disco real');
  ok(s.veredito === veredito, `veredito igual ao anterior: ${s.veredito}`);
  const titulo = await ch.cdp.avaliar(painel.sessionId, "document.getElementById('resultadoTitulo').textContent");
  ok(titulo === 'Faltando 3 arquivos', `painel mostra o resultado: "${titulo}"`);
  await fecharChrome(ch);
}

// ------------------------------------------------------------ reinstalar e continuar

async function etapaReinstalar({ portaSp, log, f, CD, ok }) {
  passo('6. Reinstalar (estado apagado) e "continuar de onde parou" lendo a pasta CD');
  // Simula remover e carregar a extensao de novo: apaga todo o estado salvo e abre o
  // Chrome do zero (o mesmo que a extensao recem-instalada ve: storage vazio).
  let ch = await lancarChrome(portaSp, 9354);
  const antes = await abrirExtensao(ch, 'popup.html');
  await ch.cdp.avaliar(antes.sessionId, 'chrome.storage.local.clear().then(() => true)');
  await fecharChrome(ch);
  ch = await lancarChrome(portaSp, 9355);
  const pg = await abrirPaginas(ch);
  const s0 = await statusDe(ch, pg);
  ok(s0.fase === 'ocioso' && s0.total === 0, 'estado apagado: extensao parada, como recem-instalada');
  const painel = await abrirExtensao(ch, 'popup.html?aba=1#continuar');
  const real = lerCD(CD);
  // Espelho fiel do disco, menos um arquivo (para provar que so o que falta e baixado).
  await montarEspelho(ch, painel.sessionId, { arquivos: real.arquivos.filter(([c]) => c !== 'Lote/doc-003.pdf'), pastas: real.pastas });
  const tAntes = Date.now();
  await ch.cdp.avaliar(painel.sessionId, 'mirrorpoint.continuarCopia(window.__cd)');
  const est = await ch.cdp.avaliar(painel.sessionId, 'mirrorpoint.estado()');
  ok(est.estado === 'feito' && !est.erro, `copia anterior lida (${est.erro || est.texto})`);
  const s = await esperar(ch, pg, (x) => x.fase === 'concluido', 'concluir a continuacao', 180_000);
  const st = await storageDe(ch, pg);
  ok(st.ctl.adotar === true && st.ctl.adocao.adotados === 58 && st.ctl.adocao.pendentes === 5,
    `aproveitados ${st.ctl.adocao.adotados} arquivos do disco, ${st.ctl.adocao.pendentes} para baixar`);
  const idsPend = ['Lote/doc-003.pdf', 'Falhas/renomeado.pdf', 'Falhas/proibido.pdf', 'Falhas/tamanho_errado.pdf', 'Novos/novo.pdf'].map((r) => f[r].UniqueId);
  const pedidos = log.filter((e) => e.t > tAntes && e.caminho.includes('download.aspx'));
  const fora = pedidos.filter((e) => !idsPend.includes(e.arquivo));
  ok(fora.length === 0, `so o que faltava foi baixado (${pedidos.length} pedidos, ${fora.length} fora da lista: ${fora.map((e) => (Object.entries(f).find(([, v]) => v.UniqueId === e.arquivo) || [e.arquivo])[0] + ' ' + e.status).join(' ; ')})`);
  ok(pedidos.some((e) => e.arquivo === f['Lote/doc-003.pdf'].UniqueId && e.status === 200), 'o arquivo que faltava no disco veio');
  ok(s.veredito === 'FALTANDO 2 arquivos: faltou baixar 2 | mudou na origem 0', `veredito: ${s.veredito}`);
  ok(fs.statSync(path.join(CD, 'Falhas/renomeado-v2.pdf')).size === 100 && fs.statSync(path.join(CD, 'Novos/novo.pdf')).size === 64,
    'renomeado e novo na origem baixados nos caminhos atuais');
  const todos = lerCD(CD).arquivos.map(([c]) => c);
  ok(!todos.some((x) => /\(\d+\)\.[^/]*$/.test(x)), 'nenhum "(1)": o que faltava foi gravado por cima');
  ok(st.rel.arquivos.viaDisco === 58, 'relatorio conta os arquivos conferidos pelo disco');
  await fecharChrome(ch);
}

// ------------------------------------------------------------ outra extensao decide o nome

/** Quantos nomes a extensao rival decidiu (ela conta no proprio storage). */
async function lerRival(ch) {
  const pag = await ch.cdp.abrir(`chrome-extension://${idExtensao(RIVAL)}/estado.html`);
  for (let i = 0; i < 50; i++) {
    const n = await ch.cdp
      .avaliar(pag.sessionId, 'chrome.storage.local.get({ sugeridos: 0 }).then((x) => x.sugeridos)')
      .catch(() => null);
    if (n != null) return n;
    await dormir(100);
  }
  return null;
}

async function etapaRivalMaisNova({ portaSp, ok }) {
  if (!RIVAL) return;
  passo('7. Extensao rival instalada DEPOIS da Mirrorpoint: teste reprova com a causa, sem deixar lixo; Mirrorpoint recarregada: aprova');
  const base = fs.mkdtempSync(path.join(TMP, 'rival-mais-nova-'));
  const dl = path.join(base, 'Downloads');
  const ud = path.join(base, 'perfil');
  fs.mkdirSync(path.join(ud, 'Default'), { recursive: true });
  fs.mkdirSync(dl, { recursive: true });
  fs.writeFileSync(
    path.join(ud, 'Default', 'Preferences'),
    JSON.stringify({
      download: { default_directory: dl, prompt_for_download: false, directory_upgrade: true },
      extensions: { ui: { developer_mode: true } }, // como o usuario que carregou a extensao descompactada
    }),
  );
  const soltos = () => fs.readdirSync(dl, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);

  // Carregada depois, a rival e a mais nova e vence a disputa pelo nome.
  let ch = await lancarChrome(portaSp, 9356, { ud, exts: `${EXT},${RIVAL}` });
  let pg = await abrirPaginas(ch);
  let r = await ch.cdp.avaliar(pg.popup.sessionId, "chrome.runtime.sendMessage({tipo:'iniciar'})");
  assert.deepEqual(r, { ok: true }, JSON.stringify(r));
  const s1 = await esperar(ch, pg, (x) => x.fase === 'bloqueado' || x.feitos > 0, 'o teste reprovar', 120_000);
  ok(s1.fase === 'bloqueado' && s1.teste === 'reprovado', 'rival mais nova: teste obrigatorio reprovado, nada da rodada cheia baixado');
  ok(
    /outra extensao decidiu o nome dos downloads/.test(s1.mensagem) &&
      /aviso no cartao da Mirrorpoint/.test(s1.mensagem) &&
      /Recarregar na Mirrorpoint/.test(s1.mensagem),
    'a mensagem diz a causa, onde ver qual extensao foi e o que fazer',
  );
  ok(soltos().length === 0, `nenhuma copia solta em Downloads (${soltos().join(', ')})`);
  // O que a mensagem promete: o cartao da Mirrorpoint em chrome://extensions nomeia a vencedora.
  const avisos = await avisosDaExtensao(ch, 'Mirrorpoint');
  ok(
    avisos.some((a) => a.includes('Rival de downloads (so para teste)')),
    `chrome://extensions: o cartao da Mirrorpoint avisa qual extensao decidiu o nome (${JSON.stringify(avisos[0] || '').slice(0, 160)})`,
  );
  await esperar(ch, pg, (x) => x.ouvindoNomes === false, 'a Mirrorpoint bloqueada sair da escolha de nomes', 20_000);
  ok(true, 'bloqueada, a Mirrorpoint deixa de ouvir a escolha de nomes');
  await fecharChrome(ch);

  // "Recarregar na Mirrorpoint": ela volta a ser a mais nova; Iniciar refaz o teste.
  ch = await lancarChrome(portaSp, 9357, { ud, exts: `${RIVAL},${EXT}` });
  pg = await abrirPaginas(ch);
  r = await ch.cdp.avaliar(pg.popup.sessionId, "chrome.runtime.sendMessage({tipo:'iniciar'})");
  assert.deepEqual(r, { ok: true }, JSON.stringify(r));
  await esperar(ch, pg, (x) => x.teste === 'aprovado', 'o teste aprovar', 120_000);
  await ch.cdp.avaliar(pg.popup.sessionId, "chrome.runtime.sendMessage({tipo:'pausar'})");
  const st = await storageDe(ch, pg);
  ok(st.ctl.teste.resultado.every((x) => x.real.replace(/\\/g, '/').endsWith('/' + x.pedido)), 'Mirrorpoint mais nova: os 3 arquivos do teste na arvore certa');
  ok(soltos().length === 0, `continua sem copia solta em Downloads (${soltos().join(', ')})`);
  await fecharChrome(ch);
}

/** Avisos que chrome://extensions mostra no cartao da extensao (ex.: disputa pelo nome de um download). */
async function avisosDaExtensao(ch, nome) {
  const pag = await ch.cdp.abrir('chrome://extensions');
  for (let i = 0; i < 50; i++) {
    const lista = await ch.cdp
      .avaliar(
        pag.sessionId,
        'chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true })' +
          '.then((l) => l.map((e) => ({ nome: e.name, avisos: e.runtimeWarnings || [] })))',
      )
      .catch(() => null);
    if (lista) {
      await ch.cdp.enviar('Target.closeTarget', { targetId: pag.targetId }).catch(() => {});
      return (lista.find((e) => e.nome.startsWith(nome)) || { avisos: [] }).avisos;
    }
    await dormir(200);
  }
  throw new Error('chrome://extensions nao respondeu');
}

// ------------------------------------------------------------ download de outra extensao

/** O vizinho baixa `url` pedindo `nome` (com subpasta); devolve o caminho relativo a `dl` e o tempo. */
async function baixarComoVizinho(ch, dl, nome, url = 'data:text/plain,vizinho') {
  const q = `nome=${encodeURIComponent(nome)}&url=${encodeURIComponent(url)}`;
  const pag = await ch.cdp.abrir(`chrome-extension://${idExtensao(VIZINHO)}/baixar.html?${q}`);
  try {
    for (let i = 0; i < 300; i++) {
      const t = await ch.cdp.avaliar(pag.sessionId, 'document.title').catch(() => '...');
      if (t && t !== '...') {
        const r = JSON.parse(t);
        if (r.erro) throw new Error('vizinho: ' + r.erro);
        return { rel: path.relative(dl, r.filename).split(path.sep).join('/'), ms: r.ms, state: r.state };
      }
      await dormir(100);
    }
    throw new Error('vizinho nao terminou o download: ' + nome);
  } finally {
    await ch.cdp.enviar('Target.closeTarget', { targetId: pag.targetId }).catch(() => {});
  }
}

async function etapaVizinho({ portaSp, ok }) {
  passo('8. Outra extensao baixando em subpasta: a Mirrorpoint, mais nova, nao apaga o nome dela (parada ou rodando)');
  const base = fs.mkdtempSync(path.join(TMP, 'vizinho-'));
  const dl = path.join(base, 'Downloads');
  const ud = path.join(base, 'perfil');
  fs.mkdirSync(path.join(ud, 'Default'), { recursive: true });
  fs.mkdirSync(dl, { recursive: true });
  fs.writeFileSync(
    path.join(ud, 'Default', 'Preferences'),
    JSON.stringify({ download: { default_directory: dl, prompt_for_download: false, directory_upgrade: true } }),
  );
  // Sem a rival (ela troca o nome de todo download): so o vizinho, e a Mirrorpoint por ultimo.
  const ch = await lancarChrome(portaSp, 9358, { ud, exts: `${VIZINHO},${EXT}` });
  const pg = await abrirPaginas(ch);

  await esperar(ch, pg, (x) => x.fase === 'ocioso' && x.ouvindoNomes === false, 'a Mirrorpoint parada sair da escolha de nomes', 20_000);
  ok(true, 'parada (sem rodada), a Mirrorpoint nao ouve a escolha de nomes');
  let r = await baixarComoVizinho(ch, dl, 'Vizinho/parada/a.txt');
  ok(r.rel === 'Vizinho/parada/a.txt', `vizinho com a Mirrorpoint parada: gravou "${r.rel}"`);

  const ini = await ch.cdp.avaliar(pg.popup.sessionId, "chrome.runtime.sendMessage({tipo:'iniciar'})");
  assert.deepEqual(ini, { ok: true }, JSON.stringify(ini));
  await esperar(ch, pg, (x) => x.ouvindoNomes === true && x.fase !== 'enumerando', 'a rodada comecar a baixar', 120_000);
  r = await baixarComoVizinho(ch, dl, 'Vizinho/rodando/b.txt');
  ok(
    r.rel === 'Vizinho/rodando/b.txt' && r.ms < 5000,
    `vizinho com a rodada andando: gravou "${r.rel}" em ${r.ms} ms (a Mirrorpoint se abstem, sem a espera de 15 s)`,
  );
  const s = await esperar(ch, pg, (x) => x.teste === 'aprovado' || x.fase === 'bloqueado', 'o teste da Mirrorpoint', 120_000);
  ok(s.teste === 'aprovado', 'e a Mirrorpoint continua gravando os proprios arquivos na arvore');
  await ch.cdp.avaliar(pg.popup.sessionId, "chrome.runtime.sendMessage({tipo:'pausar'})");
  await fecharChrome(ch);
}

main()
  .catch((e) => {
    console.error('\nE2E FALHOU:', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const p of processos) p.kill('SIGKILL');
    fs.writeFileSync(path.join(TMP, 'service-worker.log'), logSw.join('\n'));
    console.log('logs em', TMP);
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  });
