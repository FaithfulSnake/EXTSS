// Service worker: orquestra Fase 1 (espelhar), teste obrigatorio, Fase 2/3 (baixar em
// rodadas, insistir) e Fase 4 (conferir + snapshot 2). Todo o estado vive em
// chrome.storage.local, entao fechar o Chrome retoma de onde parou.
//
// SOMENTE LEITURA contra o SharePoint: as unicas requisicoes sao GET (via content
// script) e chrome.downloads.download de download.aspx. Nada escreve na biblioteca.
import * as C from './lib/config.js';
import {
  parseRetryAfter, backoff, utf8Base64, dirname, basename, normalizador, dormir, profundidade,
} from './lib/util.js';
import { planejarCaminhos, caminhoAscii, caminhoEmergencia } from './lib/caminhos.js';
import * as SP from './lib/sharepoint.js';
import { montarManifesto, compactar, descompactar, diffSnapshots } from './lib/manifesto.js';
import { conferirArquivo, tabelaPorPasta, extrasLocais } from './lib/conferencia.js';
import * as R from './lib/relatorios.js';
import { compararComDisco, LIMITE_DISCO } from './lib/disco.js';
import { NomesPedidos, chaveUrl } from './lib/nomes.js';

const FASES_ATIVAS = new Set(['enumerando', 'adotando', 'teste', 'vazias', 'baixando', 'aguardando', 'conferindo', 'snapshot2']);
const DANGER_OK = new Set([
  'safe', 'accepted', 'allowlistedByPolicy', 'deepScannedSafe', 'deepScannedOpenedDangerous',
  'asyncScanning', 'asyncLocalPasswordScanning',
]);

const S = {
  ctl: null, // controle da rodada (persistido em 'ctl')
  m1: null, // manifest do snapshot 1 (persistido compacto em 'm1')
  idx: new Map(), // relPath -> arquivo do manifest
  st: new Map(), // relPath -> estado (persistido em 'st:<relPath>')
  plano: null, // pastas renomeadas + renomeacoes planejadas (persistido em 'plano')
  porDl: new Map(), // downloadId -> relPath
  fila: [],
  emVoo: new Set(),
  processando: new Set(),
  canceladosPorNos: new Set(),
  progresso: new Map(),
  sujos: new Set(),
  ctlSujo: false,
  portas: new Set(),
  esperandoPorta: [],
  pendentes: new Map(),
  seq: 0,
  norm: normalizador(true),
  timer: null,
  rel: null, // relatorio visual da ultima conferencia (persistido em 'rel')
  disco: null, // ultima leitura da pasta CD no disco (persistido em 'disco')
  dif: null, // diff snapshot 1 x snapshot 2 (persistido em 'dif')
};

// Nome que a Mirrorpoint quer para cada download em andamento (ver baixar()).
const nomes = new NomesPedidos();

function ctlInicial() {
  return {
    fase: 'ocioso',
    pausado: false,
    pastaAlvo: C.PASTA_ALVO,
    rodada: 0,
    feitosNaRodada: 0,
    proximaRodadaEm: null,
    pausaAte: null,
    throttleSeguidos: 0,
    achatadosSeguidos: 0,
    raiz: null,
    raizExibicao: null,
    teste: null,
    keep: null,
    mensagem: '',
    veredito: '',
    iniciadoEm: null,
    concluidoEm: null,
    adotar: false, // continuar uma copia anterior: le a pasta CD e aproveita o que ja esta certo
    adocao: null,
    manifestoNaPasta: false, // _manifest.json gravado de fato em CD (senao, regrava no fim)
  };
}

// ---------------------------------------------------------------- carga / persistencia

const pronto = carregar().catch((e) => {
  console.error('falha ao carregar estado', e);
  if (!S.ctl) S.ctl = ctlInicial();
  S.ctl.mensagem = 'Erro ao carregar estado: ' + e.message;
});

async function carregar() {
  const tudo = await chrome.storage.local.get(null);
  S.ctl = Object.assign(ctlInicial(), tudo.ctl || {});
  if (tudo.m1) {
    S.m1 = descompactar(tudo.m1);
    for (const a of S.m1.arquivos) S.idx.set(a.relPath, a);
  }
  S.plano = tudo.plano || null;
  S.rel = tudo.rel || null;
  S.disco = tudo.disco || null;
  S.dif = tudo.dif || null;
  for (const [k, v] of Object.entries(tudo)) if (k.startsWith('st:')) S.st.set(k.slice(3), v);
  try {
    const info = await chrome.runtime.getPlatformInfo();
    S.norm = normalizador(info.os === 'win' || info.os === 'mac');
  } catch {
    /* mantem insensivel */
  }
  if (S.ctl.pastaAlvo !== C.PASTA_ALVO) {
    S.ctl.fase = 'bloqueado';
    S.ctl.bloqueio = 'config';
    S.ctl.mensagem =
      `O estado salvo e de outra pasta (${S.ctl.pastaAlvo}). Clique "Comecar esta pasta" para ` +
      'descartar o estado antigo (os arquivos ja baixados no disco nao sao tocados).';
    return;
  }
  await reconciliar();
  avancar();
}

function sujar(rel) {
  S.sujos.add(rel);
  agendarFlush();
}
function sujarCtl() {
  S.ctlSujo = true;
  agendarFlush();
}
let flushTimer = null;
function agendarFlush() {
  if (!flushTimer) flushTimer = setTimeout(flush, 300);
}
async function flush() {
  clearTimeout(flushTimer);
  flushTimer = null;
  const obj = {};
  if (S.ctlSujo) {
    obj.ctl = S.ctl;
    S.ctlSujo = false;
  }
  for (const r of S.sujos) if (S.st.has(r)) obj['st:' + r] = S.st.get(r);
  S.sujos.clear();
  if (!Object.keys(obj).length) return;
  try {
    await chrome.storage.local.set(obj);
  } catch (e) {
    console.error('storage', e);
    S.ctl.pausado = true;
    S.ctl.mensagem = 'Erro ao salvar o estado (chrome.storage.local): ' + e.message + '. Rodada pausada.';
  }
}
async function salvarAgora(...rels) {
  for (const r of rels) S.sujos.add(r);
  S.ctlSujo = true;
  await flush();
}

function mensagem(txt) {
  S.ctl.mensagem = txt;
  sujarCtl();
  console.log('[mirrorpoint]', txt);
}

const localDe = (rel) => (S.st.get(rel) && S.st.get(rel).local) || rel;
const pastaLocalDe = (rel) =>
  S.plano && S.plano.pastaLocal && S.plano.pastaLocal[rel] != null ? S.plano.pastaLocal[rel] : rel;

function runAtivo() {
  return Boolean(S.ctl) && FASES_ATIVAS.has(S.ctl.fase) && !S.ctl.pausado;
}

// ---------------------------------------------------------------- motor

let girando = false;
let deNovo = false;

function avancar() {
  pronto.then(girar).catch((e) => console.error(e));
}

async function girar() {
  if (girando) {
    deNovo = true;
    return;
  }
  girando = true;
  try {
    do {
      deNovo = false;
      await passo();
    } while (deNovo);
  } catch (e) {
    if (!(e instanceof SP.Interrompido)) {
      // Erro inesperado: pausa (em vez de girar em falso) e mostra no popup.
      console.error(e);
      S.ctl.pausado = true;
      mensagem(`Erro na fase "${S.ctl.fase}": ${e && e.message ? e.message : e}. Clique Retomar para tentar de novo.`);
    }
  } finally {
    girando = false;
    await flush();
    ajustarOuvinteNomes();
  }
}

function agendar(ms) {
  clearTimeout(S.timer);
  S.timer = setTimeout(avancar, Math.max(0, ms) + 50);
}

async function passo() {
  const c = S.ctl;
  if (!c || c.pausado) return;
  switch (c.fase) {
    case 'enumerando':
      return faseEnumerar();
    case 'adotando':
      return undefined; // espera a pagina da extensao ler a pasta CD (precisa do clique do usuario)
    case 'teste':
      return faseTeste();
    case 'vazias':
      return faseVazias();
    case 'baixando':
      return faseBaixar();
    case 'aguardando':
      return faseAguardar();
    case 'conferindo':
      return faseConferir();
    case 'snapshot2':
      return faseSnapshot2();
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------- Fase 1

async function faseEnumerar() {
  mensagem('Fase 1: espelhando a arvore original...');
  const r = await SP.enumerar(getJson, {
    web: C.WEB,
    pastaAlvo: C.PASTA_ALVO,
    top: C.TOP,
    ignoradas: C.EXTENSOES_IGNORADAS,
    listId: C.LIST_ID,
    aoProgredir: (n) => {
      S.ctl.mensagem = `Fase 1: ${n.pastas} pastas lidas, ${n.arquivos} arquivos, ${n.naFila} pastas na fila...`;
    },
    deveParar: () => S.ctl.pausado,
  });
  const m = montarManifesto({ ...r, geradoEm: new Date().toISOString() });
  const plano = planejarCaminhos({
    pastas: m.pastas,
    arquivos: m.arquivos,
    raiz: C.RAIZ_LOCAL,
    maxCaminho: C.MAX_CAMINHO,
    maxPasta: C.MAX_PASTA,
  });
  // Limpa resto de uma enumeracao interrompida antes de gravar a nova.
  const velhas = Object.keys(await chrome.storage.local.get(null)).filter(
    (k) => k.startsWith('st:') || k === 'rel' || k === 'disco' || k === 'dif',
  );
  if (velhas.length) await chrome.storage.local.remove(velhas);
  S.rel = null;
  S.disco = null;
  S.dif = null;
  S.st.clear();
  S.idx.clear();
  const novos = {};
  for (const a of m.arquivos) {
    const local = plano.arquivoLocal.get(a.relPath);
    const st = { status: 'pendente', tent: 0, tentTotal: 0 };
    if (local && local !== a.relPath) st.local = local;
    S.st.set(a.relPath, st);
    S.idx.set(a.relPath, a);
    novos['st:' + a.relPath] = st;
  }
  S.plano = {
    pastaLocal: Object.fromEntries([...plano.pastaLocal].filter(([k, v]) => k !== v)),
    renomeados: plano.renomeados,
  };
  S.m1 = m;
  await chrome.storage.local.set({ m1: compactar(m), plano: S.plano, ...novos });
  S.ctl.fase = S.ctl.adotar ? 'adotando' : 'teste';
  S.ctl.rodada = 0;
  S.ctl.teste = null;
  await salvarAgora();
  let uso = 0;
  try {
    uso = await chrome.storage.local.getBytesInUse(null);
  } catch {
    /* sem medida */
  }
  S.ctl.manifestoNaPasta = await gravarRelatorio('_manifest.json', m);
  sujarCtl();
  await gravarRelatorio('_renomeados.json', relatorioRenomeados());
  mensagem(
    `Fase 1 ok: ${m.totais.pastas} pastas, ${m.totais.arquivos} arquivos, ${m.ignorados.length} ignorados ` +
      `(.aspx/.one/.url). Estado ocupa ${(uso / 1048576).toFixed(1)} MB do storage.` +
      (uso > 9 * 1048576 ? ' ATENCAO: perto do limite de 10 MB.' : '') +
      (S.ctl.adotar ? ' Agora lendo a pasta CD existente no disco...' : ''),
  );
  deNovo = true;
}

// ---------------------------------------------------------------- teste obrigatorio

function escolherTeste() {
  const cand = S.m1.arquivos
    .filter((a) => (S.st.get(a.relPath) || {}).status === 'pendente')
    .map((a, i) => ({ a, i, p: profundidade(dirname(a.relPath)) }));
  const comBytes = cand.filter((x) => x.a.size > 0);
  const lista = (comBytes.length ? comBytes : cand).sort(
    (x, y) => Math.min(y.p, C.PROFUNDIDADE_TESTE) - Math.min(x.p, C.PROFUNDIDADE_TESTE) || x.a.size - y.a.size || x.i - y.i,
  );
  const escolhidos = [];
  const passadas = [
    (x, pais) => x.p >= C.PROFUNDIDADE_TESTE && !pais.has(dirname(x.a.relPath)),
    (x) => x.p >= C.PROFUNDIDADE_TESTE,
    (x, pais) => !pais.has(dirname(x.a.relPath)),
    () => true,
  ];
  for (const f of passadas) {
    const pais = new Set(escolhidos.map((r) => dirname(r)));
    for (const x of lista) {
      if (escolhidos.length >= C.QTD_TESTE) break;
      if (escolhidos.includes(x.a.relPath) || !f(x, pais)) continue;
      escolhidos.push(x.a.relPath);
      pais.add(dirname(x.a.relPath));
    }
  }
  return escolhidos;
}

async function faseTeste() {
  const c = S.ctl;
  if (!c.teste || c.teste.status !== 'rodando') {
    c.teste = { status: 'rodando', arquivos: escolherTeste(), inicio: new Date().toISOString() };
    if (!c.teste.arquivos.length) {
      c.teste.status = 'sem_arquivos';
      c.fase = 'vazias';
      await salvarAgora();
      deNovo = true;
      return;
    }
    mensagem(
      `Teste obrigatorio: ${c.teste.arquivos.length} arquivo(s) em ${C.PROFUNDIDADE_TESTE} niveis de subpasta, ` +
        'para confirmar que o Chrome recria a arvore...',
    );
    await salvarAgora();
  }
  if (!podeDisparar()) return;
  for (const rel of c.teste.arquivos) {
    if (c.pausado) return;
    const st = S.st.get(rel);
    if (st.status === 'pendente' && !S.emVoo.has(rel)) await iniciarDownload(rel);
  }
  const andando = c.teste.arquivos.some((rel) => {
    const s = S.st.get(rel).status;
    return S.emVoo.has(rel) || s === 'baixando' || s === 'pendente';
  });
  if (!andando) avaliarTeste();
}

/** O navegador gravou com OUTRO nome, e nao so sem as subpastas? (ignora o " (1)" do uniquify) */
function nomeTrocado(pedido, real) {
  const nome = (x) => basename(S.norm(x)).replace(/ \(\d+\)(?=\.[^.]*$|$)/, '');
  return nome(pedido) !== nome(real);
}

function avaliarTeste() {
  const c = S.ctl;
  const res = c.teste.arquivos.map((rel) => {
    const st = S.st.get(rel);
    return {
      relPath: rel,
      profundidade: profundidade(dirname(rel)),
      pedido: C.RAIZ_LOCAL + '/' + localDe(rel),
      real: st.real || null,
      status: st.status,
      motivo: st.motivo || null,
    };
  });
  c.teste.resultado = res;
  c.teste.fim = new Date().toISOString();
  const alvo = Math.min(C.PROFUNDIDADE_TESTE, Math.max(...res.map((r) => r.profundidade)));
  const fora = res.filter((r) => r.motivo === 'fora_da_arvore');
  const ok = res.filter((r) => r.status === 'feito');
  if (fora.length) {
    c.teste.status = 'reprovado';
    c.fase = 'bloqueado';
    c.bloqueio = 'teste';
    const f0 = fora.find((r) => r.real && nomeTrocado(r.pedido, r.real)) || fora[0];
    const apagada = fora.every((r) => S.st.get(r.relPath).soltaApagada) ? '; a copia solta foi apagada' : '';
    c.teste.causa = f0.real && nomeTrocado(f0.pedido, f0.real) ? 'nome_trocado' : 'sem_subpastas';
    mensagem(
      'TESTE REPROVADO: o navegador nao gravou na arvore. ' +
        `Pedido "${f0.pedido}", gravado como "${f0.real}"${apagada}. Rodada cheia NAO liberada. ` +
        'Causa quase certa: outra extensao decidiu o nome dos downloads. Basta ela "escutar" downloads, ' +
        'mesmo sem ser gerenciador de downloads. Em edge://extensions (ou chrome://extensions), o aviso ' +
        'no cartao da Mirrorpoint diz qual foi. Clique em Recarregar na Mirrorpoint (a instalada por ' +
        'ultimo ganha) ou desative a outra, e clique Iniciar.',
    );
  } else if (!ok.some((r) => r.profundidade >= alvo)) {
    c.teste.status = 'inconclusivo';
    c.fase = 'bloqueado';
    c.bloqueio = 'teste';
    mensagem(
      `TESTE INCONCLUSIVO: nenhum arquivo de teste com ${alvo} nivel(is) de subpasta chegou ` +
        `(${res.map((r) => r.motivo || r.status).join(', ')}). Confira a sessao e clique Iniciar.`,
    );
  } else {
    c.teste.status = 'aprovado';
    c.fase = 'vazias';
    delete c.bloqueio;
    mensagem(`Teste aprovado: ${ok.length}/${res.length} arquivos gravados na arvore certa.`);
    deNovo = true;
  }
  sujarCtl();
}

// ---------------------------------------------------------------- pastas vazias (.keep)

async function baixarKeep(relPasta) {
  const local = pastaLocalDe(relPasta);
  const filename = C.RAIZ_LOCAL + '/' + (local ? local + '/' : '') + '.keep';
  let id;
  try {
    id = await baixar({ url: 'data:text/plain;base64,', filename, conflictAction: 'overwrite' });
  } catch (e) {
    return { ok: false, pedido: filename, erro: String((e && e.message) || e) };
  }
  const it = await esperarDownload(id, 30_000);
  if (!it || it.state !== 'complete') return { ok: false, pedido: filename, erro: it ? it.error || it.state : 'sem resposta', id };
  const esperado = S.norm(C.RAIZ_LOCAL + (local ? '/' + local : ''));
  const dirReal = dirname(S.norm(it.filename));
  const naArvore = S.ctl.raiz != null ? dirReal === S.ctl.raiz + esperado : dirReal.endsWith('/' + esperado);
  if (!naArvore) {
    await descartarArquivo(id);
    return { ok: false, pedido: filename, erro: 'gravado fora da arvore (copia solta apagada): ' + it.filename };
  }
  return { ok: true, pedido: filename, real: it.filename, id };
}

async function faseVazias() {
  const c = S.ctl;
  const folhas = S.m1.pastas.filter((p) => p.relPath !== '' && p.qtdArquivos === 0 && p.qtdSubpastas === 0);
  if (!c.keep) c.keep = { suportado: null, teste: null, feitos: [], ids: {}, falhos: [] };
  if (folhas.length && c.keep.suportado === null) {
    mensagem('Pastas vazias: testando placeholder .keep...');
    const r = await baixarKeep(folhas[0].relPath);
    c.keep.suportado = r.ok;
    c.keep.teste = { pasta: folhas[0].relPath, ...r };
    if (r.ok) {
      c.keep.feitos.push(folhas[0].relPath);
      c.keep.ids[folhas[0].relPath] = r.id;
    }
    sujarCtl();
  }
  if (c.keep.suportado) {
    for (const p of folhas) {
      if (c.pausado) return;
      if (c.keep.feitos.includes(p.relPath) || c.keep.falhos.some((f) => f.relPath === p.relPath)) continue;
      const r = await baixarKeep(p.relPath);
      if (r.ok) {
        c.keep.feitos.push(p.relPath);
        c.keep.ids[p.relPath] = r.id;
      } else c.keep.falhos.push({ relPath: p.relPath, erro: r.erro });
    }
  }
  await gravarRelatorio('_pastas_vazias.json', relatorioVazias());
  c.fase = 'baixando';
  c.rodada = 1;
  c.feitosNaRodada = 0;
  montarFila();
  mensagem(`Rodada 1: ${S.fila.length} arquivo(s) na fila, ${C.SIMULTANEOS} simultaneos.`);
  await salvarAgora();
  deNovo = true;
}

// ---------------------------------------------------------------- Fase 2/3: rodadas

function elegivel(st) {
  return (
    st &&
    st.status !== 'feito' &&
    st.status !== 'baixando' &&
    !st.definitivo &&
    (st.tent || 0) < C.MAX_TENTATIVAS
  );
}

function contarElegiveis() {
  let n = 0;
  for (const st of S.st.values()) if (elegivel(st)) n++;
  return n;
}

function montarFila() {
  const r = S.ctl.rodada;
  S.fila = S.m1.arquivos
    .map((a) => a.relPath)
    .filter((rel) => {
      const st = S.st.get(rel);
      return elegivel(st) && (st.ultimaRodada || 0) < r && !S.emVoo.has(rel);
    });
}

async function faseBaixar() {
  await bombear();
  if (!S.ctl.pausado && S.fila.length === 0 && S.emVoo.size === 0) await fimDaRodada();
}

async function bombear() {
  const c = S.ctl;
  while (!c.pausado && c.fase === 'baixando' && S.emVoo.size < C.SIMULTANEOS && S.fila.length) {
    if (!podeDisparar()) return;
    const rel = S.fila.shift();
    if (!elegivel(S.st.get(rel)) || S.emVoo.has(rel)) continue;
    await iniciarDownload(rel);
  }
}

/** Libera novo download? Respeita o Retry-After e a espera por uma aba do SharePoint. */
function podeDisparar() {
  const c = S.ctl;
  if (c.pausaAte) {
    if (Date.now() < c.pausaAte) {
      agendar(c.pausaAte - Date.now());
      return false;
    }
    c.pausaAte = null;
    mensagem(`Rodada ${c.rodada}: espera do SharePoint cumprida, retomando os downloads.`);
  }
  if (c.aguardandoAba) {
    if (!S.portas.size) {
      garantirPorta().catch(() => {});
      return false;
    }
    c.aguardandoAba = false;
    mensagem(`Aba do SharePoint conectada, retomando a rodada ${c.rodada}.`);
  }
  return true;
}

/**
 * Download negado (401/403) sem aba do SharePoint para conferir a sessao (tipico logo
 * depois de reabrir o Chrome: o cookie de sessao some). Nao queima tentativa: segura a
 * fila ate uma aba conectar; ai a sonda decide entre sessao expirada e 403 do arquivo.
 */
function aguardarAba(detalhe) {
  S.ctl.aguardandoAba = true;
  mensagem(
    `Aguardando uma aba do SharePoint (${detalhe}). Abra fanjasadvogados.sharepoint.com e faca login; ` +
      'a rodada continua sozinha.',
  );
  garantirPorta().catch(() => {});
}

async function fimDaRodada() {
  const c = S.ctl;
  const restantes = contarElegiveis();
  if (restantes === 0 || c.feitosNaRodada === 0) {
    mensagem(
      restantes === 0
        ? `Rodada ${c.rodada} terminou: nada mais a tentar. Conferindo...`
        : `Rodada ${c.rodada} terminou sem nenhum arquivo novo baixado. Parando de insistir e conferindo...`,
    );
    c.fase = 'conferindo';
  } else {
    const espera = C.ESPERAS_RODADA_MS[Math.min(c.rodada - 1, C.ESPERAS_RODADA_MS.length - 1)];
    c.proximaRodadaEm = Date.now() + espera;
    c.fase = 'aguardando';
    mensagem(
      `Rodada ${c.rodada}: ${c.feitosNaRodada} novo(s). ${restantes} para a proxima rodada, ` +
        `em ${Math.round(espera / 1000)} s.`,
    );
  }
  await salvarAgora();
  deNovo = true;
}

async function faseAguardar() {
  const c = S.ctl;
  if (Date.now() < c.proximaRodadaEm) {
    agendar(c.proximaRodadaEm - Date.now());
    return;
  }
  c.rodada++;
  c.feitosNaRodada = 0;
  c.proximaRodadaEm = null;
  c.fase = 'baixando';
  montarFila();
  mensagem(`Rodada ${c.rodada}: ${S.fila.length} arquivo(s) na fila.`);
  await salvarAgora();
  deNovo = true;
}

// ---------------------------------------------------------------- downloads

function adicionarMotivoNome(st, motivo) {
  st.motivosNome = st.motivosNome || [];
  if (!st.motivosNome.includes(motivo)) st.motivosNome.push(motivo);
}

async function iniciarDownload(rel) {
  const st = S.st.get(rel);
  S.emVoo.add(rel);
  st.rodadaAnterior = st.ultimaRodada || 0;
  st.status = 'baixando';
  st.tent = (st.tent || 0) + 1;
  st.tentTotal = (st.tentTotal || 0) + 1;
  st.ultimaRodada = S.ctl.rodada;
  st.inicio = Date.now();
  delete st.erro;

  // Download interrompido mas retomavel (rede, Chrome fechado): continua o parcial.
  if (st.retomavel && st.dlId != null) {
    delete st.retomavel;
    try {
      await chrome.downloads.resume(st.dlId);
      S.porDl.set(st.dlId, rel);
      await salvarAgora(rel);
      await verificarSeJaTerminou(rel, st.dlId);
      return;
    } catch {
      await descartarDownload(st.dlId);
      st.dlId = null;
    }
  }
  st.dlId = null;
  delete st.real;
  await salvarAgora(rel); // grava "baixando" antes de pedir o download (retomada segura)

  let id;
  try {
    id = await baixar(pedidoDe(rel));
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/invalid filename/i.test(msg)) {
      if (!st.nomeAscii) {
        st.nomeAscii = true;
        const novo = caminhoAscii(localDe(rel));
        if (novo !== localDe(rel)) {
          st.local = novo;
          adicionarMotivoNome(st, 'recusado_pelo_chrome');
          devolver(rel, true);
          return;
        }
      }
      if (!st.nomeEmergencia) {
        st.nomeEmergencia = true;
        st.local = caminhoEmergencia(caminhoAscii(localDe(rel)), C.RAIZ_LOCAL, C.MAX_CAMINHO_EMERGENCIA, rel);
        adicionarMotivoNome(st, 'recusado_pelo_chrome');
        devolver(rel, true);
        return;
      }
    }
    registrarFalha(rel, 'download_recusado', msg);
    liberar(rel);
    return;
  }
  st.dlId = id;
  S.porDl.set(id, rel);
  await salvarAgora(rel);
  await verificarSeJaTerminou(rel, id);
}

async function verificarSeJaTerminou(rel, id) {
  let it;
  try {
    [it] = await chrome.downloads.search({ id });
  } catch {
    return;
  }
  if (!it) return;
  if (it.state === 'complete' || it.state === 'interrupted') await processar(rel, it);
  else if (it.danger && !DANGER_OK.has(it.danger)) aoPerigo(rel, id, it.danger);
}

/** Devolve a tentativa (nao foi culpa do arquivo: 429, sessao, Chrome fechado). */
function devolver(rel, frente = true) {
  const st = S.st.get(rel);
  st.tent = Math.max(0, (st.tent || 1) - 1);
  st.tentTotal = Math.max(0, (st.tentTotal || 1) - 1);
  st.ultimaRodada = st.rodadaAnterior || 0;
  st.status = 'pendente';
  sujar(rel);
  S.emVoo.delete(rel);
  if (S.ctl.fase === 'baixando' && !S.fila.includes(rel)) {
    if (frente) S.fila.unshift(rel);
    else S.fila.push(rel);
  }
  avancar();
}

function liberar(rel) {
  S.emVoo.delete(rel);
  avancar();
}

function registrarFalha(rel, motivo, erro) {
  const st = S.st.get(rel);
  st.status = 'falhou';
  st.motivo = motivo;
  st.erro = erro || null;
  sujar(rel);
}

async function descartarDownload(id) {
  if (id == null) return;
  try {
    await chrome.downloads.cancel(id);
  } catch {
    /* ja terminou */
  }
  try {
    await chrome.downloads.erase({ id });
  } catch {
    /* ja saiu do historico */
  }
  S.porDl.delete(id);
}

// Apaga do disco uma copia LOCAL feita pela propria extensao que esta errada (tamanho
// divergente, ou caiu fora da pasta pedida). Nunca toca no SharePoint. Devolve se apagou.
async function descartarArquivo(id) {
  if (id == null) return false;
  let apagou = false;
  try {
    await chrome.downloads.removeFile(id);
    apagou = true;
  } catch {
    /* arquivo ja nao existe */
  }
  try {
    await chrome.downloads.erase({ id });
  } catch {
    /* ok */
  }
  S.porDl.delete(id);
  return apagou;
}

chrome.downloads.onChanged.addListener((d) => {
  const terminou = Boolean(d.state && d.state.current !== 'in_progress');
  if (terminou) nomes.esquecerId(d.id);
  pronto
    .then(() => aoMudar(d))
    .then(() => {
      if (terminou) ajustarOuvinteNomes();
    })
    .catch((e) => console.error(e));
});

// ---------------------------------------------------------------- quem decide o nome

/** URL, nome local e acao de conflito do download de um arquivo do manifest. */
function pedidoDe(rel) {
  const st = S.st.get(rel);
  const a = S.idx.get(rel);
  return {
    url: SP.urlDownload(C.WEB, (st && st.urlAtual) || a.serverRelativeUrl),
    filename: C.RAIZ_LOCAL + '/' + localDe(rel),
    conflictAction: st && st.sobrescrever ? 'overwrite' : 'uniquify',
  };
}

/**
 * Todo download da Mirrorpoint passa por aqui: registra o nome que ela quer ANTES de
 * pedir o download, para responder quando o navegador perguntar (onDeterminingFilename).
 */
async function baixar({ url, filename, conflictAction }) {
  // O pedido registrado mantem o ouvinte ligado ate o nome ser decidido (ajustarOuvinteNomes).
  const pedido = nomes.pedir(url, filename, conflictAction);
  // Ouvinte desligado (sem rodada): liga e da tempo de o navegador registra-lo antes de
  // qualquer download (inclusive os que pedirem nome junto com este).
  if (ouvirNomes(true)) ouvinteLigado = new Promise((r) => setTimeout(r, 150));
  try {
    await ouvinteLigado;
    const id = await chrome.downloads.download({ url, filename, conflictAction, saveAs: false });
    nomes.vincular(pedido, id);
    return id;
  } catch (e) {
    nomes.esquecer(pedido);
    throw e;
  }
}

// O "filename" do chrome.downloads.download sozinho nao basta. Basta QUALQUER extensao ter um
// ouvinte de onDeterminingFilename, mesmo um que nao sugere nome nenhum (o suggest() vazio
// conta como decisao), para o nome pedido se perder e o arquivo cair solto na raiz de
// Downloads com o nome do servidor (Chromium 569240938, 40706258, 41487413; visto no Edge).
// Entao a Mirrorpoint decide o nome dos proprios downloads. Entre extensoes que decidem,
// vale a instalada/atualizada por ultimo: Recarregar a Mirrorpoint a torna a mais nova.
//
// Para nao causar o mesmo estrago nos downloads dos outros, ela se abstem de verdade:
// suggest() vazio apagaria o nome escolhido por outra extensao; um nome invalido com
// 'uniquify' (ABSTER) o navegador descarta antes de comparar, e nada muda. E so ouve
// enquanto ha rodada em andamento (ajustarOuvinteNomes).
const ABSTER = Object.freeze({ filename: '.', conflictAction: 'uniquify' });
let ouvindoNomes = false;
let ouvinteLigado = Promise.resolve();

function aoDeterminarNome(item, suggest) {
  const deOutra = item.byExtensionId && item.byExtensionId !== chrome.runtime.id;
  const pedido = deOutra ? null : nomes.tirar(item);
  if (pedido) {
    suggest({ filename: pedido.filename, conflictAction: pedido.conflictAction });
    return undefined;
  }
  if (item.byExtensionId === chrome.runtime.id) {
    // Download nosso sem pedido em memoria (o service worker reiniciou no meio):
    // reconstroi pelo estado salvo; sem achar, fica o nome que ela mesma pediu ao criar.
    pronto
      .then(() => nomePeloEstado(item))
      .then((p) => suggest(p ? { filename: p.filename, conflictAction: p.conflictAction } : ABSTER))
      .catch(() => suggest(ABSTER));
    return true;
  }
  suggest(ABSTER);
  return undefined;
}

/** Liga ou desliga o ouvinte. Devolve true se mudou. */
function ouvirNomes(sim) {
  if (sim === ouvindoNomes) return false;
  if (sim) chrome.downloads.onDeterminingFilename.addListener(aoDeterminarNome);
  else chrome.downloads.onDeterminingFilename.removeListener(aoDeterminarNome);
  ouvindoNomes = sim;
  return true;
}

/** Ouve so enquanto ha rodada andando ou download dela ainda sem nome. */
function ajustarOuvinteNomes() {
  ouvirNomes(runAtivo() || S.emVoo.size > 0 || nomes.tamanho > 0);
}

// Registrado na avaliacao inicial do service worker, para o navegador acorda-lo quando um
// download dela precisar de nome; carregado o estado, sai se nao houver rodada.
ouvirNomes(true);
pronto.then(ajustarOuvinteNomes).catch(() => {});

/**
 * Apaga as copias que a Mirrorpoint baixou e que cairam FORA da pasta pedida (sobras de
 * tentativas em que outra extensao trocou o nome). So considera downloads feitos por ela
 * mesma, de arquivos do manifest ou dos relatorios, e nunca uma copia que esta na pasta
 * certa. Apaga so no disco local; nunca toca no SharePoint.
 */
async function limparSoltos() {
  if (!S.m1) return 0;
  const porChave = new Map();
  for (const a of S.m1.arquivos) porChave.set(chaveUrl(SP.urlDownload(C.WEB, a.serverRelativeUrl)), a.relPath);
  for (const [rel, st] of S.st) if (st.urlAtual) porChave.set(chaveUrl(SP.urlDownload(C.WEB, st.urlAtual)), rel);
  let itens;
  try {
    // So downloads desta copia (depois da Fase 1): copia antiga de outra rodada, mesmo em outra
    // pasta raiz, nunca e tocada.
    itens = await chrome.downloads.search({ exists: true, state: 'complete', startedAfter: S.m1.geradoEm });
  } catch {
    return 0;
  }
  let n = 0;
  for (const it of itens) {
    if (it.byExtensionId !== chrome.runtime.id) continue;
    let pastaCerta;
    const relatorio = String(it.url).startsWith('data:application/json');
    if (relatorio) {
      pastaCerta = S.norm(C.RAIZ_LOCAL);
    } else {
      const rel = porChave.get(chaveUrl(it.url));
      if (!rel) continue;
      const dirLocal = dirname(localDe(rel));
      pastaCerta = S.norm(C.RAIZ_LOCAL + (dirLocal ? '/' + dirLocal : ''));
    }
    if (dirname(S.norm(it.filename)).endsWith('/' + pastaCerta)) continue;
    if (!(await descartarArquivo(it.id))) continue;
    n++;
    // Pode ter sido o _manifest.json: regrava na pasta certa no fim (gravarRelatoriosConferencia).
    if (relatorio) S.ctl.manifestoNaPasta = false;
  }
  if (n) {
    sujarCtl();
    console.log(`[mirrorpoint] ${n} copia(s) solta(s) fora da arvore apagada(s)`);
  }
  return n;
}

function nomePeloEstado(item) {
  const chave = chaveUrl(item.url);
  for (const [rel, st] of S.st) {
    if (st.status !== 'baixando' || !S.idx.has(rel)) continue;
    const p = pedidoDe(rel);
    if (chaveUrl(p.url) === chave) return p;
  }
  return null;
}

async function aoMudar(d) {
  const rel = S.porDl.get(d.id);
  if (!rel) return;
  if (d.danger && d.danger.current && !DANGER_OK.has(d.danger.current)) {
    aoPerigo(rel, d.id, d.danger.current);
    return;
  }
  if (d.state && (d.state.current === 'complete' || d.state.current === 'interrupted')) {
    const [it] = await chrome.downloads.search({ id: d.id });
    if (it) await processar(rel, it);
  }
}

function aoPerigo(rel, id, danger) {
  const st = S.st.get(rel);
  if (!st || st.dlId !== id || st.status !== 'baixando') return;
  st.perigo = danger;
  registrarFalha(rel, 'bloqueado_pelo_chrome', `danger=${danger}: aceite em chrome://downloads ou sera tentado de novo`);
  liberar(rel);
}

async function processar(rel, it) {
  const st = S.st.get(rel);
  if (!st || st.dlId !== it.id || st.status === 'feito') return;
  const adotar = st.perigo && it.state === 'complete';
  if (st.status !== 'baixando' && !adotar) return;
  if (S.processando.has(it.id)) return;
  S.processando.add(it.id);
  try {
    if (it.state === 'complete') await aoCompletar(rel, st, it);
    else if (it.state === 'interrupted') await aoInterromper(rel, st, it);
  } finally {
    S.processando.delete(it.id);
  }
}

function foraDoTenant(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return !(u.hostname === new URL(C.ORIGEM).hostname || u.hostname.endsWith('.sharepoint.com'));
  } catch {
    return false;
  }
}

/** Arquivo caiu em <raiz>/CD/<pasta local>? Descobre a raiz (pasta de Downloads) no 1o acerto. */
function checarArvore(rel, real) {
  const dirLocal = dirname(localDe(rel));
  const esperado = S.norm(C.RAIZ_LOCAL + (dirLocal ? '/' + dirLocal : ''));
  const dirReal = dirname(S.norm(real));
  if (S.ctl.raiz == null) {
    if (!dirReal.endsWith('/' + esperado)) return false;
    S.ctl.raiz = dirReal.slice(0, dirReal.length - esperado.length);
    S.ctl.raizExibicao = String(real).replace(/\\/g, '/').normalize('NFC').slice(0, S.ctl.raiz.length);
    sujarCtl();
  }
  return dirReal === S.ctl.raiz + esperado;
}

function realRel(st) {
  if (!st || !st.real || S.ctl.raizExibicao == null) return null;
  const n = String(st.real).replace(/\\/g, '/').normalize('NFC');
  const pre = S.ctl.raizExibicao + C.RAIZ_LOCAL + '/';
  return S.norm(n).startsWith(S.norm(pre)) ? n.slice(pre.length) : null;
}

async function aoCompletar(rel, st, it) {
  const a = S.idx.get(rel);
  if (foraDoTenant(it.finalUrl)) {
    // download.aspx redirecionou para login: o "arquivo" e uma pagina HTML.
    await descartarArquivo(it.id);
    st.dlId = null;
    devolver(rel, true);
    pausarPorSessao(`download redirecionado para ${new URL(it.finalUrl).hostname}`);
    return;
  }
  const bytes = it.fileSize >= 0 ? it.fileSize : it.bytesReceived;
  st.real = it.filename;
  st.bytes = bytes;
  if (!checarArvore(rel, it.filename)) {
    // A copia caiu fora da pasta pedida: e lixo deixado por ela em Downloads. Apaga so essa
    // copia local (o download e dela mesma); nunca toca no SharePoint.
    const apagada = await descartarArquivo(it.id);
    st.dlId = null;
    st.soltaApagada = apagada;
    registrarFalha(
      rel,
      'fora_da_arvore',
      `pedido ${C.RAIZ_LOCAL}/${localDe(rel)}, gravado em ${it.filename}` + (apagada ? ' (copia solta apagada)' : ''),
    );
    S.ctl.achatadosSeguidos = (S.ctl.achatadosSeguidos || 0) + 1;
    sujarCtl();
    if (S.ctl.achatadosSeguidos >= 3 && S.ctl.fase !== 'teste') {
      await pausar(
        'O navegador gravou 3 arquivos seguidos fora da arvore (copias soltas apagadas). Rodada pausada. ' +
          'Provavelmente outra extensao foi instalada ou atualizada agora e passou a decidir o nome dos ' +
          'downloads. Em edge://extensions (ou chrome://extensions), o aviso no cartao da Mirrorpoint diz ' +
          'qual foi. Clique em Recarregar na Mirrorpoint (ou desative a outra) e clique Retomar.',
      );
    }
    liberar(rel);
    return;
  }
  S.ctl.achatadosSeguidos = 0;
  const esperado = st.tamanhoOrigem != null ? st.tamanhoOrigem : a.size;
  if (bytes !== esperado) {
    const s = await sondarArquivo(a, st);
    if ((s.tipo === 'ok' || s.tipo === 'movido') && s.length === bytes) {
      // O arquivo mudou na origem durante a rodada: veio a versao atual.
      st.tamanhoOrigem = bytes;
      st.origem = s.tipo === 'movido' ? 'movido_e_modificado' : 'modificado';
      if (s.tipo === 'movido') st.urlAtual = s.sru;
    } else if (s.tipo === 'throttle') {
      aplicarThrottle(s.esperaMs);
      await descartarArquivo(it.id);
      st.dlId = null;
      delete st.real;
      devolver(rel, true);
      return;
    } else {
      await descartarArquivo(it.id);
      st.dlId = null;
      delete st.real;
      registrarFalha(
        rel,
        'tamanho_divergente',
        `esperado ${esperado} bytes, veio ${bytes}` + (s.length != null ? `; origem informa ${s.length}` : ''),
      );
      liberar(rel);
      return;
    }
  }
  st.status = 'feito';
  for (const k of ['motivo', 'erro', 'perigo', 'sobrescrever', 'retomavel']) delete st[k];
  S.ctl.feitosNaRodada = (S.ctl.feitosNaRodada || 0) + 1;
  S.ctl.throttleSeguidos = 0;
  sujar(rel);
  sujarCtl();
  liberar(rel);
}

const MOTIVOS = {
  SERVER_FORBIDDEN: 'acesso_negado_403',
  SERVER_UNAUTHORIZED: 'nao_autorizado_401',
  SERVER_BAD_CONTENT: 'nao_encontrado_404',
  SERVER_FAILED: 'erro_do_servidor',
  SERVER_NO_RANGE: 'erro_do_servidor',
  SERVER_CONTENT_LENGTH_MISMATCH: 'resposta_incompleta',
  SERVER_UNREACHABLE: 'servidor_inacessivel',
  SERVER_CERT_PROBLEM: 'certificado',
  SERVER_CROSS_ORIGIN_REDIRECT: 'redirecionamento',
  FILE_BLOCKED: 'bloqueado_no_computador',
  FILE_VIRUS_INFECTED: 'bloqueado_no_computador',
  FILE_SECURITY_CHECK_FAILED: 'bloqueado_no_computador',
  FILE_ACCESS_DENIED: 'sem_permissao_de_escrita_local',
};
const motivoDe = (err) => MOTIVOS[err] || (err.startsWith('NETWORK_') ? 'rede' : err.toLowerCase());

async function aoInterromper(rel, st, it) {
  const a = S.idx.get(rel);
  const err = it.error || 'DESCONHECIDO';
  const descartar = async () => {
    await descartarDownload(it.id);
    st.dlId = null;
  };

  if (S.canceladosPorNos.delete(it.id)) {
    await descartar();
    registrarFalha(rel, 'travado', `sem progresso por ${Math.round(C.TRAVADO_MS / 60000)} min`);
    liberar(rel);
    return;
  }
  if (err === 'USER_SHUTDOWN' || err === 'CRASH') {
    if (it.canResume) st.retomavel = true;
    else await descartar();
    devolver(rel, true);
    return;
  }
  if (err === 'FILE_NO_SPACE') {
    if (it.canResume) st.retomavel = true;
    else await descartar();
    devolver(rel, true);
    await pausar('Disco cheio. Libere espaco e clique Retomar.');
    return;
  }
  // Nome recusado pelo sistema (caminho longo): o Chrome cancela sem definir filename.
  if (err === 'FILE_NAME_TOO_LONG' || (err === 'USER_CANCELED' && !it.filename)) {
    await descartar();
    if (!st.nomeEmergencia) {
      st.nomeEmergencia = true;
      st.local = caminhoEmergencia(localDe(rel), C.RAIZ_LOCAL, C.MAX_CAMINHO_EMERGENCIA, rel);
      adicionarMotivoNome(st, 'nome_recusado_pelo_sistema');
      devolver(rel, true);
    } else {
      registrarFalha(rel, 'nome_recusado_pelo_sistema', err);
      liberar(rel);
    }
    return;
  }
  if (err === 'USER_CANCELED') {
    await descartar();
    registrarFalha(rel, 'cancelado_no_chrome', err);
    liberar(rel);
    return;
  }
  if (err.startsWith('SERVER_') || err.startsWith('NETWORK_')) {
    // O chrome.downloads nao mostra o HTTP: uma GET leve (GetFileById) diz o que houve.
    const s = await sondarArquivo(a, st);
    if (s.tipo === 'throttle') {
      aplicarThrottle(s.esperaMs);
      await descartar();
      devolver(rel, true);
      return;
    }
    if (s.tipo === 'sessao') {
      await descartar();
      devolver(rel, true);
      pausarPorSessao(`${err}; sonda HTTP ${s.status}`);
      return;
    }
    if (s.tipo === 'sem_aba' && (err === 'SERVER_FORBIDDEN' || err === 'SERVER_UNAUTHORIZED')) {
      await descartar();
      devolver(rel, true);
      aguardarAba(`download negado com ${err}`);
      return;
    }
    if (s.tipo === 'removido') {
      await descartar();
      st.definitivo = true;
      registrarFalha(rel, 'removido_na_origem', `${err}; GetFileById devolveu 404`);
      liberar(rel);
      return;
    }
    if (s.tipo === 'movido') {
      await descartar();
      st.urlAtual = s.sru;
      st.origem = 'movido';
      if (s.length != null && s.length !== a.size) st.tamanhoOrigem = s.length;
      devolver(rel, true);
      return;
    }
    if (s.tipo === 'proibido') {
      await descartar();
      registrarFalha(rel, 'acesso_negado_403', `${err}; sonda HTTP ${s.status}`);
      liberar(rel);
      return;
    }
    if (it.canResume && err.startsWith('NETWORK_')) st.retomavel = true;
    else await descartar();
    const extra = s.status ? `; sonda HTTP ${s.status}` : s.tipo === 'sem_aba' ? '; sem aba do SharePoint para sondar' : '';
    registrarFalha(rel, motivoDe(err), err + extra);
    liberar(rel);
    return;
  }
  await descartar();
  registrarFalha(rel, motivoDe(err), err);
  liberar(rel);
}

// ---------------------------------------------------------------- 429 / sessao

function aplicarThrottle(esperaMs) {
  const c = S.ctl;
  c.throttleSeguidos = (c.throttleSeguidos || 0) + 1;
  const ms = esperaMs != null ? esperaMs : backoff(c.throttleSeguidos, C.BACKOFF_BASE_MS, C.BACKOFF_MAX_MS);
  const ate = Date.now() + ms;
  if (!c.pausaAte || ate > c.pausaAte) c.pausaAte = ate;
  c.ultimoThrottle = { em: new Date().toISOString(), retryAfterMs: esperaMs, esperaMs: ms };
  mensagem(
    `SharePoint pediu para esperar (429/503): ${Math.ceil(ms / 1000)} s ` +
      (esperaMs != null ? '(Retry-After, ao pe da letra).' : '(sem Retry-After: backoff exponencial).'),
  );
  agendar(c.pausaAte - Date.now());
}

async function esperarPausaAte() {
  while (S.ctl.pausaAte && Date.now() < S.ctl.pausaAte) {
    if (S.ctl.pausado) throw new SP.Interrompido();
    await dormir(Math.min(1000, S.ctl.pausaAte - Date.now()));
  }
}

function pausarPorSessao(detalhe) {
  S.ctl.pausado = true;
  pausarEmVoo();
  mensagem(
    'Sessao do SharePoint expirada ou sem acesso' + (detalhe ? ` (${detalhe})` : '') +
      '. Abra o SharePoint, faca login e clique Retomar.',
  );
}

async function sondarArquivo(a, st) {
  if (S.ctl.pausaAte && Date.now() < S.ctl.pausaAte) {
    return { tipo: 'throttle', esperaMs: S.ctl.pausaAte - Date.now() };
  }
  let r;
  try {
    r = await pedirGet(SP.urlArquivoPorId(C.WEB, a.uniqueId), 30_000);
  } catch (e) {
    return { tipo: 'sem_aba', erro: e.message };
  }
  if (r.status === 429 || r.status === 503) return { tipo: 'throttle', esperaMs: parseRetryAfter(r.retryAfter), status: r.status };
  if (r.status === 200 && r.corpo) {
    const sru = r.corpo.ServerRelativeUrl;
    const atual = st.urlAtual || a.serverRelativeUrl;
    const length = r.corpo.Length != null ? Number(r.corpo.Length) : null;
    if (sru && sru.toLowerCase() !== atual.toLowerCase()) return { tipo: 'movido', sru, length, status: 200 };
    return { tipo: 'ok', length, status: 200 };
  }
  if (r.status === 404) return { tipo: 'removido', status: 404 };
  if (r.status === 0 || r.status === 401 || r.status === 403 || (r.status === 200 && !r.corpo)) {
    return (await sessaoValida()) ? { tipo: 'proibido', status: r.status } : { tipo: 'sessao', status: r.status };
  }
  return { tipo: 'erro', status: r.status };
}

async function sessaoValida() {
  try {
    const u = await pedirGet(SP.urlUsuarioAtual(C.WEB), 30_000);
    return u.status === 200 && Boolean(u.corpo);
  } catch {
    return false;
  }
}

// GET de JSON com Retry-After ao pe da letra (usado na enumeracao).
async function getJson(url) {
  let falhas = 0;
  for (;;) {
    if (S.ctl.pausado) throw new SP.Interrompido();
    await esperarPausaAte();
    let r;
    try {
      r = await pedirGet(url);
    } catch (e) {
      S.ctl.mensagem =
        'Sem aba do SharePoint: abra (ou recarregue) uma pagina de fanjasadvogados.sharepoint.com. Aguardando...';
      sujarCtl();
      await dormir(5000);
      continue;
    }
    const texto = r.texto || (r.corpo ? JSON.stringify(r.corpo) : '');
    if (r.status === 200 && r.corpo) {
      S.ctl.throttleSeguidos = 0;
      return r.corpo;
    }
    if (r.status === 429 || r.status === 503) {
      aplicarThrottle(parseRetryAfter(r.retryAfter));
      continue;
    }
    if (r.status === 200 || r.status === 401 || r.status === 403 || r.status === 0) {
      if (r.status !== 0 || falhas >= 3) {
        if (!(await sessaoValida())) {
          pausarPorSessao(`HTTP ${r.status} em ${url}`);
          throw new SP.Interrompido();
        }
        if (r.status !== 0) throw new SP.ErroHttp(r.status, url, texto);
      }
    }
    const limite = /SPQueryThrottledException|list view threshold|-2147024860/i.test(texto);
    if ((r.status === 0 || r.status >= 500) && !limite && ++falhas <= 4) {
      await dormir(backoff(falhas, 5000, 60_000));
      continue;
    }
    throw new SP.ErroHttp(r.status, url, texto);
  }
}

// ---------------------------------------------------------------- ponte com o content script

class SemAba extends Error {
  constructor() {
    super('nenhuma aba do SharePoint conectada');
  }
}

chrome.runtime.onConnect.addListener((porta) => {
  if (porta.name !== 'sp') return;
  const url = (porta.sender && porta.sender.url) || '';
  if (!url.startsWith(C.ORIGEM + '/')) {
    try {
      porta.disconnect();
    } catch {
      /* ok */
    }
    return;
  }
  S.portas.add(porta);
  porta.onMessage.addListener((m) => {
    if (!m) return;
    if (m.tipo === 'resposta') {
      const p = S.pendentes.get(m.id);
      if (p) {
        S.pendentes.delete(m.id);
        p.resolver(m);
      }
    } else if (m.tipo === 'pulso') {
      try {
        porta.postMessage({ tipo: 'pulso-ok', ativo: S.ctl ? runAtivo() || S.emVoo.size > 0 : true });
      } catch {
        /* caiu */
      }
      avancar();
    }
  });
  porta.onDisconnect.addListener(() => {
    S.portas.delete(porta);
    for (const [id, p] of S.pendentes) {
      if (p.porta === porta) {
        S.pendentes.delete(id);
        p.rejeitar(new Error('aba do SharePoint fechada ou recarregada'));
      }
    }
  });
  for (const f of S.esperandoPorta.splice(0)) f();
  avancar();
});

async function garantirPorta(ms = 5000) {
  if (S.portas.size) return true;
  let abas = [];
  try {
    abas = await chrome.tabs.query({ url: C.ORIGEM + '/*' });
  } catch {
    /* sem acesso */
  }
  if (!abas.length) return false;
  const espera = new Promise((resolver) => {
    const t = setTimeout(() => resolver(S.portas.size > 0), ms);
    S.esperandoPorta.push(() => {
      clearTimeout(t);
      resolver(true);
    });
  });
  for (const t of abas) chrome.tabs.sendMessage(t.id, { tipo: 'conectar' }).catch(() => {});
  return espera;
}

async function pedirGet(url, ms = 120_000) {
  if (!url.startsWith(C.ORIGEM + '/')) throw new Error('URL fora do tenant: ' + url);
  if (!S.portas.size && !(await garantirPorta())) throw new SemAba();
  const porta = [...S.portas][S.portas.size - 1];
  const id = ++S.seq;
  return new Promise((resolver, rejeitar) => {
    const t = setTimeout(() => {
      S.pendentes.delete(id);
      rejeitar(new Error('sem resposta da aba do SharePoint'));
    }, ms);
    S.pendentes.set(id, {
      porta,
      resolver: (v) => {
        clearTimeout(t);
        resolver(v);
      },
      rejeitar: (e) => {
        clearTimeout(t);
        rejeitar(e);
      },
    });
    try {
      porta.postMessage({ tipo: 'GET', id, url });
    } catch (e) {
      S.pendentes.delete(id);
      clearTimeout(t);
      rejeitar(e);
    }
  });
}

// ---------------------------------------------------------------- relatorios

function esperarDownload(id, ms) {
  return new Promise((resolver) => {
    let acabou = false;
    const fim = async () => {
      if (acabou) return;
      acabou = true;
      clearTimeout(t);
      chrome.downloads.onChanged.removeListener(ouvinte);
      try {
        const [it] = await chrome.downloads.search({ id });
        resolver(it);
      } catch {
        resolver(undefined);
      }
    };
    const ouvinte = (d) => {
      if (d.id === id && d.state && d.state.current !== 'in_progress') fim();
    };
    const t = setTimeout(fim, ms);
    chrome.downloads.onChanged.addListener(ouvinte);
    chrome.downloads
      .search({ id })
      .then(([it]) => {
        if (it && it.state !== 'in_progress') fim();
      })
      .catch(() => {});
  });
}

async function gravarRelatorio(nome, obj) {
  const url = 'data:application/json;charset=utf-8;base64,' + utf8Base64(JSON.stringify(obj, null, 2));
  try {
    const id = await baixar({ url, filename: C.RAIZ_LOCAL + '/' + nome, conflictAction: 'overwrite' });
    const it = await esperarDownload(id, 120_000);
    if (it && it.state === 'complete') {
      if (!S.norm(it.filename).endsWith('/' + S.norm(C.RAIZ_LOCAL + '/' + nome))) {
        await descartarArquivo(it.id);
        mensagem(
          `${C.RAIZ_LOCAL}/${nome} foi gravado fora da pasta, como "${it.filename}" (copia solta apagada): ` +
            'outra extensao esta decidindo o nome dos downloads. O aviso no cartao da Mirrorpoint em ' +
            'edge://extensions (ou chrome://extensions) diz qual; clique em Recarregar na Mirrorpoint.',
        );
        return false;
      }
      descobrirRaiz(it.filename, nome);
      return true;
    }
    mensagem(`Nao consegui gravar ${C.RAIZ_LOCAL}/${nome}: ${it ? it.error || it.state : 'sem resposta'}`);
  } catch (e) {
    mensagem(`Nao consegui gravar ${C.RAIZ_LOCAL}/${nome}: ${e.message}`);
  }
  return false;
}

/** Pasta de Downloads a partir de um relatorio gravado (quando nenhum arquivo foi baixado ainda). */
function descobrirRaiz(real, nome) {
  if (S.ctl.raiz != null || !real) return;
  const sufixo = S.norm(C.RAIZ_LOCAL + '/' + nome);
  const n = S.norm(real);
  if (!n.endsWith('/' + sufixo)) return;
  S.ctl.raiz = n.slice(0, n.length - sufixo.length);
  S.ctl.raizExibicao = String(real).replace(/\\/g, '/').normalize('NFC').slice(0, S.ctl.raiz.length);
  sujarCtl();
}

function relatorioRenomeados() {
  return R.relatorioRenomeados({
    m1: S.m1,
    estados: S.st,
    plano: S.plano || { renomeados: [] },
    realRel,
    geradoEm: new Date().toISOString(),
  });
}

function relatorioVazias() {
  return R.relatorioPastasVazias({
    m1: S.m1,
    pastaLocal: pastaLocalDe,
    keep: S.ctl.keep,
    raizLocal: C.RAIZ_LOCAL,
    raizExibicao: S.ctl.raizExibicao,
    geradoEm: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------- Fase 4

async function coletarItensDownload() {
  let ultimo = Date.now();
  const ouvinte = (d) => {
    if (d.exists) ultimo = Date.now();
  };
  chrome.downloads.onChanged.addListener(ouvinte);
  try {
    // search() dispara a checagem de existencia no disco; espera as respostas assentarem.
    await chrome.downloads.search({ limit: 0 });
    const inicio = Date.now();
    await dormir(1500);
    while (Date.now() - ultimo < 1500 && Date.now() - inicio < 30_000) await dormir(500);
  } finally {
    chrome.downloads.onChanged.removeListener(ouvinte);
  }
  return chrome.downloads.search({ limit: 0 });
}

async function conferirTudo() {
  const todos = await coletarItensDownload();
  const porId = new Map(todos.map((it) => [it.id, it]));
  const resultados = new Map();
  const idsManifesto = new Set();
  const reais = new Set();
  for (const a of S.m1.arquivos) {
    const st = S.st.get(a.relPath);
    const item = st && st.dlId != null ? porId.get(st.dlId) : undefined;
    if (st && st.dlId != null) idsManifesto.add(st.dlId);
    if (item && item.filename) reais.add(S.norm(item.filename));
    resultados.set(
      a.relPath,
      conferirArquivo({
        a,
        st,
        item,
        raizNorm: S.ctl.raiz,
        raizLocal: C.RAIZ_LOCAL,
        localRel: localDe(a.relPath),
        norm: S.norm,
      }),
    );
  }
  const keepOk = new Set();
  const keep = S.ctl.keep || {};
  for (const rel of keep.feitos || []) {
    const it = porId.get((keep.ids || {})[rel]);
    if (it && it.exists) keepOk.add(rel);
  }
  const linhas = tabelaPorPasta({ manifest: S.m1, resultados, keepOk, pastaLocal: pastaLocalDe });
  const extras = extrasLocais({
    todos,
    idsManifesto,
    reaisManifesto: reais,
    raizNorm: S.ctl.raiz,
    raizLocal: C.RAIZ_LOCAL,
    norm: S.norm,
  });
  return { resultados, linhas, extras };
}

async function gravarRelatoriosConferencia(conf, dif, final) {
  const agora = new Date().toISOString();
  const difIdx = R.indexarDiff(dif);
  const faltando = [];
  const zero = [];
  let versaoNova = 0;
  let bytesOk = 0;
  for (const a of S.m1.arquivos) {
    const r = conf.resultados.get(a.relPath);
    const st = S.st.get(a.relPath) || {};
    if (r.ok) {
      bytesOk += r.bytes;
      if (r.zero) {
        zero.push({
          relPath: a.relPath,
          local: r.real,
          observacao: 'arquivo de 0 byte: tamanho 0 batendo com 0 nao prova nada sobre o conteudo',
        });
      }
      if (r.versaoNova) versaoNova++;
      continue;
    }
    const cl = R.classificarFalta({ a, st, dif: difIdx });
    faltando.push({
      relPath: a.relPath,
      uniqueId: a.uniqueId,
      size: a.size,
      classe: cl.classe,
      detalhe: cl.detalhe,
      motivo: r.motivo,
      ultimoErro: st.erro || null,
      tentativas: st.tentTotal || 0,
      status: st.status || 'pendente',
      local: r.real || st.real || null,
    });
  }
  const total = S.m1.arquivos.length;
  const conferidos = total - faltando.length;
  const fb = faltando.filter((f) => f.classe === 'faltou_baixar').length;
  const ver = R.veredito({ total, conferidos, faltando, dif, versaoNova, snapshot2: Boolean(dif) });
  const pastasOk = conf.linhas.filter((l) => l.ok).length;
  if (!S.ctl.manifestoNaPasta) {
    // O da Fase 1 caiu fora da pasta (outra extensao decidiu o nome) ou e de uma versao antiga.
    S.ctl.manifestoNaPasta = await gravarRelatorio('_manifest.json', S.m1);
    sujarCtl();
  }
  await gravarRelatorio('_conferencia.json', {
    geradoEm: agora,
    final,
    veredito: ver,
    pastaAlvo: S.m1.pastaAlvo,
    pastaLocal: S.ctl.raizExibicao ? S.ctl.raizExibicao + C.RAIZ_LOCAL : null,
    limite: R.LIMITE_CONFERENCIA,
    resumo: {
      arquivos: { esperado: total, conferidos, faltando: faltando.length, faltouBaixar: fb, mudouNaOrigem: faltando.length - fb },
      bytes: { esperado: S.m1.totais.bytes, obtido: bytesOk },
      pastas: { total: conf.linhas.length, ok: pastasOk, divergentes: conf.linhas.length - pastasOk },
      arquivosZeroByte: zero.length,
      baixadosEmVersaoMaisNova: versaoNova,
      arquivosLocaisForaDoManifest: conf.extras.length,
    },
    pastas: conf.linhas,
    arquivosZeroByte: zero,
    faltandoLocalmente: faltando.map((f) => ({ relPath: f.relPath, motivo: f.motivo, classe: f.classe })),
    arquivosLocaisForaDoManifest: conf.extras,
    observacao:
      'Contagem de ARQUIVOS comparada com a lista de Files e de SUBPASTAS com a lista de Folders, ' +
      'separadas (ItemCount do SharePoint soma as duas e nao e usado). Arquivos locais fora do manifest ' +
      'vem do historico de downloads do navegador; a leitura real da pasta fica no _verificacao_disco.json ' +
      '("Verificar no disco"). CD/_*.json e .keep ignorados.',
  });
  await gravarRelatorio('_falhas.json', {
    geradoEm: agora,
    final,
    total: faltando.length,
    faltouBaixar: fb,
    mudouNaOrigem: faltando.length - fb,
    arquivos: faltando,
  });
  await gravarRelatorio('_renomeados.json', relatorioRenomeados());
  await salvarRelatorioVisual({ agora, final, ver, conf, faltando, zero, versaoNova, bytesOk, dif });
  return ver;
}

/** Resumo para o popup: o mesmo conteudo de _conferencia.json, compacto. */
async function salvarRelatorioVisual({ agora, final, ver, conf, faltando, zero, versaoNova, bytesOk, dif }) {
  const total = S.m1.arquivos.length;
  const fb = faltando.filter((f) => f.classe === 'faltou_baixar').length;
  let viaDisco = 0;
  for (const r of conf.resultados.values()) if (r.viaDisco) viaDisco++;
  const tab = R.linhasVisuais({ manifest: S.m1, linhas: conf.linhas, resultados: conf.resultados });
  const vaz = relatorioVazias();
  S.rel = {
    em: agora,
    final,
    veredito: ver,
    alvo: S.m1.pastaAlvo,
    pastaLocal: S.ctl.raizExibicao ? S.ctl.raizExibicao + C.RAIZ_LOCAL : null,
    arquivos: {
      esperado: total,
      conferidos: total - faltando.length,
      faltando: faltando.length,
      faltouBaixar: fb,
      mudouNaOrigem: faltando.length - fb,
      zero: zero.length,
      versaoNova,
      viaDisco,
    },
    bytes: { esperado: S.m1.totais.bytes, obtido: bytesOk },
    pastas: { total: conf.linhas.length, ...tab.contagem },
    extras: conf.extras.length,
    vazias: { ...vaz.totais, keep: vaz.placeholderKeep.funciona, comando: vaz.comandoPowerShell },
    snapshot2: final ? Boolean(dif) : null,
    mudancas: dif ? dif.totais : null,
    faltandoLista: faltando.slice(0, 300).map((f) => ({ r: f.relPath, c: f.classe, m: f.detalhe || f.motivo })),
    zeroLista: zero.slice(0, 50).map((z) => z.relPath),
    linhas: tab.linhas,
  };
  try {
    await chrome.storage.local.set({ rel: S.rel });
  } catch (e) {
    console.error('rel', e);
  }
}

async function faseConferir() {
  const c = S.ctl;
  mensagem('Fase 4: conferindo cada arquivo contra a arvore original...');
  const conf = await conferirTudo();
  let rebaixados = 0;
  for (const a of S.m1.arquivos) {
    const st = S.st.get(a.relPath);
    const r = conf.resultados.get(a.relPath);
    if (!st || st.status !== 'feito' || r.ok) continue;
    if (r.motivo === 'tamanho_divergente') await descartarArquivo(st.dlId);
    else if (r.motivo === 'nao_existe_no_disco') await descartarDownload(st.dlId);
    else if (r.motivo === 'sem_registro_no_chrome') st.sobrescrever = true; // historico apagado
    if (r.motivo !== 'fora_da_arvore') {
      st.dlId = null;
      delete st.real;
    }
    registrarFalha(a.relPath, 'conferencia_' + r.motivo, r.real ? `local: ${r.real}` : null);
    rebaixados++;
  }
  c.ultimaConferencia = new Date().toISOString();
  await gravarRelatoriosConferencia(conf, null, false);
  if (rebaixados > 0 && contarElegiveis() > 0) {
    c.rodada++;
    c.feitosNaRodada = 0;
    c.fase = 'baixando';
    montarFila();
    mensagem(`Conferencia: ${rebaixados} divergencia(s) voltaram para "falhou". Rodada ${c.rodada}.`);
  } else {
    c.fase = 'snapshot2';
  }
  await salvarAgora();
  deNovo = true;
}

async function faseSnapshot2() {
  const c = S.ctl;
  mensagem('Snapshot 2: relendo a arvore na origem para medir o que mudou...');
  let dif = null;
  try {
    const r = await SP.enumerar(getJson, {
      web: C.WEB,
      pastaAlvo: C.PASTA_ALVO,
      top: C.TOP,
      ignoradas: C.EXTENSOES_IGNORADAS,
      listId: C.LIST_ID,
      deveParar: () => S.ctl.pausado,
    });
    const m2 = montarManifesto({ ...r, geradoEm: new Date().toISOString() });
    dif = diffSnapshots(S.m1, m2);
    S.dif = dif;
    await chrome.storage.local.set({ dif });
    await gravarRelatorio('_mudancas.json', dif);
  } catch (e) {
    if (e instanceof SP.Interrompido) throw e;
    await gravarRelatorio('_mudancas.json', { snapshot1: S.m1.geradoEm, erro: 'snapshot 2 falhou: ' + e.message });
  }
  mensagem('Gerando relatorios finais...');
  const conf = await conferirTudo();
  const ver = await gravarRelatoriosConferencia(conf, dif, true);
  c.veredito = ver;
  c.fase = 'concluido';
  c.concluidoEm = new Date().toISOString();
  mensagem('Concluido. Relatorios em ' + (c.raizExibicao ? c.raizExibicao : '') + C.RAIZ_LOCAL + '/_*.json');
  await salvarAgora();
}

// ---------------------------------------------------------------- disco (pasta CD lida de verdade)

const esperadoDe = (rel) => {
  const st = S.st.get(rel);
  return st && st.tamanhoOrigem != null ? st.tamanhoOrigem : S.idx.get(rel).size;
};

/**
 * Recebe a varredura da pasta CD feita por uma pagina da extensao (so nomes e tamanhos)
 * e confronta com a arvore original.
 *  modo 'adotar':    continuar uma copia anterior. Logo depois da Fase 1: o que ja esta no
 *                    disco com caminho e tamanho certos vira "feito" sem baixar de novo.
 *  modo 'verificar': conferencia final no disco. Divergencia volta para "falhou" e entra
 *                    em nova rodada (baixada por cima, sem criar "arquivo (1)").
 */
async function aplicarDisco({ modo, varredura, pasta }) {
  const c = S.ctl;
  if (!S.m1) return { erro: 'Ainda nao ha arvore original (Fase 1) para comparar.' };
  if (!varredura || !Array.isArray(varredura.arquivos) || !Array.isArray(varredura.pastas)) {
    return { erro: 'Leitura do disco invalida.' };
  }
  if (modo === 'adotar' && c.fase !== 'adotando') return { erro: 'Nao ha copia anterior esperando leitura.' };
  if (modo === 'verificar' && !(c.fase === 'concluido' || c.fase === 'aguardando' || c.pausado)) {
    return { erro: 'Verificar no disco fica disponivel com a rodada pausada, entre rodadas ou no fim.' };
  }
  const cmp = compararComDisco({
    manifest: S.m1,
    localDe,
    pastaLocalDe,
    esperadoDe,
    varredura,
    norm: S.norm,
  });
  const agora = new Date().toISOString();
  let adotados = 0;
  let pendentes = 0;
  let divergentes = 0;
  let recuperados = 0;
  for (const a of S.m1.arquivos) {
    const rel = a.relPath;
    const st = S.st.get(rel);
    const r = cmp.porArquivo.get(rel);
    if (!st || st.status === 'baixando' || S.emVoo.has(rel)) continue;
    if (modo === 'adotar') {
      if (r.ok) {
        Object.assign(st, { status: 'feito', adotado: true, bytes: r.bytes, tent: 0, dlId: null });
        for (const k of ['motivo', 'erro', 'sobrescrever', 'real']) delete st[k];
        adotados++;
      } else {
        // O que esta errado ou falta e baixado por cima: a pasta e de uma copia nossa.
        Object.assign(st, { status: 'pendente', sobrescrever: true });
        pendentes++;
      }
      sujar(rel);
      continue;
    }
    if (st.status === 'feito' && !r.ok) {
      if (st.dlId != null) await descartarDownload(st.dlId);
      st.dlId = null;
      delete st.real;
      delete st.adotado;
      st.tent = 0; // estava "feito": prova nova, credito novo de tentativas
      delete st.definitivo;
      st.sobrescrever = true;
      registrarFalha(
        rel,
        'disco_' + r.tipo,
        r.tipo === 'ausente' ? `nao existe em ${C.RAIZ_LOCAL}/${r.local}` : `no disco ${r.bytes} bytes, esperado ${r.esperado}`,
      );
      divergentes++;
    } else if (st.status !== 'feito' && r.ok && !st.definitivo) {
      // Esta no disco com caminho e tamanho certos (ex.: historico do Chrome apagado).
      Object.assign(st, { status: 'feito', adotado: true, bytes: r.bytes, dlId: null });
      for (const k of ['motivo', 'erro', 'sobrescrever', 'real']) delete st[k];
      sujar(rel);
      recuperados++;
    }
  }
  S.disco = resumoDisco({ cmp, modo, pasta, agora, adotados, pendentes, divergentes, recuperados });
  await chrome.storage.local.set({ disco: S.disco });
  await gravarRelatorio('_verificacao_disco.json', relatorioDisco({ cmp, modo, pasta, agora }));

  if (modo === 'adotar') {
    c.adocao = { em: agora, pasta: pasta || null, adotados, pendentes };
    c.fase = 'teste';
    c.teste = null;
    mensagem(
      `Copia anterior lida: ${adotados} arquivo(s) ja estavam certos no disco e foram aproveitados; ` +
        `${pendentes} para baixar.`,
    );
  } else if (divergentes > 0) {
    c.rodada++;
    c.feitosNaRodada = 0;
    c.fase = 'baixando';
    c.proximaRodadaEm = null;
    c.veredito = '';
    montarFila();
    mensagem(`Disco: ${divergentes} divergencia(s) voltaram para "falhou". Rodada ${c.rodada} baixando por cima.`);
  } else if (recuperados > 0) {
    c.fase = 'conferindo';
    c.proximaRodadaEm = null;
    mensagem(`Disco: ${recuperados} arquivo(s) achados no disco com o tamanho certo. Reconferindo...`);
  } else {
    mensagem(
      cmp.resumo.ok
        ? `Disco conferido: ${cmp.resumo.arquivos.ok}/${cmp.resumo.arquivos.esperado} arquivos no lugar e com o tamanho exato.`
        : `Disco conferido: faltam ${cmp.resumo.arquivos.ausentes + cmp.resumo.arquivos.tamanho} arquivo(s) que ja estavam em falha.`,
    );
  }
  await salvarAgora();
  avancar();
  return { ok: true, resumo: cmp.resumo, adotados, pendentes, divergentes, recuperados };
}

function resumoDisco({ cmp, modo, pasta, agora, adotados, pendentes, divergentes, recuperados }) {
  const difIdx = R.indexarDiff(S.dif);
  const problemas = [];
  for (const a of S.m1.arquivos) {
    const r = cmp.porArquivo.get(a.relPath);
    if (r.ok) continue;
    const cl = R.classificarFalta({ a, st: S.st.get(a.relPath), dif: difIdx });
    problemas.push({ r: a.relPath, t: r.tipo, c: cl.classe, l: r.local, b: r.bytes, e: r.esperado });
  }
  const tab = R.linhasVisuaisDisco(cmp.linhas);
  return {
    em: agora,
    modo,
    pasta: pasta || null,
    rodada: S.ctl.rodada,
    resumo: cmp.resumo,
    acoes: { adotados, pendentes, divergentes, recuperados },
    pastas: tab.contagem,
    problemas: problemas.slice(0, 300),
    extras: cmp.extras.slice(0, 200),
    incompletos: cmp.incompletos.slice(0, 100),
    pastasExtras: cmp.pastasExtras.slice(0, 100),
    linhas: tab.linhas,
  };
}

function relatorioDisco({ cmp, modo, pasta, agora }) {
  const difIdx = R.indexarDiff(S.dif);
  const problemas = [];
  for (const a of S.m1.arquivos) {
    const r = cmp.porArquivo.get(a.relPath);
    if (r.ok) continue;
    const cl = R.classificarFalta({ a, st: S.st.get(a.relPath), dif: difIdx });
    problemas.push({
      relPath: a.relPath,
      local: C.RAIZ_LOCAL + '/' + r.local,
      problema: r.tipo === 'ausente' ? 'nao_existe_no_disco' : 'tamanho_divergente',
      bytesNoDisco: r.bytes != null ? r.bytes : null,
      bytesEsperados: r.esperado,
      classe: cl.classe,
      detalhe: cl.detalhe,
    });
  }
  return {
    geradoEm: agora,
    modo,
    pastaLida: pasta || null,
    limite: LIMITE_DISCO,
    resumo: cmp.resumo,
    problemas,
    arquivosForaDoManifest: cmp.extras,
    downloadsIncompletos: cmp.incompletos,
    pastasForaDoManifest: cmp.pastasExtras,
    pastas: cmp.linhas.map((l) => ({
      relPath: l.relPath,
      local: l.local,
      existe: l.existe,
      arquivos: l.arquivos,
      subpastas: l.subpastas,
      bytes: l.bytes,
      faltando: l.faltando,
      subpastasFaltando: l.subpastasFaltando,
      ok: l.ok,
      soPastaVazia: l.soVazia,
    })),
    observacao:
      'Comparacao feita lendo a pasta CD no disco (File System Access, somente leitura). Arquivos ' +
      'comparados pelo caminho local (ver _renomeados.json) e pelo tamanho exato em bytes. ' +
      'CD/_*.json e .keep ignorados. Pasta sem arquivo so existe se criada a mao.',
  };
}

// ---------------------------------------------------------------- retomada

async function reconciliar() {
  if (!S.m1) return;
  for (const [rel, st] of S.st) if (st.dlId != null) S.porDl.set(st.dlId, rel);
  for (const [rel, st] of S.st) {
    if (st.status !== 'baixando') continue;
    if (st.dlId == null) {
      // Caiu entre "baixando" e o download receber id: procura pelo URL.
      const a = S.idx.get(rel);
      let achados = [];
      try {
        achados = await chrome.downloads.search({
          url: SP.urlDownload(C.WEB, st.urlAtual || a.serverRelativeUrl),
          startedAfter: new Date((st.inicio || 0) - 5000).toISOString(),
        });
      } catch {
        /* nada */
      }
      if (!achados.length) {
        S.emVoo.add(rel);
        devolver(rel, true);
        continue;
      }
      st.dlId = achados[achados.length - 1].id;
      S.porDl.set(st.dlId, rel);
      sujar(rel);
    }
    let it;
    try {
      [it] = await chrome.downloads.search({ id: st.dlId });
    } catch {
      /* nada */
    }
    S.emVoo.add(rel);
    if (!it) {
      st.dlId = null;
      devolver(rel, true);
      continue;
    }
    if (it.state === 'in_progress') {
      if (it.paused && !S.ctl.pausado) chrome.downloads.resume(it.id).catch(() => {});
      continue;
    }
    if (it.state === 'interrupted' && !it.filename) {
      // O navegador fechou antes de decidir o nome do arquivo (ele cancela o download sem
      // nome). Nao e nome recusado pelo sistema: tenta de novo com o mesmo nome.
      await descartarDownload(it.id);
      st.dlId = null;
      devolver(rel, true);
      continue;
    }
    await processar(rel, it);
  }
  if (S.ctl.fase === 'baixando') montarFila();
  await flush();
}

async function vigiar() {
  const agora = Date.now();
  for (const rel of [...S.emVoo]) {
    const st = S.st.get(rel);
    if (!st || st.dlId == null) continue;
    let it;
    try {
      [it] = await chrome.downloads.search({ id: st.dlId });
    } catch {
      continue;
    }
    if (!it) continue;
    if (it.state !== 'in_progress') {
      await processar(rel, it); // evento perdido
      continue;
    }
    if (it.paused) {
      S.progresso.delete(it.id);
      continue;
    }
    const p = S.progresso.get(it.id);
    if (!p || p.bytes !== it.bytesReceived) {
      S.progresso.set(it.id, { bytes: it.bytesReceived, desde: agora });
    } else if (agora - p.desde > C.TRAVADO_MS) {
      S.canceladosPorNos.add(it.id);
      S.progresso.delete(it.id);
      chrome.downloads.cancel(it.id).catch(() => {});
    }
  }
}

// Mantem o service worker vivo durante a rodada (chamada de API zera o timer de ociosidade).
setInterval(() => {
  pronto.then(tick).catch(() => {});
}, 20_000);

async function tick() {
  if (!S.ctl || (!runAtivo() && !S.emVoo.size)) return;
  chrome.runtime.getPlatformInfo().catch(() => {});
  if (!S.portas.size) garantirPorta().catch(() => {});
  await vigiar();
  avancar();
}

chrome.runtime.onStartup.addListener(() => avancar());
chrome.runtime.onInstalled.addListener(() => avancar());

// ---------------------------------------------------------------- comandos do popup

function pausarEmVoo() {
  for (const rel of S.emVoo) {
    const st = S.st.get(rel);
    if (st && st.dlId != null) chrome.downloads.pause(st.dlId).catch(() => {});
  }
}

async function pausar(texto) {
  S.ctl.pausado = true;
  clearTimeout(S.timer);
  pausarEmVoo();
  mensagem(texto || 'Pausado.');
  await salvarAgora();
  ajustarOuvinteNomes();
}

async function cmdIniciar({ adotar = false } = {}) {
  const c = S.ctl;
  if (c.fase === 'bloqueado' && c.bloqueio === 'config') return { erro: c.mensagem };
  if (c.fase === 'ocioso') {
    if (!(await garantirPorta())) {
      return {
        erro: 'Abra (ou recarregue) uma pagina de fanjasadvogados.sharepoint.com, faca login e tente de novo.',
      };
    }
    Object.assign(c, ctlInicial(), {
      fase: 'enumerando',
      iniciadoEm: new Date().toISOString(),
      adotar: Boolean(adotar),
    });
    mensagem('Fase 1: espelhando a arvore original...');
  } else if (c.fase === 'bloqueado') {
    if (!S.m1) c.fase = 'enumerando';
    else {
      for (const rel of (c.teste && c.teste.arquivos) || []) {
        const st = S.st.get(rel);
        if (st && st.status === 'falhou' && st.motivo === 'fora_da_arvore') {
          // Nao foi culpa do arquivo: devolve as tentativas.
          st.status = 'pendente';
          st.tent = 0;
          sujar(rel);
        }
      }
      c.soltasApagadas = (c.soltasApagadas || 0) + (await limparSoltos());
      c.teste = null;
      c.fase = 'teste';
      c.achatadosSeguidos = 0;
    }
    delete c.bloqueio;
    c.pausado = false;
  } else if (c.fase === 'concluido') {
    return { erro: 'Rodada ja concluida. Use Reconferir ou Rerodar falhas.' };
  } else {
    // Ja existe rodada salva: continua dela. Nunca recomeca do zero nem rebaixa o que esta feito.
    c.pausado = false;
  }
  await salvarAgora();
  avancar();
  return { ok: true };
}

/** Estado salvo e de outra pasta (config mudou): descarta o estado. Nao toca no disco. */
async function cmdDescartar() {
  const c = S.ctl;
  if (!(c.fase === 'bloqueado' && c.bloqueio === 'config')) {
    return { erro: 'So e possivel descartar o estado quando ele e de outra pasta.' };
  }
  await chrome.storage.local.clear();
  Object.assign(S, { m1: null, plano: null, rel: null, disco: null, dif: null, fila: [] });
  for (const k of ['idx', 'st', 'porDl', 'progresso']) S[k].clear();
  S.emVoo.clear();
  S.ctl = ctlInicial();
  await salvarAgora();
  return { ok: true };
}

async function cmdRetomar() {
  const c = S.ctl;
  if (!c.pausado) {
    avancar();
    return { ok: true };
  }
  c.pausado = false;
  for (const rel of S.emVoo) {
    const st = S.st.get(rel);
    if (st && st.dlId != null) chrome.downloads.resume(st.dlId).catch(() => {});
  }
  mensagem('Retomando...');
  await salvarAgora();
  garantirPorta().catch(() => {});
  avancar();
  return { ok: true };
}

async function cmdReconferir() {
  const c = S.ctl;
  if (!S.m1 || !['concluido', 'aguardando'].includes(c.fase)) {
    return { erro: 'Reconferir fica disponivel entre rodadas ou depois de concluir.' };
  }
  c.fase = 'conferindo';
  c.pausado = false;
  c.proximaRodadaEm = null;
  await salvarAgora();
  avancar();
  return { ok: true };
}

async function cmdRerodar() {
  const c = S.ctl;
  if (!S.m1 || !['concluido', 'aguardando'].includes(c.fase)) {
    return { erro: 'Rerodar falhas fica disponivel entre rodadas ou depois de concluir.' };
  }
  let n = 0;
  for (const [rel, st] of S.st) {
    if (st.status !== 'falhou') continue;
    st.tent = 0; // novo credito de 5 tentativas; tentTotal guarda o historico
    delete st.definitivo;
    sujar(rel);
    n++;
  }
  if (!n) return { erro: 'Nao ha falhas para rerodar.' };
  c.rodada++;
  c.feitosNaRodada = 0;
  c.fase = 'baixando';
  c.pausado = false;
  c.proximaRodadaEm = null;
  c.veredito = '';
  montarFila();
  mensagem(`Rerodando ${n} falha(s): rodada ${c.rodada}.`);
  await salvarAgora();
  avancar();
  return { ok: true, n };
}

function status() {
  const c = S.ctl;
  let feitos = 0;
  let bytes = 0;
  const falhas = [];
  const difIdx = R.indexarDiff(S.dif);
  for (const a of (S.m1 && S.m1.arquivos) || []) {
    const st = S.st.get(a.relPath);
    if (!st) continue;
    if (st.status === 'feito') {
      feitos++;
      bytes += st.bytes || 0;
    } else if (st.status === 'falhou') {
      const classe = R.classificarFalta({ a, st, dif: difIdx }).classe;
      falhas.push({ relPath: a.relPath, motivo: st.motivo, erro: st.erro, tentativas: st.tent || 0, classe });
    }
  }
  return {
    fase: c.fase,
    bloqueio: c.bloqueio || null,
    pausado: c.pausado,
    mensagem: c.mensagem,
    alvo: C.PASTA_ALVO,
    raizLocal: C.RAIZ_LOCAL,
    pastaLocal: c.raizExibicao ? c.raizExibicao + C.RAIZ_LOCAL : null,
    adotar: Boolean(c.adotar),
    adocao: c.adocao || null,
    iniciadoEm: c.iniciadoEm,
    concluidoEm: c.concluidoEm,
    relEm: S.rel ? S.rel.em : null,
    discoEm: S.disco ? S.disco.em : null,
    veredito: c.veredito,
    rodada: c.rodada,
    feitos,
    total: S.m1 ? S.m1.arquivos.length : 0,
    bytes,
    bytesTotal: S.m1 ? S.m1.totais.bytes : 0,
    emVoo: S.emVoo.size,
    naFila: S.fila.length,
    pausaAte: c.pausaAte,
    aguardandoAba: Boolean(c.aguardandoAba),
    proximaRodadaEm: c.proximaRodadaEm,
    teste: c.teste ? c.teste.status : null,
    keep: c.keep ? c.keep.suportado : null,
    temAba: S.portas.size > 0,
    qtdFalhas: falhas.length,
    falhas: falhas.slice(0, 500),
    maxTentativas: C.MAX_TENTATIVAS,
    simultaneos: C.SIMULTANEOS,
    ouvindoNomes,
  };
}

chrome.runtime.onMessage.addListener((m, remetente, responder) => {
  // So paginas da propria extensao (popup) comandam; content scripts falam pela porta 'sp'.
  if (remetente.id !== chrome.runtime.id || !String(remetente.url || '').startsWith(chrome.runtime.getURL(''))) {
    return false;
  }
  if (!m || !m.tipo) return false;
  (async () => {
    await pronto;
    switch (m.tipo) {
      case 'status':
        return status();
      case 'iniciar':
        return cmdIniciar({ adotar: Boolean(m.adotar) });
      case 'descartar':
        return cmdDescartar();
      case 'relatorio':
        return { rel: S.rel, disco: S.disco };
      case 'disco':
        return aplicarDisco(m);
      case 'pausar':
        await pausar('Pausado pelo usuario.');
        return { ok: true };
      case 'retomar':
        return cmdRetomar();
      case 'reconferir':
        return cmdReconferir();
      case 'rerodar':
        return cmdRerodar();
      default:
        return { erro: 'comando desconhecido' };
    }
  })().then(responder, (e) => responder({ erro: e.message }));
  return true;
});
