-- =============================================================================
-- MIGRATION 111 - KM DOS CARROS PELO HODOMETRO DO SOFIT - 16/12/2026
--
-- Pedido do Tiago: no Acompanhamento de despesas da Visao Operacao, custo
-- (despesa de cartao + combustivel) por km de gerente, gerente com a equipe e
-- supervisor. O Power BI nao tem km; o Sofit tem o hodometro em cada abastecimento.
--
-- - vo_abast_sofit: cada abastecimento do Sofit (REL-001181 + hodometro).
-- - A tarefa do Sofit no PC do Tiago (sofit.ps1) envia o mes por
--   sofit_abast_gravar(token, de, ate, linhas). O token fica so no PC (DPAPI);
--   aqui fica o sha256 dele. Nada mais e liberado para a chave publica.
-- - O km de cada pessoa e calculado na sync-custo-gestao (quadros pessoa_km e
--   equipe_km da secao custo_gestao).
-- =============================================================================

create table if not exists public.vo_abast_sofit (
  despesa       text primary key,           -- DES-xxxxx / SAI-xxxxx do Sofit
  placa         text not null,
  data          timestamp not null,         -- horario de Brasilia, como no Sofit
  item          text,
  litros        numeric,
  valor         numeric,
  odometro      integer,
  atualizado_em timestamptz not null default now()
);
create index if not exists vo_abast_sofit_placa_data on public.vo_abast_sofit (placa, data);
alter table public.vo_abast_sofit enable row level security;
revoke all on public.vo_abast_sofit from anon, authenticated;

create table if not exists public.vo_chave_envio (
  nome      text primary key,
  hash      text not null,                  -- sha256 (hex) do token
  criado_em timestamptz not null default now()
);
alter table public.vo_chave_envio enable row level security;
revoke all on public.vo_chave_envio from anon, authenticated;

insert into public.vo_chave_envio (nome, hash)
values ('sofit_km', 'e8acbf4a64d9321f27f549a5fb97996122f9414a2b4bc89dc4f9eb4c3a97676e')
on conflict (nome) do update set hash = excluded.hash, criado_em = now();

create or replace function public.sofit_abast_gravar(p_token text, p_de date, p_ate date, p_linhas jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  n int;
begin
  if p_token is null or encode(extensions.digest(p_token, 'sha256'), 'hex')
       is distinct from (select hash from vo_chave_envio where nome = 'sofit_km') then
    raise exception 'nao autorizado';
  end if;
  if p_de is null or p_ate is null or p_ate < p_de or p_ate - p_de > 62
     or jsonb_typeof(p_linhas) <> 'array' or jsonb_array_length(p_linhas) > 5000 then
    raise exception 'lote invalido';
  end if;
  -- lote vazio nunca apaga o mes (Sofit fora do ar devolve zero linhas)
  if jsonb_array_length(p_linhas) = 0 then
    return jsonb_build_object('ok', true, 'linhas', 0);
  end if;

  -- o que saiu do Sofit no periodo sai daqui tambem
  delete from vo_abast_sofit s
   where s.data >= p_de and s.data < p_ate + 1
     and not exists (select 1 from jsonb_array_elements(p_linhas) x where x->>'despesa' = s.despesa);

  insert into vo_abast_sofit (despesa, placa, data, item, litros, valor, odometro, atualizado_em)
  select x->>'despesa', upper(trim(x->>'placa')), (x->>'data')::timestamp, x->>'item',
         nullif(x->>'litros', '')::numeric, nullif(x->>'valor', '')::numeric, nullif(x->>'odometro', '')::integer, now()
    from jsonb_array_elements(p_linhas) x
   where coalesce(x->>'despesa', '') <> '' and coalesce(trim(x->>'placa'), '') <> '' and coalesce(x->>'data', '') <> ''
  on conflict (despesa) do update
     set placa = excluded.placa, data = excluded.data, item = excluded.item, litros = excluded.litros,
         valor = excluded.valor, odometro = excluded.odometro, atualizado_em = now();
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'linhas', n);
end $$;

revoke all on function public.sofit_abast_gravar(text, date, date, jsonb) from public;
grant execute on function public.sofit_abast_gravar(text, date, date, jsonb) to anon, authenticated;
