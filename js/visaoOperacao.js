// =============================================================================
// VISAO OPERACAO - PARTE COMUM (app e gerador) (28/10/2026, 6.9.4)
//
// Um arquivo so para a tela "Visao Operacao" do app (Visao Geral) e para o
// gerador tools/gerar_visao_operacao.js: carrega a "foto" mensal da nuvem
// (vo_indicadores / vo_quadros, gravados pela Edge Function sync-visao-operacao,
// mais prod_pontuacao, ocorrencias_devolucao e trocas_veiculos), faz a analise
// (pontos positivos, melhoria, custos, metas) e monta a pagina HTML com os
// graficos em SVG e rotulo de dados em todos. Assim a tela e o arquivo .html
// nunca saem diferentes.
//
// No navegador vira window.VisaoOperacao; no Node, require('../js/visaoOperacao.js').
// =============================================================================
(function (raiz, fabrica) {
  const m = fabrica();
  if (typeof module === 'object' && module.exports) module.exports = m;
  else raiz.VisaoOperacao = m;
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

const MESES = ['JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO', 'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'];
const MES_ABREV = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];
// Cores das metas no .pptx (hex sem #); a pagina usa as dela (CH)
const COR = { bom: '1B8A4C', ruim: 'C0392B' };

// ---------------------------------------------------------------- formatos
const nf = (casas) => new Intl.NumberFormat('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
const num = (v, casas = 0) => (v === null || v === undefined || isNaN(v) ? '—' : nf(casas).format(v));
const reais = (v, casas = 0) => (v === null || v === undefined ? '—' : `${v < 0 ? '−' : ''}R$ ${num(Math.abs(v), casas)}`);
const mil = (v, casas = 1) => (v === null || v === undefined ? '—' : `${num(v / 1000, casas)} mil`);
const pct = (v, casas = 1) => (v === null || v === undefined || !isFinite(v) ? '—' : `${num(v * 100, casas)}%`);
const dataBr = (iso) => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '';
const diaMes = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const iso = (a, m, d) => new Date(Date.UTC(a, m - 1, d)).toISOString().slice(0, 10);
const mesAnterior = (am) => (am % 100 === 1 ? am - 89 : am - 1);
const nomeMes = (am) => `${MESES[(am % 100) - 1]}/${Math.floor(am / 100)}`;
const abrev = (am) => `${MES_ABREV[(am % 100) - 1]}/${String(Math.floor(am / 100)).slice(2)}`;
const titulo = (s) => String(s ?? '').toLowerCase().replace(/(^|\s|\/|\()\S/g, (c) => c.toUpperCase()).replace(/\b(De|Da|Do|Dos|Das|E)\b/g, (c) => c.toLowerCase())
  .replace(/\b(Rca|Cd|Jr|Ma|Pa|To)\b/g, (c) => c.toUpperCase());
// % so faz sentido sobre base positiva (saldo de inventario troca de sinal)
const variacao = (atual, base) => (atual === null || base === null || base === undefined || base <= 0 ? null : atual / base - 1);

// Texto de comparacao: "▲ 2,7% vs ano anterior". menorMelhor = custo/devolucao;
// null = so informativo (sem verde/vermelho).
function comparar(atual, base, rotuloBase, menorMelhor = true) {
  const v = variacao(atual, base);
  if (v === null) return null;
  const seta = v > 0 ? '▲' : v < 0 ? '▼' : '=';
  const bom = v === 0 || menorMelhor === null ? null : menorMelhor ? v < 0 : v > 0;
  return { texto: `${seta} ${num(Math.abs(v) * 100, 1)}% vs ${rotuloBase}`, bom };
}

// Horas decimais -> "399:00"
const hhmm = (h) => {
  if (h === null || h === undefined) return '—';
  // trunca os segundos, como o Power BI mostra (56:28:48 -> 56:28)
  const tot = Math.floor(h * 60 + 1e-6);
  return `${num(Math.floor(tot / 60))}:${String(tot % 60).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- dados
// rest(tabela, query) -> linhas: no gerador e fetch com a chave publica; no app,
// o mesmo fetch com a config do cloudStore.
// A nuvem devolve no maximo 1.000 linhas por leitura: le em paginas (os quadros de
// um mes ja passam disso). A consulta precisa ter order para a paginacao ser estavel.
async function lerTudo(rest, tabela, query) {
  const todas = [];
  for (let pag = 0; pag < 20; pag++) {
    const l = await rest(tabela, `${query}&limit=1000&offset=${pag * 1000}`);
    todas.push(...l);
    if (l.length < 1000) break;
  }
  return todas;
}

async function carregarDados(rest, am) {
  const a = Math.floor(am / 100), m = am % 100;
  const ant = mesAnterior(am);
  // So os meses usados: o ano corrente (medias e series), o mes anterior (que em
  // janeiro e dezembro do ano passado) e o mesmo mes do ano anterior. A nuvem
  // devolve no maximo 1.000 linhas por leitura: ler 2 anos inteiros cortava dados.
  const meses = [...new Set([...Array.from({ length: m }, (_, i) => a * 100 + i + 1), ant, am - 100])].join(',');
  const [periodos, ind, quad, pontos, sac, trocas, analises, cargasOperAmplo, indSac, colabsCd, custoHist] = await Promise.all([
    rest('vo_periodos', 'select=ano_mes,status,congelado_em&order=ano_mes'),
    // Em paginas: o ano passou de 1.000 indicadores em 24/11/2026 e o abastecimento de
    // novembro sumia do painel (a leitura unica corta em 1.000 linhas).
    lerTudo(rest, 'vo_indicadores', `select=ano_mes,secao,indicador,valor,valor_atual&ano_mes=in.(${meses})&order=ano_mes,secao,indicador`),
    lerTudo(rest, 'vo_quadros', `select=secao,quadro,rotulo,ordem,valor,valor2,valor3&ano_mes=eq.${am}&order=secao,quadro,ordem`),
    rest('prod_pontuacao', `select=nome,cargo,setor,pontuacao,qtd_os,qtd_apanhos,kg_total,kg_entrada&ano_mes=eq.${am}`),
    rest('ocorrencias_devolucao', `select=id,numero_devolucao,motivo_real_causa_raiz,carga_numero,criado_em,data_acao_gestor,responsavel_analise,tipo_erro,status_gestao,valor_reclamado,forma_acerto,data_entrada_cd,sem_itens&or=(is_deleted.is.null,is_deleted.is.false)&criado_em=gte.${iso(a, m - 1, 26)}&criado_em=lt.${iso(a, m, 26)}`),
    rest('trocas_veiculos', `select=data,veiculo_escalado,veiculo_trocado,motivo_resumido,motivo_outro,detalhamento,autorizado_por&or=(is_deleted.is.null,is_deleted.is.false)&data=gte.${iso(a, m, 1)}&data=lte.${iso(a, m + 1, 0)}&order=data.desc`),
    // Quando o monitoramento concluiu a analise: o primeiro EDICAO_INVESTIGACAO
    // da trilha de auditoria (o registro da devolucao nao guarda essa hora). Comeca
    // um mes antes do periodo para a "monitorada por dia" nao contar como 1a analise
    // a reedicao de uma ocorrencia antiga.
    rest('audit_logs', `select=registro_id,data_hora&modulo=eq.ocorrencias_devolucao&acao=eq.EDICAO_INVESTIGACAO&data_hora=gte.${iso(a, m - 2, 26)}&data_hora=lt.${iso(a, m + 4, 1)}&order=data_hora.asc&limit=5000`),
    // Cargas com devolucao no Oper de 5 meses antes a 20 dias depois do periodo: a nota
    // do WinThor pode entrar bem depois da ocorrencia (espera a tratativa), entao uma
    // nota deste periodo pode ser de ocorrencia aberta em meses anteriores.
    rest('ocorrencias_devolucao', `select=carga_numero&or=(is_deleted.is.null,is_deleted.is.false)&criado_em=gte.${iso(a, m - 5, 26)}&criado_em=lt.${iso(a, m + 1, 16)}&limit=5000`),
    // Taxa de Completude: a regra e a midia ficam no banco (migration 72)
    rest('vo_sac_indicadores', `select=id,completa,faltando&criado_em=gte.${iso(a, m - 1, 26)}&criado_em=lt.${iso(a, m, 26)}`),
    // Movimentacao: quem esta ativo no cadastro, para tirar desligados sem kg
    lerTudo(rest, 'colaboradores_cd', 'select=nome,ativo,is_deleted&order=id'),
    // Custo de gestao: historico por pessoa para comparar cada uma com ela mesma
    lerTudo(rest, 'vo_quadros', `select=ano_mes,quadro,rotulo,valor,valor2,valor3&secao=eq.custo_gestao&ano_mes=in.(${meses})&order=ano_mes,quadro,ordem`),
  ]);
  // Desligado continua no Power BI com pontuacao e sem kg (Tiago, 05/11/2026): quem nao moveu
  // kg no mes e nao esta ativo no cadastro fica fora, na pagina e no pptx. Novato ativo fica.
  const chaveNome = (n) => String(n || '').trim().toUpperCase();
  const ativosCd = new Set((colabsCd || []).filter((c) => c.ativo !== false && !c.is_deleted).map((c) => chaveNome(c.nome)));
  const pontosAtivos = pontos.filter((p) => p.kg_total || !ativosCd.size || ativosCd.has(chaveNome(p.nome)));
  const primeiraAnalise = {};
  for (const r of analises || []) if (!primeiraAnalise[r.registro_id]) primeiraAnalise[r.registro_id] = r.data_hora;
  for (const o of sac) o.analise_em = primeiraAnalise[String(o.id)] || null;
  const porIdSac = {}; for (const r of indSac || []) porIdSac[String(r.id)] = r;
  for (const o of sac) { const r = porIdSac[String(o.id)]; o.completa = !!(r && r.completa); o.faltando = (r && r.faltando) || []; }
  // 1as analises feitas dentro do periodo (26 a 25), de qualquer ocorrencia
  const ini = iso(a, m - 1, 26), fim = iso(a, m, 26);
  const analisesPeriodo = Object.values(primeiraAnalise).map((t) => String(t).slice(0, 10)).filter((dt) => dt >= ini && dt < fim);
  const I = {}; // I[secao][indicador][ano_mes] = { valor, valor_atual }
  for (const r of ind) {
    ((I[r.secao] ||= {})[r.indicador] ||= {})[r.ano_mes] = { valor: num0(r.valor), valor_atual: num0(r.valor_atual) };
  }
  const Q = {}; // Q[secao][quadro] = [linhas]
  for (const r of quad) ((Q[r.secao] ||= {})[r.quadro] ||= []).push({ ...r, valor: num0(r.valor), valor2: num0(r.valor2), valor3: num0(r.valor3) });
  corrigirDepartamentos(Q);
  const per = periodos.find((p) => p.ano_mes === am);
  // 7.3.0: ultima foto do banco de horas enviada pelo RH (competencia 26 a 25, a
  // mesma da HE). Sem envio, ou sem a migration 77, a secao sai sem o quadro.
  const BH = moduloBancoHoras();
  let bh = null;
  if (BH) { try { bh = await BH.ultimaFoto(rest, BH.periodoDeAnoMes(am), { meta: metaHoraExtra }); } catch (e) { bh = null; } }
  return {
    bh,
    am, ant, ano: a, periodo: per, previa: !per || per.status !== 'fechado',
    statusAnt: (periodos.find((p) => p.ano_mes === ant) || {}).status,
    // valor do mes; v(secao, ind, mes = am)
    v: (sec, k, mes = am) => ((I[sec] || {})[k] || {})[mes]?.valor ?? null,
    atual: (sec, k, mes) => ((I[sec] || {})[k] || {})[mes]?.valor_atual ?? null,
    // meses do ano com valor (para medias)
    serie: (sec, k) => Object.entries((I[sec] || {})[k] || {}).filter(([mes]) => Math.floor(mes / 100) === a && Number(mes) <= am)
      .sort(([x], [y]) => x - y).map(([mes, o]) => ({ mes: Number(mes), valor: o.valor })),
    q: (sec, quadro) => (Q[sec] || {})[quadro] || [],
    pontos: pontosAtivos, sac, trocas, analisesPeriodo, cargasOperAmplo: cargasOperAmplo || [], custoHist: custoHist || [],
  };
}
// O Power BI traz supervisor comercial em Logistica no dNome. O Tiago pediu para corrigir
// aqui (06/11/2026): la a mudanca depende de outros sistemas de busca.
const DEP_CORRIGIDO = { 'FERDINANDO GOMES RIBEIRO': 'SUPERVISAO' };
function corrigirDepartamentos(Q) {
  const D = Q.despesa;
  if (!D || !D.usuario_dep) return;
  const somar = (lista, rotulo, valor, qtd) => {
    const x = lista.find((l) => l.rotulo === rotulo);
    if (x) { x.valor = (x.valor || 0) + valor; if (qtd !== null && qtd !== undefined) x.valor2 = (x.valor2 || 0) + qtd; } else if (valor) lista.push({ rotulo, valor, valor2: qtd ?? null, valor3: null });
  };
  for (const [nome, novo] of Object.entries(DEP_CORRIGIDO)) {
    for (const l of D.usuario_dep.slice()) {
      const [dep, quem] = l.rotulo.split(' | ');
      if (quem !== nome || dep === novo) continue;
      l.rotulo = `${novo} | ${nome}`;
      if (D.departamento) { somar(D.departamento, dep, -(l.valor || 0), null); somar(D.departamento, novo, l.valor || 0, null); }
      for (const u of D.usuario_dia || []) {
        const [q, dia] = u.rotulo.split(' | ');
        if (q !== nome) continue;
        somar(D.dep_dia || [], `${dep} | ${dia}`, -(u.valor || 0), -(u.valor2 || 0));
        somar(D.dep_dia || [], `${novo} | ${dia}`, u.valor || 0, u.valor2 || 0);
      }
    }
    if (D.departamento) D.departamento.sort((x, y) => (y.valor || 0) - (x.valor || 0));
  }
}

// Custo por km (7.30.0, pedido do Tiago em 16/12/2026): (despesa de cartao + combustivel)
// dividido pelo km do carro, pelo hodometro do Sofit (migration 111, quadros pessoa_km e
// equipe_km). Mes sem km fica de fora (nao vale zero). Media = soma sobre soma dos meses
// anteriores do ano com km; LY = mesmo mes do ano anterior.
function custoPorKm(d) {
  const hist = d.custoHist || [];
  if (!hist.some((x) => x.ano_mes === d.am && (x.quadro === 'pessoa_km' || x.quadro === 'equipe_km'))) return null;
  const idx = {};
  for (const r of hist) ((idx[r.quadro] ||= {})[r.rotulo] ||= {})[r.ano_mes] = r;
  const nz = (v) => (v === null || v === undefined ? null : Number(v));
  const ly = d.am - 100;
  // umMes(m) -> { comb, desp, km } ou null quando nao ha km
  const linha = (umMes) => {
    const custo = (x) => (x && x.km ? ((x.comb || 0) + (x.desp || 0)) / x.km : null);
    let c = 0, k = 0;
    for (let m = d.ano * 100 + 1; m < d.am; m++) { const x = umMes(m); if (x && x.km) { c += (x.comb || 0) + (x.desp || 0); k += x.km; } }
    const a = umMes(d.am);
    return { ...(a || {}), custo: a ? (a.comb || 0) + (a.desp || 0) : null, ckm: { mes: custo(a), ly: custo(umMes(ly)), med: k ? c / k : null } };
  };
  const doMes = (q) => Object.keys(idx[q] || {}).filter((r) => nz(((idx[q][r] || {})[d.am] || {}).valor));
  const pessoa = (rot) => linha((m) => {
    const p = ((idx.pessoa || {})[rot] || {})[m], k = ((idx.pessoa_km || {})[rot] || {})[m];
    return k && nz(k.valor) ? { comb: nz(p && p.valor), desp: nz(p && p.valor2), km: nz(k.valor) } : null;
  });
  const equipe = (rot) => linha((m) => {
    const k = ((idx.equipe_km || {})[rot] || {})[m];
    return k && nz(k.valor) ? { comb: nz(k.valor2), desp: nz(k.valor3), km: nz(k.valor) } : null;
  });
  const ROT = (r) => titulo(r.split('|').pop());
  const ord = (l) => l.sort((x, y) => (y.ckm.mes ?? -1) - (x.ckm.mes ?? -1));
  const rots = doMes('pessoa_km');
  return {
    gerentes: ord(rots.filter((r) => r.startsWith('Gerente|')).map((r) => ({ nome: ROT(r), ...pessoa(r) }))),
    equipes: ord(doMes('equipe_km').map((r) => ({ nome: titulo(r), ...equipe(r) }))),
    supervisores: ord(rots.filter((r) => r.startsWith('Supervisor|')).map((r) => ({ nome: ROT(r), ...pessoa(r) }))),
  };
}

// Custo de gestao (migration 73): cada pessoa contra ela mesma. Devolve, por pessoa, o mes,
// o mesmo mes do ano anterior e a media dos meses anteriores do ano, sempre soma sobre soma.
// Combustivel vazio = mes sem carro confirmado: fica fora da conta, nao vale zero.
function custoGestao(d) {
  const hist = d.custoHist || [];
  if (!hist.some((x) => x.ano_mes === d.am)) return null;
  const idx = {};
  for (const r of hist) ((idx[r.quadro] ||= {})[r.rotulo] ||= {})[r.ano_mes] = r;
  const nz = (v) => (v === null || v === undefined ? null : Number(v));
  const ly = d.am - 100, anteriores = (o) => Object.keys(o).map(Number).filter((m) => Math.floor(m / 100) === d.ano && m < d.am);
  const taxa = (n, b) => (n === null || !b ? null : n / b);
  const medir = (quadro, quadroBase, rotulo, campoDen, campoBase) => {
    const o = (idx[quadro] || {})[rotulo] || {}, ob = (idx[quadroBase] || {})[rotulo] || {};
    const den = (m, campo) => { if (campo === 'kg') return nz((ob[m] || {}).valor); return nz((o[m] || {})[campoBase]); };
    const umMes = (num, m) => { const v = nz((o[m] || {})[num]); return { n: v, kg: den(m, 'kg'), base: nz((o[m] || {})[campoBase]) }; };
    const soma = (num) => {
      let n = 0, kg = 0, base = 0, q = 0;
      for (const m of anteriores(o)) { const x = umMes(num, m); if (x.n === null) continue; n += x.n; kg += x.kg || 0; base += x.base || 0; q++; }
      return q ? { n, kg, base, q } : null;
    };
    return { umMes, soma };
  };
  const pessoa = (rot, q = 'pessoa', qb = 'pessoa_kg') => {
    const M = medir(q, qb, rot, null, 'valor3'), a = M.umMes('valor', d.am), al = M.umMes('valor', ly), ac = M.soma('valor');
    const b = M.umMes('valor2', d.am), bl = M.umMes('valor2', ly), bc = M.soma('valor2');
    return {
      fat: a.base, kg: a.kg, comb: a.n, desp: b.n,
      combKg: { mes: taxa(a.n, a.kg), ly: taxa(al.n, al.kg), med: ac ? taxa(ac.n, ac.kg) : null },
      combFat: { mes: taxa(a.n, a.base), ly: taxa(al.n, al.base), med: ac ? taxa(ac.n, ac.base) : null },
      despFat: { mes: taxa(b.n, b.base), ly: taxa(bl.n, bl.base), med: bc ? taxa(bc.n, bc.base) : null },
    };
  };
  const doMes = (q) => Object.entries(idx[q] || {}).filter(([, o]) => o[d.am]).map(([r]) => r);
  const ROT = (r) => titulo(r.split('|').pop());
  const rots = doMes('pessoa');
  const gerentes = rots.filter((r) => r.startsWith('Gerente|')).map((r) => ({ nome: ROT(r), ...pessoa(r) }));
  const supervisores = rots.filter((r) => r.startsWith('Supervisor|')).map((r) => ({ nome: ROT(r), ...pessoa(r) })).filter((x) => (x.fat || 0) >= 100000);
  const equipes = doMes('equipe').map((r) => ({ nome: titulo(r), ...pessoa(r, 'equipe', 'equipe_kg') }));
  const motoristas = doMes('motorista').map((r) => {
    const o = idx.motorista[r], c = ((idx.motorista_carga || {})[r] || {})[d.am] || {};
    const taxaM = (campo, m) => { const x = o[m]; return x ? taxa(nz(x[campo]), nz(x.valor3)) : null; };
    const mediaM = (campo) => { let n = 0, p = 0, q = 0; for (const m of anteriores(o)) { const v = nz(o[m][campo]); if (v === null) continue; n += v; p += nz(o[m].valor3) || 0; q++; } return q ? taxa(n, p) : null; };
    return {
      nome: titulo(r), cargas: nz(c.valor), valorCarga: nz(c.valor2), peso: nz(o[d.am].valor3), comb: nz(o[d.am].valor), desp: nz(o[d.am].valor2),
      combKg: { mes: taxaM('valor', d.am), ly: taxaM('valor', ly), med: mediaM('valor') },
      despKg: { mes: nz(o[d.am].valor2) ? taxaM('valor2', d.am) : null, ly: taxaM('valor2', ly) || null, med: mediaM('valor2') || null },
    };
  }).filter((x) => (x.cargas || 0) >= 5);
  const v = (k, m = d.am) => d.v('custo_gestao', k, m);
  const med = (k, b) => { let n = 0, q = 0; for (let m = d.ano * 100 + 1; m < d.am; m++) { const x = v(k, m), y = v(b, m); if (x !== null && y !== null) { n += x; q += y; } } return q ? n / q : null; };
  const emp = (k, b) => ({ mes: taxa(v(k), v(b)), ly: taxa(v(k, ly), v(b, ly)), med: med(k, b) });
  return {
    empresa: { combKg: emp('combustivel', 'kg_faturado'), combFat: emp('combustivel', 'faturamento'), despFat: emp('despesa', 'faturamento'), despKg: emp('despesa', 'kg_faturado') },
    gerentes, supervisores, equipes, motoristas,
  };
}
const num0 = (v) => (v === null || v === undefined ? null : Number(v));
const media = (lista) => { const vs = lista.map((l) => l.valor).filter((v) => v !== null); return vs.length ? vs.reduce((t, v) => t + v, 0) / vs.length : null; };

// ---------------------------------------------------------------- analise
// Regras fixas e explicaveis (nada de "IA" aqui): cada frase cita o numero e a
// referencia usada.
const mediana = (vs) => {
  const x = vs.filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  if (!x.length) return null;
  const m = Math.floor(x.length / 2);
  return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2;
};

function analisar(d) {
  const positivos = [], melhorias = [], custos = [], metas = [];
  const v = (sec, k, mes) => d.v(sec, k, mes);
  const hist = (sec, k) => d.serie(sec, k).map((x) => x.valor);
  const mesAnt = nomeMes(d.ant).toLowerCase(), doAno = `a média de ${d.ano}`;

  // Compara o mes com o anterior e com a media do ano; vira ponto positivo ou de melhoria.
  const tendencia = (rot, sec, k, fmt, menorMelhor = true) => {
    const atual = v(sec, k), ant = v(sec, k, d.ant), med = media(d.serie(sec, k));
    const vAnt = variacao(atual, ant), vMed = variacao(atual, med);
    if (vAnt === null || vMed === null) return;
    const melhorAnt = menorMelhor ? vAnt < 0 : vAnt > 0, melhorMed = menorMelhor ? vMed < 0 : vMed > 0;
    const txtAnt = `${vAnt > 0 ? '+' : '−'}${num(Math.abs(vAnt) * 100, 1)}% vs ${mesAnt}`;
    const txtMed = `${vMed > 0 ? '+' : '−'}${num(Math.abs(vMed) * 100, 1)}% vs ${doAno}`;
    if (melhorAnt && melhorMed) positivos.push({ peso: Math.abs(vMed), texto: `${rot}: ${fmt(atual)} (${txtAnt}; ${txtMed}).` });
    else if (!melhorMed && Math.abs(vMed) >= 0.1) melhorias.push({ peso: Math.abs(vMed), texto: `${rot}: ${fmt(atual)}, ${txtMed}${melhorAnt ? '' : ` e ${txtAnt}`}.` });
  };
  tendencia('Hora extra (55%)', 'horas_extras', 'valor', (x) => reais(x));
  tendencia('Valor de cortes', 'cortes', 'valor', (x) => reais(x));
  tendencia('Pedidos cortados', 'cortes', 'pedidos', (x) => num(x));
  tendencia('Devolução', 'devolucao', 'valor', (x) => reais(x));
  tendencia('% devolução sobre faturamento', 'devolucao', 'pct_dev_fat', (x) => pct(x, 2));
  tendencia('Despesas de cartão', 'despesa', 'valor', (x) => reais(x));
  tendencia('Preço médio do combustível', 'abastecimento', 'preco_medio', (x) => `${reais(x, 2)}/L`);
  tendencia('Peso entregue pelos motoristas', 'motoristas', 'peso', (x) => `${num(x)} kg`, false);

  // Despesa e devolucao contra o mesmo mes do ano anterior
  const despLy = variacao(v('despesa', 'valor'), v('despesa', 'valor_ly'));
  const jaTemDespesa = positivos.some((p) => p.texto.startsWith('Despesas de cartão'));
  if (despLy !== null && despLy < 0 && !jaTemDespesa) positivos.push({ peso: Math.abs(despLy), texto: `Despesas ${num(Math.abs(despLy) * 100, 1)}% abaixo do mesmo mês de ${d.ano - 1} (${reais(v('despesa', 'valor'))} contra ${reais(v('despesa', 'valor_ly'))}).` });

  // Inventario: saldo do mes e do ano
  const invMes = (d.q('inventario', 'mes').find((x) => x.rotulo === `${d.ano}-${String(d.am % 100).padStart(2, '0')}`) || {}).valor ?? null;
  const sdAno = v('inventario', 'saldo'), sdLy = v('inventario', 'saldo_ly');
  if (invMes !== null) (invMes >= 0 ? positivos : melhorias).push({ peso: 0.5, texto: `Inventário do mês ${invMes >= 0 ? 'com rendimento' : 'com perda'} de ${reais(Math.abs(invMes))}; saldo no ano em ${reais(sdAno)}${sdLy !== null ? ` (${d.ano - 1}: ${reais(sdLy)} no mesmo período)` : ''}.` });

  // Cortes: dia fora da curva e produto que concentra
  const dias = d.q('cortes', 'dia'), totCorte = v('cortes', 'valor');
  const medDia = mediana(dias.map((x) => x.valor));
  const pico = dias.reduce((b, x) => (x.valor > (b?.valor ?? -1) ? x : b), null);
  if (pico && medDia && pico.valor >= 3 * medDia && totCorte) {
    melhorias.push({ peso: pico.valor / totCorte, texto: `Cortes: só o dia ${diaMes(pico.rotulo)} somou ${reais(pico.valor)} (${pct(pico.valor / totCorte, 0)} do período, ${num(pico.valor / medDia, 0)}× um dia típico). Vale apurar a causa.` });
  }
  const prod = d.q('cortes', 'produto')[0];
  if (prod && totCorte && prod.valor / totCorte >= 0.15) melhorias.push({ peso: prod.valor / totCorte, texto: `Cortes: ${titulo(prod.rotulo)} sozinho respondeu por ${pct(prod.valor / totCorte, 0)} do valor cortado (${reais(prod.valor)}).` });

  // Devolucao: parte que a logistica controla (motorista + carregamento)
  const resp = d.q('devolucao', 'responsavel'), totDev = resp.reduce((t, x) => t + (x.valor || 0), 0);
  const controlavel = resp.filter((x) => /MOTORISTA|CARREGAMENTO/i.test(x.rotulo)).reduce((t, x) => t + (x.valor || 0), 0);
  if (controlavel && totDev) {
    melhorias.push({ peso: controlavel / totDev, texto: `Devolução: ${reais(controlavel)} (${pct(controlavel / totDev, 0)} do valor) é de motorista ou carregamento, a parte que a logística controla.` });
    custos.push({ valor: controlavel / 2, titulo: 'Devolução controlável', texto: `Reduzir pela metade as devoluções de motorista e carregamento (${reais(controlavel)} no mês).` });
  }
  const mot = d.q('devolucao', 'motivo')[0];
  if (mot && totDev) melhorias.push({ peso: mot.valor / totDev * 0.8, texto: `Principal motivo de devolução: ${titulo(mot.rotulo)}, ${reais(mot.valor)} (${pct(mot.valor / totDev, 0)}).` });

  // Abastecimento: posto externo x interno e postos acima da media
  const ie = d.q('abastecimento', 'interno_externo');
  const ext = ie.find((x) => /EXTERNO/i.test(x.rotulo)), int = ie.find((x) => /INTERNO/i.test(x.rotulo));
  const pExt = ext && ext.valor2 ? ext.valor / ext.valor2 : null, pInt = int && int.valor2 ? int.valor / int.valor2 : null;
  if (pExt && pInt && pExt > pInt) {
    custos.push({ valor: (pExt - pInt) * ext.valor2 * 0.3, titulo: 'Abastecer mais no posto interno',
      texto: `Externo saiu a ${reais(pExt, 2)}/L contra ${reais(pInt, 2)}/L no interno (${num(ext.valor2)} L fora). Levar 30% desse volume para o interno.` });
  }
  // Postos externos caros: comparados com a media dos proprios externos (o interno nao serve de regua)
  const caros = pExt ? d.q('abastecimento', 'fornecedor').filter((x) => x.valor3 && x.valor2 >= 300 && x.valor3 > pExt + 0.3 && !/INTERNO/i.test(x.rotulo)) : [];
  if (caros.length) {
    const economia = caros.reduce((t, x) => t + (x.valor3 - pExt) * x.valor2, 0);
    custos.push({ valor: economia, titulo: 'Postos externos mais caros', texto: `${caros.length} posto(s) mais de R$ 0,30/L acima da média dos externos (${reais(pExt, 2)}/L): ${caros.slice(0, 3).map((x) => `${titulo(x.rotulo)} ${reais(x.valor3, 2)}`).join('; ')}. Negociar ou trocar de posto.` });
  }
  const minimo = v('abastecimento', 'preco_min');
  if (minimo !== null && minimo < 3) melhorias.push({ peso: 0.3, texto: `Abastecimento com preço de ${reais(minimo, 2)}/L no mês: quase certamente erro de lançamento, que distorce o preço médio.` });

  // Cortes: o que passou da mediana do ano
  const medCorte = mediana(hist('cortes', 'valor'));
  if (totCorte && medCorte && totCorte > medCorte) custos.push({ valor: totCorte - medCorte, titulo: 'Cortes acima do normal', texto: `Voltar o valor cortado à mediana do ano (${reais(medCorte)}).` });

  // Hora extra: setor que concentra e quanto passou da mediana do ano
  const heSetor = d.q('horas_extras', 'setor'), heTot = v('horas_extras', 'valor');
  if (heSetor[0] && heTot && heSetor[0].valor / heTot >= 0.35) melhorias.push({ peso: heSetor[0].valor / heTot * 0.8, texto: `Hora extra: ${titulo(heSetor[0].rotulo)} concentrou ${pct(heSetor[0].valor / heTot, 0)} do valor (${reais(heSetor[0].valor)}).` });
  const heMed = mediana(hist('horas_extras', 'valor'));
  if (heTot && heMed && heTot > heMed) custos.push({ valor: heTot - heMed, titulo: 'Hora extra acima do normal', texto: `Voltar a hora extra 55% à mediana do ano (${reais(heMed)}).` });

  // Despesa acima do ano anterior
  if (despLy !== null && despLy > 0) custos.push({ valor: v('despesa', 'valor') - v('despesa', 'valor_ly'), titulo: 'Despesa de cartão', texto: `Voltar ao gasto do mesmo mês de ${d.ano - 1} (${reais(v('despesa', 'valor_ly'))}).` });

  // MOOV e motoristas
  const oc = v('rastreamento', 'ocorrencias'), sv = v('rastreamento', 'sem_vinculo');
  if (oc && 1 - sv / oc < 0.8) melhorias.push({ peso: sv / oc, texto: `MOOV: só ${pct(1 - sv / oc, 0)} das ocorrências estão identificadas ou em viagem (meta ≥ 80%); ${num(sv)} sem vínculo. Sem o vínculo não dá para cobrar o motorista.` });
  const motQ = d.q('motoristas', 'motorista');
  const abaixo = motQ.filter((x) => x.valor3 !== null && x.valor3 < 0.7);
  if (abaixo.length) melhorias.push({ peso: abaixo.length / Math.max(motQ.length, 1), texto: `${abaixo.length} de ${motQ.length} motoristas ficaram abaixo de 70% do garantido de ${num(v('motoristas', 'garantido'))} kg.` });

  // Comparativo Oper x WinThor
  {
    const c = comparativoDevolucao(d);
    if (c.win.valor) {
      const dv = c.oper.valor / c.win.valor - 1;
      if (Math.abs(dv) >= 0.1 || c.winSoNoWin.length) melhorias.push({ peso: Math.min(Math.abs(dv), 1) * 0.6 + 0.1,
        texto: `Devolução Oper × WinThor no período: ${reais(c.oper.valor)} × ${reais(c.win.valor)} (${dv >= 0 ? '+' : '−'}${pct(Math.abs(dv), 0)}); ${c.winSoNoWin.length} carga(s) devolvidas no WinThor sem ocorrência no Oper e ${c.operSoNoOper.length} ocorrência(s) do Oper sem a carga no WinThor.` });
    }
  }
  // S.A.C.: SLA de atendimento (a partir de set/2026)
  if (d.am >= SLA_INICIO && d.sac.length) {
    for (const o of d.sac) o._sla = o._sla || etapasSla(o);
    const etapas = [['monitoramento', 'Monitoramento'], ['gestor', 'Tratativa do gestor'], ['ponta', 'Atendimento ponta a ponta']];
    for (const [k, nome] of etapas) {
      const r = resumoSla(d.sac, k);
      if (r.pctNoPrazo === null) continue;
      const txt = `SLA ${nome.toLowerCase()}: ${pct(r.pctNoPrazo, 0)} no prazo de ${SLA_PRAZO[k]} h úteis (${r.no} de ${r.no + r.fora}; mediana ${horasTxt(r.mediana)})${r.atrasadasAbertas ? `; ${r.atrasadasAbertas} ainda abertas com o prazo vencido` : ''}.`;
      (r.pctNoPrazo >= 0.9 ? positivos : melhorias).push({ peso: r.pctNoPrazo >= 0.9 ? 0.45 : 1 - r.pctNoPrazo, texto: txt });
    }
  }
  const conclu = d.sac.filter((o) => o.status_gestao === 'CONCLUIDO').length;
  if (d.sac.length) {
    const tx = conclu / d.sac.length;
    (tx >= 0.9 ? positivos : melhorias).push({ peso: 0.4, texto: `S.A.C.: ${conclu} de ${d.sac.length} ocorrências concluídas (${pct(tx, 0)}); ${d.sac.length - conclu} ainda aguardam o gestor.` });
  }

  // Metas: mediana dos meses do ano com 5% de melhora, nunca melhor que o melhor mes ja feito
  const meta = (rot, sec, k, fmt, menorMelhor = true, base = null) => {
    const vs = base || hist(sec, k);
    const med = mediana(vs);
    if (med === null) return;
    const melhor = menorMelhor ? Math.min(...vs.filter((x) => x !== null)) : Math.max(...vs.filter((x) => x !== null));
    let alvo = med * (menorMelhor ? 0.95 : 1.05);
    alvo = menorMelhor ? Math.max(alvo, melhor) : Math.min(alvo, melhor);
    const atual = base ? vs[vs.length - 1] : v(sec, k);
    const ok = atual !== null && (menorMelhor ? atual <= alvo : atual >= alvo);
    metas.push([rot, { text: fmt(atual), bold: true }, fmt(med), fmt(melhor), { text: `${menorMelhor ? '≤' : '≥'} ${fmt(alvo)}`, bold: true }, ok ? { text: 'Atingida', cor: COR.bom } : { text: 'Não atingida', cor: COR.ruim }]);
  };
  // So entram como "sugeridas" os indicadores que ainda nao tem meta oficial
  meta('Pedidos cortados', 'cortes', 'pedidos', (x) => num(x));
  meta('Preço médio combustível (R$/L)', 'abastecimento', 'preco_medio', (x) => reais(x, 2));
  meta('Peso entregue (kg)', 'motoristas', 'peso', (x) => num(x), false);
  // Metas oficiais (realizado x meta) vem antes, marcadas "(oficial)"
  const oficiais = metasOficiais(d);
  metas.unshift(...oficiais.map((o) => [`${o.area} · ${o.indicador} (oficial)`, { text: o.real, bold: true }, '—', '—', { text: o.meta, bold: true },
    o.ok ? { text: 'Atingida', cor: COR.bom } : { text: 'Não atingida', cor: COR.ruim }]));
  const foraMeta = oficiais.filter((o) => o.ok === false), naMeta = oficiais.filter((o) => o.ok);
  if (oficiais.length) (foraMeta.length ? melhorias : positivos).push({ peso: 0.95,
    texto: `Metas oficiais: ${naMeta.length} de ${oficiais.length} atingidas${foraMeta.length ? `. Fora da meta: ${foraMeta.slice(0, 4).map((o) => `${o.area} ${o.indicador.toLowerCase()} (${o.real}; meta ${o.meta})`).join('; ')}${foraMeta.length > 4 ? '…' : ''}` : ''}.` });

  const ordena = (l) => l.sort((a, b) => b.peso - a.peso).slice(0, 6).map((x) => x.texto);
  return { positivos: ordena(positivos), melhorias: ordena(melhorias), custos: custos.filter((c) => c.valor > 1).sort((a, b) => b.valor - a.valor), metas };
}

// Metas oficiais da operacao (passadas pelo Tiago em 29/10/2026). Cada item:
// { area, indicador, real, meta, ok } ja com texto formatado.
// Corte: ate 0,1% do faturado e no maximo R$ 30 mil no periodo; faturamento: R$ 30 mi/mes (Tiago, 29/10/2026)
const META_DEV = 0.002, META_CORTE = 0.001, META_CORTE_RS = 30000, META_FAT = 30000000;
// Despesa de cartao: valor fixo por mes (Tiago, 04/11/2026)
const META_DESPESA = 75000;
// S.A.C.: Taxa de Completude e % Responsabilidade do monitoramento (Tiago, 04/11/2026)
const META_COMPLETUDE = 0.9, META_RESPONSABILIDADE = 0.95;
// Metas do CD por setor, sobre o faturamento do setor de 26 a 25 (Tiago, 04/11/2026)
const META_DEV_CARREG = { ideal: 0.0001, limite: 0.0005 }, META_CORTE_MESA = { ideal: 0.00025, limite: 0.001 };
const faixaMeta = (p, m) => (p === null ? null : p <= m.ideal ? { nome: 'Ideal', cor: CH.bom } : p <= m.limite ? { nome: 'Parcial', cor: CH.ambar } : { nome: 'Fora da meta', cor: CH.ruim });
function metasSetorCD(d) {
  const v = (k) => d.v('metas_setor', k);
  if (v('fat_frio') === null) return [];
  return [['Frio', 'frio'], ['Seco', 'seco']].map(([setor, k]) => {
    const fat = v(`fat_${k}`), dev = v(`dev_${k}`), corte = v(`corte_${k}`);
    return { setor, k, fat, dev, corte, pDev: fat ? dev / fat : null, pCorte: fat ? corte / fat : null };
  });
}
// HE: carregamento 1o turno 40 h, 2o turno 200 h; portaria 60 h; patio e manutencao 6 h; demais 1 h (Tiago, 29/10/2026)
// Banco de horas do RH (js/bancoHoras.js): window.BancoHoras no app, require no gerador.
function moduloBancoHoras() {
  if (typeof self !== 'undefined' && self.BancoHoras) return self.BancoHoras;
  try { return typeof require === 'function' ? require('./bancoHoras.js') : null; } catch (e) { return null; }
}
function metaHoraExtra(setor) {
  const s = String(setor).toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, ''), carreg = /CARREG/.test(s);
  if (carreg) return /1\s*TURNO/.test(s) ? 40 : /2\s*TURNO/.test(s) ? 200 : 1;
  return /PORTARIA/.test(s) ? 60 : /PATIO|MANUTENC/.test(s) ? 6 : 1;
}
// Devolucao x faturamento por setor do supervisor (SETOR I do Power BI): seco e frio (TO + PA + MA)
function devolucaoPorSetor(d) {
  const g = {};
  for (const x of d.q('devolucao', 'setor_fat')) {
    if (x.rotulo === '(Em branco)') continue;
    const k = /SECO/i.test(x.rotulo) ? 'Seco' : 'Frio';
    (g[k] ||= { fat: 0, dev: 0 }); g[k].fat += x.valor || 0; g[k].dev += x.valor2 || 0;
  }
  return ['Seco', 'Frio'].filter((k) => g[k] && g[k].fat).map((k) => ({ setor: k, ...g[k], pct: g[k].dev / g[k].fat }));
}
function metasOficiais(d) {
  const v = (sec, k, mes) => d.v(sec, k, mes);
  const out = [];
  const add = (area, indicador, real, meta, ok) => out.push({ area, indicador, real, meta, ok });
  for (const x of d.q('horas_extras', 'setor')) {
    const lim = metaHoraExtra(x.rotulo);
    add('Hora extra', titulo(x.rotulo), `${hhmm(x.valor2)} h`, `≤ ${lim} h`, (x.valor2 || 0) <= lim);
  }
  const pg = v('devolucao', 'pct_dev_fat');
  if (pg !== null) add('Devolução Geral', '% do faturamento', pct(pg, 2), '≤ 0,20%', pg <= META_DEV);
  const cd = metasSetorCD(d);
  for (const x of devolucaoPorSetor(d)) add('Devolução por Setor', `${x.setor}, % do faturamento`, pct(x.pct, 2), '≤ 0,20%', x.pct <= META_DEV);
  for (const x of cd) if (x.pDev !== null) add('Devolução por Setor', `Carregamento ${x.setor}, % do faturamento do setor`, `${pct(x.pDev, 3)} · ${faixaMeta(x.pDev, META_DEV_CARREG).nome}`, '≤ 0,050%', x.pDev <= META_DEV_CARREG.limite);
  const corte = v('cortes', 'valor'), fat = v('devolucao', 'faturamento_fech');
  if (corte !== null && fat) add('Corte Geral', 'Valor cortado ÷ faturado', pct(corte / fat, 3), '≤ 0,10%', corte / fat <= META_CORTE);
  if (corte !== null) add('Corte Geral', 'Valor cortado no período', reais(corte), `≤ ${reais(META_CORTE_RS)}`, corte <= META_CORTE_RS);
  for (const x of cd) if (x.pCorte !== null) add('Corte por Setor', `Mesa ${x.setor}, % do faturamento do setor`, `${pct(x.pCorte, 3)} · ${faixaMeta(x.pCorte, META_CORTE_MESA).nome}`, '≤ 0,100%', x.pCorte <= META_CORTE_MESA.limite);
  const fm = v('devolucao', 'faturamento');
  if (fm !== null) add('Faturamento', 'Faturado no mês', reais(fm), `≥ ${reais(META_FAT)}`, fm >= META_FAT);
  const dp = v('despesa', 'valor');
  if (dp !== null) add('Despesa de cartão', 'Gasto no mês', reais(dp), `≤ ${reais(META_DESPESA)}`, dp <= META_DESPESA);
  const ocioso = (d.q('rastreamento', 'motivo').find((x) => /OCIOSO/i.test(x.rotulo)) || {}).valor;
  if (ocioso !== undefined && ocioso !== null) add('MOOV', 'Ocorrências de motor ocioso', num(ocioso), '≤ 500', ocioso <= 500);
  const oc = v('rastreamento', 'ocorrencias'), sv = v('rastreamento', 'sem_vinculo');
  if (oc) add('MOOV', 'Identificadas ou em viagem', pct(1 - sv / oc, 1), '≥ 80%', 1 - sv / oc >= 0.8);
  if (d.sac.length) {
    const pc = d.sac.filter((o) => o.completa).length / d.sac.length, pr = d.sac.filter(temResponsavel).length / d.sac.length;
    add('S.A.C.', 'Taxa de Completude', pct(pc, 0), '≥ 90%', pc >= META_COMPLETUDE);
    add('S.A.C.', '% Responsabilidade (monitoramento)', pct(pr, 0), '≥ 95%', pr >= META_RESPONSABILIDADE);
  }
  const sd = v('inventario', 'saldo');
  if (sd !== null) add('Inventário', 'Saldo acumulado no ano', reais(sd), '≥ R$ 0', sd >= 0);
  return out;
}

// SLA de atendimento das devolucoes (pedido do Tiago, 29/10/2026), a partir de
// setembro/2026 (antes nao ha trilha completa). Tres etapas, em HORAS UTEIS:
// seg a sex, sem feriados nacionais (sabado e domingo nao contam). Feriados de
// Palmas entram quando houver o cadastro.
//   monitoramento: abertura no SAC -> 1a analise da causa raiz   (prazo 24 h)
//   gestor:        analise -> acao do gestor (data_acao_gestor)  (prazo 48 h)
//   ponta a ponta: abertura -> devolucao concluida               (prazo 72 h = 24 + 48)
// Concluida dentro do prazo = no prazo; concluida depois, ou ainda aberta com o
// prazo vencido = fora; ainda aberta dentro do prazo = em andamento (fora da conta).
const SLA_INICIO = 202609;
const SLA_PRAZO = { monitoramento: 24, gestor: 48, ponta: 72 };
const FERIADOS = new Set([
  '2025-01-01', '2025-04-18', '2025-04-21', '2025-05-01', '2025-09-07', '2025-10-12', '2025-11-02', '2025-11-15', '2025-11-20', '2025-12-25',
  '2026-01-01', '2026-04-03', '2026-04-21', '2026-05-01', '2026-09-07', '2026-10-12', '2026-11-02', '2026-11-15', '2026-11-20', '2026-12-25',
  '2027-01-01', '2027-03-26', '2027-04-21', '2027-05-01', '2027-09-07', '2027-10-12', '2027-11-02', '2027-11-15', '2027-11-20', '2027-12-25',
]);
// Os carimbos do banco ja estao no horario de Brasilia e sem fuso: le "como estao"
const msLocal = (t) => {
  const x = String(t || '').match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  return x ? Date.UTC(+x[1], +x[2] - 1, +x[3], +x[4], +x[5], +(x[6] || 0)) : null;
};
const agoraLocal = () => Date.now() - 3 * 36e5;
function horasUteis(ini, fim) {
  if (ini === null || fim === null || fim <= ini) return 0;
  let h = 0;
  for (let dia = Math.floor(ini / 864e5) * 864e5; dia < fim; dia += 864e5) {
    const dt = new Date(dia), sem = dt.getUTCDay();
    if (sem === 0 || sem === 6 || FERIADOS.has(dt.toISOString().slice(0, 10))) continue;
    h += (Math.min(fim, dia + 864e5) - Math.max(ini, dia)) / 36e5;
  }
  return h;
}
// Uma devolucao -> horas de cada etapa (null = etapa ainda nao comecou)
function etapasSla(o, agora = agoraLocal()) {
  const ab = msLocal(o.criado_em), an = msLocal(o.analise_em), ge = o.status_gestao === 'CONCLUIDO' ? msLocal(o.data_acao_gestor) : null;
  const etapa = (ini, fim, prazo) => {
    if (ini === null) return null;
    const h = horasUteis(ini, fim === null ? agora : fim);
    return { h, feito: fim !== null, situacao: fim !== null ? (h <= prazo ? 'no_prazo' : 'fora') : (h > prazo ? 'fora' : 'andamento') };
  };
  return {
    monitoramento: etapa(ab, an, SLA_PRAZO.monitoramento),
    gestor: etapa(an, ge, SLA_PRAZO.gestor),
    ponta: etapa(ab, ge, SLA_PRAZO.ponta),
  };
}
function resumoSla(lista, etapa) {
  const xs = lista.map((o) => o._sla && o._sla[etapa]).filter(Boolean);
  const feitos = xs.filter((x) => x.feito).map((x) => x.h).sort((p, q) => p - q);
  const no = xs.filter((x) => x.situacao === 'no_prazo').length, fora = xs.filter((x) => x.situacao === 'fora').length;
  return {
    total: xs.length, no, fora, andamento: xs.length - no - fora, atrasadasAbertas: xs.filter((x) => !x.feito && x.situacao === 'fora').length,
    pctNoPrazo: no + fora ? no / (no + fora) : null, mediana: mediana(feitos), media: feitos.length ? feitos.reduce((t, h) => t + h, 0) / feitos.length : null,
  };
}
// Horas uteis decimais -> "4h12" / "2d 3h" (dia util = 24 h uteis)
const horasTxt = (h) => (h === null || h === undefined ? '—' : h < 24 ? `${Math.floor(h)}h${String(Math.round((h % 1) * 60)).padStart(2, '0')}` : `${num(Math.floor(h / 24))}d ${Math.round(h % 24)}h`);

// Comparativo da devolucao lancada no Jr-Oper (S.A.C.) com a do WinThor (Power BI),
// no mesmo periodo de 26 a 25. Cruzamento por numero de carga: o Oper as vezes
// grava duas cargas juntas ("44079/44080"), entao separa os numeros; a forma curta
// "44625/26/27" vira 44625, 44626 e 44627 (completa com o inicio da anterior).
// Causa raiz "sobra" nao gera nota de devolucao no WinThor: fica fora do comparativo.
const cargasDe = (txt) => {
  const out = [];
  for (const n of String(txt || '').match(/\d+/g) || []) {
    const ant = out[out.length - 1];
    if (n.length >= 4) out.push(n);
    else if (ant && n.length < ant.length) out.push(ant.slice(0, ant.length - n.length) + n);
  }
  return out;
};
const ehSobra = (o) => /SOBRA/i.test(String(o.motivo_real_causa_raiz || ''));
// % Responsabilidade do monitoramento: mesma regra do cartao do Dashboard Executivo
const temResponsavel = (o) => { const t = String(o.tipo_erro || '').toUpperCase().trim(); return !!t && !['RESP. NÃO IDENTIFICADO', 'NÃO CLASSIFICADO', 'OUTRO'].includes(t); };
// Tipo de erro do Oper -> "RESP DEV" do WinThor
const RESP_DO_TIPO = { 'ERRO COMERCIAL': 'COMERCIAL', 'ERRO INDÚSTRIA': 'FORNECEDOR', 'ERRO MOTORISTA': 'MOTORISTA', 'ERRO CARREGAMENTO': 'CARREGAMENTO', 'ERRO CLIENTE': 'CLIENTE' };
function comparativoDevolucao(d) {
  const oper = d.sac.filter((o) => !ehSobra(o));
  const win = d.q('devolucao', 'carga_fech'), winAmplo = new Set(d.q('devolucao', 'carga_amplo').map((x) => x.rotulo));
  // na busca reversa a sobra conta: as vezes ela tem nota no WinThor e nao e "nota sem ocorrencia"
  const operAmplo = new Set(d.cargasOperAmplo.flatMap((o) => cargasDe(o.carga_numero)));
  const achadaNoWin = (o) => cargasDe(o.carga_numero).some((c) => winAmplo.has(c));
  const operSoNoOper = oper.filter((o) => !achadaNoWin(o));
  const winSoNoWin = win.filter((x) => !operAmplo.has(x.rotulo));
  const somaV = (l, k) => l.reduce((t, x) => t + Number(x[k] || 0), 0);
  // por responsavel: Oper (tipo de erro convertido) x WinThor (RESP DEV)
  const resp = {};
  for (const o of oper) { const k = RESP_DO_TIPO[o.tipo_erro] || 'NÃO IDENTIFICADO'; (resp[k] ||= { oq: 0, ov: 0, wq: 0, wv: 0 }); resp[k].oq++; resp[k].ov += Number(o.valor_reclamado || 0); }
  for (const x of d.q('devolucao', 'resp_fech')) { const k = x.rotulo === '(Em branco)' ? 'NÃO IDENTIFICADO' : x.rotulo; (resp[k] ||= { oq: 0, ov: 0, wq: 0, wv: 0 }); resp[k].wq += x.valor2 || 0; resp[k].wv += x.valor || 0; }
  return {
    oper: { qtd: oper.length, valor: somaV(oper, 'valor_reclamado'), cargas: new Set(oper.flatMap((o) => cargasDe(o.carga_numero))).size },
    win: { qtd: d.v('devolucao', 'qtd_fech'), valor: d.v('devolucao', 'valor_fech'), cargas: d.v('devolucao', 'cargas_fech') },
    operSoNoOper, winSoNoWin, cruzadas: oper.length - operSoNoOper.length, sobras: d.sac.length - oper.length,
    resp: Object.entries(resp).sort((p, q) => (q[1].wv + q[1].ov) - (p[1].wv + p[1].ov)),
  };
}

// ---------------------------------------------------------------- pagina HTML
const CH = {
  azul: '#2E78D2', laranja: '#EA6A35', verde: '#1BB07B', ambar: '#EFA200', rosa: '#E87FA8', roxo: '#4C3AA8',
  marinho: '#0B3B73', texto: '#1B2A3A', suave: '#5B6B7B', grade: '#E3E8EE', bom: '#1B8A4C', ruim: '#C0392B', neutro: '#8A6D00',
};
const PALETA_H = [CH.azul, CH.laranja, CH.verde, CH.ambar, CH.rosa, CH.roxo, '#1AA3B8', '#7F8C8D'];

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const corta = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

// ---------------------------------------------------------------- graficos SVG
// W = largura do cartao em px (g1 ~1180, g2 ~580, g3 ~340, g3 largo ~430): o
// desenho sai na escala 1:1 e o texto fica do mesmo tamanho na pagina toda.
// Todos recebem itens { rotulo, valor, texto? } — "texto" e o rotulo de dados
// (quando nao vem, usa fmt(valor)). Nenhum grafico sai sem rotulo.

// grupo: torna as barras clicaveis (filtro da secao); item.filtro e o valor do filtro.
function barrasH(itens, { fmt, cor = CH.azul, cores = null, larguraRot = 190, vazio = 'Sem dados no período', W = 580, grupo = '', folga = 150 } = {}) {
  if (!itens.length) return `<p class="vazio">${vazio}</p>`;
  const hb = 20, gap = 8, top = 6;
  const H = top + itens.length * (hb + gap);
  const max = Math.max(...itens.map((i) => Math.abs(i.valor || 0)), 1);
  const util = Math.max(W - larguraRot - folga, 40);
  const linhas = itens.map((i, k) => {
    const y = top + k * (hb + gap);
    const w = Math.max((Math.abs(i.valor || 0) / max) * util, 2);
    const c = i.cor || (cores ? cores[k % cores.length] : cor);
    const clic = grupo && i.filtro !== false ? ` class="clic" data-grupo="${grupo}" data-valor="${esc(i.filtro ?? i.rotulo)}"${i.pai ? ` data-pai="${esc(i.pai)}"` : ''}` : '';
    return `<g${clic}><title>${esc(i.rotulo)}: ${esc(i.texto ?? fmt(i.valor))}</title>
      <text x="${larguraRot - 8}" y="${y + hb / 2 + 4}" class="cat" text-anchor="end">${esc(corta(i.rotulo, 30))}</text>
      <rect x="${larguraRot}" y="${y}" width="${w}" height="${hb}" rx="3" fill="${c}"/>
      <text x="${larguraRot + w + 6}" y="${y + hb / 2 + 4}" class="val">${esc(i.texto ?? fmt(i.valor))}</text></g>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" class="graf" role="img">${linhas}</svg>`;
}

// Colunas (uma ou mais series), com valores negativos e rotulo em cada barra.
function colunas(cats, series, { fmt, altura = 280, girar = null, W = 580 } = {}) {
  if (!cats.length) return '<p class="vazio">Sem dados no período</p>';
  const todos = series.flatMap((s) => s.valores.map((v) => v || 0));
  const max = Math.max(0, ...todos), min = Math.min(0, ...todos);
  // com negativos, o rotulo vai abaixo da barra: abre espaco antes do nome do mes
  const topo = 34, base = min < 0 ? 96 : 46, esq = 8, dir = 8;
  const faixa = max - min || 1;
  const altUtil = altura - topo - base;
  const y = (v) => topo + ((max - v) / faixa) * altUtil;
  const larg = (W - esq - dir) / cats.length;
  const nS = series.length;
  const bw = Math.min((larg * 0.78) / nS, 46);
  const rot = girar ?? (larg / nS < 46);
  const fonteVal = cats.length * nS > 24 ? 8 : 9.5;
  let svg = `<line x1="${esq}" x2="${W - dir}" y1="${y(0)}" y2="${y(0)}" stroke="#B8C4D0" stroke-width="1"/>`;
  cats.forEach((c, i) => {
    const x0 = esq + i * larg + (larg - bw * nS) / 2;
    series.forEach((s, k) => {
      const v = s.valores[i] || 0, x = x0 + k * bw;
      const y1 = Math.min(y(v), y(0)), h = Math.max(Math.abs(y(v) - y(0)), 1);
      const txt = s.textos ? s.textos[i] : fmt(v);
      svg += `<g><title>${esc(c)} · ${esc(s.nome || '')}: ${esc(txt)}</title><rect x="${x + 1}" y="${y1}" width="${bw - 2}" height="${h}" rx="2" fill="${s.cor}"/>`;
      if (rot) {
        const yy = v >= 0 ? y1 - 4 : y1 + h + 4;
        svg += `<text class="val" font-size="${fonteVal}" transform="translate(${x + bw / 2 + 3},${yy}) rotate(-90)" text-anchor="${v >= 0 ? 'start' : 'end'}">${esc(txt)}</text>`;
      } else {
        svg += `<text class="val" font-size="${fonteVal}" x="${x + bw / 2}" y="${v >= 0 ? y1 - 5 : y1 + h + 12}" text-anchor="middle">${esc(txt)}</text>`;
      }
      svg += '</g>';
    });
    const xc = esq + i * larg + larg / 2;
    svg += larg < 34
      ? `<text class="cat" font-size="9" transform="translate(${xc + 3},${altura - base + 8}) rotate(-90)" text-anchor="end">${esc(c)}</text>`
      : `<text class="cat" x="${xc}" y="${altura - base + (min < 0 ? 84 : 18)}" text-anchor="middle">${esc(c)}</text>`;
  });
  const leg = nS > 1 ? `<div class="leg">${series.map((s) => `<span><i style="background:${s.cor}"></i>${esc(s.nome)}</span>`).join('')}</div>` : '';
  // Rotulos girados precisam de folga acima da maior barra
  return `${leg}<svg viewBox="0 ${rot ? -40 : 0} ${W} ${altura + (rot ? 40 : 0) + (larg < 34 ? 10 : 0)}" class="graf" role="img">${svg}</svg>`;
}

function rosca(itens, { fmt, grupo = '' } = {}) {
  const lista = itens.filter((i) => (i.valor || 0) > 0);
  if (!lista.length) return '<p class="vazio">Sem dados no período</p>';
  const tot = lista.reduce((t, i) => t + i.valor, 0);
  const R = 92, r = 54, cx = 110, cy = 110;
  let ang = -Math.PI / 2, fatias = '', rotulos = '';
  lista.forEach((i, k) => {
    const frac = i.valor / tot, a2 = ang + frac * 2 * Math.PI, grande = frac > 0.5 ? 1 : 0;
    const p = (rad, ra) => `${cx + ra * Math.cos(rad)},${cy + ra * Math.sin(rad)}`;
    const cor = i.cor || PALETA_H[k % PALETA_H.length];
    const clic = grupo ? ` class="clic" data-grupo="${grupo}" data-valor="${esc(i.filtro ?? i.rotulo)}"${i.pai ? ` data-pai="${esc(i.pai)}"` : ''}` : '';
    fatias += frac >= 0.999
      ? `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${cor}" stroke-width="${R - r}"/>`
      : `<path${clic} d="M${p(ang, R)} A${R},${R} 0 ${grande} 1 ${p(a2, R)} L${p(a2, r)} A${r},${r} 0 ${grande} 0 ${p(ang, r)} Z" fill="${cor}"><title>${esc(i.rotulo)}: ${esc(fmt(i.valor))}</title></path>`;
    if (frac >= 0.04) {
      const meio = (ang + a2) / 2, rm = (R + r) / 2;
      rotulos += `<text x="${cx + rm * Math.cos(meio)}" y="${cy + rm * Math.sin(meio) + 4}" text-anchor="middle" class="fatia">${Math.round(frac * 100)}%</text>`;
    }
    ang = a2;
  });
  const leg = lista.map((i, k) => `<li${grupo ? ` class="clic" data-grupo="${grupo}" data-valor="${esc(i.filtro ?? i.rotulo)}"${i.pai ? ` data-pai="${esc(i.pai)}"` : ''}` : ''}><i style="background:${i.cor || PALETA_H[k % PALETA_H.length]}"></i><span class="n">${esc(i.rotulo)}</span><b>${esc(fmt(i.valor))}</b><em>${(i.valor / tot * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%</em></li>`).join('');
  return `<div class="rosca"><svg viewBox="0 0 220 220" role="img">${fatias}${rotulos}</svg><ul>${leg}</ul></div>`;
}

// Linhas: a primeira serie leva rotulo em todos os pontos; as outras so no
// maior e no menor valor (com tres linhas de 30 dias, rotular tudo vira borrao).
function linhas(cats, series, { fmt, altura = 260, W = 580 } = {}) {
  if (!cats.length) return '<p class="vazio">Sem dados no período</p>';
  const topo = 24, base = 44, esq = 14, dir = 14;
  const todos = series.flatMap((s) => s.valores.filter((v) => v !== null && v !== undefined));
  const max = Math.max(...todos), min = Math.min(0, ...todos);
  const y = (v) => topo + ((max - v) / ((max - min) || 1)) * (altura - topo - base);
  const x = (i) => esq + (cats.length === 1 ? (W - esq - dir) / 2 : (i / (cats.length - 1)) * (W - esq - dir));
  let svg = `<line x1="${esq}" x2="${W - dir}" y1="${y(min)}" y2="${y(min)}" stroke="#B8C4D0"/>`;
  series.forEach((s, k) => {
    const pts = s.valores.map((v, i) => (v === null || v === undefined ? null : [x(i), y(v), v]));
    svg += `<polyline fill="none" stroke="${s.cor}" stroke-width="2.2" points="${pts.filter(Boolean).map((p) => `${p[0]},${p[1]}`).join(' ')}"/>`;
    const vs = s.valores.filter((v) => v !== null && v !== undefined);
    const mx = Math.max(...vs), mn = Math.min(...vs);
    pts.forEach((p, i) => {
      if (!p) return;
      svg += `<circle cx="${p[0]}" cy="${p[1]}" r="2.8" fill="${s.cor}"><title>${esc(cats[i])} · ${esc(s.nome || '')}: ${esc(fmt(p[2]))}</title></circle>`;
      const rotula = k === 0 || p[2] === mx || p[2] === mn;
      if (rotula) svg += `<text class="val" font-size="${cats.length > 20 ? 8 : 9.5}" x="${p[0]}" y="${p[1] + (k === 2 || (k === 1 && p[2] === mn) ? 13 : -7)}" text-anchor="middle" fill="${k ? s.cor : CH.texto}">${esc(fmt(p[2]))}</text>`;
    });
  });
  cats.forEach((c, i) => {
    svg += cats.length > 16
      ? `<text class="cat" font-size="9" transform="translate(${x(i) + 3},${altura - base + 8}) rotate(-90)" text-anchor="end">${esc(c)}</text>`
      : `<text class="cat" x="${x(i)}" y="${altura - base + 18}" text-anchor="middle">${esc(c)}</text>`;
  });
  const leg = series.length > 1 ? `<div class="leg">${series.map((s) => `<span><i style="background:${s.cor}"></i>${esc(s.nome)}</span>`).join('')}</div>` : '';
  return `${leg}<svg viewBox="0 0 ${W} ${altura + (cats.length > 16 ? 10 : 0)}" class="graf" role="img">${svg}</svg>`;
}

// ---------------------------------------------------------------- blocos
const card = (titulo, corpo, classe = '') => `<div class="card ${classe}"><h3>${esc(titulo)}</h3>${corpo}</div>`;

function kpi(valor, rotulo, comp, corValor) {
  const cls = comp ? (comp.bom === true ? 'bom' : comp.bom === false ? 'ruim' : 'neutro') : '';
  return `<div class="kpi"><div class="v"${corValor ? ` style="color:${corValor}"` : ''}>${esc(valor)}</div><div class="r">${esc(rotulo)}</div>${comp && comp.texto ? `<div class="c ${cls}">${esc(comp.texto)}</div>` : ''}</div>`;
}

// Filtro da secao: blocos alternativos (um por valor; '' = todos) que o clique troca.
function variantes(grupo, lista) {
  return lista.map((x) => `<div class="variante" data-grupo="${grupo}" data-valor="${esc(x.valor)}"${x.valor ? ' hidden' : ''}>${x.html}</div>`).join('');
}
const chip = (grupo, dica) => `<p class="dica">${esc(dica)}</p><div class="chip" data-chip="${grupo}" hidden></div>`;
const metaTxt = (ok, txt) => ({ texto: `${ok ? '✓' : '✗'} meta ${txt}`, bom: ok });

function secao(id, titulo, sub, corpo) {
  return `<section class="secao" id="${id}"><header><h2>${esc(titulo)}</h2><p>${esc(sub)}</p></header>${corpo}</section>`;
}

// ---------------------------------------------------------------- pagina
function gerarHtml(d, a, opcoes = {}) {
  const ano = d.ano, m = d.am % 100;
  const fech = `${dataBr(iso(ano, m - 1, 26))} a ${dataBr(iso(ano, m, 25))}`;
  const mesCheio = `${dataBr(iso(ano, m, 1))} a ${dataBr(iso(ano, m + 1, 0))}`;
  const v = (sec, k, mes) => d.v(sec, k, mes);
  const R0 = (x) => reais(x), N0 = (x) => num(x);
  const it = (lista, campo = 'valor', rot = (x) => x.rotulo) => lista.map((x) => ({ rotulo: rot(x), valor: x[campo] }));
  const logo = opcoes.logo || '';
  const indice = [];
  const partes = [];
  const add = (id, nome, html) => { indice.push([id, nome]); partes.push(html); };

  // Painel
  const painelItens = [
    ['Hora extra 55%', 'horas_extras', 'valor', R0, true], ['Corte (R$)', 'cortes', 'valor', R0, true], ['Pedidos cortados', 'cortes', 'pedidos', N0, true],
    ['Devolução (R$)', 'devolucao', 'valor', R0, true], ['% devolução / faturamento', 'devolucao', 'pct_dev_fat', (x) => pct(x, 2), true],
    ['Despesas de cartão', 'despesa', 'valor', R0, true], ['Abastecimento (R$)', 'abastecimento', 'valor', R0, true],
    ['Preço médio / L', 'abastecimento', 'preco_medio', (x) => reais(x, 2), true], ['Peso entregue (kg)', 'motoristas', 'peso', N0, false],
    ['Ocorrências MOOV', 'rastreamento', 'ocorrencias', N0, true],
  ];
  // Mesmo mes do ano anterior: a foto de AAAA-1 quando existe; senao a medida LY do Power BI
  const doAnoAnterior = (sec, k) => { const x = v(sec, k, d.am - 100); return x !== null && x !== undefined ? x : v(sec, `${k}_ly`); };
  const painel = painelItens.map(([rot, sec, k, fmt, menor]) => {
    const at = v(sec, k);
    const cs = [comparar(at, v(sec, k, d.ant), abrev(d.ant).toLowerCase(), menor), comparar(at, media(d.serie(sec, k)), `média ${ano}`, menor),
      comparar(at, doAnoAnterior(sec, k), abrev(d.am - 100).toLowerCase(), menor)];
    const cls = (c) => (c.bom === true ? 'bom' : c.bom === false ? 'ruim' : 'neutro');
    return `<div class="kpi"><div class="v">${esc(fmt(at))}</div><div class="r">${esc(rot)}</div>
      ${cs.filter(Boolean).map((c) => `<div class="c ${cls(c)}">${esc(c.texto)}</div>`).join('')}</div>`;
  }).join('');
  add('painel', 'Painel', secao('painel', 'Painel do mês', `${nomeMes(d.am)} comparado ao mês anterior, à média de ${ano} e ao mesmo mês de ${ano - 1}`, `<div class="kpis k5">${painel}</div>`));

  // Resumo
  const lista = (l) => (l.length ? `<ul class="lista">${l.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : '<p class="vazio">Nada a destacar no mês.</p>');
  const totCusto = a.custos.reduce((t, c) => t + c.valor, 0);
  const oficiais = metasOficiais(d);
  const tabOficiais = `<table class="tab"><thead><tr><th>Área</th><th>Indicador</th><th class="n">Realizado</th><th class="n">Meta</th><th>Situação</th></tr></thead><tbody>${
    oficiais.map((o) => `<tr><td>${esc(o.area)}</td><td>${esc(o.indicador)}</td><td class="n"><b>${esc(o.real)}</b></td><td class="n">${esc(o.meta)}</td><td class="${o.ok ? 'bom' : 'ruim'}"><b>${o.ok ? '✓ Atingida' : '✗ Não atingida'}</b></td></tr>`).join('')}</tbody></table>`;
  const metas = `<table class="tab"><thead><tr><th>Indicador</th><th class="n">${abrev(d.am)}</th><th class="n">Mediana ${ano}</th><th class="n">Melhor mês</th><th class="n">Meta sugerida</th><th>Situação</th></tr></thead><tbody>${
    a.metas.filter((r) => !/\(oficial\)$/.test(r[0])).map((r) => `<tr><td>${esc(r[0])}</td><td class="n"><b>${esc(r[1].text ?? r[1])}</b></td><td class="n">${esc(r[2])}</td><td class="n">${esc(r[3])}</td><td class="n"><b>${esc(r[4].text ?? r[4])}</b></td><td class="${/Atingida/.test(r[5].text) ? 'bom' : 'ruim'}">${esc(r[5].text)}</td></tr>`).join('')}</tbody></table>`;
  add('resumo', 'Resumo', secao('resumo', 'Resumo executivo', 'Leitura automática dos números · regras fixas, cada frase cita a referência',
    `<div class="grade g2">${card('Pontos positivos', lista(a.positivos), 'pos')}${card('Pontos de melhoria', lista(a.melhorias), 'neg')}</div>
     <div class="grade g2">${card(`Oportunidades de redução de custo · ${reais(totCusto)}/mês`, barrasH(a.custos.map((c) => ({ rotulo: c.titulo, valor: c.valor })), { fmt: R0, cor: CH.verde, larguraRot: 210 })
       + `<ul class="lista peq">${a.custos.map((c) => `<li><b>${esc(c.titulo)}:</b> ${esc(c.texto)}</li>`).join('')}</ul>`)}${card('Metas sugeridas (indicadores sem meta oficial)', metas + '<p class="nota">Mediana do ano com 5% de melhora, nunca além do melhor mês já feito.</p>')}</div>
     <div class="grade g1">${card(`Metas da operação · ${oficiais.filter((o) => o.ok).length} de ${oficiais.length} atingidas`, tabOficiais)}</div>`));

  // Hora extra
  {
    const setor = d.q('horas_extras', 'setor'), meses = d.q('horas_extras', 'mes').slice().sort((x, y) => x.ordem - y.ordem);
    const todas = d.q('horas_extras', 'funcionario'), tot = v('horas_extras', 'valor');
    const v100 = v('horas_extras', 'valor_100');
    const doSetor = (st) => todas.filter((x) => !st || x.rotulo.split(' | ')[0] === st);
    const kpisHE = (st) => {
      if (!st) {
        return `<div class="kpis">${kpi(hhmm(v('horas_extras', 'horas')), 'Horas extras', comparar(v('horas_extras', 'horas'), v('horas_extras', 'horas', d.ant), 'mês anterior'))}
          ${kpi(reais(tot, 2), 'Valor', comparar(tot, v('horas_extras', 'valor', d.ant), 'mês anterior'))}
          ${kpi(reais(v('horas_extras', 'valor_ly'), 2), `Mesmo mês de ${ano - 1}`, comparar(tot, v('horas_extras', 'valor_ly'), String(ano - 1)))}
          ${kpi(num(v('horas_extras', 'funcionarios')), 'Funcionários com HE', v100 ? { texto: `+ HE 100%: ${reais(v100, 2)}`, bom: false } : null)}</div>`;
      }
      const ps = doSetor(st), sx = setor.find((x) => x.rotulo === st) || {}, lim = metaHoraExtra(st);
      return `<div class="kpis">${kpi(`${hhmm(sx.valor2)} h`, 'Horas extras do setor', metaTxt((sx.valor2 || 0) <= lim, `≤ ${lim} h`))}
        ${kpi(reais(sx.valor, 2), 'Valor do setor', { texto: `${pct(tot ? sx.valor / tot : null, 1)} do total da empresa`, bom: null })}
        ${kpi(num(ps.length), 'Funcionários com HE')}${kpi(ps[0] ? titulo(ps[0].rotulo.split(' | ')[1]) : '—', 'Maior hora extra', ps[0] ? { texto: `${hhmm(ps[0].valor2)} h · ${reais(ps[0].valor, 2)}`, bom: null } : null)}</div>`;
    };
    const topHE = (st) => card(`Funcionários com mais hora extra (top 15)${st ? ` · ${titulo(st)}` : ''}`, barrasH(doSetor(st).slice(0, 15).map((x) => { const [sto, nome] = x.rotulo.split(' | '); return { rotulo: `${titulo(nome || sto)}`, valor: x.valor, texto: `${reais(x.valor, 2)} · ${hhmm(x.valor2)} h · ${pct(tot ? x.valor / tot : null, 1)}` }; }), { fmt: R0, cor: CH.ambar, larguraRot: 260, W: 1180 }));
    const valores = ['', ...setor.map((x) => x.rotulo)];
    const bloco55 = `${chip('he', 'Clique num setor (rosca ou barras) para filtrar os cartões e a lista de funcionários.')}
      ${variantes('he', valores.map((st) => ({ valor: st, html: kpisHE(st) })))}
      <div class="grade g3">${card('Valor por setor', rosca(setor.map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, filtro: x.rotulo })), { fmt: (x) => reais(x), grupo: 'he' }))}
        ${card('Horas por setor x meta', barrasH(setor.map((x) => { const lim = metaHoraExtra(x.rotulo), ok = (x.valor2 || 0) <= lim; return { rotulo: titulo(x.rotulo).replace('Carregamento ', 'Carreg. '), valor: x.valor2, filtro: x.rotulo, cor: ok ? CH.bom : CH.ruim, texto: `${hhmm(x.valor2)} h · meta ${lim} h` }; }), { fmt: N0, larguraRot: 120, W: 340, grupo: 'he' }))}
        ${card('Valor HE por mês (R$)', colunas(meses.map((x) => `${MES_ABREV[Number(x.rotulo.slice(5)) - 1]}/${x.rotulo.slice(2, 4)}`), [{ nome: 'Valor', cor: CH.ambar, valores: meses.map((x) => x.valor) }], { fmt: N0, W: 340 }))}</div>
      ${variantes('he', valores.map((st) => ({ valor: st, html: `<div class="grade g1">${topHE(st)}</div>` })))}`;
    // Abas por tipo (secao he_tipos): 100% e 55% + 100%. Meta por setor so na 55%; DSR fica a parte.
    const ti = (k, mes) => v('he_tipos', k, mes);
    const temTipos = d.q('he_tipos', 'setor_dsr').length > 0;
    const somaRot = (...listas) => { const m = {}; for (const l of listas) for (const x of l) { (m[x.rotulo] ||= { rotulo: x.rotulo, valor: 0, valor2: 0 }); m[x.rotulo].valor += x.valor || 0; m[x.rotulo].valor2 += x.valor2 || 0; } return Object.values(m).sort((p, q) => q.valor - p.valor); };
    const blocoTipo = ({ g, nome, setores, pessoas, total, kpisGerais }) => {
      const doSt = (st) => pessoas.filter((x) => !st || x.rotulo.split(' | ')[0] === st);
      const kpisT = (st) => {
        if (!st) return kpisGerais;
        const ps = doSt(st), sx = setores.find((x) => x.rotulo === st) || {};
        return `<div class="kpis">${kpi(`${hhmm(sx.valor2)} h`, `Horas do setor · ${nome}`)}${kpi(reais(sx.valor, 2), 'Valor do setor', { texto: `${pct(total ? sx.valor / total : null, 1)} do total`, bom: null })}
        ${kpi(num(ps.length), 'Funcionários')}${kpi(ps[0] ? titulo(ps[0].rotulo.split(' | ')[1]) : '—', 'Maior valor', ps[0] ? { texto: `${hhmm(ps[0].valor2)} h · ${reais(ps[0].valor, 2)}`, bom: null } : null)}</div>`;
      };
      const top = (st) => `<div class="grade g1">${card(`Funcionários com mais hora extra (top 15) · ${nome}${st ? ` · ${titulo(st)}` : ''}`, barrasH(doSt(st).slice(0, 15).map((x) => { const [sto, nm] = x.rotulo.split(' | '); return { rotulo: titulo(nm || sto), valor: x.valor, texto: `${reais(x.valor, 2)} · ${hhmm(x.valor2)} h · ${pct(total ? x.valor / total : null, 1)}` }; }), { fmt: R0, cor: CH.ambar, larguraRot: 260, W: 1180 }))}</div>`;
      const vals = ['', ...setores.map((x) => x.rotulo)];
      return `${chip(g, 'Clique num setor (rosca ou barras) para filtrar os cartões e a lista de funcionários.')}
      ${variantes(g, vals.map((st) => ({ valor: st, html: kpisT(st) })))}
      <div class="grade g2">${card(`Valor por setor · ${nome}`, rosca(setores.map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, filtro: x.rotulo })), { fmt: (x) => reais(x), grupo: g }))}
        ${card(`Horas por setor · ${nome}`, barrasH(setores.map((x) => ({ rotulo: titulo(x.rotulo).replace('Carregamento ', 'Carreg. '), valor: x.valor2, filtro: x.rotulo, texto: `${hhmm(x.valor2)} h · ${reais(x.valor)}` })), { fmt: N0, cor: CH.azul, larguraRot: 170, grupo: g }))}</div>
      ${variantes(g, vals.map((st) => ({ valor: st, html: top(st) })))}`;
    };
    const mesRot = (r) => `${MES_ABREV[Number(r.slice(5)) - 1]}/${r.slice(2, 4)}`;
    const m100 = d.q('he_tipos', 'mes_100').slice().sort((x, y) => x.ordem - y.ordem);
    const s100 = d.q('he_tipos', 'setor_100'), p100 = d.q('he_tipos', 'funcionario_100');
    const t100 = ti('valor_100'), h100 = ti('horas_100'), dsr = ti('valor_dsr'), tJunto = (tot || 0) + (t100 || 0), hJunto = (v('horas_extras', 'horas') || 0) + (h100 || 0);
    const inv = d.q('he_inventario', 'funcionario'), temInv = inv.length > 0;
    const vInv = inv.reduce((t, x) => t + (x.valor || 0), 0), hInv = inv.reduce((t, x) => t + (x.valor2 || 0), 0), dInv = inv.reduce((t, x) => t + (x.valor3 || 0), 0);
    const porSetorInv = () => { const m = {}; for (const x of inv) { const st = x.rotulo.split(' | ')[0]; (m[st] ||= { rotulo: st, valor: 0, valor2: 0 }); m[st].valor += x.valor || 0; m[st].valor2 += x.valor2 || 0; } return Object.values(m).sort((p, q) => q.valor - p.valor); };
    const invSetores = porSetorInv();
    const menos = (l, tira) => l.map((x) => { const y = tira.find((z) => z.rotulo === x.rotulo); return y ? { ...x, valor: (x.valor || 0) - (y.valor || 0), valor2: (x.valor2 || 0) - (y.valor2 || 0) } : x; }).filter((x) => x.valor > 0.005).sort((p, q) => q.valor - p.valor);
    const semSetores = menos(s100, invSetores), semPessoas = menos(p100, inv);
    // todos os meses da HE 55% no eixo: mes sem HE 100% aparece com zero
    const ms = [...new Set([...meses, ...m100].map((x) => x.rotulo))].sort();
    const de = (l, r) => (l.find((x) => x.rotulo === r) || {}).valor || 0;
    const bloco100 = () => `${blocoTipo({ g: 'he100', nome: 'HE 100%', setores: s100, pessoas: p100, total: t100,
      kpisGerais: `<div class="kpis">${kpi(`${hhmm(h100)} h`, 'Horas HE 100%', comparar(h100, v('horas_extras', 'horas_100', d.ant), 'mês anterior'))}
        ${kpi(reais(t100, 2), 'Valor HE 100%', comparar(t100, v('horas_extras', 'valor_100', d.ant), 'mês anterior'))}
        ${kpi(reais(ti('valor_100_ly'), 2), `Mesmo mês de ${ano - 1}`, (ti('valor_100_ly') || 0) >= 100 ? comparar(t100, ti('valor_100_ly'), String(ano - 1)) : { texto: 'base muito pequena para comparar', bom: null })}
        ${kpi(num(ti('funcionarios_100')), 'Funcionários com HE 100%', vInv ? { texto: `inclui inventário: ${reais(vInv, 2)}`, bom: null } : null)}</div>` })}
      <div class="grade g1">${card('Valor HE 100% por mês (R$)', colunas(ms.map(mesRot), [{ nome: 'HE 100%', cor: CH.laranja, valores: ms.map((r) => de(m100, r)) }], { fmt: N0, altura: 240, W: 1180 }))}</div>
      <p class="nota">As metas por setor valem só para a HE 55%.</p>`;
    const blocoJunto = () => `${blocoTipo({ g: 'heju', nome: '55% + 100%', setores: somaRot(setor, s100), pessoas: somaRot(todas, p100), total: tJunto,
      kpisGerais: `<div class="kpis k5">${kpi(`${hhmm(hJunto)} h`, 'Horas 55% + 100%')}${kpi(reais(tJunto, 2), 'Valor 55% + 100%', { texto: `${num(ti('funcionarios_junto'))} funcionários`, bom: null })}
        ${kpi(reais(tot, 2), 'HE 55%', { texto: `${pct(tJunto ? (tot || 0) / tJunto : null, 0)} do valor · ${hhmm(v('horas_extras', 'horas'))} h`, bom: null })}
        ${kpi(reais(t100, 2), 'HE 100%', { texto: `${pct(tJunto ? (t100 || 0) / tJunto : null, 0)} do valor · ${hhmm(h100)} h`, bom: null })}
        ${kpi(reais(tJunto + (dsr || 0), 2), 'Total com DSR', { texto: `DSR à parte: ${reais(dsr, 2)}`, bom: null })}</div>` })}
      <div class="grade g1">${card('Valor por mês: 55% × 100% (R$)', colunas(ms.map(mesRot), [{ nome: 'HE 55%', cor: CH.ambar, valores: ms.map((r) => de(meses, r)) }, { nome: 'HE 100%', cor: CH.laranja, valores: ms.map((r) => de(m100, r)) }], { fmt: N0, altura: 260, W: 1180 }))}</div>
      <p class="nota">As metas por setor valem só para a HE 55%. O DSR é reflexo em valor, sem horas: fica fora da soma e aparece só no cartão Total com DSR.</p>`;
    // Inventario: excecao de out/2026. Lancado a mao em he_inventario (planilha do Tiago), ja esta
    // dentro da HE 100% do Power BI: valor = HE 100%, valor2 = horas, valor3 = DSR.
    const blocoSem = () => `${blocoTipo({ g: 'hesem', nome: 'HE 100% sem inventário', setores: semSetores, pessoas: semPessoas, total: t100 - vInv,
      kpisGerais: `<div class="kpis">${kpi(`${hhmm(h100 - hInv)} h`, 'Horas HE 100% sem inventário')}${kpi(reais(t100 - vInv, 2), 'Valor sem inventário', { texto: `${pct(t100 ? (t100 - vInv) / t100 : null, 0)} da HE 100%`, bom: null })}
        ${kpi(reais(t100, 2), 'HE 100% com inventário', { texto: `inventário: ${reais(vInv, 2)}`, bom: null })}${kpi(num(semPessoas.length), 'Funcionários')}</div>` })}
      <p class="nota">HE 100% do mês menos a hora extra do inventário. As metas por setor valem só para a HE 55%.</p>`;
    const blocoInv = () => `${blocoTipo({ g: 'heinv', nome: 'Inventário', setores: invSetores, pessoas: inv, total: vInv,
      kpisGerais: `<div class="kpis k5">${kpi(`${hhmm(hInv)} h`, 'Horas do inventário')}${kpi(reais(vInv, 2), 'HE 100% do inventário', { texto: `${pct(t100 ? vInv / t100 : null, 0)} da HE 100%`, bom: null })}
        ${kpi(reais(dInv, 2), 'DSR do inventário')}${kpi(reais(vInv + dInv, 2), 'Total com DSR')}${kpi(num(inv.length), 'Funcionários')}</div>` })}
      <p class="nota">Inventário de outubro, lançado em uma única data. Valores da planilha de horas extras do carregamento; estão dentro da HE 100% do mês.</p>`;
    const abas = `<div class="abas" data-abas="hetipo"><button type="button" class="aba on" data-valor="">HE 55%</button><button type="button" class="aba" data-valor="100">HE 100%</button>${temInv ? '<button type="button" class="aba" data-valor="sem">100% sem inventário</button><button type="button" class="aba" data-valor="inv">Inventário</button>' : ''}<button type="button" class="aba" data-valor="junto">55% + 100%</button></div>`;
    // 7.3.0: acompanhamento do RH (banco de horas). So horas. Setor = saldos positivos
    // do banco + 55% (depois da 10a hora) + 100%; quem esta devendo nao abate. A meta
    // em horas compara Banco + com 55% (o banco positivo e pago como 55%).
    const blocoRH = (() => {
      const rh = d.bh;
      if (!rh) return '';
      const hm = (x) => { const m = Math.round(Math.abs(x || 0) * 60); return `${x < 0 && m ? '-' : ''}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
      const env = rh.envio, quando = `${env.dia_ref.split('-').reverse().join('/')}`;
      const T = rh.total, metaTot = rh.setores.reduce((t, s) => t + (s.meta || 0), 0);
      const linhas = rh.setores.map((s) => `<tr><td>${esc(s.rotulo)}</td><td class="n">${hm(s.bancoPos)}</td><td class="n">${hm(s.he55)}</td><td class="n"><b>${hm(s.previa55)}</b></td><td class="n">${s.meta == null ? '—' : `${s.meta} h`}</td>
        <td class="${s.dentroMeta ? 'bom' : 'ruim'}"><b>${s.dentroMeta == null ? '—' : s.dentroMeta ? '✓ Dentro' : '✗ Acima'}</b></td><td class="n">${hm(s.he100)}</td><td class="n"><b>${hm(s.total)}</b></td><td class="n">${hm(s.devendo)}</td></tr>`).join('');
      const tab = `<table class="tab"><thead><tr><th>Setor</th><th class="n">Banco +</th><th class="n">HE 55% (após 10ª)</th><th class="n">Banco + 55%</th><th class="n">Meta</th><th>Situação</th><th class="n">HE 100%</th><th class="n">Total</th><th class="n">Devendo</th></tr></thead>
        <tbody>${linhas}<tr><td><b>Total da operação</b></td><td class="n"><b>${hm(T.bancoPos)}</b></td><td class="n"><b>${hm(T.he55)}</b></td><td class="n"><b>${hm(T.previa55)}</b></td><td class="n"><b>${metaTot} h</b></td><td></td><td class="n"><b>${hm(T.he100)}</b></td><td class="n"><b>${hm(T.total)}</b></td><td class="n">${hm(T.devendo)}</td></tr></tbody></table>`;
      return `<div class="grade g1">${card(`Acompanhamento do RH · banco de horas até ${quando}`, `${tab}<p class="nota">Prévia do RH, só em horas (envio de ${quando}). Banco + soma só quem tem saldo positivo; quem está devendo aparece à parte e não abate o setor. A meta vale para Banco + e HE 55%; a 100% fica fora. O fechamento pago continua sendo o do Power BI.</p>`)}</div>`;
    })();
    add('he', 'Hora extra', secao('he', 'Gestão de hora extra', temTipos ? `Visão ${fech}` : `Visão ${fech} · Hora Extra 55%`, (temTipos
      ? `${abas}${variantes('hetipo', [{ valor: '', html: bloco55 }, { valor: '100', html: bloco100() }, ...(temInv ? [{ valor: 'sem', html: blocoSem() }, { valor: 'inv', html: blocoInv() }] : []), { valor: 'junto', html: blocoJunto() }])}`
      : bloco55) + blocoRH));
  }

  // Movimentacao CD
  {
    const op = d.pontos.filter((p) => !/SUPERVISOR|ASSISTENTE/i.test(p.cargo || ''));
    const soma = (l, k) => l.reduce((t, p) => t + Number(p[k] || 0), 0);
    const kgTot = soma(op, 'kg_total');
    const porSetor = ['FRIO', 'SECO'].map((s) => ({ s, l: op.filter((p) => (p.setor || '').toUpperCase() === s) }));
    const topKg = op.filter((p) => p.kg_total).sort((x, y) => y.kg_total - x.kg_total).slice(0, 15);
    const topPt = op.filter((p) => p.pontuacao).sort((x, y) => y.pontuacao - x.pontuacao).slice(0, 15);
    const doSetorM = (st) => (st ? op.filter((p) => (p.setor || '').toUpperCase() === st) : op);
    // Quem menos: kg nao se compara entre cargos (empilhadeira move 10x o movimentador), entao
    // cada um e medido contra a mediana do proprio cargo e setor. Quem nao tem kg vem primeiro.
    const cargoTxt = (p) => titulo(p.cargo || 'Sem cargo').replace(/ De Mercadoria| de Mercadoria/, '');
    const grupoKg = (p) => `${(p.setor || '').toUpperCase()}|${p.cargo}`;
    const medKg = {};
    for (const p of op) if (p.kg_total) (medKg[grupoKg(p)] ||= []).push(Number(p.kg_total));
    const relKg = (p) => { const m = mediana(medKg[grupoKg(p)] || []); return p.kg_total && m ? p.kg_total / m : 0; };
    const corRel = (r) => (r < 0.5 ? CH.ruim : r < 0.8 ? CH.ambar : CH.azul);
    const blocoMov = (st) => {
      const l = doSetorM(st), kg = soma(l, 'kg_total');
      const tk = l.filter((p) => p.kg_total).sort((x, y) => y.kg_total - x.kg_total).slice(0, 15);
      const tp = l.filter((p) => p.pontuacao).sort((x, y) => y.pontuacao - x.pontuacao).slice(0, 15);
      const bk = l.slice().sort((x, y) => relKg(x) - relKg(y)).slice(0, 15);
      const bp = l.filter((p) => p.pontuacao).sort((x, y) => x.pontuacao - y.pontuacao).slice(0, 15);
      const medP = mediana(l.filter((p) => p.pontuacao).map((p) => Number(p.pontuacao)));
      return {
        kpis: `<div class="kpis">${kpi(num(l.length), st ? `Colaboradores · ${st}` : 'Colaboradores')}${kpi(`${num(kg)} kg`, 'Total movimentado', st ? { texto: `${pct(kgTot ? kg / kgTot : null, 1)} do total`, bom: null } : null)}${kpi(num(soma(l, 'qtd_os')), 'Ordens de serviço')}${kpi(num(soma(l, 'qtd_apanhos')), 'Apanhos')}</div>`,
        listas: `<div class="grade g2">${card(`Quem mais movimentou (kg, top 15)${st ? ` · ${st}` : ''}`, barrasH(tk.map((p) => ({ rotulo: titulo(p.nome), valor: p.kg_total, texto: `${num(p.kg_total)} kg · ${pct(kg ? p.kg_total / kg : null, 1)}` })), { fmt: N0, larguraRot: 200 }))}
          ${card(`Maiores pontuações (top 15)${st ? ` · ${st}` : ''}`, barrasH(tp.map((p) => ({ rotulo: titulo(p.nome), valor: p.pontuacao, texto: num(p.pontuacao, 1) })), { fmt: N0, cor: CH.roxo, larguraRot: 200 }))}</div>
        <h3 class="sub">Onde atuar</h3>
        <div class="grade g1">${card(`Quem menos movimentou (15 menores)${st ? ` · ${st}` : ''}`, barrasH(bk.map((p) => { const r = relKg(p); return { rotulo: titulo(p.nome), valor: r * 100, cor: corRel(r), texto: `${p.kg_total ? `${num(p.kg_total)} kg · ${pct(r, 0)} da mediana do cargo` : 'sem kg no período'} · ${cargoTxt(p)} ${titulo(p.setor || '')}` }; }), { fmt: N0, larguraRot: 260, W: 1180, folga: 420 }))}</div>
        <div class="grade g1">${card(`Quem menos pontuou (15 menores)${st ? ` · ${st}` : ''}`, barrasH(bp.map((p) => { const r = medP ? p.pontuacao / medP : 1; return { rotulo: titulo(p.nome), valor: p.pontuacao, cor: corRel(r), texto: `${num(p.pontuacao, 1)} · ${pct(r, 0)} da mediana · ${cargoTxt(p)} ${titulo(p.setor || '')}` }; }), { fmt: N0, larguraRot: 260, W: 1180, folga: 420 }))}</div>
        <p class="nota">O kg é comparado com a mediana do mesmo cargo e setor, porque empilhadeira, conferente e movimentador movem volumes muito diferentes; a pontuação é comparada com a mediana geral. Vermelho abaixo de 50% da mediana, amarelo abaixo de 80%. Quem não moveu kg e não está ativo no cadastro de colaboradores fica fora. Antes de agir, confira férias, atestado, afastamento e admissão no mês: esta lista não enxerga isso.</p>`,
      };
    };
    const vals = ['', 'FRIO', 'SECO'];
    add('mov', 'Movimentação', secao('mov', 'Movimentação CD — produtividade', `${fech} · ${op.length} colaboradores operacionais`,
      `${chip('mov', 'Clique em FRIO ou SECO para filtrar os cartões e as listas.')}
      ${variantes('mov', vals.map((st) => ({ valor: st, html: blocoMov(st).kpis })))}
      <div class="grade g3">${card('Kg por setor', rosca(porSetor.map((x) => ({ rotulo: x.s, valor: soma(x.l, 'kg_total') })), { fmt: (x) => `${num(x)} kg`, grupo: 'mov' }))}
        ${card('Ordens de serviço por setor', barrasH(porSetor.map((x) => ({ rotulo: x.s, valor: soma(x.l, 'qtd_os') })), { fmt: N0, larguraRot: 60, W: 340, grupo: 'mov' }))}
        ${card('Apanhos por setor', barrasH(porSetor.map((x) => ({ rotulo: x.s, valor: soma(x.l, 'qtd_apanhos') })), { fmt: N0, larguraRot: 60, cor: CH.verde, W: 340, grupo: 'mov' }))}</div>
      ${variantes('mov', vals.map((st) => ({ valor: st, html: blocoMov(st).listas })))}`));
  }

  // Cortes
  {
    const prod = d.q('cortes', 'produto'), dia = d.q('cortes', 'dia'), tot = v('cortes', 'valor');
    const serie = d.serie('cortes', 'valor');
    add('cortes', 'Cortes', secao('cortes', 'Gestão de cortes', fech,
      `<div class="kpis k5">${kpi(reais(tot), 'Corte (R$)', comparar(tot, v('cortes', 'valor', d.ant), 'mês anterior'))}${kpi(`${num(v('cortes', 'kg'))} kg`, 'Corte (kg)', comparar(v('cortes', 'kg'), v('cortes', 'kg', d.ant), 'mês anterior'))}
        ${kpi(num(v('cortes', 'pedidos')), 'Pedidos cortados', comparar(v('cortes', 'pedidos'), v('cortes', 'pedidos', d.ant), 'mês anterior'))}${kpi(reais(media(serie)), `Média mensal ${ano}`)}
        ${(() => { const fat = v('devolucao', 'faturamento_fech'), p = fat && tot !== null ? tot / fat : null; return kpi(pct(p, 3), '% do faturado no período', p === null ? null : metaTxt(p <= META_CORTE, '≤ 0,10%')); })()}</div>
      <div class="grade g2">${card('Cortes por produto (R$, top 15)', barrasH(prod.map((x) => ({ rotulo: x.rotulo, valor: x.valor, texto: `${reais(x.valor)} · ${pct(tot ? x.valor / tot : null, 1)}` })), { fmt: R0, larguraRot: 230 }))}
        ${card('Valor de corte por dia (R$)', colunas(dia.map((x) => diaMes(x.rotulo)), [{ nome: 'Valor', cor: CH.laranja, valores: dia.map((x) => x.valor) }], { fmt: N0 }))}</div>
      ${(() => { const l = metasSetorCD(d); if (!l.length) return ''; const sem = v('metas_setor', 'corte_sem_setor'), com = v('metas_setor', 'corte_comercial'), comP = d.q('metas_setor', 'corte_comercial'); return `<div class="grade g1">${card('Corte da mesa ÷ faturamento do setor x meta de 0,100%', barrasH(l.map((x) => { const f = faixaMeta(x.pCorte, META_CORTE_MESA); return { rotulo: x.setor, valor: (x.pCorte || 0) * 100, cor: f && f.cor, texto: `${pct(x.pCorte, 3)} · ${f ? f.nome : '—'} · ${reais(x.corte)} de ${reais(x.fat)}` }; }), { fmt: N0, larguraRot: 70, W: 1180 }) + `<p class="nota">Ideal até 0,025%; parcial até 0,100%; acima, fora da meta. Só o motivo Falta de mercadoria na expedição (embalagem não permitida e peso variável não entram). Seco: cortes feitos por Itajaci ou Marcos Adriano; Frio: os demais. Margarinas e maioneses ficam com o Comercial (pedido do RCA na filial errada) e não entram na meta do CD.${sem ? ` Sem setor identificado: ${reais(sem)}.` : ''}</p>`)}</div>
      ${com ? `<div class="grade g1">${card(`Corte do Comercial: pedido do RCA na filial errada · ${reais(com)}`, barrasH(comP.map((x) => ({ rotulo: x.rotulo, valor: x.valor, texto: `${reais(x.valor)} · ${pct(com ? x.valor / com : null, 1)}` })), { fmt: R0, larguraRot: 260, W: 1180 }) + `<p class="nota">Margarinas (26739 a 26742) e maioneses (26743, 26744, 27387 e 27436). Fora da meta do CD por setor; continuam no total de corte do mês.</p>`)}</div>` : ''}`; })()}
      <div class="grade g1">${card(`Valor de corte por mês em ${ano} (R$)`, colunas(serie.map((x) => MES_ABREV[(x.mes % 100) - 1]), [{ nome: 'Valor', cor: CH.laranja, valores: serie.map((x) => x.valor) }], { fmt: N0, altura: 230, W: 1180 }))}</div>`));
  }

  // Inventario
  {
    const ms = d.q('inventario', 'mes'), atual = ms.filter((x) => x.rotulo.startsWith(String(ano))), ant = ms.filter((x) => x.rotulo.startsWith(String(ano - 1)));
    const rot = atual.map((x) => MES_ABREV[Number(x.rotulo.slice(5)) - 1]);
    const sd = v('inventario', 'saldo'), ly = v('inventario', 'saldo_ly');
    const corS = (x) => (x === null ? null : x >= 0 ? CH.bom : CH.ruim);
    add('inv', 'Inventário', secao('inv', 'Gestão de inventários', `Acumulado de 01/01/${ano} a ${dataBr(iso(ano, m + 1, 0))}`,
      `<div class="kpis k5">${kpi(reais(sd), 'Saldo no ano', sd === null ? null : metaTxt(sd >= 0, '≥ R$ 0'), corS(sd))}${kpi(reais(ly), `Saldo ${ano - 1}`, null, corS(ly))}${kpi(reais(sd !== null && ly !== null ? sd - ly : null), 'Diferença para o ano anterior', null, corS(sd !== null && ly !== null ? sd - ly : null))}
        ${kpi(reais(v('inventario', 'perda')), 'Perda', null, CH.ruim)}${kpi(reais(v('inventario', 'rendimento')), 'Rendimento', null, CH.bom)}</div>
      <div class="grade g2">${card('Perda e rendimento por mês (R$)', colunas(rot, [{ nome: 'Perda', cor: CH.laranja, valores: atual.map((x) => x.valor2 || 0) }, { nome: 'Rendimento', cor: CH.azul, valores: atual.map((x) => x.valor3 || 0) }], { fmt: N0 }))}
        ${card('Saldo comparativo por mês (R$)', colunas(rot, [{ nome: String(ano - 1), cor: CH.marinho, valores: atual.map((x) => (ant.find((y) => y.rotulo.slice(5) === x.rotulo.slice(5)) || {}).valor || 0) }, { nome: String(ano), cor: CH.ambar, valores: atual.map((x) => x.valor || 0) }], { fmt: N0 }))}</div>`));
  }

  // Devolucao
  {
    const s = (k) => v('devolucao', k), ly = 'ano anterior';
    const resp = d.q('devolucao', 'responsavel'), totR = resp.reduce((t, x) => t + (x.valor || 0), 0);
    add('dev', 'Devolução', secao('dev', 'Acompanhamento de devolução', `${mesCheio} · Power BI (WinThor)`,
      `<div class="kpis k5">${kpi(reais(s('valor')), 'Devolução (R$)', comparar(s('valor'), s('valor_ly'), ly))}${kpi(`${num(s('kg'))} kg`, 'Devolução (kg)', comparar(s('kg'), s('kg_ly'), ly))}
        ${kpi(num(s('qtd')), 'Qtd devoluções', comparar(s('qtd'), s('qtd_ly'), ly))}${kpi(reais(s('ticket'), 2), 'Ticket médio', comparar(s('ticket'), s('ticket_ly'), ly))}
        ${kpi(pct(s('pct_dev_fat'), 2), '% dev / faturamento', s('pct_dev_fat') === null ? null : metaTxt(s('pct_dev_fat') <= META_DEV, `≤ 0,20% · faturado ${reais(s('faturamento'))}`))}</div>
      <div class="grade g2">${card('Por setor', rosca(it(d.q('devolucao', 'setor')), { fmt: R0 }))}
        ${card('Devolução ÷ faturamento x meta de 0,20%', barrasH([{ setor: 'Geral', pct: s('pct_dev_fat'), dev: s('valor'), fat: s('faturamento') }, ...devolucaoPorSetor(d)].filter((x) => x.pct !== null).map((x) => ({ rotulo: x.setor, valor: x.pct * 100, cor: x.pct <= META_DEV ? CH.bom : CH.ruim, texto: `${pct(x.pct, 2)} · ${reais(x.dev)} de ${reais(x.fat)}` })), { fmt: N0, larguraRot: 70 }) + '<p class="nota">Seco e frio pelo setor do supervisor no Power BI (frio = TO + PA + MA). Verde dentro da meta; vermelho fora.</p>')}</div>
      <div class="grade g2">${card('Responsável (R$)', barrasH(resp.map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, texto: `${reais(x.valor)} · ${pct(totR ? x.valor / totR : null, 0)}` })), { fmt: R0, larguraRot: 150 }))}
        ${card('Pareto por motivo (R$, top 12)', barrasH(d.q('devolucao', 'motivo').slice(0, 12).map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, texto: `${reais(x.valor)} · ${pct(totR ? x.valor / totR : null, 0)}` })), { fmt: R0, cor: CH.ambar, larguraRot: 240 }))}
        </div>
      ${(() => { const l = metasSetorCD(d); if (!l.length) return ''; const mot = d.q('metas_setor', 'dev_motivo'), totM = mot.reduce((t, x) => t + (x.valor || 0), 0); return `<div class="grade g2">${card(`Devolução de carregamento ÷ faturamento do setor x meta de 0,050% · ${fech}`, barrasH(l.map((x) => { const f = faixaMeta(x.pDev, META_DEV_CARREG); return { rotulo: x.setor, valor: (x.pDev || 0) * 100, cor: f && f.cor, texto: `${pct(x.pDev, 3)} · ${f ? f.nome : '—'} · ${reais(x.dev)}` }; }), { fmt: N0, larguraRot: 70 }) + '<p class="nota">Ideal até 0,010%; parcial até 0,050%; acima, fora da meta. Motivos: mercadoria não carregada, data próxima da validade, peso errado e inversão na expedição.</p>')}
        ${card(`Devolução de carregamento por motivo (R$) · ${fech}`, barrasH(mot.map((x) => { const [st, mo] = x.rotulo.split(' | '); return { rotulo: `${titulo(st)} · ${titulo(mo)}`, valor: x.valor, texto: `${reais(x.valor)} · ${pct(totM ? x.valor / totM : null, 0)}` }; }), { fmt: R0, cor: CH.ambar, larguraRot: 240, vazio: 'Nenhuma devolução de carregamento no período' }))}</div>`; })()}
      <div class="grade g1">${card('Devolução por dia (R$)', colunas(d.q('devolucao', 'dia').map((x) => diaMes(x.rotulo)), [{ nome: 'Valor', cor: CH.ambar, valores: d.q('devolucao', 'dia').map((x) => x.valor) }], { fmt: N0, W: 1180, altura: 240 }))}</div>`));
  }

  // Despesa
  {
    const s = (k) => v('despesa', k), us = d.q('despesa', 'usuario'), tot = s('valor');
    const deps = d.q('despesa', 'departamento'), diasMes = d.q('despesa', 'dia');
    // Filtro por clique: departamento <-> usuario (quadros "DEP | NOME", "DEP | dia", "NOME | dia")
    const par = (q) => d.q('despesa', q).map((x) => { const [a1, a2] = x.rotulo.split(' | '); return { a: a1, b: a2, valor: x.valor, qtd: x.valor2 }; });
    const ud = par('usuario_dep'), depDia = par('dep_dia'), usuDia = par('usuario_dia');
    const interativo = ud.length > 0;
    const depDe = {}; for (const x of ud) depDe[x.b] = x.a;
    const doDep = (dp) => ud.filter((x) => x.a === dp);
    const totDep = (dp) => doDep(dp).reduce((t, x) => t + (x.valor || 0), 0);
    const barraU = (x, base) => ({ rotulo: titulo(x.nome), valor: x.valor, filtro: x.nome, pai: depDe[x.nome], texto: `${reais(x.valor)} · ${pct(base ? x.valor / base : null, 1)}` });
    const grp = interativo ? 'desp' : '';
    const listaU = (dp) => (dp
      ? card(`Usuários (top 15) · ${titulo(dp)}`, barrasH(doDep(dp).slice(0, 15).map((x) => barraU({ nome: x.b, valor: x.valor }, totDep(dp))), { fmt: R0, cor: CH.ambar, larguraRot: 210, grupo: grp }))
      : card('Usuários (top 15)', barrasH(us.map((x) => barraU({ nome: x.rotulo, valor: x.valor }, tot)), { fmt: R0, cor: CH.ambar, larguraRot: 210, grupo: grp })));
    const porDia = (lista, chave, titulo2) => { const m = {}; for (const x of lista) if (x.a === chave) m[x.b] = x.valor; return card(`Gasto por dia (R$)${titulo2 ? ` · ${titulo2}` : ''}`, colunas(diasMes.map((x) => diaMes(x.rotulo)), [{ nome: 'Valor', cor: CH.ambar, valores: diasMes.map((x) => m[x.rotulo] || 0) }], { fmt: N0, altura: 240, W: 1180 })); };
    const kpisGeral = `<div class="kpis k5">${kpi(reais(tot, 2), 'Valor total', comparar(tot, s('valor_ly'), 'ano anterior'))}
        ${tot !== null ? kpi(reais(META_DESPESA, 2), 'Meta do mês', metaTxt(tot <= META_DESPESA, tot <= META_DESPESA ? 'atingida' : `faltam ${reais(tot - META_DESPESA)}`)) : ''}${kpi(num(s('qtd')), 'Transações', comparar(s('qtd'), s('qtd_ly'), 'ano anterior'))}
        ${kpi(reais(s('ticket'), 2), 'Média por transação', comparar(s('ticket'), s('ticket_ly'), 'ano anterior'))}${kpi(reais(s('por_dia'), 2), 'Gasto por dia', comparar(s('por_dia'), s('por_dia_ly'), 'ano anterior'))}</div>`;
    const kpisDep = (dp) => {
      const l = doDep(dp), vl = totDep(dp), q = l.reduce((t, x) => t + (x.qtd || 0), 0);
      return `<div class="kpis k5">${kpi(reais(vl, 2), `Valor · ${titulo(dp)}`, { texto: `${pct(tot ? vl / tot : null, 1)} do total`, bom: null })}${kpi(num(q), 'Transações')}
        ${kpi(reais(q ? vl / q : null, 2), 'Média por transação', { texto: `geral ${reais(s('ticket'), 2)}`, bom: null })}${kpi(num(l.length), 'Usuários com gasto')}
        ${kpi(l[0] ? titulo(l[0].b) : '—', 'Maior gasto', l[0] ? { texto: `${reais(l[0].valor, 2)} · ${pct(vl ? l[0].valor / vl : null, 1)} do departamento`, bom: null } : null)}</div>`;
    };
    const kpisUsu = (nome) => {
      const x = ud.find((y) => y.b === nome) || {}, dp = depDe[nome], vl = x.valor || 0, q = x.qtd || 0;
      return `<div class="kpis k5">${kpi(reais(vl, 2), `Valor · ${titulo(nome)}`, { texto: `${pct(tot ? vl / tot : null, 1)} do total · ${pct(totDep(dp) ? vl / totDep(dp) : null, 1)} do departamento`, bom: null })}
        ${kpi(num(q), 'Transações')}${kpi(reais(q ? vl / q : null, 2), 'Média por transação', { texto: `geral ${reais(s('ticket'), 2)}`, bom: null })}
        ${kpi(titulo(dp || '—'), 'Departamento')}${kpi(num(usuDia.filter((y) => y.a === nome).length), 'Dias com gasto')}</div>`;
    };
    const diaGeral = card('Gasto por dia (R$)', colunas(diasMes.map((x) => diaMes(x.rotulo)), [{ nome: 'Valor', cor: CH.ambar, valores: diasMes.map((x) => x.valor) }], { fmt: N0, altura: 240, W: 1180 }));
    // usuarios clicaveis: os que aparecem em alguma lista (geral ou de um departamento)
    const usuarios = [...new Set([...us.map((x) => x.rotulo), ...deps.flatMap((dp) => doDep(dp.rotulo).slice(0, 15).map((x) => x.b))])].filter((nm) => depDe[nm]);
    const vals = interativo ? [
      { valor: '', kpis: kpisGeral, lista: listaU(''), dia: diaGeral },
      ...deps.map((dp) => ({ valor: dp.rotulo, kpis: kpisDep(dp.rotulo), lista: listaU(dp.rotulo), dia: porDia(depDia, dp.rotulo, titulo(dp.rotulo)) })),
      ...usuarios.map((nm) => ({ valor: nm, kpis: kpisUsu(nm), lista: listaU(depDe[nm]), dia: porDia(usuDia, nm, titulo(nm)) })),
    ] : [];
    const rosDep = card('Por departamento', rosca(deps.map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, filtro: x.rotulo })), { fmt: R0, grupo: grp }));
    // 7.31.0 (Tiago, 17/12/2026): conta contabil e matriz Nome > Data > Conta contabil, como no
    // Power BI, no lugar das barras de usuarios. Quadro "detalhe": "DEP | NOME | data | CONTA | ESTABELECIMENTO".
    const det = d.q('despesa', 'detalhe').map((x) => {
      const [dep, nome, data, conta, estab] = x.rotulo.split(' | ');
      return { dep, nome, data, conta, estab, valor: Number(x.valor) || 0, qtd: Number(x.valor2) || 0 };
    });
    const comMatriz = interativo && det.length > 0;
    const soma = (l) => l.reduce((t, x) => t + x.valor, 0), somaQ = (l) => l.reduce((t, x) => t + x.qtd, 0);
    const agrupa = (l, k) => {
      const m = new Map();
      for (const x of l) { if (!m.has(x[k])) m.set(x[k], []); m.get(x[k]).push(x); }
      return [...m.entries()].map(([chave, itens]) => ({ chave, itens, valor: soma(itens), qtd: somaQ(itens) }));
    };
    // 7.31.2: linha de pessoa ou de data so mostra o estabelecimento quando ele e o unico do grupo
    // (antes mostrava o de maior valor, como no Power BI, e parecia que tudo era dali)
    const maiorEstab = (l) => { const u = [...new Set(l.map((x) => x.estab))]; return u.length === 1 ? u[0] : ''; };
    // pai: valor do filtro em que o cartao aparece, para as barras ficarem acesas
    const barrasConta = (l, pai) => {
      const t = soma(l), g = agrupa(l, 'conta').filter((x) => x.valor).sort((a, b) => b.valor - a.valor);
      return barrasH(g.map((x) => ({ rotulo: x.chave, valor: x.valor, filtro: x.chave, pai, texto: `${reais(x.valor)} · ${pct(t ? x.valor / t : null, 1)}` })), { fmt: R0, cor: CH.azul, larguraRot: 150, grupo: grp });
    };
    let mxSeq = 0;
    const matriz = (l, tit, aberto = false) => {
      const id = `mx${++mxSeq}`, t = soma(l), esc2 = (x) => esc(x === '(Em branco)' ? '' : x);
      const pessoas = agrupa(l, 'nome').sort((a, b) => b.valor - a.valor);
      const corpo = pessoas.map((p, i) => {
        const pid = `${id}-${i}`;
        const dias = agrupa(p.itens, 'data').sort((a, b) => a.chave.localeCompare(b.chave));
        return `<tr class="mx1"><td><button type="button" class="mx-t" data-mx="${pid}">${aberto ? '−' : '+'}</button><span class="mx-f" data-grupo="desp" data-valor="${esc(p.chave)}" title="Filtrar a seção por esta pessoa">${esc(titulo(p.chave))}</span></td>
          <td class="es">${esc2(maiorEstab(p.itens))}</td><td class="n">${num(p.qtd)}</td><td class="n"><b>${reais(p.valor, 2)}</b></td><td class="n">${pct(t ? p.valor / t : null, 1)}</td></tr>`
          + dias.map((dd, j) => {
            const did = `${pid}-${j}`;
            return `<tr class="mx2" data-p="${pid}"${aberto ? '' : ' hidden'}><td><button type="button" class="mx-t" data-mx="${did}">+</button>${dataBr(dd.chave)}</td>
              <td class="es">${esc2(maiorEstab(dd.itens))}</td><td class="n">${num(dd.qtd)}</td><td class="n">${reais(dd.valor, 2)}</td><td></td></tr>`
              + dd.itens.slice().sort((a, b) => b.valor - a.valor).map((x) => `<tr class="mx3" data-p="${did}" hidden><td>${esc(x.conta)}</td>
              <td class="es">${esc2(x.estab)}</td><td class="n">${num(x.qtd)}</td><td class="n">${reais(x.valor, 2)}</td><td></td></tr>`).join('');
          }).join('');
      }).join('');
      return card(`Despesas por pessoa, data e conta contábil${tit ? ` · ${tit}` : ''}`, `<div class="mx-bt"><button type="button" class="mx-tudo" data-abre="1">+ Abrir as datas</button><button type="button" class="mx-tudo" data-abre="0">− Recolher tudo</button></div>
        <div class="mx-caixa"><table class="tab mx"><thead><tr><th>Nome · Data · Conta contábil</th><th>Estabelecimento</th><th class="n">Qtd</th><th class="n">Valor total</th><th class="n">%</th></tr></thead>
        <tbody>${corpo || '<tr><td colspan="5">Sem despesas</td></tr>'}</tbody><tfoot><tr><td>Total</td><td></td><td class="n">${num(somaQ(l))}</td><td class="n">${reais(t, 2)}</td><td></td></tr></tfoot></table></div>`.replace(/>\s+</g, '><'));
    };
    const diaDe = (l, tit) => { const m = {}; for (const x of l) m[x.data] = (m[x.data] || 0) + x.valor; return card(`Gasto por dia (R$) · ${tit}`, colunas(diasMes.map((x) => diaMes(x.rotulo)), [{ nome: 'Valor', cor: CH.ambar, valores: diasMes.map((x) => m[x.rotulo] || 0) }], { fmt: N0, altura: 240, W: 1180 })); };
    const kpisConta = (c) => {
      const l = det.filter((x) => x.conta === c), vl = soma(l), q = somaQ(l), ps = agrupa(l, 'nome').sort((a, b) => b.valor - a.valor);
      return `<div class="kpis k5">${kpi(reais(vl, 2), `Valor · ${c}`, { texto: `${pct(tot ? vl / tot : null, 1)} do total`, bom: null })}${kpi(num(q), 'Transações')}
        ${kpi(reais(q ? vl / q : null, 2), 'Média por transação', { texto: `geral ${reais(s('ticket'), 2)}`, bom: null })}${kpi(num(ps.length), 'Usuários com gasto')}
        ${kpi(ps[0] ? titulo(ps[0].chave) : '—', 'Maior gasto', ps[0] ? { texto: `${reais(ps[0].valor, 2)} · ${pct(vl ? ps[0].valor / vl : null, 1)} da conta`, bom: null } : null)}</div>`;
    };
    const contaGeral = comMatriz ? card('Por conta contábil', barrasConta(det, '')) : '';
    const valsMx = comMatriz ? [
      { valor: '', kpis: kpisGeral, ros: rosDep, conta: contaGeral, mx: matriz(det, ''), dia: diaGeral },
      ...deps.map((dp) => { const l = det.filter((x) => x.dep === dp.rotulo), tt = titulo(dp.rotulo);
        return { valor: dp.rotulo, kpis: kpisDep(dp.rotulo), ros: rosDep, conta: card(`Por conta contábil · ${tt}`, barrasConta(l, dp.rotulo)), mx: matriz(l, tt), dia: porDia(depDia, dp.rotulo, tt) }; }),
      ...[...new Set(det.map((x) => x.nome))].filter((nm) => depDe[nm]).map((nm) => { const l = det.filter((x) => x.nome === nm), tt = titulo(nm);
        return { valor: nm, kpis: kpisUsu(nm), ros: rosDep, conta: card(`Por conta contábil · ${tt}`, barrasConta(l, nm)), mx: matriz(l, tt, true), dia: porDia(usuDia, nm, tt) }; }),
      ...[...new Set(det.filter((x) => x.valor).map((x) => x.conta))].map((c) => { const l = det.filter((x) => x.conta === c);
        return { valor: c, kpis: kpisConta(c), ros: card(`Por departamento · ${c}`, rosca(agrupa(l, 'dep').filter((x) => x.valor).sort((a, b) => b.valor - a.valor).map((x) => ({ rotulo: titulo(x.chave), valor: x.valor, filtro: x.chave, pai: c })), { fmt: R0, grupo: grp })),
          conta: contaGeral, mx: matriz(l, c), dia: diaDe(l, c) }; }),
    ] : [];
    // Custo (despesa + combustivel) por km: gerente, gerente com a equipe e supervisor (7.30.0)
    const kmHtml = (() => {
      const ck = custoPorKm(d);
      if (!ck) return '';
      const RK = (x) => (x === null || x === undefined ? '—' : reais(x, 2));
      const dv = (x) => (x === null || x === undefined || !isFinite(x) ? '' : x);
      const cel = (x, html) => `<td class="n" data-v="${dv(x)}">${html}</td>`;
      const linhaVar = (x) => (x ? `<span class="c ${x.bom === true ? 'bom' : x.bom === false ? 'ruim' : ''}">${esc(x.texto)}</span>` : '');
      const sinal = (o) => [o.mes === null ? null : comparar(o.mes, o.ly, 'LY'), o.mes === null ? null : comparar(o.mes, o.med, 'média')].map(linhaVar).filter(Boolean).join('<br>') || '—';
      const tab = (lista, rot) => `<div class="rola"><table class="tab tab-custo"><thead><tr>
          <th rowspan="2" data-col="0">${rot}</th><th rowspan="2" class="n" data-col="1">Combustível</th><th rowspan="2" class="n" data-col="2">Despesa</th>
          <th rowspan="2" class="n" data-col="3">Custo total</th><th rowspan="2" class="n" data-col="4">KM rodado</th><th colspan="4" class="grupo">Custo por km</th></tr>
          <tr><th class="n ini" data-col="5">${abrev(d.am - 100)}</th><th class="n" data-col="6">Média</th><th class="n" data-col="7">${abrev(d.am)}</th><th data-col="8">Variação</th></tr></thead>
          <tbody>${lista.map((x) => `<tr><td data-v="${esc(x.nome)}">${esc(x.nome)}</td>${cel(x.comb, reais(x.comb))}${cel(x.desp, reais(x.desp))}${cel(x.custo, reais(x.custo))}${cel(x.km, num(x.km))}
            <td class="n ini" data-v="${dv(x.ckm.ly)}">${RK(x.ckm.ly)}</td>${cel(x.ckm.med, RK(x.ckm.med))}${cel(x.ckm.mes, `<b>${RK(x.ckm.mes)}</b>`)}<td data-v="${x.ckm.mes === null || !x.ckm.med ? '' : x.ckm.mes / x.ckm.med - 1}">${sinal(x.ckm)}</td></tr>`).join('')
            || `<tr><td colspan="9">Sem km no mês</td></tr>`}</tbody></table></div>`;
      return `<div class="grade g1">${card('Custo por km · Gerente', tab(ck.gerentes, 'Gerente'))}</div>
        <div class="grade g1">${card('Custo por km · Gerente + Supervisores', tab(ck.equipes, 'Gerente e supervisores'))}</div>
        <div class="grade g1">${card('Custo por km · Supervisor', tab(ck.supervisores, 'Supervisor'))}</div>
        <p class="nota">Custo por km = (despesa de cartão + combustível) ÷ km rodado no carro de cada um. O km vem do hodômetro de cada abastecimento no Sofit (diferença para o abastecimento anterior da mesma placa). Só entra quem tem carro e km no mês; em Gerente + Supervisores somam só os que têm km. Clique no título de uma coluna para ordenar.</p>`;
    })();
    add('desp', 'Despesas', secao('desp', 'Acompanhamento de despesas', `${mesCheio} · cartões Vólus e ValeCard`, comMatriz
      ? `${chip('desp', 'Clique num departamento, numa conta contábil ou no nome de uma pessoa na tabela para filtrar a seção. Use o + para abrir as datas e as contas de cada pessoa.')}
      ${variantes('desp', valsMx.map((x) => ({ valor: x.valor, html: x.kpis })))}
      <div class="grade g2">${variantes('desp', valsMx.map((x) => ({ valor: x.valor, html: x.ros })))}
        ${variantes('desp', valsMx.map((x) => ({ valor: x.valor, html: x.conta })))}</div>
      ${variantes('desp', valsMx.map((x) => ({ valor: x.valor, html: `<div class="grade g1">${x.mx}</div>` })))}
      ${variantes('desp', valsMx.map((x) => ({ valor: x.valor, html: `<div class="grade g1">${x.dia}</div>` })))}
      <p class="nota">A conta contábil vem da planilha Despesa do Power BI (tabela fDespesa): a que foi informada no cartão ou, sem justificativa, a estimada pelo estabelecimento; o que não deu para estimar fica em NÃO CLASSIFICADO. Na tabela, a linha de pessoa e de data só mostra o estabelecimento quando todas as despesas dela são do mesmo lugar; abra a linha para ver cada um.</p>
      ${kmHtml}`
      : interativo
      ? `${chip('desp', 'Clique num departamento ou num usuário para filtrar os cartões, a lista e o gasto por dia.')}
      ${variantes('desp', vals.map((x) => ({ valor: x.valor, html: x.kpis })))}
      <div class="grade g2">${rosDep}
        ${variantes('desp', vals.map((x) => ({ valor: x.valor, html: x.lista })))}</div>
      ${variantes('desp', vals.map((x) => ({ valor: x.valor, html: `<div class="grade g1">${x.dia}</div>` })))}
      ${kmHtml}`
      : `${kpisGeral}
      <div class="grade g2">${rosDep}${listaU('')}</div>
      <div class="grade g1">${diaGeral}</div>
      ${kmHtml}`));
  }

  // Custo de gestao: combustivel e despesa sobre peso e faturamento
  {
    const c = custoGestao(d);
    if (c) {
      const R4 = (x) => (x === null ? '—' : reais(x, 4)), R3 = (x) => (x === null ? '—' : reais(x, 3)), P3 = (x) => pct(x, 3);
      // LY e media do ano na mesma celula, cada um na sua linha
      const linhaVar = (x) => (x ? `<span class="c ${x.bom === true ? 'bom' : x.bom === false ? 'ruim' : ''}">${esc(x.texto)}</span>` : '');
      const sinal = (o) => [o.mes === null ? null : comparar(o.mes, o.ly, 'LY'), o.mes === null ? null : comparar(o.mes, o.med, 'média')].map(linhaVar).filter(Boolean).join('<br>') || '—';
      const k = (o, f, nome) => kpi(f(o.mes), nome, comparar(o.mes, o.med, `média de ${ano}`));
      const dv = (x) => (x === null || x === undefined || !isFinite(x) ? '' : x);
      const cel = (x, html) => `<td class="n" data-v="${dv(x)}">${html}</td>`;
      // Variacao ordena pela diferenca contra a media do ano
      const tres = (o, f) => `<td class="n ini" data-v="${dv(o.ly)}">${f(o.ly)}</td>${cel(o.med, f(o.med))}${cel(o.mes, `<b>${f(o.mes)}</b>`)}<td data-v="${o.mes === null || !o.med ? '' : o.mes / o.med - 1}">${sinal(o)}</td>`;
      const grupos = (l) => l.map((g) => `<th colspan="4" class="grupo">${g}</th>`).join('');
      const sub = (l, base) => l.map((_, i) => { const c = base + i * 4; return `<th class="n ini" data-col="${c}">${abrev(d.am - 100)}</th><th class="n" data-col="${c + 1}">Média</th><th class="n" data-col="${c + 2}">${abrev(d.am)}</th><th data-col="${c + 3}">Variação</th>`; }).join('');
      const fixas = (l) => l.map(([x, n], i) => `<th rowspan="2" data-col="${i}"${n ? ' class="n"' : ''}>${x}</th>`).join('');
      const tabela = (cols, gs, corpo) => `<div class="rola"><table class="tab tab-custo"><thead><tr>${fixas(cols)}${grupos(gs)}</tr><tr>${sub(gs, cols.length)}</tr></thead><tbody>${corpo}</tbody></table></div>`;
      const pessoas = (lista, rot) => tabela([[rot, 0], ['Faturamento', 1], ['Peso (kg)', 1], ['Combustível', 1], ['Despesa', 1]], ['Combustível por kg', 'Combustível sobre faturamento', 'Despesa sobre faturamento'],
        lista.map((x) => `<tr><td data-v="${esc(x.nome)}">${esc(x.nome)}</td>${cel(x.fat, reais(x.fat))}${cel(x.kg, num(x.kg))}${cel(x.comb, x.comb === null ? 'sem carro' : reais(x.comb))}${cel(x.desp, reais(x.desp))}${tres(x.combKg, R4)}${tres(x.combFat, P3)}${tres(x.despFat, P3)}</tr>`).join(''));
      const mots = tabela([['Motorista', 0], ['Cargas', 1], ['Peso (kg)', 1], ['Combustível', 1], ['Despesa', 1]], ['Combustível por kg', 'Despesa por kg'],
        c.motoristas.map((x) => `<tr><td data-v="${esc(x.nome)}">${esc(x.nome)}</td>${cel(x.cargas, num(x.cargas))}${cel(x.peso, num(x.peso))}${cel(x.comb, x.comb === null ? '—' : reais(x.comb))}${cel(x.desp || null, x.desp ? reais(x.desp) : '—')}${tres(x.combKg, R3)}${tres(x.despKg, R3)}</tr>`).join(''));
      add('custo', 'Custo de gestão', secao('custo', 'Combustível e despesa sobre peso e faturamento', `${mesCheio} · cada pessoa comparada com ela mesma`,
        `<div class="kpis">${k(c.empresa.combKg, R3, 'Combustível por kg faturado')}${k(c.empresa.combFat, (x) => pct(x, 2), 'Combustível sobre faturamento')}${k(c.empresa.despFat, P3, 'Despesa sobre faturamento')}${k(c.empresa.despKg, R3, 'Despesa por kg faturado')}</div>
        <div class="grade g1">${card('Gerentes comerciais', pessoas(c.gerentes, 'Gerente'))}</div>
        <div class="grade g1">${card('Gerente com a equipe', pessoas(c.equipes, 'Gerente e supervisores'))}</div>
        <div class="grade g1">${card('Supervisores', pessoas(c.supervisores, 'Supervisor'))}</div>
        <div class="grade g1">${card('Motoristas', mots)}</div>
        <p class="nota">Gerente e supervisor: combustível do carro próprio, pela placa, sobre a carteira. Mês sem carro confirmado fica fora da média. Motorista: abastecimento da placa dividido pelo peso das cargas, sobre o peso carregado. Só motoristas com 5 cargas ou mais. Sem meta até haver histórico. Clique no título de uma coluna para ordenar.</p>`));
    }
  }

  // Abastecimento
  {
    const s = (k) => v('abastecimento', k), pr = d.q('abastecimento', 'preco_dia'), dia = d.q('abastecimento', 'dia');
    const forn = d.q('abastecimento', 'fornecedor').slice(0, 15), tot = s('valor');
    const fechAnt = v('abastecimento', 'valor', d.ant), atualAnt = d.atual('abastecimento', 'valor', d.ant);
    const ajuste = d.statusAnt === 'fechado' && fechAnt !== null && atualAnt !== null && Math.abs(atualAnt - fechAnt) >= 1
      ? `<p class="nota">Lançado após o fechamento de ${esc(nomeMes(d.ant).toLowerCase())}: ${atualAnt > fechAnt ? '+' : '−'}${esc(reais(Math.abs(atualAnt - fechAnt)))} (notas quinzenais).</p>` : '';
    const minimo = s('preco_min');
    const kpisGeral = `<div class="kpis k5">${kpi(reais(tot), 'Valor total', comparar(tot, s('valor_lm'), 'mês anterior'))}${kpi(`${num(s('litros'))} L`, 'Litros', comparar(s('litros'), s('litros_lm'), 'mês anterior', null))}
        ${kpi(reais(s('preco_medio'), 2), 'Preço médio / L', comparar(s('preco_medio'), s('preco_medio_lm'), 'mês anterior'))}
        ${kpi(reais(minimo, 2), 'Preço mínimo / L', minimo !== null && minimo < 3 ? { texto: '⚠ abaixo de R$ 3: conferir lançamento', bom: false } : comparar(minimo, s('preco_min_lm'), 'mês anterior'))}
        ${kpi(reais(s('preco_max'), 2), 'Preço máximo / L', comparar(s('preco_max'), s('preco_max_lm'), 'mês anterior'))}</div>`;
    const diaGeral = card('Abastecimento por dia (R$)', colunas(dia.map((x) => diaMes(x.rotulo)), [{ nome: 'Valor', cor: CH.ambar, valores: dia.map((x) => x.valor) }], { fmt: N0, W: 1180, altura: 260 }));
    const precoGeral = card('Preço por litro por dia (R$)', linhas(pr.map((x) => diaMes(x.rotulo)), [{ nome: 'Médio', cor: CH.azul, valores: pr.map((x) => x.valor) }, { nome: 'Mínimo', cor: CH.verde, valores: pr.map((x) => x.valor2) }, { nome: 'Máximo', cor: CH.laranja, valores: pr.map((x) => x.valor3) }], { fmt: (x) => num(x, 2), W: 1180, altura: 300 }));
    // Filtro por clique: posto x combustivel x interno/externo (quadro "POSTO | COMB | INT/EXT | dia")
    const cz = d.q('abastecimento', 'cruzado_dia').map((x) => { const [p, c, t, dt] = x.rotulo.split(' | '); return { p, c, t, dt, valor: x.valor || 0, l: x.valor2 || 0 }; });
    const interativo = cz.length > 0;
    const combs = d.q('abastecimento', 'combustivel'), ies = d.q('abastecimento', 'interno_externo');
    const corC = {}; combs.forEach((x, k) => { corC[x.rotulo] = PALETA_H[k % PALETA_H.length]; });
    const corT = {}; ies.forEach((x, k) => { corT[x.rotulo] = PALETA_H[k % PALETA_H.length]; });
    const dimDe = (val) => (combs.some((x) => x.rotulo === val) ? 'c' : ies.some((x) => x.rotulo === val) ? 't' : 'p');
    const somar = (l, k) => { const m = {}; for (const x of l) { (m[x[k]] ||= { valor: 0, l: 0 }); m[x[k]].valor += x.valor; m[x[k]].l += x.l; } return Object.entries(m).map(([rotulo, o]) => ({ rotulo, ...o })).sort((a2, b2) => b2.valor - a2.valor); };
    const doFiltro = (val) => (val ? cz.filter((x) => x[dimDe(val)] === val) : cz);
    // postos clicaveis: os que aparecem em alguma lista top 15 (geral ou filtrada por combustivel / tipo)
    const postosClic = new Set(interativo ? [...forn.map((x) => x.rotulo), ...[...combs, ...ies].flatMap((x) => somar(doFiltro(x.rotulo), 'p').slice(0, 15).map((y) => y.rotulo))] : []);
    const grp = interativo ? 'abast' : '';
    const graficos = (val) => {
      const dm = val ? dimDe(val) : '', l = doFiltro(val), pai = val || null;
      // o grafico da dimensao clicada fica inteiro (com o item aceso); os outros mostram so o filtrado
      const postos = dm === 'p' || !val ? forn.map((x) => ({ rotulo: x.rotulo, valor: x.valor, l: x.valor2 })) : somar(l, 'p').slice(0, 15);
      const cs = dm === 'c' || !val ? combs.map((x) => ({ rotulo: x.rotulo, valor: x.valor })) : somar(l, 'c');
      const ts = dm === 't' || !val ? ies.map((x) => ({ rotulo: x.rotulo, valor: x.valor })) : somar(l, 't');
      const suf = val ? ` · ${titulo(val)}` : '';
      return `<div class="grade g3">${card(`Postos (R$, top 15)${dm && dm !== 'p' ? suf : ''}`, barrasH(postos.map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, filtro: postosClic.has(x.rotulo) ? x.rotulo : false, pai: dm !== 'p' ? pai : null, texto: `${reais(x.valor)} · ${num(x.l ? x.valor / x.l : null, 2)}/L` })), { fmt: R0, cor: CH.ambar, larguraRot: 150, W: 430, grupo: grp }), 'largo')}
        ${card(`Por combustível${dm && dm !== 'c' ? suf : ''}`, rosca(cs.map((x) => ({ rotulo: x.rotulo, valor: x.valor, filtro: x.rotulo, cor: corC[x.rotulo], pai: dm !== 'c' ? pai : null })), { fmt: R0, grupo: grp }))}
        ${card(`Posto interno x externo${dm && dm !== 't' ? suf : ''}`, rosca(ts.map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, filtro: x.rotulo, cor: corT[x.rotulo], pai: dm !== 't' ? pai : null })), { fmt: R0, grupo: grp }))}</div>`;
    };
    const kpisFiltro = (val) => {
      const l = doFiltro(val), vl = l.reduce((t2, x) => t2 + x.valor, 0), lt = l.reduce((t2, x) => t2 + x.l, 0);
      const dias = new Set(l.map((x) => x.dt)).size, postos = new Set(l.map((x) => x.p)).size, ehPosto = dimDe(val) === 'p';
      const principal = somar(l, 'c')[0];
      return `<div class="kpis k5">${kpi(reais(vl), `Valor · ${titulo(val)}`, { texto: `${pct(tot ? vl / tot : null, 1)} do total`, bom: null })}${kpi(`${num(lt)} L`, 'Litros', { texto: `${pct(s('litros') ? lt / s('litros') : null, 1)} do total`, bom: null })}
        ${kpi(reais(lt ? vl / lt : null, 2), 'Preço médio / L', { texto: `geral ${reais(s('preco_medio'), 2)}/L`, bom: null })}
        ${kpi(num(dias), 'Dias com abastecimento')}${ehPosto ? kpi(principal ? principal.rotulo : '—', 'Combustível principal', principal ? { texto: `${pct(vl ? principal.valor / vl : null, 0)} do valor do posto`, bom: null } : null) : kpi(num(postos), 'Postos usados')}</div>`;
    };
    const porDiaFiltro = (val) => {
      const m = {}; for (const x of doFiltro(val)) { (m[x.dt] ||= { valor: 0, l: 0 }); m[x.dt].valor += x.valor; m[x.dt].l += x.l; }
      const ds = dia.map((x) => x.rotulo);
      return `<div class="grade g1">${card(`Abastecimento por dia (R$) · ${titulo(val)}`, colunas(ds.map(diaMes), [{ nome: 'Valor', cor: CH.ambar, valores: ds.map((dt) => (m[dt] ? m[dt].valor : 0)) }], { fmt: N0, W: 1180, altura: 260 }))}</div>
      <div class="grade g1">${card(`Preço médio por litro por dia (R$) · ${titulo(val)}`, linhas(ds.map(diaMes), [{ nome: 'Médio', cor: CH.azul, valores: ds.map((dt) => (m[dt] && m[dt].l ? m[dt].valor / m[dt].l : null)) }], { fmt: (x) => num(x, 2), W: 1180, altura: 260 }))}</div>`;
    };
    const vals = ['', ...postosClic, ...combs.map((x) => x.rotulo), ...ies.map((x) => x.rotulo)];
    add('abast', 'Abastecimento', secao('abast', 'Gestão de abastecimento', mesCheio, interativo
      ? `${chip('abast', 'Clique num posto, num combustível ou em interno/externo para filtrar os cartões, os gráficos por dia e os outros dois gráficos.')}
      ${variantes('abast', vals.map((val) => ({ valor: val, html: val ? kpisFiltro(val) : kpisGeral })))}${ajuste}
      ${variantes('abast', vals.map((val) => ({ valor: val, html: val ? porDiaFiltro(val) : `<div class="grade g1">${diaGeral}</div><div class="grade g1">${precoGeral}</div>` })))}
      ${variantes('abast', vals.map((val) => ({ valor: val, html: graficos(val) })))}
      <p class="nota">Com filtro, o preço por dia mostra só o médio (valor ÷ litros do dia); mínimo e máximo ficam na visão sem filtro.</p>`
      : `${kpisGeral}${ajuste}
      <div class="grade g1">${diaGeral}</div>
      <div class="grade g1">${precoGeral}</div>
      ${graficos('')}`));
  }

  // Motoristas
  {
    const mot = d.q('motoristas', 'motorista'), aj = d.q('motoristas', 'ajudante');
    const FAIXAS = [['≥ 100% do garantido', (p) => p >= 1], ['70% a 99%', (p) => p >= 0.7 && p < 1], ['Abaixo de 70%', (p) => p !== null && p < 0.7]];
    const faixa = (l) => FAIXAS.map(([rotulo, ok]) => ({ rotulo, valor: l.filter((x) => ok(x.valor3)).length }))
      .map((f) => ({ ...f, texto: `${f.valor} · ${pct(l.length ? f.valor / l.length : null, 0)}` }));
    const naFaixa = (l, fx) => (fx ? l.filter((x) => FAIXAS.find((f) => f[0] === fx)[1](x.valor3)) : l);
    const top = (l) => l.slice(0, 15).map((x) => ({ rotulo: titulo(x.rotulo.replace(/^AJD\.?\s*MOT\.?\s*/i, '')), valor: x.valor, texto: `${num(x.valor)} kg · ${pct(x.valor3, 0)}` }));
    const serie = d.serie('motoristas', 'peso');
    add('mot', 'Motoristas', secao('mot', 'Gestão de motoristas & ajudantes', `${mesCheio} · garantido ${num(v('motoristas', 'garantido'))} kg`,
      `<div class="kpis">${kpi(`${num(v('motoristas', 'peso'))} kg`, 'Peso entregue', comparar(v('motoristas', 'peso'), v('motoristas', 'peso', d.ant), 'mês anterior', false))}
        ${kpi(num(v('motoristas', 'viagens')), 'Viagens', comparar(v('motoristas', 'viagens'), v('motoristas', 'viagens', d.ant), 'mês anterior', false))}
        ${kpi(num(v('motoristas', 'motoristas_ativos')), 'Motoristas ativos')}${kpi(num(v('motoristas', 'ajudantes_ativos')), 'Ajudantes ativos')}</div>
      ${chip('motfx', 'Clique numa faixa para ver só os motoristas dela.')}${chip('ajfx', 'Clique numa faixa para ver só os ajudantes dela.')}
      <div class="grade g2">${card('Motoristas por faixa do garantido', barrasH(faixa(mot), { fmt: N0, cores: [CH.bom, CH.ambar, CH.ruim], larguraRot: 170, grupo: 'motfx' }))}
        ${card('Ajudantes por faixa do garantido', barrasH(faixa(aj), { fmt: N0, cores: [CH.bom, CH.ambar, CH.ruim], larguraRot: 170, grupo: 'ajfx' }))}</div>
      <div class="grade g2"><div>${variantes('motfx', ['', ...FAIXAS.map((f) => f[0])].map((fx) => ({ valor: fx, html: card(`Motoristas com mais peso (top 15)${fx ? ` · ${fx}` : ''}`, barrasH(top(naFaixa(mot, fx)), { fmt: N0, larguraRot: 210 })) })))}</div>
        <div>${variantes('ajfx', ['', ...FAIXAS.map((f) => f[0])].map((fx) => ({ valor: fx, html: card(`Ajudantes com mais peso (top 15)${fx ? ` · ${fx}` : ''}`, barrasH(top(naFaixa(aj, fx)), { fmt: N0, cor: CH.laranja, larguraRot: 210 })) })))}</div></div>
      <div class="grade g1">${card(`Peso entregue por mês em ${ano} (kg)`, colunas(serie.map((x) => MES_ABREV[(x.mes % 100) - 1]), [{ nome: 'Peso', cor: CH.azul, valores: serie.map((x) => x.valor) }], { fmt: N0, altura: 230, W: 1180 }))}</div>`));

    // Transbordos de Palmas (dia a dia) e Maraba (mes a mes x ano anterior)
    const mv = (k, mes) => v('motoristas', k, mes);
    const pal = d.q('motoristas', 'palmas_dia'), mar = d.q('motoristas', 'maraba_mes').slice().sort((x, y) => x.ordem - y.ordem);
    const kgMil = (x) => `${num((x || 0) / 1000, 1)} mil`;
    add('transb', 'Transbordos', secao('transb', 'Gestão de transbordo — Palmas e Marabá', `${mesCheio} · Power BI (Motorista e Ajudantes)`,
      `<h3 class="sub">Palmas</h3>
      <div class="kpis k5">${kpi(`${num(mv('peso_palmas'))} kg`, 'Peso transbordado', comparar(mv('peso_palmas'), mv('peso_palmas', d.ant), 'mês anterior', null))}
        ${kpi(num(mv('cargas_palmas')), 'Cargas', comparar(mv('cargas_palmas'), mv('cargas_palmas', d.ant), 'mês anterior', null))}
        ${kpi(`${num(mv('media_palmas'))} kg`, 'Média por carga', comparar(mv('media_palmas'), mv('media_palmas', d.ant), 'mês anterior', false))}
        ${kpi(pct(mv('pct_palmas'), 1), '% do peso entregue', { texto: 'sobre o total entregue pelos motoristas', bom: null })}
        ${kpi(`${num(mv('peso_palmas', d.am - 100))} kg`, `Mesmo mês de ${ano - 1}`, comparar(mv('peso_palmas'), mv('peso_palmas', d.am - 100), String(ano - 1), null))}</div>
      <div class="grade g2">${card('Peso transbordado por dia (kg)', colunas(pal.map((x) => diaMes(x.rotulo)), [{ nome: 'Peso', cor: CH.laranja, valores: pal.map((x) => x.valor), textos: pal.map((x) => kgMil(x.valor)) }], { fmt: N0 }))}
        ${card('Cargas transbordadas por dia', colunas(pal.map((x) => diaMes(x.rotulo)), [{ nome: 'Cargas', cor: CH.marinho, valores: pal.map((x) => x.valor2) }], { fmt: N0 }))}</div>
      <h3 class="sub">Marabá</h3>
      <div class="kpis k5">${kpi(`${num(mv('peso_maraba'))} kg`, 'Peso transbordado', comparar(mv('peso_maraba'), mv('peso_maraba_ly'), `${abrev(d.am - 100).toLowerCase()}`, null))}
        ${kpi(`${num(mv('peso_maraba_ly'))} kg`, `Mesmo mês de ${ano - 1}`)}
        ${kpi(num(mv('cargas_maraba')), 'Cargas', comparar(mv('cargas_maraba'), mv('cargas_maraba_ly'), `${abrev(d.am - 100).toLowerCase()}`, null))}
        ${kpi(`${num(mv('media_maraba'))} kg`, 'Média por carga', comparar(mv('media_maraba'), mv('media_maraba', d.ant), 'mês anterior', false))}
        ${kpi(pct(mv('pct_maraba'), 1), '% do peso entregue', { texto: 'sobre o total entregue pelos motoristas', bom: null })}</div>
      <div class="grade g2">${card(`Peso Marabá por mês (kg) · ${ano} x ${ano - 1}`, colunas(mar.map((x) => MES_ABREV[Number(x.rotulo.slice(5)) - 1]), [{ nome: String(ano - 1), cor: CH.marinho, valores: mar.map((x) => x.valor3), textos: mar.map((x) => kgMil(x.valor3)) }, { nome: String(ano), cor: CH.laranja, valores: mar.map((x) => x.valor), textos: mar.map((x) => kgMil(x.valor)) }], { fmt: N0 }))}
        ${card(`Cargas Marabá por mês em ${ano}`, colunas(mar.map((x) => MES_ABREV[Number(x.rotulo.slice(5)) - 1]), [{ nome: 'Cargas', cor: CH.laranja, valores: mar.map((x) => x.valor2) }], { fmt: N0 }))}</div>
      <p class="nota">O "% Transbordo" do painel do Power BI usa outra base de peso; aqui o % é sobre o peso total entregue pelos motoristas no mês.</p>`));
  }

  // Rastreamento
  {
    const oc = v('rastreamento', 'ocorrencias'), sv = v('rastreamento', 'sem_vinculo'), dia = d.q('rastreamento', 'dia');
    const tr = d.trocas;
    const motivoTroca = {};
    for (const t of tr) { const k = titulo(((t.motivo_resumido === 'OUTRO' ? t.motivo_outro : t.motivo_resumido) || 'Sem motivo').replace(/_/g, ' ')); motivoTroca[k] = (motivoTroca[k] || 0) + 1; }
    add('moov', 'Rastreamento', secao('moov', 'Gestão MOOV — rastreamento', `${mesCheio} · parâmetros da plataforma mudaram recentemente: comparar meses com cuidado`,
      `<div class="kpis">${kpi(num(oc), 'Ocorrências', comparar(oc, v('rastreamento', 'ocorrencias', d.ant), 'mês anterior'), CH.laranja)}
        ${(() => { const oci = (d.q('rastreamento', 'motivo').find((x) => /OCIOSO/i.test(x.rotulo)) || {}).valor; return kpi(num(oci), 'Motor ocioso', oci === undefined || oci === null ? null : metaTxt(oci <= 500, '≤ 500')); })()}
        ${kpi(pct(oc ? 1 - sv / oc : null, 1), 'Identificadas ou em viagem', oc ? metaTxt(1 - sv / oc >= 0.8, `≥ 80% · ${num(sv)} sem vínculo`) : null)}
        ${kpi(num(tr.length), 'Trocas de veículo', null)}</div>
      <div class="grade g3">${card('Por motivo', rosca(it(d.q('rastreamento', 'motivo'), 'valor', (x) => titulo(x.rotulo)), { fmt: N0 }))}${card('Por vínculo', rosca(it(d.q('rastreamento', 'vinculo')), { fmt: N0 }))}
        ${card('Trocas de veículo por motivo', barrasH(Object.entries(motivoTroca).sort((x, y) => y[1] - x[1]).map(([k, n]) => ({ rotulo: k, valor: n })), { fmt: N0, cor: CH.roxo, larguraRot: 130, vazio: 'Nenhuma troca no mês', W: 340 }))}</div>
      <div class="grade g1">${card('Ocorrências por dia', linhas(dia.map((x) => diaMes(x.rotulo)), [{ nome: 'Ocorrências', cor: CH.laranja, valores: dia.map((x) => x.valor) }], { fmt: N0, altura: 230, W: 1180 }))}</div>
      <div class="grade g2">${card('Motorista responsável (top)', barrasH(d.q('rastreamento', 'motorista').filter((x) => x.rotulo !== '(Em branco)').map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, texto: `${num(x.valor)} · ${pct(oc ? x.valor / oc : null, 1)}` })), { fmt: N0, cor: CH.laranja, larguraRot: 220 }))}
        ${card('Faixas de horário com mais ocorrências', barrasH(d.q('rastreamento', 'faixa_horaria').slice(0, 10).map((x) => ({ rotulo: x.rotulo, valor: x.valor, texto: `${num(x.valor)} · ${pct(oc ? x.valor / oc : null, 1)}` })), { fmt: N0, cor: CH.laranja, larguraRot: 60 }))}</div>`));
  }

  // Motor ocioso: as mesmas visoes do geral, so com essa violacao
  {
    const oci = (d.q('rastreamento', 'motivo').find((x) => /OCIOSO/i.test(x.rotulo)) || {}).valor ?? null;
    const vinc = d.q('rastreamento', 'ocioso_vinculo'), dia = d.q('rastreamento', 'ocioso_dia');
    const semV = (vinc.find((x) => /SEM/i.test(x.rotulo)) || {}).valor || 0;
    const tot = vinc.reduce((t, x) => t + (x.valor || 0), 0) || oci || 0;
    const ident = tot ? 1 - semV / tot : null;
    const mots = d.q('rastreamento', 'ocioso_motorista').filter((x) => x.rotulo !== '(Em branco)').slice(0, 15);
    const veics = d.q('rastreamento', 'ocioso_veiculo');
    const faixas = d.q('rastreamento', 'ocioso_faixa').slice().sort((p, q) => q.valor - p.valor).slice(0, 10);
    const pctOf = (x) => pct(tot ? x / tot : null, 1);
    partes.push(`<section class="secao sub" id="ocioso"><header><h2>MOOV — motor ocioso</h2><p>${esc(mesCheio)} · mesma visão do geral, só com a violação MOTOR OCIOSO</p></header>
      ${vinc.length || oci !== null ? `<div class="kpis">${kpi(num(oci), 'Ocorrências de motor ocioso', oci === null ? null : metaTxt(oci <= 500, '≤ 500'), CH.laranja)}
        ${kpi(pct(ident, 1), 'Vinculadas (em viagem ou pré/pós)', ident === null ? null : metaTxt(ident >= 0.8, `≥ 80% · ${num(semV)} sem vínculo`))}
        ${kpi(veics[0] ? veics[0].rotulo : '—', 'Veículo com mais ocorrências', veics[0] ? { texto: `${num(veics[0].valor)} · ${pctOf(veics[0].valor)} do total`, bom: null } : null)}
        ${kpi(mots[0] ? titulo(mots[0].rotulo) : '—', 'Motorista com mais ocorrências', mots[0] ? { texto: `${num(mots[0].valor)} · ${pctOf(mots[0].valor)} do total`, bom: null } : null)}</div>
      <div class="grade g3">${card('Por vínculo', rosca(it(vinc), { fmt: N0 }))}
        ${card('Top veículos', barrasH(veics.map((x) => ({ rotulo: x.rotulo, valor: x.valor, texto: `${num(x.valor)} · ${pctOf(x.valor)}` })), { fmt: N0, cor: CH.laranja, larguraRot: 80, W: 340 }))}
        ${card('Faixas de horário', barrasH(faixas.map((x) => ({ rotulo: x.rotulo, valor: x.valor, texto: `${num(x.valor)} · ${pctOf(x.valor)}` })), { fmt: N0, cor: CH.laranja, larguraRot: 50, W: 340 }))}</div>
      <div class="grade g1">${card('Motor ocioso por dia', linhas(dia.map((x) => diaMes(x.rotulo)), [{ nome: 'Motor ocioso', cor: CH.laranja, valores: dia.map((x) => x.valor) }], { fmt: N0, altura: 230, W: 1180 }))}</div>
      <div class="grade g1">${card('Motorista responsável (top 15)', barrasH(mots.map((x) => ({ rotulo: titulo(x.rotulo), valor: x.valor, texto: `${num(x.valor)} · ${pctOf(x.valor)}` })), { fmt: N0, cor: CH.laranja, larguraRot: 260, W: 1180 }))}</div>`
      : '<p class="nota">Sem detalhamento de motor ocioso gravado para este mês.</p>'}</section>`);
  }

  // S.A.C.
  {
    const oc = d.sac, concl = oc.filter((o) => o.status_gestao === 'CONCLUIDO').length;
    const valor = oc.reduce((t, o) => t + Number(o.valor_reclamado || 0), 0);
    const porTipo = {};
    for (const o of oc) { const t = o.tipo_erro || 'SEM TIPO'; (porTipo[t] ||= { qtd: 0, valor: 0 }); porTipo[t].qtd++; porTipo[t].valor += Number(o.valor_reclamado || 0); }
    const tipos = Object.entries(porTipo).sort((x, y) => y[1].qtd - x[1].qtd);
    const rotT = (t) => t.charAt(0) + t.slice(1).toLowerCase();
    // SLA de atendimento (horas uteis), so a partir de set/2026
    const comSla = d.am >= SLA_INICIO;
    if (comSla) for (const o of oc) o._sla = o._sla || etapasSla(o);
    const ETAPAS = [['monitoramento', 'Monitoramento', 'abertura → análise da causa raiz'], ['gestor', 'Tratativa do gestor', 'análise → ação do gestor'], ['ponta', 'Ponta a ponta', 'abertura → concluída']];
    const kpisSla = (tp) => {
      const l = tp ? oc.filter((o) => (o.tipo_erro || 'SEM TIPO') === tp) : oc;
      return `<div class="kpis">${ETAPAS.map(([k, nome, dsc]) => {
        const r = resumoSla(l, k);
        return kpi(pct(r.pctNoPrazo, 0), `SLA ${nome} (≤ ${SLA_PRAZO[k]} h úteis)`, r.pctNoPrazo === null ? { texto: dsc, bom: null }
          : { texto: `${r.no} de ${r.no + r.fora} no prazo · mediana ${horasTxt(r.mediana)}${r.andamento ? ` · ${r.andamento} em andamento` : ''}`, bom: r.pctNoPrazo >= 0.9 ? true : r.pctNoPrazo >= 0.7 ? null : false });
      }).join('')}${(() => { const at = new Set(); for (const k of ['monitoramento', 'gestor']) l.forEach((o) => { const x = o._sla && o._sla[k]; if (x && !x.feito && x.situacao === 'fora') at.add(o.id); }); return kpi(num(at.size), 'Abertas com prazo vencido', { texto: 'monitoramento ou gestor', bom: at.size ? false : true }, at.size ? CH.ruim : CH.bom); })()}</div>`;
    };
    const faixasSla = (k) => {
      const lim = SLA_PRAZO[k];
      const xs = oc.map((o) => o._sla && o._sla[k]).filter((x) => x && x.feito);
      const cortes = [[`até ${lim / 4} h`, 0, lim / 4], [`${lim / 4} a ${lim} h`, lim / 4, lim], [`${lim} a ${lim * 2} h`, lim, lim * 2], [`mais de ${lim * 2} h`, lim * 2, Infinity]];
      return cortes.map(([rotulo, a1, a2], i) => { const n = xs.filter((x) => x.h > a1 - (i ? 0 : 1) && x.h <= a2).length; return { rotulo, valor: n, cor: i < 2 ? CH.bom : i === 2 ? CH.ambar : CH.ruim, texto: `${n} · ${pct(xs.length ? n / xs.length : null, 0)}` }; });
    };
    const porAnalista = {};
    if (comSla) for (const o of oc) { const x = o._sla.monitoramento; if (!x || !x.feito) continue; const nm = titulo(o.responsavel_analise || 'Sem nome'); (porAnalista[nm] ||= []).push(x.h); }
    // Ocorrencias ainda abertas com o prazo da etapa vencido (as do cartao "Abertas com prazo vencido")
    const causaTxt = (o) => titulo(o.motivo_real_causa_raiz || '') || '—';
    const tabVencidas = (k, nome, desde) => {
      const l = oc.filter((o) => { const x = o._sla && o._sla[k]; return x && !x.feito && x.situacao === 'fora'; }).sort((p, q) => q._sla[k].h - p._sla[k].h);
      return `<div class="grade g1">${card(`${nome} · prazo vencido (${l.length})`, l.length ? `<table class="tab"><thead><tr><th>Devolução</th><th>Carga</th><th>Causa raiz</th><th>Aberta em</th><th>Analisada em</th><th class="n">Valor reclamado</th><th class="n">Parada há (desde ${desde})</th></tr></thead><tbody>${
        l.map((o) => `<tr><td>${esc(o.numero_devolucao || '—')}</td><td>${esc(o.carga_numero || '—')}</td><td>${esc(causaTxt(o))}</td><td>${esc(dataBr(String(o.criado_em).slice(0, 10)))}</td><td>${esc(o.analise_em ? dataBr(String(o.analise_em).slice(0, 10)) : '—')}</td><td class="n">${esc(reais(Number(o.valor_reclamado || 0), 2))}</td><td class="n">${esc(horasTxt(o._sla[k].h))} úteis</td></tr>`).join('')}</tbody></table>`
        : '<p class="vazio">Nenhuma ocorrência aberta com o prazo vencido nesta etapa.</p>')}</div>`;
    };
    const porTipoSla = tipos.map(([t]) => ({ t, r: resumoSla(oc.filter((o) => (o.tipo_erro || 'SEM TIPO') === t), 'gestor') })).filter((x) => x.r.pctNoPrazo !== null);
    const blocoSla = !comSla ? '<p class="nota">O SLA de atendimento aparece a partir de setembro/2026.</p>' : `
      <h3 class="sub">SLA de atendimento · horas úteis (seg a sex, sem feriados)</h3>
      ${variantes('sac', ['', ...tipos.map(([t]) => t)].map((tp) => ({ valor: tp, html: kpisSla(tp) })))}
      <div class="grade g3">${card(`Monitoramento: tempo até a análise (prazo ${SLA_PRAZO.monitoramento} h)`, barrasH(faixasSla('monitoramento'), { fmt: N0, larguraRot: 100, W: 430 }), 'largo')}
        ${card(`Gestor: tempo até a ação (prazo ${SLA_PRAZO.gestor} h)`, barrasH(faixasSla('gestor'), { fmt: N0, larguraRot: 100, W: 340 }))}
        ${card(`Ponta a ponta (prazo ${SLA_PRAZO.ponta} h)`, barrasH(faixasSla('ponta'), { fmt: N0, larguraRot: 100, W: 340 }))}</div>
      <div class="grade g2">${card('Monitoramento por analista · mediana até a análise', barrasH(Object.entries(porAnalista).map(([nm, hs]) => { const md = mediana(hs), no = hs.filter((h) => h <= SLA_PRAZO.monitoramento).length; return { rotulo: nm, valor: md, cor: no / hs.length >= 0.9 ? CH.bom : no / hs.length >= 0.7 ? CH.ambar : CH.ruim, texto: `${horasTxt(md)} · ${hs.length} análises · ${pct(no / hs.length, 0)} no prazo` }; }).sort((p, q) => q.valor - p.valor), { fmt: N0, larguraRot: 170 }))}
        ${card('Tratativa do gestor por tipo de erro · % no prazo', barrasH(porTipoSla.map((x) => ({ rotulo: rotT(x.t), valor: x.r.pctNoPrazo * 100, filtro: x.t, cor: x.r.pctNoPrazo >= 0.9 ? CH.bom : x.r.pctNoPrazo >= 0.7 ? CH.ambar : CH.ruim, texto: `${pct(x.r.pctNoPrazo, 0)} · mediana ${horasTxt(x.r.mediana)}` })), { fmt: N0, larguraRot: 170, grupo: 'sac' }))}</div>
      ${tabVencidas('monitoramento', 'Monitoramento: abertas sem análise da causa raiz', 'a abertura')}
      ${tabVencidas('gestor', 'Tratativa do gestor: analisadas sem ação do gestor', 'a análise')}
      <p class="nota">No prazo = concluída dentro do prazo; fora = concluída depois ou ainda aberta com o prazo vencido; em andamento = aberta e ainda no prazo (fica fora do %). A hora da análise vem da trilha de auditoria (1ª análise da causa raiz). Verde ≥ 90% no prazo, amarelo ≥ 70%, vermelho abaixo.</p>`;
    // Comparativo Oper x WinThor (mesmo periodo de 26 a 25)
    const cmp = comparativoDevolucao(d);
    const temWin = cmp.win.valor !== null && cmp.win.valor !== undefined;
    const difTxt = (o, w, fmt) => (w ? `${o >= w ? '+' : '−'}${fmt(Math.abs(o - w))} (${pct(w ? o / w - 1 : null, 0)})` : '—');
    const blocoComp = !temWin ? '<p class="nota">Comparativo com o WinThor: regrave este mês na coleta para trazer a devolução do Power BI no período de 26 a 25.</p>' : `
      <h3 class="sub">Devolução no Jr-Oper × WinThor (Power BI) · mesmo período</h3>
      <div class="kpis">${kpi(`${num(cmp.oper.qtd)} × ${num(cmp.win.qtd)}`, 'Ocorrências no Oper × notas no WinThor', { texto: `diferença ${difTxt(cmp.oper.qtd, cmp.win.qtd, num)}`, bom: null })}
        ${kpi(`${reais(cmp.oper.valor)} × ${reais(cmp.win.valor)}`, 'Valor reclamado (Oper) × valor devolvido (WinThor)', { texto: `diferença ${difTxt(cmp.oper.valor, cmp.win.valor, reais)}`, bom: null })}
        ${kpi(`${num(cmp.oper.cargas)} × ${num(cmp.win.cargas)}`, 'Cargas com devolução (Oper × WinThor)')}
        ${kpi(`${num(cmp.operSoNoOper.length)} | ${num(cmp.winSoNoWin.length)}`, 'Sem par: só no Oper | só no WinThor', { texto: `${num(cmp.cruzadas)} de ${num(cmp.oper.qtd)} ocorrências do Oper acharam a carga no WinThor`, bom: cmp.operSoNoOper.length + cmp.winSoNoWin.length ? false : true })}</div>
      <div class="grade g2">${card('Valor por responsável · Oper × WinThor', colunas(cmp.resp.map(([k]) => titulo(k).replace('Não Identificado', 'Não ident.')), [
          { nome: 'Jr-Oper', cor: CH.azul, valores: cmp.resp.map(([, x]) => x.ov), textos: cmp.resp.map(([, x]) => `${num(x.ov / 1000, 1)} mil`) },
          { nome: 'WinThor', cor: CH.ambar, valores: cmp.resp.map(([, x]) => x.wv), textos: cmp.resp.map(([, x]) => `${num(x.wv / 1000, 1)} mil`) }], { fmt: N0 }))}
        ${card('Quantidade por responsável · ocorrências no Oper × notas no WinThor', colunas(cmp.resp.map(([k]) => titulo(k).replace('Não Identificado', 'Não ident.')), [
          { nome: 'Jr-Oper', cor: CH.azul, valores: cmp.resp.map(([, x]) => x.oq) },
          { nome: 'WinThor', cor: CH.ambar, valores: cmp.resp.map(([, x]) => x.wq) }], { fmt: N0 }))}</div>
      <div class="grade g2">${card(`Lançadas no Oper sem a carga no WinThor (${cmp.operSoNoOper.length})`, cmp.operSoNoOper.length ? `<table class="tab"><thead><tr><th>Carga</th><th>Causa raiz</th><th class="n">Valor reclamado</th><th>Aberta em</th><th>Situação</th></tr></thead><tbody>${
          cmp.operSoNoOper.slice().sort((p, q) => (q.valor_reclamado || 0) - (p.valor_reclamado || 0)).slice(0, 20).map((o) => `<tr><td>${esc(o.carga_numero || '—')}</td><td>${esc(causaTxt(o))}</td><td class="n">${esc(reais(Number(o.valor_reclamado || 0), 2))}</td><td>${esc(dataBr(String(o.criado_em).slice(0, 10)))}</td><td>${o.status_gestao === 'CONCLUIDO' ? 'Concluída' : 'Aguardando tratativa'}</td></tr>`).join('')}</tbody></table>` : '<p class="vazio">Todas as ocorrências do Oper têm a carga no WinThor.</p>')}
        ${card(`Devolvidas no WinThor sem ocorrência no Oper (${cmp.winSoNoWin.length})`, cmp.winSoNoWin.length ? `<table class="tab"><thead><tr><th>Carga</th><th class="n">Notas</th><th class="n">Valor devolvido</th></tr></thead><tbody>${
          cmp.winSoNoWin.slice(0, 20).map((x) => `<tr><td>${esc(x.rotulo)}</td><td class="n">${num(x.valor2)}</td><td class="n">${esc(reais(x.valor, 2))}</td></tr>`).join('')}</tbody></table>` : '<p class="vazio">Todas as cargas devolvidas no WinThor têm ocorrência no Oper.</p>')}</div>
      <p class="nota">Período de 26 a 25 nos dois lados. Oper conta ocorrências e o valor reclamado na abertura; WinThor conta notas de devolução e o valor devolvido. Ocorrências com causa raiz sobra ficam fora (não geram nota de devolução)${cmp.sobras ? `: ${num(cmp.sobras)} neste período` : ''}. Cruzamento pelo número da carga, sem prender a nota ao período: a ocorrência do Oper procura a carga no WinThor de 10 dias antes até hoje (a nota pode entrar meses depois, quando sai a tratativa), e a nota do WinThor procura ocorrência aberta até 5 meses antes (aqui a sobra conta, porque às vezes tem nota). Responsável: tipo de erro do Oper convertido (comercial, indústria = fornecedor, motorista, carregamento, cliente); "avaria" só existe no WinThor. Até 20 linhas por lista, as de maior valor.</p>`;
    // Abertura e monitoramento por dia, nos dias do periodo de 26 a 25
    const dias = [];
    for (let t = Date.UTC(ano, m - 2, 26); t < Date.UTC(ano, m - 1, 26); t += 864e5) dias.push(new Date(t).toISOString().slice(0, 10));
    const contaDia = (datas) => { const n = {}; for (const dt of datas) n[dt] = (n[dt] || 0) + 1; return dias.map((dt) => n[dt] || 0); };
    const abertasDia = contaDia(oc.map((o) => String(o.criado_em).slice(0, 10)));
    const monitDia = contaDia(d.analisesPeriodo || []);
    const nDias = (vs) => vs.filter((x) => x).length;
    const blocoDia = `<div class="grade g1">${card(`Abertura de ocorrências por dia · ${num(oc.length)} no período, média ${num(oc.length / (nDias(abertasDia) || 1), 1)} por dia com abertura`,
        colunas(dias.map(diaMes), [{ nome: 'Abertas', cor: CH.azul, valores: abertasDia }], { fmt: N0, altura: 230, W: 1180, girar: false }))}</div>
      ${comSla ? `<div class="grade g1">${card(`Monitoradas por dia · 1ª análise da causa raiz · ${num(monitDia.reduce((t, x) => t + x, 0))} no período, média ${num(monitDia.reduce((t, x) => t + x, 0) / (nDias(monitDia) || 1), 1)} por dia com análise`,
        colunas(dias.map(diaMes), [{ nome: 'Monitoradas', cor: CH.bom, valores: monitDia }], { fmt: N0, altura: 230, W: 1180, girar: false }))}</div>` : ''}`;
    const kpisSac = (tp) => {
      const l = tp ? oc.filter((o) => (o.tipo_erro || 'SEM TIPO') === tp) : oc;
      const c = l.filter((o) => o.status_gestao === 'CONCLUIDO').length, vl = l.reduce((t, o) => t + Number(o.valor_reclamado || 0), 0);
      return `<div class="kpis k5">${kpi(num(l.length), tp ? `Ocorrências · ${rotT(tp)}` : 'Ocorrências', tp ? { texto: `${pct(oc.length ? l.length / oc.length : null, 0)} do total`, bom: null } : null)}${kpi(num(c), 'Concluídas', { texto: `${pct(l.length ? c / l.length : null, 0)} do total`, bom: null }, CH.bom)}
        ${kpi(num(l.length - c), 'Aguardando gestor', null, CH.neutro)}${kpi(num(l.filter((o) => !o.data_entrada_cd && !o.sem_itens).length), 'Físico pendente', null, CH.neutro)}${kpi(reais(vl), 'Valor reclamado', tp ? { texto: `${pct(valor ? vl / valor : null, 0)} do total`, bom: null } : null)}</div>
        ${(() => { const comp = l.filter((o) => o.completa).length, ide = l.filter(temResponsavel).length; return `<div class="kpis g2k">${kpi(pct(l.length ? comp / l.length : null, 0), 'Taxa de Completude', l.length ? metaTxt(comp / l.length >= META_COMPLETUDE, `≥ 90% · ${num(comp)} de ${num(l.length)} com os campos da abertura e foto, vídeo ou NF`) : null)}${kpi(pct(l.length ? ide / l.length : null, 0), '% Responsabilidade (monitoramento)', l.length ? metaTxt(ide / l.length >= META_RESPONSABILIDADE, `≥ 95% · ${num(ide)} identificadas · ${num(l.length - ide)} não identificadas`) : null)}</div>`; })()}`;
    };
    add('sac', 'S.A.C.', secao('sac', 'S.A.C. & monitoramento', `${fech} · ocorrências lançadas no Jr-Oper`,
      `${chip('sac', 'Clique num tipo de erro para filtrar os cartões, inclusive os de SLA.')}
      ${variantes('sac', ['', ...tipos.map(([t]) => t)].map((tp) => ({ valor: tp, html: kpisSac(tp) })))}
      <div class="grade g2">${card('Ocorrências por tipo de erro', barrasH(tipos.map(([t, o]) => ({ rotulo: rotT(t), valor: o.qtd, filtro: t, texto: `${o.qtd} · ${pct(oc.length ? o.qtd / oc.length : null, 0)}` })), { fmt: N0, cores: PALETA_H, larguraRot: 190, grupo: 'sac' }))}
        ${card('Valor reclamado por tipo de erro', barrasH(tipos.slice().sort((x, y) => y[1].valor - x[1].valor).map(([t, o]) => ({ rotulo: rotT(t), valor: o.valor, filtro: t, texto: `${reais(o.valor)} · ${pct(valor ? o.valor / valor : null, 0)}` })), { fmt: R0, cor: CH.marinho, larguraRot: 190, grupo: 'sac' }))}</div>
      ${blocoDia}
      ${(() => { const fal = {}; for (const o of oc) for (const k of o.faltando || []) fal[k] = (fal[k] || 0) + 1; const lf = Object.entries(fal).sort((p, q) => q[1] - p[1]); return lf.length ? `<div class="grade g1">${card('O que falta para a abertura ficar completa', barrasH(lf.map(([k, n]) => ({ rotulo: k, valor: n, texto: `${num(n)} · ${pct(oc.length ? n / oc.length : null, 0)} das ocorrências` })), { fmt: N0, cor: CH.azul, larguraRot: 170, W: 1180 }))}</div>` : ''; })()}
      <p class="nota">Taxa de Completude e % Responsabilidade são indicadores criados no Jr-Oper, sem par no Power BI. A completude mede só a abertura no SAC: cliente, nota fiscal (número ou anexo), valor, motivo, motorista, veículo e pelo menos uma foto, vídeo ou anexo de NF. Uma ocorrência pode faltar em mais de um item.</p>
      <p class="nota">Valor reclamado é o informado na abertura. Erro industrial e comercial são tratados por outra gerência; desconto de produtividade só cabe a motorista e carregamento. Monitorada = dia da 1ª análise da causa raiz registrada na trilha de auditoria, inclusive de ocorrências abertas antes do dia 26.</p>
      ${blocoComp}
      ${blocoSla}`));
  }

  const hoje = new Date().toLocaleDateString('pt-BR');
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Visão Operação ${esc(nomeMes(d.am))}</title>
<style>
:root{--marinho:#0B3B73;--azul:#0E5BA8;--texto:#1B2A3A;--suave:#5B6B7B;--fundo:#EEF2F6;--card:#FFFFFF;--borda:#D9E1EA;--bom:#1B8A4C;--ruim:#C0392B;--neutro:#8A6D00}
*{box-sizing:border-box}body{margin:0;background:var(--fundo);color:var(--texto);font-family:"Segoe UI",Arial,sans-serif;font-size:14px}
.topo{background:linear-gradient(120deg,var(--marinho),var(--azul));color:#fff;padding:22px 32px;display:flex;align-items:center;gap:24px}
.topo img{height:58px}.topo h1{margin:0;font-size:26px;letter-spacing:.3px}.topo p{margin:4px 0 0;color:#D6E2F0}
.selo{margin-left:auto;background:${d.previa ? '#EFA200' : 'rgba(255,255,255,.15)'};color:#fff;padding:6px 12px;border-radius:20px;font-weight:600;font-size:12px;white-space:nowrap}
nav{position:sticky;top:0;z-index:5;background:#fff;border-bottom:1px solid var(--borda);display:flex;gap:4px;overflow-x:auto;padding:0 24px}
nav a{color:var(--suave);text-decoration:none;padding:12px 10px;font-weight:600;font-size:13px;white-space:nowrap;border-bottom:3px solid transparent}nav a:hover{color:var(--marinho);border-color:var(--azul)}
main{max-width:1280px;margin:0 auto;padding:8px 24px 40px}
.secao{margin-top:28px}.secao.sub{margin-top:18px}.secao>header{border-left:5px solid var(--azul);padding-left:12px;margin-bottom:14px}
.secao h2{margin:0;font-size:21px;color:var(--marinho)}.secao header p{margin:3px 0 0;color:var(--suave)}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:14px}.kpis.k5{grid-template-columns:repeat(5,1fr)}
.kpi{background:var(--card);border:1px solid var(--borda);border-radius:10px;padding:14px 16px}
.kpi .v{font-size:24px;font-weight:700;line-height:1.15}.kpi .r{font-weight:600;margin-top:4px}.kpi .c{font-size:12px;margin-top:3px}
.bom{color:var(--bom)}.ruim{color:var(--ruim)}.neutro{color:var(--suave)}
.grade{display:grid;gap:14px;margin-bottom:14px}.g1{grid-template-columns:1fr}.g2{grid-template-columns:1fr 1fr}.g3{grid-template-columns:1.25fr 1fr 1fr}
.card{background:var(--card);border:1px solid var(--borda);border-radius:10px;padding:14px 16px;min-width:0}
.card h3{margin:0 0 10px;font-size:14px;color:var(--marinho)}.card.pos h3{color:var(--bom)}.card.neg h3{color:var(--ruim)}
.graf{width:100%;height:auto;display:block;overflow:visible}.graf .cat{font-size:11px;fill:var(--suave)}.graf .val{font-size:10.5px;fill:var(--texto);font-weight:600}
.rosca{display:flex;align-items:center;gap:12px}.g3 .card:not(.largo) .rosca{flex-direction:column;align-items:stretch}.g3 .card:not(.largo) .rosca svg{width:62%;margin:0 auto}.rosca svg{width:44%;max-width:210px;flex:none}.rosca .fatia{fill:#fff;font-size:12px;font-weight:700}
.rosca ul{list-style:none;margin:0;padding:0;flex:1;min-width:0}.rosca li{display:grid;grid-template-columns:12px 1fr auto auto;gap:6px;align-items:center;font-size:12px;padding:3px 0;border-bottom:1px solid #F0F3F6}
.rosca li i,.leg i{display:inline-block;width:10px;height:10px;border-radius:2px}.rosca li .n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.rosca li em{color:var(--suave);font-style:normal;min-width:44px;text-align:right}
.leg{display:flex;gap:14px;font-size:12px;color:var(--suave);margin-bottom:4px}.leg span{display:flex;align-items:center;gap:5px}
.lista{margin:0;padding-left:18px}.lista li{margin:6px 0;line-height:1.4}.lista.peq li{font-size:12.5px}
.tab{width:100%;border-collapse:collapse;font-size:12.5px}.tab th{background:var(--marinho);color:#fff;text-align:left;padding:7px 8px;font-weight:600}
.tab td{padding:6px 8px;border-bottom:1px solid #EEF2F6}.tab .n{text-align:right;white-space:nowrap}.rola{overflow-x:auto}.tab-custo{font-size:11px}.tab-custo th,.tab-custo td{padding:5px 4px;vertical-align:middle}.tab-custo .c{white-space:nowrap;font-size:10.5px}.tab-custo .grupo{text-align:center;border-left:2px solid #fff}.tab-custo th[data-col]{cursor:pointer;user-select:none}.tab-custo th[data-col]:hover{text-decoration:underline}.tab-custo th[data-ordem="desc"]::after{content:" ▼"}.tab-custo th[data-ordem="asc"]::after{content:" ▲"}.tab-custo th.ini{border-left:2px solid #fff}.tab-custo td.ini{border-left:2px solid #DCE3EA}.nota{color:var(--suave);font-size:12px;font-style:italic;margin:6px 0 0}
.vazio{color:var(--suave);text-align:center;padding:30px 0}
.mx-caixa{max-height:560px;overflow:auto;border:1px solid var(--borda);border-radius:6px}.mx thead th{position:sticky;top:0;z-index:1}
.mx tfoot td{position:sticky;bottom:0;background:#E8F0FB;font-weight:700;border-top:1px solid var(--borda)}
.mx .es{color:var(--suave);max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mx tr.mx1 td{font-weight:600;background:#FAFCFE}
.mx tr.mx2 td:first-child{padding-left:28px}.mx tr.mx3 td{font-size:12px}.mx tr.mx3 td:first-child{padding-left:56px;color:var(--suave)}
.mx-t{border:1px solid #BCD0EA;background:#fff;color:var(--azul);border-radius:4px;width:20px;height:20px;line-height:16px;padding:0;margin-right:6px;cursor:pointer;font-weight:700}
.mx-f{cursor:pointer}.mx-f:hover{text-decoration:underline;color:var(--azul)}
.mx-bt{display:flex;gap:6px;margin:-4px 0 8px}.mx-tudo{border:1px solid #BCD0EA;background:#fff;color:var(--marinho);border-radius:14px;padding:3px 10px;font-size:12px;cursor:pointer}
[hidden]{display:none!important}
.clic{cursor:pointer}.clic:hover{opacity:.82}.apagado{opacity:.25}
.grade>.variante{display:flex;flex-direction:column;min-width:0}.grade>.variante>.card{flex:1}
.dica{color:var(--suave);font-size:12px;margin:-4px 0 8px}
.kpis.g2k{grid-template-columns:repeat(2,1fr)}
.abas{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 12px}.aba{border:1px solid #BCD0EA;background:#fff;color:var(--marinho);border-radius:18px;padding:6px 16px;font-weight:600;font-size:13px;cursor:pointer}.aba.on{background:var(--azul);border-color:var(--azul);color:#fff}
.chip{display:inline-flex;gap:8px;align-items:center;background:#E8F0FB;color:var(--marinho);border:1px solid #BCD0EA;border-radius:16px;padding:4px 6px 4px 12px;font-size:12px;margin:0 8px 10px 0}
.chip button{border:0;background:#fff;color:var(--azul);cursor:pointer;font-weight:600;border-radius:12px;padding:2px 8px}
h3.sub{margin:18px 0 10px;font-size:16px;color:var(--marinho)}
footer{max-width:1280px;margin:0 auto;padding:16px 24px 30px;color:var(--suave);font-size:12px}
@media (max-width:900px){.kpis,.kpis.k5{grid-template-columns:repeat(2,1fr)}.g2,.g3{grid-template-columns:1fr}.topo{flex-wrap:wrap;padding:18px 16px}main{padding:8px 16px 30px}nav{padding:0 8px}.selo{margin-left:0}}
@media print{nav{display:none}body{background:#fff}.secao{break-before:page}.secao:first-of-type{break-before:auto}.card,.kpi{break-inside:avoid}.topo{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<div class="topo">${logo ? `<img src="${logo}" alt="JR Distribuidora">` : ''}<div><h1>Visão Operação · ${esc(nomeMes(d.am))}</h1><p>Logística · gerado em ${hoje} a partir do Power BI e do Jr-Oper</p></div>
<span class="selo">${d.previa ? 'PRÉVIA · números ainda abertos' : 'Mês fechado'}</span></div>
<nav>${indice.map(([id, nome]) => `<a href="#${id}">${esc(nome)}</a>`).join('').replace('>Rastreamento</a>', '>Rastreamento</a><a href="#ocioso">Motor ocioso</a>')}</nav>
<main>${partes.join('\n')}</main>
<script>
// Custo de gestao: clicar no titulo ordena so aquela tabela; clicar de novo inverte.
// Numero comeca do maior, nome de A a Z; celula vazia fica sempre no fim.
(function () {
  document.querySelectorAll('.tab-custo th[data-col]').forEach(function (th) {
    th.title = 'Clique para ordenar';
    th.addEventListener('click', function () {
      var tabela = th.closest('table'), corpo = tabela.tBodies[0], col = Number(th.getAttribute('data-col'));
      var linhas = Array.prototype.slice.call(corpo.rows);
      var valor = function (l) { return l.cells[col].getAttribute('data-v') || ''; };
      var numerico = linhas.some(function (l) { var v = valor(l); return v !== '' && !isNaN(Number(v)); });
      var ordem = th.getAttribute('data-ordem') ? (th.getAttribute('data-ordem') === 'desc' ? 'asc' : 'desc') : (numerico ? 'desc' : 'asc');
      tabela.querySelectorAll('th[data-ordem]').forEach(function (x) { x.removeAttribute('data-ordem'); });
      th.setAttribute('data-ordem', ordem);
      var sinal = ordem === 'desc' ? -1 : 1;
      linhas.sort(function (a, b) {
        var x = valor(a), y = valor(b);
        if (x === '' || y === '') return x === y ? 0 : x === '' ? 1 : -1;
        return sinal * (numerico ? Number(x) - Number(y) : x.localeCompare(y, 'pt-BR'));
      });
      linhas.forEach(function (l) { corpo.appendChild(l); });
    });
  });
})();
// Filtro das secoes: clicar numa barra/fatia mostra o bloco daquele valor (cartoes e listas);
// clicar de novo, ou no "limpar", volta para todos.
(function () {
  // pai: o valor "de cima" do item clicado (ex.: departamento do usuario), que fica aceso junto;
  // os itens cujo data-pai e o valor filtrado (usuarios do departamento) tambem ficam acesos
  function aplicar(g, val, pai) {
    document.querySelectorAll('.variante[data-grupo="' + g + '"]').forEach(function (v) { v.hidden = v.getAttribute('data-valor') !== val; });
    document.querySelectorAll('.clic[data-grupo="' + g + '"]').forEach(function (c) { var x = c.getAttribute('data-valor'); c.classList.toggle('apagado', !!val && x !== val && !(pai && x === pai) && c.getAttribute('data-pai') !== val); });
    document.querySelectorAll('.chip[data-chip="' + g + '"]').forEach(function (c) {
      c.hidden = !val;
      c.innerHTML = val ? 'Filtro: <b></b> <button type="button">✕ limpar</button>' : '';
      if (val) c.querySelector('b').textContent = val;
    });
    document.body.setAttribute('data-f-' + g, val);
  }
  document.addEventListener('click', function (e) {
    var aba = e.target.closest('.aba');
    if (aba) {
      var caixa = aba.parentNode, grupo = caixa.getAttribute('data-abas'), valor = aba.getAttribute('data-valor');
      caixa.querySelectorAll('.aba').forEach(function (b) { b.classList.toggle('on', b === aba); });
      document.querySelectorAll('.variante[data-grupo="' + grupo + '"]').forEach(function (v) { v.hidden = v.getAttribute('data-valor') !== valor; });
      return;
    }
    var limpar = e.target.closest('.chip button');
    if (limpar) { aplicar(limpar.parentNode.getAttribute('data-chip'), ''); return; }
    var mt = e.target.closest('.mx-t');
    if (mt) {
      var id = mt.getAttribute('data-mx'), abrir = mt.textContent === '+';
      mt.textContent = abrir ? '−' : '+';
      mt.closest('tbody').querySelectorAll('tr[data-p]').forEach(function (r) {
        var p = r.getAttribute('data-p');
        if (abrir ? p === id : (p === id || p.indexOf(id + '-') === 0)) {
          r.hidden = !abrir;
          if (!abrir) { var b = r.querySelector('.mx-t'); if (b) b.textContent = '+'; }
        }
      });
      return;
    }
    var tudo = e.target.closest('.mx-tudo');
    if (tudo) {
      var corpo = tudo.closest('.card').querySelector('tbody'), ab = tudo.getAttribute('data-abre') === '1';
      corpo.querySelectorAll('tr.mx2').forEach(function (r) { r.hidden = !ab; });
      corpo.querySelectorAll('tr.mx3').forEach(function (r) { r.hidden = true; });
      corpo.querySelectorAll('tr.mx1 .mx-t').forEach(function (b) { b.textContent = ab ? '−' : '+'; });
      corpo.querySelectorAll('tr.mx2 .mx-t').forEach(function (b) { b.textContent = '+'; });
      return;
    }
    var el = e.target.closest('.clic, .mx-f');
    if (!el) return;
    var g = el.getAttribute('data-grupo'), val = el.getAttribute('data-valor');
    aplicar(g, document.body.getAttribute('data-f-' + g) === val ? '' : val, el.getAttribute('data-pai'));
  });
})();
</script>
<footer>JR Distribuidora · Visão Operação ${esc(nomeMes(d.am))}. Cortes, hora extra e S.A.C.: 26 do mês anterior a 25; devolução, despesa, abastecimento, motoristas, transbordos e MOOV: mês cheio; inventário: acumulado do ano. Metas oficiais definidas pela gestão em 29/10/2026.</footer>
</body></html>`;
}


return {
  MESES, MES_ABREV, nf, num, reais, mil, pct, dataBr, diaMes, iso, mesAnterior, nomeMes, abrev, titulo, variacao,
  comparar, media, mediana, hhmm, horasUteis, etapasSla, comparativoDevolucao, temResponsavel, carregarDados, analisar, metasOficiais, gerarHtml, custoGestao,
  metaHoraExtra,
};
});
