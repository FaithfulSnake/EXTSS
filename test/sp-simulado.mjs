// SharePoint simulado (REST classico + download.aspx), usado pelos testes unitarios
// (via get() falso) e pelo teste ponta a ponta (servidor HTTPS).
import crypto from 'node:crypto';

export const WEB_REL = '/sites/operacional';

function guid(seed) {
  const h = crypto.createHash('md5').update(String(seed)).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export class SharePointSimulado {
  constructor({ raiz, honrarSkip = true, limiteLista = null } = {}) {
    this.raiz = raiz;
    this.honrarSkip = honrarSkip;
    this.limiteLista = limiteLista; // pastas com mais itens que isso devolvem erro de limite
    this.pastas = new Map(); // sru(lower) -> pasta
    this.arquivos = new Map(); // uniqueId -> arquivo
    this.seq = 0;
    this.criarPasta(raiz);
  }

  criarPasta(sru) {
    const k = sru.toLowerCase();
    if (this.pastas.has(k)) return this.pastas.get(k);
    const i = sru.lastIndexOf('/');
    const p = { Name: sru.slice(i + 1), ServerRelativeUrl: sru, subpastas: [], arquivos: [] };
    this.pastas.set(k, p);
    if (sru.toLowerCase() !== this.raiz.toLowerCase()) {
      const pai = this.criarPasta(sru.slice(0, i));
      pai.subpastas.push(p);
    }
    return p;
  }

  /** rel relativo a raiz. opcoes: tamanho, conteudo(Buffer), modo, tipo */
  criarArquivo(rel, opcoes = {}) {
    const sru = this.raiz + '/' + rel;
    const i = sru.lastIndexOf('/');
    const pasta = this.criarPasta(sru.slice(0, i));
    const id = opcoes.uniqueId || guid(sru + '#' + this.seq++);
    const tamanho = opcoes.conteudo ? opcoes.conteudo.length : opcoes.tamanho ?? 100;
    const f = {
      Name: sru.slice(i + 1),
      ServerRelativeUrl: sru,
      Length: tamanho,
      TimeLastModified: opcoes.modificado || '2026-11-01T12:00:00Z',
      UniqueId: id,
      versao: 1,
      conteudo: opcoes.conteudo || null,
      modo: opcoes.modo || null, // '403' | 'falhar:N' | 'servirBytes:N'
      downloads: 0,
      tipo: opcoes.tipo || null,
      pasta,
    };
    pasta.arquivos.push(f);
    this.arquivos.set(id.toLowerCase(), f);
    return f;
  }

  etag(f) {
    return `"{${f.UniqueId.toUpperCase()}},${f.versao}"`;
  }

  conteudo(f) {
    if (f.conteudo) return f.conteudo;
    const c = 97 + (parseInt(f.UniqueId.slice(0, 2), 16) % 26);
    return Buffer.alloc(f.Length, c);
  }

  removerArquivo(f) {
    f.pasta.arquivos = f.pasta.arquivos.filter((x) => x !== f);
    this.arquivos.delete(f.UniqueId.toLowerCase());
  }

  renomearArquivo(f, novoNome) {
    f.Name = novoNome;
    f.ServerRelativeUrl = f.pasta.ServerRelativeUrl + '/' + novoNome;
    f.versao++;
  }

  modificarArquivo(f, novoTamanho) {
    f.Length = novoTamanho;
    f.conteudo = null;
    f.versao++;
    f.TimeLastModified = '2026-12-01T12:00:00Z';
  }

  arquivoPorSru(sru) {
    for (const f of this.arquivos.values()) if (f.ServerRelativeUrl.toLowerCase() === sru.toLowerCase()) return f;
    return null;
  }

  jsonArquivo(f) {
    return {
      Name: f.Name,
      ServerRelativeUrl: f.ServerRelativeUrl,
      Length: String(f.Length),
      TimeLastModified: f.TimeLastModified,
      UniqueId: f.UniqueId,
      ETag: this.etag(f),
    };
  }

  jsonPasta(p) {
    return { Name: p.Name, ServerRelativeUrl: p.ServerRelativeUrl, ItemCount: p.subpastas.length + p.arquivos.length };
  }

  /** Responde uma URL REST. Devolve { status, json?, headers? }. */
  rest(urlStr) {
    const u = new URL(urlStr);
    const caminho = decodeURIComponent(u.pathname);
    const top = Number(u.searchParams.get('$top') || 100);
    const skip = this.honrarSkip ? Number(u.searchParams.get('$skip') || 0) : 0;
    const erro = (status, msg) => ({ status, json: { 'odata.error': { code: String(status), message: { lang: 'en-US', value: msg } } } });
    const api = WEB_REL + '/_api/web/';
    if (!caminho.startsWith(api)) return erro(404, 'not found');
    const resto = caminho.slice(api.length);
    if (resto === 'currentuser') return { status: 200, json: { Id: 7 } };

    let m = resto.match(/^GetFolderByServerRelativeUrl\('(.*)'\)(\/Files|\/Folders)?$/s) ||
      resto.match(/^GetFolderByServerRelativePath\(decodedurl='(.*)'\)(\/Files|\/Folders)?$/s);
    if (m) {
      const sru = m[1].replace(/''/g, "'");
      const p = this.pastas.get(sru.toLowerCase());
      if (!p) return erro(404, 'File Not Found.');
      if (!m[2]) return { status: 200, json: this.jsonPasta(p) };
      const itens = m[2] === '/Files' ? p.arquivos.map((f) => this.jsonArquivo(f)) : p.subpastas.map((x) => this.jsonPasta(x));
      if (this.limiteLista != null && itens.length > this.limiteLista) {
        return erro(500, 'Microsoft.SharePoint.SPQueryThrottledException: The attempted operation is prohibited because it exceeds the list view threshold.');
      }
      return { status: 200, json: { value: itens.slice(skip, skip + Math.min(top, 5000)) } };
    }
    m = resto.match(/^GetFileById\('(.*)'\)$/);
    if (m) {
      const f = this.arquivos.get(m[1].toLowerCase());
      return f ? { status: 200, json: this.jsonArquivo(f) } : erro(404, 'File Not Found.');
    }
    m = resto.match(/^lists\(guid'(.*)'\)\/items$/);
    if (m) {
      const todos = [];
      let id = 1;
      for (const p of this.pastas.values()) {
        if (p.ServerRelativeUrl.toLowerCase() !== this.raiz.toLowerCase()) {
          const i = p.ServerRelativeUrl.lastIndexOf('/');
          todos.push({ ID: id++, FSObjType: 1, FileRef: p.ServerRelativeUrl, FileDirRef: p.ServerRelativeUrl.slice(0, i), FileLeafRef: p.Name, Folder: { ItemCount: p.subpastas.length + p.arquivos.length } });
        }
        for (const f of p.arquivos) {
          todos.push({ ID: id++, FSObjType: 0, FileRef: f.ServerRelativeUrl, FileDirRef: p.ServerRelativeUrl, FileLeafRef: f.Name, File: this.jsonArquivo(f) });
        }
      }
      const tok = u.searchParams.get('$skiptoken');
      const desde = tok ? Number(/p_ID=(\d+)/.exec(tok)[1]) : 0;
      const pagina = todos.filter((x) => x.ID > desde).slice(0, top);
      const json = { value: pagina };
      if (pagina.length === top && todos.some((x) => x.ID > pagina[pagina.length - 1].ID)) {
        const n = new URL(urlStr);
        n.searchParams.set('$skiptoken', `Paged=TRUE&p_ID=${pagina[pagina.length - 1].ID}`);
        json['odata.nextLink'] = n.toString();
      }
      return { status: 200, json };
    }
    return erro(400, 'nao suportado: ' + resto);
  }
}

/** get() falso para os testes unitarios: lanca ErroHttp como o background faria. */
export function getFalso(sp, ErroHttp, log = []) {
  return async (url) => {
    log.push(url);
    const r = sp.rest(url);
    if (r.status !== 200) throw new ErroHttp(r.status, url, JSON.stringify(r.json));
    return JSON.parse(JSON.stringify(r.json));
  };
}
