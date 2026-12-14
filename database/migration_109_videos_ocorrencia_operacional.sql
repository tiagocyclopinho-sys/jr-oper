-- =============================================================================
-- MIGRATION 109 — VÍDEOS NA OCORRÊNCIA OPERACIONAL (7.29.0, 14/12/2026)
-- =============================================================================
-- Pedido do Tiago: a Ocorrência Operacional de Viagem (CCO) precisa aceitar
-- vídeo nas evidências, além de foto.
--
-- O vídeo sobe na hora da seleção para o bucket público 'evidencias-videos'
-- (o mesmo da devolução e da ocorrência em rota, teto de 50 MB por arquivo,
-- js/fotoStore.js -> VideoStore), na pasta ocoper/<id>/videos/. O registro
-- guarda só a URL pública, num array — nunca base64.
--
-- APLICAR ANTES DO DEPLOY: ocorrencias_viagens não tem lista branca no
-- cloudStore; a chave `videos` sem a coluna derruba o lote com PGRST204.
-- =============================================================================

alter table ocorrencias_viagens add column if not exists videos jsonb default '[]'::jsonb;

comment on column ocorrencias_viagens.videos is
  'URLs públicas dos vídeos de evidência (bucket evidencias-videos, pasta ocoper/). 7.29.0, migration 109.';
