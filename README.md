# Espelho SharePoint → CD (somente leitura)

Extensão Chrome MV3 (descompactada) que baixa **arquivo por arquivo** uma pasta inteira
do SharePoint, recriando a árvore de diretórios em `Downloads/CD`. Ela insiste nos arquivos
que falham e, no fim, confere o resultado contra a árvore original.

O ZIP automático do SharePoint tem teto de 20 GB e 10.000 arquivos e morre com erro de
permissão. Aqui cada arquivo é um download próprio, feito na sessão do próprio usuário.

| | |
|---|---|
| Tenant | `fanjasadvogados.sharepoint.com` |
| Web | `/sites/operacional` |
| Biblioteca | `Documentos` (`/sites/operacional/Documentos Compartilhados`) |
| Pasta alvo | `/sites/operacional/Documentos Compartilhados/Clientes/002. Cantinho Distribuidora Ltda` |
| Destino local | `<pasta de Downloads do Chrome>/CD` |

Esses valores ficam em [`extensao/lib/config.js`](extensao/lib/config.js).

## Somente leitura

A extensão **nunca** faz POST, PUT, DELETE ou MERGE contra o SharePoint, nunca envia
`X-RequestDigest` e nunca escreve, move ou apaga nada na biblioteca. Ela usa só duas coisas:

- **GET:** o único `fetch` do código está em [`extensao/content.js`](extensao/content.js), com
  `method: 'GET'` fixo e restrito à mesma origem.
- **Download:** via `chrome.downloads` em `_layouts/15/download.aspx`.

O teste [`test/unit/somente-leitura.test.mjs`](test/unit/somente-leitura.test.mjs) varre o código
e falha se aparecer:

- outro método HTTP;
- `X-RequestDigest` ou `_api/contextinfo`;
- outro `fetch` ou `XMLHttpRequest`;
- permissões além de `downloads` e `storage`.

No E2E, todas as requisições recebidas pelo SharePoint simulado foram GET.

As únicas coisas que a extensão apaga ficam **no disco local e no histórico de downloads do
Chrome**. São elas:

- a cópia local de um arquivo que chegou com tamanho errado (`chrome.downloads.removeFile`);
- a entrada de histórico de um download cancelado por ela mesma.

## Instalação

1. Copie a pasta `extensao/` para um lugar fixo do computador. O Chrome lê os arquivos dali
   sempre; não apague nem mova a pasta depois.
2. Abra `chrome://extensions`, ligue o **Modo do desenvolvedor** (canto superior direito) e
   clique em **Carregar sem compactação**. Escolha a pasta `extensao`.
3. Em `chrome://settings/downloads`, desligue **"Perguntar onde salvar cada arquivo antes de
   fazer download"**. Anote a pasta de download; o `CD` vai ser criado dentro dela.
4. Desative, durante a rodada, outras extensões que mexem em downloads (gerenciadores de
   download, renomeadores e similares). Elas podem gravar fora da árvore.
5. Abra (ou **recarregue**, se já estava aberta) uma página de
   `https://fanjasadvogados.sharepoint.com/sites/operacional` e faça login. O content script só
   entra em páginas carregadas depois da instalação.

Chrome 116 ou mais novo.

## Operação

Clique no ícone da extensão para abrir o popup. Ele mostra o veredito, a fase atual, os
contadores feito/total, os bytes baixados e a rodada, a lista de falhas e cinco botões:

| Botão | O que faz |
|---|---|
| **Iniciar** | Na primeira vez, começa a Fase 1. Se já existe rodada salva, **continua dela**: nunca recomeça do zero nem rebaixa o que está feito. Se o teste obrigatório bloqueou, roda o teste de novo. |
| **Pausar** | Pausa a fila e os downloads em andamento. |
| **Retomar** | Retoma a fila e os downloads pausados. Também é o botão depois de "sessão expirada". |
| **Reconferir** | Roda a Fase 4 de novo (entre rodadas ou depois de concluir). |
| **Rerodar falhas** | Dá um novo crédito de 5 tentativas a tudo que está "falhou" e abre uma rodada. |

### Sequência das fases

1. **Fase 1, espelhar a árvore.** Faz uma busca em largura a partir da pasta alvo usando
   `GetFolderByServerRelativeUrl(...)/Folders` e `/Files` (`$top=5000`, `$skip` para paginar).
   - Ignora `.aspx`, `.one` e `.url`.
   - Registra todas as pastas, inclusive as vazias.
   - Grava `CD/_manifest.json` e uma cópia em `chrome.storage.local`.
2. **Teste obrigatório.** Antes da rodada cheia, baixa 3 arquivos em 2 níveis de subpasta e
   confere se o Chrome criou as subpastas, por causa da regressão do Chromium (issue
   41487413).
   - Se algum arquivo cair fora da árvore, a fase fica **Bloqueado** e nada mais é baixado.
   - O popup diz o que fazer. Depois de corrigir, clique **Iniciar** para repetir o teste.
3. **Pastas vazias.** Testa um `.keep` via `data:` numa pasta vazia. Se o Chrome recusar (foi o
   que aconteceu no teste com Chromium), as pastas vazias vão para `CD/_pastas_vazias.json`
   com um comando PowerShell pronto para criá-las.
4. **Fase 2 e Fase 3, baixar em rodadas.** São 3 downloads simultâneos; o próximo só sai
   quando um chega a `complete`. Cada arquivo tem 5 tentativas.
   - Terminada uma rodada, o que não está "feito" volta para a próxima, depois de esperar
     30 s, 2 min, 5 min e depois 10 min.
   - A rodada para quando uma rodada inteira não produz nenhum "feito" novo, ou quando não
     sobra ninguém com tentativa.
5. **Fase 4, conferir.** Usa `chrome.downloads.search({id})` para cada arquivo e confere estado,
   existência e tamanho, além da tabela por pasta.
   - Divergência volta para "falhou" e abre nova rodada.
6. **Snapshot 2.** Enumera a pasta de novo e grava `CD/_mudancas.json` com o diff por
   `UniqueId`. Fim: **Concluído**, com o veredito.

### Fechar o Chrome no meio

Pode fechar. O estado de cada arquivo fica em `chrome.storage.local`, e ao abrir o Chrome a
rodada continua de onde parou.

- Downloads interrompidos são retomados (`downloads.resume`) quando o Chrome permite. Quando
  não permite, voltam para a fila sem perder tentativa.
- O que está "feito" não é baixado de novo.
- Se o login no SharePoint tiver expirado, a fila **espera** uma aba do SharePoint logada
  (mensagem "Aguardando uma aba do SharePoint...") sem queimar tentativas. Abra a página, faça
  login, e ela segue sozinha.

### O que não fazer durante a rodada

- **Não limpe o histórico de downloads** (`chrome://downloads` → "Limpar tudo") nem o histórico
  de navegação com "Histórico de downloads" marcado. A conferência depende dele: o
  `downloadId` salvo é a prova de existência e tamanho de cada arquivo.
  - Se o histórico sumir, o arquivo é tratado como não conferido e baixado de novo, por cima
    da cópia antiga.
- Não mova, renomeie nem apague nada dentro de `Downloads/CD`.
- Não troque a pasta de download do Chrome.
- Não clique "Cancelar" nos downloads da extensão em `chrome://downloads`. Um cancelamento
  conta como falha daquele arquivo.

## Saídas (em `Downloads/CD`)

| Arquivo | Conteúdo |
|---|---|
| `_manifest.json` | Retrato da árvore original: `{geradoEm, pastaAlvo, pastas[], arquivos[], totais}` no formato pedido, mais `ignorados` (os `.aspx/.one/.url` que ficaram de fora) e `avisos`. |
| `_renomeados.json` | Mapa **nome original → nome local** de toda renomeação: sanitização, tamanho, colisão, pasta renomeada ou ajuste feito pelo próprio Chrome. Pastas e arquivos. |
| `_pastas_vazias.json` | Pastas sem arquivo, resultado do teste do `.keep`, lista das que precisam ser criadas à mão e comando PowerShell. |
| `_conferencia.json` | Veredito, resumo e tabela **por pasta**: arquivos, subpastas e bytes, cada um esperado × obtido, mais o que falta. Também lista os arquivos locais fora do manifest. |
| `_falhas.json` | Arquivos que não vieram, com classe (`faltou_baixar` ou `mudou_na_origem`), motivo, último erro e tentativas. |
| `_mudancas.json` | Diff snapshot 1 × snapshot 2 por `UniqueId`: adicionados, removidos, renomeados/movidos, modificados (e pastas adicionadas/removidas). |

Os relatórios são regravados a cada conferência (`conflictAction: "overwrite"`). Por isso o
arquivo em disco é sempre o último.

### Veredito

Uma linha no popup e no `_conferencia.json`:

```
COMPLETO: 1234/1234 arquivos conferidos
COMPLETO: 1233/1233 arquivos conferidos | mudou na origem: +1 adicionado(s) depois
FALTANDO 3 arquivos: faltou baixar 2 | mudou na origem 1
```

- **"Faltou baixar"**: o arquivo existia e continua igual na origem, mas não chegou ao disco.
- **"Mudou na origem"**: o arquivo foi removido, renomeado/movido ou modificado no SharePoint
  entre o snapshot 1 e o 2.
- Arquivos **adicionados** na origem depois do snapshot 1 não entram no "FALTANDO", porque não
  faziam parte da árvore original. Eles aparecem no `_mudancas.json` e no complemento do
  veredito.

### Motivos de falha

| Motivo | Significa |
|---|---|
| `acesso_negado_403` | O SharePoint negou o download (permissão, arquivo criptografado ou IRM). |
| `removido_na_origem` | `GetFileById` devolveu 404: o arquivo não existe mais. Não é tentado de novo. |
| `tamanho_divergente` | Chegou com tamanho diferente do manifest e a origem não mudou. A cópia local é descartada. |
| `fora_da_arvore` | O Chrome gravou fora de `CD/<caminho>`. Depois de 3 seguidos, a rodada pausa. |
| `travado` | Ficou 10 min sem receber bytes e foi cancelado. |
| `bloqueado_pelo_chrome` | O Chrome marcou o download como perigoso. Aceite em `chrome://downloads`. |
| `nome_recusado_pelo_sistema` | O sistema recusou até o nome de emergência (ASCII, curto). |
| `cancelado_no_chrome` | Alguém cancelou o download. |
| `rede`, `server_failed`, ... | Erro de rede ou do servidor que sobrou depois das 5 tentativas. |
| `conferencia_*` | Estava "feito" e a Fase 4 achou divergência: `nao_existe_no_disco`, `tamanho_divergente`, `sem_registro_no_chrome`, `estado_*` ou `fora_da_arvore`. |

## Decisões de implementação

Pontos em que a especificação deixava margem, ou em que o comportamento real do Chrome
obrigou um caminho específico:

- **429 e throttling.** O `chrome.downloads` não expõe o status HTTP de um download. Quando um
  download é interrompido com erro de servidor ou de rede, a extensão faz uma **sonda GET**
  (`GetFileById(uniqueId)`) para descobrir o motivo.
  - Se a sonda receber 429/503, a fila inteira para pelo `Retry-After` **ao pé da letra**
    (segundos ou data HTTP). Sem o header, aplica backoff exponencial de 15 s até 10 min.
  - Nenhum download sai durante a janela.
  - O 429 **não queima tentativa**, porque a culpa é da cota, não do arquivo.
  - O mesmo vale para sessão expirada, Chrome fechado no meio e nome recusado que ainda tem
    alternativa.
- **A sonda também classifica:**
  - 404 vira `removido_na_origem`;
  - arquivo movido é baixado pelo `UniqueId` no caminho novo, mas gravado no caminho original;
  - 401/403 sem sessão pausa e pede login;
  - 403 com sessão vira `acesso_negado_403`.
- **Arquivo modificado no meio da rodada.** Se o tamanho não bate, a sonda vê se a origem mudou.
  Se mudou, a versão nova é aceita e conferida pelo tamanho novo, e aparece em
  `baixadosEmVersaoMaisNova` e no `_mudancas.json`.
- **Nomes.**
  - Sanitização de `\ / : * ? " < > |`, de caracteres de controle, de espaço e ponto no fim,
    de ponto ou til no início, e de nomes reservados do Windows (`CON`, `NUL`, `COM1`...).
  - Colisões são detectadas sem diferenciar maiúsculas, com normalização NFC.
  - Um caminho que passaria de 200 caracteres é encurtado mantendo a extensão e anexando
    hash curto. Pastas são limitadas a 160 caracteres para sobrar espaço ao nome do arquivo.
  - Tudo é decidido **antes** de baixar e gravado no `_renomeados.json`. O caminho real que o
    Chrome devolveu também é guardado, e é ele que a conferência usa.
- **`conflictAction: "uniquify"`.** O caminho real (`DownloadItem.filename`) é sempre o que se
  guarda. A única exceção é quando o histórico do Chrome não tem mais o download, mas o
  arquivo está no disco: aí usa `overwrite`, para não criar `arquivo (1).pdf`.
- **`saveAs: false`** em todo download, para não abrir diálogo.
- **Árvore achatada.** Todo download completo é conferido contra `Downloads/CD/<caminho>`. A
  raiz de Downloads é descoberta no primeiro acerto. É isso que pega a regressão do Chromium
  mesmo depois do teste.
- **Fase 1 resiliente.** A extensão tem fallbacks para:
  - servidor que ignora `$skip`: detecta a página repetida e segue o `odata.nextLink`;
  - pasta acima do limite de lista: varre `lists(guid)/items` com `nextLink`;
  - caminho com `%` ou `#`: usa `GetFolderByServerRelativePath(decodedurl=...)`.
- **Contagem por pasta.** Arquivos são comparados com `/Files` e subpastas com `/Folders`,
  separadamente. O `ItemCount` do SharePoint (que soma os dois) só serve para gerar
  `avisos` no manifest quando diverge de `Files + Folders`.
- **"Arquivos locais fora do manifest".** A extensão não lê o disco: essa lista vem do
  histórico de downloads do Chrome dentro de `CD/`. Ela ignora `CD/_*.json` e `.keep`.
- **Uma aba do SharePoint aberta** é necessária na Fase 1, nas sondas e no snapshot 2. O
  service worker não tem os cookies da sessão; o content script na página faz os GET. Os
  downloads em si não precisam da aba.
- **Armazenamento.** O estado cabe nos 10 MB do `chrome.storage.local` (o manifest é guardado
  compactado). A permissão `unlimitedStorage` ficou de fora para respeitar a lista de
  permissões pedida. Ao fim da Fase 1, o popup mostra quanto do limite foi usado.

## Limites

- **A conferência prova existência, caminho e tamanho em bytes. Não prova conteúdo.** A
  extensão não lê o disco, e o REST clássico não expõe hash de conteúdo (o `ETag` é de versão).
  A prova de integridade real é o passo seguinte, fora da extensão: comparar
  `C:\Users\<usuário>\Downloads\CD` contra o `_manifest.json` em contagem, bytes e sha256.
- Arquivo de 0 byte é sinalizado (`arquivosZeroByte` no resumo do `_conferencia.json`), porque
  0 = 0 não prova nada.
- O placeholder `.keep` foi recusado pelo Chromium no teste (`Invalid filename`). Por isso
  pastas vazias normalmente precisam ser criadas à mão (comando no `_pastas_vazias.json`).
- O Chrome pode trocar a extensão de um arquivo pelo `Content-Type` da resposta. Se isso
  acontecer, o nome real fica registrado no `_renomeados.json` com o motivo
  `ajustado_pelo_chrome`.
- Uma extensão de terceiros que reescreve nomes de download pode quebrar a árvore. O teste
  obrigatório e a checagem de árvore achatada existem para pegar isso, não para impedir.

## Começar outra pasta ou zerar

O estado é amarrado à `PASTA_ALVO` do `config.js`. Para baixar outra pasta, ou recomeçar do zero:

1. Mova a pasta `Downloads/CD` antiga para outro lugar (ou renomeie). Do contrário, o
   `uniquify` do Chrome cria `arquivo (1).pdf` ao lado dos antigos.
2. Se for outra pasta, edite `PASTA_ALVO` em `extensao/lib/config.js`.
3. Em `chrome://extensions`, **remova** a extensão e carregue de novo. Remover apaga o
   `chrome.storage.local`. Só recarregar mantém o estado, e com outra `PASTA_ALVO` a
   extensão fica bloqueada de propósito, para não misturar duas rodadas.

## Testes

Precisam de Node 20 ou mais novo. Não há dependências.

```bash
npm test
```

Roda os testes unitários: nomes e caminhos, paginação de 12.003 arquivos, fallback de `$skip`
ignorado, diff de snapshots, conferência e veredito, e a varredura de somente leitura.

```bash
npm run test:e2e
```

Roda o teste ponta a ponta. Ele sobe um SharePoint simulado em HTTPS
([`test/e2e/servidor.mjs`](test/e2e/servidor.mjs)) e abre um Chromium real com a extensão
carregada, mapeando `fanjasadvogados.sharepoint.com` para o servidor local. O teste:

- roda a extensão do início ao fim;
- fecha o Chrome no meio e confere que ela retoma;
- confere o disco, os relatórios e que todas as requisições foram GET.

Use `CHROME=/caminho/do/chrome` para outro binário (precisa aceitar `--load-extension`).

A árvore de teste cobre:

- 403, 500 transitório, 429 com `Retry-After` e tamanho divergente;
- arquivo removido, renomeado e modificado durante a rodada, e arquivo adicionado depois;
- acentos, colisões, caminho longo, arquivo de 0 byte e de 3 MB;
- `.aspx/.one/.url`, pastas vazias e OneNote.

## Estrutura

```
extensao/
  manifest.json      MV3, permissions downloads + storage, host do tenant
  background.js      service worker: fases, fila, rodadas, sondas, conferência, relatórios
  content.js         proxy de GET na página do SharePoint (mesma origem, não toca no DOM)
  popup.html/.css/.js
  lib/
    config.js        ambiente e parâmetros
    sharepoint.js    URLs REST e enumeração em largura
    caminhos.js      sanitização, encurtamento, colisões
    manifesto.js     manifest e diff de snapshots
    conferencia.js   Fase 4 e tabela por pasta
    relatorios.js    _renomeados, _pastas_vazias, _falhas, veredito
    util.js
test/
  unit/              node --test
  e2e/               SharePoint simulado + Chromium real
  sp-simulado.mjs
```
