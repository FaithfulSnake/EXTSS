// Utilidades puras (sem chrome.*), testadas em Node.

/** Hash curto e estavel (FNV-1a 32 bits, base36, 6 caracteres). */
export function hashCurto(texto) {
  let h = 0x811c9dc5;
  const s = String(texto);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).padStart(7, '0').slice(-6);
}

/** Retry-After em ms (aceita segundos ou data HTTP). null se ausente/invalido. */
export function parseRetryAfter(valor, agora = Date.now()) {
  if (valor == null) return null;
  const v = String(valor).trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  return Math.max(0, t - agora);
}

/** Backoff exponencial: base * 2^(n-1), com teto. */
export function backoff(n, base, teto) {
  const k = Math.max(1, n);
  return Math.min(teto, base * 2 ** (k - 1));
}

/** Base64 de texto UTF-8, em blocos (serve para JSON de varios MB). */
export function utf8Base64(texto) {
  const bytes = new TextEncoder().encode(texto);
  let bin = '';
  const BLOCO = 0x8000;
  for (let i = 0; i < bytes.length; i += BLOCO) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + BLOCO));
  }
  return btoa(bin);
}

export function dirname(p) {
  const s = String(p);
  const i = s.lastIndexOf('/');
  return i < 0 ? '' : s.slice(0, i);
}

export function basename(p) {
  const s = String(p);
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1);
}

export function juntar(dir, nome) {
  return dir ? dir + '/' + nome : nome;
}

export function profundidade(relPath) {
  return relPath ? relPath.split('/').length : 0;
}

/** Normaliza caminho para comparacao: barras, NFC e (Windows/mac) caixa. */
export function normalizador(insensivel) {
  return (p) => {
    const s = String(p ?? '').replace(/\\/g, '/').normalize('NFC');
    return insensivel ? s.toLowerCase() : s;
  };
}

export function chaveId(uniqueId) {
  return String(uniqueId ?? '').replace(/[{}]/g, '').toLowerCase();
}

export function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return (i === 0 ? String(v) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + ' ' + u[i];
}

export function dormir(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
