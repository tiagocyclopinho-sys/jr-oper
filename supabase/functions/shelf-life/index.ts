// deno-lint-ignore-file no-explicit-any
// =============================================================================
// SHELF LIFE - JR DISTRIBUIDORA
//
// Só leitura. Devolve as linhas do relatório "Shelf Life" do Power BI (mesma
// tabela que o Tiago exportava à mão) para o script local que gera e imprime a
// conferência semanal de datas do CD (pasta "shelf-life", fora do JR-Oper).
// Não grava nada no banco e não altera o Power BI.
//
// Chamada: POST com cabeçalho x-shelf-token. A chave fica só no PC do Tiago
// (%LOCALAPPDATA%\ShelfLife\token.txt); aqui fica apenas o SHA-256 dela, que não
// revela a chave. Para trocar: gerar outra chave no PC e trocar CHAVE_SHA256.
// Corpo:
//   { "acao": "dados" }                     linhas com 1 a 90 dias + vencidos
//   { "acao": "dados", "dias_max": 40 }      muda o teto de dias
//   { "acao": "dados", "codprods": [25198] } sob demanda: só esses produtos, sem teto
// Resposta: { atualizacao: {status, inicio, fim}, linhas: [...], vencidos: [...] }
//
// Filtros iguais aos do painel: depósito fora de 60/70/99, setor fora de
// USO INTERNO, Qtd Validade >= 1 (vencidos: > 0), dias > 0 (vencidos: < 0).
// Deploy com verify_jwt = false. Segredos: PBI_CLIENT_ID e PBI_CLIENT_SECRET.
// =============================================================================

const CHAVE_SHA256 = "86816de4021f5788553e0e6481c1dfc494eee62b4cf99838bd50fbbc94653cb4";
const TENANT = "jrdistribuidora.net.br";
const WORKSPACE_ID = "d445377b-c93f-4454-aec1-24cda9003962"; // LOGISTICA
const DATASET_ID = "00c32624-cb58-4afb-b34f-33ddb2d4954e"; // Shelf Life
const API = `https://api.powerbi.com/v1.0/myorg/groups/${WORKSPACE_ID}/datasets/${DATASET_ID}`;

async function chaveOk(tok: string): Promise<boolean> {
  if (!tok) return false;
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tok.trim()));
  const hex = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
  let dif = hex.length ^ CHAVE_SHA256.length;
  for (let i = 0; i < hex.length && i < CHAVE_SHA256.length; i++) dif |= hex.charCodeAt(i) ^ CHAVE_SHA256.charCodeAt(i);
  return dif === 0;
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

// Repete uma vez após 20 s quando o Power BI devolve 429 (muitas chamadas).
async function chamar(token: string, caminho: string, init: RequestInit = {}): Promise<any> {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const r = await fetch(`${API}${caminho}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    const txt = await r.text();
    if (r.status === 429 && tentativa === 0) { await espera(20000); continue; }
    if (!r.ok) throw new Error(`Power BI ${caminho} ${r.status}: ${txt.slice(0, 600)}`);
    return JSON.parse(txt);
  }
}

async function dax(token: string, query: string): Promise<any[]> {
  const j = await chamar(token, "/executeQueries", {
    method: "POST",
    body: JSON.stringify({ queries: [{ query }], serializerSettings: { includeNulls: true } }),
  });
  return j.results?.[0]?.tables?.[0]?.rows ?? [];
}

const COLUNAS = `
      f_PCESTENDERECO[CODPROD], dim_PCPRODUT[DESCRICAO], f_PCESTENDERECO[DTVAL],
      dim_PCENDERECO[DEPOSITO], dim_PCENDERECO[RUA], dim_PCENDERECO[PREDIO],
      dim_PCENDERECO[NIVEL], dim_PCENDERECO[APTO],
      "Qtd", [Qtd Validade], "Dias", [Dias para Vencer]`;

function consulta(condicao: string, extra = ""): string {
  return `EVALUATE
CALCULATETABLE(
  FILTER(SUMMARIZECOLUMNS(${COLUNAS}), ${condicao}),
  NOT dim_PCENDERECO[SETOR] IN {"USO INTERNO"},
  NOT dim_PCENDERECO[DEPOSITO] IN {60, 70, 99}${extra}
)`;
}

function limpar(l: any) {
  return {
    codprod: l["f_PCESTENDERECO[CODPROD]"],
    descricao: l["dim_PCPRODUT[DESCRICAO]"],
    validade: String(l["f_PCESTENDERECO[DTVAL]"] ?? "").slice(0, 10),
    deposito: l["dim_PCENDERECO[DEPOSITO]"],
    rua: l["dim_PCENDERECO[RUA]"],
    predio: l["dim_PCENDERECO[PREDIO]"],
    nivel: l["dim_PCENDERECO[NIVEL]"],
    apto: l["dim_PCENDERECO[APTO]"],
    quantidade: l["[Qtd]"],
    dias: l["[Dias]"],
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json(405, { erro: "use POST" });

  if (!(await chaveOk(req.headers.get("x-shelf-token") ?? ""))) return json(401, { erro: "nao autorizado" });

  const body: any = await req.json().catch(() => ({}));
  if ((body.acao ?? "dados") !== "dados") return json(400, { erro: "acao invalida (dados)" });

  try {
    const token = await tokenPowerBi();

    const ref = (await chamar(token, "/refreshes?$top=1")).value?.[0] ?? null;
    const atualizacao = ref
      ? { status: ref.status, inicio: ref.startTime ?? null, fim: ref.endTime ?? null }
      : null;

    const codprods: number[] = Array.isArray(body.codprods)
      ? body.codprods.map((c: any) => Math.trunc(Number(c))).filter((c: number) => c > 0)
      : [];
    let linhas: any[];
    if (codprods.length) {
      linhas = await dax(token, consulta("[Qtd] >= 1 && [Dias] > 0",
        `,\n  f_PCESTENDERECO[CODPROD] IN {${codprods.join(", ")}}`));
    } else {
      const teto = Math.min(Math.max(Math.trunc(Number(body.dias_max) || 90), 1), 3650);
      linhas = await dax(token, consulta(`[Qtd] >= 1 && [Dias] > 0 && [Dias] <= ${teto}`));
    }
    const vencidos = await dax(token, consulta("[Qtd] > 0 && [Dias] < 0"));

    return json(200, {
      ok: true,
      gerado_em: new Date().toISOString(),
      atualizacao,
      linhas: linhas.map(limpar),
      vencidos: vencidos.map(limpar),
    });
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    console.error("shelf-life:", msg);
    return json(500, { ok: false, erro: msg });
  }
});
