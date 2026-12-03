-- =============================================================================
-- Migration 97 - Produto sem validade (03/12/2026)
--
-- Pedido do Marcos Adriano (supervisor do seco): copo, papel higienico, pano
-- e outros itens nao tem data de validade, e no Retorno Fisico CD o
-- conferente acabava inventando uma (01/01/2029 nos copos e no papel).
--
-- Decisoes do Tiago (03/12):
--   * A marca fica no CADASTRO DO PRODUTO, nao na conferencia: vale para
--     todas as proximas devolucoes do mesmo codigo.
--   * Quem marca e' o supervisor, na propria conferencia (a lista e' grande
--     demais para cadastrar codigo a codigo). O app avisa antes de gravar e
--     guarda quem marcou e quando; se marcar errado, o WinThor cobra.
--   * Produto marcado: a data de validade fica travada e grava vazia.
--     Os outros continuam com a data obrigatoria.
--
-- Colunas novas (viajam pelo delta do catalogo, como as outras de produtos):
--   sem_validade      true = produto nao tem data de validade
--   sem_validade_por  nome de quem marcou ou desmarcou por ultimo
--   sem_validade_em   quando (hora de Brasilia, como deleted_at)
-- =============================================================================

ALTER TABLE produtos ADD COLUMN IF NOT EXISTS sem_validade boolean NOT NULL DEFAULT false;
ALTER TABLE produtos ADD COLUMN IF NOT EXISTS sem_validade_por character varying;
ALTER TABLE produtos ADD COLUMN IF NOT EXISTS sem_validade_em timestamp without time zone;
