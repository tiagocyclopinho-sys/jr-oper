/*
 * Acerto - REQUISITOS montados pelo sistema (30/11/2026, 7.14.0).
 * UMD: window.AcertoRequisitos na pagina /acerto; require() nos testes.
 *
 * Mesmas regras do gerador da planilha (tools/gerar_planilha_requisitos.js):
 *   Media de consumo .. motor ocioso confirmado pela CCO (Oc. Operacional, sem
 *                       isencao) + 1 linha por motorista com o total do rastreador
 *                       (sem caminhao 3/4); isencoes da CCO aparecem no detalhe
 *   Manutencao ........ checklist NAO INICIADO (saida/chegada), 1 linha por motorista;
 *                       com observacao de falta de aparelho/inconsistencia nao conta
 *   Fusion ............ Fusion NAO INICIADO (1 linha por motorista) e desvio de rota
 *   Sinistro .......... Investigacao de Sinistro + condutas (limpeza, dano, atolamento...)
 *   Cuidado com pneus . Oc. Operacional com motivo de pneu
 *   Devolucao ......... ERRO MOTORISTA com Desconto Aplicado = SIM (motorista e ajudantes)
 *   Lancamento manual . qualquer requisito (ex.: Acerto de caixa, avisado pelo Financeiro)
 *   Prazo Rota ........ retorno depois da previsao da Escala + PRAZO_ROTA_TOLERANCIA_H
 *                       (15 h), motorista e ajudantes; o Victor valida (7.15.0)
 * Faltas (Prazo Rota / Pontualidade) ficam na aba Folgas e Faltas.
 * Padrao: CONTA. O Victor marca ABONA; a decisao fica em acerto_req_decisoes.
 */
(function (raiz, fabrica) {
  if (typeof module === 'object' && module.exports) module.exports = fabrica();
  else raiz.AcertoRequisitos = fabrica();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ROTULO = { MANUTENCAO: 'Manutenção', PNEUS: 'Cuidado com pneus', SINISTRO: 'Sinistro & conservação', CONSUMO: 'Média de consumo',
    PRAZO_ROTA: 'Prazo rota', CAIXA: 'Acerto de caixa', DEVOLUCAO: 'Devolução', FUSION: 'Fusion', PONTUALIDADE: 'Pontualidade' };
  const JUSTIFICADO = /SEM (TELEFONE|APARELHO|CELULAR)|INCONSIST|CELULAR (NA|SE ENCONTRA)|PROBLEMA NO APLICATIVO|SENHA DE ACESSO|IMPOSSIBILIT/;
  const REGRAS_CONDUTA = [
    { doMotivo: /PNEU/, requisito: 'PNEUS' },
    { texto: /DESVIO DE ROTA/, requisito: 'FUSION', titulo: 'Desvio de rota (furo de cerca)' },
    { texto: /CHECK ?LIST/, requisito: 'MANUTENCAO' },
    { texto: /LIMPEZA|CONSERVA|SUJO|ATOLA|SINISTRO|COLIS|ACIDENTE|AVARIA|DANIF|AMASS|QUEBR|BARRA DE PROTE|ARRANH|BATID/, requisito: 'SINISTRO' },
  ];

  const isoDe = (v) => {
    const s = String(v || '');
    let m = s.match(/^(\d{4})-(\d\d)-(\d\d)/); if (m) return m[0];
    m = s.match(/^(\d\d)\/(\d\d)\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
  };
  const isoBrasilia = (ts) => (ts ? new Date(new Date(ts).getTime() - 3 * 3600000).toISOString().slice(0, 10) : null);
  const N = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  const nomeN = (s) => N(s).replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
  const valido = (n) => n && !/^(N\/A|-+|—)$/.test(String(n).trim());
  const limpo = (t) => String(t || '').replace(/[\u{1F000}-\u{1FAFF}\u{2300}-\u{23FF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 250);

  function achador(pessoas) {
    const lista = pessoas.map((p) => ({ ...p, n: nomeN(p.nome) }));
    return (nome, pref) => {
      const n = nomeN(nome).replace(/^ARMANDO /, 'ARMANO ');
      if (!n) return null;
      let c = lista.filter((p) => p.n === n);
      if (!c.length) { const w = n.split(' '); c = lista.filter((p) => { const pw = p.n.split(' '); return pw[0] === w[0] && w.slice(1).some((x) => x.length > 3 && pw.includes(x)); }); }
      if (c.length > 1 && pref && c.some((p) => p.funcao === pref)) c = c.filter((p) => p.funcao === pref);
      return c[0] || null;
    };
  }

  /*
   * e = { ini, fim, dados (acerto_dados_requisitos), pessoas: [{ funcao, id, nome }] }
   * devolve { itens, porPessoa: { 'MOTORISTA:65': { CONSUMO: n, ... } }, soltos, pendentesGestor }
   */
  function montar(e) {
    const { ini, fim, dados } = e;
    const noPer = (iso) => iso && iso >= ini && iso <= fim;
    const achar = achador(e.pessoas || []);
    const porId = {}; (e.pessoas || []).forEach((p) => (porId[`${p.funcao}:${p.id}`] = p));
    const dec = {}; (dados.decisoes || []).forEach((d) => (dec[d.chave] = d));
    const itens = [];
    const add = (o) => {
      const p = o.pessoa || null;
      const d = dec[o.chave];
      itens.push({ chave: o.chave, requisito: o.requisito, funcao: p ? p.funcao : null, pessoa_id: p ? p.id : null, nome: p ? p.nome : o.nomeApp,
        data: o.data, titulo: o.titulo, detalhe: o.detalhe || '', origem: o.origem, manualId: o.manualId || null,
        padrao: 'CONTA', status: d ? d.status : 'CONTA', decidido: !!d, obs: d ? d.obs : null, alterado_por: d ? d.alterado_por : null, alterado_em: d ? d.alterado_em : null });
    };
    const pref = (f) => (/AJUD/i.test(f || '') ? 'AJUDANTE' : /MOTOR/i.test(f || '') ? 'MOTORISTA' : null);

    // ---- Oc. Operacional
    const ocv = (dados.ocv || []).map((o) => ({ ...o, iso: isoDe(o.data) })).filter((o) => noPer(o.iso));
    const isencao = (o) => /ISENT/.test(N(`${o.causa} ${o.ocorrencia} ${o.acao}`));
    const isencoes = {};
    ocv.filter((o) => N(o.motivo) === 'MOTOR OCIOSO').forEach((o) => {
      const p = achar(o.funcionario, 'MOTORISTA');
      if (isencao(o)) { const k = p ? `${p.funcao}:${p.id}` : nomeN(o.funcionario); (isencoes[k] = isencoes[k] || []).push(`${o.iso.slice(8, 10)}/${o.iso.slice(5, 7)}: ${limpo(o.causa || o.ocorrencia)}`); return; }
      add({ chave: `OCV:${o.id}`, requisito: 'CONSUMO', pessoa: p, nomeApp: o.funcionario, data: o.iso, origem: 'Oc. Operacional',
        titulo: 'Motor ocioso confirmado pela CCO', detalhe: [o.carga && `carga ${o.carga}`, limpo(o.causa)].filter(Boolean).join(' · ') });
    });
    const gestorPendente = (o) => (Array.isArray(o.tratativas) ? o.tratativas : []).some((t) => t && t.area === 'GESTOR' && String(t.status || '').toUpperCase() !== 'CONCLUIDA');
    ocv.filter((o) => !/^(MOTOR OCIOSO|FALTA AJUDANTE|FALTA MOTORISTA|INCONSISTENCIA CHECK LIST)$/.test(N(o.motivo))).forEach((o) => {
      const r = REGRAS_CONDUTA.find((x) => (x.doMotivo ? x.doMotivo.test(N(o.motivo)) : x.texto.test(N(`${o.motivo} ${o.causa} ${o.ocorrencia}`))));
      if (!r) return;
      add({ chave: `OCV:${o.id}`, requisito: r.requisito, pessoa: achar(o.funcionario, pref(o.funcao)), nomeApp: o.funcionario, data: o.iso, origem: 'Oc. Operacional',
        titulo: r.titulo || limpo(o.motivo), detalhe: [limpo(o.ocorrencia || o.causa), gestorPendente(o) ? 'tratativa do gestor pendente' : null].filter(Boolean).join(' · ') });
    });

    // ---- Motor ocioso do rastreador: total do periodo por motorista
    (dados.ocioso || []).forEach((a) => {
      const p = achar(a.motorista, 'MOTORISTA');
      const k = p ? `${p.funcao}:${p.id}` : nomeN(a.motorista);
      add({ chave: `OCIOSO:${p ? k : nomeN(a.motorista)}`, requisito: 'CONSUMO', pessoa: p, nomeApp: a.motorista, data: fim, origem: 'Rastreador (CCO)',
        titulo: `Teve ${a.alertas} ocorrência(s) de motor ocioso no mês`, detalhe: isencoes[k] ? `isenção registrada pela CCO: ${isencoes[k].join(' | ')}` : '' });
    });

    // ---- Checklist e Fusion nao iniciados (1 linha por motorista)
    const viagens = (dados.viagens || []).map((v) => ({ ...v, iso: isoDe(v.data_saida) })).filter((v) => noPer(v.iso) && valido(v.motorista));
    const juntar = (filtro) => {
      const m = new Map();
      viagens.forEach((v) => {
        const qtd = filtro(v); if (!qtd) return;
        const t = m.get(N(v.motorista)) || { nome: v.motorista, conta: 0, justif: 0, cargas: [] };
        if (JUSTIFICADO.test(N(v.observacao))) t.justif += qtd; else { t.conta += qtd; t.cargas.push(v.carga); }
        m.set(N(v.motorista), t);
      });
      return [...m.values()].filter((t) => t.conta);
    };
    juntar((v) => (v.checklist_saida === 'NÃO INICIADO' ? 1 : 0) + (v.checklist_chegada === 'NÃO INICIADO' ? 1 : 0)).forEach((t) => {
      const p = achar(t.nome, 'MOTORISTA');
      add({ chave: `CHECK:${p ? `${p.funcao}:${p.id}` : nomeN(t.nome)}`, requisito: 'MANUTENCAO', pessoa: p, nomeApp: t.nome, data: fim, origem: 'Controle de Viagens',
        titulo: `Deixou de fazer ${t.conta} checklist (saída ou chegada)`, detalhe: [`cargas ${[...new Set(t.cargas)].join(', ')}`, t.justif ? `+${t.justif} justificado(s) sem aparelho/inconsistência, não contado(s)` : null].filter(Boolean).join(' · ') });
    });
    juntar((v) => (v.fusion === 'NÃO INICIADO' ? 1 : 0)).forEach((t) => {
      const p = achar(t.nome, 'MOTORISTA');
      add({ chave: `FUSION:${p ? `${p.funcao}:${p.id}` : nomeN(t.nome)}`, requisito: 'FUSION', pessoa: p, nomeApp: t.nome, data: fim, origem: 'Controle de Viagens',
        titulo: `Deixou de abrir o Fusion em ${t.conta} viagem(ns)`, detalhe: `cargas ${[...new Set(t.cargas)].join(', ')}` });
    });

    // ---- Sinistro
    (dados.sinistros || []).forEach((s) => {
      const p = (s.motorista_id && porId[`MOTORISTA:${s.motorista_id}`]) || achar(s.motorista_nome, 'MOTORISTA');
      add({ chave: `SIN:${s.id}`, requisito: 'SINISTRO', pessoa: p, nomeApp: s.motorista_nome, data: s.data, origem: 'Investigação de Sinistro',
        titulo: `Sinistro ${s.numero || ''}`.trim(), detalhe: [s.responsabilidade != null ? `responsabilidade do motorista: ${s.responsabilidade ? 'sim' : 'não'}` : null, s.status].filter(Boolean).join(' · ') });
    });

    // ---- Prazo Rota (7.15.0): retorno depois da previsao da Escala + tolerancia
    // (parametro PRAZO_ROTA_TOLERANCIA_H, 15 h). Motorista e ajudantes da viagem.
    const tol = Number(e.toleranciaH) > 0 ? Number(e.toleranciaH) : 15;
    const ms = (iso, hora) => {
      const d = isoDe(iso); if (!d) return null;
      const h = String(hora || '').match(/(\d{1,2}):(\d{2})/) || String(iso).match(/T(\d{2}):(\d{2})/);
      return Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), h ? +h[1] : 0, h ? +h[2] : 0);
    };
    const dh = (t) => { const x = new Date(t).toISOString(); return `${x.slice(8, 10)}/${x.slice(5, 7)} ${x.slice(11, 16)}`; };
    (dados.prazo || []).forEach((v) => {
      const prev = ms(v.previsao), ret = ms(v.data_retorno, v.hora_retorno);
      if (prev == null || ret == null) return;
      const atraso = (ret - prev) / 3600000;
      if (atraso <= tol) return;
      const equipe = [[achar(v.motorista, 'MOTORISTA'), v.motorista], [achar(v.ajudante, 'AJUDANTE'), v.ajudante], [achar(v.ajudante_2, 'AJUDANTE'), v.ajudante_2]]
        .filter(([p, n]) => p || valido(n));
      equipe.forEach(([p, n]) => add({ chave: `PRAZO:${v.linha}:${p ? `${p.funcao}:${p.id}` : nomeN(n)}`, requisito: 'PRAZO_ROTA', pessoa: p, nomeApp: n,
        data: isoDe(v.data_escala), origem: 'Escala × Controle de Viagens',
        titulo: `Voltou ${Math.floor(Math.round(atraso * 60) / 60)}h${String(Math.round(atraso * 60) % 60).padStart(2, '0')} depois da previsão · ${limpo(v.rota)}`,
        detalhe: [`carga ${v.carga || '—'}`, `previsto ${dh(prev)}`, `voltou ${dh(ret)}`, `tolerância ${tol} h`, limpo(v.observacao) || null].filter(Boolean).join(' · ') }));
    });

    // ---- Devolucao ERRO MOTORISTA com Desconto Aplicado = SIM
    const pendentesGestor = [];
    (dados.devolucoes || []).forEach((d) => {
      if (d.desconto !== true) { if (String(d.status_gestao || '').startsWith('PENDENTE')) pendentesGestor.push(d.protocolo); return; }
      const eq = d.equipe || {};
      const mot = (d.motorista_id && porId[`MOTORISTA:${d.motorista_id}`]) || achar(eq.motorista, 'MOTORISTA');
      const pessoas = [[mot, eq.motorista || '(motorista)'], [achar(eq.ajudante, 'AJUDANTE'), eq.ajudante], [achar(eq.ajudante_2, 'AJUDANTE'), eq.ajudante_2]]
        .filter(([p, n]) => p || valido(n));
      pessoas.forEach(([p, n]) => add({ chave: `DEV:${d.id}:${p ? `${p.funcao}:${p.id}` : nomeN(n)}`, requisito: 'DEVOLUCAO', pessoa: p, nomeApp: n,
        data: isoBrasilia(d.criado_em), origem: 'Devolução (SAC)', titulo: `${d.protocolo} · carga ${d.carga || '—'}`, detalhe: limpo(d.motivo) }));
    });

    // ---- Lancamentos manuais
    (dados.manuais || []).forEach((m) => {
      const p = porId[`${m.funcao}:${m.pessoa_id}`] || { funcao: m.funcao, id: m.pessoa_id, nome: `${m.funcao} ${m.pessoa_id}` };
      add({ chave: `MANUAL:${m.id}`, requisito: m.requisito, pessoa: p, nomeApp: p.nome, data: m.data || isoBrasilia(m.criado_em), origem: `Lançado por ${m.criado_por || '—'}`,
        titulo: m.descricao, detalhe: '', manualId: m.id });
    });

    const porPessoa = {};
    for (const it of itens) {
      if (!it.funcao || it.status !== 'CONTA') continue;
      const k = `${it.funcao}:${it.pessoa_id}`;
      (porPessoa[k] = porPessoa[k] || {})[it.requisito] = ((porPessoa[k] || {})[it.requisito] || 0) + 1;
    }
    itens.sort((a, b) => String(a.nome).localeCompare(String(b.nome)) || a.requisito.localeCompare(b.requisito) || String(a.data).localeCompare(String(b.data)));
    return { itens, porPessoa, soltos: itens.filter((i) => !i.funcao), pendentesGestor };
  }

  /*
   * Quem aparece no Controle de Viagens do periodo e nao tem nenhuma carga no
   * WinThor (novato ainda sem codigo, ou troca lancada no codigo de outro).
   * e = { ini, fim, viagens, pessoas: [{ funcao, id, nome }], comCarga: Set(MOTORISTA:65) }
   * devolve [{ funcao, id, nome, viagens, cargas: [...] }]
   */
  function semCargaWinthor(e) {
    const achar = achador(e.pessoas || []);
    const m = new Map();
    (e.viagens || []).forEach((v) => {
      const iso = isoDe(v.data_saida); if (!iso || iso < e.ini || iso > e.fim) return;
      [[v.motorista, 'MOTORISTA'], [v.ajudante, 'AJUDANTE'], [v.ajudante_2, 'AJUDANTE']].forEach(([n, fn]) => {
        if (!valido(n)) return;
        const p = achar(n, fn); if (!p || p.funcao !== fn) return;
        const k = `${p.funcao}:${p.id}`; if (e.comCarga && e.comCarga.has(k)) return;
        const t = m.get(k) || { funcao: p.funcao, id: p.id, nome: p.nome, viagens: 0, cargas: [] };
        t.viagens += 1; if (v.carga) t.cargas.push(v.carga); m.set(k, t);
      });
    });
    return [...m.values()].sort((a, b) => a.nome.localeCompare(b.nome));
  }

  return { montar, ROTULO, semCargaWinthor };
});
