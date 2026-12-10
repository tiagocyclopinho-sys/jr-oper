-- =============================================================================
-- MIGRATION 105 - TORRE DE CONTROLE NA TV (/tv) - 10/12/2026, 7.27.0
--
-- A TV nao le tabela nenhuma: recebe de tv_resumo() um resumo pronto, de poucos
-- KB, a cada 5 minutos. So numeros: nada de hora extra por nome, conduta, falta
-- ou valor por pessoa (decisao do Tiago em 10/12/2026).
--
-- Acesso: a TV mostra um codigo (tv_solicitar); quem e ADMIN ou GESTOR no JR-Oper
-- libera pelo celular em /tv/liberar (login do JR-Oper, o mesmo do painel do SAC:
-- painel_sac_entrar, com bloqueio apos 5 erros). Pode cancelar a TV a qualquer hora.
--
-- Nao altera nenhuma tabela existente. Pode rodar mais de uma vez.
-- =============================================================================

create table if not exists public.tv_dispositivos (
  id            bigint generated always as identity primary key,
  codigo        text,                       -- so enquanto aguarda
  token_hash    text not null unique,
  nome          text,
  telas         text[] not null default array['rota','frota','sac','cd','he','metas'],
  segundos      integer not null default 25 check (segundos between 10 and 300),
  situacao      text not null default 'AGUARDANDO' check (situacao in ('AGUARDANDO','LIBERADA','CANCELADA')),
  criado_em     timestamptz not null default now(),
  liberado_em   timestamptz,
  liberado_por  text,
  ultimo_acesso timestamptz
);
create unique index if not exists tv_dispositivos_codigo_idx on public.tv_dispositivos (codigo) where situacao = 'AGUARDANDO';
alter table public.tv_dispositivos enable row level security;
revoke all on public.tv_dispositivos from anon, authenticated;

-- ---------------------------------------------------------------- apoio
-- Horas uteis: seg a sex, sem feriados nacionais, dia inteiro (igual a horasUteis
-- de js/visaoOperacao.js; ao incluir feriado la, incluir aqui).
create or replace function public.tv__horas_uteis(p_ini timestamp, p_fim timestamp) returns numeric
language sql immutable set search_path = public as $$
  select coalesce(round(sum(extract(epoch from least(p_fim, d + interval '1 day') - greatest(p_ini, d)) / 3600)::numeric, 1), 0)
    from generate_series(date_trunc('day', p_ini), p_fim, interval '1 day') d
   where p_ini < p_fim and d < p_fim
     and extract(isodow from d) < 6
     and d::date <> all (array['2026-09-07','2026-10-12','2026-11-02','2026-11-15','2026-11-20','2026-12-25',
       '2027-01-01','2027-03-26','2027-04-21','2027-05-01','2027-09-07','2027-10-12','2027-11-02','2027-11-15','2027-11-20','2027-12-25']::date[])
$$;

-- Departamento do RH -> setor da operacao (igual a setorOper de js/bancoHoras.js)
create or replace function public.tv__setor_he(p text) returns text
language sql immutable set search_path = public as $$
  select case
    when s ~ 'CARREGAMENTO FRIOS' then case when s ~ '1\s*TURNO' then 'Frios 1º turno' else 'Frios 2º turno' end
    when s ~ 'CARREGAMENTO SECOS' then 'Secos'
    when s ~ 'PATIO' then 'Pátio'
    when s ~ 'PORTARIA' then 'Portaria'
    when s ~ 'LOGISTICA' then 'Logística'
    when s ~ 'MANUTENCAO' then 'Manutenção' end
  from (select translate(upper(coalesce(p, '')), 'ÁÀÂÃÉÊÍÓÔÕÚÇ', 'AAAAEEIOOOUC') s) x
$$;

-- ---------------------------------------------------------------- resumo
create or replace function public.tv__dados() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  agora timestamp := now() at time zone 'America/Sao_Paulo';
  hoje  date := agora::date;
  am    integer := extract(year from agora)::int * 100 + extract(month from agora)::int;
  amf   integer;   -- mes do fechamento 26 a 25 (corte)
  env   record;
  r_rota jsonb; r_frota jsonb; r_sac jsonb; r_cd jsonb; r_he jsonb; r_metas jsonb;
begin
  amf := case when extract(day from agora) < 26 then am when am % 100 = 12 then am + 89 else am + 1 end;

  -- 1) ROTA. Em rota = os status em aberto do app (VG_STATUS_EM_ABERTO), com saida e sem retorno.
  with v as (
    select cv.id, cv.carga, cv.rota, cv.placa, cv.motorista, cv.status_viagem,
           case when cv.data_saida ~ '^\d{4}-\d{2}-\d{2}' then left(cv.data_saida, 10)::date end d_saida,
           nullif(cv.hora_saida, '') hs,
           case when cv.data_retorno ~ '^\d{4}-\d{2}-\d{2}' then left(cv.data_retorno, 10)::date end d_ret,
           (select e.previsao_retorno from escala_linhas e
             where e.viagem_id = cv.id and coalesce(e.is_deleted, false) = false order by e.id desc limit 1) prev
      from controle_viagens cv
     where coalesce(cv.is_deleted, false) = false and coalesce(cv.status_viagem, '') <> 'ADIADA'
  ), ab as (
    select * from v where hs is not null and d_ret is null and d_saida <= hoje
       and status_viagem in ('EM ANDAMENTO', 'EM ANDAMENTO (PALMAS)', 'EM RETORNO')
  )
  select jsonb_build_object(
    'programadas_hoje', (select count(*) from v where d_saida = hoje),
    'sairam_hoje',      (select count(*) from v where d_saida = hoje and hs is not null),
    'aguardando',       (select count(*) from v where d_saida = hoje and hs is null),
    'retornaram_hoje',  (select count(*) from v where d_ret = hoje),
    'em_rota',          (select count(*) from ab),
    'atrasadas',        (select count(*) from ab where prev < agora),
    'sem_retorno',      (select count(*) from v where hs is not null and d_ret is null and d_saida < hoje
                           and coalesce(status_viagem, '') in ('REENTREGA', 'FINALIZADO')),
    'lista', coalesce((select jsonb_agg(x order by x.prev nulls last) from (
        select rota, placa, initcap(split_part(motorista, ' ', 1)) motorista, d_saida saida, hs, prev, (prev < agora) atrasada
          from ab order by prev nulls last limit 9) x), '[]'),
    'ocorrencias', coalesce((select jsonb_agg(x order by x.parado desc, x.h desc) from (
        select numero_protocolo p, veiculo_placa placa, rota_nome rota, motivo_resumido motivo, coalesce(veiculo_parado, false) parado,
               floor(extract(epoch from agora - criado_em) / 3600)::int h
          from ocorrencias_rota
         where coalesce(is_deleted, false) = false and status <> 'RESOLVIDO'
           and coalesce(tipo_ocorrencia, '') !~* 'CONDUTA|FALTA' and coalesce(motivo_resumido, '') !~* 'CONDUTA|FALTA'
         order by 5 desc, criado_em limit 6) x), '[]'),
    'reentregas', (select count(*) from reentregas_rota where coalesce(is_deleted, false) = false
                    and coalesce(status, '') not in ('REALIZADA', 'CANCELADA'))
  ) into r_rota;

  -- 2) FROTA: so veiculo de entrega ativo (fora passeio, utilitario, carreta, cavalo e rota fixa)
  with f as (
    select placa, coalesce(setor, '-') setor from veiculos
     where coalesce(is_deleted, false) = false and coalesce(ativo, true) and coalesce(situacao, 'Ativo') = 'Ativo'
       and coalesce(uso_escala, 'ROTA') = 'ROTA'
       and upper(coalesce(tipo, '')) not in ('PASSEIO', 'UTILITARIO', 'CARRETA', 'CAVALO')
  ), ret as (
    select placa, tipo_os, local, data_parada, data_previsao, greatest(hoje - data_parada, 0) dias
      from retencoes_frota where coalesce(is_deleted, false) = false and status = 'RETIDO'
  ), rota as (
    select placa, max(left(data_saida, 10)) saida from controle_viagens
     where coalesce(is_deleted, false) = false and coalesce(hora_saida, '') <> '' and coalesce(data_retorno, '') = ''
       and data_saida ~ '^\d{4}-\d{2}-\d{2}' and left(data_saida, 10)::date <= hoje
       and status_viagem in ('EM ANDAMENTO', 'EM ANDAMENTO (PALMAS)', 'EM RETORNO') group by placa
  ), s as (
    select f.*, case when exists (select 1 from ret where ret.placa = f.placa) then 'retido'
                     when exists (select 1 from rota where rota.placa = f.placa) then 'rota' else 'livre' end sit from f
  )
  select jsonb_build_object(
    'total', (select count(*) from s), 'retidos', (select count(*) from s where sit = 'retido'),
    'em_rota', (select count(*) from s where sit = 'rota'), 'livres', (select count(*) from s where sit = 'livre'),
    'setores', coalesce((select jsonb_agg(x order by x.setor) from (
        select setor, count(*) total, count(*) filter (where sit = 'livre') livres, count(*) filter (where sit = 'rota') em_rota,
               count(*) filter (where sit = 'retido') retidos from s group by setor) x), '[]'),
    'lista', coalesce((select jsonb_agg(x order by x.dias desc) from (
        select placa, coalesce(tipo_os, 'SEM TIPO') tipo, local, data_parada, data_previsao prev, dias,
               (data_previsao < hoje) vencida from ret order by dias desc limit 8) x), '[]'),
    'agendadas', coalesce((select jsonb_agg(x order by x.dia) from (
        select placa, coalesce(tipo_os, 'PREVENTIVA') tipo, local, coalesce(data_parada_prevista, data_parada) dia
          from retencoes_frota where coalesce(is_deleted, false) = false and status = 'AGENDADO'
         order by 4 limit 5) x), '[]'),
    'a_validar', (select count(*) from retencoes_frota where coalesce(is_deleted, false) = false and status = 'A_VALIDAR'),
    -- retido no sistema, mas com viagem iniciada depois da parada: registro a conferir
    'retido_rodando', coalesce((select jsonb_agg(distinct ret.placa) from ret join rota on rota.placa = ret.placa
                                 where rota.saida::date > ret.data_parada), '[]')
  ) into r_frota;

  -- 3) S.A.C. Prazos em horas uteis: analise 24 h, gestor 48 h a partir da 1a analise.
  with o as (
    select d.id, d.numero_protocolo, d.rota_nome, d.tipo_erro, d.status_gestao, d.status_fechamento, d.criado_em,
           case when d.status_gestao = 'PENDENTE_GESTOR' then (
             select min(a.data_hora)::timestamp from audit_logs a
              where a.modulo = 'ocorrencias_devolucao' and a.acao = 'EDICAO_INVESTIGACAO' and a.registro_id::text = d.id::text) end analise
      from ocorrencias_devolucao d where coalesce(d.is_deleted, false) = false
  ), p as (
    select *, case when status_gestao = 'PENDENTE_GESTOR' then tv__horas_uteis(coalesce(analise, criado_em), agora)
                   when status_gestao = 'PENDENTE' then tv__horas_uteis(criado_em, agora) end h,
           case when status_gestao = 'PENDENTE_GESTOR' then 48 else 24 end prazo
      from o where status_gestao in ('PENDENTE', 'PENDENTE_GESTOR')
  )
  select jsonb_build_object(
    'abertas_hoje',    (select count(*) from o where criado_em::date = hoje),
    'em_analise',      (select count(*) from p where status_gestao = 'PENDENTE'),
    'analise_vencida', (select count(*) from p where status_gestao = 'PENDENTE' and h > prazo),
    'gestor',          (select count(*) from p where status_gestao = 'PENDENTE_GESTOR'),
    'gestor_vencida',  (select count(*) from p where status_gestao = 'PENDENTE_GESTOR' and h > prazo),
    'fisico',          (select count(*) from o where status_fechamento = 'PENDENTE_FISICO'),
    'lista', coalesce((select jsonb_agg(x order by x.passou desc) from (
        select numero_protocolo p, rota_nome rota, coalesce(nullif(tipo_erro, ''), 'Em análise') erro,
               case when status_gestao = 'PENDENTE' then 'Análise' else 'Gestor' end etapa, h, prazo, h - prazo passou
          from p order by h - prazo desc limit 8) x), '[]'),
    'dias', (select jsonb_agg(jsonb_build_object('d', g::date, 'n', (select count(*) from o where criado_em::date = g::date)) order by g)
               from generate_series(hoje - 9, hoje, interval '1 day') g)
  ) into r_sac;

  -- 4) CD: resumo diario de hoje e do ultimo dia util lancado; proxima escala
  with dias as (
    select distinct data from vw_bi_resumo_diario_cd where data between hoje - 7 and hoje - 1 order by data desc limit 1
  ), alvo as (select hoje d union select data from dias),
  t(turno, ordem) as (values ('1º TURNO - FRIO', 1), ('2º TURNO - FRIO', 2), ('SECO', 3)),
  prox as (select min(data_escala) d from escala_linhas where data_escala > hoje and coalesce(is_deleted, false) = false),
  el as (select e.* from escala_linhas e, prox where e.data_escala = prox.d and coalesce(e.is_deleted, false) = false)
  select jsonb_build_object(
    'dias', (select jsonb_agg(x order by x.d desc) from (
        select alvo.d, (select jsonb_agg(jsonb_build_object('turno', t.turno, 'ok', r.id is not null,
                 'ep', r.exp_cargas_previstas, 'er', r.exp_cargas_realizadas, 'ekg', r.exp_peso_kg,
                 'rp', r.rec_cargas_previstas, 'rr', r.rec_cargas_realizadas, 'rkg', r.rec_peso_kg) order by t.ordem)
               from t left join lateral (select * from vw_bi_resumo_diario_cd w where w.data = alvo.d and w.turno = t.turno limit 1) r on true) turnos
          from alvo) x),
    'escala', (select jsonb_build_object('d', (select d from prox), 'linhas', count(*),
        'sem_motorista', count(*) filter (where coalesce(trim(motorista), '') = ''),
        'sem_ajudante',  count(*) filter (where coalesce(trim(ajudante), '') = ''),
        'sem_placa',     count(*) filter (where coalesce(trim(placa), '') = ''),
        'retidas', coalesce(jsonb_agg(distinct placa) filter (where placa in (
            select placa from retencoes_frota where status = 'RETIDO' and coalesce(is_deleted, false) = false)), '[]')) from el),
    'trocas_hoje', (select count(*) from trocas_veiculos where data = hoje and coalesce(is_deleted, false) = false)
  ) into r_cd;

  -- 5) HORA EXTRA E BANCO: so por setor. Setor soma so saldo positivo; quem deve vai a parte.
  select id, periodo, dia_ref, recebido_em into env from bh_envios where substituido = false order by recebido_em desc limit 1;
  if env.id is not null then
    with p as (
      select upper(trim(regexp_replace(nome, '\s+', ' ', 'g'))) nome, tv__setor_he(max(departamento)) setor,
             sum(coalesce(positivas, 0) + coalesce(negativas, 0)) saldo
        from bh_saldos where envio_id = env.id group by 1
    ), h as (
      select upper(trim(regexp_replace(nome, '\s+', ' ', 'g'))) nome, sum(coalesce(he55, 0)) h55, sum(coalesce(he100, 0)) h100
        from bh_he_dia where envio_id = env.id group by 1
    ), s as (
      select p.setor, count(*) pessoas, sum(greatest(p.saldo, 0)) banco, sum(least(p.saldo, 0)) devendo,
             sum(coalesce(h.h55, 0)) h55, sum(coalesce(h.h100, 0)) h100
        from p left join h using (nome) where p.setor is not null group by 1
    )
    select jsonb_build_object('periodo', env.periodo, 'dia', env.dia_ref, 'setores', jsonb_agg(jsonb_build_object(
        'setor', setor, 'pessoas', pessoas, 'banco', round(banco::numeric, 2), 'devendo', round(devendo::numeric, 2),
        'h55', round(h55::numeric, 2), 'h100', round(h100::numeric, 2),
        -- metas em horas: as mesmas de metaHoraExtra (js/visaoOperacao.js)
        'meta', case setor when 'Frios 1º turno' then 40 when 'Frios 2º turno' then 200 when 'Portaria' then 60
                           when 'Pátio' then 6 when 'Manutenção' then 6 else 1 end) order by banco + h55 desc))
      into r_he from s;
  end if;

  -- 6) METAS DO MES: foto da Visao Operacao (Power BI, 1 vez por dia). Sem faturamento em R$.
  select jsonb_build_object('mes', am,
    'corte_de', max(de) filter (where ano_mes = amf and secao = 'cortes' and indicador = 'valor'),
    'corte',     max(valor_atual) filter (where ano_mes = amf and secao = 'cortes' and indicador = 'valor'),
    'corte_pct', max(valor_atual) filter (where ano_mes = amf and secao = 'cortes' and indicador = 'valor')
               / nullif(max(valor_atual) filter (where ano_mes = amf and secao = 'devolucao' and indicador = 'faturamento_fech'), 0),
    'dev_pct',   max(valor_atual) filter (where ano_mes = am and secao = 'devolucao' and indicador = 'pct_dev_fat'),
    'despesa',   max(valor_atual) filter (where ano_mes = am and secao = 'despesa' and indicador = 'valor'),
    'identificadas', 1 - max(valor_atual) filter (where ano_mes = am and secao = 'rastreamento' and indicador = 'sem_vinculo')
               / nullif(max(valor_atual) filter (where ano_mes = am and secao = 'rastreamento' and indicador = 'ocorrencias'), 0),
    'peso',      max(valor_atual) filter (where ano_mes = am and secao = 'motoristas' and indicador = 'peso'),
    'ocioso', (select max(valor) from vo_quadros where ano_mes = am and secao = 'rastreamento' and quadro = 'motivo' and rotulo ilike '%OCIOSO%'),
    'ocioso_ate', (select max(data) from cco_motor_ocioso),
    'atualizado', max(atualizado_em at time zone 'America/Sao_Paulo') filter (where ano_mes = am)
  ) into r_metas from vo_indicadores where ano_mes in (am, amf);

  return jsonb_build_object('agora', agora, 'rota', r_rota, 'frota', r_frota, 'sac', r_sac, 'cd', r_cd, 'he', r_he, 'metas', r_metas);
end $$;

-- ---------------------------------------------------------------- TV
-- A TV pede um codigo. Vale 30 minutos; depois a propria pagina pede outro.
create or replace function public.tv_solicitar() returns json
language plpgsql volatile security definer set search_path = public, extensions as $$
declare
  letras constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   -- sem I, L, O, 0 e 1
  tok text := encode(gen_random_bytes(24), 'hex');
  bytes bytea; cod text;
begin
  delete from tv_dispositivos where situacao = 'AGUARDANDO' and criado_em < now() - interval '30 minutes';
  if (select count(*) from tv_dispositivos where situacao = 'AGUARDANDO') >= 30 then
    return json_build_object('erro', 'MUITOS_PEDIDOS');
  end if;
  loop
    bytes := gen_random_bytes(6); cod := '';
    for i in 0..5 loop cod := cod || substr(letras, get_byte(bytes, i) % length(letras) + 1, 1); end loop;
    exit when not exists (select 1 from tv_dispositivos where codigo = cod and situacao = 'AGUARDANDO');
  end loop;
  insert into tv_dispositivos (codigo, token_hash) values (cod, encode(digest(tok, 'sha256'), 'hex'));
  return json_build_object('codigo', cod, 'token', tok);
end $$;

create or replace function public.tv_resumo(p_token text) returns jsonb
language plpgsql volatile security definer set search_path = public, extensions as $$
declare t tv_dispositivos;
begin
  select * into t from tv_dispositivos where token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex');
  if t.id is null or t.situacao = 'CANCELADA' then return jsonb_build_object('situacao', 'CANCELADA'); end if;
  if t.situacao = 'AGUARDANDO' then
    if t.criado_em < now() - interval '30 minutes' then return jsonb_build_object('situacao', 'CANCELADA'); end if;
    return jsonb_build_object('situacao', 'AGUARDANDO');
  end if;
  update tv_dispositivos set ultimo_acesso = now() where id = t.id;
  return jsonb_build_object('situacao', 'LIBERADA', 'nome', t.nome, 'telas', t.telas, 'segundos', t.segundos, 'dados', tv__dados());
end $$;

-- ---------------------------------------------------------------- liberacao (celular)
create or replace function public.tv__gestor(p_sessao text) returns text
language plpgsql stable security definer set search_path = public, extensions as $$
declare n text; r text;
begin
  select u.nome, upper(coalesce(u.role, '')) into n, r
    from painel_sac_sessoes s join usuarios u on u.id = s.usuario_id and coalesce(u.ativo, true)
   where s.token_hash = encode(digest(coalesce(p_sessao, ''), 'sha256'), 'hex') and s.expira_em > now();
  if n is null then raise exception 'SESSAO_INVALIDA'; end if;
  if r not in ('ADMIN', 'GESTOR') then raise exception 'SEM_PERMISSAO'; end if;
  return n;
end $$;

create or replace function public.tv_listar(p_sessao text) returns json
language plpgsql stable security definer set search_path = public as $$
begin
  perform tv__gestor(p_sessao);
  return coalesce((select json_agg(json_build_object('id', id, 'nome', nome, 'telas', telas, 'segundos', segundos,
    'liberado_por', liberado_por, 'ultimo_acesso', ultimo_acesso) order by nome) from tv_dispositivos where situacao = 'LIBERADA'), '[]'::json);
end $$;

-- p_codigo libera uma TV nova; p_id muda nome/telas/tempo de uma ja liberada
create or replace function public.tv_salvar(p_sessao text, p_codigo text, p_id bigint, p_nome text, p_telas text[], p_segundos integer)
returns json language plpgsql volatile security definer set search_path = public as $$
declare quem text := tv__gestor(p_sessao); alvo bigint;
begin
  if length(trim(coalesce(p_nome, ''))) < 2 then return json_build_object('erro', 'NOME'); end if;
  if coalesce(array_length(p_telas, 1), 0) = 0 or not p_telas <@ array['rota','frota','sac','cd','he','metas'] then
    return json_build_object('erro', 'TELAS');
  end if;
  if p_id is not null then
    select id into alvo from tv_dispositivos where id = p_id and situacao = 'LIBERADA';
  else
    select id into alvo from tv_dispositivos where situacao = 'AGUARDANDO' and criado_em > now() - interval '30 minutes'
       and codigo = upper(regexp_replace(coalesce(p_codigo, ''), '[^A-Za-z0-9]', '', 'g'));
  end if;
  if alvo is null then return json_build_object('erro', 'CODIGO'); end if;
  update tv_dispositivos set nome = left(trim(p_nome), 40), telas = p_telas, segundos = least(greatest(coalesce(p_segundos, 25), 10), 300),
         situacao = 'LIBERADA', codigo = null, liberado_em = coalesce(liberado_em, now()), liberado_por = coalesce(liberado_por, quem)
   where id = alvo;
  return json_build_object('ok', true);
end $$;

create or replace function public.tv_cancelar(p_sessao text, p_id bigint) returns json
language plpgsql volatile security definer set search_path = public as $$
begin
  perform tv__gestor(p_sessao);
  update tv_dispositivos set situacao = 'CANCELADA' where id = p_id;
  return json_build_object('ok', true);
end $$;

revoke all on function public.tv__horas_uteis(timestamp, timestamp), public.tv__setor_he(text), public.tv__dados(), public.tv__gestor(text)
  from public, anon, authenticated;
revoke all on function public.tv_solicitar(), public.tv_resumo(text), public.tv_listar(text),
  public.tv_salvar(text, text, bigint, text, text[], integer), public.tv_cancelar(text, bigint) from public;
grant execute on function public.tv_solicitar(), public.tv_resumo(text), public.tv_listar(text),
  public.tv_salvar(text, text, bigint, text, text[], integer), public.tv_cancelar(text, bigint) to anon, authenticated;
