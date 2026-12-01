-- =============================================================================
-- Migration 95 - Acerto: Terceiros e novatos (01/12/2026, 7.16.0)
--
-- Decisoes do Tiago (01/12):
--   * Codigo 89 do WinThor = TERCEIROS (cliente retira na porta). A carga nao
--     vai para ninguem: fica fora do acerto. Parametro CODIGO_TERCEIROS.
--   * Novato sem codigo no WinThor fica fora do acerto, mas a tela avisa quem
--     viajou no Controle de Viagens e nao tem carga no WinThor, para cadastrar
--     o quanto antes. Para isso acerto_dados_requisitos passa a mandar os
--     ajudantes das viagens.
--   * Bonus em dobro da 8003: corrigido, o /acerto nao paga (so tela).
-- =============================================================================

insert into public.acerto_regras (tipo, chave, vigencia, dados, alterado_por) values
  ('parametro', 'CODIGO_TERCEIROS', '2026-01', '{"valor":89,"rotulo":"Codigo do WinThor de Terceiros (cliente retira na porta): a carga fica fora do acerto"}', 'Carga inicial (01/12/2026)')
on conflict do nothing;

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
    -- viagens do periodo (checklist, Fusion e aviso de quem viajou sem carga no WinThor)
    'viagens', coalesce((select json_agg(json_build_object('id', id, 'carga', carga, 'rota', rota, 'motorista', motorista, 'ajudante', ajudante, 'ajudante_2', ajudante_2, 'data_saida', data_saida,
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
    -- Prazo Rota (7.15.0): linha da Escala do periodo com a viagem, previsao de retorno e retorno lancado
    'prazo', coalesce((select json_agg(json_build_object('linha', l.id, 'data_escala', l.data_escala, 'rota', coalesce(v.rota, l.rota), 'carga', coalesce(v.carga, l.carga),
        'previsao', l.previsao_retorno, 'data_retorno', v.data_retorno, 'hora_retorno', v.hora_retorno, 'motorista', v.motorista,
        'ajudante', v.ajudante, 'ajudante_2', v.ajudante_2, 'observacao', v.observacao))
      from public.escala_linhas l join public.controle_viagens v on v.id = l.viagem_id and not coalesce(v.is_deleted, false)
      where not coalesce(l.is_deleted, false) and l.data_escala between ini and fim and l.previsao_retorno is not null
        and nullif(trim(coalesce(v.data_retorno, '')), '') is not null), '[]'),
    'decisoes', coalesce((select json_agg(json_build_object('chave', chave, 'status', status, 'obs', obs, 'alterado_por', alterado_por, 'alterado_em', alterado_em))
      from public.acerto_req_decisoes where mes = p_mes), '[]'),
    'manuais', coalesce((select json_agg(json_build_object('id', id, 'funcao', funcao, 'pessoa_id', pessoa_id, 'requisito', requisito, 'data', data,
        'descricao', descricao, 'criado_por', criado_por, 'criado_em', criado_em) order by criado_em) from public.acerto_req_manual where mes = p_mes), '[]')
  );
end $$;
