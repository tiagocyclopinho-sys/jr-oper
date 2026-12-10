-- =============================================================================
-- MIGRATION 107 - MOTORISTA DA VIAGEM NAS VIEWS DE DEVOLUCAO - 10/12/2026
--
-- vw_bi_devolucoes_completa (Power BI) e vo_sac_indicadores (completude do S.A.C.)
-- passam a usar o motorista do Controle de Viagens, como o app na 7.28.1. Sem
-- viagem, ou viagem sem motorista, vale o cadastro, como antes.
-- Motivo: DEV-367, motorista corrigido na viagem e em branco nos relatorios.
-- So troca a coluna do motorista; nao altera tabela, permissao nem outra coluna.
-- Se a definicao atual nao for a esperada, para com erro sem mudar nada.
-- Pode rodar mais de uma vez.
-- =============================================================================
do $mig$
declare
  viagem text := $s$( SELECT CASE WHEN upper(trim(z.motorista)) IN ('', 'N/A', 'NA', '—', '-', 'AJUDANTE', 'NÃO INFORMADO',
                                   'NAO INFORMADO', 'SEM AJUDANTE', 'A CADASTRAR') THEN NULL ELSE trim(z.motorista) END
      FROM ( SELECT cv.motorista
               FROM public.controle_viagens cv
              WHERE COALESCE(cv.is_deleted, false) = false
                AND trim(cv.carga) <> ''
                AND upper(trim(cv.carga)) = upper(trim(COALESCE(NULLIF(( SELECT cg.numero_carga::text FROM public.cargas cg
                      WHERE cg.id::text = o.carga_id::text LIMIT 1), ''), o.carga_numero::text)))
              ORDER BY cv.data_saida DESC NULLS LAST, cv.id DESC
              LIMIT 1) z)$s$;
  def text;
  nova text;
begin
  def := pg_get_viewdef('public.vw_bi_devolucoes_completa'::regclass);
  if position('controle_viagens' in def) = 0 then
    nova := replace(def, 'm.nome AS motorista,', 'COALESCE(' || viagem || ', m.nome)::character varying(120) AS motorista,');
    if nova = def then raise exception 'vw_bi_devolucoes_completa: definicao inesperada'; end if;
    execute 'create or replace view public.vw_bi_devolucoes_completa with (security_invoker = true) as ' || nova;
  end if;

  def := pg_get_viewdef('public.vo_sac_indicadores'::regclass);
  if position('controle_viagens' in def) = 0 then
    if position('( SELECT m.nome' in def) = 0 or position('LIMIT 1) AS mot_nome' in def) = 0 then
      raise exception 'vo_sac_indicadores: definicao inesperada';
    end if;
    nova := replace(def, '( SELECT m.nome', 'COALESCE(' || viagem || ', ( SELECT m.nome');
    nova := replace(nova, 'LIMIT 1) AS mot_nome', 'LIMIT 1)) AS mot_nome');
    execute 'create or replace view public.vo_sac_indicadores as ' || nova;
  end if;
end
$mig$;

-- Sem este indice, cada devolucao varria controle_viagens inteira (1,5 s na completude).
create index if not exists idx_controle_viagens_carga_norm
  on public.controle_viagens ((upper(trim(carga))));
analyze public.controle_viagens;
