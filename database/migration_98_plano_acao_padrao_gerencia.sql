-- =============================================================================
-- MIGRATION 98 — Plano de Ação no padrão da planilha da gerência
-- (04/12/2026, sai com a v7.19.0)
-- =============================================================================
-- A gerência lê o plano no formato de "Plano Ação - Filial Palmas.xlsx":
-- uma aba por filial, SEQ | O QUE FAZER | POR QUE | COMO FAZER | QUEM
-- (Envolvidos) | Prazos Prev/Real | Status | Observação.
--   filial      -> PALMAS / ARAGUAINA (título e SEQ por filial)
--   por_que     -> coluna POR QUE
--   envolvidos  -> nomes além do responsável (coluna QUEM, um por linha)
--   observacao  -> coluna Observação
-- Só acrescenta colunas. Idempotente.
-- =============================================================================
ALTER TABLE pa_acoes ADD COLUMN IF NOT EXISTS filial     VARCHAR(20) NOT NULL DEFAULT 'ARAGUAINA';
ALTER TABLE pa_acoes ADD COLUMN IF NOT EXISTS por_que    TEXT;
ALTER TABLE pa_acoes ADD COLUMN IF NOT EXISTS envolvidos JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE pa_acoes ADD COLUMN IF NOT EXISTS observacao TEXT;

DO $$ BEGIN
  ALTER TABLE pa_acoes ADD CONSTRAINT ck_pa_acoes_filial CHECK (filial IN ('ARAGUAINA','PALMAS'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- O único plano existente (VISITA PALMAS) é da filial Palmas.
UPDATE pa_acoes SET filial = 'PALMAS'
 WHERE is_deleted = FALSE AND acao ILIKE '%PALMAS%' AND filial = 'ARAGUAINA';
