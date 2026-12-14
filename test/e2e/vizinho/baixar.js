// Baixa ?url com o nome ?nome (com subpasta) e poe o resultado no titulo da pagina.
const p = new URLSearchParams(location.search);
const t0 = Date.now();
try {
  const id = await chrome.downloads.download({ url: p.get('url'), filename: p.get('nome'), saveAs: false });
  for (;;) {
    const [it] = await chrome.downloads.search({ id });
    if (it && it.state !== 'in_progress') {
      document.title = JSON.stringify({ filename: it.filename, state: it.state, ms: Date.now() - t0 });
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
} catch (e) {
  document.title = JSON.stringify({ erro: String(e) });
}
