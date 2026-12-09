// Conteudo dos relatorios gravados em CD/_*.json e o veredito do popup.
import { dirname, chaveId, profundidade } from './util.js';

export const LIMITE_CONFERENCIA =
  'A extensao prova existencia, caminho e tamanho em bytes (via chrome.downloads). Nao le o conteudo ' +
  'do disco e o REST classico nao expoe hash de conteudo (ETag e de versao). Integridade real (sha256) ' +
  'fica para o passo seguinte, fora da extensao, sobre a pasta CD contra o _manifest.json.';

/** CD/_renomeados.json: toda diferenca entre nome original e nome local. */
export function relatorioRenomeados({ m1, estados, plano, realRel, geradoEm }) {
  const planejados = new Map((plano.renomeados || []).map((r) => [r.tipo + ':' + r.original, r]));
  const mapa = {};
  const pastas = {};
  const detalhes = [];
  for (const r of plano.renomeados || []) {
    if (r.tipo !== 'pasta') continue;
    pastas[r.original] = r.local;
    detalhes.push({ tipo: 'pasta', original: r.original, local: r.local, motivos: r.motivos });
  }
  for (const a of m1.arquivos) {
    const st = estados.get(a.relPath) || {};
    const planejado = st.local || a.relPath;
    const real = st.status === 'feito' || st.real ? realRel(st) : null;
    const local = real || planejado;
    if (local === a.relPath) continue;
    const motivos = [...((planejados.get('arquivo:' + a.relPath) || {}).motivos || [])];
    for (const m of st.motivosNome || []) if (!motivos.includes(m)) motivos.push(m);
    if (real && real !== planejado) motivos.push('ajustado_pelo_chrome');
    if (!motivos.length) motivos.push('pasta_renomeada');
    mapa[a.relPath] = local;
    detalhes.push({
      tipo: 'arquivo',
      original: a.relPath,
      local,
      planejado: planejado !== local ? planejado : undefined,
      uniqueId: a.uniqueId,
      motivos,
      confirmadoNoDisco: Boolean(real),
    });
  }
  return {
    geradoEm,
    observacao:
      'Caminhos relativos a pasta CD. "local" e o caminho real gravado pelo Chrome quando o arquivo ja ' +
      'foi baixado (DownloadItem.filename), senao o planejado. Arquivos fora deste mapa tem o mesmo ' +
      'caminho do original.',
    totais: { arquivos: Object.keys(mapa).length, pastas: Object.keys(pastas).length },
    mapa,
    pastas,
    detalhes,
  };
}

/** Pastas cuja subarvore nao tem nenhum arquivo (nao surgem como efeito colateral de download). */
export function subarvoreComArquivo(m1) {
  const tem = new Map();
  const ordem = [...m1.pastas].sort((x, y) => profundidade(y.relPath) - profundidade(x.relPath));
  for (const p of ordem) {
    const t = p.qtdArquivos > 0 || tem.get(p.relPath) === true;
    if (t) {
      tem.set(p.relPath, true);
      if (p.relPath !== '') tem.set(dirname(p.relPath), true);
    }
  }
  return tem;
}

function aspasPs(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/** CD/_pastas_vazias.json */
export function relatorioPastasVazias({ m1, pastaLocal, keep, raizLocal, raizExibicao, geradoEm }) {
  const tem = subarvoreComArquivo(m1);
  const keepOk = new Set((keep && keep.feitos) || []);
  const viaKeep = new Map();
  const ordem = [...m1.pastas].sort((x, y) => profundidade(y.relPath) - profundidade(x.relPath));
  for (const p of ordem) {
    if (keepOk.has(p.relPath) || viaKeep.get(p.relPath)) {
      viaKeep.set(p.relPath, true);
      if (p.relPath !== '') viaKeep.set(dirname(p.relPath), true);
    }
  }
  const pastas = [];
  const criar = [];
  for (const p of m1.pastas) {
    if (!p.vazia) continue;
    const local = raizLocal + (pastaLocal(p.relPath) ? '/' + pastaLocal(p.relPath) : '');
    let situacao;
    if (tem.get(p.relPath)) situacao = 'criada_pelo_conteudo_das_subpastas';
    else if (keepOk.has(p.relPath)) situacao = 'placeholder_keep';
    else if (viaKeep.get(p.relPath)) situacao = 'criada_pelos_placeholders_das_subpastas';
    else situacao = 'criar_manualmente';
    pastas.push({ relPath: p.relPath, local, qtdSubpastas: p.qtdSubpastas, situacao });
    if (situacao === 'criar_manualmente' && p.qtdSubpastas === 0) criar.push(local);
  }
  const win = (s) => s.replace(/\//g, '\\');
  const base = raizExibicao ? win(raizExibicao.replace(/\/$/, '')) : null;
  return {
    geradoEm,
    placeholderKeep: {
      funciona: keep ? keep.suportado : null,
      teste: keep ? keep.teste || null : null,
      observacao:
        'chrome.downloads so cria diretorio ao baixar arquivo dentro dele. Testa-se um ".keep" via ' +
        'data:text/plain;base64, numa pasta vazia; se o Chrome recusar, as pastas ficam listadas aqui ' +
        'para criacao manual.',
    },
    totais: { vazias: pastas.length, criarManualmente: criar.length },
    pastas,
    criarManualmente: criar,
    comandoPowerShell: criar.length
      ? (base ? `Set-Location -LiteralPath ${aspasPs(base)}; ` : 'Set-Location "$env:USERPROFILE\\Downloads"; ') +
        `@(${criar.map((c) => aspasPs(win(c))).join(', ')}) | ForEach-Object { New-Item -ItemType Directory -Force -Path $_ | Out-Null }`
      : null,
  };
}

/**
 * Separa "faltou baixar" de "mudou na origem" para um arquivo que nao foi conferido.
 * dif: diff snapshot 1 x 2 (pode ser null se o snapshot 2 nao rodou).
 */
export function classificarFalta({ a, st, dif }) {
  const k = chaveId(a.uniqueId);
  if (dif) {
    if (dif._removidos.has(k)) return { classe: 'mudou_na_origem', detalhe: 'removido_na_origem' };
    if (dif._renomeados.has(k)) return { classe: 'mudou_na_origem', detalhe: 'renomeado_ou_movido_na_origem' };
    if (dif._modificados.has(k)) return { classe: 'mudou_na_origem', detalhe: 'modificado_na_origem' };
  }
  if (st && st.motivo === 'removido_na_origem') return { classe: 'mudou_na_origem', detalhe: 'removido_na_origem' };
  return { classe: 'faltou_baixar', detalhe: (st && st.motivo) || 'nao_baixado' };
}

export function indexarDiff(dif) {
  if (!dif) return null;
  return {
    ...dif,
    _removidos: new Set(dif.removidos.map((x) => chaveId(x.uniqueId))),
    _renomeados: new Set(dif.renomeados.map((x) => chaveId(x.uniqueId))),
    _modificados: new Set(dif.modificados.map((x) => chaveId(x.uniqueId))),
  };
}

/** Uma linha: COMPLETO ou FALTANDO n, separando faltou baixar de mudou na origem. */
export function veredito({ total, conferidos, faltando, dif, versaoNova = 0, snapshot2 = true }) {
  const fb = faltando.filter((f) => f.classe === 'faltou_baixar').length;
  const mo = faltando.length - fb;
  if (faltando.length === 0) {
    let s = `COMPLETO: ${conferidos}/${total} arquivos conferidos`;
    const partes = [];
    if (dif) {
      if (dif.totais.adicionados) partes.push(`+${dif.totais.adicionados} adicionado(s) depois`);
      if (dif.totais.removidos) partes.push(`${dif.totais.removidos} removido(s)`);
      if (dif.totais.renomeados) partes.push(`${dif.totais.renomeados} renomeado(s)/movido(s)`);
      if (dif.totais.modificados) partes.push(`${dif.totais.modificados} modificado(s)`);
    }
    if (versaoNova) partes.push(`${versaoNova} baixado(s) em versao mais nova`);
    if (partes.length) s += ` | mudou na origem: ${partes.join(', ')}`;
    if (!snapshot2) s += ' | snapshot 2 nao rodou';
    return s;
  }
  return (
    `FALTANDO ${faltando.length} arquivos: faltou baixar ${fb} | mudou na origem ${mo}` +
    (snapshot2 ? '' : ' (snapshot 2 nao rodou)')
  );
}

/**
 * Linhas compactas da tabela por pasta para o popup. Cada pasta ganha um estado:
 *  ok     arquivos, subpastas e bytes batem
 *  vazia  so falta pasta sem arquivo (o Chrome nao cria pasta vazia; criar a mao)
 *  origem so diverge por arquivo que mudou na origem durante a rodada (veio a versao nova)
 *  falta  falta arquivo, subpasta com conteudo ou bytes
 * linhas: saida de tabelaPorPasta. resultados: Map relPath -> conferirArquivo.
 */
export function linhasVisuais({ manifest, linhas, resultados }) {
  const tem = subarvoreComArquivo(manifest);
  const porRel = new Map(linhas.map((l) => [l.relPath, l]));
  const faltaComConteudo = new Map();
  for (const p of manifest.pastas) {
    if (p.relPath === '') continue;
    const l = porRel.get(p.relPath);
    if (l && !l.existeLocal && tem.get(p.relPath)) {
      const pai = dirname(p.relPath);
      faltaComConteudo.set(pai, (faltaComConteudo.get(pai) || 0) + 1);
    }
  }
  const deltaVersao = new Map();
  for (const a of manifest.arquivos) {
    const r = resultados.get(a.relPath);
    if (r && r.ok && r.versaoNova) {
      const d = dirname(a.relPath);
      deltaVersao.set(d, (deltaVersao.get(d) || 0) + (r.bytes - a.size));
    }
  }
  const cont = { ok: 0, vazia: 0, origem: 0, falta: 0 };
  const saida = linhas.map((l) => {
    const arqOk = l.arquivos.obtido === l.arquivos.esperado;
    const subOk = l.subpastas.obtido === l.subpastas.esperado;
    const bytesOk = l.bytes.obtido === l.bytes.esperado;
    let estado;
    if (l.ok && !l.existeLocal && l.relPath !== '') estado = 'vazia'; // 0 de 0 bate, mas a pasta nao existe
    else if (l.ok) estado = 'ok';
    else if (arqOk && subOk && l.bytes.obtido - (deltaVersao.get(l.relPath) || 0) === l.bytes.esperado) estado = 'origem';
    else if (arqOk && (bytesOk || l.bytes.obtido - (deltaVersao.get(l.relPath) || 0) === l.bytes.esperado) && !faltaComConteudo.get(l.relPath)) {
      estado = 'vazia';
    } else estado = 'falta';
    cont[estado]++;
    return linhaCompacta(l, estado, l.existeLocal);
  });
  return { linhas: saida, contagem: cont };
}

/** Linhas do disco (compararComDisco) no mesmo formato compacto. */
export function linhasVisuaisDisco(linhasDisco) {
  const cont = { ok: 0, vazia: 0, origem: 0, falta: 0 };
  const saida = linhasDisco.map((l) => {
    const estado = l.ok ? 'ok' : l.soVazia ? 'vazia' : 'falta';
    cont[estado]++;
    return linhaCompacta(l, estado, l.existe);
  });
  return { linhas: saida, contagem: cont };
}

function linhaCompacta(l, estado, existe) {
  const o = {
    r: l.relPath,
    e: estado,
    a: [l.arquivos.esperado, l.arquivos.obtido],
    p: [l.subpastas.esperado, l.subpastas.obtido],
    b: [l.bytes.esperado, l.bytes.obtido],
  };
  if (l.local != null && l.local !== l.relPath) o.l = l.local;
  if (!existe) o.x = 0;
  if (l.faltando && l.faltando.length) o.f = l.faltando.slice(0, 20);
  return o;
}
