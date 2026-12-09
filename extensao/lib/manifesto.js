// Manifest (retrato da arvore original), forma compacta para o storage e diff entre snapshots.
import { basename, dirname, chaveId } from './util.js';

export function montarManifesto({ pastaAlvo, geradoEm, pastas, arquivos, ignorados = [], avisos = [] }) {
  const ps = pastas.map((p) => ({
    relPath: p.relPath,
    vazia: p.qtdArquivos === 0,
    qtdArquivos: p.qtdArquivos,
    qtdSubpastas: p.qtdSubpastas,
    somaBytes: p.somaBytes,
  }));
  const as = arquivos.map((a) => ({
    relPath: a.relPath,
    name: a.name,
    size: a.size,
    lastModified: a.lastModified,
    uniqueId: a.uniqueId,
    etag: a.etag,
    serverRelativeUrl: a.serverRelativeUrl,
  }));
  return {
    geradoEm,
    pastaAlvo,
    pastas: ps,
    arquivos: as,
    totais: {
      pastas: ps.length,
      arquivos: as.length,
      bytes: as.reduce((s, a) => s + a.size, 0),
    },
    ignorados,
    avisos,
  };
}

// Compacta para caber nos 10 MB do chrome.storage.local: name e serverRelativeUrl
// sao derivados do relPath (so guarda o SRU quando foge do padrao).
export function compactar(m) {
  return {
    v: 1,
    geradoEm: m.geradoEm,
    pastaAlvo: m.pastaAlvo,
    ignorados: m.ignorados,
    avisos: m.avisos,
    pastas: m.pastas.map((p) => [p.relPath, p.qtdArquivos, p.qtdSubpastas, p.somaBytes]),
    arquivos: m.arquivos.map((a) => {
      const r = [a.relPath, a.size, a.lastModified, a.uniqueId, a.etag];
      if (a.serverRelativeUrl !== m.pastaAlvo + '/' + a.relPath) r.push(a.serverRelativeUrl);
      return r;
    }),
  };
}

export function descompactar(c) {
  const pastas = c.pastas.map(([relPath, qtdArquivos, qtdSubpastas, somaBytes]) => ({
    relPath,
    qtdArquivos,
    qtdSubpastas,
    somaBytes,
  }));
  const arquivos = c.arquivos.map(([relPath, size, lastModified, uniqueId, etag, sru]) => ({
    relPath,
    name: basename(relPath),
    size,
    lastModified,
    uniqueId,
    etag,
    serverRelativeUrl: sru || c.pastaAlvo + '/' + relPath,
  }));
  return montarManifesto({
    pastaAlvo: c.pastaAlvo,
    geradoEm: c.geradoEm,
    pastas,
    arquivos,
    ignorados: c.ignorados || [],
    avisos: c.avisos || [],
  });
}

/** Diff por UniqueId: adicionados, removidos, renomeados (inclui movidos), modificados. */
export function diffSnapshots(m1, m2) {
  const a = new Map(m1.arquivos.map((x) => [chaveId(x.uniqueId), x]));
  const b = new Map(m2.arquivos.map((x) => [chaveId(x.uniqueId), x]));
  const resumo = (x) => ({
    relPath: x.relPath,
    uniqueId: x.uniqueId,
    size: x.size,
    lastModified: x.lastModified,
    etag: x.etag,
  });
  const adicionados = [];
  const removidos = [];
  const renomeados = [];
  const modificados = [];
  for (const [k, x] of b) if (!a.has(k)) adicionados.push(resumo(x));
  for (const [k, x] of a) {
    const y = b.get(k);
    if (!y) {
      removidos.push(resumo(x));
      continue;
    }
    if (x.relPath !== y.relPath) {
      renomeados.push({
        uniqueId: x.uniqueId,
        de: x.relPath,
        para: y.relPath,
        tipo: dirname(x.relPath) === dirname(y.relPath) ? 'renomeado' : 'movido',
      });
    }
    if (x.etag !== y.etag || x.size !== y.size || x.lastModified !== y.lastModified) {
      modificados.push({
        uniqueId: x.uniqueId,
        relPath: y.relPath,
        antes: { size: x.size, lastModified: x.lastModified, etag: x.etag },
        depois: { size: y.size, lastModified: y.lastModified, etag: y.etag },
      });
    }
  }
  const p1 = new Set(m1.pastas.map((p) => p.relPath));
  const p2 = new Set(m2.pastas.map((p) => p.relPath));
  return {
    snapshot1: m1.geradoEm,
    snapshot2: m2.geradoEm,
    totais: {
      adicionados: adicionados.length,
      removidos: removidos.length,
      renomeados: renomeados.length,
      modificados: modificados.length,
    },
    adicionados,
    removidos,
    renomeados,
    modificados,
    pastas: {
      adicionadas: [...p2].filter((p) => !p1.has(p)),
      removidas: [...p1].filter((p) => !p2.has(p)),
    },
  };
}
