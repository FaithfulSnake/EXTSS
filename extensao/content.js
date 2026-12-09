// Content script na propria pagina do SharePoint (mesma origem). Nao toca no DOM.
// Unica funcao: fazer GET no REST do SharePoint com a sessao do usuario e devolver
// o resultado ao service worker. Metodo fixo GET, sem corpo, sem digest de formulario.
(() => {
  'use strict';
  const ORIGEM = 'https://fanjasadvogados.sharepoint.com';
  if (location.origin !== ORIGEM || window.top !== window) return;

  let porta = null;
  let ativo = true;
  let invalidado = false;

  async function get(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return { status: 0, erro: 'url_invalida' };
    }
    if (u.origin !== ORIGEM) return { status: 0, erro: 'origem_recusada' };
    let resp;
    try {
      resp = await fetch(u.href, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'follow',
        headers: { Accept: 'application/json;odata=nometadata' },
      });
    } catch (e) {
      return { status: 0, erro: String((e && e.message) || e) };
    }
    const out = {
      status: resp.status,
      retryAfter: resp.headers.get('Retry-After'),
      urlFinal: resp.url,
      corpo: null,
      texto: null,
    };
    let texto = '';
    try {
      texto = await resp.text();
    } catch {
      /* corpo ilegivel */
    }
    if ((resp.headers.get('Content-Type') || '').includes('json')) {
      try {
        out.corpo = JSON.parse(texto);
        return out;
      } catch {
        /* cai para texto */
      }
    }
    out.texto = texto.slice(0, 2000);
    return out;
  }

  function conectar() {
    if (porta || invalidado) return;
    try {
      porta = chrome.runtime.connect({ name: 'sp' });
    } catch {
      invalidado = true; // extensao recarregada: este script ficou orfao
      return;
    }
    porta.onMessage.addListener(async (m) => {
      if (!m) return;
      if (m.tipo === 'GET') {
        const r = await get(m.url);
        try {
          porta && porta.postMessage({ tipo: 'resposta', id: m.id, ...r });
        } catch {
          /* porta caiu */
        }
      } else if (m.tipo === 'pulso-ok') {
        ativo = Boolean(m.ativo);
      }
    });
    porta.onDisconnect.addListener(() => {
      porta = null;
      void chrome.runtime.lastError;
      // Service worker reiniciado no meio de uma rodada: reconecta (isso o acorda).
      if (ativo && !invalidado) setTimeout(conectar, 3000);
    });
  }

  setInterval(() => {
    if (!porta || !ativo) return;
    try {
      porta.postMessage({ tipo: 'pulso' });
    } catch {
      porta = null;
    }
  }, 20_000);

  try {
    chrome.runtime.onMessage.addListener((m, _remetente, responder) => {
      if (m && m.tipo === 'conectar') {
        ativo = true;
        conectar();
        responder({ ok: true });
      }
    });
  } catch {
    invalidado = true;
  }

  conectar();
})();
