// deno-lint-ignore-file no-explicit-any
// =============================================================================
// SYNC VISAO OPERACAO - JR DISTRIBUIDORA
//
// Tira a "foto" mensal dos numeros da apresentacao Visao Operacao (Gerencia e
// Diretoria) direto dos modelos do Power BI (workspace LOGISTICA), via app
// "JR-Oper Sync" (service principal), e grava em vo_indicadores / vo_quadros.
//
// - Mes de referencia M (AAAAMM). Cortes: 26/(M-1) a 25/M. Devolucao, despesa,
//   abastecimento, motoristas e rastreamento: mes cheio. Inventario: 01/01 ate
//   o fim de M.
// - Sem corpo (pg_cron, todo dia): atualiza a previa do mes corrente (e, a partir
//   do dia 26, o periodo de 26 a 25 do mes seguinte); o mes
//   anterior e recapturado ate o dia 2 e CONGELADO a partir do dia 3. Depois
//   de congelado, so vo_indicadores.valor_atual muda (lancamentos atrasados).
// - Corpo { "meses": [202601, ...], "congelar": true } recaptura esses meses
//   (carga inicial / correcao). Mes ja fechado so e regravado com "congelar".
//   "secoes": ["horas_extras"] limita a recaptura a essas secoes.
// - Movimentacao CD vem de prod_pontuacao (sync-produtividade) e S.A.C. /
//   troca de veiculo vem das tabelas do proprio Jr-Oper: nao passam por aqui.
// - Hora Extra (workspace GERENCIA, modelo "Hora Extra - PBI"): o modelo e
//   mensal (coluna MES = dia 1 do mes de referencia) e a apresentacao usa so
//   "HORA EXTRA 55%"; a de 100% vai a parte. [Qtd HE] vem como HHHMMSS
//   (3990036 = 399:00:36): aqui vira horas decimais.
//
// Chamada: POST com cabecalho x-sync-token (mesmo 'prod_sync_token' do Vault).
// Deploy com verify_jwt = false. Segredos: PBI_CLIENT_ID e PBI_CLIENT_SECRET.
// =============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const TENANT = "jrdistribuidora.net.br";
const WORKSPACE_ID = "d445377b-c93f-4454-aec1-24cda9003962"; // LOGISTICA
const MODELOS: Record<string, string> = {
  corte: "1a75be77-8337-4df5-817b-1674bee9cc92",
  devolucao: "6cade382-15ce-4e35-8f0e-06b012bec87c",
  despesa: "5420b2cc-7c63-413b-8780-ff473e345f7e",
  abastecimento: "8a0f9774-1599-4d1e-81db-48257f67580b",
  motoristas: "32ddc070-9a95-4ff5-a278-106352d6ed53",
  cco: "417603f5-7aaf-42d9-b376-dd54913dd288",
  hora_extra: "e8f482b2-3cde-441e-b8eb-7c1916f93174",
};
// Modelos fora do LOGISTICA (o app e Colaborador no GERENCIA desde 28/10/2026)
const WORKSPACE_DO_MODELO: Record<string, string> = {
  hora_extra: "d12a419a-cb88-41f7-9c18-702e5ac59b72", // GERENCIA
};
const DIA_CONGELAR = 3;
// Secoes que usam o periodo de 26 a 25 (a devolucao grava tambem o faturamento de 26 a 25)
const PERIODO_26_A_25 = ["cortes", "devolucao", "metas_setor"];
const TOP = 15;

function chaveServico(): string {
  const novas = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (novas) {
    try {
      const k = JSON.parse(novas);
      if (k.default) return k.default;
      const primeira = Object.values(k)[0];
      if (primeira) return String(primeira);
    } catch (_) { /* cai para a chave legada */ }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", chaveServico(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Power BI
// ---------------------------------------------------------------------------
async function tokenPowerBi(): Promise<string> {
  const clientId = Deno.env.get("PBI_CLIENT_ID");
  const secret = Deno.env.get("PBI_CLIENT_SECRET");
  if (!clientId || !secret) throw new Error("Segredos PBI_CLIENT_ID / PBI_CLIENT_SECRET nao configurados");
  const r = await fetch(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId.trim(),
      client_secret: secret.trim(),
      scope: "https://analysis.windows.net/powerbi/api/.default",
      grant_type: "client_credentials",
    }),
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`Falha no login do Entra (${r.status}): ${j.error_description ?? j.error ?? "?"}`);
  return j.access_token;
}

// O Power BI limita as consultas por minuto (429): espera e tenta de novo.
async function dax(token: string, modelo: string, query: string): Promise<any[]> {
  for (let tentativa = 1; ; tentativa++) {
    const r = await fetch(
      `https://api.powerbi.com/v1.0/myorg/groups/${WORKSPACE_DO_MODELO[modelo] ?? WORKSPACE_ID}/datasets/${MODELOS[modelo]}/executeQueries`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ queries: [{ query }], serializerSettings: { includeNulls: true } }),
      },
    );
    const txt = await r.text();
    if (r.status === 429 && tentativa < 4) {
      await new Promise((ok) => setTimeout(ok, 20000));
      continue;
    }
    if (!r.ok) throw new Error(`Power BI ${modelo} ${r.status}: ${txt.slice(0, 400)}`);
    return JSON.parse(txt).results?.[0]?.tables?.[0]?.rows ?? [];
  }
}

const num = (v: any) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
const rot = (v: any) => {
  const s = v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim();
  return s ? (/^\d{4}-\d{2}-\d{2}T/.test(s) ? s.slice(0, 10) : s) : "(Em branco)";
};

// ---------------------------------------------------------------------------
// Periodos
// ---------------------------------------------------------------------------
type Janela = { de: string; ate: string };

function iso(a: number, m: number, d: number) {
  return new Date(Date.UTC(a, m - 1, d)).toISOString().slice(0, 10);
}
function janelas(am: number) {
  const a = Math.floor(am / 100), m = am % 100;
  return {
    mes: { de: iso(a, m, 1), ate: iso(a, m + 1, 0) },
    fech: { de: iso(a, m - 1, 26), ate: iso(a, m, 25) },
    ano: { de: iso(a, 1, 1), ate: iso(a, m + 1, 0) },
  };
}
function datas(col: string, j: Janela) {
  const [a1, m1, d1] = j.de.split("-").map(Number);
  const [a2, m2, d2] = j.ate.split("-").map(Number);
  return `DATESBETWEEN(${col}, DATE(${a1},${m1},${d1}), DATE(${a2},${m2},${d2}))`;
}
function hojeBrasilia() {
  const h = new Date(Date.now() - 3 * 3600000);
  return { am: h.getUTCFullYear() * 100 + h.getUTCMonth() + 1, dia: h.getUTCDate() };
}
function mesAnterior(am: number) {
  return am % 100 === 1 ? am - 89 : am - 1;
}

// ---------------------------------------------------------------------------
// Secoes: cada uma devolve indicadores (cabecalho) e quadros (graficos)
// ---------------------------------------------------------------------------
type Ind = { indicador: string; valor: number | null; de: string; ate: string };
type Quad = { quadro: string; rotulo: string; ordem: number; valor: number | null; valor2?: number | null; valor3?: number | null };
type Resultado = { ind: Ind[]; quad: Quad[] };

function linhaIndicadores(r: any, j: Janela): Ind[] {
  return Object.entries(r ?? {}).map(([k, v]) => ({ indicador: k.replace(/^\[|\]$/g, ""), valor: num(v), de: j.de, ate: j.ate }));
}

// medidas aceitam expressao DAX solta (ex.: DISTINCTCOUNT); numeros de carga viram texto
async function quadro(token: string, modelo: string, nome: string, coluna: string, filtro: string, medidas: string[], top = 0): Promise<Quad[]> {
  const cols = medidas.map((m, i) => `"v${i + 1}", ${m}`).join(", ");
  let q = `SUMMARIZECOLUMNS(${coluna}, ${filtro}, ${cols})`;
  if (top) q = `TOPN(${top}, ${q}, [v1], DESC)`;
  const rows = await dax(token, modelo, `EVALUATE ${q}`);
  const chave = Object.keys(rows[0] ?? {}).find((k) => !k.startsWith("[")) ?? "";
  const lista = rows
    .filter((r) => r["[v1]"] !== null && r["[v1]"] !== undefined)
    .map((r) => ({ rotulo: rot(r[chave]), valor: num(r["[v1]"]), valor2: num(r["[v2]"]), valor3: num(r["[v3]"]) }));
  // datas em ordem cronologica; o resto do maior para o menor
  const porData = lista.every((l) => /^\d{4}-\d{2}-\d{2}$/.test(l.rotulo));
  lista.sort((x, y) => porData ? x.rotulo.localeCompare(y.rotulo) : (y.valor ?? 0) - (x.valor ?? 0));
  return lista.map((l, i) => ({ quadro: nome, ordem: i + 1, ...l }));
}

async function soIndicadores(token: string, modelo: string, filtro: string, medidas: Record<string, string>, j: Janela): Promise<Ind[]> {
  const cols = Object.entries(medidas).map(([k, m]) => `"${k}", ${m}`).join(", ");
  const rows = await dax(token, modelo, `EVALUATE CALCULATETABLE(ROW(${cols}), ${filtro})`);
  return linhaIndicadores(rows[0], j);
}

// Cargas com nota de devolucao no WinThor, de 10 dias antes do periodo ate hoje (no
// maximo 4 meses depois): a nota so entra depois da tratativa, as vezes no mes
// seguinte ou alem. Fica fora do congelamento: a rodada diaria regrava este quadro
// dos ultimos meses (atualizarCargaWin).
const MESES_CARGA_WIN = 4;
function quadroCargaWin(t: string, am: number) {
  const a = Math.floor(am / 100), m = am % 100;
  const h = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
  const limite = iso(a, m + MESES_CARGA_WIN + 1, 0);
  return quadro(t, "devolucao", "carga_amplo", "f_DEVOLUCAO[NUMCAR]",
    datas("dim_CALENDARIO[Data]", { de: iso(a, m - 1, 16), ate: h < limite ? h : limite }),
    ["[Vl Devolução]", "[Qtd Devolução]"]);
}
async function atualizarCargaWin(t: string, am: number) {
  try {
    const agora = new Date().toISOString();
    const quad = (await quadroCargaWin(t, am)).map((q) => ({ ano_mes: am, secao: "devolucao", ...q, atualizado_em: agora }));
    const { error: e1 } = await db.from("vo_quadros").delete().eq("ano_mes", am).eq("secao", "devolucao").eq("quadro", "carga_amplo");
    if (e1) throw e1;
    if (quad.length) { const { error } = await db.from("vo_quadros").insert(quad); if (error) throw error; }
    return "ok";
  } catch (e: any) {
    return `erro: ${e?.message ?? e}`;
  }
}

// [Qtd HE] e HHHMMSS; passa para horas decimais
const horas = (v: any) => {
  const n = num(v);
  if (n === null) return null;
  return Math.floor(n / 10000) + Math.floor((n % 10000) / 100) / 60 + (n % 100) / 3600;
};

// Cortes do Comercial (Tiago, 11/11/2026): margarinas 26739 a 26742 e maioneses 26743,
// 26744, 27387 e 27436. Saem da meta do CD por setor.
// Corte cobrado = so o motivo Falta de mercadoria na expedicao (Tiago, 01/12/2026). O
// modelo Corte passou a trazer tambem Embalagem nao permitida, Corte peso variavel e a
// rotina 1760 (depuracao de peso), que nao sao cobrados. O texto no WinThor e
// "FALTA MERCADORA NA EXPEDICAO": o filtro procura "FALTA MERCAD" para aguentar a correcao.
const CORTE_COBRADO = `FILTER(VALUES(f_PCCORTEI[MOTIVO]), CONTAINSSTRING(f_PCCORTEI[MOTIVO], "FALTA MERCAD"))`;

const CORTE_COMERCIAL = new Set(["26739", "26740", "26741", "26742", "26743", "26744", "27387", "27436"]);

const SECOES: Record<string, (t: string, am: number, soInd: boolean) => Promise<Resultado>> = {
  async cortes(t, am, soInd) {
    const j = janelas(am).fech, f = `${datas("dim_Calendario[DATA]", j)}, ${CORTE_COBRADO}`;
    const ind = await soIndicadores(t, "corte", f, { valor: "[Valor Corte]", kg: "[Qt Corte]", pedidos: "[Pedido Cortado]" }, j);
    if (soInd) return { ind, quad: [] };
    const quad = [
      ...await quadro(t, "corte", "produto", "f_PCCORTEI[PRODUTO]", f, ["[Valor Corte]", "[Qt Corte]"], TOP),
      ...await quadro(t, "corte", "dia", "dim_Calendario[DATA]", f, ["[Valor Corte]", "[Qt Corte]"]),
    ];
    return { ind, quad };
  },

  async inventario(t, am, soInd) {
    const j = janelas(am).ano, f = datas("dim_Calendario[DATA]", j);
    const ind = await soIndicadores(t, "corte", f, {
      saldo: "[Sd Invent]", perda: "[Sd Invent Perda]", rendimento: "[Sd Invent Rendimento]", saldo_ly: "[Sd Invent LY]",
    }, j);
    if (soInd) return { ind, quad: [] };
    // Perda / rendimento mes a mes no ano e no anterior (grafico comparativo)
    const a = Math.floor(am / 100), m = am % 100;
    const rows = await dax(t, "corte", `EVALUATE SUMMARIZECOLUMNS(dim_Calendario[Ano], dim_Calendario[Mês],
      ${datas("dim_Calendario[DATA]", { de: iso(a - 1, 1, 1), ate: iso(a, m + 1, 0) })},
      "saldo", [Sd Invent], "perda", [Sd Invent Perda], "rend", [Sd Invent Rendimento])`);
    const quad = rows
      .filter((r) => Number(r["dim_Calendario[Mês]"]) <= m)
      .map((r) => {
        const ano = Number(r["dim_Calendario[Ano]"]), mes = Number(r["dim_Calendario[Mês]"]);
        return {
          quadro: "mes", rotulo: `${ano}-${String(mes).padStart(2, "0")}`, ordem: ano * 100 + mes,
          valor: num(r["[saldo]"]), valor2: num(r["[perda]"]), valor3: num(r["[rend]"]),
        };
      });
    return { ind, quad };
  },

  async devolucao(t, am, soInd) {
    const j = janelas(am).mes, f = datas("dim_CALENDARIO[Data]", j);
    const ind = await soIndicadores(t, "devolucao", f, {
      valor: "[Vl Devolução]", kg: "[Peso Dev]", qtd: "[Qtd Devolução]", ticket: "[Ticket Médio]",
      faturamento: "[Vl Fat Bruto]", faturamento_kg: "[Peso Fat]", pct_dev_fat: "[% Dev/Fat]",
      valor_ly: "[LY Vl Dev]", kg_ly: "[LY Peso Dev]", qtd_ly: "[LY Qtd Dev]", ticket_ly: "[LY Tick Médio]",
    }, j);
    // Faturamento de 26 a 25: base da meta de corte (corte R$ / faturado R$ <= 0,1%)
    const jf = janelas(am).fech, ff = datas("dim_CALENDARIO[Data]", jf);
    // No periodo 26 -> 25 (o mesmo do S.A.C. no Jr-Oper): base do comparativo Oper x WinThor
    ind.push(...await soIndicadores(t, "devolucao", ff, {
      faturamento_fech: "[Vl Fat Bruto]", valor_fech: "[Vl Devolução]", qtd_fech: "[Qtd Devolução]",
      cargas_fech: "DISTINCTCOUNT(f_DEVOLUCAO[NUMCAR])",
    }, jf));
    if (soInd) return { ind, quad: [] };
    const quad = [
      ...await quadro(t, "devolucao", "dia", "dim_CALENDARIO[Data]", f, ["[Vl Devolução]"]),
      ...await quadro(t, "devolucao", "motivo", "f_DEVOLUCAO[MOTIVO]", f, ["[Vl Devolução]", "[Qtd Devolução]"]),
      ...await quadro(t, "devolucao", "responsavel", `f_DEVOLUCAO["RESP DEV"]`, f, ["[Vl Devolução]", "[Qtd Devolução]"]),
      ...await quadro(t, "devolucao", "setor", "dim_PCSUPERV[SETOR I]", f, ["[Vl Devolução]"]),
      // devolucao e faturamento por setor do supervisor: meta de 0,20% por seco x frio
      ...await quadro(t, "devolucao", "setor_fat", "dim_PCSUPERV[SETOR I]", f, ["[Vl Fat Bruto]", "[Vl Devolução]"]),
      // Comparativo com o Jr-Oper (26 -> 25): por responsavel e por carga.
      ...await quadro(t, "devolucao", "resp_fech", `f_DEVOLUCAO["RESP DEV"]`, ff, ["[Vl Devolução]", "[Qtd Devolução]"]),
      ...await quadroCargaWin(t, am),
      ...await quadro(t, "devolucao", "carga_fech", "f_DEVOLUCAO[NUMCAR]", ff, ["[Vl Devolução]", "[Qtd Devolução]"]),
    ];
    return { ind, quad };
  },

  async despesa(t, am, soInd) {
    const j = janelas(am).mes, f = datas("'dCalendário'[Data]", j);
    const ind = await soIndicadores(t, "despesa", f, {
      valor: "[Valor Total]", qtd: "[Qtd Total]", ticket: "[Ticket Médio]", por_dia: "[Total por Data]",
      valor_ly: "[Valor Total (LY)]", qtd_ly: "[Qtd Total (LY)]", ticket_ly: "[Ticket Médio (LY)]", por_dia_ly: "[Total por Data (LY)]",
    }, j);
    if (soInd) return { ind, quad: [] };
    const quad = [
      ...await quadro(t, "despesa", "departamento", "dNome[Dep]", f, ["[Valor Total]"]),
      ...await quadro(t, "despesa", "usuario", "dNome[Nome]", f, ["[Valor Total]", "[Qtd Total]"], TOP),
      ...await quadro(t, "despesa", "dia", "'dCalendário'[Data]", f, ["[Valor Total]"]),
    ];
    // Para o filtro por clique (departamento <-> usuario): rotulo "CHAVE | DETALHE"
    const pares = async (nome: string, c1: string, c2: string) => {
      const rows = await dax(t, "despesa", `EVALUATE SUMMARIZECOLUMNS(${c1}, ${c2}, ${f}, "v", [Valor Total], "q", [Qtd Total])`);
      const k1 = c1.replace(/'/g, ""), k2 = c2.replace(/'/g, "");
      rows.filter((r) => r["[v]"] !== null)
        .sort((x, y) => (y["[v]"] ?? 0) - (x["[v]"] ?? 0))
        .forEach((r, i) => quad.push({ quadro: nome, rotulo: `${rot(r[k1])} | ${rot(r[k2])}`, ordem: i + 1, valor: num(r["[v]"]), valor2: num(r["[q]"]) }));
    };
    await pares("usuario_dep", "dNome[Dep]", "dNome[Nome]");
    await pares("dep_dia", "dNome[Dep]", "'dCalendário'[Data]");
    await pares("usuario_dia", "dNome[Nome]", "'dCalendário'[Data]");
    // 7.31.0 (17/12/2026): conta contabil (fDespesa, desde o Despesa.pbix de 16/12) e o
    // detalhe para a matriz Nome > Data > Conta/Estabelecimento, como no Power BI.
    // Rotulo do detalhe: "DEP | NOME | AAAA-MM-DD | CONTA | ESTABELECIMENTO".
    quad.push(...await quadro(t, "despesa", "conta", "fDespesa[Conta Contábil]", f, ["[Valor Total]", "[Qtd Total]"]));
    const det = await dax(t, "despesa", `EVALUATE SUMMARIZECOLUMNS(dNome[Dep], dNome[Nome], fDespesa[Data], fDespesa[Conta Contábil],
      fDespesa[Estabelecimento], ${f}, "v", [Valor Total], "q", [Qtd Total])`);
    const sem = (v: any) => rot(v).replace(/\|/g, "/");
    det.filter((r) => r["[v]"] !== null && Number(r["[v]"]) !== 0)
      .sort((x, y) => (y["[v]"] ?? 0) - (x["[v]"] ?? 0))
      .forEach((r, i) => quad.push({
        quadro: "detalhe", ordem: i + 1, valor: num(r["[v]"]), valor2: num(r["[q]"]),
        rotulo: [r["dNome[Dep]"], r["dNome[Nome]"], r["fDespesa[Data]"], r["fDespesa[Conta Contábil]"], r["fDespesa[Estabelecimento]"]].map(sem).join(" | "),
      }));
    return { ind, quad };
  },

  async abastecimento(t, am, soInd) {
    const j = janelas(am).mes, f = datas("d_Calendario[Data]", j);
    const ind = await soIndicadores(t, "abastecimento", f, {
      valor: "[Valor Total]", litros: "[Qtd Total]", preco_medio: "[Preço Médio]",
      preco_min: "[Preço Mínimo]", preco_max: "[Preço Máximo]",
      valor_lm: "[LM Valor Total]", litros_lm: "[LM Qtd Total]", preco_medio_lm: "[LM Preço Med]",
      preco_min_lm: "[LM Preço Min]", preco_max_lm: "[LM Preço Max]",
    }, j);
    if (soInd) return { ind, quad: [] };
    const quad = [
      ...await quadro(t, "abastecimento", "dia", "d_Calendario[Data]", f, ["[Valor Total]", "[Qtd Total]"]),
      ...await quadro(t, "abastecimento", "preco_dia", "d_Calendario[Data]", f, ["[Preço Médio]", "[Preço Mínimo]", "[Preço Máximo]"]),
      ...await quadro(t, "abastecimento", "fornecedor", "f_Abastecimento[Fornecedor]", f, ["[Valor Total]", "[Qtd Total]", "[Preço Médio]"]),
      ...await quadro(t, "abastecimento", "uf", "d_Fornecedor[UF abrev]", f, ["[Valor Total]"]),
      ...await quadro(t, "abastecimento", "combustivel", "f_Abastecimento[Item]", f, ["[Valor Total]", "[Qtd Total]"]),
      ...await quadro(t, "abastecimento", "interno_externo", "f_Abastecimento[Int/Ext]", f, ["[Valor Total]", "[Qtd Total]"]),
    ];
    // Para o filtro por clique (posto x combustivel x interno/externo, com o dia):
    // rotulo "POSTO | COMBUSTIVEL | INT/EXT | data", valor = R$, valor2 = litros
    const cruz = await dax(t, "abastecimento", `EVALUATE SUMMARIZECOLUMNS(f_Abastecimento[Fornecedor], f_Abastecimento[Item],
      f_Abastecimento[Int/Ext], d_Calendario[Data], ${f}, "v", [Valor Total], "l", [Qtd Total])`);
    cruz.filter((r) => r["[v]"] !== null)
      .sort((x, y) => (y["[v]"] ?? 0) - (x["[v]"] ?? 0))
      .forEach((r, i) => quad.push({
        quadro: "cruzado_dia", ordem: i + 1, valor: num(r["[v]"]), valor2: num(r["[l]"]),
        rotulo: [r["f_Abastecimento[Fornecedor]"], r["f_Abastecimento[Item]"], r["f_Abastecimento[Int/Ext]"], r["d_Calendario[Data]"]].map(rot).join(" | "),
      }));
    return { ind, quad };
  },

  async motoristas(t, am, soInd) {
    const j = janelas(am).mes, f = datas("dim_CALENDARIO[Data]", j);
    const ind = await soIndicadores(t, "motoristas", f, {
      peso: "[Total Peso Mot]", viagens: "[Total Viagens Mot]", motoristas_ativos: "[Qtd Motoristas Ativos]",
      ajudantes_ativos: "[Qtd Ajudantes Ativos]", garantido: "[Garantido Mot]",
      peso_palmas: "[Peso Tranb Palmas]", cargas_palmas: "[Qtd Tranb Palmas]", media_palmas: "[Media Transb Palmas]", pct_palmas: "[% Transb]",
      peso_maraba: "[Peso Transb Marabá]", cargas_maraba: "[Qtd Tranb Marabá]", media_maraba: "[Media Transb Marabá]", pct_maraba: "[% Transb Marabá]",
      peso_maraba_ly: "[Peso Marabá LY]", cargas_maraba_ly: "[Qtd Carga Marabá LY]",
    }, j);
    if (soInd) return { ind, quad: [] };
    const naoBranco = (q: Quad[]) => q.filter((l) => l.rotulo !== "(Em branco)");
    const quad = [
      ...naoBranco(await quadro(t, "motoristas", "motorista", "dim_PCEMPR[NOME]", f, ["[Total Peso Mot]", "[Total Viagens Mot]", "[% Garantido Mot]"])),
      ...naoBranco(await quadro(t, "motoristas", "ajudante", "dim_PCEMPR[NOME]", f, ["[Total Peso Ajud]", "[Total Viagens Ajud]", "[% Garantido Ajud]"])),
      ...await quadro(t, "motoristas", "palmas_dia", "dim_CALENDARIO[Data]", f, ["[Peso Tranb Palmas]", "[Qtd Tranb Palmas]", "[Media Transb Palmas]"]),
    ];
    // Maraba mes a mes no ano, com o mesmo mes do ano anterior (grafico comparativo)
    const a = Math.floor(am / 100), m = am % 100;
    const mar = await dax(t, "motoristas", `EVALUATE SUMMARIZECOLUMNS(dim_CALENDARIO[Ano], dim_CALENDARIO[Mês],
      ${datas("dim_CALENDARIO[Data]", { de: iso(a, 1, 1), ate: iso(a, m + 1, 0) })},
      "p", [Peso Transb Marabá], "q", [Qtd Tranb Marabá], "ly", [Peso Marabá LY])`);
    for (const r of mar) {
      const mes = Number(r["dim_CALENDARIO[Mês]"]);
      if (mes > m) continue;
      quad.push({ quadro: "maraba_mes", rotulo: `${a}-${String(mes).padStart(2, "0")}`, ordem: a * 100 + mes,
        valor: num(r["[p]"]), valor2: num(r["[q]"]), valor3: num(r["[ly]"]) });
    }
    return { ind, quad };
  },

  async horas_extras(t, am, soInd) {
    const a = Math.floor(am / 100), m = am % 100;
    const j = janelas(am).fech;
    const tipo = (t55: boolean) => `'fHora Extra'[HORA EXTRA] = "HORA EXTRA ${t55 ? "55" : "100"}%"`;
    const mes = (aa: number, mm: number) => `'fHora Extra'[MÊS] = DATE(${aa},${mm},1)`;
    const linha = async (filtros: string) => {
      const r = (await dax(t, "hora_extra", `EVALUATE CALCULATETABLE(ROW("qtd", [Qtd HE], "vl", [Valor HE],
        "pessoas", DISTINCTCOUNT('fHora Extra'[FUNCIONÁRIO])), ${filtros})`))[0] ?? {};
      return { horas: horas(r["[qtd]"]), valor: num(r["[vl]"]), pessoas: num(r["[pessoas]"]) };
    };
    const h55 = await linha(`${mes(a, m)}, ${tipo(true)}`);
    const h100 = await linha(`${mes(a, m)}, ${tipo(false)}`);
    const ly = await linha(`${mes(a - 1, m)}, ${tipo(true)}`);
    const ind: Ind[] = [
      { indicador: "valor", valor: h55.valor }, { indicador: "horas", valor: h55.horas },
      { indicador: "funcionarios", valor: h55.pessoas },
      { indicador: "valor_100", valor: h100.valor }, { indicador: "horas_100", valor: h100.horas },
      { indicador: "valor_ly", valor: ly.valor }, { indicador: "horas_ly", valor: ly.horas },
    ].map((i) => ({ ...i, de: j.de, ate: j.ate }));
    if (soInd) return { ind, quad: [] };

    const grupo = async (nome: string, colunas: string, filtros: string) => {
      const rows = await dax(t, "hora_extra", `EVALUATE CALCULATETABLE(SUMMARIZECOLUMNS(${colunas}, "qtd", [Qtd HE], "vl", [Valor HE]), ${filtros})`);
      return rows.filter((r) => r["[vl]"] !== null);
    };
    const quad: Quad[] = [];
    const porSetor = await grupo("setor", "'fHora Extra'[SETOR]", `${mes(a, m)}, ${tipo(true)}`);
    porSetor.sort((x, y) => y["[vl]"] - x["[vl]"]).forEach((r, i) => quad.push({
      quadro: "setor", rotulo: rot(r["fHora Extra[SETOR]"]), ordem: i + 1, valor: num(r["[vl]"]), valor2: horas(r["[qtd]"]),
    }));
    // Funcionario: rotulo "SETOR | NOME" (a mesma pessoa pode ter HE em dois setores)
    const porPessoa = await grupo("funcionario", "'fHora Extra'[SETOR], 'fHora Extra'[FUNCIONÁRIO]", `${mes(a, m)}, ${tipo(true)}`);
    porPessoa.sort((x, y) => y["[vl]"] - x["[vl]"]).forEach((r, i) => quad.push({
      quadro: "funcionario", rotulo: `${rot(r["fHora Extra[SETOR]"])} | ${rot(r["fHora Extra[FUNCIONÁRIO]"])}`, ordem: i + 1,
      valor: num(r["[vl]"]), valor2: horas(r["[qtd]"]),
    }));
    // Ultimos 12 meses (grafico "Valor HE por mes")
    const ini = new Date(Date.UTC(a, m - 12, 1));
    const hist = await grupo("mes", "'fHora Extra'[MÊS]",
      `${tipo(true)}, 'fHora Extra'[MÊS] >= DATE(${ini.getUTCFullYear()},${ini.getUTCMonth() + 1},1), 'fHora Extra'[MÊS] <= DATE(${a},${m},1)`);
    hist.forEach((r) => {
      const d = String(r["fHora Extra[MÊS]"]).slice(0, 7);
      quad.push({ quadro: "mes", rotulo: d, ordem: Number(d.replace("-", "")), valor: num(r["[vl]"]), valor2: horas(r["[qtd]"]) });
    });
    return { ind, quad };
  },

  // HE 100% e DSR para a visao por tipo. Secao separada de horas_extras: regravar
  // estes numeros nao mexe nos totais congelados da HE 55%.
  async he_tipos(t, am, soInd) {
    const a = Math.floor(am / 100), m = am % 100;
    const j = janelas(am).fech;
    const mes = (aa: number, mm: number) => `'fHora Extra'[MÊS] = DATE(${aa},${mm},1)`;
    const TIPO = "'fHora Extra'[HORA EXTRA]", SETOR = "'fHora Extra'[SETOR]", PESSOA = "'fHora Extra'[FUNCIONÁRIO]";
    const SUF: Record<string, string> = { "HORA EXTRA 100%": "100", "DSR": "dsr" };
    const porTipo = async (aa: number, mm: number) => {
      const rows = await dax(t, "hora_extra", `EVALUATE CALCULATETABLE(SUMMARIZECOLUMNS(${TIPO}, "qtd", [Qtd HE], "vl", [Valor HE],
        "pessoas", DISTINCTCOUNT(${PESSOA})), ${mes(aa, mm)})`);
      const o: Record<string, any> = {};
      for (const r of rows) o[SUF[r["fHora Extra[HORA EXTRA]"]] ?? "55"] = r;
      return o;
    };
    const atual = await porTipo(a, m), ly = await porTipo(a - 1, m);
    const junto = (await dax(t, "hora_extra", `EVALUATE CALCULATETABLE(ROW("p", DISTINCTCOUNT(${PESSOA})), ${mes(a, m)},
      ${TIPO} IN {"HORA EXTRA 55%", "HORA EXTRA 100%"})`))[0] ?? {};
    const ind: Ind[] = [
      { indicador: "valor_100", valor: num(atual["100"]?.["[vl]"]) ?? 0 }, { indicador: "horas_100", valor: horas(atual["100"]?.["[qtd]"]) ?? 0 },
      { indicador: "funcionarios_100", valor: num(atual["100"]?.["[pessoas]"]) ?? 0 }, { indicador: "valor_dsr", valor: num(atual["dsr"]?.["[vl]"]) ?? 0 },
      { indicador: "valor_100_ly", valor: num(ly["100"]?.["[vl]"]) }, { indicador: "horas_100_ly", valor: horas(ly["100"]?.["[qtd]"]) },
      { indicador: "valor_dsr_ly", valor: num(ly["dsr"]?.["[vl]"]) }, { indicador: "funcionarios_junto", valor: num(junto["[p]"]) },
    ].map((i) => ({ ...i, de: j.de, ate: j.ate }));
    if (soInd) return { ind, quad: [] };

    const naoE55 = `${TIPO} <> "HORA EXTRA 55%"`;
    const grupo = async (colunas: string, filtros: string) => {
      const rows = await dax(t, "hora_extra", `EVALUATE CALCULATETABLE(SUMMARIZECOLUMNS(${colunas}, "qtd", [Qtd HE], "vl", [Valor HE]), ${filtros})`);
      return rows.filter((r) => r["[vl]"] !== null && SUF[r["fHora Extra[HORA EXTRA]"]]).sort((x, y) => y["[vl]"] - x["[vl]"]);
    };
    const quad: Quad[] = [];
    const ordem: Record<string, number> = {};
    const prox = (q: string) => (ordem[q] = (ordem[q] ?? 0) + 1);
    for (const r of await grupo(`${SETOR}, ${TIPO}`, `${mes(a, m)}, ${naoE55}`)) {
      const q = `setor_${SUF[r["fHora Extra[HORA EXTRA]"]]}`;
      quad.push({ quadro: q, rotulo: rot(r["fHora Extra[SETOR]"]), ordem: prox(q), valor: num(r["[vl]"]), valor2: horas(r["[qtd]"]) });
    }
    for (const r of await grupo(`${SETOR}, ${PESSOA}, ${TIPO}`, `${mes(a, m)}, ${naoE55}`)) {
      const q = `funcionario_${SUF[r["fHora Extra[HORA EXTRA]"]]}`;
      quad.push({ quadro: q, rotulo: `${rot(r["fHora Extra[SETOR]"])} | ${rot(r["fHora Extra[FUNCIONÁRIO]"])}`, ordem: prox(q), valor: num(r["[vl]"]), valor2: horas(r["[qtd]"]) });
    }
    // Ultimos 12 meses
    const ini = new Date(Date.UTC(a, m - 12, 1));
    for (const r of await grupo(`'fHora Extra'[MÊS], ${TIPO}`,
      `${naoE55}, 'fHora Extra'[MÊS] >= DATE(${ini.getUTCFullYear()},${ini.getUTCMonth() + 1},1), 'fHora Extra'[MÊS] <= DATE(${a},${m},1)`)) {
      const d = String(r["fHora Extra[MÊS]"]).slice(0, 7);
      quad.push({ quadro: `mes_${SUF[r["fHora Extra[HORA EXTRA]"]]}`, rotulo: d, ordem: Number(d.replace("-", "")), valor: num(r["[vl]"]), valor2: horas(r["[qtd]"]) });
    }
    return { ind, quad };
  },

  // Metas por setor do CD (frio x seco), de 26 a 25: devolucao de carregamento e corte
  // da mesa sobre o faturamento do setor. Secao propria: regravar nao mexe em horas,
  // cortes nem devolucao ja congelados. O modelo Corte nao tem setor: o corte vai pelo
  // nome de quem cortou (abaixo).
  async metas_setor(t, am, soInd) {
    const j = janelas(am).fech, ff = datas("dim_CALENDARIO[Data]", j), fc = datas("dim_Calendario[DATA]", j);
    const SETOR = "dim_PCSUPERV[SETOR I]";
    const setorDe = (s: any) => (/SECO/i.test(String(s)) ? "seco" : /FRIO/i.test(String(s)) ? "frio" : null);
    const MOTIVOS = ["MERCADORIA NAO CARREGADA", "DATA PROXIMA DA VALIDADE", "PESO ERRADO", "INVERSAO MERCADORIA EXPEDICAO"];
    const soma: Record<string, number> = { fat_frio: 0, fat_seco: 0, dev_frio: 0, dev_seco: 0, corte_frio: 0, corte_seco: 0, corte_sem_setor: 0, corte_comercial: 0 };
    for (const r of await dax(t, "devolucao", `EVALUATE SUMMARIZECOLUMNS(${SETOR}, ${ff}, "f", [Vl Fat Bruto])`)) {
      const s = setorDe(r[SETOR]);
      if (s) soma[`fat_${s}`] += num(r["[f]"]) ?? 0;
    }
    const motivos: Record<string, number> = {};
    const dev = await dax(t, "devolucao", `EVALUATE CALCULATETABLE(SUMMARIZECOLUMNS(${SETOR}, f_DEVOLUCAO[MOTIVO], ${ff}, "v", [Vl Devolução]),
      f_DEVOLUCAO[MOTIVO] IN {${MOTIVOS.map((x) => `"${x}"`).join(", ")}})`);
    for (const r of dev) {
      const s = setorDe(r[SETOR]), v = num(r["[v]"]) ?? 0;
      if (!s) continue;
      soma[`dev_${s}`] += v;
      const k = `${s.toUpperCase()} | ${rot(r["f_DEVOLUCAO[MOTIVO]"])}`;
      motivos[k] = (motivos[k] ?? 0) + v;
    }
    // Corte por setor (Tiago, 05/11/2026): Seco = cortes feitos por Itajaci ou Marcos Adriano;
    // os demais sao do Frio. Reproduz a planilha de supervisores ao centavo em jun e jul/26.
    // Margarinas e maioneses (Tiago, 11/11/2026): o RCA faz o pedido na filial errada e o
    // corte e do Comercial, nao do CD, seja quem for que cortou.
    const comercial: Record<string, number> = {};
    for (const r of await dax(t, "corte", `EVALUATE SUMMARIZECOLUMNS(f_PCCORTEI[NOMEFUNC], f_PCCORTEI[CODPROD], f_PCCORTEI[PRODUTO], ${fc}, ${CORTE_COBRADO}, "v", [Valor Corte])`)) {
      const v = num(r["[v]"]) ?? 0;
      if (CORTE_COMERCIAL.has(String(r["f_PCCORTEI[CODPROD]"] ?? "").trim())) {
        soma.corte_comercial += v;
        const p = rot(r["f_PCCORTEI[PRODUTO]"]);
        comercial[p] = (comercial[p] ?? 0) + v;
        continue;
      }
      const nome = String(r["f_PCCORTEI[NOMEFUNC]"] ?? "").trim();
      const chave = !nome ? "corte_sem_setor" : /ITAJACI|MARCOS ADRIANO/i.test(nome) ? "corte_seco" : "corte_frio";
      soma[chave] += v;
    }
    const ind: Ind[] = Object.entries(soma).map(([indicador, valor]) => ({ indicador, valor, de: j.de, ate: j.ate }));
    if (soInd) return { ind, quad: [] };
    const quad: Quad[] = Object.entries(motivos).sort((x, y) => y[1] - x[1])
      .map(([rotulo, valor], i) => ({ quadro: "dev_motivo", rotulo, ordem: i + 1, valor }));
    quad.push(...Object.entries(comercial).sort((x, y) => y[1] - x[1])
      .map(([rotulo, valor], i) => ({ quadro: "corte_comercial", rotulo, ordem: i + 1, valor })));
    return { ind, quad };
  },

  async rastreamento(t, am, soInd) {
    const j = janelas(am).mes, f = datas("'dCalendário'[Data]", j);
    const ind = await soIndicadores(t, "cco", f, { ocorrencias: "[Ocorrência Moov]", sem_vinculo: "[Ocorrências Sem Vínculo]" }, j);
    if (soInd) return { ind, quad: [] };
    const quad = [
      ...await quadro(t, "cco", "motivo", "fMoov[Violação]", f, ["[Ocorrência Moov]"]),
      ...await quadro(t, "cco", "vinculo", "fMoov[Status Vínculo]", f, ["[Ocorrência Moov]"]),
      ...await quadro(t, "cco", "motorista", "fMoov[Motorista Resp]", f, ["[Ocorrência Moov]"], TOP),
      ...await quadro(t, "cco", "faixa_horaria", "fMoov[Faixa Horária]", f, ["[Ocorrência Moov]"]),
      ...await quadro(t, "cco", "dia", "'dCalendário'[Data]", f, ["[Ocorrência Moov]"]),
    ];
    // Motor ocioso: as mesmas visoes do geral, so com essa violacao
    const fo = `${f}, TREATAS({"MOTOR OCIOSO"}, fMoov[Violação])`;
    quad.push(
      ...await quadro(t, "cco", "ocioso_vinculo", "fMoov[Status Vínculo]", fo, ["[Ocorrência Moov]"]),
      ...await quadro(t, "cco", "ocioso_dia", "'dCalendário'[Data]", fo, ["[Ocorrência Moov]"]),
      ...await quadro(t, "cco", "ocioso_motorista", "fMoov[Motorista Resp]", fo, ["[Ocorrência Moov]"], TOP + 1),
      ...await quadro(t, "cco", "ocioso_veiculo", "fMoov[Veículo]", fo, ["[Ocorrência Moov]"], TOP),
      ...await quadro(t, "cco", "ocioso_faixa", "fMoov[Faixa Horária]", fo, ["[Ocorrência Moov]"]),
    );
    return { ind, quad };
  },
};

// ---------------------------------------------------------------------------
// Gravacao
// ---------------------------------------------------------------------------
async function capturar(token: string, am: number, modo: "completo" | "valor_atual", secoes: string[] = []) {
  const agora = new Date().toISOString();
  const resumo: Record<string, string> = {};
  // Uma secao por vez, para nao estourar o limite de consultas do Power BI
  for (const [secao, fn] of Object.entries(SECOES)) {
    if (secoes.length && !secoes.includes(secao)) continue;
    try {
      const r = await fn(token, am, modo === "valor_atual");
      if (modo === "valor_atual") {
        for (const i of r.ind) {
          const { error } = await db.from("vo_indicadores")
            .update({ valor_atual: i.valor, atualizado_em: agora })
            .eq("ano_mes", am).eq("secao", secao).eq("indicador", i.indicador);
          if (error) throw error;
        }
      } else {
        const ind = r.ind.map((i) => ({ ano_mes: am, secao, ...i, valor_atual: i.valor, atualizado_em: agora }));
        const quad = r.quad.map((q) => ({ ano_mes: am, secao, ...q, atualizado_em: agora }));
        const { error: e1 } = await db.from("vo_indicadores").delete().eq("ano_mes", am).eq("secao", secao);
        if (e1) throw e1;
        const { error: e2 } = await db.from("vo_quadros").delete().eq("ano_mes", am).eq("secao", secao);
        if (e2) throw e2;
        if (ind.length) { const { error } = await db.from("vo_indicadores").insert(ind); if (error) throw error; }
        for (let i = 0; i < quad.length; i += 1000) {
          const { error } = await db.from("vo_quadros").insert(quad.slice(i, i + 1000));
          if (error) throw error;
        }
      }
      resumo[secao] = "ok";
    } catch (e: any) {
      resumo[secao] = `erro: ${e?.message ?? e}`;
    }
  }
  return resumo;
}

const completo = (resumo: Record<string, string>) => Object.values(resumo).every((s) => s === "ok");

async function statusDe(am: number): Promise<string | null> {
  const { data } = await db.from("vo_periodos").select("status").eq("ano_mes", am).maybeSingle();
  return data?.status ?? null;
}

async function marcar(am: number, congelar: boolean) {
  const agora = new Date().toISOString();
  const linha: any = { ano_mes: am, atualizado_em: agora, status: congelar ? "fechado" : "aberto" };
  if (congelar) linha.congelado_em = agora;
  const { error } = await db.from("vo_periodos").upsert(linha);
  if (error) throw error;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json(405, { erro: "use POST" });

  const tok = req.headers.get("x-sync-token") ?? "";
  if (!tok) return json(401, { erro: "nao autorizado" });
  const { data: ok, error: eTok } = await db.rpc("prod_sync_token_ok", { p_token: tok });
  if (eTok || !ok) return json(401, { erro: "nao autorizado" });

  const body: any = await req.json().catch(() => ({}));
  const pedidos: number[] = Array.isArray(body?.meses)
    ? body.meses.map(Number).filter((m: number) => m > 202000 && m % 100 >= 1 && m % 100 <= 12)
    : [];

  const { data: log } = await db.from("vo_sync_log")
    .insert({ meses: pedidos.length ? pedidos.join(",") : "automatico" }).select("id").single();
  const detalhe: Record<string, any> = {};
  try {
    const token = await tokenPowerBi();
    if (pedidos.length) {
      for (const am of pedidos) {
        if ((await statusDe(am)) === "fechado" && !body.congelar) { detalhe[am] = "fechado (use congelar: true)"; continue; }
        detalhe[am] = await capturar(token, am, "completo", Array.isArray(body.secoes) ? body.secoes.map(String) : []);
        // Mes incompleto nunca e congelado: fica aberto para a proxima rodada
        await marcar(am, !!body.congelar && completo(detalhe[am]));
      }
    } else {
      const { am, dia } = hojeBrasilia();
      const ant = mesAnterior(am);
      if ((await statusDe(ant)) === "fechado") {
        detalhe[ant] = await capturar(token, ant, "valor_atual");
      } else {
        detalhe[ant] = await capturar(token, ant, "completo");
        await marcar(ant, dia >= DIA_CONGELAR && completo(detalhe[ant]));
      }
      detalhe[am] = await capturar(token, am, "completo");
      await marcar(am, false);
      // A partir do dia 26 o periodo de 26 a 25 ja e o do mes seguinte (corte, faturamento
      // de 26 a 25 e metas por setor). Sem isto o corte do dia 26 em diante so entrava no
      // dia 1 (Tiago, 27/11/2026).
      if (dia >= 26) {
        const prox = am % 100 === 12 ? am + 89 : am + 1;
        if ((await statusDe(prox)) !== "fechado") {
          detalhe[prox] = await capturar(token, prox, "completo", PERIODO_26_A_25);
          await marcar(prox, false);
        }
      }
      // Meses ja fechados: so a lista de cargas do WinThor (notas que entraram depois)
      for (let k = 0, mm = mesAnterior(ant); k < MESES_CARGA_WIN - 1; k++, mm = mesAnterior(mm)) {
        detalhe[mm] = { carga_win: await atualizarCargaWin(token, mm) };
      }
      if ((await statusDe(ant)) === "fechado") detalhe[ant].carga_win = await atualizarCargaWin(token, ant);
    }
    const falhas = Object.values(detalhe).some((d) => typeof d === "object" && Object.values(d).some((s: any) => String(s).startsWith("erro")));
    await db.from("vo_sync_log").update({
      finalizado_em: new Date().toISOString(), status: falhas ? "parcial" : "ok", detalhe,
    }).eq("id", log?.id);
    return json(200, { ok: !falhas, detalhe });
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    console.error("sync-visao-operacao:", msg);
    await db.from("vo_sync_log").update({
      finalizado_em: new Date().toISOString(), status: "erro", erro: msg, detalhe,
    }).eq("id", log?.id);
    return json(500, { ok: false, erro: msg, detalhe });
  }
});
