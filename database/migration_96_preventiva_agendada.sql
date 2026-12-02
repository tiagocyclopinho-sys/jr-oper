-- =============================================================================
-- Migration 96 - Preventiva agendada na Disponibilidade da Frota (02/12/2026)
--
-- Pedido do Tiago: a preventiva precisa da parada do veiculo marcada antes de
-- a OS comecar. Novo tipo "Preventiva agendada" no Reter Veiculo.
--
-- Decisoes do Tiago (02/12):
--   * A agendada (status AGENDADO) NAO conta como retida em lugar nenhum
--     (cards, SLA, MTTR, escala, view do Power BI) enquanto o veiculo roda.
--   * Quando o veiculo para, a oficina clica "Confirmar parada", informa a
--     data real e ela vira RETIDO com tipo PREVENTIVA; o SLA conta dali.
--   * O relatorio de disponibilidade traz as agendadas separadas, depois das
--     retidas, com a data prevista da parada.
--
-- Colunas novas:
--   data_parada_prevista  data marcada para a parada (fica guardada depois
--                         da confirmacao, para comparar com a real)
--   parada_confirmada_em  quando a oficina confirmou a parada; inicio do SLA
--                         e do MTTR da agendada (o criado_em e' o do agendamento)
-- A vw_bi_disponibilidade_frota ja filtra status = 'RETIDO': nada muda nela.
-- =============================================================================

ALTER TABLE retencoes_frota ADD COLUMN IF NOT EXISTS data_parada_prevista date;
ALTER TABLE retencoes_frota ADD COLUMN IF NOT EXISTS parada_confirmada_em timestamp without time zone;

ALTER TABLE retencoes_frota DROP CONSTRAINT IF EXISTS retencoes_frota_status_check;
ALTER TABLE retencoes_frota ADD  CONSTRAINT retencoes_frota_status_check
  CHECK (status IS NULL OR status IN ('', 'RETIDO', 'LIBERADO', 'A_VALIDAR', 'DESCARTADO', 'AGENDADO'));
