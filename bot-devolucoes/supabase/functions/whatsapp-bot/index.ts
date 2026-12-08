// deno-lint-ignore-file no-explicit-any
// =============================================================================
// BOT DE DEVOLUCOES NO WHATSAPP - JR DISTRIBUIDORA (com IA opcional)
//
// Coexistencia via Dualhook: o SAC continua no app WhatsApp Business e o bot
// usa o mesmo numero pela Cloud API. A Meta entrega as mensagens direto aqui
// (Webhook Override); as respostas saem pela Runtime API do Dualhook.
//
// Comportamento
//   - O bot so entra na conversa quando o motorista abre o chamado:
//     /devolucao ou #devolucao no comeco da mensagem (05/12). "devolucao" solta
//     so recebe a dica; solicitacao parada 5 min expira sozinha (wa_minutos_coleta).
//     Qualquer outra conversa fica com o SAC e NAO e gravada.
//   - Primeiro uso de um numero: o motorista escolhe o proprio nome na lista.
//   - Perguntas fixas (mesma ordem do bot do Telegram); no fim, resumo e envio.
//   - O SAC responde no proprio app, na conversa do motorista:
//       DEV 149              -> ocorrencia aberta (grava o numero da DEV)
//       #reprovar <motivo>   -> reprovada
//       #complemento <texto> -> pede complemento ao motorista
//       #desvincular         -> desfaz o vinculo deste numero com o motorista
//     (chegam aqui pelo webhook smb_message_echoes)
//   - Se o SAC escrever outra coisa no meio das perguntas, o bot PAUSA: nao
//     responde nem grava a conversa ate o motorista tocar em um botao do bot
//     ou escrever "continuar" ("cancelar" tambem vale).
//   - MODO IA (com ANTHROPIC_API_KEY): depois de escrever "devolucao", o motorista manda tudo de uma vez
//     (audio, texto, fotos, localizacao). Depois de ESPERA_IA_MS sem mensagem
//     nova, os audios sao transcritos (GROQ_API_KEY whisper-large-v3-turbo, ou OPENAI_API_KEY gpt-transcribe), o
//     Claude (Sonnet 5.5, ate 4 fotos reduzidas) le o relato e as fotos e o bot manda UM resumo.
//     So pergunta o que faltar (cliente, motivo, total/parcial, NF, itens,
//     nota de devolucao do cliente e acerto abatimento/PIX, fotos minimas do
//     motivo e canhoto - 05/12; numero da carga, sugerido pela Largada - 08/12).
//     Se a IA falhar, cai no roteiro antigo de perguntas.
//   - Janela de 24 h da Meta: o bot so manda mensagem livre se o motorista
//     escreveu nas ultimas 24 h. Fora disso, o pedido de complemento sai pelo
//     modelo aprovado (bot_config: wa_modelo_complemento, padrao
//     "complemento_devolucao", pt_BR, 2 variaveis: protocolo e pedido).
//
// Rotas
//   GET  ?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...  verificacao da Meta
//   POST ?k=<wa_webhook_chave>  ou  POST /<wa_webhook_chave>          webhook (Meta)
//   GET  ?acao=status&k=<wa_webhook_chave>                           situacao (simulacao ou real)
//
// Segredo: DUALHOOK_KEY (dh_live_...). Sem ele = MODO SIMULACAO: nada e
// enviado, as respostas vao para a tabela whatsapp_saida_simulada.
// Deploy com verify_jwt = false (quem chama e a Meta); a protecao e a chave
// na URL + a conferencia do WABA e do phone_number_id.
// =============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";
import { encodeBase64 } from "jsr:@std/encoding/base64";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const DH_KEY = Deno.env.get("DUALHOOK_KEY") ?? "";
const DH = "https://api.dualhook.com/v25.0";
const SIMULACAO = !DH_KEY;
const BUCKET = "devolucoes-telegram";
const HORAS_ABANDONO = 24;
// Solicitacao parada expira depois de N minutos (Tiago, 05/12: 5 min).
// Ajustavel sem publicar: bot_config chave wa_minutos_coleta.
const MINUTOS_COLETA_PADRAO = 5;
async function minutosColeta(): Promise<number> {
  const n = Number(await cfg("wa_minutos_coleta"));
  return n > 0 ? n : MINUTOS_COLETA_PADRAO;
}
const ESPERA_ALBUM_MS = 3500;

// IA
const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const OPENAI_KEY = Deno.env.get("OPENAI_API_KEY") ?? "";
const GROQ_KEY = Deno.env.get("GROQ_API_KEY") ?? "";   // alternativa sem cartao de credito (04/12)
const TRANSCRICAO = !!(GROQ_KEY || OPENAI_KEY);
const IA_ATIVA = !!ANTHROPIC_KEY;
const ia = IA_ATIVA ? new Anthropic({ apiKey: ANTHROPIC_KEY }) : null;
const MODELO_IA = "claude-sonnet-5-5";   // escolha do Tiago em 04/12 (custo)
const ESPERA_IA_MS = 12000;   // silencio antes de ler o relato
const MAX_FOTOS_IA = 4;        // as mais recentes (o canhoto costuma vir por ultimo)
const LADO_FOTO_IA = 1024;     // fotos reduzidas antes de ir para a IA (custo)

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

// ---------------------------------------------------------------------------
// Utilitarios
// ---------------------------------------------------------------------------
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

const semAcento = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

const corta = (s: unknown, n: number) => {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

// DDD + 8 ultimos digitos: casa o numero com e sem o 9 (a Meta as vezes manda sem)
function chaveTelefone(waId: string): string {
  const d = String(waId ?? "").replace(/\D/g, "");
  if (d.startsWith("55") && d.length >= 12) {
    const ddd = d.slice(2, 4);
    let num = d.slice(4);
    if (num.length === 9 && num.startsWith("9")) num = num.slice(1);
    return ddd + num;
  }
  return d;
}

async function cfg(chave: string): Promise<string | null> {
  const { data } = await db.from("bot_config").select("valor").eq("chave", chave).maybeSingle();
  return data?.valor ?? null;
}

// ---------------------------------------------------------------------------
// Envio (Dualhook Runtime API ou simulacao)
// ---------------------------------------------------------------------------
async function enviarWA(para: string, msg: Record<string, unknown>): Promise<any> {
  const corpo = { messaging_product: "whatsapp", recipient_type: "individual", to: para, ...msg };
  if (SIMULACAO) {
    await db.from("whatsapp_saida_simulada").insert({ para, corpo });
    return { simulado: true };
  }
  const phoneId = await cfg("wa_phone_number_id");
  const r = await fetch(`${DH}/${phoneId}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${DH_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(corpo),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) console.error(`[envio] ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  return j;
}

const texto = (para: string, body: string) =>
  enviarWA(para, { type: "text", text: { body: corta(body, 4096), preview_url: false } });

// ate 3 botoes; titulo ate 20 caracteres
const botoes = (para: string, body: string, lista: [string, string][]) =>
  enviarWA(para, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: corta(body, 1024) },
      action: { buttons: lista.slice(0, 3).map(([id, t]) => ({ type: "reply", reply: { id, title: corta(t, 20) } })) },
    },
  });

// ate 10 linhas; titulo ate 24, descricao ate 72
const listaOpcoes = (para: string, body: string, botao: string, linhas: { id: string; title: string; description?: string }[]) =>
  enviarWA(para, {
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: corta(body, 1024) },
      action: {
        button: corta(botao, 20),
        sections: [{
          title: "Opções",
          rows: linhas.slice(0, 10).map((l) => ({
            id: l.id, title: corta(l.title, 24), ...(l.description ? { description: corta(l.description, 72) } : {}),
          })),
        }],
      },
    },
  });

const pedirLocalizacao = (para: string, body: string) =>
  enviarWA(para, {
    type: "interactive",
    interactive: { type: "location_request_message", body: { text: corta(body, 1024) }, action: { name: "send_location" } },
  });

// ---------------------------------------------------------------------------
// Banco
// ---------------------------------------------------------------------------
async function vinculoDo(waId: string) {
  const { data } = await db.from("motoristas_whatsapp").select("*, motoristas(nome, ativo, is_deleted)")
    .eq("telefone_chave", chaveTelefone(waId)).eq("ativo", true).maybeSingle();
  if (!data || data.motoristas?.is_deleted || data.motoristas?.ativo === false) return null;
  return data;
}

// O motorista escreveu nas ultimas 24 h? (margem de 30 min)
const janelaAberta = (vinc: any) =>
  !!vinc?.ultima_msg_motorista_em &&
  Date.now() - new Date(vinc.ultima_msg_motorista_em).getTime() < 23.5 * 3600e3;

// Marca a hora da ultima mensagem do motorista (sem guardar o conteudo)
async function marcarJanela(waId: string) {
  await db.from("motoristas_whatsapp").update({ ultima_msg_motorista_em: new Date().toISOString() })
    .eq("telefone_chave", chaveTelefone(waId)).eq("ativo", true);
}

// Pedido de complemento pelo modelo aprovado (fora da janela de 24 h).
// Variavel de modelo nao aceita quebra de linha nem 4+ espacos seguidos.
async function modeloComplemento(wa: string, sol: any, pedido: string) {
  const nome = (await cfg("wa_modelo_complemento")) || "complemento_devolucao";
  const limpa = (t: string) => corta(String(t).replace(/\s+/g, " ").trim(), 500);
  return enviarWA(wa, {
    type: "template",
    template: {
      name: nome, language: { code: "pt_BR" },
      components: [{ type: "body", parameters: [
        { type: "text", text: limpa(sol.protocolo) }, { type: "text", text: limpa(pedido) },
      ] }],
    },
  });
}

// Ha perguntas em andamento para este motorista?
async function emAndamento(vinc: any): Promise<boolean> {
  return !!(vinc.solicitacao_ativa_id || (await solEmColeta(vinc.motorista_id)));
}

// O que o motorista pode mandar para o bot durante a pausa
const FALA_COM_BOT_PAUSADO = (botao: string | null, txt: string) =>
  !!botao || ["continuar", "cancelar"].includes(semAcento(txt));

async function carregarSol(id: number) {
  const { data } = await db.from("solicitacoes_devolucao").select("*").eq("id", id).maybeSingle();
  return data;
}

// Solicitacao em preenchimento. Parada ha mais de minutosColeta() expira aqui
// mesmo, para nao ficar capturando a conversa do motorista com o SAC.
async function solEmColeta(motoristaId: number) {
  const { data } = await db.from("solicitacoes_devolucao").select("*")
    .eq("motorista_id", motoristaId).eq("status", "em_coleta").maybeSingle();
  if (!data) return null;
  const minutos = await minutosColeta();
  if (Date.now() - new Date(data.ultima_interacao_em).getTime() <= minutos * 60e3) return data;
  // so um dos pedidos simultaneos cancela (e grava o historico)
  const { data: feito } = await db.from("solicitacoes_devolucao")
    .update({ status: "cancelada", etapa: null }).eq("id", data.id).eq("status", "em_coleta").select("id");
  if (feito?.length) await historico(data.id, "em_coleta", "cancelada", "sistema", "bot", `expirou: ${minutos} min parada`);
  return null;
}

async function atualizarSol(id: number, campos: Record<string, unknown>) {
  const { data, error } = await db.from("solicitacoes_devolucao")
    .update({ ...campos, ultima_interacao_em: new Date().toISOString() }).eq("id", id).select("*").single();
  if (error) throw new Error(`atualizarSol: ${error.message}`);
  return data;
}

async function motivo(codigo: string | null) {
  if (!codigo) return null;
  const { data } = await db.from("motivos_devolucao").select("*").eq("codigo", codigo).maybeSingle();
  return data;
}

async function contarAnexos(solId: number, tipos: string[]) {
  const { count } = await db.from("solicitacao_anexos").select("id", { count: "exact", head: true })
    .eq("solicitacao_id", solId).in("tipo", tipos);
  return count ?? 0;
}

async function itensDa(solId: number) {
  const { data } = await db.from("solicitacao_itens").select("id, texto").eq("solicitacao_id", solId).order("id");
  return data ?? [];
}

async function historico(solId: number, de: string | null, para: string | null,
                         autorTipo: string, autorNome: string, comentario: string | null) {
  await db.from("solicitacao_historico").insert({
    solicitacao_id: solId, status_anterior: de, status_novo: para,
    autor_tipo: autorTipo, autor_nome: autorNome, comentario,
  });
}

async function mudarStatus(sol: any, novo: string, campos: Record<string, unknown>,
                           autorTipo: string, autorNome: string, comentario: string | null) {
  const nova = await atualizarSol(sol.id, { ...campos, status: novo });
  await historico(sol.id, sol.status, novo, autorTipo, autorNome, comentario);
  return nova;
}

// Baixa a midia pelo Dualhook. O /content pode redirecionar para o servidor de
// midia da Meta; o fetch descarta o Authorization no redirecionamento entre
// dominios (era o 401 de 04/12), entao o redirecionamento e seguido a mao.
// Se ainda falhar, tenta pelo endereco que a consulta da midia devolve.
async function baixarMidia(mediaId: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const auth = { authorization: `Bearer ${DH_KEY}` };
  const pegar = async (url: string) => {
    let r = await fetch(url, { headers: auth, redirect: "manual" });
    const loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc) {
      const destino = new URL(loc, url).toString();
      const mesmoHost = new URL(destino).host === new URL(url).host;
      r = await fetch(destino, { headers: mesmoHost ? auth : {} });
      if (!r.ok && !mesmoHost) r = await fetch(destino, { headers: auth });
    }
    return r;
  };
  const falhas: string[] = [];
  let r = await pegar(`${DH}/${mediaId}/content`);
  if (!r.ok) {
    falhas.push(`content ${r.status} ${(await r.text().catch(() => "")).slice(0, 160)} req=${r.headers.get("x-dualhook-request-id") ?? "-"}`);
    const m = await fetch(`${DH}/${mediaId}?phone_number_id=${await cfg("wa_phone_number_id")}`, { headers: auth });
    const mj: any = await m.json().catch(() => ({}));
    if (m.ok && mj.url) {
      r = await pegar(mj.url);
      if (!r.ok) falhas.push(`url ${r.status}`);
    } else {
      falhas.push(`meta ${m.status} ${JSON.stringify(mj).slice(0, 160)}`);
    }
  }
  if (!r.ok) throw new Error(falhas.join(" | "));
  return { bytes: new Uint8Array(await r.arrayBuffer()), mime: r.headers.get("content-type") ?? "application/octet-stream" };
}

// Guarda a midia do motorista no bucket privado. Devolve o id do anexo e os
// bytes (para transcrever o audio). Sem download, fica so o media_id.
async function salvarAnexo(sol: any, msg: any, tipo: string, baixado?: { bytes: Uint8Array; mime: string } | null) {
  const midiaWa = msg.image ?? msg.document ?? msg.audio ?? msg.video;
  const midia = msg.type === "image" ? "photo" : msg.type === "audio" ? (msg.audio?.voice ? "voice" : "audio") : msg.type;
  const { data: anexo, error } = await db.from("solicitacao_anexos").insert({
    solicitacao_id: sol.id, tipo, midia, whatsapp_media_id: midiaWa?.id ?? null,
    mime_type: midiaWa?.mime_type ?? null,
  }).select("id").single();
  if (error) throw new Error(`salvarAnexo: ${error.message}`);
  let arq = baixado ?? null;
  if (!arq && !SIMULACAO && midiaWa?.id) {
    try { arq = await baixarMidia(midiaWa.id); }
    catch (e) { console.error(`[midia] ${(e as Error).message}`); }
  }
  if (arq) {
    try {
      const mime = (midiaWa?.mime_type ?? arq.mime).split(";")[0].trim();
      const ext = (mime.split("/")[1] ?? "bin").replace("jpeg", "jpg");
      const caminho = `whatsapp/${sol.id}/${tipo}-${anexo.id}.${ext}`;
      const up = await db.storage.from(BUCKET).upload(caminho, arq.bytes, { contentType: mime, upsert: false });
      if (up.error) throw new Error(up.error.message);
      await db.from("solicitacao_anexos").update({ storage_path: caminho, tamanho_bytes: arq.bytes.length }).eq("id", anexo.id);
    } catch (e) {
      console.error(`[midia-upload] ${(e as Error).message}`);
    }
  }
  return { id: anexo.id as number, arq };
}

// ---------------------------------------------------------------------------
// Carga (08/12): o bot sugere as cargas do motorista na Largada (hoje/ontem)
// ---------------------------------------------------------------------------
async function cargasSugeridas(sol: any): Promise<any[]> {
  if (!sol.motorista_nome) return [];
  const { data, error } = await db.rpc("bot_cargas_do_motorista", { p_nome: sol.motorista_nome, p_dias: 2 });
  if (error) { console.error("[cargas]", error.message); return []; }
  return (data ?? []).sort((a: any, b: any) => String(b.data_saida).localeCompare(String(a.data_saida)));
}

// Grava a carga. Fora da Largada a carga vale mesmo assim (o SAC confere).
async function gravarCarga(sol: any, valor: string, confirmar: boolean) {
  const carga = String(valor ?? "").replace(/\D/g, "");
  if (carga.length < 3 || carga.length > 10) return null;
  const { data: info } = await db.rpc("bot_carga_info", { p_carga: carga });
  const nova = await atualizarSol(sol.id, { carga_numero: carga });
  const aviso = info?.length ? "" : "⚠️ Não achei a carga *" + carga + "* na Largada. Pode seguir; o SAC confere.";
  if (confirmar || aviso) await texto(sol.wa_id, confirmar ? `✔️ Carga *${carga}* anotada.` + (aviso ? "\n" + aviso : "") : aviso);
  return nova;
}

// ---------------------------------------------------------------------------
// Fluxo de perguntas
// ---------------------------------------------------------------------------
const ORDEM = ["nf", "carga", "cliente", "motivo", "tipo", "itens", "nfd", "acerto", "fotos", "canhoto", "localizacao", "observacoes", "resumo"];

async function pendencias(sol: any) {
  const m = await motivo(sol.motivo_codigo);
  const faltas: { etapa: string; texto: string }[] = [];
  if (!sol.nota_fiscal) faltas.push({ etapa: "nf", texto: "número da nota fiscal" });
  if (!sol.carga_numero) faltas.push({ etapa: "carga", texto: "número da carga" });
  if (!sol.cliente_id && !sol.cliente_nome) faltas.push({ etapa: "cliente", texto: "cliente" });
  if (!sol.motivo_codigo) faltas.push({ etapa: "motivo", texto: "motivo" });
  if (!sol.tipo_devolucao) faltas.push({ etapa: "tipo", texto: "se é total ou parcial" });
  if (sol.tipo_devolucao === "parcial" && (await itensDa(sol.id)).length === 0) {
    faltas.push({ etapa: "itens", texto: "itens devolvidos" });
  }
  if (sol.cliente_emite_nfd == null) faltas.push({ etapa: "nfd", texto: "se o cliente emite nota de devolução" });
  if (!sol.acerto) faltas.push({ etapa: "acerto", texto: "como fica o acerto" });
  const min = m?.min_fotos ?? 0;
  if (min > 0 && (await contarAnexos(sol.id, ["foto_produto"])) < min) {
    faltas.push({ etapa: "fotos", texto: `pelo menos ${min} foto(s)` });
  }
  if ((m?.exige_canhoto ?? true) && !sol.canhoto_justificativa && (await contarAnexos(sol.id, ["canhoto"])) === 0) {
    faltas.push({ etapa: "canhoto", texto: "foto do canhoto" });
  }
  if ((m?.exige_localizacao ?? true) && sol.latitude == null && !sol.localizacao_justificativa) {
    faltas.push({ etapa: "localizacao", texto: "localização" });
  }
  return faltas;
}

function proximaEtapa(atual: string, sol: any): string {
  if (sol.corrigindo) return atual === "tipo" && sol.tipo_devolucao === "parcial" ? "itens" : "resumo";
  const atalhos: Record<string, string> = {
    cliente_manual: "motivo", canhoto_justificativa: "localizacao", localizacao_justificativa: "observacoes",
  };
  if (atalhos[atual]) return atalhos[atual];
  let i = ORDEM.indexOf(atual) + 1;
  if (ORDEM[i] === "itens" && sol.tipo_devolucao !== "parcial") i++;
  return ORDEM[i] ?? "resumo";
}

async function avancar(sol: any, atual: string) {
  const nova = await atualizarSol(sol.id, { etapa: proximaEtapa(atual, sol) });
  return perguntar(nova);
}

async function perguntar(sol: any): Promise<unknown> {
  const wa = sol.wa_id;
  const id = sol.id;
  switch (sol.etapa) {
    case "ia_coleta":
      return texto(wa, "▶️ Pode continuar: mande *áudio, texto ou fotos*. Quando parar, eu monto o resumo.");
    case "ia_revisao":
      return seguirIA(sol);
    case "nf":
      return texto(wa, "🧾 Qual o *número da nota fiscal*?\n_Só os números. Ex.: 1320080_");
    case "carga": {
      const sug = await cargasSugeridas(sol);
      if (sug.length) {
        const dataBr = (d: string) => String(d ?? "").split("-").reverse().slice(0, 2).join("/");
        return botoes(wa, "🚚 Qual o *número da carga*?\n" +
          sug.slice(0, 2).map((c: any) => `• *${c.carga}* · ${c.rota ?? ""} · ${dataBr(c.data_saida)}`).join("\n"),
          [...sug.slice(0, 2).map((c: any) => [`carga:${id}:${c.carga}`, `Carga ${c.carga}`] as [string, string]),
           [`carga:${id}:outra`, "Outra carga"]]);
      }
      return texto(wa, "🚚 Qual o *número da carga*?\n_Só os números, como está no romaneio. Ex.: 45714_");
    }
    case "cliente":
      return texto(wa, "🏪 Qual o *cliente*?\n_Digite o código ou parte do nome. Ex.: AURORA_");
    case "cliente_manual":
      return texto(wa, "✍️ Digite o *nome do cliente* como está na nota:");
    case "motivo": {
      const { data } = await db.from("motivos_devolucao").select("codigo, nome")
        .eq("ativo", true).eq("visivel_motorista", true).order("ordem").limit(10);
      return listaOpcoes(wa, "❓ Qual o *motivo* da devolução?", "Escolher motivo",
        (data ?? []).map((m: any) => ({ id: `mot:${id}:${m.codigo}`, title: m.nome, description: m.nome.length > 24 ? m.nome : undefined })));
    }
    case "tipo":
      return botoes(wa, "📦 A devolução é da *nota inteira* ou *só de uma parte*?",
        [[`tipo:${id}:total`, "Nota inteira"], [`tipo:${id}:parcial`, "Só uma parte"]]);
    case "itens": {
      const itens = await itensDa(id);
      const corpo = "📝 Quais *itens* voltaram?\nMande *um item por mensagem*, com a quantidade.\n_Ex.: FRANGO INTEIRO 12 CX_" +
        (itens.length ? `\n\nJá anotados: ${itens.length}` : "");
      return itens.length
        ? botoes(wa, corpo, [[`itens_fim:${id}`, "✅ Terminei"], [`itens_desf:${id}`, "↩️ Apagar último"]])
        : texto(wa, corpo);
    }
    case "nfd":
      return botoes(wa, "🧾 O cliente vai emitir *nota fiscal de devolução*?",
        [[`nfd:${id}:sim`, "Sim, emite"], [`nfd:${id}:nao`, "Não emite"]]);
    case "acerto":
      return botoes(wa, "💰 Como fica o *acerto* com o cliente?\n• *Abatimento*: desconta no boleto da compra\n• *JR paga no PIX*: a JR paga a diferença ao cliente",
        [[`acerto:${id}:abatimento`, "Abatimento"], [`acerto:${id}:pix`, "JR paga no PIX"]]);
    case "fotos": {
      const m = await motivo(sol.motivo_codigo);
      const min = m?.min_fotos ?? 0;
      const qtd = await contarAnexos(id, ["foto_produto"]);
      const orient = m?.orientacao_fotos ? ` ${m.orientacao_fotos}` : "";
      const corpo = `📷 Mande as *fotos*${orient}.` +
        (min > 0 ? `\nMínimo: *${min}*.` : "\n_Fotos são opcionais para este motivo._") +
        (qtd ? `\nRecebidas até agora: ${qtd}` : "");
      return botoes(wa, corpo, [[`fotos_fim:${id}`, min === 0 && qtd === 0 ? "Não tenho fotos" : "✅ Terminei"]]);
    }
    case "canhoto": {
      const m = await motivo(sol.motivo_codigo);
      return botoes(wa, "🧾 Mande uma *foto do canhoto* (ou da nota) assinado.",
        [[`can_nao:${id}`, (m?.exige_canhoto ?? true) ? "Não tenho canhoto" : "Pular"]]);
    }
    case "canhoto_justificativa":
      return texto(wa, "✍️ Por que não tem o canhoto? Escreva em poucas palavras.");
    case "localizacao":
      await pedirLocalizacao(wa, "📍 Toque em *Enviar localização* para mandar onde você está.");
      return botoes(wa, "Se não conseguir, toque aqui:", [[`loc_nao:${id}`, "Não consigo"]]);
    case "localizacao_justificativa":
      return texto(wa, "✍️ Por que não conseguiu enviar a localização? Escreva em poucas palavras.");
    case "observacoes":
      return botoes(wa, "💬 Alguma *observação*? Escreva ou mande um *áudio*.", [[`obs_pular:${id}`, "Pular"]]);
    case "resumo": {
      const faltas = await pendencias(sol);
      if (faltas.length) {
        await texto(wa, `⚠️ Ainda falta: *${faltas[0].texto}*.`);
        return perguntar(await atualizarSol(id, { etapa: faltas[0].etapa, corrigindo: true }));
      }
      await texto(wa, await montarResumo(sol));
      return botoes(wa, "*Está tudo certo?*",
        [[`env:${id}`, "✅ Enviar ao SAC"], [`corr:${id}`, "✏️ Corrigir"], [`canc:${id}`, "❌ Cancelar"]]);
    }
  }
}

async function montarResumo(sol: any, aviso = ""): Promise<string> {
  const m = await motivo(sol.motivo_codigo);
  const itens = await itensDa(sol.id);
  const nFotos = await contarAnexos(sol.id, ["foto_produto"]);
  const nCanhoto = await contarAnexos(sol.id, ["canhoto"]);
  const nAudio = await contarAnexos(sol.id, ["audio"]);
  const cliente = sol.cliente_id
    ? `${sol.cliente_codigo} - ${sol.cliente_nome}${sol.cliente_cidade ? ` (${sol.cliente_cidade})` : ""}`
    : `${sol.cliente_nome} _(digitado, não achado no cadastro)_`;
  const l = [
    `📦 *SOLICITAÇÃO ${sol.protocolo}*`,
    `👤 Motorista: *${sol.motorista_nome}*`,
    `🧾 NF: *${sol.nota_fiscal}*` + (sol.nf_duplicada_de ? `  ⚠️ _mesma NF da ${sol.nf_duplicada_de}_` : ""),
    `🚚 Carga: *${sol.carga_numero ?? "-"}*`,
    `🏪 Cliente: ${cliente}`,
    `❓ Motivo: *${m?.nome ?? sol.motivo_codigo}*`,
    `📦 Tipo: *${sol.tipo_devolucao === "total" ? "TOTAL (nota inteira)" : "PARCIAL"}*`,
  ];
  if (sol.cliente_emite_nfd != null) l.push(`🧾 Nota de devolução: *${sol.cliente_emite_nfd ? "CLIENTE EMITE" : "CLIENTE NÃO EMITE"}*`);
  if (sol.acerto) l.push(`💰 Acerto: *${sol.acerto === "pix" ? "JR PAGA A DIFERENÇA NO PIX" : "ABATIMENTO NO BOLETO"}*`);
  if (itens.length) l.push("📝 Itens:\n" + itens.map((i: any) => `   • ${i.texto}`).join("\n"));
  l.push(`📷 Fotos: ${nFotos}   |   🧾 Canhoto: ${nCanhoto ? "sim" : `não (${sol.canhoto_justificativa ?? "-"})`}`);
  l.push(sol.latitude != null ? "📍 Localização: enviada" : `📍 Localização: não enviada (${sol.localizacao_justificativa ?? "-"})`);
  if (sol.observacoes) l.push(`💬 Observações: ${sol.observacoes}`);
  if (nAudio) l.push(`🎤 Áudio: ${nAudio}`);
  if (aviso) l.push(aviso);
  return l.join("\n");
}

// ---------------------------------------------------------------------------
// Mensagens do motorista
// ---------------------------------------------------------------------------
// Chamado padrao (decisao do Tiago em 05/12): a mensagem precisa COMECAR com
// /devolucao ou #devolucao (com ou sem acento). "devolucao" solta no meio da
// conversa com o SAC nao abre nada. O relato pode vir na mesma mensagem.
const PALAVRA_GATILHO = (t: string) => /^[\/#]\s*devolu/.test(semAcento(t));

// "devolucao" escrita sem a barra: o bot so ensina o chamado
const AVISO_CHAMADO = "Para abrir uma devolução, escreva */devolução* (com a barra no começo).";
const SO_A_PALAVRA = (t: string) => !!t.trim() && !PALAVRA_GATILHO(t) && PALAVRA_SO_GATILHO(t);

// O que o motorista "disse": texto, id do botao/lista ou tipo de midia
function lerMensagem(msg: any) {
  const botao = msg.interactive?.button_reply?.id ?? msg.interactive?.list_reply?.id ?? null;
  const txt = (msg.text?.body ?? msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title ?? "").trim();
  return { botao: botao as string | null, txt: txt as string, tipo: msg.type as string };
}

async function tratarMotorista(msg: any, waId: string, nomePerfil: string) {
  const { botao, txt } = lerMensagem(msg);
  const vinc = await vinculoDo(waId);

  // --- numero ainda sem vinculo
  if (!vinc) {
    const chave = chaveTelefone(waId);
    const { data: cad } = await db.from("whatsapp_cadastro").select("*").eq("telefone_chave", chave).maybeSingle();
    const cadValido = cad && Date.now() - new Date(cad.criado_em).getTime() < HORAS_ABANDONO * 3600e3;
    if (botao?.startsWith("cad:")) {
      if (!cadValido) return;
      return concluirCadastro(waId, nomePerfil, botao.split(":")[1]);
    }
    if (cadValido) return buscarNomeCadastro(waId, txt);
    if (SO_A_PALAVRA(txt)) return texto(waId, AVISO_CHAMADO);
    if (!PALAVRA_GATILHO(txt)) return; // conversa normal com o SAC: o bot nao se mete
    await db.from("whatsapp_cadastro").upsert({ telefone_chave: chave, wa_id: waId, etapa: "nome", criado_em: new Date().toISOString() });
    return texto(waId,
      "👋 Olá! Sou o assistente de devoluções da *JR Distribuidora*.\n" +
      "Este número ainda não está cadastrado. Digite o seu *nome* (como está no cadastro de motoristas):");
  }

  const nomeMot = vinc.motoristas?.nome ?? "motorista";
  if (vinc.wa_id !== waId) await db.from("motoristas_whatsapp").update({ wa_id: waId }).eq("id", vinc.id);

  // --- pausado: o SAC esta conversando com o motorista
  if (vinc.pausado_em) {
    if ((await emAndamento(vinc)) && !FALA_COM_BOT_PAUSADO(botao, txt)) return;
    await db.from("motoristas_whatsapp").update({ pausado_em: null }).eq("id", vinc.id);
    if (botao === "retomar" || semAcento(txt) === "continuar") {
      const alvo = vinc.solicitacao_ativa_id ? await carregarSol(vinc.solicitacao_ativa_id) : null;
      if (alvo?.status === "pendente_complemento") return pedirComplemento(alvo, waId);
      const parada = await solEmColeta(vinc.motorista_id);
      if (parada) return perguntar(await atualizarSol(parada.id, { wa_id: waId }));
      return;
    }
  }
  if (botao === "retomar") return; // botao antigo, ja retomado

  // --- complemento pedido pelo SAC
  if (vinc.solicitacao_ativa_id) {
    const alvo = await carregarSol(vinc.solicitacao_ativa_id);
    if (alvo?.status === "pendente_complemento") return tratarComplemento(alvo, msg, vinc, nomeMot);
    await db.from("motoristas_whatsapp").update({ solicitacao_ativa_id: null }).eq("id", vinc.id);
  }

  // --- botoes que valem fora do preenchimento
  if (botao?.startsWith("cont:") || botao?.startsWith("desc:")) {
    const sol = await carregarSol(Number(botao.split(":")[1]));
    if (!sol || sol.status !== "em_coleta" || sol.motorista_id !== vinc.motorista_id) return;
    if (botao.startsWith("cont:")) return perguntar(sol);
    await mudarStatus(sol, "cancelada", { etapa: null }, "motorista", nomeMot, "descartada para abrir outra");
    return novaSolicitacao(vinc, nomeMot, waId);
  }

  const sol = await solEmColeta(vinc.motorista_id);
  if (!sol) {
    // So abre com a palavra escrita: audio fora de uma devolucao aberta nao e
    // transcrito (nao custa nada nem e gravado). Decisao do Tiago em 04/12.
    if (PALAVRA_GATILHO(txt)) return novaSolicitacao(vinc, nomeMot, waId, msg);
    if (SO_A_PALAVRA(txt)) return texto(waId, AVISO_CHAMADO);
    // botao de uma solicitacao que ja expirou
    if (botao && /^[a-z_]+:\d+/.test(botao)) {
      return texto(waId, `⌛ Essa solicitação ficou mais de ${await minutosColeta()} min parada e foi encerrada. Para abrir outra, escreva */devolução*.`);
    }
    return; // conversa normal com o SAC
  }
  if (semAcento(txt) === "cancelar") {
    await mudarStatus(sol, "cancelada", { etapa: null }, "motorista", nomeMot, "cancelada pelo motorista");
    return texto(waId, `🚫 A solicitação *${sol.protocolo}* foi cancelada.`);
  }
  if (sol.wa_id !== waId) await atualizarSol(sol.id, { wa_id: waId });
  if (botao) return tratarBotao({ ...sol, wa_id: waId }, botao, nomeMot, vinc);
  if (String(sol.etapa ?? "").startsWith("ia_")) return tratarEtapaIA({ ...sol, wa_id: waId }, msg);
  return tratarEtapa({ ...sol, wa_id: waId }, msg);
}

async function buscarNomeCadastro(waId: string, txt: string) {
  if (txt.length < 3) return texto(waId, "Digite pelo menos *3 letras* do seu nome.");
  const { data, error } = await db.rpc("bot_buscar_motoristas", { p_termo: txt, p_limite: 9 });
  if (error) throw new Error(`bot_buscar_motoristas: ${error.message}`);
  if (!data?.length) return texto(waId, `Não encontrei motorista com "${txt}". Tente só o primeiro nome ou o sobrenome.`);
  return listaOpcoes(waId, "Qual destes é você? 👇", "Escolher nome",
    [...data.map((m: any) => ({ id: `cad:${m.id}`, title: m.nome, description: m.nome.length > 24 ? m.nome : undefined })),
     { id: "cad:nenhum", title: "Não sou nenhum destes" }]);
}

async function concluirCadastro(waId: string, nomePerfil: string, escolha: string) {
  if (escolha === "nenhum") {
    return texto(waId, "Tudo bem. Digite o seu nome de novo (ou parte dele). Se não aparecer, fale com o SAC aqui mesmo.");
  }
  const { data: mot } = await db.from("motoristas").select("id, nome, ativo, is_deleted").eq("id", Number(escolha)).maybeSingle();
  if (!mot || mot.is_deleted || mot.ativo === false) return texto(waId, "Esse cadastro não está ativo. Fale com o SAC.");
  const chave = chaveTelefone(waId);
  const { error } = await db.from("motoristas_whatsapp").insert({
    motorista_id: mot.id, wa_id: waId, telefone_chave: chave, nome_perfil: nomePerfil || null,
  });
  if (error) throw new Error(`concluirCadastro: ${error.message}`);
  await db.from("whatsapp_cadastro").delete().eq("telefone_chave", chave);
  await texto(waId, `✔️ Pronto, *${mot.nome}*! Este número ficou ligado ao seu cadastro.`);
  const vinc = await vinculoDo(waId);
  return novaSolicitacao(vinc, mot.nome, waId);
}

async function novaSolicitacao(vinc: any, nomeMot: string, waId: string, msgGatilho?: any) {
  const existente = await solEmColeta(vinc.motorista_id);
  if (existente) {
    const parada = Date.now() - new Date(existente.ultima_interacao_em).getTime() > HORAS_ABANDONO * 3600e3;
    if (!parada) {
      return botoes(waId, `Você já tem a *${existente.protocolo}* em preenchimento.`,
        [[`cont:${existente.id}`, "Continuar essa"], [`desc:${existente.id}`, "Começar outra"]]);
    }
    await mudarStatus(existente, "cancelada", { etapa: null }, "sistema", "bot", `sem resposta por mais de ${HORAS_ABANDONO} h`);
  }
  const { data: sol, error } = await db.from("solicitacoes_devolucao").insert({
    origem: "whatsapp", motorista_id: vinc.motorista_id, motorista_nome: nomeMot, wa_id: waId,
    telefone_motorista: waId, etapa: IA_ATIVA ? "ia_coleta" : "nf",
  }).select("*").single();
  if (error) throw new Error(`novaSolicitacao: ${error.message}`);
  await historico(sol.id, null, "em_coleta", "motorista", nomeMot, "aberta pelo WhatsApp");
  if (!IA_ATIVA) {
    await texto(waId, `📦 Nova devolução *${sol.protocolo}*\n_Para desistir a qualquer momento, escreva: cancelar_`);
    return perguntar(sol);
  }
  await texto(waId,
    `📦 Nova devolução *${sol.protocolo}*\n\n` +
    "Pode mandar *tudo de uma vez*, do jeito que for mais fácil:\n" +
    "🎤 *áudio* ou texto com a *nota*, a *carga*, o *cliente*, *o que voltou* (código e quantidade) e o *motivo*\n" +
    "🧾 se o cliente emite *nota de devolução* e se o acerto é *abatimento* ou *PIX*\n" +
    "📷 *fotos* do produto e do canhoto\n" +
    "📍 localização, se puder\n\n" +
    "Quando parar de mandar, eu monto o resumo para você conferir.\n_Para desistir: escreva cancelar_");
  // a propria mensagem que abriu pode ja trazer o relato
  if (msgGatilho && !PALAVRA_SO_GATILHO(lerMensagem(msgGatilho).txt)) return tratarEtapaIA({ ...sol, wa_id: waId }, msgGatilho);
}

async function tratarEtapa(sol: any, msg: any) {
  const wa = sol.wa_id;
  const { txt, tipo } = lerMensagem(msg);

  if (tipo === "location") {
    await atualizarSol(sol.id, { latitude: msg.location.latitude, longitude: msg.location.longitude, localizacao_justificativa: null });
    await texto(wa, "📍 Localização recebida.");
    const atual = await carregarSol(sol.id);
    return sol.etapa === "localizacao" || sol.etapa === "localizacao_justificativa"
      ? avancar(atual, "localizacao") : perguntar(atual);
  }

  switch (sol.etapa) {
    case "nf": {
      const nf = txt.replace(/\D/g, "");
      if (nf.length < 3 || nf.length > 10) return texto(wa, "Não entendi. Mande *só os números* da nota. Ex.: 1320080");
      const { data: dup } = await db.from("solicitacoes_devolucao").select("protocolo")
        .eq("nota_fiscal", nf).neq("id", sol.id).not("status", "in", "(cancelada,reprovada)").limit(1);
      const nfDup = dup?.[0]?.protocolo ?? null;
      const nova = await atualizarSol(sol.id, { nota_fiscal: nf, nf_duplicada_de: nfDup });
      await texto(wa, `✔️ NF *${nf}* anotada.` + (nfDup ? `\n⚠️ Já existe a ${nfDup} com esta NF. Pode seguir; o SAC vai ver as duas.` : ""));
      return avancar(nova, "nf");
    }
    case "carga": {
      const nova = await gravarCarga(sol, txt, !sol.ia_resultado);
      if (!nova) return texto(wa, "Não entendi. Mande *só os números* da carga. Ex.: 45714");
      if (sol.ia_resultado) return seguirIA({ ...(await atualizarSol(sol.id, { etapa: "ia_coleta" })), wa_id: wa });
      return avancar(nova, "carga");
    }
    case "cliente": {
      // Codigo pode ter 1 ou 2 digitos; so o nome exige 3 letras.
      if (!/\d/.test(txt) && txt.length < 3) return texto(wa, "Digite pelo menos *3 letras* do nome ou o *código* do cliente.");
      const { data: achados, error } = await db.rpc("bot_buscar_clientes", { p_termo: txt, p_limite: 9 });
      if (error) throw new Error(`bot_buscar_clientes: ${error.message}`);
      if (!achados?.length) {
        return botoes(wa, `Não encontrei cliente com "${txt}".\nTente outra parte do nome ou o código.`,
          [[`cli:${sol.id}:manual`, "Digitar o nome"]]);
      }
      return listaOpcoes(wa, "Qual destes? 👇\n_Se não estiver, digite outra parte do nome._", "Escolher cliente",
        [...achados.map((c: any) => ({
          id: `cli:${sol.id}:${c.id}`, title: c.razao_social,
          description: `Cód. ${c.codigo_cliente}${c.cidade ? " · " + c.cidade : ""}${c.razao_social.length > 24 ? " · " + c.razao_social : ""}`,
        })), { id: `cli:${sol.id}:manual`, title: "Não está na lista" }]);
    }
    case "cliente_manual": {
      if (txt.length < 3) return texto(wa, "Digite o nome do cliente (pelo menos 3 letras).");
      const nova = await atualizarSol(sol.id, { cliente_id: null, cliente_codigo: null, cliente_cidade: null, cliente_nome: txt.toUpperCase() });
      await texto(wa, `✔️ Cliente: *${txt.toUpperCase()}*`);
      return avancar(nova, "cliente_manual");
    }
    case "itens": {
      if (!txt) return texto(wa, "Mande o item *escrito*, com a quantidade. Ex.: FRANGO INTEIRO 12 CX");
      await db.from("solicitacao_itens").insert({ solicitacao_id: sol.id, texto: txt.toUpperCase() });
      await atualizarSol(sol.id, {});
      const n = (await itensDa(sol.id)).length;
      return botoes(wa, `✔️ Item ${n}: _${txt.toUpperCase()}_\nMande o próximo ou toque em *Terminei*.`,
        [[`itens_fim:${sol.id}`, "✅ Terminei"], [`itens_desf:${sol.id}`, "↩️ Apagar último"]]);
    }
    case "fotos":
    case "canhoto": {
      if (tipo !== "image") {
        if (sol.etapa === "fotos") {
          return botoes(wa, "Estou esperando *fotos* 📷. Se já mandou todas, toque em *Terminei*.", [[`fotos_fim:${sol.id}`, "✅ Terminei"]]);
        }
        return perguntar(sol);
      }
      const tipoAnexo = sol.etapa === "fotos" ? "foto_produto" : "canhoto";
      const anexoId = (await salvarAnexo(sol, msg, tipoAnexo)).id;
      await atualizarSol(sol.id, tipoAnexo === "canhoto" ? { canhoto_justificativa: null } : {});
      // Varias fotos chegam juntas: responde so depois da ultima
      await dormir(ESPERA_ALBUM_MS);
      const { data: ultimo } = await db.from("solicitacao_anexos").select("id")
        .eq("solicitacao_id", sol.id).eq("tipo", tipoAnexo).order("id", { ascending: false }).limit(1).maybeSingle();
      if (ultimo && ultimo.id !== anexoId) return;
      const atual = await carregarSol(sol.id);
      if (atual?.etapa !== sol.etapa || (await vinculoDo(wa))?.pausado_em) return;
      if (tipoAnexo === "canhoto") {
        await texto(wa, "✔️ Canhoto recebido.");
        return avancar(atual, "canhoto");
      }
      const qtd = await contarAnexos(sol.id, ["foto_produto"]);
      return botoes(wa, `📷 ${qtd} foto(s) recebida(s). Pode mandar mais ou tocar em *Terminei*.`, [[`fotos_fim:${sol.id}`, "✅ Terminei"]]);
    }
    case "canhoto_justificativa": {
      if (txt.length < 3) return perguntar(sol);
      if (sol.ia_resultado) { // veio do modo IA: volta para o resumo
        const nova = await atualizarSol(sol.id, { canhoto_justificativa: txt.toUpperCase(), etapa: "ia_coleta" });
        return seguirIA({ ...nova, wa_id: wa });
      }
      return avancar(await atualizarSol(sol.id, { canhoto_justificativa: txt.toUpperCase() }), "canhoto_justificativa");
    }
    case "localizacao":
      return perguntar(sol);
    case "localizacao_justificativa": {
      if (txt.length < 3) return perguntar(sol);
      return avancar(await atualizarSol(sol.id, { localizacao_justificativa: txt.toUpperCase() }), "localizacao_justificativa");
    }
    case "observacoes": {
      if (tipo === "audio") {
        await salvarAnexo(sol, msg, "audio");
        await texto(wa, "🎤 Áudio recebido.");
        return avancar(sol, "observacoes");
      }
      if (tipo === "image") {
        await salvarAnexo(sol, msg, "observacao");
        await texto(wa, "📷 Imagem guardada junto das observações.");
        return avancar(sol, "observacoes");
      }
      if (!txt) return perguntar(sol);
      const obs = sol.observacoes ? `${sol.observacoes} ${txt.toUpperCase()}` : txt.toUpperCase();
      return avancar(await atualizarSol(sol.id, { observacoes: obs }), "observacoes");
    }
    default:
      await texto(wa, "Toque em uma das *opções* 👇");
      return perguntar(sol);
  }
}

async function tratarBotao(sol: any, botao: string, nomeMot: string, vinc: any) {
  const [acao, idTxt, valor] = botao.split(":");
  if (Number(idTxt) !== sol.id) return texto(sol.wa_id, "Essa opção é de uma solicitação antiga. Use as opções da mensagem mais recente.");
  const wa = sol.wa_id;
  switch (acao) {
    case "cli": {
      if (valor === "manual" && modoIA(sol)) {
        await atualizarSol(sol.id, { etapa: "ia_coleta", cliente_id: null, cliente_codigo: null, cliente_nome: null, cliente_cidade: null });
        return texto(wa, "🏪 Fale ou escreva o *nome do cliente* como está na nota (ou o código).");
      }
      if (valor === "manual") return perguntar(await atualizarSol(sol.id, { etapa: "cliente_manual" }));
      const { data: c } = await db.from("clientes").select("id, codigo_cliente, razao_social, cidade").eq("id", Number(valor)).maybeSingle();
      if (!c) return perguntar(sol);
      const nova = await atualizarSol(sol.id, { cliente_id: c.id, cliente_codigo: c.codigo_cliente, cliente_nome: c.razao_social, cliente_cidade: c.cidade });
      if (modoIA(sol)) return seguirIA({ ...nova, wa_id: wa });
      await texto(wa, `✔️ Cliente: *${c.codigo_cliente} - ${c.razao_social}*`);
      return avancar(nova, "cliente");
    }
    case "mot": {
      const m = await motivo(valor);
      if (!m) return perguntar(sol);
      const nova = await atualizarSol(sol.id, { motivo_codigo: m.codigo });
      if (modoIA(sol)) return seguirIA({ ...nova, wa_id: wa });
      await texto(wa, `✔️ Motivo: *${m.nome}*`);
      return avancar(nova, "motivo");
    }
    case "tipo": {
      if (valor !== "total" && valor !== "parcial") return perguntar(sol);
      if (valor === "total") await db.from("solicitacao_itens").delete().eq("solicitacao_id", sol.id);
      const nova = await atualizarSol(sol.id, { tipo_devolucao: valor });
      if (modoIA(sol)) return seguirIA({ ...nova, wa_id: wa });
      return avancar(nova, "tipo");
    }
    case "carga": {
      if (valor === "outra") {
        if (modoIA(sol)) await atualizarSol(sol.id, { etapa: "carga" });
        return texto(wa, "🚚 Digite o *número da carga* (só os números, como está no romaneio):");
      }
      const nova = await gravarCarga(sol, valor, !sol.ia_resultado);
      if (!nova) return perguntar(sol);
      if (sol.ia_resultado) return seguirIA({ ...(await atualizarSol(sol.id, { etapa: "ia_coleta" })), wa_id: wa });
      return avancar(nova, "carga");
    }
    case "nfd":
    case "acerto": {
      const campos = acao === "nfd"
        ? (valor === "sim" || valor === "nao" ? { cliente_emite_nfd: valor === "sim" } : null)
        : (valor === "abatimento" || valor === "pix" ? { acerto: valor } : null);
      if (!campos) return perguntar(sol);
      const nova = await atualizarSol(sol.id, campos);
      if (modoIA(sol)) return seguirIA({ ...nova, wa_id: wa });
      return avancar(nova, acao);
    }
    case "itens_fim": {
      if (!(await itensDa(sol.id)).length) return perguntar(sol);
      return avancar(sol, "itens");
    }
    case "itens_desf": {
      const itens = await itensDa(sol.id);
      if (itens.length) await db.from("solicitacao_itens").delete().eq("id", itens[itens.length - 1].id);
      return perguntar(await atualizarSol(sol.id, {}));
    }
    case "fotos_fim":
      return avancar(sol, "fotos");
    case "can_nao": {
      const m = await motivo(sol.motivo_codigo);
      if (modoIA(sol)) return perguntar(await atualizarSol(sol.id, { etapa: "canhoto_justificativa" }));
      if (m?.exige_canhoto ?? true) return perguntar(await atualizarSol(sol.id, { etapa: "canhoto_justificativa" }));
      return avancar(sol, "canhoto");
    }
    case "loc_nao": {
      const m = await motivo(sol.motivo_codigo);
      if (m?.exige_localizacao ?? true) return perguntar(await atualizarSol(sol.id, { etapa: "localizacao_justificativa" }));
      return avancar(sol, "localizacao");
    }
    case "obs_pular":
      return avancar(sol, "observacoes");
    case "canc":
      await mudarStatus(sol, "cancelada", { etapa: null }, "motorista", nomeMot, "cancelada pelo motorista");
      return texto(wa, `🚫 A solicitação *${sol.protocolo}* foi cancelada.`);
    case "corr":
      if (modoIA(sol)) {
        await atualizarSol(sol.id, { etapa: "ia_coleta", corrigindo: true });
        return texto(wa, "✏️ O que precisa mudar? *Fale por áudio* ou escreva. Pode mandar foto também.");
      }
      return listaOpcoes(wa, "O que você quer corrigir?", "Escolher", [
        { id: `fix:${sol.id}:carga`, title: "Carga e nota fiscal", description: "pergunta as duas de novo" },
        { id: `fix:${sol.id}:cliente`, title: "Cliente" },
        { id: `fix:${sol.id}:motivo`, title: "Motivo" },
        { id: `fix:${sol.id}:tipo`, title: "Total ou parcial" },
        { id: `fix:${sol.id}:itens`, title: "Itens", description: "apaga os itens e anota de novo" },
        { id: `fix:${sol.id}:nfd`, title: "Nota dev. e acerto", description: "nota de devolução e forma de acerto" },
        { id: `fix:${sol.id}:fotos`, title: "Fotos", description: "apaga as fotos e manda de novo" },
        { id: `fix:${sol.id}:canhoto`, title: "Canhoto" },
        { id: `fix:${sol.id}:localizacao`, title: "Localização" },
        { id: `fix:${sol.id}:observacoes`, title: "Observações", description: "apaga e escreve de novo" },
      ]);
    case "fix": {
      const campos: Record<string, unknown> = { etapa: valor, corrigindo: true };
      if (valor === "itens") await db.from("solicitacao_itens").delete().eq("solicitacao_id", sol.id);
      if (valor === "fotos") await db.from("solicitacao_anexos").delete().eq("solicitacao_id", sol.id).eq("tipo", "foto_produto");
      if (valor === "canhoto") { await db.from("solicitacao_anexos").delete().eq("solicitacao_id", sol.id).eq("tipo", "canhoto"); campos.canhoto_justificativa = null; }
      if (valor === "localizacao") Object.assign(campos, { latitude: null, longitude: null, localizacao_justificativa: null });
      if (valor === "observacoes") campos.observacoes = null;
      if (valor === "nfd") Object.assign(campos, { cliente_emite_nfd: null, acerto: null });
      if (valor === "carga") Object.assign(campos, { carga_numero: null, nota_fiscal: null, nf_duplicada_de: null });
      if (!ORDEM.includes(valor)) return perguntar(sol);
      return perguntar(await atualizarSol(sol.id, campos));
    }
    case "env": {
      const faltas = modoIA(sol) ? await pendenciasIA(sol, await itensDa(sol.id)) : await pendencias(sol);
      if (faltas.length && modoIA(sol)) return seguirIA(sol);
      if (faltas.length) return perguntar(await atualizarSol(sol.id, { etapa: "resumo" }));
      const aviso = vinc.primeiro_uso ? "⚠️ _Primeiro uso deste número: SAC, confira se é mesmo este motorista._" : "";
      const enviada = await mudarStatus(sol, "aguardando_sac",
        { etapa: null, corrigindo: false, enviado_sac_em: new Date().toISOString() },
        "motorista", nomeMot, "enviada pelo WhatsApp");
      if (vinc.primeiro_uso) await db.from("motoristas_whatsapp").update({ primeiro_uso: false }).eq("id", vinc.id);
      await texto(wa, (await montarResumo(enviada, aviso)) +
        "\n\n✅ *Enviado ao SAC.* A resposta vem aqui mesmo nesta conversa.");
      return;
    }
    default:
      return perguntar(sol);
  }
}

// ---------------------------------------------------------------------------
// Complemento pedido pelo SAC
// ---------------------------------------------------------------------------
const pedirComplemento = (sol: any, wa: string) =>
  botoes(wa, `📎 O SAC pediu um complemento na *${sol.protocolo}*. Mande aqui (texto, foto ou áudio) e depois toque em *Terminei*.`,
    [[`comp_fim:${sol.id}`, "✅ Terminei"]]);

async function tratarComplemento(sol: any, msg: any, vinc: any, nomeMot: string) {
  const wa = vinc.wa_id;
  const { botao, txt, tipo } = lerMensagem(msg);
  if (botao === `comp_fim:${sol.id}`) {
    await mudarStatus(sol, "aguardando_sac", {}, "motorista", nomeMot, "complemento enviado");
    await db.from("motoristas_whatsapp").update({ solicitacao_ativa_id: null }).eq("id", vinc.id);
    return texto(wa, `✅ Complemento da *${sol.protocolo}* enviado ao SAC.`);
  }
  if (tipo === "image" || tipo === "audio" || tipo === "document") {
    await salvarAnexo({ ...sol, wa_id: wa }, msg, "complemento");
  } else if (tipo === "location") {
    await atualizarSol(sol.id, { latitude: msg.location.latitude, longitude: msg.location.longitude, localizacao_justificativa: null });
  } else if (txt) {
    const resp = sol.complemento_resposta ? `${sol.complemento_resposta} ${txt.toUpperCase()}` : txt.toUpperCase();
    await atualizarSol(sol.id, { complemento_resposta: resp });
  } else {
    return;
  }
  await dormir(ESPERA_ALBUM_MS);
  const { data: ultimo } = await db.from("solicitacao_anexos").select("criado_em")
    .eq("solicitacao_id", sol.id).order("id", { ascending: false }).limit(1).maybeSingle();
  if (ultimo && Date.now() - new Date(ultimo.criado_em).getTime() < ESPERA_ALBUM_MS - 500) return;
  // Se o motorista ja tocou em Terminei durante a espera, nao manda mais nada
  if ((await carregarSol(sol.id))?.status !== "pendente_complemento") return;
  return botoes(wa, "Recebido. Mande mais, se precisar, ou toque em *Terminei*.", [[`comp_fim:${sol.id}`, "✅ Terminei"]]);
}

// ---------------------------------------------------------------------------
// Respostas do SAC no app (smb_message_echoes)
// ---------------------------------------------------------------------------
type ComandoSac = { acao: "abrir" | "reprovar" | "complemento" | "desvincular"; valor: string };

function lerComandoSac(t: string): ComandoSac | null {
  const s = t.trim();
  // "DEV 149", "DEV-016", "dev 2026-016", "DEV-2026-016" (formato do Jr-Oper)
  let m = s.match(/^dev\b[\s:#º°.\-]*((?:\d{4}[\-\/])?\d{1,6})\b/i);
  if (m) return { acao: "abrir", valor: `DEV-${m[1].replace("/", "-")}` };
  m = s.match(/^#reprov\w*\s+([\s\S]+)/i);
  if (m) return { acao: "reprovar", valor: m[1].trim() };
  m = s.match(/^#complemento\s+([\s\S]+)/i);
  if (m) return { acao: "complemento", valor: m[1].trim() };
  if (/^#desvincular\b/i.test(s)) return { acao: "desvincular", valor: "" };
  return null;
}

// SAC escreveu algo que nao e comando. Pausa so se houver perguntas em
// andamento. Guarda apenas o id do eco, nunca o conteudo.
async function pausarPeloSac(eco: any) {
  const waId = String(eco.to ?? "");
  const tiposConversa = ["text", "image", "audio", "video", "document", "sticker", "location", "contacts"];
  if (!waId || !tiposConversa.includes(eco.type)) return;
  const vinc = await vinculoDo(waId);
  if (!vinc) {
    // Motorista ainda escolhendo o nome: o bot sai; recomeca com "devolucao"
    await db.from("whatsapp_cadastro").delete().eq("telefone_chave", chaveTelefone(waId));
    return;
  }
  if (vinc.pausado_em || !(await emAndamento(vinc))) return;
  if (!(await registrarEvento(eco.id, "smb_message_echoes", waId, eco.type, null))) return;
  // So um dos ecos simultaneos consegue pausar (e avisar)
  const { data } = await db.from("motoristas_whatsapp").update({ pausado_em: new Date().toISOString() })
    .eq("id", vinc.id).is("pausado_em", null).select("id");
  if (data?.length && janelaAberta(vinc)) {
    await botoes(vinc.wa_id, "⏸️ O SAC entrou na conversa e as perguntas ficaram *pausadas*. Quando terminar, toque em *Continuar*.",
      [["retomar", "▶️ Continuar"]]);
  }
  await concluirEvento(eco.id, null);
}

async function tratarEcoSac(eco: any) {
  if (eco.type !== "text") return false;
  const cmd = lerComandoSac(eco.text?.body ?? "");
  if (!cmd) return false;
  const waId = String(eco.to ?? "");
  const vinc = await vinculoDo(waId);
  if (!vinc) return false;
  const autor = "SAC (WhatsApp)";

  if (cmd.acao === "desvincular") {
    await db.from("motoristas_whatsapp").update({ ativo: false, revogado_em: new Date().toISOString(), revogado_por: autor }).eq("id", vinc.id);
    return true;
  }

  const { data: sol } = await db.from("solicitacoes_devolucao").select("*")
    .eq("motorista_id", vinc.motorista_id).in("status", ["aguardando_sac", "pendente_complemento"])
    .order("enviado_sac_em", { ascending: false }).limit(1).maybeSingle();
  if (!sol) return false;
  const agora = new Date().toISOString();

  if (cmd.acao === "abrir") {
    await mudarStatus(sol, "ocorrencia_aberta", { numero_devolucao: cmd.valor, decidido_por: autor, decidido_em: agora },
      "sac", autor, `Ocorrencia ${cmd.valor}`);
  } else if (cmd.acao === "reprovar") {
    await mudarStatus(sol, "reprovada", { decisao_motivo: cmd.valor, decidido_por: autor, decidido_em: agora }, "sac", autor, cmd.valor);
  } else if (cmd.acao === "complemento") {
    if (sol.status !== "aguardando_sac") return true;
    await mudarStatus(sol, "pendente_complemento", { complemento_pedido: cmd.valor }, "sac", autor, cmd.valor);
    await db.from("motoristas_whatsapp").update({ solicitacao_ativa_id: sol.id, pausado_em: null }).eq("id", vinc.id);
    if (janelaAberta(vinc)) {
      await pedirComplemento(sol, vinc.wa_id);
    } else {
      const env = await modeloComplemento(vinc.wa_id, sol, cmd.valor);
      await historico(sol.id, "pendente_complemento", "pendente_complemento", "sistema", "bot",
        env?.error
          ? `Aviso NAO entregue ao motorista (erro ${env.error.code ?? "?"}): escreva para ele pelo app.`
          : "Motorista sem conversa nas ultimas 24 h: aviso enviado pelo modelo de mensagem.");
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Modo IA: relato livre + leitura pelo Claude
// ---------------------------------------------------------------------------
const modoIA = (sol: any) => String(sol?.etapa ?? "").startsWith("ia_");

// "devolução" sozinha (sem relato junto)
// (tira a palavra e ve se sobra algo: "#devolucao nota 123" tem relato)
const PALAVRA_SO_GATILHO = (t: string) =>
  !semAcento(t).replace(/[^a-z0-9 ]/g, " ").replace(/\bdevol\w*/g, " ").trim();

// Mostra "digitando..." para o motorista saber que o bot esta trabalhando
async function digitando(mensagemId: string) {
  if (SIMULACAO || !mensagemId) return;
  try {
    const phoneId = await cfg("wa_phone_number_id");
    await fetch(`${DH}/${phoneId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${DH_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: mensagemId, typing_indicator: { type: "text" } }),
    });
  } catch (_) { /* so cosmetico */ }
}

// Groq (Whisper) se houver GROQ_API_KEY; senao OpenAI. Mesmo formato de pedido.
async function transcrever(arq: { bytes: Uint8Array; mime: string }): Promise<string> {
  if (!TRANSCRICAO) throw new Error("sem chave de transcricao");
  const mime = arq.mime.split(";")[0].trim() || "audio/ogg";
  const fd = new FormData();
  if (GROQ_KEY) {
    fd.append("model", "whisper-large-v3-turbo");
    fd.append("language", "pt");
  } else {
    fd.append("model", "gpt-transcribe");
  }
  fd.append("file", new Blob([arq.bytes], { type: mime }), "audio." + (mime.split("/")[1] ?? "ogg"));
  const url = GROQ_KEY ? "https://api.groq.com/openai/v1/audio/transcriptions" : "https://api.openai.com/v1/audio/transcriptions";
  const r = await fetch(url, {
    method: "POST", headers: { authorization: `Bearer ${GROQ_KEY || OPENAI_KEY}` }, body: fd,
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`transcricao ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return String(j.text ?? "").trim();
}

// Tudo que o motorista manda durante a coleta: guarda e espera o silencio
async function tratarEtapaIA(sol: any, msg: any) {
  const wa = sol.wa_id;
  const { txt, tipo } = lerMensagem(msg);
  digitando(msg.id);
  const tipoRelato = sol.corrigindo ? "correcao" : "texto";

  if (tipo === "image") {
    await salvarAnexo(sol, msg, "foto_produto");
  } else if (tipo === "audio") {
    const anexo = await salvarAnexo(sol, msg, "audio");
    if (anexo.arq && TRANSCRICAO) {
      try {
        const fala = await transcrever(anexo.arq);
        if (fala) await db.from("solicitacao_relato").insert({ solicitacao_id: sol.id, tipo: sol.corrigindo ? "correcao" : "audio", texto: fala, anexo_id: anexo.id });
      } catch (e) {
        console.error("[transcricao]", (e as Error).message);
        await texto(wa, "🎤 Não consegui ouvir esse áudio. Pode mandar de novo ou escrever?");
      }
    } else {
      await texto(wa, "🎤 Não consegui abrir esse áudio. Pode mandar de novo ou escrever?");
    }
  } else if (tipo === "location") {
    await atualizarSol(sol.id, { latitude: msg.location.latitude, longitude: msg.location.longitude, localizacao_justificativa: null });
  } else if (tipo === "document" || tipo === "video") {
    await salvarAnexo(sol, msg, "observacao");
  } else if (txt) {
    // resposta curta so com a NF quando ela e o que falta: nao precisa da IA
    const nf = txt.replace(/\D/g, "");
    if (/^[\d\s.\-\/]+$/.test(txt) && nf.length >= 3 && nf.length <= 10 && sol.ia_resultado) {
      if (!sol.nota_fiscal) {
        const nova = await atualizarSol(sol.id, { nota_fiscal: nf });
        return seguirIA({ ...nova, wa_id: wa });
      }
      if (!sol.carga_numero) {
        const nova = await gravarCarga(sol, nf, false);
        if (nova) return seguirIA({ ...nova, wa_id: wa });
      }
    }
    if (!PALAVRA_SO_GATILHO(txt)) {
      await db.from("solicitacao_relato").insert({ solicitacao_id: sol.id, tipo: tipoRelato, texto: txt });
    }
  } else {
    return;
  }
  if (sol.etapa === "ia_revisao") await atualizarSol(sol.id, { etapa: "ia_coleta" });
  return esperarELer(sol);
}

// Espera ESPERA_IA_MS sem mensagem nova e entao le tudo com a IA
async function esperarELer(sol: any) {
  const wa = sol.wa_id;
  // Cada mensagem carimba a solicitacao; so quem carimbou por ultimo le.
  const minha = new Date().toISOString();
  await db.from("solicitacoes_devolucao").update({ ultima_interacao_em: minha }).eq("id", sol.id);
  await dormir(ESPERA_IA_MS);
  const atual = await carregarSol(sol.id);
  if (!atual || atual.status !== "em_coleta" || !modoIA(atual)) return;
  if (new Date(atual.ultima_interacao_em).getTime() !== new Date(minha).getTime()) return; // chegou mensagem nova: ela le
  if ((await vinculoDo(wa))?.pausado_em) return;
  const [{ count: nRelato }, { count: nFotos }] = await Promise.all([
    db.from("solicitacao_relato").select("id", { count: "exact", head: true }).eq("solicitacao_id", sol.id),
    db.from("solicitacao_anexos").select("id", { count: "exact", head: true }).eq("solicitacao_id", sol.id).eq("midia", "photo"),
  ]);
  if (!nRelato && !nFotos) return; // so disse "devolucao": espera o relato
  let ambiguos: any[] = [];
  try {
    const res = await lerComIA(atual);
    ambiguos = await aplicarIA(atual, res);
  } catch (e) {
    console.error("[ia]", (e as Error).message);
    await historico(sol.id, null, null, "sistema", "bot", `IA indisponivel: ${(e as Error).message.slice(0, 200)}`);
    await texto(wa, "⚠️ Não consegui montar o resumo sozinho. Vou te fazer as perguntas, uma de cada vez.");
    const nova = await atualizarSol(sol.id, { etapa: "resumo", corrigindo: true });
    return perguntar({ ...nova, wa_id: wa });
  }
  return seguirIA({ ...(await carregarSol(sol.id)), wa_id: wa }, ambiguos);
}

const SISTEMA_IA = `Você organiza solicitações de devolução de mercadoria de uma distribuidora de alimentos (JR Distribuidora, Tocantins).
Um motorista mandou, pelo WhatsApp, áudios (já transcritos, podem ter erros de transcrição), textos e fotos.
Extraia os dados da devolução. Regras:
- nota_fiscal: só os dígitos do número da nota fiscal. Números falados por extenso viram dígitos. Pode estar visível em foto da nota ou do canhoto. "" se não souber.
- carga_numero: só os dígitos do número da CARGA (do romaneio/mapa de carga, normalmente 5 dígitos, ex.: 45714). Não confunda com a nota fiscal. "" se não souber.
- cliente_codigo: código numérico do cliente, se dito ou visível na nota. "" se não souber.
- cliente_nome: nome do cliente/estabelecimento como o motorista disse ou como aparece na nota. "" se não souber.
- motivo_codigo: o código da lista de motivos que melhor descreve o problema relatado. "" se o motorista não disse nada que permita escolher.
- tipo_devolucao: "total" se voltou a nota inteira, "parcial" se voltou só parte, "indefinido" se não deu para saber.
- itens: um item por linha, em MAIÚSCULAS, no formato PRODUTO QUANTIDADE UNIDADE (ex.: FRANGO INTEIRO 12 CX). Se o motorista disser o código do produto, coloque o código antes (ex.: 1234 FRANGO INTEIRO 12 CX). Lista vazia se for total ou não disse.
- cliente_emite_nfd: "sim" se o motorista disse que o cliente vai emitir (ou emitiu) nota fiscal de devolução, "nao" se disse que o cliente não emite, "indefinido" se não falou.
- acerto: "abatimento" se o acerto for desconto/abatimento no boleto da compra, "pix" se a JR vai pagar a diferença ao cliente (PIX), "indefinido" se não falou.
- observacoes: outras informações úteis para o SAC, curtas, em MAIÚSCULAS. "" se nada.
- canhoto_justificativa: se o motorista explicou por que não tem canhoto assinado, a explicação curta em MAIÚSCULAS; senão "".
- fotos: classifique cada foto pelo número do anexo: "canhoto" (canhoto ou nota fiscal em papel), "produto" (mercadoria, embalagem, etiqueta, balança) ou "outro".
- Mensagens marcadas como CORREÇÃO valem mais do que as anteriores.
- Nunca invente: na dúvida, deixe vazio.`;

async function lerComIA(sol: any) {
  if (!ia) throw new Error("IA desligada");
  const [{ data: relato }, { data: motivos }, { data: anexos }] = await Promise.all([
    db.from("solicitacao_relato").select("tipo, texto").eq("solicitacao_id", sol.id).order("id"),
    db.from("motivos_devolucao").select("codigo, nome").eq("ativo", true).eq("visivel_motorista", true).order("ordem"),
    db.from("solicitacao_anexos").select("id, storage_path, mime_type").eq("solicitacao_id", sol.id).eq("midia", "photo")
      .not("storage_path", "is", null).order("id", { ascending: false }).limit(MAX_FOTOS_IA),
  ]);
  (anexos ?? []).reverse();
  const codigos = (motivos ?? []).map((m: any) => m.codigo);
  const conteudo: any[] = [{
    type: "text",
    text: "Motivos possíveis (código: nome):\n" + (motivos ?? []).map((m: any) => `${m.codigo}: ${m.nome}`).join("\n"),
  }];
  const idsFotos: number[] = [];
  const aceitos = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  for (const a of anexos ?? []) {
    const mime = String(a.mime_type ?? "image/jpeg").split(";")[0];
    if (!aceitos.includes(mime)) continue;
    // reduzida pelo proprio Storage; se a transformacao falhar, vai a original
    let { data: blob } = await db.storage.from(BUCKET).download(a.storage_path,
      { transform: { width: LADO_FOTO_IA, height: LADO_FOTO_IA, resize: "contain", quality: 70, format: "origin" } } as any);
    if (!blob) ({ data: blob } = await db.storage.from(BUCKET).download(a.storage_path));
    if (!blob) continue;
    const tipoReal = String(blob.type || "").split(";")[0];
    conteudo.push({ type: "text", text: `Foto do anexo ${a.id}:` });
    conteudo.push({ type: "image", source: { type: "base64", media_type: aceitos.includes(tipoReal) ? tipoReal : mime, data: encodeBase64(new Uint8Array(await blob.arrayBuffer())) } });
    idsFotos.push(a.id);
  }
  const linhas = (relato ?? []).map((m: any, i: number) =>
    `${i + 1}. [${m.tipo === "audio" ? "ÁUDIO" : m.tipo === "correcao" ? "CORREÇÃO" : "TEXTO"}] ${m.texto}`);
  conteudo.push({ type: "text", text: "Mensagens do motorista, em ordem:\n" + (linhas.join("\n") || "(nenhuma, só fotos)") });

  const schema = {
    type: "object", additionalProperties: false,
    required: ["nota_fiscal", "carga_numero", "cliente_codigo", "cliente_nome", "motivo_codigo", "tipo_devolucao", "cliente_emite_nfd", "acerto", "itens", "observacoes", "canhoto_justificativa", "fotos"],
    properties: {
      nota_fiscal: { type: "string" },
      carga_numero: { type: "string" },
      cliente_codigo: { type: "string" },
      cliente_nome: { type: "string" },
      motivo_codigo: { type: "string", enum: [...codigos, ""] },
      tipo_devolucao: { type: "string", enum: ["total", "parcial", "indefinido"] },
      cliente_emite_nfd: { type: "string", enum: ["sim", "nao", "indefinido"] },
      acerto: { type: "string", enum: ["abatimento", "pix", "indefinido"] },
      itens: { type: "array", items: { type: "string" } },
      observacoes: { type: "string" },
      canhoto_justificativa: { type: "string" },
      fotos: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["anexo_id", "tipo"],
          properties: { anexo_id: { type: "integer" }, tipo: { type: "string", enum: ["produto", "canhoto", "outro"] } },
        },
      },
    },
  };

  const resp: any = await ia.beta.messages.create({
    model: MODELO_IA,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    system: SISTEMA_IA,
    messages: [{ role: "user", content: conteudo }],
  } as any);
  if (resp.stop_reason === "refusal") throw new Error("IA recusou");
  const bloco = (resp.content ?? []).find((b: any) => b.type === "text");
  if (!bloco) throw new Error(`IA sem texto (${resp.stop_reason})`);
  const res = JSON.parse(bloco.text);
  res._fotos_enviadas = idsFotos;
  return res;
}

// Grava o que a IA entendeu. Devolve clientes candidatos se o nome for ambiguo.
async function aplicarIA(sol: any, res: any): Promise<any[]> {
  const campos: Record<string, unknown> = { ia_resultado: res, corrigindo: false, etapa: "ia_coleta" };
  const nf = String(res.nota_fiscal ?? "").replace(/\D/g, "");
  if (nf.length >= 3 && nf.length <= 10) campos.nota_fiscal = nf;
  const carga = String(res.carga_numero ?? "").replace(/\D/g, "");
  if (carga.length >= 3 && carga.length <= 10 && carga !== String(campos.nota_fiscal ?? sol.nota_fiscal ?? "")) campos.carga_numero = carga;
  if (res.motivo_codigo) campos.motivo_codigo = res.motivo_codigo;
  if (res.tipo_devolucao === "total" || res.tipo_devolucao === "parcial") campos.tipo_devolucao = res.tipo_devolucao;
  if (res.cliente_emite_nfd === "sim" || res.cliente_emite_nfd === "nao") campos.cliente_emite_nfd = res.cliente_emite_nfd === "sim";
  if (res.acerto === "abatimento" || res.acerto === "pix") campos.acerto = res.acerto;
  if (res.observacoes) campos.observacoes = String(res.observacoes).slice(0, 1500);
  if (res.canhoto_justificativa) campos.canhoto_justificativa = String(res.canhoto_justificativa).slice(0, 300);

  // cliente: pelo codigo; senao pelo nome no cadastro
  let ambiguos: any[] = [];
  const cod = String(res.cliente_codigo ?? "").replace(/\D/g, "");
  const nome = String(res.cliente_nome ?? "").trim();
  const termo = cod || nome;
  const mudouCliente = termo && !(sol.cliente_id && (cod === String(sol.cliente_codigo ?? "") || (!cod && nome.toUpperCase() === String(sol.cliente_nome ?? ""))));
  if (mudouCliente) {
    const { data: achados } = await db.rpc("bot_buscar_clientes", { p_termo: termo, p_limite: 9 });
    const exato = cod ? (achados ?? []).find((c: any) => c.codigo_cliente === String(Number(cod))) : null;
    const c = exato ?? ((achados ?? []).length === 1 ? achados[0] : null);
    if (c) Object.assign(campos, { cliente_id: c.id, cliente_codigo: c.codigo_cliente, cliente_nome: c.razao_social, cliente_cidade: c.cidade });
    else if ((achados ?? []).length > 1) { ambiguos = achados; Object.assign(campos, { cliente_id: null, cliente_codigo: null, cliente_nome: null, cliente_cidade: null }); }
    else if (nome.length >= 3) Object.assign(campos, { cliente_id: null, cliente_codigo: null, cliente_cidade: null, cliente_nome: nome.toUpperCase() });
  }
  await atualizarSol(sol.id, campos);

  // itens: a IA devolve a lista inteira atualizada
  const itens = (Array.isArray(res.itens) ? res.itens : []).map((t: any) => String(t).toUpperCase().trim()).filter(Boolean).slice(0, 40);
  if (itens.length || res.tipo_devolucao === "total") {
    await db.from("solicitacao_itens").delete().eq("solicitacao_id", sol.id);
    if (itens.length) await db.from("solicitacao_itens").insert(itens.map((t: string) => ({ solicitacao_id: sol.id, texto: t })));
  }
  // fotos: produto ou canhoto
  for (const f of Array.isArray(res.fotos) ? res.fotos : []) {
    if (!(res._fotos_enviadas ?? []).includes(f.anexo_id)) continue;
    await db.from("solicitacao_anexos").update({ tipo: f.tipo === "canhoto" ? "canhoto" : "foto_produto" })
      .eq("id", f.anexo_id).eq("solicitacao_id", sol.id);
  }
  return ambiguos;
}

async function pendenciasIA(sol: any, itens: any[]) {
  const faltas: string[] = [];
  if (!sol.cliente_id && !sol.cliente_nome) faltas.push("cliente");
  if (!sol.motivo_codigo) faltas.push("motivo");
  if (!sol.tipo_devolucao) faltas.push("tipo");
  if (!sol.nota_fiscal) faltas.push("nf");
  if (!sol.carga_numero) faltas.push("carga");
  if (sol.tipo_devolucao === "parcial" && !itens.length) faltas.push("itens");
  if (sol.cliente_emite_nfd == null) faltas.push("nfd");
  if (!sol.acerto) faltas.push("acerto");
  // fotos tambem sao obrigatorias no modo IA (Tiago, 05/12): minimo do motivo + canhoto
  if (sol.motivo_codigo) {
    const m = await motivo(sol.motivo_codigo);
    if ((m?.min_fotos ?? 0) > 0 && (await contarAnexos(sol.id, ["foto_produto"])) < m.min_fotos) faltas.push("fotos");
    if ((m?.exige_canhoto ?? true) && !sol.canhoto_justificativa && (await contarAnexos(sol.id, ["canhoto"])) === 0) faltas.push("canhoto");
  }
  return faltas;
}

// Depois da leitura: pergunta so o que falta; com tudo certo, manda o resumo
async function seguirIA(sol: any, ambiguos: any[] = []) {
  const wa = sol.wa_id;
  if (ambiguos.length) {
    return listaOpcoes(wa, "🏪 Achei mais de um cliente parecido. Qual destes? 👇", "Escolher cliente",
      [...ambiguos.slice(0, 9).map((c: any) => ({
        id: `cli:${sol.id}:${c.id}`, title: c.razao_social,
        description: `Cód. ${c.codigo_cliente}${c.cidade ? " · " + c.cidade : ""}${c.razao_social.length > 24 ? " · " + c.razao_social : ""}`,
      })), { id: `cli:${sol.id}:manual`, title: "Não está na lista" }]);
  }
  const falta = await pendenciasIA(sol, await itensDa(sol.id));
  if (falta[0] === "cliente") return texto(wa, "🏪 Faltou o *cliente*. Fale ou escreva o nome ou o código.");
  if (falta[0] === "motivo") return perguntar({ ...sol, etapa: "motivo" });
  if (falta[0] === "tipo") return perguntar({ ...sol, etapa: "tipo" });
  if (falta[0] === "nf") return texto(wa, "🧾 Faltou o *número da nota fiscal*. Pode mandar só os números (ou uma foto da nota).");
  if (falta[0] === "carga") return perguntar({ ...sol, etapa: "carga" });
  if (falta[0] === "itens") return texto(wa, "📝 Faltou dizer *quais itens voltaram* e a quantidade. Pode ser por áudio.");
  if (falta[0] === "nfd" || falta[0] === "acerto") return perguntar({ ...sol, etapa: falta[0] });
  if (falta[0] === "fotos") {
    const m = await motivo(sol.motivo_codigo);
    const qtd = await contarAnexos(sol.id, ["foto_produto"]);
    return texto(wa, `📷 Faltam *fotos do produto*${m?.orientacao_fotos ? " (" + m.orientacao_fotos + ")" : ""}. Para *${m?.nome ?? "este motivo"}* precisa de pelo menos *${m?.min_fotos}*. Recebidas: ${qtd}.`);
  }
  if (falta[0] === "canhoto") {
    return botoes(wa, "🧾 Falta a *foto do canhoto* (ou da nota) assinado. Mande a foto ou toque no botão.",
      [[`can_nao:${sol.id}`, "Não tenho canhoto"]]);
  }
  await atualizarSol(sol.id, { etapa: "ia_revisao", corrigindo: false });
  await texto(wa, await montarResumo(sol));
  return botoes(wa, "*Está tudo certo?*",
    [[`env:${sol.id}`, "✅ Enviar ao SAC"], [`corr:${sol.id}`, "✏️ Corrigir"], [`canc:${sol.id}`, "❌ Cancelar"]]);
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------
// So entra (e so e gravado) o que e conversa com o bot. Conversa normal do
// motorista com o SAC nao e gravada.
async function relevanteDoMotorista(msg: any, waId: string): Promise<boolean> {
  const vinc = await vinculoDo(waId);
  if (vinc) {
    const { botao, txt } = lerMensagem(msg);
    if (vinc.pausado_em && (await emAndamento(vinc))) return FALA_COM_BOT_PAUSADO(botao, txt);
    return !!(vinc.solicitacao_ativa_id || botao || PALAVRA_GATILHO(txt) || SO_A_PALAVRA(txt) || (await solEmColeta(vinc.motorista_id)));
  }
  const { data: cad } = await db.from("whatsapp_cadastro").select("criado_em").eq("telefone_chave", chaveTelefone(waId)).maybeSingle();
  if (cad && Date.now() - new Date(cad.criado_em).getTime() < HORAS_ABANDONO * 3600e3) return true;
  const corpoTxt = msg.text?.body ?? "";
  return PALAVRA_GATILHO(corpoTxt) || SO_A_PALAVRA(corpoTxt);
}

async function registrarEvento(id: string, campo: string, waId: string, tipo: string, payload: unknown): Promise<boolean> {
  const { data, error } = await db.from("whatsapp_eventos")
    .upsert({ mensagem_id: id, campo, wa_id: waId, tipo, payload }, { onConflict: "mensagem_id", ignoreDuplicates: true })
    .select("mensagem_id");
  if (error) throw new Error(`registrarEvento: ${error.message}`);
  return (data?.length ?? 0) > 0; // false = ja processado (a Meta reenviou)
}

async function concluirEvento(id: string, erro: string | null) {
  await db.from("whatsapp_eventos").update({ processado_em: new Date().toISOString(), erro }).eq("mensagem_id", id);
}

async function processar(corpo: any) {
  const wabaOk = await cfg("wa_waba_id");
  const phoneOk = await cfg("wa_phone_number_id");
  for (const entry of corpo?.entry ?? []) {
    if (wabaOk && String(entry.id) !== wabaOk) { console.warn("[webhook] WABA desconhecido"); continue; }
    for (const ch of entry.changes ?? []) {
      const v = ch.value ?? {};
      if (phoneOk && v.metadata?.phone_number_id && String(v.metadata.phone_number_id) !== phoneOk) continue;

      if (ch.field === "messages") {
        const nomes = Object.fromEntries((v.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name ?? ""]));
        for (const msg of v.messages ?? []) {
          const waId = String(msg.from ?? "");
          if (!waId) continue;
          try { await marcarJanela(waId); } catch (e) { console.error("[janela]", (e as Error).message); }
          if (!(await relevanteDoMotorista(msg, waId))) continue;
          if (!(await registrarEvento(msg.id, "messages", waId, msg.type, msg))) continue;
          try { await tratarMotorista(msg, waId, nomes[waId] ?? ""); await concluirEvento(msg.id, null); }
          catch (e) { console.error("[motorista]", (e as Error).message); await concluirEvento(msg.id, (e as Error).message); }
        }
      } else if (ch.field === "smb_message_echoes") {
        for (const eco of v.message_echoes ?? []) {
          if (eco.type !== "text" || !lerComandoSac(eco.text?.body ?? "")) {
            try { await pausarPeloSac(eco); } catch (e) { console.error("[pausa]", (e as Error).message); }
            continue;
          }
          if (!(await registrarEvento(eco.id, "smb_message_echoes", String(eco.to ?? ""), eco.type, eco))) continue;
          try { await tratarEcoSac(eco); await concluirEvento(eco.id, null); }
          catch (e) { console.error("[eco]", (e as Error).message); await concluirEvento(eco.id, (e as Error).message); }
        }
      }
      // demais campos (statuses, history, etc.): ignorados de proposito
    }
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  // Verificacao do endpoint pela Meta (feita uma vez, ao configurar no Dualhook)
  if (req.method === "GET" && url.searchParams.get("hub.mode") === "subscribe") {
    const token = await cfg("wa_verify_token");
    if (token && url.searchParams.get("hub.verify_token") === token) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("forbidden", { status: 403 });
  }

  const chave = await cfg("wa_webhook_chave");
  // Chave na URL: ?k=<chave> ou no fim do caminho (.../whatsapp-bot/<chave>),
  // caso o painel do Dualhook nao aceite query string no endereco.
  const chaveUrl = url.searchParams.get("k") ?? url.pathname.split("/").filter(Boolean).pop();
  if (!chave || chaveUrl !== chave) return new Response("not found", { status: 404 });

  if (req.method === "GET" && url.searchParams.get("acao") === "status") {
    return json({ ok: true, modo: SIMULACAO ? "simulacao" : "real", ia: IA_ATIVA, transcricao: GROQ_KEY ? "groq" : OPENAI_KEY ? "openai" : false, phone_number_id: await cfg("wa_phone_number_id") });
  }

  if (req.method === "POST") {
    let corpo: any;
    try { corpo = await req.json(); } catch (_) { return new Response("ok"); }
    const tarefa = processar(corpo).catch((e) => console.error("[processar]", (e as Error).message));
    // Responde 200 na hora; a Meta reenvia se demorar
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(tarefa);
    else await tarefa;
    return new Response("ok");
  }

  return new Response("not found", { status: 404 });
});
