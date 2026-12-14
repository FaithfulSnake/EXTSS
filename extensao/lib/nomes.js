// Quem decide o nome do arquivo baixado.
//
// O "filename" passado ao chrome.downloads.download e so uma sugestao de quem criou o
// download. Se outra extensao (gerenciador de download, renomeador) decide o nome pelo
// chrome.downloads.onDeterminingFilename, a sugestao dela vence a do criador, e o
// arquivo cai solto na raiz de Downloads com o nome que o servidor mandou. Isso acontece
// no Chrome e no Edge.
//
// Por isso a Mirrorpoint tambem decide o nome dos proprios downloads pelo
// onDeterminingFilename. Este modulo guarda, para cada download pedido, o nome que ela
// quer, e acha esse pedido quando o navegador pergunta (pelo id ou, se o id ainda nao
// chegou, pelo URL).

/** Pedidos mais velhos que isso sao descartados (download que nunca chegou a perguntar). */
export const VALIDADE_PEDIDO_MS = 15 * 60 * 1000;

/**
 * Chave de um URL de download, igual dos dois lados (o que foi pedido e o
 * DownloadItem.url que o navegador devolve, ja canonicalizado).
 * - download.aspx: origem + caminho + SourceUrl decodificado, sem diferenciar
 *   maiusculas (o SharePoint tambem nao diferencia).
 * - data: (relatorios): tamanho + comeco + fim, para nao guardar megabytes de chave.
 */
export function chaveUrl(url) {
  const s = String(url || '');
  if (s.startsWith('data:')) return `data:${s.length}:${s.slice(5, 165)}:${s.slice(-64)}`;
  try {
    const u = new URL(s);
    const src = u.searchParams.get('SourceUrl');
    if (src != null) return (u.origin + u.pathname + '?' + src.normalize('NFC')).toLowerCase();
    return u.href;
  } catch {
    return s;
  }
}

export class NomesPedidos {
  constructor(agora = () => Date.now()) {
    this.agora = agora;
    this.porChave = new Map(); // chaveUrl -> pedido
    this.porId = new Map(); // downloadId -> pedido
  }

  /** Registra o nome que a Mirrorpoint quer para o download deste URL. Chamar ANTES de baixar. */
  pedir(url, filename, conflictAction = 'uniquify') {
    this.limparVelhos();
    const pedido = { chave: chaveUrl(url), filename, conflictAction, em: this.agora(), ids: new Set() };
    this.porChave.set(pedido.chave, pedido);
    return pedido;
  }

  /** O download() devolveu o id: a pergunta do navegador pode chegar por ele. */
  vincular(pedido, id) {
    if (!pedido || id == null || pedido.respondido) return; // o navegador ja perguntou e levou
    pedido.ids.add(id);
    this.porId.set(id, pedido);
  }

  /** Acha (e consome) o pedido do download que o navegador esta nomeando. */
  tirar(item) {
    if (!item) return null;
    let pedido = item.id != null ? this.porId.get(item.id) : undefined;
    if (!pedido) pedido = this.porChave.get(chaveUrl(item.url));
    if (!pedido && item.finalUrl) pedido = this.porChave.get(chaveUrl(item.finalUrl));
    if (!pedido) return null;
    this.esquecer(pedido);
    pedido.respondido = true;
    return pedido;
  }

  esquecer(pedido) {
    if (!pedido) return;
    if (this.porChave.get(pedido.chave) === pedido) this.porChave.delete(pedido.chave);
    for (const id of pedido.ids) if (this.porId.get(id) === pedido) this.porId.delete(id);
  }

  /** O download terminou (ou foi interrompido) sem o navegador perguntar o nome. */
  esquecerId(id) {
    const pedido = this.porId.get(id);
    if (pedido) this.esquecer(pedido);
  }

  limparVelhos() {
    const limite = this.agora() - VALIDADE_PEDIDO_MS;
    for (const pedido of [...this.porChave.values()]) if (pedido.em < limite) this.esquecer(pedido);
    for (const pedido of [...this.porId.values()]) if (pedido.em < limite) this.esquecer(pedido);
  }

  get tamanho() {
    return this.porChave.size + this.porId.size;
  }
}
