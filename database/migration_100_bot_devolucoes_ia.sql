-- =============================================================================
-- Migration 100 - Bot de devolucoes no WhatsApp com IA (04/12/2026)
--
-- O motorista manda tudo de uma vez (audio, texto, fotos). O bot transcreve
-- os audios, a IA (Claude) le o relato e as fotos e monta o resumo.
--   solicitacao_relato  -> cada texto ou transcricao de audio do motorista,
--                          na ordem (so depois que ele pediu a devolucao)
--   ia_resultado        -> o que a IA entendeu na ultima leitura (diagnostico)
-- So objetos novos; RLS ligado e nenhuma policy, como as demais do bot.
-- =============================================================================

create table if not exists public.solicitacao_relato (
  id              bigint generated always as identity primary key,
  solicitacao_id  bigint not null references public.solicitacoes_devolucao(id) on delete cascade,
  tipo            text not null check (tipo in ('texto', 'audio', 'correcao')),
  texto           text not null,
  anexo_id        bigint,
  criado_em       timestamptz not null default now()
);
create index if not exists ix_relato_solicitacao on public.solicitacao_relato(solicitacao_id, id);
alter table public.solicitacao_relato enable row level security;

alter table public.solicitacoes_devolucao add column if not exists ia_resultado jsonb;

-- ROLLBACK:
-- drop table if exists public.solicitacao_relato;
-- alter table public.solicitacoes_devolucao drop column if exists ia_resultado;
