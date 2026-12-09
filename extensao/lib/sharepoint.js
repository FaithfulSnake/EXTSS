// REST classico do SharePoint: so leitura (GET). Nada aqui escreve na biblioteca.
// `get(url)` e injetado: no navegador ele passa pelo content script (mesma origem).
import { juntar } from './util.js';

export const SELECT_PASTAS = 'Name,ServerRelativeUrl,ItemCount';
export const SELECT_ARQUIVOS = 'Name,ServerRelativeUrl,Length,TimeLastModified,UniqueId,ETag';

/** Literal de string OData: apostrofo duplicado e codificado para a URL. */
export function literal(texto) {
  return encodeURIComponent(String(texto).replace(/'/g, "''"));
}

export function urlPasta(web, sru) {
  return `${web}/_api/web/GetFolderByServerRelativeUrl('${literal(sru)}')`;
}

// Variante que aceita % e # no caminho (usada so se a outra falhar).
export function urlPastaPorPath(web, sru) {
  return `${web}/_api/web/GetFolderByServerRelativePath(decodedurl='${literal(sru)}')`;
}

export function urlColecao(base, colecao, select, top, skip) {
  let u = `${base}/${colecao}?$select=${select}&$top=${top}`;
  if (skip) u += `&$skip=${skip}`;
  return u;
}

export function urlDownload(web, serverRelativeUrl) {
  return `${web}/_layouts/15/download.aspx?SourceUrl=${encodeURIComponent(serverRelativeUrl)}`;
}

export function urlArquivoPorId(web, uniqueId) {
  const id = String(uniqueId).replace(/[{}]/g, '');
  return `${web}/_api/web/GetFileById('${encodeURIComponent(id)}')?$select=${SELECT_ARQUIVOS}`;
}

export function urlUsuarioAtual(web) {
  return `${web}/_api/web/currentuser?$select=Id`;
}

export function urlItensLista(web, listId, top) {
  const sel = [
    'FSObjType', 'FileRef', 'FileDirRef', 'FileLeafRef',
    'File/Name', 'File/ServerRelativeUrl', 'File/Length', 'File/TimeLastModified', 'File/UniqueId', 'File/ETag',
    'Folder/ItemCount',
  ].join(',');
  return `${web}/_api/web/lists(guid'${listId}')/items?$select=${sel}&$expand=File,Folder&$top=${top}`;
}

export class ErroHttp extends Error {
  constructor(status, url, texto) {
    super(`HTTP ${status} em ${url}${texto ? ': ' + String(texto).slice(0, 200) : ''}`);
    this.status = status;
    this.url = url;
    this.texto = texto || '';
  }
}

export class Interrompido extends Error {
  constructor() {
    super('interrompido');
  }
}

class SkipIgnorado extends Error {}

const ehLimiteDeLista = (e) =>
  e instanceof ErroHttp &&
  /SPQueryThrottledException|list view threshold|limite de exibi|-2147024860/i.test(e.texto);

function extensao(nome) {
  const i = nome.lastIndexOf('.');
  return i > 0 ? nome.slice(i + 1).toLowerCase() : '';
}

/**
 * Lista uma colecao (Files/Folders) paginando com $skip.
 * Detecta $skip ignorado (pagina repetida) e segue odata.nextLink se vier.
 */
async function listarColecao(get, base, colecao, select, top) {
  const todos = [];
  const vistos = new Set();
  let skip = 0;
  let url = urlColecao(base, colecao, select, top, 0);
  for (;;) {
    const r = await get(url);
    const v = (r && r.value) || [];
    for (const x of v) {
      const k = String(x.UniqueId || x.ServerRelativeUrl || x.Name).toLowerCase();
      if (vistos.has(k)) throw new SkipIgnorado();
      vistos.add(k);
      todos.push(x);
    }
    const proximo = r && r['odata.nextLink'];
    if (proximo) {
      url = proximo;
      continue;
    }
    if (v.length < top) break;
    skip += top;
    url = urlColecao(base, colecao, select, top, skip);
  }
  return todos;
}

/**
 * Varredura da lista inteira por paginas de ID (fallback quando uma pasta tem
 * mais de 5000 itens e $skip nao funciona). Agrupa por pasta pai.
 */
async function varrerLista(get, web, listId, top) {
  const mapa = new Map();
  let url = urlItensLista(web, listId, top);
  while (url) {
    const r = await get(url);
    for (const it of (r && r.value) || []) {
      const dir = String(it.FileDirRef || '').toLowerCase();
      if (!mapa.has(dir)) mapa.set(dir, { pastas: [], arquivos: [] });
      const e = mapa.get(dir);
      if (Number(it.FSObjType) === 1) {
        e.pastas.push({
          Name: it.FileLeafRef,
          ServerRelativeUrl: it.FileRef,
          ItemCount: it.Folder ? it.Folder.ItemCount : null,
        });
      } else if (it.File) {
        e.arquivos.push(it.File);
      }
    }
    url = (r && r['odata.nextLink']) || null;
  }
  return mapa;
}

/**
 * Fase 1: espelha a arvore a partir da pasta alvo, em largura.
 * Devolve { pastaAlvo, pastas, arquivos, ignorados, avisos }.
 */
export async function enumerar(get, opcoes) {
  const {
    web,
    pastaAlvo,
    top = 5000,
    ignoradas = ['aspx', 'one', 'url'],
    listId,
    aoProgredir = () => {},
    deveParar = () => false,
  } = opcoes;
  const ignorar = new Set(ignoradas.map((x) => x.toLowerCase()));
  const avisos = [];
  let lista = null; // cache da varredura completa (fallback)

  // Lista Folders e Files de uma pasta. Se GetFolderByServerRelativeUrl falhar
  // num caminho com % ou #, tenta GetFolderByServerRelativePath (tambem GET).
  async function listarPasta(sru) {
    try {
      return await listarCom(urlPasta(web, sru), sru);
    } catch (e) {
      if (!(e instanceof ErroHttp) || ehLimiteDeLista(e) || !/[%#]/.test(sru)) throw e;
      return await listarCom(urlPastaPorPath(web, sru), sru);
    }
  }

  async function listarCom(b, sru) {
    try {
      const [subs, arqs] = await Promise.all([
        listarColecao(get, b, 'Folders', SELECT_PASTAS, top),
        listarColecao(get, b, 'Files', SELECT_ARQUIVOS, top),
      ]);
      return { subs, arqs, fonte: 'rest' };
    } catch (e) {
      if (!(e instanceof SkipIgnorado) && !ehLimiteDeLista(e)) throw e;
      if (!listId) throw e;
      if (!lista) lista = await varrerLista(get, web, listId, top);
      const g = lista.get(sru.toLowerCase()) || { pastas: [], arquivos: [] };
      avisos.push({ relPath: sru, aviso: 'listada pela varredura da lista ($skip ignorado ou limite de exibicao)' });
      return { subs: g.pastas, arqs: g.arquivos, fonte: 'lista' };
    }
  }

  // Raiz: confirma que a pasta existe e pega o ServerRelativeUrl com a grafia real.
  let infoRaiz;
  try {
    infoRaiz = await get(`${urlPasta(web, pastaAlvo)}?$select=${SELECT_PASTAS}`);
  } catch (e) {
    if (!(e instanceof ErroHttp) || !/[%#]/.test(pastaAlvo)) throw e;
    infoRaiz = await get(`${urlPastaPorPath(web, pastaAlvo)}?$select=${SELECT_PASTAS}`);
  }
  const baseSru = (infoRaiz && infoRaiz.ServerRelativeUrl) || pastaAlvo;
  const pastas = [];
  const arquivos = [];
  const ignorados = [];
  const fila = [{ relPath: '', sru: baseSru, itemCount: infoRaiz && infoRaiz.ItemCount }];

  while (fila.length) {
    if (deveParar()) throw new Interrompido();
    const p = fila.shift();
    const { subs, arqs, fonte } = await listarPasta(p.sru);
    let qtd = 0;
    let soma = 0;
    for (const f of arqs) {
      const relPath = juntar(p.relPath, f.Name);
      const size = Number(f.Length);
      if (ignorar.has(extensao(f.Name))) {
        ignorados.push({ relPath, size, motivo: 'extensao .' + extensao(f.Name) });
        continue;
      }
      arquivos.push({
        relPath,
        name: f.Name,
        size,
        lastModified: f.TimeLastModified,
        uniqueId: f.UniqueId,
        etag: f.ETag,
        serverRelativeUrl: f.ServerRelativeUrl,
      });
      qtd++;
      soma += size;
    }
    for (const s of subs) {
      fila.push({ relPath: juntar(p.relPath, s.Name), sru: s.ServerRelativeUrl, itemCount: s.ItemCount });
    }
    // ItemCount = arquivos + subpastas. So confere a enumeracao, nunca e usado como contagem de arquivos.
    if (fonte === 'rest' && p.itemCount != null && Number(p.itemCount) !== arqs.length + subs.length) {
      avisos.push({
        relPath: p.relPath,
        aviso: `ItemCount ${p.itemCount} difere de Files (${arqs.length}) + Folders (${subs.length})`,
      });
    }
    pastas.push({
      relPath: p.relPath,
      vazia: qtd === 0,
      qtdArquivos: qtd,
      qtdSubpastas: subs.length,
      somaBytes: soma,
    });
    aoProgredir({ pastas: pastas.length, arquivos: arquivos.length, naFila: fila.length });
  }
  return { pastaAlvo: baseSru, pastas, arquivos, ignorados, avisos };
}
