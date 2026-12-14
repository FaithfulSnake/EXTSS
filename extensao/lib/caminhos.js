// Nomes locais: sanitizacao, encurtamento e plano de caminhos sem colisao.
// Tudo deterministico: a mesma arvore gera sempre o mesmo plano.
import { hashCurto, dirname, basename, juntar, profundidade } from './util.js';

// "%" tambem: o Chromium troca por "_" no nome pedido ao chrome.downloads.download, e o
// nome local tem de ser o mesmo pedido e gravado.
const PROIBIDOS = /[\\/:*?"<>|%]/g;
// Controle, formatacao invisivel (ZWSP, soft hyphen, BOM...) e nao-caracteres: o Chrome recusa.
const INVISIVEIS = /[\p{Cc}\p{Cf}﷐-﷯￾￿]/gu;
// Nomes reservados do Windows (com ou sem extensao).
const RESERVADO = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
// Extensoes que o Chrome recusa em chrome.downloads (atalho, .local, CLSID).
const EXT_RECUSADA = /\.(lnk|local|\{[^}]*\})$/i;

/**
 * Sanitiza um componente (nome de pasta ou arquivo):
 * \ / : * ? " < > | % viram "_", espaco e ponto no fim saem, espaco no inicio sai,
 * ponto ou til no inicio viram "_" (o Chrome recusa ".keep", "~$x").
 */
export function sanitizarNome(nome) {
  let s = String(nome).replace(INVISIVEIS, '').replace(PROIBIDOS, '_');
  s = s.replace(/^\s+/u, '');
  s = s.replace(/[\s.]+$/u, '');
  s = s.replace(/^[.~]+/, (m) => '_'.repeat(m.length));
  if (RESERVADO.test(s)) s = '_' + s;
  if (EXT_RECUSADA.test(s)) s += '_';
  return s || '_';
}

/** Versao so-ASCII, usada quando o Chrome recusa o nome mesmo sanitizado. */
export function sanitizarNomeAscii(nome) {
  const s = sanitizarNome(nome)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7e]/g, '_');
  return sanitizarNome(s);
}

/** Corta em unidades UTF-16 sem partir par substituto (emoji etc.). */
export function cortar(s, max) {
  if (s.length <= max) return s;
  let out = '';
  for (const ch of s) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

function separarExtensao(nome) {
  const i = nome.lastIndexOf('.');
  if (i > 0 && nome.length - i <= 16) return [nome.slice(0, i), nome.slice(i)];
  return [nome, ''];
}

/**
 * Encurta para caber em `limite` caracteres mantendo a extensao e anexando
 * hash curto da `semente` (o relPath original): "nome-muito-lo_k3x9a2.pdf".
 */
export function encurtarNome(nome, limite, semente) {
  const [base, ext] = separarExtensao(nome);
  const sufixo = '_' + hashCurto(semente);
  const cabe = Math.max(1, limite - ext.length - sufixo.length);
  const b = cortar(base, cabe).replace(/[\s.]+$/u, '') || '_';
  return b + sufixo + ext;
}

/** Nome com hash anexado (desempate de colisao), respeitando o limite. */
export function comHash(nome, semente, limite) {
  const [base, ext] = separarExtensao(nome);
  const sufixo = '_' + hashCurto(semente);
  if (base.length + sufixo.length + ext.length <= limite) return base + sufixo + ext;
  return encurtarNome(nome, limite, semente);
}

const chaveColisao = (s) => s.normalize('NFC').toLowerCase();

/**
 * Planeja o caminho local de cada pasta e arquivo.
 *  pastas:   [{relPath}] (inclui a raiz '')
 *  arquivos: [{relPath}]
 * Devolve { pastaLocal: Map, arquivoLocal: Map, renomeados: [] }.
 * Regras: nomes que nao mudam reservam primeiro; quem mudou (sanitizacao ou
 * tamanho) e quem colidir (sem diferenciar maiusculas, como no Windows) ganha
 * hash. Pastas e arquivos dividem o mesmo espaco de nomes de cada diretorio.
 */
export function planejarCaminhos({ pastas, arquivos, raiz, maxCaminho, maxPasta }) {
  const pastaLocal = new Map([['', '']]);
  const arquivoLocal = new Map();
  const renomeados = [];
  const usados = new Map();
  const prefixo = (dir) => raiz + '/' + (dir ? dir + '/' : '');
  const reservar = (dir, nome) => {
    let set = usados.get(dir);
    if (!set) usados.set(dir, (set = new Set()));
    const k = chaveColisao(nome);
    if (set.has(k)) return false;
    set.add(k);
    return true;
  };

  const filhosPasta = new Map();
  const filhosArq = new Map();
  for (const p of pastas) {
    if (p.relPath === '') continue;
    const pai = dirname(p.relPath);
    if (!filhosPasta.has(pai)) filhosPasta.set(pai, []);
    filhosPasta.get(pai).push(p);
  }
  for (const a of arquivos) {
    const pai = dirname(a.relPath);
    if (!filhosArq.has(pai)) filhosArq.set(pai, []);
    filhosArq.get(pai).push(a);
  }

  const ordem = pastas
    .map((p, i) => ({ p, i }))
    .sort((x, y) => profundidade(x.p.relPath) - profundidade(y.p.relPath) || x.i - y.i)
    .map((x) => x.p);
  if (!ordem.some((p) => p.relPath === '')) ordem.unshift({ relPath: '' });

  for (const p of ordem) {
    const dirLocal = pastaLocal.get(p.relPath);
    if (dirLocal === undefined) continue; // pai ausente: nao acontece com arvore consistente
    const itens = [
      ...(filhosPasta.get(p.relPath) || []).map((x) => ({ tipo: 'pasta', x })),
      ...(filhosArq.get(p.relPath) || []).map((x) => ({ tipo: 'arquivo', x })),
    ];
    for (const it of itens) {
      const original = basename(it.x.relPath);
      const teto = it.tipo === 'pasta' ? maxPasta : maxCaminho;
      it.limite = Math.max(it.tipo === 'pasta' ? 15 : 12, teto - prefixo(dirLocal).length);
      it.motivos = [];
      let s = sanitizarNome(original);
      if (s !== original) it.motivos.push('sanitizacao');
      if (s.length > it.limite) {
        s = encurtarNome(s, it.limite, it.x.relPath);
        it.motivos.push('tamanho');
      }
      it.local = s;
    }
    // Quem nao mudou reserva primeiro; depois os alterados.
    for (const it of itens) it.alterado = it.motivos.length > 0;
    for (const passada of [false, true]) {
      for (const it of itens) {
        if (it.alterado !== passada) continue;
        let k = 0;
        while (!reservar(dirLocal, it.local)) {
          it.local = comHash(it.local, it.x.relPath + (k ? '#' + k : ''), it.limite);
          if (!it.motivos.includes('colisao')) it.motivos.push('colisao');
          k++;
        }
      }
    }
    for (const it of itens) {
      const local = juntar(dirLocal, it.local);
      if (it.tipo === 'pasta') pastaLocal.set(it.x.relPath, local);
      else arquivoLocal.set(it.x.relPath, local);
      if (local !== it.x.relPath) {
        renomeados.push({
          tipo: it.tipo,
          original: it.x.relPath,
          local,
          motivos: it.motivos.length ? it.motivos : ['pasta_renomeada'],
        });
      }
    }
  }
  return { pastaLocal, arquivoLocal, renomeados };
}

/** Caminho local so-ASCII (todos os componentes), para nome recusado pelo Chrome. */
export function caminhoAscii(localRel) {
  return localRel.split('/').map(sanitizarNomeAscii).join('/');
}

/** Encurtamento de emergencia (sistema recusou por tamanho). */
export function caminhoEmergencia(localRel, raiz, maxTotal, semente) {
  const dir = dirname(localRel);
  const nome = basename(localRel);
  const usado = (raiz + '/' + (dir ? dir + '/' : '')).length;
  const limite = Math.max(12, Math.min(40, maxTotal - usado));
  return juntar(dir, encurtarNome(nome, limite, semente + '#emergencia'));
}
