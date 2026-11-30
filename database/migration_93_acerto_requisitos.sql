-- =============================================================================
-- Migration 93 - Acerto: aba Requisitos sem planilha (30/11/2026, 7.14.0)
--
-- Decisao do Tiago (30/11): o acerto monta os requisitos sozinho, a partir do
-- JR-Oper, e o Victor analisa no /acerto (sem importar a planilha). As
-- ocorrencias sao montadas na tela (js/acertoRequisitos.js) com as mesmas
-- regras do gerador da planilha (tools/gerar_planilha_requisitos.js):
--   Manutencao (checklist nao iniciado), Fusion (nao aberto e desvio), Sinistro
--   (Investigacao de Sinistro e condutas), Cuidado com pneus (Oc. Operacional),
--   Media de consumo (motor ocioso: eventos da CCO + total do rastreador),
--   Devolucao (ERRO MOTORISTA com Desconto Aplicado = SIM). Faltas ficam na aba
--   Folgas e Faltas (migration 90). Acerto de caixa e outros: lancamento manual.
-- Padrao: toda ocorrencia CONTA; o Victor marca ABONA. Vale no calculo a partir
-- do parametro REQUISITOS_APP_DESDE (202612); antes, a planilha importada.
--
--   acerto_req_decisoes  CONTA/ABONA por ocorrencia (chave estavel montada na tela)
--   acerto_req_manual    ocorrencia lancada a mao (ex.: Acerto de caixa)
-- =============================================================================

create table if not exists public.acerto_req_decisoes (
  mes text not null check (mes ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  chave text not null check (length(chave) between 3 and 200),
  funcao text check (funcao in ('MOTORISTA', 'AJUDANTE')),
  pessoa_id integer,
  requisito text,
  status text not null check (status in ('CONTA', 'ABONA')),
  obs text,
  alterado_por text,
  alterado_em timestamptz not null default now(),
  primary key (mes, chave)
);

create table if not exists public.acerto_req_manual (
  id bigint generated always as identity primary key,
  mes text not null check (mes ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  funcao text not null check (funcao in ('MOTORISTA', 'AJUDANTE')),
  pessoa_id integer not null,
  requisito text not null check (requisito in ('MANUTENCAO', 'PNEUS', 'SINISTRO', 'CONSUMO', 'PRAZO_ROTA', 'CAIXA', 'DEVOLUCAO', 'FUSION', 'PONTUALIDADE')),
  data date,
  descricao text not null,
  criado_por text,
  criado_em timestamptz not null default now()
);

alter table public.acerto_req_decisoes enable row level security;
alter table public.acerto_req_manual enable row level security;
revoke all on public.acerto_req_decisoes, public.acerto_req_manual from anon, authenticated;

insert into public.acerto_regras (tipo, chave, vigencia, dados, alterado_por) values
  ('parametro', 'REQUISITOS_APP_DESDE', '2026-01', '{"valor":202612,"rotulo":"Requisitos montados pelo /acerto a partir do mes (AAAAMM); antes, a planilha importada"}', 'Carga inicial (30/11/2026)')
on conflict do nothing;

create or replace function public.acerto_salvar_req(p_token text, p_mes text, p_chave text, p_funcao text, p_pessoa_id integer, p_requisito text, p_status text, p_obs text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  u public.acerto_usuarios := public.acerto__usuario(p_token);
  antes jsonb;
begin
  if u.papel not in ('ADMIN', 'EDITOR') then raise exception 'SEM_PERMISSAO'; end if;
  perform public.acerto__mes_aberto(p_mes);
  if p_status not in ('CONTA', 'ABONA') or length(coalesce(p_chave, '')) < 3 then raise exception 'DADOS_INVALIDOS'; end if;
  select to_jsonb(x) into antes from public.acerto_req_decisoes x where mes = p_mes and chave = p_chave;
  insert into public.acerto_req_decisoes (mes, chave, funcao, pessoa_id, requisito, status, obs, alterado_por, alterado_em)
  values (p_mes, p_chave, p_funcao, p_pessoa_id, p_requisito, p_status, nullif(trim(coalesce(p_obs, '')), ''), u.nome, now())
  on conflict (mes, chave) do update set funcao = excluded.funcao, pessoa_id = excluded.pessoa_id, requisito = excluded.requisito,
    status = excluded.status, obs = excluded.obs, alterado_por = excluded.alterado_por, alterado_em = now();
  insert into public.acerto_log (usuario, acao, tipo, chave, vigencia, antes, depois)
  values (u.nome, 'REQUISITO', 'requisito', p_chave, p_mes, antes, jsonb_build_object('status', p_status, 'obs', p_obs, 'pessoa', p_funcao || ':' || p_pessoa_id, 'requisito', p_requisito));
  return json_build_object('ok', true);
end $$;

create or replace function public.acerto_lancar_req(p_token text, p_mes text, p_funcao text, p_pessoa_id integer, p_requisito text, p_data date, p_descricao text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare u public.acerto_usuarios := public.acerto__usuario(p_token); novo bigint;
begin
  if u.papel not in ('ADMIN', 'EDITOR') then raise exception 'SEM_PERMISSAO'; end if;
  perform public.acerto__mes_aberto(p_mes);
  if length(trim(coalesce(p_descricao, ''))) < 3 then raise exception 'DADOS_INVALIDOS'; end if;
  insert into public.acerto_req_manual (mes, funcao, pessoa_id, requisito, data, descricao, criado_por)
  values (p_mes, p_funcao, p_pessoa_id, p_requisito, p_data, trim(p_descricao), u.nome) returning id into novo;
  insert into public.acerto_log (usuario, acao, tipo, chave, vigencia, depois)
  values (u.nome, 'REQUISITO_MANUAL', 'requisito', 'MANUAL:' || novo, p_mes,
          jsonb_build_object('pessoa', p_funcao || ':' || p_pessoa_id, 'requisito', p_requisito, 'descricao', p_descricao));
  return json_build_object('ok', true, 'id', novo);
end $$;

create or replace function public.acerto_apagar_req_manual(p_token text, p_id bigint) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare u public.acerto_usuarios := public.acerto__usuario(p_token); r public.acerto_req_manual;
begin
  if u.papel not in ('ADMIN', 'EDITOR') then raise exception 'SEM_PERMISSAO'; end if;
  select * into r from public.acerto_req_manual where id = p_id;
  if r.id is null then raise exception 'NAO_ENCONTRADO'; end if;
  perform public.acerto__mes_aberto(r.mes);
  delete from public.acerto_req_manual where id = p_id;
  insert into public.acerto_log (usuario, acao, tipo, chave, vigencia, antes)
  values (u.nome, 'REQUISITO_MANUAL_APAGADO', 'requisito', 'MANUAL:' || p_id, r.mes, to_jsonb(r));
  return json_build_object('ok', true);
end $$;

-- Dados para montar as ocorrencias do mes (26 do mes anterior a 25).
create or replace function public.acerto_dados_requisitos(p_token text, p_mes text) returns json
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
    -- Oc. Operacional (motor ocioso da CCO, condutas, pneus); a data e texto: filtra na tela
    'ocv', coalesce((select json_agg(json_build_object('id', id, 'data', data, 'carga', carga, 'funcionario', funcionario, 'funcao', funcao,
        'motivo', motivo, 'causa', causa, 'ocorrencia', ocorrencia, 'acao', acao, 'tratativas', tratativas))
      from public.ocorrencias_viagens where not coalesce(is_deleted, false) and criado_em >= ini - 45), '[]'),
    -- viagens do periodo (checklist e Fusion)
    'viagens', coalesce((select json_agg(json_build_object('id', id, 'carga', carga, 'rota', rota, 'motorista', motorista, 'data_saida', data_saida,
        'checklist_saida', checklist_saida, 'checklist_chegada', checklist_chegada, 'fusion', fusion, 'observacao', observacao))
      from public.controle_viagens where not coalesce(is_deleted, false) and criado_em >= ini - 45), '[]'),
    'sinistros', coalesce((select json_agg(json_build_object('id', id, 'numero', numero_sinistro, 'motorista_nome', motorista_nome, 'motorista_id', motorista_id,
        'data', data_acidente, 'responsabilidade', responsabilidade_motorista, 'status', status_geral))
      from public.sinistros where not coalesce(is_deleted, false) and data_acidente between ini and fim), '[]'),
    -- devolucao ERRO MOTORISTA aberta no periodo, com a equipe da carga
    'devolucoes', coalesce((select json_agg(json_build_object('id', d.id, 'protocolo', coalesce(d.numero_protocolo, d.numero_devolucao::text), 'carga', d.carga_numero,
        'criado_em', d.criado_em, 'motivo', coalesce(d.motivo_real_causa_raiz, d.motivo_reclamado), 'desconto', d.desconto_produtividade_gestor,
        'status_gestao', d.status_gestao, 'motorista_id', d.motorista_id,
        'equipe', (select json_build_object('motorista', v.motorista, 'ajudante', v.ajudante, 'ajudante_2', v.ajudante_2) from public.controle_viagens v
                    where not coalesce(v.is_deleted, false) and upper(trim(v.carga)) = upper(trim(d.carga_numero)) limit 1)))
      from public.ocorrencias_devolucao d
      where not coalesce(d.is_deleted, false) and upper(trim(d.tipo_erro)) = 'ERRO MOTORISTA'
        and d.criado_em >= (ini::timestamp + interval '3 hours') and d.criado_em < ((fim + 1)::timestamp + interval '3 hours')), '[]'),
    -- motor ocioso do rastreador no periodo, por motorista (sem os caminhoes 3/4)
    'ocioso', coalesce((select json_agg(json_build_object('motorista', motorista, 'alertas', n)) from (
        select a.motorista, sum(coalesce(a.qtd, 1)) n from public.cco_motor_ocioso a
         where a.data between ini and fim and a.motorista is not null
           and not exists (select 1 from public.veiculos ve where not coalesce(ve.is_deleted, false) and trim(coalesce(ve.tipo, '')) = '3/4'
                           and upper(regexp_replace(ve.placa, '[^A-Za-z0-9]', '', 'g')) = upper(regexp_replace(a.veiculo, '[^A-Za-z0-9]', '', 'g')))
         group by a.motorista) z), '[]'),
    'decisoes', coalesce((select json_agg(json_build_object('chave', chave, 'status', status, 'obs', obs, 'alterado_por', alterado_por, 'alterado_em', alterado_em))
      from public.acerto_req_decisoes where mes = p_mes), '[]'),
    'manuais', coalesce((select json_agg(json_build_object('id', id, 'funcao', funcao, 'pessoa_id', pessoa_id, 'requisito', requisito, 'data', data,
        'descricao', descricao, 'criado_por', criado_por, 'criado_em', criado_em) order by criado_em) from public.acerto_req_manual where mes = p_mes), '[]')
  );
end $$;

revoke all on function public.acerto_salvar_req(text, text, text, text, integer, text, text, text), public.acerto_lancar_req(text, text, text, integer, text, date, text),
  public.acerto_apagar_req_manual(text, bigint), public.acerto_dados_requisitos(text, text) from public;
grant execute on function public.acerto_salvar_req(text, text, text, text, integer, text, text, text), public.acerto_lancar_req(text, text, text, integer, text, date, text),
  public.acerto_apagar_req_manual(text, bigint), public.acerto_dados_requisitos(text, text) to anon, authenticated;
