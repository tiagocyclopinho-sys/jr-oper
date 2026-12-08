-- =============================================================================
-- MIGRATION 102 - BOT DE DEVOLUCOES: CARGA, EDICAO NO PAINEL E APROVAR (08/12/2026)
--
-- Pedido do Tiago (08/12):
--   1. o numero da CARGA passa a ser obrigatorio na solicitacao do WhatsApp;
--   2. o assistente do SAC corrige os dados no proprio painel;
--   3. "Aprovar" abre a Devolucao SAC do JR-Oper ja preenchida e, ao registrar,
--      a DEV volta sozinha para a solicitacao (sem digitar "DEV 149").
--
-- carga_numero  : numero da carga (Largada / controle_viagens.carga)
-- ocorrencia_id : id da ocorrencias_devolucao criada a partir da solicitacao
--
-- bot_cargas_do_motorista: cargas recentes do motorista na Largada, para o bot
-- sugerir ("A carga e a 45714?"). Na Largada cada motorista tem ~1 carga por
-- dia (414 viagens / 30 dias em 08/12). Cargas que nao sao so numeros
-- ("08122026 BOI BRASIL" = entrada de produtos) ficam de fora.
-- =============================================================================

alter table public.solicitacoes_devolucao
  add column if not exists carga_numero text,
  add column if not exists ocorrencia_id text;

create or replace function public.bot_norm_nome(p text)
returns text language sql immutable as $$
  select upper(regexp_replace(trim(translate(coalesce(p, ''),
    'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ',
    'aaaaaeeeeiiiiooooouuuucAAAAAEEEEIIIIOOOOOUUUUC')), '\s+', ' ', 'g'))
$$;

create or replace function public.bot_cargas_do_motorista(p_nome text, p_dias int default 2)
returns table (carga text, rota text, placa text, data_saida text)
language sql stable security definer set search_path = public as $$
  select distinct on (v.carga) v.carga, v.rota, v.placa, v.data_saida
  from controle_viagens v
  where not coalesce(v.is_deleted, false)
    and v.carga ~ '^\d{3,10}$'
    and public.bot_norm_nome(v.motorista) = public.bot_norm_nome(p_nome)
    and v.data_saida >= to_char((now() at time zone 'America/Sao_Paulo')::date - greatest(p_dias, 0), 'YYYY-MM-DD')
  order by v.carga, v.data_saida desc
$$;

create or replace function public.bot_carga_info(p_carga text)
returns table (carga text, rota text, placa text, motorista text, data_saida text)
language sql stable security definer set search_path = public as $$
  select v.carga, v.rota, v.placa, v.motorista, v.data_saida
  from controle_viagens v
  where not coalesce(v.is_deleted, false) and trim(v.carga) = trim(p_carga)
  order by v.data_saida desc nulls last, v.criado_em desc
  limit 1
$$;

revoke all on function public.bot_cargas_do_motorista(text, int) from public, anon, authenticated;
revoke all on function public.bot_carga_info(text) from public, anon, authenticated;
