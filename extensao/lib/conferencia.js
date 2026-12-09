// Fase 4: confere cada arquivo do manifest contra o DownloadItem salvo
// e monta a tabela por pasta. Funcoes puras (recebem os DownloadItems prontos).
import { dirname, basename, profundidade } from './util.js';

/**
 * Prova existencia, caminho e tamanho. Nao le conteudo.
 *  a: arquivo do manifest   st: estado salvo   item: DownloadItem (ou undefined)
 *  raizNorm: pasta de Downloads normalizada, terminando em '/'
 */
export function conferirArquivo({ a, st, item, raizNorm, raizLocal, localRel, norm }) {
  if (st && st.status === 'feito' && st.dlId == null && st.adotado) {
    // Veio de uma copia anterior: conferido lendo o disco (caminho + tamanho), sem download.
    const esperado = st.tamanhoOrigem != null ? st.tamanhoOrigem : a.size;
    if (st.bytes !== esperado) return { ok: false, motivo: 'tamanho_divergente', bytes: st.bytes, esperado };
    return { ok: true, bytes: st.bytes, real: null, zero: a.size === 0, versaoNova: false, viaDisco: true };
  }
  if (!st || st.status !== 'feito' || st.dlId == null) {
    return { ok: false, motivo: (st && st.motivo) || (st && st.status === 'baixando' ? 'em_andamento' : 'nao_baixado') };
  }
  if (!item) return { ok: false, motivo: 'sem_registro_no_chrome' };
  if (item.state !== 'complete') return { ok: false, motivo: 'estado_' + item.state };
  if (item.exists !== true) return { ok: false, motivo: 'nao_existe_no_disco', real: item.filename };
  const bytes = item.fileSize >= 0 ? item.fileSize : item.bytesReceived;
  const esperado = st.tamanhoOrigem != null ? st.tamanhoOrigem : a.size;
  if (bytes !== esperado) {
    return { ok: false, motivo: 'tamanho_divergente', bytes, esperado, real: item.filename };
  }
  const dirLocal = dirname(localRel);
  const dirEsperado = norm(raizLocal + (dirLocal ? '/' + dirLocal : ''));
  const dirReal = dirname(norm(item.filename));
  if (raizNorm == null || dirReal !== raizNorm + dirEsperado) {
    return { ok: false, motivo: 'fora_da_arvore', real: item.filename };
  }
  return {
    ok: true,
    bytes,
    real: item.filename,
    zero: a.size === 0,
    versaoNova: st.tamanhoOrigem != null && st.tamanhoOrigem !== a.size,
  };
}

/**
 * Tabela por pasta: ARQUIVOS (contra a lista de Files) e SUBPASTAS (contra a
 * lista de Folders) separados, e soma de bytes. Nunca usa ItemCount.
 * Subpasta "obtida" = existe localmente (tem arquivo conferido na subarvore ou .keep).
 */
export function tabelaPorPasta({ manifest, resultados, keepOk, pastaLocal }) {
  const linhas = new Map(
    manifest.pastas.map((p) => [
      p.relPath,
      {
        relPath: p.relPath,
        local: pastaLocal ? pastaLocal(p.relPath) : p.relPath,
        arquivos: { esperado: p.qtdArquivos, obtido: 0 },
        subpastas: { esperado: p.qtdSubpastas, obtido: 0 },
        bytes: { esperado: p.somaBytes, obtido: 0 },
        faltando: [],
        existeLocal: false,
        ok: false,
      },
    ]),
  );
  for (const a of manifest.arquivos) {
    const l = linhas.get(dirname(a.relPath));
    if (!l) continue;
    const r = resultados.get(a.relPath);
    if (r && r.ok) {
      l.arquivos.obtido++;
      l.bytes.obtido += r.bytes;
    } else {
      l.faltando.push(basename(a.relPath));
    }
  }
  const filhosExistentes = new Map();
  const ordem = [...manifest.pastas].sort((x, y) => profundidade(y.relPath) - profundidade(x.relPath));
  for (const p of ordem) {
    const l = linhas.get(p.relPath);
    const nFilhos = filhosExistentes.get(p.relPath) || 0;
    l.subpastas.obtido = nFilhos;
    l.existeLocal = l.arquivos.obtido > 0 || nFilhos > 0 || (keepOk && keepOk.has(p.relPath));
    if (p.relPath !== '' && l.existeLocal) {
      const pai = dirname(p.relPath);
      filhosExistentes.set(pai, (filhosExistentes.get(pai) || 0) + 1);
    }
  }
  for (const l of linhas.values()) {
    l.ok =
      l.arquivos.obtido === l.arquivos.esperado &&
      l.subpastas.obtido === l.subpastas.esperado &&
      l.bytes.obtido === l.bytes.esperado;
  }
  return [...linhas.values()];
}

/**
 * Arquivos em <Downloads>/CD que o Chrome registra como baixados e existentes,
 * mas que nao correspondem a nenhum arquivo do manifest. Ignora CD/_*.json
 * (relatorios) e os .keep. Baseado no historico de downloads do Chrome: a
 * extensao nao lista o disco.
 */
export function extrasLocais({ todos, idsManifesto, reaisManifesto, raizNorm, raizLocal, norm }) {
  if (raizNorm == null) return [];
  const prefixo = raizNorm + norm(raizLocal) + '/';
  const vistos = new Map();
  for (const it of todos) {
    if (it.state !== 'complete' || it.exists !== true || idsManifesto.has(it.id)) continue;
    const n = norm(it.filename);
    if (!n.startsWith(prefixo) || reaisManifesto.has(n) || vistos.has(n)) continue;
    const rel = n.slice(prefixo.length);
    if (!rel.includes('/') && /^_.*\.json$/.test(rel)) continue;
    if (basename(rel) === '.keep') continue;
    vistos.set(n, { caminho: it.filename, bytes: it.fileSize, downloadId: it.id });
  }
  return [...vistos.values()];
}
