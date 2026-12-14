// Extensao de TESTE (nunca vai para o usuario). Imita o que gerenciadores de download
// e renomeadores fazem: decidem o nome de TODO download pelo onDeterminingFilename,
// sugerindo so o nome do arquivo (sem pasta). No Chrome e no Edge, isso derruba o
// "filename" pedido por outra extensao no chrome.downloads.download: o arquivo cai
// solto na raiz de Downloads, com o nome que o servidor mandou.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const nome = String(item.filename || '').split(/[\\/]/).pop();
  suggest(nome ? { filename: nome, conflictAction: 'uniquify' } : undefined);
  chrome.storage.local.get({ sugeridos: 0 }).then(({ sugeridos }) => chrome.storage.local.set({ sugeridos: sugeridos + 1 }));
});
