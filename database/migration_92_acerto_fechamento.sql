-- =============================================================================
-- Migration 92 - Acerto de motoristas: fechar o mes (28/11/2026, 7.12.0)
-- (APLICADA em 28/11 como "migration_89_acerto_fechamento", antes da 90; o arquivo
-- foi renumerado em 30/11 porque o 89 ja era do bot de devolucoes do WhatsApp e o 91 do painel do SAC.)
--
-- Fechar o mes grava a FOTO do acerto de cada pessoa (o resultado do calculo,
-- com as cargas, requisitos, garantido e ajuda extra) em acerto_fechamentos e
-- marca o mes como FECHADO em acerto_meses. A partir dai:
--   * a tela mostra e imprime a foto, nao recalcula (Power BI e matriz podem
--     mudar depois sem mexer no que foi pago);
--   * a matriz nao aceita versao nova com vigencia <= mes fechado (migration 85);
--   * planilha de Requisitos e ajuda extra do mes ficam travadas (migration 88).
-- Quem fecha: ADMIN ou EDITOR. Reabrir: so ADMIN e so o ultimo mes fechado; a
-- foto apagada fica guardada no acerto_log (antes).
-- =============================================================================

create table if not exists public.acerto_fechamentos (
  mes text not null check (mes ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  funcao text not null check (funcao in ('MOTORISTA', 'AJUDANTE')),
  pessoa_id integer not null,
  nome text,
  total numeric(14,2),
  dados jsonb not null,
  primary key (mes, funcao, pessoa_id)
);
alter table public.acerto_fechamentos enable row level security;
revoke all on public.acerto_fechamentos from anon, authenticated;

create or replace function public.acerto_fechar_mes(p_token text, p_mes text, p_resultado jsonb) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  u public.acerto_usuarios := public.acerto__usuario(p_token);
  n integer; tot numeric;
begin
  if u.papel not in ('ADMIN', 'EDITOR') then raise exception 'SEM_PERMISSAO'; end if;
  perform public.acerto__mes_aberto(p_mes);
  if jsonb_typeof(p_resultado) <> 'array' or jsonb_array_length(p_resultado) = 0 or jsonb_array_length(p_resultado) > 500 then
    raise exception 'DADOS_INVALIDOS';
  end if;
  delete from public.acerto_fechamentos where mes = p_mes;
  insert into public.acerto_fechamentos (mes, funcao, pessoa_id, nome, total, dados)
  select p_mes, x->>'funcao', (x->>'id')::int, x->>'nome', (x->>'total')::numeric, x
    from jsonb_array_elements(p_resultado) x
   where x->>'funcao' in ('MOTORISTA', 'AJUDANTE') and (x->>'id') ~ '^\d+$';
  get diagnostics n = row_count;
  select coalesce(sum(total), 0) into tot from public.acerto_fechamentos where mes = p_mes;
  insert into public.acerto_meses (mes, status, fechado_em, fechado_por) values (p_mes, 'FECHADO', now(), u.nome)
  on conflict (mes) do update set status = 'FECHADO', fechado_em = now(), fechado_por = u.nome;
  insert into public.acerto_log (usuario, acao, tipo, chave, vigencia, depois)
  values (u.nome, 'FECHOU_MES', 'mes', p_mes, p_mes, jsonb_build_object('pessoas', n, 'total', tot));
  return json_build_object('ok', true, 'pessoas', n, 'total', tot);
end $$;

create or replace function public.acerto_reabrir_mes(p_token text, p_mes text, p_motivo text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  u public.acerto_usuarios := public.acerto__usuario(p_token);
  ultimo text := (select max(mes) from public.acerto_meses where status = 'FECHADO');
  foto jsonb;
begin
  if u.papel <> 'ADMIN' then raise exception 'SEM_PERMISSAO' using hint = 'So o administrador reabre um mes.'; end if;
  if ultimo is null or p_mes <> ultimo then raise exception 'REABRIR_SO_ULTIMO' using hint = 'So o ultimo mes fechado pode ser reaberto.'; end if;
  if length(trim(coalesce(p_motivo, ''))) < 5 then raise exception 'MOTIVO_OBRIGATORIO'; end if;
  select jsonb_agg(jsonb_build_object('funcao', funcao, 'pessoa_id', pessoa_id, 'nome', nome, 'total', total)) into foto
    from public.acerto_fechamentos where mes = p_mes;
  delete from public.acerto_fechamentos where mes = p_mes;
  update public.acerto_meses set status = 'ABERTO' where mes = p_mes;
  insert into public.acerto_log (usuario, acao, tipo, chave, vigencia, antes, depois)
  values (u.nome, 'REABRIU_MES', 'mes', p_mes, p_mes, foto, jsonb_build_object('motivo', p_motivo));
  return json_build_object('ok', true);
end $$;

-- acerto_dados_mes passa a devolver a foto do mes fechado e o status.
create or replace function public.acerto_dados_mes(p_token text, p_mes text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  u public.acerto_usuarios := public.acerto__usuario(p_token);
  ini date; fim date;
begin
  if p_mes !~ '^\d{4}-(0[1-9]|1[0-2])$' then raise exception 'MES_INVALIDO'; end if;
  fim := (p_mes || '-25')::date;
  ini := ((p_mes || '-01')::date - interval '1 month')::date + 25;
  return json_build_object(
    'mes', p_mes, 'ini', ini, 'fim', fim,
    'status', (select json_build_object('status', status, 'fechado_em', fechado_em, 'fechado_por', fechado_por) from public.acerto_meses where mes = p_mes),
    'fechamento', (select json_agg(dados) from public.acerto_fechamentos where mes = p_mes),
    'cargas', coalesce((select json_agg(json_build_object('numcar', numcar, 'dtsaida', dtsaida, 'codmotorista', codmotorista,
        'codmot_transb', codmot_transb, 'codajud1', codajud1, 'codajud2', codajud2, 'codajud3', codajud3,
        'codajud_transb', codajud_transb, 'peso', peso, 'nument', nument, 'codrota', codrota, 'destino', destino) order by dtsaida, numcar)
      from public.acerto_pbi_cargas where dtsaida between ini and fim and dtfat is not null and dtcancel is null), '[]'),
    'sem_faturar', (select count(*) from public.acerto_pbi_cargas where dtsaida between ini and fim and dtfat is null and dtcancel is null),
    'compras', coalesce((select json_agg(json_build_object('numnota', numnota, 'dtent', dtent, 'matricula', matricula, 'peso', peso, 'uf', uf) order by dtent, numnota)
      from public.acerto_pbi_compras where dtent between ini and fim), '[]'),
    'requisitos', coalesce((select json_agg(json_build_object('funcao', funcao, 'pessoa_id', pessoa_id, 'nome', nome, 'req', req, 'dias', dias,
        'garantido_t', garantido_t, 'importado_por', importado_por, 'importado_em', importado_em, 'arquivo', arquivo))
      from public.acerto_requisitos_mes where mes = p_mes), '[]'),
    'extras', coalesce((select json_agg(json_build_object('funcao', funcao, 'pessoa_id', pessoa_id, 'ajuda', ajuda, 'obs', obs,
        'alterado_por', alterado_por, 'alterado_em', alterado_em)) from public.acerto_pessoa_mes where mes = p_mes), '[]'),
    'motoristas', coalesce((select json_agg(json_build_object('id', id, 'nome', nome, 'ativo', coalesce(ativo, true), 'data_desligamento', data_desligamento))
      from public.motoristas where not coalesce(is_deleted, false)), '[]'),
    'ajudantes', coalesce((select json_agg(json_build_object('id', id, 'nome', nome, 'ativo', coalesce(ativo, true)))
      from public.ajudantes where not coalesce(is_deleted, false)), '[]'),
    'sync', (select json_build_object('em', finalizado_em, 'status', status, 'erro', erro) from public.acerto_sync_log
      where status <> 'rodando' order by id desc limit 1)
  );
end $$;

revoke all on function public.acerto_fechar_mes(text, text, jsonb), public.acerto_reabrir_mes(text, text, text) from public;
grant execute on function public.acerto_fechar_mes(text, text, jsonb), public.acerto_reabrir_mes(text, text, text) to anon, authenticated;
