-- =============================================================================
-- MIGRATION 103 - LEITURA DA NF COM IA NA DEVOLUCAO SAC (08/12/2026)
--
-- Pedido do Tiago (08/12): na abertura da Devolucao SAC, "Anexar NF" (PDF ou
-- foto da DANFE) e o JR-Oper deixa a devolucao pre-preenchida (cliente,
-- carga, NF e itens com quantidade e valor), esperando o Registrar. O que mais
-- pesa e nota com muitos itens: digitar um por um gera erro.
--
-- A Edge Function ler-nf manda o arquivo para a IA (Claude Sonnet 5.5, mesma
-- chave ANTHROPIC_API_KEY do bot) e grava aqui uma linha por leitura:
-- auditoria, custo (tokens) e o teto diario (a funcao recusa acima de
-- LIMITE_DIA leituras no dia, contra abuso: a chave publica do app e publica).
-- Nao guarda o arquivo nem os itens: so o resumo.
-- =============================================================================

create table if not exists public.nf_leituras (
  id          bigserial primary key,
  criado_em   timestamptz not null default now(),
  usuario     text,
  tipo        text,          -- application/pdf, image/jpeg ...
  bytes       integer,
  nota_fiscal text,
  cliente     text,
  itens       integer,
  ok          boolean not null default false,
  erro        text,
  tokens_in   integer,
  tokens_out  integer,
  ms          integer
);

create index if not exists nf_leituras_criado_em_idx on public.nf_leituras (criado_em);

-- So a funcao (chave de servico) le e grava. Sem politicas = anon nao ve nada.
alter table public.nf_leituras enable row level security;
