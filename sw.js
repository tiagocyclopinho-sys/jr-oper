// =================================================================
// SERVICE WORKER - JR OPER v5.1
// Habilita instalação em qualquer aparelho (Android, iPhone, PC, Mac)
// Cache offline para funcionar sem internet
// =================================================================

// Sobe junto com JR_CONFIG.appVersion. Mudar este nome faz o activate abaixo
// APAGAR o cache da versao anterior, entao nenhum aparelho fica servindo um
// js/app.js velho quando abrir sem sinal. Trocar o byte do sw.js e tambem o
// que faz o navegador reinstalar o service worker.
const CACHE_NAME = 'jr-oper-v7.28.1';

// Arquivos que serão salvos para funcionar offline
const FILES_TO_CACHE = [
  './',
  './index.html',
  './manifest.json',
  './js/config.js',
  './js/cloudStore.js',
  './js/fotoStore.js',
  './js/catalogoStore.js',
  './js/store.js',
  // 3,1 MB, e desde 31/08/2026 ele é a ÚNICA casa do catálogo de clientes e
  // produtos (o localStorage guarda só o delta). Sem ele no cache, abrir sem
  // sinal traria a lista de clientes vazia. Aqui não há teto de 5 MB: cache
  // de arquivos e localStorage são baldes diferentes.
  './js/mockData.js',
  './js/visaoOperacao.js',
  './js/bancoHoras.js',
  './js/escala.js',
  './js/tratativas.js',   // 7.5.0: condutas com o gestor + evidencias da Oc. Operacional
  './js/crossPalmas.js',  // 7.6.0: Cross Palmas (recebimento, transbordo, confronto)
  './js/planoAcao.js',    // 7.9.0: Plano de Acao (Visao Geral)
  './js/exceljs.min.js',  // 7.9.0: Excel com logo/cores do Plano de Acao (carrega so ao exportar)
  './js/app.js',
  './js/tailwind.cdn.js',
  './js/xlsx.full.min.js',
  './js/html2pdf.bundle.min.js',
  './public/icon-512.png',
  './public/logo.png',
  './public/logo_jr_branca.png',
  './public/logo_jr_verde.png'   // 6.10.0: imagem da convocação/fechamento da Escala
];

// INSTALAÇÃO: salva os arquivos no cache do aparelho
self.addEventListener('install', (event) => {
  console.log('[SW] Instalando JR Oper...');
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(FILES_TO_CACHE).catch((err) => {
        // Se algum arquivo falhar, continua mesmo assim
        console.warn('[SW] Alguns arquivos não foram cacheados:', err);
      });
    }).then(() => {
      console.log('[SW] JR Oper instalado com sucesso!');
      return self.skipWaiting();
    })
  );
});

// ATIVAÇÃO: remove versões antigas do cache
self.addEventListener('activate', (event) => {
  console.log('[SW] Ativando nova versão do JR Oper...');
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((name) => name !== CACHE_NAME)
          .map((name) => {
            console.log('[SW] Removendo cache antigo:', name);
            return caches.delete(name);
          })
      );
    }).then(() => self.clients.claim())
  );
});

// Corta a espera pela rede depois de N segundos e cai pro cache — sem
// isso, um 5G com sinal fraco em rota (alta latência, não uma falha de
// verdade) deixava a tela em branco até o timeout default do navegador,
// que pode passar de 30s (achado em 20/08/2026, auditoria externa).
const FETCH_TIMEOUT_MS = 6000;
function fetchComTimeout(request) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), FETCH_TIMEOUT_MS);
    fetch(request).then(
      (response) => { clearTimeout(timer); resolve(response); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

// ESTRATÉGIA: Tenta buscar da internet primeiro, se falhar usa o cache (offline)
self.addEventListener('fetch', (event) => {
  // Ignora requisições que não são GET (ex: POST para o Supabase)
  if (event.request.method !== 'GET') return;

  // Ignora requisições para o Supabase (banco de dados online - não cacheável)
  if (event.request.url.includes('supabase.co')) return;

  // 7.3.0: a pagina de envio do RH (/banco-horas) fica fora do service worker.
  // Sem rede ela tem que dizer que nao carregou, nunca abrir o JR Oper no lugar.
  if (new URL(event.request.url).pathname.startsWith('/banco-horas')) return;
  // 7.10.0: o acerto de motoristas (/acerto, com login) tambem fica fora.
  if (new URL(event.request.url).pathname.startsWith('/acerto')) return;
  // 7.27.0: a torre de controle (/tv) tambem: numero velho de cache nao pode ir para a TV.
  if (/^\/tv(\/|$)/.test(new URL(event.request.url).pathname)) return;

  event.respondWith(
    fetchComTimeout(event.request)
      .then((response) => {
        // Se deu certo online, salva uma cópia no cache e retorna
        if (response && response.status === 200) {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone);
          });
        }
        return response;
      })
      .catch(() => {
        // Se falhou (sem internet), usa o cache salvo
        return caches.match(event.request).then((cached) => {
          if (cached) {
            console.log('[SW] Servindo do cache offline:', event.request.url);
            return cached;
          }
          // Se não tem no cache, retorna a página principal
          return caches.match('./index.html');
        });
      })
  );
});

// Recebe mensagem para forçar atualização
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
