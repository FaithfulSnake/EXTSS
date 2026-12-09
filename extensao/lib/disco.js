// Conferencia contra o DISCO: a pasta CD lida de verdade, via File System Access, SOMENTE
// LEITURA (nunca abre arquivo para escrita, nunca cria nem apaga nada).
//
// varrerPasta roda numa pagina da extensao: o Chrome so concede acesso a pasta com um
// clique do usuario. compararComDisco e pura e roda no service worker, que tem o estado.
import { dirname, basename, profundidade } from './util.js';
import { subarvoreComArquivo } from './relatorios.js';

export const LIMITE_DISCO =
  'Lido do disco: existencia, caminho e tamanho em bytes de cada arquivo, e quais pastas existem. ' +
  'Conteudo (hash) nao e comparado: o SharePoint nao expoe hash de conteudo pelo REST classico.';

/**
 * Le nomes e tamanhos de toda a arvore abaixo de `raiz` (FileSystemDirectoryHandle).
 * Devolve { arquivos: [[caminho, bytes]], pastas: [caminho] }, caminhos relativos a raiz.
 */
export async function varrerPasta(raiz, { aoProgredir, deveParar } = {}) {
  const arquivos = [];
  const pastas = [];
  const fila = [[raiz, '']];
  let ultimo = 0;
  while (fila.length) {
    const [dir, rel] = fila.shift();
    for await (const h of dir.values()) {
      if (deveParar && deveParar()) throw new Error('leitura do disco interrompida');
      const caminho = rel ? rel + '/' + h.name : h.name;
      if (h.kind === 'directory') {
        pastas.push(caminho);
        fila.push([h, caminho]);
      } else {
        const f = await h.getFile();
        arquivos.push([caminho, f.size]);
      }
      const agora = Date.now();
      if (aoProgredir && agora - ultimo > 250) {
        ultimo = agora;
        aoProgredir({ arquivos: arquivos.length, pastas: pastas.length });
      }
    }
  }
  if (aoProgredir) aoProgredir({ arquivos: arquivos.length, pastas: pastas.length });
  return { arquivos, pastas };
}

const ehRelatorio = (c) => !c.includes('/') && /^_.*\.json$/i.test(c);
const ehIncompleto = (c) => /\.crdownload$/i.test(c);

/**
 * Compara o manifest (arvore original) com a varredura do disco.
 *  manifest: { arquivos, pastas }           localDe(rel) / pastaLocalDe(rel): caminho relativo a CD
 *  esperadoDe(rel): bytes esperados (a versao atual, se a origem mudou durante a rodada)
 *  varredura: saida de varrerPasta          norm: normalizador de caminho (maiusculas, NFC)
 */
export function compararComDisco({ manifest, localDe, pastaLocalDe, esperadoDe, varredura, norm }) {
  const noDisco = new Map();
  for (const [caminho, bytes] of varredura.arquivos) noDisco.set(norm(caminho), { caminho, bytes });
  const pastasDisco = new Set(varredura.pastas.map(norm));
  const usados = new Set();

  const porArquivo = new Map();
  let bytesEsperados = 0;
  let bytesOk = 0;
  for (const a of manifest.arquivos) {
    const local = localDe(a.relPath);
    const esperado = esperadoDe ? esperadoDe(a.relPath) : a.size;
    bytesEsperados += esperado;
    const k = norm(local);
    const d = noDisco.get(k);
    let r;
    if (!d) r = { ok: false, tipo: 'ausente', local, esperado };
    else {
      usados.add(k);
      if (d.bytes === esperado) {
        r = { ok: true, local: d.caminho, bytes: d.bytes, esperado, zero: esperado === 0 };
        bytesOk += d.bytes;
      } else r = { ok: false, tipo: 'tamanho', local: d.caminho, bytes: d.bytes, esperado };
    }
    porArquivo.set(a.relPath, r);
  }

  // Pastas: arquivos (lista de Files), subpastas (lista de Folders) e bytes, separados.
  const temArquivo = subarvoreComArquivo(manifest);
  const existe = (rel) => rel === '' || pastasDisco.has(norm(pastaLocalDe(rel)));
  const linhas = new Map(
    manifest.pastas.map((p) => [
      p.relPath,
      {
        relPath: p.relPath,
        local: pastaLocalDe(p.relPath),
        existe: existe(p.relPath),
        semArquivo: !temArquivo.get(p.relPath),
        arquivos: { esperado: p.qtdArquivos, obtido: 0 },
        subpastas: { esperado: p.qtdSubpastas, obtido: 0 },
        bytes: { esperado: 0, obtido: 0 },
        faltando: [],
        subpastasFaltando: [],
      },
    ]),
  );
  for (const a of manifest.arquivos) {
    const l = linhas.get(dirname(a.relPath));
    if (!l) continue;
    const r = porArquivo.get(a.relPath);
    l.bytes.esperado += r.esperado;
    if (r.ok) {
      l.arquivos.obtido++;
      l.bytes.obtido += r.bytes;
    } else l.faltando.push(basename(a.relPath));
  }
  for (const p of manifest.pastas) {
    if (p.relPath === '') continue;
    const pai = linhas.get(dirname(p.relPath));
    if (!pai) continue;
    if (linhas.get(p.relPath).existe) pai.subpastas.obtido++;
    else pai.subpastasFaltando.push({ nome: basename(p.relPath), semArquivo: linhas.get(p.relPath).semArquivo });
  }
  let pastasOk = 0;
  let soVazias = 0;
  let divergentes = 0;
  let existem = 0;
  for (const l of linhas.values()) {
    if (l.existe) existem++;
    l.ok =
      l.existe &&
      l.arquivos.obtido === l.arquivos.esperado &&
      l.subpastas.obtido === l.subpastas.esperado &&
      l.bytes.obtido === l.bytes.esperado;
    // Divergencia que vem so de pasta vazia nao criada (o Chrome nao cria pasta sem arquivo).
    l.soVazia =
      !l.ok &&
      l.arquivos.obtido === l.arquivos.esperado &&
      l.bytes.obtido === l.bytes.esperado &&
      (l.existe || l.semArquivo) &&
      l.subpastasFaltando.every((s) => s.semArquivo);
    if (l.ok) pastasOk++;
    else if (l.soVazia) soVazias++;
    else divergentes++;
  }

  // O que esta no disco e nao veio do manifest. Relatorios (CD/_*.json) e .keep nao contam.
  const extras = [];
  const incompletos = [];
  for (const [k, d] of noDisco) {
    if (usados.has(k) || ehRelatorio(d.caminho) || basename(d.caminho) === '.keep') continue;
    (ehIncompleto(d.caminho) ? incompletos : extras).push({ caminho: d.caminho, bytes: d.bytes });
  }
  const pastasEsperadas = new Set(manifest.pastas.filter((p) => p.relPath !== '').map((p) => norm(pastaLocalDe(p.relPath))));
  const pastasExtras = varredura.pastas
    .filter((c) => !pastasEsperadas.has(norm(c)))
    .sort((x, y) => profundidade(x) - profundidade(y));
  // So a pasta extra mais alta de cada ramo (as de dentro dela sao extras por consequencia).
  const extrasTopo = [];
  const marcadas = new Set();
  for (const c of pastasExtras) {
    const n = norm(c);
    let dentro = false;
    for (let d = dirname(n); d; d = dirname(d)) if (marcadas.has(d)) dentro = true;
    if (!dentro) extrasTopo.push(c);
    marcadas.add(n);
  }

  let ausentes = 0;
  let tamanho = 0;
  let zero = 0;
  for (const r of porArquivo.values()) {
    if (r.ok) {
      if (r.zero) zero++;
    } else if (r.tipo === 'ausente') ausentes++;
    else tamanho++;
  }
  const total = manifest.arquivos.length;
  const resumo = {
    arquivos: { esperado: total, ok: total - ausentes - tamanho, ausentes, tamanho, zero },
    bytes: { esperado: bytesEsperados, obtido: bytesOk },
    pastas: {
      esperado: linhas.size,
      existem,
      ok: pastasOk,
      soVazias,
      divergentes,
      vaziasFaltando: [...linhas.values()].filter((l) => !l.existe && l.semArquivo).length,
    },
    extras: extras.length,
    pastasExtras: extrasTopo.length,
    incompletos: incompletos.length,
  };
  resumo.ok = ausentes === 0 && tamanho === 0 && divergentes === 0;
  resumo.limpo = resumo.ok && extras.length === 0 && incompletos.length === 0 && extrasTopo.length === 0;
  return { porArquivo, linhas: [...linhas.values()], extras, incompletos, pastasExtras: extrasTopo, resumo };
}
