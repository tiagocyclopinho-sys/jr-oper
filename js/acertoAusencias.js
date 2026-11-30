/*
 * Acerto - FOLGAS E FALTAS (28/11/2026, 7.13.0).
 * UMD: window.AcertoAusencias na pagina /acerto; require() nos testes.
 *
 * Mesma regra do gerador da planilha (tools/gerar_planilha_requisitos.js,
 * regras do Tiago de 26/11/2026):
 *   - falta = Oc. Operacional com motivo FALTA MOTORISTA / FALTA AJUDANTE;
 *   - dias da falta = dias da viagem perdida (saida -> retorno, achada pela
 *     carga), so ate a vespera da proxima viagem em que a pessoa saiu; sem a
 *     viagem = 1 dia; dia ja contado (folga ou outra falta) nao conta de novo;
 *   - folga = Escala -> Folgas (sem NEGADO/CANCELADO), cortada no periodo 26 -> 25;
 *     conta os dias, mas NAO gera Prazo Rota/Pontualidade; os dias da folga sao
 *     contados antes dos da falta;
 *   - falta lancada em dia de folga aprovada vale como a folga (0 dia, sem requisito);
 *   - padrao: falta DESCONTADO; folga = tratamento da Escala (ABONADO) ou DESCONTADO.
 * O Victor troca para ABONADO / DESCONTADO na aba Folgas e Faltas do /acerto.
 */
(function (raiz, fabrica) {
  if (typeof module === 'object' && module.exports) module.exports = fabrica();
  else raiz.AcertoAusencias = fabrica();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const isoDe = (v) => {
    const s = String(v || '');
    let m = s.match(/^(\d{4})-(\d\d)-(\d\d)/); if (m) return m[0];
    m = s.match(/^(\d\d)\/(\d\d)\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
  };
  const diaMais = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const diasEntre = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  const ddmm = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '');
  const nomeN = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
  const chaveCarga = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '');
  const numerosCarga = (c) => String(c || '').match(/\d{4,6}/g) || [];

  // Nome do app -> pessoa do cadastro: igual, ou mesmo 1o nome + outra parte (ARMANDO = ARMANO tambem).
  function achador(pessoas) {
    const lista = pessoas.map((p) => ({ ...p, n: nomeN(p.nome) }));
    return (nome, funcaoPreferida) => {
      const n = nomeN(nome).replace(/^ARMANDO /, 'ARMANO ');
      if (!n) return null;
      let c = lista.filter((p) => p.n === n);
      if (!c.length) {
        const w = n.split(' ');
        c = lista.filter((p) => { const pw = p.n.split(' '); return pw[0] === w[0] && w.slice(1).some((x) => x.length > 3 && pw.includes(x)); });
      }
      if (c.length > 1 && funcaoPreferida) c = c.filter((p) => p.funcao === funcaoPreferida).length ? c.filter((p) => p.funcao === funcaoPreferida) : c;
      return c.length ? c[0] : null;
    };
  }

  /*
   * e = { ini, fim, faltas, folgas, viagens, pessoas: [{ funcao, id, nome }], decisoes: [{ origem, status, obs, ... }] }
   * devolve { itens: [...], porPessoa: { 'MOTORISTA:65': { descontados, abonados, faltasDescontadas, faltasAbonadas } }, soltos: [...] }
   */
  function calcular(e) {
    const { ini, fim } = e;
    const achar = achador(e.pessoas || []);
    const viagens = (e.viagens || []).map((v) => ({ ...v, iso: isoDe(v.data_saida), ret: isoDe(v.data_retorno) })).filter((v) => v.iso);
    const decisao = {}; (e.decisoes || []).forEach((d) => (decisao[d.origem] = d));

    const folgas = (e.folgas || []).map((f) => {
      const tipoPref = /AJUD/i.test(f.colaborador_tipo || '') ? 'AJUDANTE' : /MOTOR/i.test(f.colaborador_tipo || '') ? 'MOTORISTA' : null;
      const p = achar(f.colaborador_nome, tipoPref);
      const de = f.data_inicio < ini ? ini : f.data_inicio, ate = f.data_fim > fim ? fim : f.data_fim;
      return { origem: `FOLGA:${f.id}`, tipo: 'FOLGA', pessoa: p, nomeApp: f.colaborador_nome, data: f.data_inicio, inicio: de, fim: ate,
        dias: diasEntre(de, ate) + 1, categoria: f.categoria || 'FOLGA', detalhe: [f.motivo, f.aprovado_por ? `aprovado por ${f.aprovado_por}` : null,
          f.data_inicio !== de || f.data_fim !== ate ? `folga de ${ddmm(f.data_inicio)} a ${ddmm(f.data_fim)} (cortada no período)` : null].filter(Boolean).join(' · '),
        padrao: String(f.tratamento || '').toUpperCase() === 'ABONADO' ? 'ABONADO' : 'DESCONTADO', bruto: f };
    });

    const faltasApp = (e.faltas || []).map((o) => ({ ...o, iso: isoDe(o.data) })).filter((o) => o.iso && o.iso >= ini && o.iso <= fim)
      .sort((a, b) => a.iso.localeCompare(b.iso));
    const viagemDaFalta = (o) => {
      const nums = numerosCarga(o.carga);
      const perto = viagens.filter((v) => Math.abs(diasEntre(v.iso, o.iso)) <= 1);
      return perto.find((v) => chaveCarga(v.carga) === chaveCarga(o.carga))
        || (nums.length ? perto.find((v) => numerosCarga(v.carga).some((n) => nums.includes(n))) : null) || null;
    };
    const faltas = faltasApp.map((o) => {
      const pref = /AJUDANTE/i.test(o.motivo) ? 'AJUDANTE' : 'MOTORISTA';
      return { origem: `FALTA:${o.id}`, tipo: 'FALTA', pessoa: achar(o.funcionario, pref), nomeApp: o.funcionario, data: o.iso,
        categoria: String(o.motivo || '').toUpperCase(), viagem: viagemDaFalta(o), causa: o.causa, carga: o.carga, padrao: 'DESCONTADO', bruto: o };
    });

    // dias ja contados por pessoa: primeiro folgas, depois faltas
    const contados = new Map();
    const chaveP = (it) => (it.pessoa ? `${it.pessoa.funcao}:${it.pessoa.id}` : `?:${nomeN(it.nomeApp)}`);
    const marcar = (k, de, ate) => { const s = contados.get(k) || new Set(); for (let d = de; d <= ate; d = diaMais(d, 1)) s.add(d); contados.set(k, s); };
    const contado = (k, d) => (contados.get(k) || new Set()).has(d);
    folgas.forEach((f) => marcar(chaveP(f), f.inicio, f.fim));
    const perdidas = new Map();
    faltas.forEach((o) => o.viagem && perdidas.set(chaveP(o), [...(perdidas.get(chaveP(o)) || []), o.viagem]));
    const nomePessoa = (o) => nomeN(o.pessoa ? o.pessoa.nome : o.nomeApp);

    faltas.forEach((o) => {
      const k = chaveP(o);
      const folga = folgas.find((f) => chaveP(f) === k && f.bruto.data_inicio <= o.data && f.bruto.data_fim >= o.data);
      if (folga) {
        o.coberta = true; o.inicio = o.fim = o.data; o.dias = 0;
        o.detalhe = `dia de folga aprovada (${folga.categoria} de ${ddmm(folga.bruto.data_inicio)} a ${ddmm(folga.bruto.data_fim)}): conta só como folga, sem Prazo Rota/Pontualidade`;
        return;
      }
      const retorno = o.viagem && o.viagem.ret;
      let ate = retorno && retorno >= o.data ? retorno : o.data;
      const alvo = nomePessoa(o);
      const proxima = viagens.filter((v) => v.iso > o.data && !(perdidas.get(k) || []).includes(v)
        && [v.motorista, v.ajudante, v.ajudante_2].some((n) => nomeN(n) === alvo)).reduce((m, v) => (!m || v.iso < m ? v.iso : m), null);
      if (proxima && proxima <= ate) ate = diaMais(proxima, -1);
      if (ate > fim) ate = fim;
      let de = o.data;
      while (de <= ate && contado(k, de)) de = diaMais(de, 1);
      let ult = de;
      while (ult < ate && !contado(k, diaMais(ult, 1))) ult = diaMais(ult, 1);
      o.inicio = de; o.fim = ult;
      o.dias = de <= ate ? diasEntre(de, ult) + 1 : 0;
      if (o.dias) marcar(k, de, ult);
      o.detalhe = [!o.viagem ? '1 dia (viagem da carga não encontrada no Controle de Viagens)'
        : !retorno ? `viagem ${o.viagem.carga} sem data de retorno`
          : !o.dias ? `dias já contados em outra falta ou folga (viagem ${o.viagem.carga})`
            : `viagem ${o.viagem.carga} de ${ddmm(o.viagem.iso)} a ${ddmm(retorno)}${proxima && diaMais(proxima, -1) < retorno ? `, saiu em outra viagem em ${ddmm(proxima)}` : ''}`,
      o.causa].filter(Boolean).join(' · ');
    });

    const itens = [...folgas, ...faltas].map((it) => {
      const d = decisao[it.origem];
      const status = d ? d.status : it.padrao;
      return { origem: it.origem, tipo: it.tipo, funcao: it.pessoa ? it.pessoa.funcao : null, pessoa_id: it.pessoa ? it.pessoa.id : null,
        nome: it.pessoa ? it.pessoa.nome : it.nomeApp, nomeApp: it.nomeApp, data: it.data, inicio: it.inicio, fim: it.fim, dias: it.dias || 0,
        categoria: it.categoria, detalhe: it.detalhe || '', coberta: !!it.coberta, padrao: it.padrao, status, decidido: !!d,
        obs: d ? d.obs : null, alterado_por: d ? d.alterado_por : null, alterado_em: d ? d.alterado_em : null };
    }).sort((a, b) => String(a.nome).localeCompare(String(b.nome)) || String(a.inicio || a.data).localeCompare(String(b.inicio || b.data)));

    const porPessoa = {};
    for (const it of itens) {
      if (!it.funcao) continue;
      const k = `${it.funcao}:${it.pessoa_id}`;
      const p = porPessoa[k] || (porPessoa[k] = { descontados: 0, abonados: 0, faltasDescontadas: 0, faltasAbonadas: 0 });
      if (it.status === 'DESCONTADO') p.descontados += it.dias; else p.abonados += it.dias;
      if (it.tipo === 'FALTA' && !it.coberta) { if (it.status === 'DESCONTADO') p.faltasDescontadas++; else p.faltasAbonadas++; }
    }
    return { itens, porPessoa, soltos: itens.filter((i) => !i.funcao) };
  }

  return { calcular, isoDe };
});
