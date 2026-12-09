// Servidor HTTPS que se passa por fanjasadvogados.sharepoint.com (o Chromium do teste
// resolve o host para 127.0.0.1 via --host-resolver-rules). Registra TODAS as requisicoes.
import https from 'node:https';
import { WEB_REL } from '../sp-simulado.mjs';

const TIPOS = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt: 'text/plain',
  bin: 'application/octet-stream',
};

export function criarServidor({ sp, cert, key, atrasoDownloadMs = 80, aoPrimeiroDownload, throttleNoDownload }) {
  const log = [];
  const estado = { throttleAte: 0, throttleInicio: 0, downloads: 0, gatilhoFeito: false };

  const servidor = https.createServer({ cert, key }, (req, res) => {
    const t = Date.now();
    const u = new URL(req.url, 'https://fanjasadvogados.sharepoint.com');
    const entrada = {
      t,
      metodo: req.method,
      caminho: decodeURIComponent(u.pathname),
      url: req.url,
      cabecalhos: { ...req.headers },
      status: 0,
    };
    log.push(entrada);
    const responder = (status, cabecalhos, corpo) => {
      entrada.status = status;
      res.writeHead(status, cabecalhos);
      res.end(corpo);
    };
    const json = (status, obj, extra = {}) =>
      responder(status, { 'Content-Type': 'application/json;odata=nometadata;charset=utf-8', ...extra }, JSON.stringify(obj));

    if (req.method !== 'GET') return json(405, { erro: 'somente GET neste teste' });

    // Pagina do site: so serve para hospedar o content script e criar a sessao.
    if (!u.pathname.includes('/_api/') && !u.pathname.includes('/_layouts/')) {
      return responder(
        200,
        {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': 'FedAuth=sessao-ok; Path=/; Secure; HttpOnly; SameSite=None',
        },
        '<!doctype html><title>Documentos</title><h1>SharePoint simulado</h1>',
      );
    }
    if (!/FedAuth=sessao-ok/.test(req.headers.cookie || '')) {
      return json(403, { 'odata.error': { message: { value: 'Access denied (sem cookie)' } } });
    }

    const ehDownload = u.pathname === WEB_REL + '/_layouts/15/download.aspx';
    if (ehDownload) {
      estado.downloads++;
      if (!estado.gatilhoFeito) {
        estado.gatilhoFeito = true;
        if (aoPrimeiroDownload) aoPrimeiroDownload();
      }
      if (throttleNoDownload && estado.downloads === throttleNoDownload.n) {
        estado.throttleInicio = t;
        estado.throttleAte = t + throttleNoDownload.ms;
      }
    }
    if (t < estado.throttleAte) {
      const s = Math.ceil((estado.throttleAte - t) / 1000);
      return json(429, { 'odata.error': { message: { value: 'throttled' } } }, { 'Retry-After': String(s) });
    }

    if (ehDownload) {
      const sru = u.searchParams.get('SourceUrl');
      const f = sp.arquivoPorSru(sru);
      entrada.arquivo = f ? f.UniqueId : null;
      if (!f) return json(404, { 'odata.error': { message: { value: 'File Not Found.' } } });
      f.downloads++;
      if (f.modo === '403') return json(403, { 'odata.error': { message: { value: 'Access denied.' } } });
      const falhar = /^falhar:(\d+)$/.exec(f.modo || '');
      if (falhar && f.downloads <= Number(falhar[1])) return json(500, { 'odata.error': { message: { value: 'erro' } } });
      let corpo = sp.conteudo(f);
      const servir = /^servirBytes:(\d+)$/.exec(f.modo || '');
      if (servir) corpo = corpo.subarray(0, Number(servir[1]));
      const ext = f.Name.includes('.') ? f.Name.split('.').pop().toLowerCase() : 'txt';
      setTimeout(() => {
        entrada.status = 200;
        res.writeHead(200, {
          'Content-Type': TIPOS[ext] || 'application/octet-stream',
          'Content-Length': corpo.length,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.Name)}`,
        });
        res.end(corpo);
      }, atrasoDownloadMs);
      return undefined;
    }

    const r = sp.rest('https://fanjasadvogados.sharepoint.com' + req.url);
    return json(r.status, r.json);
  });

  return { servidor, log, estado };
}
