// Mirrorpoint: popup e painel (a mesma pagina; ?aba=1 abre como painel em uma aba).
// Toda a logica da rodada fica no service worker. Aqui: mostrar, mandar comandos e, no
// painel, ler a pasta CD no disco (File System Access, SOMENTE LEITURA) quando o usuario pede.
import { RAIZ_LOCAL } from './lib/config.js';
import { varrerPasta } from './lib/disco.js';

const ABA = new URLSearchParams(location.search).has('aba');
document.body.classList.toggle('aba', ABA);
const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat('pt-BR');
const n = (x) => nf.format(x || 0);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function fmtBytes(x) {
  if (!x) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = x;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toLocaleString('pt-BR', { maximumFractionDigits: i && v < 100 ? 1 : 0 }) + ' ' + u[i];
}
function quando(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
const plural = (q, um, varios) => `${n(q)} ${q === 1 ? um : varios}`;
const segundos = (ts) => (ts ? Math.max(0, Math.ceil((ts - Date.now()) / 1000)) : 0);

// ------------------------------------------------------------ icones (SVG proprios, 16x16)

const ICONES = {
  ok: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.25" fill="currentColor"/><path d="M4.75 8.25l2.1 2.1 4.4-4.6" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.25" fill="currentColor"/><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/></svg>',
  alerta: '<svg viewBox="0 0 16 16"><path d="M7.13 1.95a1 1 0 0 1 1.74 0l6.2 10.9A1 1 0 0 1 14.2 14.4H1.8a1 1 0 0 1-.87-1.5z" fill="currentColor"/><path d="M8 5.6v3.6" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.6" r="0.95" fill="#fff"/></svg>',
  pendente: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.6 2.1"/></svg>',
  info: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.25" fill="currentColor"/><path d="M8 7.4v4" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="4.9" r="0.95" fill="#fff"/></svg>',
  pasta: '<svg viewBox="0 0 16 16"><path d="M1.5 3.75c0-.69.56-1.25 1.25-1.25h3.1c.4 0 .77.19 1 .51l.86 1.24h5.54c.69 0 1.25.56 1.25 1.25v6.75c0 .69-.56 1.25-1.25 1.25H2.75c-.69 0-1.25-.56-1.25-1.25z" fill="currentColor"/></svg>',
  baixar: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v8M4.75 6.9 8 10.15l3.25-3.25M2.5 11.5v1.25c0 .41.34.75.75.75h9.5c.41 0 .75-.34.75-.75V11.5"/></svg>',
  disco: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.75"/><path d="M1.75 9.25h12.5" /><circle cx="11.5" cy="11" r="0.6" fill="currentColor" stroke="none"/></svg>',
  externo: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.25 2.75 7.5 8.5M12 9.5v3.25c0 .41-.34.75-.75.75h-8c-.41 0-.75-.34-.75-.75v-8c0-.41.34-.75.75-.75H6.5"/></svg>',
  cadeado: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5.25 7V5.25a2.75 2.75 0 0 1 5.5 0V7"/></svg>',
};
function icone(nome, classe) {
  const s = document.createElement('span');
  s.className = 'ic' + (classe ? ' ' + classe : '');
  s.innerHTML = ICONES[nome] || '';
  return s;
}
for (const e of document.querySelectorAll('[data-ic]')) e.innerHTML = ICONES[e.dataset.ic] || '';
$('abrirAba').innerHTML = ICONES.externo;

function el(tag, props, ...filhos) {
  const e = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) if (v != null) e[k] = v;
  for (const f of filhos) if (f != null) e.append(f);
  return e;
}

// ------------------------------------------------------------ comunicacao

const msg = (tipo, extra) => chrome.runtime.sendMessage({ tipo, ...extra });
let ST = null;
let REL = { rel: null, disco: null, relEm: undefined, discoEm: undefined };

function mostrarErro(texto) {
  $('erroCmd').hidden = !texto;
  $('erroCmdTxt').textContent = texto || '';
}

async function atualizar() {
  let s;
  try {
    s = await msg('status');
  } catch (e) {
    mostrarErro('Sem resposta do service worker: ' + e.message);
    return;
  }
  if (!s || s.erro) return;
  if (s.relEm !== REL.relEm || s.discoEm !== REL.discoEm) {
    const r = await msg('relatorio');
    REL = { rel: r.rel, disco: r.disco, relEm: s.relEm, discoEm: s.discoEm };
    arvoreSuja = true;
  }
  ST = s;
  render(s);
}

async function comando(tipo, extra) {
  mostrarErro('');
  const r = await msg(tipo, extra);
  if (r && r.erro) mostrarErro(r.erro);
  await atualizar();
  return r;
}

function abrirPainel(hash) {
  chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?aba=1' + (hash ? '#' + hash : '')) });
  if (!ABA) window.close();
}

// ------------------------------------------------------------ render

const FASE = {
  ocioso: ['Parado', ''],
  enumerando: ['Lendo a árvore', 'accent'],
  adotando: ['Lendo a cópia anterior', 'accent'],
  teste: ['Teste', 'accent'],
  vazias: ['Pastas vazias', 'accent'],
  baixando: ['Baixando', 'accent'],
  aguardando: ['Entre rodadas', 'accent'],
  conferindo: ['Conferindo', 'accent'],
  snapshot2: ['Relendo a origem', 'accent'],
  concluido: ['Concluído', 'success'],
  bloqueado: ['Bloqueado', 'danger'],
};

const ETAPAS = [
  { nome: 'Árvore', fases: ['enumerando'] },
  { nome: 'Cópia anterior', fases: ['adotando'], so: 'adotar' },
  { nome: 'Teste', fases: ['teste', 'vazias'] },
  { nome: 'Download', fases: ['baixando', 'aguardando'] },
  { nome: 'Conferência', fases: ['conferindo'] },
  { nome: 'Origem', fases: ['snapshot2'] },
];

function render(s) {
  // Cabecalho
  const partes = s.alvo.split('/').filter(Boolean);
  $('rotaOrigem').textContent = partes[partes.length - 1] || s.alvo;
  $('rotaOrigem').title = s.alvo;
  $('rotaDestino').textContent = s.raizLocal;
  $('rotaDestino').title = s.pastaLocal || 'Downloads/' + s.raizLocal;
  let [txt, cor] = FASE[s.fase] || [s.fase, ''];
  if (s.pausado && s.fase !== 'concluido' && s.fase !== 'bloqueado') [txt, cor] = ['Pausado', 'attention'];
  if (s.fase === 'concluido' && REL.rel && REL.rel.arquivos.faltando > 0) cor = 'danger';
  $('fase').className = 'Label' + (cor ? ' ' + cor : '');
  $('faseTxt').textContent = txt;

  // Secoes
  const ocioso = s.fase === 'ocioso';
  $('secInicio').hidden = !ocioso || (ABA && discoUi.ativo && discoUi.modo === 'adotar');
  if (ocioso) {
    $('inicioOrigem').textContent = partes.slice(3).join(' › ') || s.alvo;
    $('inicioOrigem').title = s.alvo;
    $('inicioDestino').textContent = 'Downloads/' + s.raizLocal;
    $('inicioCD').textContent = s.raizLocal;
    $('semAba').hidden = s.temAba;
  }
  $('secBloqueio').hidden = s.fase !== 'bloqueado';
  if (s.fase === 'bloqueado') {
    $('bloqueioTxt').textContent = s.mensagem;
    $('bloqueioAcoes').hidden = s.bloqueio !== 'config';
  }
  $('secAdotando').hidden = s.fase !== 'adotando' || (ABA && discoUi.ativo);
  renderDiscoUi(s);

  const final = s.fase === 'concluido';
  $('secRelatorio').hidden = !final;
  if (final) renderRelatorio(s);

  $('secProgresso').hidden = ocioso || (s.fase === 'bloqueado' && !s.total);
  if (!$('secProgresso').hidden) renderProgresso(s);

  // Comandos (mesmas regras de antes)
  $('acoes').hidden = ocioso;
  const ativo = !['ocioso', 'concluido', 'bloqueado'].includes(s.fase);
  $('iniciar').disabled = !(s.fase === 'bloqueado' && s.bloqueio !== 'config') && !(ativo && s.pausado);
  $('pausar').disabled = !ativo || s.pausado || s.fase === 'adotando';
  $('retomar').disabled = !s.pausado;
  $('reconferir').disabled = !['concluido', 'aguardando'].includes(s.fase);
  $('rerodar').disabled = !['concluido', 'aguardando'].includes(s.fase) || !s.qtdFalhas;
  $('retomar').classList.toggle('sugerido', s.pausado);
  $('rerodar').classList.toggle('sugerido', final && s.qtdFalhas > 0);

  $('secFalhas').hidden = ocioso;
  renderFalhas(s);
}

function renderEtapas(s) {
  const lista = ETAPAS.filter((e) => !e.so || s.adotar);
  let atual = lista.findIndex((e) => e.fases.includes(s.fase));
  if (s.fase === 'concluido') atual = lista.length;
  const bloqueioTeste = s.fase === 'bloqueado' && s.bloqueio === 'teste';
  if (bloqueioTeste) atual = lista.findIndex((e) => e.nome === 'Teste');
  const ol = $('etapas');
  ol.replaceChildren(
    ...lista.map((e, i) => {
      const li = el('li', null, e.nome);
      const marco = el('span', { className: 'marco' });
      if (i < atual) {
        li.className = 'feita';
        marco.innerHTML = ICONES.ok;
      } else if (i === atual) {
        if (bloqueioTeste) {
          li.className = 'erro';
          marco.innerHTML = ICONES.x;
        } else li.className = 'atual' + (s.pausado ? ' parada' : '');
      }
      li.prepend(marco);
      return li;
    }),
  );
}

function renderProgresso(s) {
  renderEtapas(s);
  const total = s.total || 0;
  const andando = s.emVoo || 0;
  const falha = s.qtdFalhas || 0;
  const resto = Math.max(0, total - s.feitos - andando - falha);
  $('numFeitos').textContent = n(s.feitos);
  $('numTotal').textContent = `/ ${n(total)} arquivos`;
  $('pct').textContent = total ? Math.floor((s.feitos / total) * 100) + '%' : '';
  const segs = [
    ['segOk', s.feitos, 'Feitos'],
    ['segAndando', andando, 'Baixando'],
    ['segFalha', falha, 'Falharam'],
    ['segResto', total ? resto : 1, 'Pendentes'],
  ];
  for (const [id, v, nome] of segs) {
    const e = $(id);
    e.hidden = !v;
    e.style.flexGrow = String(v);
    e.style.flexBasis = '0';
    e.title = `${nome}: ${n(v)}${total ? ` (${((v / total) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%)` : ''}`;
  }
  $('barra').setAttribute(
    'aria-label',
    `${n(s.feitos)} feitos, ${n(andando)} baixando, ${n(falha)} falharam, ${n(resto)} pendentes, de ${n(total)} arquivos`,
  );
  $('lgOk').textContent = n(s.feitos);
  $('lgAndando').textContent = n(andando);
  $('lgFalha').textContent = n(falha);
  $('lgResto').textContent = n(resto);
  $('bytes').replaceChildren(fmtBytes(s.bytes), el('small', null, ` de ${fmtBytes(s.bytesTotal)}`));
  $('rodada').textContent = s.rodada || '–';
  let agora = '–';
  if (s.pausado) agora = 'pausado';
  else if (s.pausaAte && segundos(s.pausaAte) > 0) agora = `429: esperando ${segundos(s.pausaAte)} s`;
  else if (s.aguardandoAba) agora = 'esperando aba do SharePoint';
  else if (s.fase === 'baixando') agora = `${n(s.emVoo)} de ${n(s.simultaneos || 3)} em paralelo`;
  else if (s.fase === 'aguardando' && s.proximaRodadaEm) agora = `próxima rodada em ${segundos(s.proximaRodadaEm)} s`;
  else if (s.fase === 'concluido') agora = s.concluidoEm ? 'concluído ' + quando(s.concluidoEm) : 'concluído';
  else if (FASE[s.fase]) agora = FASE[s.fase][0].toLowerCase();
  $('agora').textContent = agora;
  $('mensagem').textContent = s.mensagem || '';
}

function renderFalhas(s) {
  $('qtdFalhas').textContent = n(s.qtdFalhas);
  const ul = $('falhas');
  if (!s.qtdFalhas) {
    ul.replaceChildren(el('li', { className: 'vazio' }, s.total ? 'Nenhuma falha.' : 'Nada por aqui ainda.'));
    return;
  }
  const itens = s.falhas.map((f) => {
    const meta = el('div', { className: 'meta' });
    const rot = f.classe === 'mudou_na_origem' ? ['mudou na origem', 'attention'] : ['faltou baixar', 'danger'];
    meta.append(el('span', { className: 'Label ' + rot[1] }, rot[0]), el('span', null, f.motivo || 'falhou'));
    meta.append(el('span', null, `${f.tentativas}/${s.maxTentativas} tentativas`));
    const corpo = el('div', { style: 'flex:1;min-width:0' }, el('div', { className: 'caminho' }, f.relPath), meta);
    if (f.erro) corpo.append(el('div', { className: 'erro' }, f.erro));
    return el('li', null, icone(f.classe === 'mudou_na_origem' ? 'alerta' : 'x', f.classe === 'mudou_na_origem' ? 'ic-aviso' : ''), corpo);
  });
  if (s.qtdFalhas > s.falhas.length) {
    itens.push(el('li', { className: 'mais' }, `… e mais ${n(s.qtdFalhas - s.falhas.length)} (ver ${s.raizLocal}/_falhas.json)`));
  }
  ul.replaceChildren(...itens);
}

// ------------------------------------------------------------ relatorio final

/** Disco lido depois da ultima conferencia? */
function discoAtual() {
  const d = REL.disco;
  if (!d || d.modo !== 'verificar' || !REL.rel) return null;
  return d.em >= REL.rel.em ? d : null;
}

function renderRelatorio(s) {
  const r = REL.rel;
  const res = $('resultado');
  if (!r) {
    res.className = 'resultado neutro';
    $('resultadoIc').innerHTML = ICONES.info;
    $('resultadoTitulo').textContent = 'Concluído';
    $('resultadoSub').textContent = 'Esta rodada terminou numa versão anterior. Clique Reconferir para montar o relatório detalhado.';
    $('resultadoVeredito').textContent = s.veredito || '';
    $('checklist').replaceChildren();
    $('arvore').replaceChildren();
    $('pastasQtd').textContent = '0';
    return;
  }
  const d = discoAtual();
  const A = r.arquivos;
  const completo = A.faltando === 0;
  const discoOk = d && d.resumo.ok;
  res.className = 'resultado ' + (completo ? 'ok' : 'falta');
  $('resultadoIc').innerHTML = completo ? ICONES.ok : ICONES.x;
  $('resultadoTitulo').textContent = completo
    ? discoOk
      ? 'Cópia completa, conferida no disco'
      : 'Cópia completa'
    : `Faltando ${plural(A.faltando, 'arquivo', 'arquivos')}`;
  $('resultadoSub').textContent = completo
    ? `${n(A.conferidos)} de ${n(A.esperado)} arquivos · ${fmtBytes(r.bytes.obtido)} · ${plural(r.pastas.total, 'pasta', 'pastas')}` +
      (discoOk ? '' : '. Para a prova final, verifique no disco.')
    : `Faltou baixar: ${n(A.faltouBaixar)} · Mudou na origem: ${n(A.mudouNaOrigem)}`;
  $('resultadoVeredito').textContent = r.veredito;
  $('relEm').textContent = quando(r.em);
  renderChecklist(s, r, d);
  if (arvoreSuja) renderArvore(r, d);
}

function linhaCheck(estado, nome, det, extra) {
  const ic = { ok: ['ok', 'ic-ok'], falta: ['x', 'ic-falta'], aviso: ['alerta', 'ic-aviso'], pendente: ['pendente', 'ic-pendente'], info: ['info', 'ic-info'] }[estado];
  const txt = el('div', { className: 'txt' }, el('div', { className: 'nome' }, nome), el('div', { className: 'det' }, det));
  if (extra) txt.append(extra);
  return el('li', null, icone(ic[0], ic[1]), txt);
}

let chaveChecklist = '';
function renderChecklist(s, r, d) {
  // So refaz quando os dados mudam (refazer a cada segundo engoliria cliques nos botoes).
  const chave = [r.em, d && d.em, REL.disco && REL.disco.em, s.raizLocal, ABA].join('|');
  if (chave === chaveChecklist) return;
  chaveChecklist = chave;
  const A = r.arquivos;
  const itens = [];
  // 1. Arquivos
  itens.push(
    A.faltando === 0
      ? linhaCheck('ok', 'Arquivos', `${n(A.conferidos)} de ${n(A.esperado)} no caminho certo e com o tamanho exato em bytes` +
          (A.viaDisco ? ` (${n(A.viaDisco)} aproveitados da cópia anterior)` : ''))
      : linhaCheck('falta', 'Arquivos', `${n(A.conferidos)} de ${n(A.esperado)} conferidos. Faltam ${n(A.faltando)}: ` +
          `${n(A.faltouBaixar)} faltou baixar, ${n(A.mudouNaOrigem)} mudou na origem`),
  );
  // 2. Bytes
  const B = r.bytes;
  if (B.obtido === B.esperado) itens.push(linhaCheck('ok', 'Bytes', `${fmtBytes(B.obtido)} obtidos = ${fmtBytes(B.esperado)} esperados (${n(B.obtido)} bytes)`));
  else if (A.faltando === 0) {
    itens.push(linhaCheck('aviso', 'Bytes', `${n(B.obtido)} obtidos x ${n(B.esperado)} da árvore original: ${plural(A.versaoNova, 'arquivo veio', 'arquivos vieram')} na versão mais nova`));
  } else itens.push(linhaCheck('falta', 'Bytes', `${fmtBytes(B.obtido)} de ${fmtBytes(B.esperado)}: faltam ${fmtBytes(B.esperado - B.obtido)}`));
  // 3. Pastas
  const P = d ? { total: r.pastas.total, ...d.pastas } : r.pastas;
  if (P.falta) itens.push(linhaCheck('falta', 'Pastas', `${n(P.ok)} de ${n(P.total)} batem. ${plural(P.falta, 'pasta', 'pastas')} com arquivo, subpasta ou bytes faltando`));
  else if (P.vazia || P.origem) {
    const partes = [];
    if (P.vazia) partes.push(`${n(P.vazia)} só por pasta vazia que o Chrome não cria`);
    if (P.origem) partes.push(`${n(P.origem)} por arquivo que mudou na origem`);
    itens.push(linhaCheck('aviso', 'Pastas', `${n(P.ok)} de ${n(P.total)} batem em arquivos, subpastas e bytes; ${partes.join('; ')}`));
  } else itens.push(linhaCheck('ok', 'Pastas', `${n(P.total)} de ${n(P.total)}: arquivos, subpastas e bytes batem em cada pasta`));
  // 4. Origem
  if (r.snapshot2 === false) itens.push(linhaCheck('aviso', 'Origem', 'O snapshot 2 não rodou: não dá para dizer se a origem mudou durante a cópia'));
  else if (r.mudancas) {
    const m = r.mudancas;
    const partes = [];
    if (m.adicionados) partes.push(`+${n(m.adicionados)} adicionado(s)`);
    if (m.removidos) partes.push(`${n(m.removidos)} removido(s)`);
    if (m.renomeados) partes.push(`${n(m.renomeados)} renomeado(s)/movido(s)`);
    if (m.modificados) partes.push(`${n(m.modificados)} modificado(s)`);
    itens.push(
      partes.length
        ? linhaCheck('aviso', 'Origem', `Mudou durante a cópia: ${partes.join(', ')}. Detalhes em _mudancas.json`)
        : linhaCheck('ok', 'Origem', 'Não mudou durante a cópia (árvore relida no fim e comparada por UniqueId)'),
    );
  }
  // 5. Sobras
  const extras = d ? d.resumo.extras + d.resumo.incompletos : r.extras;
  itens.push(
    extras
      ? linhaCheck('aviso', 'Sobras', `${plural(extras, 'arquivo', 'arquivos')} em ${s.raizLocal} fora da árvore original` +
          (d && d.resumo.incompletos ? ` (${n(d.resumo.incompletos)} .crdownload)` : ''))
      : linhaCheck('ok', 'Sobras', `Nenhum arquivo em ${s.raizLocal} fora da árvore original`),
  );
  // 6. Pastas vazias
  const V = r.vazias || {};
  if (V.vazias) {
    const faltam = d ? d.resumo.pastas.vaziasFaltando : V.criarManualmente;
    if (!faltam) itens.push(linhaCheck('ok', 'Pastas vazias', `${plural(V.vazias, 'pasta sem arquivo', 'pastas sem arquivo')}, todas existem`));
    else {
      let extra = null;
      if (V.comando) {
        const b = el('button', { className: 'btn', type: 'button' }, 'Copiar comando PowerShell');
        b.addEventListener('click', async () => {
          await navigator.clipboard.writeText(V.comando);
          b.textContent = 'Copiado';
        });
        extra = el('div', { className: 'extra' }, b);
      }
      itens.push(linhaCheck('aviso', 'Pastas vazias', `${plural(faltam, 'pasta sem arquivo precisa', 'pastas sem arquivo precisam')} ser criada(s) à mão: o Chrome não cria pasta vazia. Lista em _pastas_vazias.json`, extra));
    }
  }
  // 7. Arquivos de 0 byte
  if (A.zero) itens.push(linhaCheck('info', 'Arquivos de 0 byte', `${plural(A.zero, 'arquivo vazio', 'arquivos vazios')} na origem: tamanho 0 batendo com 0 não prova conteúdo`));
  // 8. Disco
  const botaoDisco = (rotulo) => {
    const b = el('button', { className: 'btn primario', type: 'button' }, icone('disco'), rotulo);
    b.addEventListener('click', () => (ABA ? focarDisco('verificar') : abrirPainel('verificar')));
    return el('div', { className: 'extra' }, b);
  };
  const dq = REL.disco && REL.disco.modo === 'verificar' ? REL.disco : null;
  if (d) {
    const R = d.resumo;
    if (R.ok) {
      itens.push(linhaCheck('ok', 'Disco', `Lido em ${quando(d.em)}: ${n(R.arquivos.ok)} de ${n(R.arquivos.esperado)} arquivos e ` +
        `${n(R.pastas.existem)} de ${n(R.pastas.esperado)} pastas conferidos na pasta ${s.raizLocal} de verdade`));
    } else {
      itens.push(linhaCheck('falta', 'Disco', `Lido em ${quando(d.em)}: ${n(R.arquivos.ausentes)} ausente(s), ${n(R.arquivos.tamanho)} com tamanho diferente` +
        (d.acoes && d.acoes.divergentes ? `; ${n(d.acoes.divergentes)} voltaram para a fila` : ''), botaoDisco('Verificar de novo')));
    }
  } else if (dq) {
    itens.push(linhaCheck('pendente', 'Disco', `Lido em ${quando(dq.em)}, antes da última conferência. Leia de novo para a prova final`, botaoDisco('Verificar de novo')));
  } else {
    itens.push(linhaCheck('pendente', 'Disco', `Ainda não lido. A prova final lê a pasta ${s.raizLocal} no disco (só leitura) e confere cada arquivo e pasta`, botaoDisco('Verificar no disco')));
  }
  $('checklist').replaceChildren(...itens);
}

// Arvore de pastas
let filtro = null; // 'problema' | 'todas'
let arvoreSuja = true;
$('filtroProblema').addEventListener('click', () => mudarFiltro('problema'));
$('filtroTodas').addEventListener('click', () => mudarFiltro('todas'));
function mudarFiltro(f) {
  filtro = f;
  arvoreSuja = true;
  if (ST && ST.fase === 'concluido') renderRelatorio(ST);
}

function renderArvore(r, d) {
  arvoreSuja = false;
  const linhas = (d ? d.linhas : r.linhas).slice().sort((x, y) => (x.r < y.r ? -1 : x.r > y.r ? 1 : 0));
  const comProblema = linhas.filter((l) => l.e !== 'ok');
  if (filtro == null) filtro = comProblema.length ? 'problema' : 'todas';
  $('filtroProblema').setAttribute('aria-pressed', String(filtro === 'problema'));
  $('filtroTodas').setAttribute('aria-pressed', String(filtro === 'todas'));
  $('pastasQtd').textContent = n(linhas.length);
  const mostrar = filtro === 'problema' ? comProblema : linhas;
  const ul = $('arvore');
  if (!mostrar.length) {
    ul.replaceChildren(el('li', { className: 'vazio-lista' }, 'Nenhuma pasta com diferença.'));
    return;
  }
  const frag = document.createDocumentFragment();
  const LIM = ABA ? 5000 : 800;
  for (const l of mostrar.slice(0, LIM)) {
    const prof = l.r ? l.r.split('/').length : 0;
    const nome = l.r ? l.r.split('/').pop() : '(pasta alvo)';
    const ic = { ok: ['ok', 'ic-ok'], vazia: ['alerta', 'ic-aviso'], origem: ['alerta', 'ic-aviso'], falta: ['x', 'ic-falta'] }[l.e];
    const cont = el('span', { className: 'cont' });
    const parte = (rot, par, cls) => {
      const s = el('span', null, `${n(par[1])}/${n(par[0])} ${rot}`);
      if (par[0] !== par[1]) s.className = cls;
      return s;
    };
    const ruim = l.e === 'falta' ? 'ruim' : 'aten';
    cont.append(parte('arq', l.a, ruim));
    if (l.p[0] || l.p[1]) cont.append(' · ', parte('pastas', l.p, ruim));
    const b = el('span', null, ' · ' + fmtBytes(l.b[1]));
    if (l.b[0] !== l.b[1]) b.className = ruim;
    cont.append(b);
    const titulo = [l.r || '(pasta alvo)'];
    if (l.l) titulo.push('local: ' + l.l);
    if (l.x === 0) titulo.push('a pasta não existe no disco');
    if (l.f) titulo.push('faltando: ' + l.f.join(', '));
    const li = el('li', { title: titulo.join('\n') }, icone(ic[0], ic[1]), el('span', { className: 'nome' }, nome), cont);
    li.style.paddingLeft = 12 + Math.min(prof, 12) * 14 + 'px';
    frag.append(li);
  }
  if (mostrar.length > LIM) frag.append(el('li', { className: 'vazio-lista' }, `… e mais ${n(mostrar.length - LIM)}. Abra o painel ou veja _conferencia.json`));
  ul.replaceChildren(frag);
}

// ------------------------------------------------------------ disco (so no painel)

const discoUi = { ativo: false, modo: null, estado: 'parado', texto: '', erro: '', salva: null };
const hashInicial = location.hash.replace('#', '');

function focarDisco(modo) {
  discoUi.ativo = true;
  discoUi.modo = modo;
  discoUi.estado = 'parado';
  discoUi.erro = '';
  carregarSalva().then(() => ST && render(ST));
  $('secDisco').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderDiscoUi(s) {
  if (!ABA) {
    $('secDisco').hidden = true;
    return;
  }
  if (s.fase === 'adotando' && discoUi.modo !== 'adotar') {
    discoUi.ativo = true;
    discoUi.modo = 'adotar';
  }
  if (s.fase === 'ocioso' && discoUi.modo === 'adotar' && discoUi.estado === 'parado') discoUi.ativo = true;
  $('secDisco').hidden = !discoUi.ativo;
  if (!discoUi.ativo) return;
  const adotar = discoUi.modo === 'adotar';
  $('discoTitulo').textContent = adotar ? 'Continuar uma cópia existente' : 'Verificar no disco';
  $('discoDescricao').textContent = adotar
    ? `Escolha a pasta ${s.raizLocal} da tentativa anterior. A extensão só lê nomes e tamanhos (nunca escreve no disco).`
    : `Escolha a pasta ${s.raizLocal}. A extensão lê nomes e tamanhos de tudo que está lá (só leitura) e confere contra a árvore original, arquivo por arquivo e pasta por pasta.`;
  const passos = $('discoPassos');
  passos.hidden = !adotar;
  if (adotar) {
    passos.replaceChildren(
      el('li', null, `Escolher a pasta ${s.raizLocal}`),
      el('li', null, 'Ler a árvore original no SharePoint (deixe uma aba do SharePoint aberta)'),
      el('li', null, 'Comparar e aproveitar o que já está certo; baixar só o que falta'),
    );
  }
  const ocupado = ['escolhendo', 'esperandoArvore', 'lendo', 'enviando'].includes(discoUi.estado);
  $('discoBotoes').hidden = ocupado || discoUi.estado === 'feito';
  const salva = discoUi.salva;
  $('discoUsarSalva').hidden = !salva;
  if (salva) $('discoUsarSalva').textContent = `Usar a pasta "${salva.name}"`;
  $('discoEscolher').textContent = salva ? 'Escolher outra…' : `Escolher a pasta ${s.raizLocal}…`;
  $('discoEscolher').className = 'btn grande' + (salva ? '' : ' primario');
  $('discoProgresso').hidden = !ocupado && discoUi.estado !== 'feito';
  $('discoProgresso').querySelector('.giro').hidden = !ocupado;
  let t = discoUi.texto;
  if (discoUi.estado === 'esperandoArvore') t = 'Lendo a árvore original no SharePoint… ' + (s.mensagem || '');
  $('discoProgressoTxt').textContent = t;
  $('discoErro').hidden = !discoUi.erro;
  $('discoErroTxt').textContent = discoUi.erro;
}

// Guarda o handle da pasta (IndexedDB da extensao) para nao pedir de novo.
function abrirBanco() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('mirrorpoint', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('pastas');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function guardarPasta(h) {
  try {
    const db = await abrirBanco();
    await new Promise((res, rej) => {
      const t = db.transaction('pastas', 'readwrite');
      t.objectStore('pastas').put(h, 'cd');
      t.oncomplete = res;
      t.onerror = () => rej(t.error);
    });
    discoUi.salva = h;
  } catch {
    /* sem persistencia: pede de novo na proxima vez */
  }
}
async function carregarSalva() {
  try {
    const db = await abrirBanco();
    discoUi.salva = await new Promise((res) => {
      const r = db.transaction('pastas').objectStore('pastas').get('cd');
      r.onsuccess = () => res(r.result || null);
      r.onerror = () => res(null);
    });
  } catch {
    discoUi.salva = null;
  }
}

async function permitirLeitura(h) {
  const o = { mode: 'read' };
  if (!h.queryPermission) return true;
  if ((await h.queryPermission(o)) === 'granted') return true;
  return (await h.requestPermission(o)) === 'granted';
}

async function existe(dir, nome, tipo) {
  try {
    if (tipo === 'file') await dir.getFileHandle(nome);
    else await dir.getDirectoryHandle(nome);
    return true;
  } catch {
    return false;
  }
}

/** Aceita a propria CD ou a pasta que a contem (ex.: Downloads). */
async function resolverCD(h) {
  if (await existe(h, '_manifest.json', 'file')) return h;
  if (await existe(h, RAIZ_LOCAL, 'dir')) {
    const cd = await h.getDirectoryHandle(RAIZ_LOCAL);
    if (await existe(cd, '_manifest.json', 'file')) return cd;
  }
  if (h.name.toLowerCase() === RAIZ_LOCAL.toLowerCase()) return h;
  const ok = confirm(`A pasta "${h.name}" não parece ser a ${RAIZ_LOCAL} (não tem _manifest.json). Usar assim mesmo?`);
  if (!ok) throw new DOMException('cancelado', 'AbortError');
  return h;
}

async function escolherPasta() {
  if (!window.showDirectoryPicker) throw new Error('Este Chrome não permite ler pastas do disco (File System Access).');
  const h = await window.showDirectoryPicker({ id: 'mirrorpoint-cd', mode: 'read', startIn: 'downloads' });
  return resolverCD(h);
}

async function lerEEnviar(h, modo) {
  discoUi.estado = 'lendo';
  discoUi.texto = 'Lendo a pasta…';
  if (ST) render(ST);
  const v = await varrerPasta(h, {
    aoProgredir: (p) => {
      discoUi.texto = `Lendo a pasta ${h.name}: ${n(p.arquivos)} arquivos, ${n(p.pastas)} pastas…`;
      if (ST) renderDiscoUi(ST);
    },
  });
  discoUi.estado = 'enviando';
  discoUi.texto = `Comparando ${n(v.arquivos.length)} arquivos com a árvore original…`;
  if (ST) render(ST);
  const r = await msg('disco', { modo, varredura: v, pasta: h.name });
  if (r && r.erro) throw new Error(r.erro);
  discoUi.estado = 'feito';
  discoUi.texto =
    modo === 'adotar'
      ? `Pronto: ${n(r.adotados)} arquivo(s) aproveitados, ${n(r.pendentes)} para baixar. A rodada continua sozinha.`
      : r.divergentes
        ? `${n(r.divergentes)} divergência(s) no disco voltaram para a fila e serão baixadas de novo.`
        : 'Pronto. Resultado na conferência acima.';
  return r;
}

async function esperarFase(alvo, ms = 6 * 3600_000) {
  const ini = Date.now();
  while (Date.now() - ini < ms) {
    const s = await msg('status');
    ST = s;
    render(s);
    if (s.fase === alvo) return s;
    if (s.fase !== 'enumerando' || s.pausado) throw new Error(s.mensagem || `A rodada saiu da Fase 1 (${s.fase}).`);
    await dormir(700);
  }
  throw new Error('A Fase 1 demorou demais.');
}

/** Continuar uma copia anterior: Fase 1 no SharePoint e, em seguida, leitura da pasta CD. */
async function continuarCopia(h) {
  await guardarPasta(h);
  if (!ST || ST.fase === 'ocioso') {
    const r = await msg('iniciar', { adotar: true });
    if (r && r.erro) throw new Error(r.erro);
  }
  discoUi.estado = 'esperandoArvore';
  await esperarFase('adotando');
  return lerEEnviar(h, 'adotar');
}

async function verificarDisco(h) {
  await guardarPasta(h);
  return lerEEnviar(h, 'verificar');
}

async function executar(fn) {
  discoUi.erro = '';
  try {
    await fn();
  } catch (e) {
    discoUi.estado = 'parado';
    if (e && e.name === 'AbortError') discoUi.erro = '';
    else discoUi.erro = (e && e.message) || String(e);
  }
  await atualizar();
}

async function acaoDisco(usarSalva) {
  await executar(async () => {
    discoUi.estado = 'escolhendo';
    let h;
    if (usarSalva && discoUi.salva) {
      h = discoUi.salva;
      if (!(await permitirLeitura(h))) throw new Error('Sem permissão para ler a pasta. Escolha-a de novo.');
    } else h = await escolherPasta();
    if (discoUi.modo === 'adotar') await continuarCopia(h);
    else await verificarDisco(h);
  });
}

$('discoEscolher').addEventListener('click', () => acaoDisco(false));
$('discoUsarSalva').addEventListener('click', () => acaoDisco(true));

// Ganchos para o teste ponta a ponta (recebem um diretorio pronto, sem o seletor do sistema).
window.mirrorpoint = {
  continuarCopia: (h) => executar(() => ((discoUi.ativo = true), (discoUi.modo = 'adotar'), continuarCopia(h))),
  verificarDisco: (h) => executar(() => ((discoUi.ativo = true), (discoUi.modo = 'verificar'), verificarDisco(h))),
  estado: () => ({ ...discoUi, salva: Boolean(discoUi.salva) }),
};

// ------------------------------------------------------------ comandos

$('escolhaZero').addEventListener('click', () => comando('iniciar'));
$('escolhaContinuar').addEventListener('click', () => (ABA ? focarDisco('adotar') : abrirPainel('continuar')));
$('irAdotar').addEventListener('click', () => (ABA ? focarDisco('adotar') : abrirPainel('continuar')));
$('abrirAba').addEventListener('click', () => abrirPainel(''));
$('descartar').addEventListener('click', async () => {
  if (confirm('Descartar o estado salvo da pasta anterior? Os arquivos já baixados no disco não são tocados.')) {
    await comando('descartar');
  }
});
for (const id of ['iniciar', 'pausar', 'retomar', 'reconferir', 'rerodar']) {
  $(id).addEventListener('click', () => comando(id));
}

if (ABA && (hashInicial === 'verificar' || hashInicial === 'continuar')) {
  discoUi.ativo = true;
  discoUi.modo = hashInicial === 'continuar' ? 'adotar' : 'verificar';
}
if (ABA) carregarSalva().then(() => ST && render(ST));

atualizar();
setInterval(atualizar, 1000);
window.__ultimoStatus = () => ST;
