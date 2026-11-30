-- =============================================================================
-- Migration 90 - Acerto: aba Folgas e Faltas (28/11/2026, 7.13.0)
--
-- O Victor decide no /acerto se cada falta (Oc. Operacional, motivo FALTA
-- MOTORISTA / FALTA AJUDANTE) e cada folga (Escala) do mes e DESCONTADA ou
-- ABONADA (decisao do Tiago em 28/11: no /acerto, nao na aba principal). Os dias
-- de cada item sao calculados na tela (js/acertoAusencias.js, mesma regra do
-- gerador da planilha). A decisao alimenta o calculo a partir de dez/26
-- (parametro AUSENCIAS_APP_DESDE = 202612):
--   dias do mes = base (30, ou desde a admissao) - dias descontados;
--   garantido = t garantida do perfil x dias / 30;
--   falta descontada = +1 em Prazo Rota (e em Pontualidade, se ajudante).
-- Em nov/26 o calculo segue a planilha (dias e requisitos digitados la).
--
--   acerto_ausencias       decisao por item do mes (origem = FALTA:<id> / FOLGA:<id>)
--   acerto_pessoa_mes      + dias_manual (ajuste de dias na tela, ex.: novato)
-- =============================================================================

create table if not exists public.acerto_ausencias (
  mes text not null check (mes ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  origem text not null check (origem ~ '^(FALTA|FOLGA):\d+$'),
  funcao text check (funcao in ('MOTORISTA', 'AJUDANTE')),
  pessoa_id integer,
  status text not null check (status in ('DESCONTADO', 'ABONADO')),
  obs text,
  alterado_por text,
  alterado_em timestamptz not null default now(),
  primary key (mes, origem)
);
alter table public.acerto_ausencias enable row level security;
revoke all on public.acerto_ausencias from anon, authenticated;

alter table public.acerto_pessoa_mes add column if not exists dias_manual numeric;

insert into public.acerto_regras (tipo, chave, vigencia, dados, alterado_por) values
  ('parametro', 'AUSENCIAS_APP_DESDE', '2026-01', '{"valor":202612,"rotulo":"Folgas e Faltas do /acerto valem no calculo a partir do mes (AAAAMM); antes, dias e requisitos da planilha"}', 'Carga inicial (28/11/2026)')
on conflict do nothing;

create or replace function public.acerto_salvar_ausencia(p_token text, p_mes text, p_origem text, p_funcao text, p_pessoa_id integer, p_status text, p_obs text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  u public.acerto_usuarios := public.acerto__usuario(p_token);
  antes jsonb;
begin
  if u.papel not in ('ADMIN', 'EDITOR') then raise exception 'SEM_PERMISSAO'; end if;
  perform public.acerto__mes_aberto(p_mes);
  if p_origem !~ '^(FALTA|FOLGA):\d+$' or p_status not in ('DESCONTADO', 'ABONADO') then raise exception 'DADOS_INVALIDOS'; end if;
  select to_jsonb(x) into antes from public.acerto_ausencias x where mes = p_mes and origem = p_origem;
  insert into public.acerto_ausencias (mes, origem, funcao, pessoa_id, status, obs, alterado_por, alterado_em)
  values (p_mes, p_origem, p_funcao, p_pessoa_id, p_status, nullif(trim(coalesce(p_obs, '')), ''), u.nome, now())
  on conflict (mes, origem) do update set funcao = excluded.funcao, pessoa_id = excluded.pessoa_id, status = excluded.status,
    obs = excluded.obs, alterado_por = excluded.alterado_por, alterado_em = now();
  insert into public.acerto_log (usuario, acao, tipo, chave, vigencia, antes, depois)
  values (u.nome, 'AUSENCIA', 'ausencia', p_origem, p_mes, antes, jsonb_build_object('status', p_status, 'obs', p_obs, 'pessoa', p_funcao || ':' || p_pessoa_id));
  return json_build_object('ok', true);
end $$;

create or replace function public.acerto_salvar_dias(p_token text, p_mes text, p_funcao text, p_pessoa_id integer, p_dias numeric) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare u public.acerto_usuarios := public.acerto__usuario(p_token);
begin
  if u.papel not in ('ADMIN', 'EDITOR') then raise exception 'SEM_PERMISSAO'; end if;
  perform public.acerto__mes_aberto(p_mes);
  if p_funcao not in ('MOTORISTA', 'AJUDANTE') or (p_dias is not null and (p_dias < 0 or p_dias > 31)) then raise exception 'DADOS_INVALIDOS'; end if;
  insert into public.acerto_pessoa_mes (mes, funcao, pessoa_id, dias_manual, alterado_por, alterado_em)
  values (p_mes, p_funcao, p_pessoa_id, p_dias, u.nome, now())
  on conflict (mes, funcao, pessoa_id) do update set dias_manual = excluded.dias_manual, alterado_por = excluded.alterado_por, alterado_em = now();
  insert into public.acerto_log (usuario, acao, tipo, chave, vigencia, depois)
  values (u.nome, 'DIAS', 'pessoa_mes', p_funcao || ':' || p_pessoa_id, p_mes, jsonb_build_object('dias_manual', p_dias));
  return json_build_object('ok', true);
end $$;

-- Os dados da aba (faltas, folgas, viagens para achar os dias e as decisoes)
-- vem numa chamada separada, para nao pesar a do calculo.
create or replace function public.acerto_dados_ausencias(p_token text, p_mes text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  u public.acerto_usuarios := public.acerto__usuario(p_token);
  ini date; fim date;
begin
  if p_mes !~ '^\d{4}-(0[1-9]|1[0-2])$' then raise exception 'MES_INVALIDO'; end if;
  fim := (p_mes || '-25')::date;
  ini := ((p_mes || '-01')::date - interval '1 month')::date + 25;
  return json_build_object(
    'ini', ini, 'fim', fim,
    'faltas', coalesce((select json_agg(json_build_object('id', id, 'data', data, 'carga', carga, 'rota', rota, 'funcionario', funcionario,
        'funcao', funcao, 'motivo', motivo, 'causa', causa, 'ocorrencia', ocorrencia, 'acao', acao))
      from public.ocorrencias_viagens where not coalesce(is_deleted, false) and upper(motivo) in ('FALTA MOTORISTA', 'FALTA AJUDANTE')
        and criado_em >= ini - 45), '[]'),
    'folgas', coalesce((select json_agg(json_build_object('id', id, 'colaborador_nome', colaborador_nome, 'colaborador_tipo', colaborador_tipo,
        'categoria', categoria, 'motivo', motivo, 'data_inicio', data_inicio, 'data_fim', data_fim, 'parecer', parecer, 'tratamento', tratamento,
        'aprovado_por', aprovado_por))
      from public.escala_folgas where not coalesce(is_deleted, false) and data_inicio <= fim and data_fim >= ini
        and coalesce(parecer, '') not in ('NEGADO', 'CANCELADO')), '[]'),
    'viagens', coalesce((select json_agg(json_build_object('carga', carga, 'motorista', motorista, 'ajudante', ajudante, 'ajudante_2', ajudante_2,
        'data_saida', data_saida, 'data_retorno', data_retorno))
      from public.controle_viagens where not coalesce(is_deleted, false) and criado_em >= ini - 60), '[]'),
    'decisoes', coalesce((select json_agg(json_build_object('origem', origem, 'funcao', funcao, 'pessoa_id', pessoa_id, 'status', status, 'obs', obs,
        'alterado_por', alterado_por, 'alterado_em', alterado_em)) from public.acerto_ausencias where mes = p_mes), '[]'),
    'dias_manual', coalesce((select json_agg(json_build_object('funcao', funcao, 'pessoa_id', pessoa_id, 'dias', dias_manual))
      from public.acerto_pessoa_mes where mes = p_mes and dias_manual is not null), '[]'),
    'admissoes', coalesce((select json_agg(json_build_object('id', id, 'data_admissao', data_admissao)) from public.motoristas
      where data_admissao is not null and data_admissao > ini), '[]')
  );
end $$;

revoke all on function public.acerto_salvar_ausencia(text, text, text, text, integer, text, text), public.acerto_salvar_dias(text, text, text, integer, numeric),
  public.acerto_dados_ausencias(text, text) from public;
grant execute on function public.acerto_salvar_ausencia(text, text, text, text, integer, text, text), public.acerto_salvar_dias(text, text, text, integer, numeric),
  public.acerto_dados_ausencias(text, text) to anon, authenticated;
