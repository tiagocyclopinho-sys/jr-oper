// deno-lint-ignore-file no-explicit-any
// =============================================================================
// PAINEL DO SAC - DEVOLUCOES PELO WHATSAPP (JR-OPER, producao)
//
// So o painel: lista, detalhe com links temporarios das fotos e decisao.
// Sem rota publica (o formulario do motorista foi reprovado em 01/10/2026).
//
// Login: o MESMO usuario e senha do JR-Oper (migration 91). O painel recebe um
// token de 12 h e manda no cabecalho X-Sessao-Sac.
// Rotas (?acao=...):
//   POST painel_entrar         -> { login, senha } -> { token, nome }
//   POST painel_sair           -> encerra a sessao
//   GET  painel_lista&status=  -> lista resumida
//   GET  painel_detalhe&id=    -> tudo da solicitacao, com links das fotos/audios, o relato
//                                 e a carga na Largada
//   GET  painel_motivos        -> motivos para a tela de edicao
//   GET  painel_clientes&q=    -> busca de cliente para a tela de edicao
//   POST painel_editar         -> { id, campos } correcao feita pelo atendente (08/12)
//   POST painel_vincular_dev   -> { id, numero_devolucao, ocorrencia_id } (08/12)
//                                 chamado pelo JR-Oper ao registrar a devolucao aberta
//                                 pelo "Aprovar" (ou pelo painel, se a DEV ja existir);
//                                 avisa o motorista no WhatsApp se a janela de 24 h estiver aberta
//   POST painel_status         -> reprovar / complemento (origem != whatsapp)
//
// Deploy com verify_jwt = false (pagina estatica sem login do Supabase).
// =============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const BUCKET = "devolucoes-telegram";
const MINUTOS_LINK_FOTO = 60;
const DH_KEY = Deno.env.get("DUALHOOK_KEY") ?? "";
const DH = "https://api.dualhook.com/v25.0";
const SIMULACAO = !DH_KEY;
const EM_ANALISE = ["aguardando_sac", "pendente_complemento"];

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

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-sessao-sac",
};

const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), {
    status, headers: { ...CORS, "content-type": "application/json; charset=utf-8" },
  });

const erro = (mensagem: string, status = 400) => json({ ok: false, erro: mensagem }, status);

const texto = (v: unknown, max = 500) => String(v ?? "").trim().slice(0, max);
const digitos = (v: unknown) => String(v ?? "").replace(/\D/g, "");

async function cfg(chave: string): Promise<string | null> {
  const { data } = await db.from("bot_config").select("valor").eq("chave", chave).maybeSingle();
  return data?.valor ?? null;
}

// Sessao do painel (token do login do JR-Oper)
async function sessao(req: Request): Promise<{ usuario_id: number; nome: string } | null> {
  const token = req.headers.get("x-sessao-sac") ?? "";
  if (!token) return null;
  const { data, error } = await db.rpc("painel_sac_sessao", { p_token: token });
  if (error) { console.error("[sessao]", error.message); return null; }
  return data ?? null;
}

const ERROS_LOGIN: Record<string, string> = {
  LOGIN_INVALIDO: "Usuario ou senha incorretos.",
  LOGIN_AMBIGUO: "Mais de uma pessoa com esse nome. Use o e-mail do JR-Oper.",
  BLOQUEADO: "Muitas tentativas. Espere 15 minutos.",
};

async function entrar(req: Request) {
  let b: any;
  try { b = await req.json(); } catch (_) { return erro("Dados invalidos."); }
  const { data, error } = await db.rpc("painel_sac_entrar", { p_login: texto(b.login, 120), p_senha: String(b.senha ?? "").slice(0, 200) });
  if (error) { console.error("[entrar]", error.message); return erro("Falha ao entrar.", 500); }
  if (data?.erro) {
    await new Promise((r) => setTimeout(r, 1200)); // freia tentativa e erro
    return erro(ERROS_LOGIN[data.erro] ?? "Nao foi possivel entrar.", 401);
  }
  return json({ ok: true, token: data.token, nome: data.nome });
}

async function painelLista(status: string) {
  let q = db.from("solicitacoes_devolucao")
    .select("id, protocolo, status, origem, motorista_nome, nota_fiscal, carga_numero, cliente_nome, motivo_codigo, tipo_devolucao, numero_devolucao, nf_duplicada_de, criado_em, motivos_devolucao(nome)")
    .neq("status", "em_coleta")
    .order("criado_em", { ascending: false }).limit(100);
  if (status === "abertas") q = q.in("status", EM_ANALISE);
  else if (status && status !== "todas") q = q.eq("status", status);
  const { data, error } = await q;
  if (error) return erro("Falha ao listar.", 500);
  return json({ ok: true, itens: data });
}

async function painelDetalhe(id: number) {
  const { data: sol } = await db.from("solicitacoes_devolucao")
    .select("*, motivos_devolucao(nome)").eq("id", id).maybeSingle();
  if (!sol) return erro("Solicitacao nao encontrada.", 404);
  const [{ data: itens }, { data: anexos }, { data: hist }, { data: relato }, { data: carga }] = await Promise.all([
    db.from("solicitacao_itens").select("texto").eq("solicitacao_id", id).order("id"),
    db.from("solicitacao_anexos").select("id, tipo, midia, mime_type, storage_path").eq("solicitacao_id", id).order("id"),
    db.from("solicitacao_historico").select("*").eq("solicitacao_id", id).order("id"),
    db.from("solicitacao_relato").select("tipo, texto, criado_em").eq("solicitacao_id", id).order("id"),
    sol.carga_numero ? db.rpc("bot_carga_info", { p_carga: sol.carga_numero }) : Promise.resolve({ data: null }),
  ]);
  const caminhos = (anexos ?? []).map((a: any) => a.storage_path).filter(Boolean);
  let links: Record<string, string> = {};
  if (caminhos.length) {
    const { data } = await db.storage.from(BUCKET).createSignedUrls(caminhos, MINUTOS_LINK_FOTO * 60);
    links = Object.fromEntries((data ?? []).map((s: any) => [s.path, s.signedUrl]));
  }
  return json({
    ok: true, solicitacao: sol, itens: (itens ?? []).map((i: any) => i.texto),
    anexos: (anexos ?? []).map((a: any) => ({ id: a.id, tipo: a.tipo, midia: a.midia, mime: a.mime_type, url: links[a.storage_path] ?? null })),
    historico: hist ?? [],
    relato: relato ?? [],
    carga_info: (carga as any[] | null)?.[0] ?? null,
  });
}

async function painelMotivos() {
  const { data } = await db.from("motivos_devolucao").select("codigo, nome").eq("ativo", true).order("ordem");
  return json({ ok: true, itens: data ?? [] });
}

async function painelClientes(q: string) {
  const termo = texto(q, 60);
  if (termo.length < 2) return json({ ok: true, itens: [] });
  const { data, error } = await db.rpc("bot_buscar_clientes", { p_termo: termo, p_limite: 15 });
  if (error) return erro("Falha na busca de clientes.", 500);
  return json({ ok: true, itens: data ?? [] });
}

async function historico(solicitacaoId: number, anterior: string | null, novo: string | null,
                         autorTipo: string, autorNome: string, comentario: string | null) {
  await db.from("solicitacao_historico").insert({
    solicitacao_id: solicitacaoId, status_anterior: anterior, status_novo: novo,
    autor_tipo: autorTipo, autor_nome: autorNome, comentario,
  });
}

// ---------------------------------------------------------------------------
// Edicao pelo atendente (08/12)
// ---------------------------------------------------------------------------
async function painelEditar(req: Request, quem: { nome: string }) {
  let b: any;
  try { b = await req.json(); } catch (_) { return erro("Dados invalidos."); }
  const id = Number(b.id);
  const c = b.campos ?? {};
  const { data: sol } = await db.from("solicitacoes_devolucao").select("*").eq("id", id).maybeSingle();
  if (!sol) return erro("Solicitacao nao encontrada.", 404);
  if (!EM_ANALISE.includes(sol.status)) return erro("So da para corrigir solicitacao em analise.", 409);

  const mud: Record<string, unknown> = {};
  const mudou: string[] = [];
  const marcar = (campo: string, valor: unknown, rotulo: string) => {
    if (String(valor ?? "") !== String(sol[campo] ?? "")) { mud[campo] = valor; if (!mudou.includes(rotulo)) mudou.push(rotulo); }
  };

  if ("carga_numero" in c) {
    const v = digitos(c.carga_numero);
    if (v && (v.length < 3 || v.length > 10)) return erro("Numero da carga invalido.");
    marcar("carga_numero", v || null, "carga");
  }
  if ("nota_fiscal" in c) {
    const v = digitos(c.nota_fiscal);
    if (!v || v.length < 3 || v.length > 10) return erro("Numero da nota fiscal invalido.");
    if (v !== String(sol.nota_fiscal ?? "")) {
      const { data: dup } = await db.from("solicitacoes_devolucao").select("protocolo")
        .eq("nota_fiscal", v).neq("id", id).not("status", "in", "(cancelada,reprovada)").limit(1);
      marcar("nota_fiscal", v, "nota fiscal");
      mud.nf_duplicada_de = dup?.[0]?.protocolo ?? null;
    }
  }
  if (c.cliente_id) {
    const { data: cli } = await db.from("clientes").select("id, codigo_cliente, razao_social, cidade").eq("id", Number(c.cliente_id)).maybeSingle();
    if (!cli) return erro("Cliente nao encontrado no cadastro.");
    if (String(cli.id) !== String(sol.cliente_id ?? "")) {
      Object.assign(mud, { cliente_id: cli.id, cliente_codigo: cli.codigo_cliente, cliente_nome: cli.razao_social, cliente_cidade: cli.cidade });
      mudou.push("cliente");
    }
  } else if ("cliente_nome" in c) {
    const nome = texto(c.cliente_nome, 150).toUpperCase();
    if (nome.length < 3) return erro("Informe o cliente.");
    if (sol.cliente_id || nome !== String(sol.cliente_nome ?? "")) {
      Object.assign(mud, { cliente_id: null, cliente_codigo: null, cliente_cidade: null, cliente_nome: nome });
      mudou.push("cliente");
    }
  }
  if ("motivo_codigo" in c) {
    const { data: m } = await db.from("motivos_devolucao").select("codigo").eq("codigo", texto(c.motivo_codigo, 40)).maybeSingle();
    if (!m) return erro("Motivo invalido.");
    marcar("motivo_codigo", m.codigo, "motivo");
  }
  if ("tipo_devolucao" in c) {
    if (!["total", "parcial"].includes(c.tipo_devolucao)) return erro("Tipo invalido.");
    marcar("tipo_devolucao", c.tipo_devolucao, "total/parcial");
  }
  if ("cliente_emite_nfd" in c) {
    const v = c.cliente_emite_nfd === true || c.cliente_emite_nfd === "sim" ? true
      : c.cliente_emite_nfd === false || c.cliente_emite_nfd === "nao" ? false : null;
    marcar("cliente_emite_nfd", v, "nota de devolucao");
  }
  if ("acerto" in c) {
    const v = ["abatimento", "pix"].includes(c.acerto) ? c.acerto : null;
    marcar("acerto", v, "acerto");
  }
  if ("observacoes" in c) marcar("observacoes", texto(c.observacoes, 1500).toUpperCase() || null, "observacoes");

  let itensNovos: string[] | null = null;
  if (Array.isArray(c.itens)) {
    const lista = c.itens.map((t: unknown) => texto(t, 200).toUpperCase()).filter(Boolean).slice(0, 40);
    const { data: atuais } = await db.from("solicitacao_itens").select("texto").eq("solicitacao_id", id).order("id");
    if (JSON.stringify(lista) !== JSON.stringify((atuais ?? []).map((i: any) => i.texto))) { itensNovos = lista; mudou.push("itens"); }
  }

  if (!mudou.length) return json({ ok: true, mudou: [] });
  if (Object.keys(mud).length) {
    const { error } = await db.from("solicitacoes_devolucao").update(mud).eq("id", id);
    if (error) { console.error("[editar]", error.message); return erro("Falha ao salvar.", 500); }
  }
  if (itensNovos) {
    await db.from("solicitacao_itens").delete().eq("solicitacao_id", id);
    if (itensNovos.length) await db.from("solicitacao_itens").insert(itensNovos.map((t) => ({ solicitacao_id: id, texto: t })));
  }
  await historico(id, sol.status, sol.status, "sac", texto(quem.nome, 80), `Corrigido no painel: ${mudou.join(", ")}`);
  return json({ ok: true, mudou });
}

// ---------------------------------------------------------------------------
// Aviso ao motorista no WhatsApp (so com a janela de 24 h aberta)
// ---------------------------------------------------------------------------
async function avisarMotorista(sol: any, corpo: string): Promise<boolean> {
  const { data: vinc } = await db.from("motoristas_whatsapp").select("wa_id, ultima_msg_motorista_em")
    .eq("motorista_id", sol.motorista_id).eq("ativo", true).maybeSingle();
  const para = vinc?.wa_id ?? sol.wa_id;
  const aberta = !!vinc?.ultima_msg_motorista_em &&
    Date.now() - new Date(vinc.ultima_msg_motorista_em).getTime() < 23.5 * 3600e3;
  if (!para || !aberta) return false;
  const msg = { messaging_product: "whatsapp", recipient_type: "individual", to: para, type: "text", text: { body: corpo, preview_url: false } };
  if (SIMULACAO) {
    await db.from("whatsapp_saida_simulada").insert({ para, corpo: msg });
    return true;
  }
  try {
    const r = await fetch(`${DH}/${await cfg("wa_phone_number_id")}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${DH_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(msg),
    });
    if (!r.ok) console.error(`[aviso] ${r.status} ${(await r.text().catch(() => "")).slice(0, 300)}`);
    return r.ok;
  } catch (e) {
    console.error("[aviso]", (e as Error).message);
    return false;
  }
}

// DEV registrada no JR-Oper -> solicitacao aprovada (08/12)
async function painelVincularDev(req: Request, quem: { nome: string }) {
  let b: any;
  try { b = await req.json(); } catch (_) { return erro("Dados invalidos."); }
  const id = Number(b.id);
  const dev = texto(b.numero_devolucao, 30).toUpperCase();
  if (!dev) return erro("Informe o numero da DEV aberta no JR-Oper.");
  const { data: sol } = await db.from("solicitacoes_devolucao").select("*").eq("id", id).maybeSingle();
  if (!sol) return erro("Solicitacao nao encontrada.", 404);
  if (sol.status === "ocorrencia_aberta") {
    if (sol.numero_devolucao === dev) return json({ ok: true, ja_vinculada: true, avisado: false });
    return erro(`Esta solicitacao ja esta ligada a ${sol.numero_devolucao}.`, 409);
  }
  if (!EM_ANALISE.includes(sol.status)) return erro("Esta solicitacao nao esta em analise.", 409);
  const atendente = texto(quem.nome, 80);
  const { error } = await db.from("solicitacoes_devolucao").update({
    status: "ocorrencia_aberta", numero_devolucao: dev, ocorrencia_id: texto(b.ocorrencia_id, 60) || null,
    decidido_por: atendente, decidido_em: new Date().toISOString(),
  }).eq("id", id);
  if (error) {
    console.error("[vincular]", error.message);
    return erro(/Transicao/.test(error.message) ? "Essa mudanca nao e permitida para o status atual." : "Falha ao salvar.", 409);
  }
  await historico(id, sol.status, "ocorrencia_aberta", "sac", atendente, `Ocorrencia ${dev}`);
  let avisado = false;
  if (sol.origem === "whatsapp") {
    avisado = await avisarMotorista(sol, `✅ A devolução *${sol.protocolo}* foi aprovada pelo SAC.\nOcorrência no JR-Oper: *${dev}*`);
    if (!avisado) {
      await historico(id, "ocorrencia_aberta", "ocorrencia_aberta", "sistema", "bot",
        "Motorista NAO avisado pelo WhatsApp (sem conversa nas ultimas 24 h ou falha no envio).");
    }
  }
  return json({ ok: true, avisado });
}

async function painelStatus(req: Request, quem: { nome: string }) {
  let b: any;
  try { b = await req.json(); } catch (_) { return erro("Dados invalidos."); }
  const id = Number(b.id);
  const acao = String(b.acao ?? "");
  const atendente = texto(quem.nome, 80);
  const comentario = texto(b.comentario, 1000);

  const { data: sol } = await db.from("solicitacoes_devolucao").select("id, status, origem").eq("id", id).maybeSingle();
  if (!sol) return erro("Solicitacao nao encontrada.", 404);
  // Pelo WhatsApp, reprovar e complemento sao na conversa (o bot registra e avisa o motorista)
  if (sol.origem === "whatsapp") return erro("Responda na conversa do WhatsApp: #complemento ou #reprovar.", 409);

  const agora = new Date().toISOString();
  let mudanca: any;
  if (acao === "abrir") { // painel antigo (antes da 7.25.0), ate subir o novo
    const dev = texto(b.numero_devolucao, 30).toUpperCase();
    if (!dev) return erro("Informe o numero da DEV aberta no Jr-Oper.");
    mudanca = { status: "ocorrencia_aberta", numero_devolucao: dev, decidido_por: atendente, decidido_em: agora };
  } else if (acao === "reprovar") {
    if (!comentario) return erro("Informe o motivo da reprovacao.");
    mudanca = { status: "reprovada", decisao_motivo: comentario, decidido_por: atendente, decidido_em: agora };
  } else if (acao === "complemento") {
    if (!comentario) return erro("Informe o que falta.");
    mudanca = { status: "pendente_complemento", complemento_pedido: comentario };
  } else if (acao === "complemento_recebido") {
    mudanca = { status: "aguardando_sac", complemento_resposta: comentario || null };
  } else {
    return erro("Acao desconhecida.");
  }

  const { error } = await db.from("solicitacoes_devolucao").update(mudanca).eq("id", id);
  if (error) {
    const msg = /Transicao de status invalida/.test(error.message)
      ? "Essa mudanca nao e permitida para o status atual." : "Falha ao salvar.";
    return erro(msg, 409);
  }
  await historico(id, sol.status, mudanca.status, "sac", atendente,
    acao === "abrir" ? `Ocorrencia ${mudanca.numero_devolucao}` : (comentario || null));
  return json({ ok: true });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  const acao = url.searchParams.get("acao") ?? "";
  try {
    if (req.method === "POST" && acao === "painel_entrar") return await entrar(req);
    if (req.method === "POST" && acao === "painel_sair") {
      await db.rpc("painel_sac_sair", { p_token: req.headers.get("x-sessao-sac") ?? "" });
      return json({ ok: true });
    }
    if (acao.startsWith("painel_")) {
      const quem = await sessao(req);
      if (!quem) return erro("Sessao expirada. Entre de novo.", 401);
      if (req.method === "GET" && acao === "painel_lista") {
        return await painelLista(url.searchParams.get("status") ?? "abertas");
      }
      if (req.method === "GET" && acao === "painel_detalhe") {
        return await painelDetalhe(Number(url.searchParams.get("id")));
      }
      if (req.method === "GET" && acao === "painel_motivos") return await painelMotivos();
      if (req.method === "GET" && acao === "painel_clientes") return await painelClientes(url.searchParams.get("q") ?? "");
      if (req.method === "POST" && acao === "painel_editar") return await painelEditar(req, quem);
      if (req.method === "POST" && acao === "painel_vincular_dev") return await painelVincularDev(req, quem);
      if (req.method === "POST" && acao === "painel_status") return await painelStatus(req, quem);
    }
    return erro("Rota nao encontrada.", 404);
  } catch (e) {
    console.error("[erro]", (e as Error).message);
    return erro("Erro interno.", 500);
  }
});
