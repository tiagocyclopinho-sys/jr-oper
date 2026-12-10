-- =============================================================================
-- MIGRATION 106 - GRAFICOS DA TORRE DE CONTROLE (/tv) - 10/12/2026, 7.28.0
--
-- tv__series(): historico para os graficos da TV (so totais, sem nome de pessoa e
-- sem faturamento). tv_resumo() passa a devolver esse historico em dados.g; a pagina
-- antiga ignora a chave nova. So leitura: nao altera tabela nem criterio existente.
-- Pode rodar mais de uma vez. Depende da migration 105.
-- =============================================================================

create or replace function public.tv__series() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  agora timestamp := now() at time zone 'America/Sao_Paulo';
  hoje  date := agora::date;
  am    integer := extract(year from agora)::int * 100 + extract(month from agora)::int;
  amf   integer;   -- mes do fechamento 26 a 25 (corte)
  per   text;
  env   bigint;
  g_rota jsonb; g_frota jsonb; g_sac jsonb; g_cd jsonb; g_he jsonb; g_metas jsonb;
begin
  amf := case when extract(day from agora) < 26 then am when am % 100 = 12 then am + 89 else am + 1 end;

  -- 1) ROTA: saidas por dia, retorno dentro da previsao da escala, retornos previstos
  with v as (
    select coalesce(cv.setor, '') setor, cv.status_viagem st, nullif(cv.hora_saida, '') hs,
           case when cv.data_saida ~ '^\d{4}-\d{2}-\d{2}' then left(cv.data_saida, 10)::date end ds,
           case when cv.data_retorno ~ '^\d{4}-\d{2}-\d{2}' then left(cv.data_retorno, 10)::date end dr,
           case when cv.hora_retorno ~ '^([01]?\d|2[0-3]):[0-5]\d' then substring(cv.hora_retorno from '^\d{1,2}:\d{2}')::time end hr,
           (select e.previsao_retorno from escala_linhas e
             where e.viagem_id = cv.id and coalesce(e.is_deleted, false) = false order by e.id desc limit 1) prev
      from controle_viagens cv
     where coalesce(cv.is_deleted, false) = false and coalesce(cv.status_viagem, '') <> 'ADIADA'
  ), dias as (select g::date d from generate_series(hoje - 13, hoje, interval '1 day') g)
  select jsonb_build_object(
    'saidas', (select jsonb_agg(jsonb_build_object('d', d,
        'f', (select count(*) from v where ds = d and hs is not null and setor = 'FRIO'),
        's', (select count(*) from v where ds = d and hs is not null and setor = 'SECO'),
        'o', (select count(*) from v where ds = d and hs is not null and setor not in ('FRIO', 'SECO'))) order by d) from dias),
    'prazo', (select jsonb_agg(jsonb_build_object('d', d,
        'n',  (select count(*) from v where dr = d and hr is not null and prev is not null),
        'ok', (select count(*) from v where dr = d and hr is not null and prev is not null and dr + hr <= prev)) order by d) from dias),
    'prox', coalesce((select jsonb_agg(x order by x.d nulls last) from (
        select prev::date d, count(*) n from v where hs is not null and dr is null and ds <= hoje
           and st in ('EM ANDAMENTO', 'EM ANDAMENTO (PALMAS)', 'EM RETORNO') group by 1) x), '[]'),
    'motivos', coalesce((select jsonb_agg(x order by x.n desc) from (
        select coalesce(nullif(motivo_resumido, ''), 'SEM MOTIVO') k, count(*) n from ocorrencias_rota
         where coalesce(is_deleted, false) = false and criado_em >= hoje - 60
           and coalesce(tipo_ocorrencia, '') !~* 'CONDUTA|FALTA' and coalesce(motivo_resumido, '') !~* 'CONDUTA|FALTA'
         group by 1 order by 2 desc limit 5) x), '[]')
  ) into g_rota;

  -- 2) FROTA: veiculos parados em cada dia e tipos de parada
  with r as (select placa, coalesce(nullif(tipo_os, ''), 'SEM TIPO') tipo, data_parada, data_liberacao from retencoes_frota
              where coalesce(is_deleted, false) = false and status in ('RETIDO', 'LIBERADO'))
  select jsonb_build_object(
    'dias', (select jsonb_agg(jsonb_build_object('d', g::date, 'n', (select count(distinct placa) from r
        where data_parada <= g::date and (data_liberacao is null or data_liberacao > g::date))) order by g)
        from generate_series(hoje - 29, hoje, interval '1 day') g),
    'tipos', coalesce((select jsonb_agg(x order by x.n desc) from (
        select tipo k, count(*) n from r where data_parada >= hoje - 60 group by 1 order by 2 desc limit 6) x), '[]')
  ) into g_frota;

  -- 3) S.A.C.: entrada x conclusao por dia, tipo de erro e causa raiz (30 dias)
  with o as (select criado_em::date ab, case when status_gestao = 'CONCLUIDO' then data_acao_gestor::date end co,
                    coalesce(nullif(tipo_erro, ''), 'EM ANÁLISE') erro, coalesce(nullif(motivo_real_causa_raiz, ''), 'EM ANÁLISE') causa
               from ocorrencias_devolucao where coalesce(is_deleted, false) = false)
  select jsonb_build_object(
    'dias', (select jsonb_agg(jsonb_build_object('d', g::date, 'ab', (select count(*) from o where ab = g::date),
        'co', (select count(*) from o where co = g::date)) order by g) from generate_series(hoje - 13, hoje, interval '1 day') g),
    'erro',  coalesce((select jsonb_agg(x order by x.n desc) from (select erro k, count(*) n from o where ab >= hoje - 30 group by 1 order by 2 desc limit 7) x), '[]'),
    'causa', coalesce((select jsonb_agg(x order by x.n desc) from (select causa k, count(*) n from o where ab >= hoje - 30 group by 1 order by 2 desc limit 7) x), '[]')
  ) into g_sac;

  -- 4) CD: resumo diario por turno
  select jsonb_build_object('dias', coalesce(jsonb_agg(x order by x.d), '[]')) into g_cd from (
    select data d, round(coalesce(sum(exp_peso_kg) filter (where turno like '1%'), 0) / 1000, 1) e1,
           round(coalesce(sum(exp_peso_kg) filter (where turno like '2%'), 0) / 1000, 1) e2,
           round(coalesce(sum(exp_peso_kg) filter (where turno = 'SECO'), 0) / 1000, 1) es,
           round(coalesce(sum(rec_peso_kg), 0) / 1000, 1) r, coalesce(sum(exp_cargas_previstas), 0) cp,
           coalesce(sum(exp_cargas_realizadas), 0) cr
      from vw_bi_resumo_diario_cd where data between hoje - 16 and hoje group by 1) x;

  -- 5) HORA EXTRA E BANCO: so totais da operacao
  select id, periodo into env, per from bh_envios where substituido = false order by recebido_em desc limit 1;
  if env is not null then
    with p as (
      select e.dia_ref, upper(trim(regexp_replace(s.nome, '\s+', ' ', 'g'))) nome, sum(coalesce(s.positivas, 0) + coalesce(s.negativas, 0)) saldo
        from bh_envios e join bh_saldos s on s.envio_id = e.id
       where e.substituido = false and e.periodo = per and tv__setor_he(s.departamento) is not null group by 1, 2
    ), q as (select distinct upper(trim(regexp_replace(nome, '\s+', ' ', 'g'))) nome from bh_saldos where envio_id = env and tv__setor_he(departamento) is not null)
    select jsonb_build_object(
      'banco', coalesce((select jsonb_agg(x order by x.d) from (select dia_ref d, round(sum(greatest(saldo, 0)), 1) n from p group by 1) x), '[]'),
      'h55', coalesce((select jsonb_agg(x order by x.d) from (select h.dia d, round(sum(coalesce(h.he55, 0)), 1) n from bh_he_dia h
          join q on q.nome = upper(trim(regexp_replace(h.nome, '\s+', ' ', 'g'))) where h.envio_id = env and coalesce(h.he55, 0) > 0 group by 1) x), '[]')
    ) into g_he;
  end if;

  -- 6) METAS: corte e ocioso por dia no mes; seis meses dos indicadores. Devolucao so em % e em notas, nunca em R$.
  with q as (select * from vo_quadros where ano_mes in (am, amf)),
  m as (select extract(year from g)::int * 100 + extract(month from g)::int mes from generate_series(date_trunc('month', hoje) - interval '5 months', hoje, interval '1 month') g),
  i as (select * from vo_indicadores where ano_mes in (select mes from m))
  select jsonb_build_object(
    'corte', coalesce((select jsonb_agg(jsonb_build_object('d', rotulo, 'n', round(valor)) order by rotulo) from q where ano_mes = amf and secao = 'cortes' and quadro = 'dia'), '[]'),
    'ocioso', coalesce((select jsonb_agg(jsonb_build_object('d', rotulo, 'n', round(valor)) order by rotulo) from q where ano_mes = am and secao = 'rastreamento' and quadro = 'ocioso_dia'), '[]'),
    'dev', coalesce((select jsonb_agg(x order by x.n desc) from (select rotulo k, valor2 n from q where ano_mes = am and secao = 'devolucao' and quadro = 'motivo' and valor2 > 0 order by valor2 desc limit 6) x), '[]'),
    'meses', (select jsonb_agg(jsonb_build_object('m', mes,
        'corte', (select round(max(valor_atual)) from i where ano_mes = mes and secao = 'cortes' and indicador = 'valor'),
        'dev', (select max(valor_atual) from i where ano_mes = mes and secao = 'devolucao' and indicador = 'pct_dev_fat'),
        'oci', (select max(valor) from vo_quadros where ano_mes = mes and secao = 'rastreamento' and quadro = 'motivo' and rotulo ilike '%OCIOSO%'),
        'ide', (select 1 - max(valor_atual) filter (where indicador = 'sem_vinculo') / nullif(max(valor_atual) filter (where indicador = 'ocorrencias'), 0)
                  from i where ano_mes = mes and secao = 'rastreamento')) order by mes) from m)
  ) into g_metas;

  return jsonb_build_object('rota', g_rota, 'frota', g_frota, 'sac', g_sac, 'cd', g_cd, 'he', g_he, 'metas', g_metas);
end $$;
revoke all on function public.tv__series() from public, anon, authenticated;

create or replace function public.tv_resumo(p_token text) returns jsonb
language plpgsql volatile security definer set search_path = public, extensions as $$
declare t tv_dispositivos; g jsonb;
begin
  select * into t from tv_dispositivos where token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex');
  if t.id is null or t.situacao = 'CANCELADA' then return jsonb_build_object('situacao', 'CANCELADA'); end if;
  if t.situacao = 'AGUARDANDO' then
    if t.criado_em < now() - interval '30 minutes' then return jsonb_build_object('situacao', 'CANCELADA'); end if;
    return jsonb_build_object('situacao', 'AGUARDANDO');
  end if;
  update tv_dispositivos set ultimo_acesso = now() where id = t.id;
  -- se o historico falhar, a TV continua com os numeros do momento
  begin g := tv__series(); exception when others then g := null; end;
  return jsonb_build_object('situacao', 'LIBERADA', 'nome', t.nome, 'telas', t.telas, 'segundos', t.segundos,
    'dados', tv__dados() || jsonb_build_object('g', g));
end $$;
