// Popup: botoes e contadores. Toda a logica fica no service worker.
const $ = (id) => document.getElementById(id);

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return (i ? v.toFixed(v >= 100 ? 0 : 1) : v) + ' ' + u[i];
}

const FASES = {
  ocioso: 'Parado. Abra uma pagina do SharePoint e clique Iniciar.',
  enumerando: 'Fase 1: espelhando a arvore',
  teste: 'Teste obrigatorio (3 arquivos, 2 niveis de subpasta)',
  vazias: 'Pastas vazias',
  baixando: 'Baixando',
  aguardando: 'Aguardando a proxima rodada',
  conferindo: 'Fase 4: conferindo',
  snapshot2: 'Snapshot 2 (deriva da origem)',
  concluido: 'Concluido',
  bloqueado: 'Bloqueado',
};

function segundos(ts) {
  return ts ? Math.max(0, Math.ceil((ts - Date.now()) / 1000)) : 0;
}

let ultimo = null;

function render(s) {
  ultimo = s;
  const ver = $('veredito');
  ver.hidden = !s.veredito;
  ver.textContent = s.veredito || '';
  ver.classList.toggle('faltando', /^FALTANDO/.test(s.veredito || ''));

  let linha = (s.pausado ? 'PAUSADO. ' : '') + (FASES[s.fase] || s.fase);
  if (s.fase === 'aguardando' && s.proximaRodadaEm) linha += ` (${segundos(s.proximaRodadaEm)} s)`;
  if (s.pausaAte && segundos(s.pausaAte) > 0) linha += ` | 429: esperando ${segundos(s.pausaAte)} s`;
  if (s.fase === 'baixando') linha += ` | em andamento ${s.emVoo}, na fila ${s.naFila}`;
  $('status').textContent = linha + (s.mensagem ? ' - ' + s.mensagem : '');

  $('contador').textContent = `${s.feitos} / ${s.total}`;
  $('bytes').textContent = `${fmtBytes(s.bytes)} de ${fmtBytes(s.bytesTotal)}`;
  $('rodada').textContent = s.rodada || '-';

  const ativo = !['ocioso', 'concluido', 'bloqueado'].includes(s.fase);
  $('iniciar').disabled = !(s.fase === 'ocioso' || s.fase === 'bloqueado' || (ativo && s.pausado));
  $('pausar').disabled = !ativo || s.pausado;
  $('retomar').disabled = !s.pausado;
  $('reconferir').disabled = !['concluido', 'aguardando'].includes(s.fase);
  $('rerodar').disabled = !['concluido', 'aguardando'].includes(s.fase) || !s.qtdFalhas;

  $('qtdFalhas').textContent = `(${s.qtdFalhas})`;
  const ol = $('falhas');
  ol.replaceChildren(
    ...s.falhas.map((f) => {
      const li = document.createElement('li');
      li.append(f.relPath + ' ');
      const m = document.createElement('span');
      m.className = 'motivo';
      m.textContent = `[${f.motivo || 'falhou'}; ${f.tentativas}/${s.maxTentativas}]`;
      li.append(m);
      if (f.erro) {
        const e = document.createElement('div');
        e.className = 'erro';
        e.textContent = f.erro;
        li.append(e);
      }
      return li;
    }),
  );
  if (s.qtdFalhas > s.falhas.length) {
    const li = document.createElement('li');
    li.textContent = `... e mais ${s.qtdFalhas - s.falhas.length} (ver CD/_falhas.json)`;
    ol.append(li);
  }
}

async function atualizar() {
  try {
    const s = await chrome.runtime.sendMessage({ tipo: 'status' });
    if (s && !s.erro) render(s);
  } catch (e) {
    $('status').textContent = 'Sem resposta do service worker: ' + e.message;
  }
}

async function comando(tipo) {
  const r = await chrome.runtime.sendMessage({ tipo });
  if (r && r.erro) $('status').textContent = r.erro;
  else await atualizar();
}

for (const id of ['iniciar', 'pausar', 'retomar', 'reconferir', 'rerodar']) {
  $(id).addEventListener('click', () => comando(id));
}

atualizar();
setInterval(atualizar, 1000);
window.__ultimoStatus = () => ultimo;
