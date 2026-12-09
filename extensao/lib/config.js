// Ambiente real, coletado do _spPageContextInfo. Usar como esta.
export const ORIGEM = 'https://fanjasadvogados.sharepoint.com';
export const WEB = ORIGEM + '/sites/operacional';
export const BIBLIOTECA = '/sites/operacional/Documentos Compartilhados';
export const LIST_ID = '7519B1D4-A15A-4797-9660-662439E22C89';

// Pasta alvo (server-relative), cliente Cantinho Doce.
export const PASTA_ALVO =
  '/sites/operacional/Documentos Compartilhados/Clientes/002. Cantinho Distribuidora Ltda';

// Raiz local dentro da pasta de Downloads. Curta de proposito (limite de 260 do Windows).
export const RAIZ_LOCAL = 'CD';

// Nao sao arquivos de verdade.
export const EXTENSOES_IGNORADAS = ['aspx', 'one', 'url'];

export const TOP = 5000;

// "CD/" + relPath local nunca passa disso (encurta mantendo extensao + hash curto).
export const MAX_CAMINHO = 200;
// Caminho de pasta ("CD/" + pasta local) fica abaixo disso, para sobrar espaco ao nome do arquivo.
export const MAX_PASTA = 160;
// Usado so quando o sistema recusa o nome mesmo assim (FILE_NAME_TOO_LONG).
export const MAX_CAMINHO_EMERGENCIA = 120;

export const SIMULTANEOS = 3;
export const MAX_TENTATIVAS = 5;
// Espera entre rodadas: 30s, 2min, 5min, 10min (a ultima se repete).
export const ESPERAS_RODADA_MS = [30_000, 120_000, 300_000, 600_000];

// Backoff exponencial quando o 429/503 nao traz Retry-After.
export const BACKOFF_BASE_MS = 15_000;
export const BACKOFF_MAX_MS = 600_000;

// Download sem nenhum byte novo por este tempo e cancelado e conta como falha.
export const TRAVADO_MS = 10 * 60_000;

// Teste obrigatorio antes da rodada cheia.
export const QTD_TESTE = 3;
export const PROFUNDIDADE_TESTE = 2;
