// deno-lint-ignore-file no-explicit-any
// =============================================================================
// LER NF - JR DISTRIBUIDORA (08/12/2026, JR-Oper 7.26.0)
//
// Recebe a DANFE (PDF ou foto) anexada na abertura da Devolucao SAC e devolve
// os dados para pre-preencher a devolucao: numero da NF, cliente, carga
// (CARREGAMENTO dos dados adicionais), itens com quantidade e valor, e o que
// estiver ESCRITO A MAO (ex.: "Faltou", quantidades riscadas, assinatura).
// Nao grava a devolucao: quem confere e registra e o atendente.
//
// Chamada: POST JSON
//   { arquivo: "<base64 sem prefixo>", tipo: "application/pdf"|"image/jpeg"|...,
//     usuario: "NOME", motivos: ["AVARIA", "FALTA", ...] }
// Cabecalho apikey = chave publica do app (a mesma de js/config.js).
// Resposta: { ok: true, dados: {...} } ou { ok: false, erro: "..." }
//
// Deploy com verify_jwt = false (a chave publica sb_publishable nao e JWT).
// Protecao: apikey igual a chave publica + teto de LIMITE_DIA leituras/dia
// (tabela nf_leituras, migration 103) + tamanho maximo do arquivo.
// Segredo: ANTHROPIC_API_KEY (o mesmo do bot do WhatsApp).
// =============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const CHAVE_PUBLICA = "sb_publishable_oX9VhXUCTJYqGJ-9MgusuQ_eKF-B0KN";
const MODELO_IA = "claude-sonnet-5-5";      // mesmo do bot (escolha do Tiago em 04/12)
const LIMITE_DIA = 150;                     // leituras por dia (todas as pessoas)
const MAX_BYTES = 9 * 1024 * 1024;          // arquivo decodificado
const TIPOS = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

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

const db = createClient(SUPABASE_URL, chaveServico(), {
  auth: { persistSession: false, autoRefreshToken: false },
});
const ia = ANTHROPIC_KEY ? new Anthropic({ apiKey: ANTHROPIC_KEY }) : null;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8" } });

const SISTEMA = `Você lê notas fiscais (DANFE de NF-e) da JR Distribuidora (Cardoso Transporte e Distribuição, Araguaína-TO), uma distribuidora de alimentos.
O arquivo é o PDF da DANFE ou uma FOTO dela (pode estar torta, amassada ou com sombra). O atendente vai abrir uma DEVOLUÇÃO a partir dessa nota.
Extraia os dados exatamente como impressos. Regras:
- nota_fiscal: só os dígitos do número da NF, sem zeros à esquerda (ex.: "272978").
- chave_acesso: os 44 dígitos da chave de acesso, sem espaços. "" se não ler com certeza.
- data_emissao: DD/MM/AAAA. "" se não ler.
- cliente_codigo: em DADOS ADICIONAIS aparece "CLIENTE: 13150 - NOME". Só os dígitos. "" se não houver.
- cliente_nome: razão social do DESTINATÁRIO.
- cliente_cnpj: CNPJ/CPF do destinatário, só dígitos.
- cliente_cidade: município do destinatário.
- carga_numero: em DADOS ADICIONAIS, o número depois de "CARREGAMENTO:" (normalmente 5 dígitos, ex.: 45815). NÃO é o NUM TRANS VENDA nem o NUM PED. "" se não houver.
- num_transacao: número depois de "NUM TRANS VENDA:". "" se não houver.
- rca: o texto depois de "RCA:" (código e nome). "" se não houver.
- placa: placa do veículo no quadro do transportador. "" se não houver.
- valor_total_nota: VALOR TOTAL DA NOTA, número com ponto decimal.
- itens: TODOS os produtos da nota, na ordem, sem pular nenhum (confira pelo número do item 0001, 0002...). Para cada um:
  - codigo: só os dígitos do CÓDIGO do produto.
  - descricao: como impressa.
  - quantidade: a quantidade da PRIMEIRA unidade da coluna QTD (a unidade de venda cujo preço é o VLR UNIT). Ex.: "24 UN / 2 CX" -> 24.
  - unidade: a unidade dessa quantidade (ex.: "UN", "CX", "KG").
  - embalagem: a segunda quantidade/unidade, se houver (ex.: "2 CX"). "" se não houver.
  - valor_unitario: VLR UNIT, número com ponto decimal, com todas as casas impressas.
  - valor_total: VLR TOTAL do item.
  - anotado: true se houver marca ou anotação À MÃO sobre esse item (risco, círculo, seta, número escrito ao lado, "faltou", "avaria" etc.).
  - quantidade_anotada: se a anotação à mão disser uma quantidade devolvida/faltante para esse item, esse número (na mesma unidade de "quantidade" quando der para saber); senão 0.
- anotacoes_manuscritas: transcreva tudo que estiver escrito À MÃO na nota (palavras, números, nomes), separado por " | ". Não inclua o que é impresso. "" se não houver.
- devolucao_indicada: "total" se a anotação à mão indicar que a nota inteira voltou/faltou (ex.: "faltou" ou "devolvido" abrangendo todos os itens, ou um traço sobre todos); "parcial" se indicar só alguns itens ou quantidades; "indefinido" se não houver indicação.
- motivo_sugerido: escolha da lista de motivos o que corresponde à anotação à mão (ex.: "Faltou" -> o motivo de falta). "" se não houver anotação de motivo ou se nenhum servir.
- legivel: false se o arquivo não for uma DANFE ou estiver ilegível demais para confiar nos itens.
- avisos: o que ficou duvidoso (ex.: "valor do item 3 ilegível", "foto cortada, podem faltar itens"). "" se nada.
Nunca invente: campo que não der para ler fica "" ou 0.`;

function schema(motivos: string[]) {
  return {
    type: "object", additionalProperties: false,
    required: ["nota_fiscal", "chave_acesso", "data_emissao", "cliente_codigo", "cliente_nome", "cliente_cnpj", "cliente_cidade",
      "carga_numero", "num_transacao", "rca", "placa", "valor_total_nota", "itens", "anotacoes_manuscritas",
      "devolucao_indicada", "motivo_sugerido", "legivel", "avisos"],
    properties: {
      nota_fiscal: { type: "string" },
      chave_acesso: { type: "string" },
      data_emissao: { type: "string" },
      cliente_codigo: { type: "string" },
      cliente_nome: { type: "string" },
      cliente_cnpj: { type: "string" },
      cliente_cidade: { type: "string" },
      carga_numero: { type: "string" },
      num_transacao: { type: "string" },
      rca: { type: "string" },
      placa: { type: "string" },
      valor_total_nota: { type: "number" },
      itens: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["codigo", "descricao", "quantidade", "unidade", "embalagem", "valor_unitario", "valor_total", "anotado", "quantidade_anotada"],
          properties: {
            codigo: { type: "string" },
            descricao: { type: "string" },
            quantidade: { type: "number" },
            unidade: { type: "string" },
            embalagem: { type: "string" },
            valor_unitario: { type: "number" },
            valor_total: { type: "number" },
            anotado: { type: "boolean" },
            quantidade_anotada: { type: "number" },
          },
        },
      },
      anotacoes_manuscritas: { type: "string" },
      devolucao_indicada: { type: "string", enum: ["total", "parcial", "indefinido"] },
      motivo_sugerido: { type: "string", enum: [...motivos, ""] },
      legivel: { type: "boolean" },
      avisos: { type: "string" },
    },
  };
}

async function registrar(linha: Record<string, unknown>) {
  try { await db.from("nf_leituras").insert(linha); } catch (_) { /* log nao derruba a leitura */ }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, erro: "Use POST." }, 405);
  if ((req.headers.get("apikey") ?? "") !== CHAVE_PUBLICA) return json({ ok: false, erro: "Acesso negado." }, 401);
  if (!ia) return json({ ok: false, erro: "IA desligada (falta ANTHROPIC_API_KEY)." }, 503);

  const inicio = Date.now();
  let corpo: any;
  try { corpo = await req.json(); } catch (_) { return json({ ok: false, erro: "Corpo inválido." }, 400); }
  const tipo = String(corpo?.tipo ?? "").toLowerCase();
  const b64 = String(corpo?.arquivo ?? "").replace(/^data:[^,]*,/, "");
  const usuario = String(corpo?.usuario ?? "").slice(0, 80);
  const motivos = (Array.isArray(corpo?.motivos) ? corpo.motivos : [])
    .map((m: unknown) => String(m ?? "").trim()).filter((m: string) => m && m.length <= 120).slice(0, 80);
  const motivosUnicos = [...new Set<string>(motivos)];
  if (!TIPOS.includes(tipo)) return json({ ok: false, erro: "Envie PDF ou foto (JPG/PNG)." }, 400);
  const bytes = Math.floor(b64.length * 3 / 4);
  if (!b64 || bytes > MAX_BYTES) return json({ ok: false, erro: "Arquivo vazio ou maior que 9 MB." }, 400);

  // Teto diario (horario de Brasilia)
  const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const { count } = await db.from("nf_leituras").select("id", { count: "exact", head: true })
    .gte("criado_em", hoje + "T03:00:00Z");
  if ((count ?? 0) >= LIMITE_DIA) {
    return json({ ok: false, erro: `Limite de ${LIMITE_DIA} leituras de NF por dia atingido. Preencha à mão ou tente amanhã.` }, 429);
  }

  const bloco = tipo === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } }
    : { type: "image", source: { type: "base64", media_type: tipo, data: b64 } };
  const lista = motivosUnicos.length ? motivosUnicos.join(" | ") : "(nenhum)";

  try {
    const resp: any = await ia.beta.messages.create({
      model: MODELO_IA,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: { type: "json_schema", schema: schema(motivosUnicos) } },
      system: SISTEMA,
      messages: [{ role: "user", content: [bloco, { type: "text", text: "Motivos de devolução cadastrados: " + lista }] }],
    } as any);
    if (resp.stop_reason === "refusal") throw new Error("a IA recusou o arquivo");
    if (resp.stop_reason === "max_tokens") throw new Error("nota grande demais para uma leitura");
    const texto = (resp.content ?? []).find((b: any) => b.type === "text");
    if (!texto) throw new Error(`IA sem resposta (${resp.stop_reason})`);
    const dados = JSON.parse(texto.text);
    await registrar({
      usuario, tipo, bytes, ok: true, nota_fiscal: dados.nota_fiscal || null, cliente: dados.cliente_nome || null,
      itens: (dados.itens ?? []).length, tokens_in: resp.usage?.input_tokens ?? null,
      tokens_out: resp.usage?.output_tokens ?? null, ms: Date.now() - inicio,
    });
    return json({ ok: true, dados });
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 300);
    await registrar({ usuario, tipo, bytes, ok: false, erro: msg, ms: Date.now() - inicio });
    return json({ ok: false, erro: "Não consegui ler a NF: " + msg }, 502);
  }
});
