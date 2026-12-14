# Mirrorpoint: espelho de pasta do SharePoint

Extensão Chrome MV3 (descompactada) que baixa **arquivo por arquivo** uma pasta inteira
do SharePoint, recriando a árvore de diretórios em `Downloads/CD`. Ela insiste nos arquivos
que falham e, no fim, confere o resultado contra a árvore original. A conferência pode ler
a própria pasta `CD` no disco, que é a prova final de que a cópia está completa.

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

A pasta `CD` no disco só é lida **em modo leitura** (`showDirectoryPicker({ mode: 'read' })`).
A extensão lista nomes e tamanhos e não grava nem apaga nada por esse caminho. O mesmo teste
falha se aparecer `mode: 'readwrite'`, `createWritable`, `removeEntry`, `move()` ou
`create: true` no código da extensão.

As únicas coisas que a extensão apaga ficam **no disco local e no histórico de downloads do
navegador**, sempre pelo `chrome.downloads` e só em downloads feitos por ela mesma. São elas:

- a cópia local de um arquivo que chegou com tamanho errado (`chrome.downloads.removeFile`);
- a cópia que caiu **fora** da pasta pedida, solta em Downloads (ver "Quem decide o nome do
  arquivo" abaixo);
- a entrada de histórico de um download cancelado por ela mesma.

## Instalação

Funciona no Chrome e no Microsoft Edge (116 ou mais novo). Onde aparece `chrome://`, no Edge
é `edge://`.

1. Copie a pasta `extensao/` para um lugar fixo do computador. O navegador lê os arquivos
   dali sempre; não apague nem mova a pasta depois.
2. Abra `chrome://extensions` (ou `edge://extensions`), ligue o **Modo do desenvolvedor** e
   clique em **Carregar sem compactação** (no Edge, **Carregar descompactada**). Escolha a
   pasta `extensao`.
3. Em `chrome://settings/downloads` (ou `edge://settings/downloads`), desligue **"Perguntar
   onde salvar cada arquivo"**. Anote a pasta de download; o `CD` vai ser criado dentro dela.
4. Abra (ou **recarregue**, se já estava aberta) uma página de
   `https://fanjasadvogados.sharepoint.com/sites/operacional` e faça login. O content script só
   entra em páginas carregadas depois da instalação.

Outras extensões podem continuar ligadas, desde que tenham sido instaladas ou atualizadas
**antes** da Mirrorpoint. Isso vale para qualquer extensão que "escute" downloads, mesmo que não
seja gerenciador de downloads. Na dúvida, clique em **Recarregar** na Mirrorpoint antes de
começar (ver "Quem decide o nome do arquivo").

## Operação

Clique no ícone da extensão para abrir o popup. Durante a rodada, ele mostra:

- as etapas (árvore, teste, download, conferência, origem);
- uma barra com feitos, baixando, falharam e pendentes;
- os bytes baixados, a rodada atual e o que está acontecendo agora;
- a lista de falhas.

O botão no canto superior direito abre o mesmo painel numa aba, com mais espaço. É nele que
a extensão lê a pasta `CD` no disco, porque o seletor de pasta do sistema fecharia o popup.

### Primeira vez (ou depois de reinstalar)

Com a extensão parada e sem rodada salva, o popup pergunta:
**"Já existe uma pasta CD de uma tentativa anterior?"**

- **Não, começar do zero.** Baixa tudo, arquivo por arquivo.
- **Sim, continuar de onde parou.** Abre o painel e pede para escolher a pasta `CD` (ou a
  pasta Downloads que a contém). A extensão:
  1. enumera a árvore original (Fase 1);
  2. lê a pasta `CD` e dá como **feito** todo arquivo com o caminho e o tamanho certos;
  3. baixa só o que falta ou está com tamanho errado, **por cima** da cópia ruim, sem criar
     `arquivo (1).pdf`;
  4. segue normalmente com rodadas, conferência e snapshot 2.

O Chrome lembra a pasta escolhida. Da próxima vez, basta confirmar a permissão de leitura.

### Botões

| Botão | O que faz |
|---|---|
| **Iniciar** | Na primeira vez, começa a Fase 1. Se já existe rodada salva, **continua dela**: nunca recomeça do zero nem rebaixa o que está feito. Se o teste obrigatório bloqueou, roda o teste de novo. |
| **Pausar** | Pausa a fila e os downloads em andamento. |
| **Retomar** | Retoma a fila e os downloads pausados. Também é o botão depois de "sessão expirada". |
| **Reconferir** | Roda a Fase 4 de novo (entre rodadas ou depois de concluir). |
| **Rerodar falhas** | Dá um novo crédito de 5 tentativas a tudo que está "falhou" e abre uma rodada. |
| **Começar esta pasta** | Só aparece quando o estado salvo é de outra configuração (por exemplo, outra `PASTA_ALVO`). Descarta o estado antigo e volta à pergunta inicial. Não toca nos arquivos do disco. |

### Relatório final

Ao concluir, o popup mostra o resultado no lugar da barra:

- **Faixa de resultado.** "Cópia completa, conferida no disco", "Cópia completa" (ainda sem a
  leitura do disco) ou "Faltando N arquivos", separando *faltou baixar* de *mudou na origem*.
- **Checklist.** Arquivos, bytes, pastas, mudanças na origem, sobras, pastas vazias, arquivos
  de 0 byte e disco, cada item com ícone de ok, alerta ou erro.
- **Pastas.** A árvore inteira com arquivos, subpastas e bytes esperados × obtidos. O filtro
  "Com diferença" mostra só as pastas com problema.

### Verificar no disco: a certeza final

O item **Disco** do checklist tem o botão **Verificar no disco**. Ele abre o painel, pede a
pasta `CD` e lê todos os arquivos e pastas de verdade (só nomes e tamanhos), comparando com a
árvore original:

- cada arquivo do manifest existe no caminho certo, com o tamanho certo;
- cada pasta existe, com a contagem de arquivos, de subpastas e de bytes;
- sobras: arquivos e pastas que não estão no manifest, `arquivo (1).pdf` e downloads
  `.crdownload` incompletos.

Um arquivo que estava "feito" mas falta no disco, ou tem tamanho errado, volta para a fila e
é baixado de novo por cima. Um arquivo que não estava "feito" mas está certo no disco é
aproveitado. O resultado fica em `CD/_verificacao_disco.json`, e a faixa passa a dizer
"conferida no disco".

Se a faixa disser **"Cópia completa, conferida no disco"**, não há o que rodar de novo:
todo arquivo da árvore original está no disco, no caminho e com o tamanho certos.

### Sequência das fases

1. **Fase 1, espelhar a árvore.** Faz uma busca em largura a partir da pasta alvo usando
   `GetFolderByServerRelativeUrl(...)/Folders` e `/Files` (`$top=5000`, `$skip` para paginar).
   - Ignora `.aspx`, `.one` e `.url`.
   - Registra todas as pastas, inclusive as vazias.
   - Grava `CD/_manifest.json` e uma cópia em `chrome.storage.local`.
2. **Teste obrigatório.** Antes da rodada cheia, baixa 3 arquivos em 2 níveis de subpasta e
   confere se o navegador gravou cada um no caminho pedido, por causa da regressão do
   Chromium (issue 41487413).
   - Se algum arquivo cair fora da árvore, a fase fica **Bloqueado** e nada mais é baixado. A
     cópia solta é apagada.
   - O popup diz a causa e o que fazer. Em `chrome://extensions`, o cartão da Mirrorpoint
     mostra um aviso com o nome da extensão que decidiu o nome no lugar dela.
   - Depois de corrigir, clique **Iniciar** para repetir o teste. As tentativas desses 3
     arquivos são devolvidas, e as cópias soltas de tentativas anteriores que tiverem sobrado
     em Downloads são apagadas. Se o `_manifest.json` tinha caído fora da pasta, ele é gravado
     de novo em `CD` no fim.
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
- Não troque a pasta de download do navegador.
- Não instale nem atualize extensões no meio da rodada (ver "Quem decide o nome do
  arquivo"). Se acontecer e a rodada pausar, clique em **Recarregar** na Mirrorpoint e em
  **Retomar**.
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
| `_verificacao_disco.json` | Resultado da leitura da pasta `CD` no disco: resumo, arquivos ausentes ou com tamanho errado (com a classe), sobras, `.crdownload` e tabela por pasta. |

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
| `fora_da_arvore` | O navegador gravou fora de `CD/<caminho>` (cópia solta apagada). Depois de 3 seguidos, a rodada pausa. |
| `travado` | Ficou 10 min sem receber bytes e foi cancelado. |
| `bloqueado_pelo_chrome` | O Chrome marcou o download como perigoso. Aceite em `chrome://downloads`. |
| `nome_recusado_pelo_sistema` | O sistema recusou até o nome de emergência (ASCII, curto). |
| `cancelado_no_chrome` | Alguém cancelou o download. |
| `rede`, `server_failed`, ... | Erro de rede ou do servidor que sobrou depois das 5 tentativas. |
| `conferencia_*` | Estava "feito" e a Fase 4 achou divergência: `nao_existe_no_disco`, `tamanho_divergente`, `sem_registro_no_chrome`, `estado_*` ou `fora_da_arvore`. |

## Decisões de implementação

Pontos em que a especificação deixava margem, ou em que o comportamento real do Chrome
obrigou um caminho específico:

- **Quem decide o nome do arquivo.** O `filename` do `chrome.downloads.download` é só a
  sugestão de quem criou o download. Basta **qualquer** extensão ter um ouvinte de
  `chrome.downloads.onDeterminingFilename` para essa sugestão se perder, mesmo que o ouvinte
  não sugira nome nenhum. O arquivo cai solto na raiz de Downloads com o nome que o servidor
  mandou. É o bug do Chromium [569240938](https://issues.chromium.org/issues/569240938)
  (também [40706258](https://issues.chromium.org/issues/40706258) e
  [41487413](https://issues.chromium.org/issues/41487413)), visto no Edge. Por isso desativar
  só os gerenciadores de download não resolvia: a culpada pode ser uma extensão que nem
  parece mexer em downloads.
  - Por isso a Mirrorpoint também escuta o `onDeterminingFilename` e responde, para cada
    download dela, o caminho e a ação de conflito planejados. Ela acha o download pelo id ou,
    se o id ainda não chegou, pelo URL.
  - Quando mais de uma extensão escuta, o navegador fica com a instalada ou atualizada por
    último, mesmo que ela não sugira nome nenhum. Recarregar a Mirrorpoint em
    `chrome://extensions` a coloca nessa posição. Se ela perder, o navegador põe no cartão
    dela em `chrome://extensions` um aviso com o nome da extensão que ganhou.
  - Para não fazer com os downloads dos outros o mesmo estrago, ela **se abstém de verdade**.
    O `suggest()` vazio apagaria o nome escolhido pela outra extensão. Por isso ela responde
    um nome inválido com `uniquify`, que o navegador descarta antes de comparar, e nada muda.
    Isso se apoia num detalhe da implementação do Chromium, coberto pelo E2E.
  - Ela só escuta enquanto há rodada andando ou download dela ainda sem nome. Parada,
    concluída ou bloqueada, sai da escolha de nomes.
  - O E2E roda com uma extensão rival que decide o nome de todo download
    ([`test/e2e/rival`](test/e2e/rival)), nas duas ordens de instalação. Também roda com um
    vizinho que baixa em subpasta ([`test/e2e/vizinho`](test/e2e/vizinho)), para conferir que
    a Mirrorpoint não apaga o nome dele.
- **Navegador fechado enquanto decidia o nome.** O download volta como interrompido e sem
  nome. Isso não é "nome recusado pelo sistema": o arquivo é pedido de novo com o mesmo nome.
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
- **"Arquivos locais fora do manifest".** No `_conferencia.json`, essa lista vem do histórico
  de downloads do Chrome dentro de `CD/`. No `_verificacao_disco.json`, vem da leitura real da
  pasta. As duas ignoram `CD/_*.json` e `.keep`.
- **Leitura do disco numa aba.** O seletor de pasta (File System Access API) fecha o popup,
  então ela acontece no painel (`popup.html?aba=1`). A pasta escolhida fica guardada no
  IndexedDB da extensão, e a permissão de leitura é pedida de novo quando o Chrome a esquece.
- **Gravar por cima.** Quando um arquivo vai ser baixado de novo porque a cópia no disco está
  errada (leitura do disco ou continuação), o download usa `conflictAction: "overwrite"`.
- **Uma aba do SharePoint aberta** é necessária na Fase 1, nas sondas e no snapshot 2. O
  service worker não tem os cookies da sessão; o content script na página faz os GET. Os
  downloads em si não precisam da aba.
- **Armazenamento.** O estado cabe nos 10 MB do `chrome.storage.local` (o manifest é guardado
  compactado). A permissão `unlimitedStorage` ficou de fora para respeitar a lista de
  permissões pedida. Ao fim da Fase 1, o popup mostra quanto do limite foi usado.

## Limites

- **A conferência prova existência, caminho e tamanho em bytes. Não prova conteúdo.** Mesmo
  na verificação no disco, a extensão lê só nomes e tamanhos, nunca o conteúdo. O REST
  clássico também não expõe hash de conteúdo (o `ETag` é de versão). A prova de integridade
  byte a byte é o passo seguinte, fora da extensão: comparar
  `C:\Users\<usuário>\Downloads\CD` contra o `_manifest.json` em contagem, bytes e sha256.
- Arquivo de 0 byte é sinalizado (`arquivosZeroByte` no resumo do `_conferencia.json`), porque
  0 = 0 não prova nada.
- O placeholder `.keep` foi recusado pelo Chromium no teste (`Invalid filename`). Por isso
  pastas vazias normalmente precisam ser criadas à mão (comando no `_pastas_vazias.json`).
- O Chrome pode trocar a extensão de um arquivo pelo `Content-Type` da resposta. Se isso
  acontecer, o nome real fica registrado no `_renomeados.json` com o motivo
  `ajustado_pelo_chrome`.
- Uma extensão que escuta os downloads e foi instalada ou atualizada **depois** da
  Mirrorpoint vence a disputa pelo nome, mesmo sem sugerir nome nenhum. O teste obrigatório e a
  checagem de árvore achatada pegam isso, apagam as cópias soltas e dizem o que fazer:
  recarregar a Mirrorpoint ou desativar a outra extensão. Uma extensão que se atualiza sozinha
  pode voltar a ganhar depois da atualização.
- Durante a rodada, a Mirrorpoint escuta a escolha de nome de **todos** os downloads do
  navegador, para decidir os dela. Nos dos outros ela se abstém sem mudar nada.

## Começar outra pasta ou zerar

O estado é amarrado à `PASTA_ALVO` do `config.js`.

- **Atualizar a extensão sem perder nada.** Troque os arquivos da pasta `extensao` e clique
  no botão de recarregar em `chrome://extensions`. Recarregar mantém o estado.
- **Reinstalar no meio de uma cópia.** Remover a extensão apaga o estado. Ao carregar de
  novo, responda **"Sim, continuar de onde parou"** e escolha a pasta `CD`. Nada do que já
  está certo no disco é baixado de novo.
- **Mudar a configuração.** Edite `extensao/lib/config.js` e recarregue. Se o estado salvo
  for de outra configuração, a extensão bloqueia de propósito, para não misturar duas
  rodadas, e mostra **Começar esta pasta**, que leva de volta à pergunta inicial.
- **Outra pasta do SharePoint.** Mova a `Downloads/CD` antiga para outro lugar (ou
  renomeie), edite `PASTA_ALVO` e use **Começar esta pasta** ou reinstale. Do contrário, os
  arquivos novos se misturam aos antigos dentro de `CD`.

## Testes

Precisam de Node 20 ou mais novo. Não há dependências.

```bash
npm test
```

Roda os testes unitários: nomes e caminhos, paginação de 12.003 arquivos, fallback de `$skip`
ignorado, diff de snapshots, conferência e veredito, comparação com o disco, a árvore do
relatório visual, o nome que a extensão decide para cada download e a varredura de somente
leitura.

```bash
npm run test:e2e
```

Roda o teste ponta a ponta. Ele sobe um SharePoint simulado em HTTPS
([`test/e2e/servidor.mjs`](test/e2e/servidor.mjs)) e abre um Chromium real com a extensão
carregada, mapeando `fanjasadvogados.sharepoint.com` para o servidor local. O teste:

- roda a extensão do início ao fim;
- fecha o Chrome no meio e confere que ela retoma;
- confere o disco, os relatórios e que todas as requisições foram GET;
- verifica no disco uma cópia com um arquivo faltando, um com tamanho errado e sobras, e
  confere que só os dois divergentes são baixados de novo, por cima;
- apaga o estado (como uma reinstalação), continua a partir da pasta `CD` e confere que só
  o que faltava foi baixado;
- roda tudo isso com uma extensão rival que decide o nome de todo download, carregada antes
  da Mirrorpoint;
- carrega a rival depois da Mirrorpoint e confere que o teste obrigatório reprova com a
  causa certa, sem deixar cópia solta em Downloads, que o cartão da Mirrorpoint em
  `chrome://extensions` nomeia a rival, e que o teste aprova depois que a Mirrorpoint volta a
  ser a mais nova;
- carrega um vizinho que baixa em subpasta antes da Mirrorpoint e confere que o nome dele é
  mantido com a Mirrorpoint parada e com a rodada andando, sem atraso.

`E2E_RIVAL=0` roda sem a extensão rival.

O seletor de pasta do sistema não é automatizável. No E2E, a pasta `CD` é espelhada no OPFS
do navegador, que tem a mesma API de leitura.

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
  popup.html/.css/.js  popup e painel (estilo GitHub, claro e escuro)
  icons/
  lib/
    config.js        ambiente e parâmetros
    sharepoint.js    URLs REST e enumeração em largura
    caminhos.js      sanitização, encurtamento, colisões
    manifesto.js     manifest e diff de snapshots
    conferencia.js   Fase 4 e tabela por pasta
    relatorios.js    _renomeados, _pastas_vazias, _falhas, veredito, árvore do relatório
    disco.js         leitura da pasta CD (somente leitura) e comparação com a árvore
    nomes.js         nome que a Mirrorpoint quer para cada download (onDeterminingFilename)
    util.js
test/
  unit/              node --test
  e2e/               SharePoint simulado + Chromium real
    rival/           extensão de teste que decide o nome de todo download
    vizinho/         extensão de teste que baixa em subpasta sem decidir nomes
  sp-simulado.mjs
```
