// =============================================================================
// PLANO DE AÇÃO — Visão Geral → Plano de Ação
// v7.9.0 (migration 84) · v7.19.0 padrão da gerência (migration 98)
// v7.20.0 (migration 99): um plano por linha com itens; sem ficha
// =============================================================================
// O relatório é o da gerência ("Plano Ação - Filial Palmas.xlsx"): uma folha
// por filial, SEQ | O QUE FAZER | POR QUE | COMO FAZER | QUEM | Prev | Real |
// Status | Observação. O gerente não aceita formato diferente — não mudar o
// layout da tabela, da impressão nem do Excel sem o Tiago.
//
// 7.20.0 (Tiago, 04/12/2026):
//   - Um plano (uma linha) por assunto — ex.: um por veículo — e dentro dele
//     os ITENS do que precisa ser feito (multi-item). O QUE FAZER = título +
//     "1 - item"; COMO FAZER = "1 - como - OK" quando o item está feito.
//   - Sem detalhamento: a ficha com etapas, linha do tempo e fotos saiu. Clicar
//     na linha abre o próprio cadastro do plano. As tabelas pa_etapas e
//     pa_eventos continuam no banco (pa_eventos ainda recebe criação/edição).
//   - Na TELA, o resumo Executado/Andamento/Pendente e o lema saíram da
//     tabela e viraram cards no visual do sistema. Impressão e Excel continuam
//     iguais à planilha (com o resumo), que é o que a gerência recebe.
//
// Status AUTOMÁTICO, como a fórmula da planilha:
//   Real preenchido → Executado; Prev = hoje → Vencendo; Prev < hoje →
//   Pendente; senão Andamento. No resumo impresso, Vencendo soma em Andamento.
//
// Mesmo modelo do Cross Palmas: lê da nuvem quando a tela abre (relê a cada
// 2 min) e grava direto no PostgREST, fora do cloudStore e do localStorage.
// =============================================================================

window._pa = window._pa || {
  acoes: null,
  carregando: false, carregadoEm: 0, erro: '',
  filtros: { campoData: 'prazo', de: '', ate: '', status: '', resp: '', busca: '', filial: '' },
  form: { env: [], itens: [] },
  ultimaFilial: '',
  ocupado: false
};

const PA_LOGO = './public/logo_jr_verde.png';
const PA_BTN = 'px-3 py-1.5 rounded font-bold text-xs shadow transition';
const PA_INPUT = 'bg-slate-800 border border-slate-700 text-white rounded p-1.5 text-xs w-full';
const PA_FILIAIS = { ARAGUAINA: 'ARAGUAÍNA', PALMAS: 'PALMAS' };
const PA_ORDEM_FILIAIS = ['PALMAS', 'ARAGUAINA'];
const PA_GER = {
  EXECUTADO: { label: 'Executado', bg: '#00FF00', xls: 'FF00FF00', cor: '#000', card: 'bg-emerald-950 text-emerald-300 border-emerald-700' },
  ANDAMENTO: { label: 'Andamento', bg: '#FFFF00', xls: 'FFFFFF00', cor: '#000', card: 'bg-amber-950 text-amber-200 border-amber-700' },
  VENCENDO:  { label: 'Vencendo',  bg: '#FFC000', xls: 'FFFFC000', cor: '#000', card: 'bg-orange-950 text-orange-300 border-orange-700' },
  PENDENTE:  { label: 'Pendente',  bg: '#FF0000', xls: 'FFFF0000', cor: '#000', card: 'bg-red-950 text-red-300 border-red-700' }
};
const PA_ORDEM_GER = ['EXECUTADO', 'ANDAMENTO', 'VENCENDO', 'PENDENTE'];
const PA_LEMA = ['Simplicidade nas Ações', 'Disciplina no Check', 'Foco no Resultado'];

// -----------------------------------------------------------------------------
// UTILITÁRIOS
// -----------------------------------------------------------------------------
function paEsc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function paNorm(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
}
function paUsuario() {
  return (typeof db !== 'undefined' && db.currentUser && db.currentUser.nome) ? db.currentUser.nome : 'SISTEMA';
}
function paHoje() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function paAgora() {
  return (typeof agoraIsoBrasilia === 'function') ? agoraIsoBrasilia() : new Date().toISOString();
}
function paNovoId() {
  return (typeof db !== 'undefined' && typeof db.gerarIdUnico === 'function') ? db.gerarIdUnico() : Date.now() * 100 + Math.floor(Math.random() * 100);
}
function paData(iso) {
  if (!iso) return '';
  const s = String(iso).slice(0, 10).split('-');
  return s.length === 3 ? `${s[2]}/${s[1]}/${s[0]}` : String(iso);
}
function paDataCurta(iso) {
  const d = paData(iso);
  return d ? d.slice(0, 6) + d.slice(8) : '';
}
function paDataHora(iso) {
  if (!iso) return '';
  const s = String(iso).replace(' ', 'T');
  return `${paData(s)} ${s.slice(11, 16)}`;
}
function paAcao(id) {
  return (window._pa.acoes || []).find(a => String(a.id) === String(id));
}
function paStatusGer(a) {
  if (!a) return 'ANDAMENTO';
  if (a.data_realizada || a.status === 'REALIZADA') return 'EXECUTADO';
  const p = a.prazo ? String(a.prazo).slice(0, 10) : '';
  if (p && p === paHoje()) return 'VENCENDO';
  if (p && p < paHoje()) return 'PENDENTE';
  return 'ANDAMENTO';
}
function paFilial(a) { return (a && PA_FILIAIS[a.filial]) ? a.filial : 'ARAGUAINA'; }
// SEQ da planilha: ordem de criação dentro da filial (número não muda com filtro).
function paSeq(a) {
  if (!a || !a.numero) return '';
  const fil = paFilial(a);
  const n = (window._pa.acoes || []).filter(x => !x.is_deleted && x.status !== 'CANCELADA' && paFilial(x) === fil && x.numero && Number(x.numero) <= Number(a.numero)).length;
  return String(n).padStart(2, '0');
}
function paEnvolvidos(a) {
  const l = Array.isArray(a && a.envolvidos) ? a.envolvidos : [];
  return l.map(n => String(n || '').trim()).filter(Boolean);
}
// Coluna QUEM: responsável + envolvidos, sem repetir.
function paQuem(a) {
  const out = [];
  [a && a.responsavel_nome].concat(paEnvolvidos(a)).forEach(n => {
    if (n && !out.some(x => paNorm(x) === paNorm(n))) out.push(String(n).trim());
  });
  return out;
}
function paItens(a) {
  const l = Array.isArray(a && a.itens) ? a.itens : [];
  return l.filter(it => it && (String(it.o_que || '').trim() || String(it.como || '').trim()));
}
// Linhas das colunas O QUE FAZER e COMO FAZER (o título vai à parte).
function paLinhasOque(a) {
  return paItens(a).map((it, i) => `${i + 1} - ${String(it.o_que || '').trim()}`);
}
function paLinhasComo(a) {
  const out = [];
  if (String(a.descricao || '').trim()) out.push(String(a.descricao).trim());
  paItens(a).forEach((it, i) => {
    const como = String(it.como || '').trim();
    if (como || it.feito) out.push(`${i + 1} - ${como || String(it.o_que || '').trim()}${it.feito ? ' - OK' : ''}`);
  });
  return out;
}
function paResumoGer(lista) {
  const c = { EXECUTADO: 0, ANDAMENTO: 0, VENCENDO: 0, PENDENTE: 0 };
  lista.forEach(a => { c[paStatusGer(a)]++; });
  const total = lista.length;
  const pct = n => total ? Math.round(n * 100 / total) : 0;
  return { c, total, pct };
}
function paUsuariosAtivos() {
  const us = (typeof db !== 'undefined' && db.getUsuarios) ? db.getUsuarios() : [];
  return us.filter(u => u && u.nome && u.ativo !== false && !u.is_deleted)
    .sort((a, b) => String(a.nome).localeCompare(String(b.nome)));
}
function paResolverUsuario(nome) {
  const alvo = paNorm(String(nome || '').split('(')[0]);
  if (!alvo) return null;
  return paUsuariosAtivos().find(u => paNorm(String(u.nome).split('(')[0]) === alvo) || null;
}
function paNomePessoa(v) {
  const u = paResolverUsuario(v);
  return u ? String(u.nome).split('(')[0].trim().toUpperCase() : String(v || '').trim().toUpperCase();
}
function paPessoasConhecidas() {
  const set = new Map();
  const add = n => { const k = paNorm(n); if (k && !set.has(k)) set.set(k, String(n).toUpperCase().trim()); };
  paUsuariosAtivos().forEach(u => add(String(u.nome).split('(')[0]));
  (window._pa.acoes || []).forEach(a => paQuem(a).forEach(add));
  return Array.from(set.values()).sort();
}

// -----------------------------------------------------------------------------
// NUVEM
// -----------------------------------------------------------------------------
function paCfg() {
  const cs = window.cloudStore;
  if (!cs || !cs.isConfigured()) throw new Error('Sem conexão com a nuvem configurada neste aparelho.');
  return cs;
}
async function paLerTabela(tabela, query) {
  const cs = paCfg();
  const resp = await fetch(`${cs.config.url}/rest/v1/${tabela}?${query}`, { headers: cs._headers() });
  if (!resp.ok) throw new Error(`Não foi possível ler ${tabela} (${resp.status}). Confira a rede.`);
  return resp.json();
}
async function paCarregar(forcar = false) {
  const st = window._pa;
  if (st.carregando) return;
  if (!forcar && st.acoes && (Date.now() - st.carregadoEm) < 60000) return;
  st.carregando = true; st.erro = '';
  try {
    st.acoes = await paLerTabela('pa_acoes', 'select=*&is_deleted=is.false&order=numero.asc&limit=5000');
  } catch (e) {
    st.erro = e.message || String(e);
    st.acoes = st.acoes || [];
  } finally {
    st.carregadoEm = Date.now();
    st.carregando = false;
    // não redesenha por cima do cadastro aberto
    if (typeof renderApp === 'function' && !document.getElementById('pa-form')) renderApp();
  }
}
window.paCarregar = paCarregar;
function paGarantirDados() {
  const st = window._pa;
  if (st.carregando) return;
  if (!st.acoes || (Date.now() - st.carregadoEm) > 120000) paCarregar(true);
}
async function paGravar(tabela, registro) {
  const cs = paCfg();
  const corpo = {};
  Object.keys(registro).forEach(k => {
    if (k.charAt(0) === '_') return;
    const v = registro[k];
    corpo[k] = (v === undefined || v === '') ? null : v;
  });
  const resp = await fetch(`${cs.config.url}/rest/v1/${tabela}`, {
    method: 'POST',
    headers: cs._headers({ 'Prefer': 'resolution=merge-duplicates,return=representation' }),
    body: JSON.stringify(corpo)
  });
  if (!resp.ok) throw new Error(`A nuvem recusou a gravação (${resp.status}): ${(await resp.text()).slice(0, 200)}`);
  const out = await resp.json();
  return Array.isArray(out) ? out[0] : out;
}
async function paEvento(acaoId, tipo, extra) {
  // histórico só no banco (a tela não mostra mais a linha do tempo)
  try {
    await paGravar('pa_eventos', Object.assign({ id: paNovoId(), acao_id: acaoId, tipo, autor: paUsuario(), criado_em: paAgora(), fotos_paths: [] }, extra || {}));
  } catch (e) { console.warn('[Plano de Ação] histórico não gravou:', e.message || e); }
}
async function paSalvarAcao(a) {
  a.atualizado_por = paUsuario();
  a.atualizado_em = paAgora();
  const copia = Object.assign({}, a);
  if (!copia.numero) delete copia.numero; // o banco gera
  const salvo = await paGravar('pa_acoes', copia);
  const l = window._pa.acoes;
  const i = l.findIndex(x => String(x.id) === String(salvo.id));
  if (salvo.is_deleted) { if (i >= 0) l.splice(i, 1); }
  else if (i >= 0) l[i] = salvo; else l.push(salvo);
  return salvo;
}
async function paExecutar(fn, msgOk) {
  const st = window._pa;
  if (st.ocupado) return;
  st.ocupado = true;
  try {
    const r = await fn();
    if (msgOk) showToast(msgOk);
    return r;
  } catch (e) {
    alert('❌ ' + (e.message || e));
  } finally {
    st.ocupado = false;
    if (typeof renderApp === 'function' && !document.getElementById('pa-form')) renderApp();
  }
}

// -----------------------------------------------------------------------------
// FILTROS
// -----------------------------------------------------------------------------
function paFiltrar(ignorarStatus) {
  const st = window._pa;
  const f = st.filtros;
  const busca = paNorm(f.busca);
  return (st.acoes || []).filter(a => {
    if (a.is_deleted || a.status === 'CANCELADA') return false;
    if (f.filial && paFilial(a) !== f.filial) return false;
    if (!ignorarStatus && f.status && paStatusGer(a) !== f.status) return false;
    if (f.resp && !paQuem(a).some(n => paNorm(n) === f.resp)) return false;
    if (f.de || f.ate) {
      const d = a[f.campoData] ? String(a[f.campoData]).slice(0, 10) : '';
      if (!d) return false;
      if (f.de && d < f.de) return false;
      if (f.ate && d > f.ate) return false;
    }
    if (busca) {
      const txt = paNorm([a.acao, a.por_que, a.descricao, a.observacao].concat(paQuem(a), paItens(a).map(it => `${it.o_que} ${it.como}`)).join(' '));
      if (!txt.includes(busca)) return false;
    }
    return true;
  }).sort((x, y) => PA_ORDEM_FILIAIS.indexOf(paFilial(x)) - PA_ORDEM_FILIAIS.indexOf(paFilial(y)) || (Number(x.numero) || 0) - (Number(y.numero) || 0));
}
function paTextoFiltros() {
  const f = window._pa.filtros;
  const partes = [];
  if (f.filial) partes.push(`Filial: ${PA_FILIAIS[f.filial]}`);
  if (f.de || f.ate) partes.push(`${f.campoData === 'prazo' ? 'Prev' : 'Real'}: ${f.de ? paData(f.de) : '…'} a ${f.ate ? paData(f.ate) : '…'}`);
  if (f.status) partes.push(`Status: ${PA_GER[f.status].label}`);
  if (f.resp) partes.push(`Quem: ${f.resp}`);
  if (f.busca) partes.push(`Busca: "${f.busca}"`);
  return partes.length ? partes.join(' · ') : 'Sem filtros';
}
function paSetFiltro(campo, valor) { window._pa.filtros[campo] = valor; renderApp(); }
window.paSetFiltro = paSetFiltro;
function paAlternarFiltro(campo, valor) {
  const f = window._pa.filtros;
  f[campo] = (f[campo] === valor) ? '' : valor;
  renderApp();
}
window.paAlternarFiltro = paAlternarFiltro;
function paLimparFiltros() {
  window._pa.filtros = { campoData: 'prazo', de: '', ate: '', status: '', resp: '', busca: '', filial: '' };
  renderApp();
}
window.paLimparFiltros = paLimparFiltros;
function paFiliaisDoRelatorio(lista) {
  const f = window._pa.filtros.filial;
  if (f) return [f];
  const l = PA_ORDEM_FILIAIS.filter(k => lista.some(a => paFilial(a) === k));
  return l.length ? l : PA_ORDEM_FILIAIS.slice();
}

// -----------------------------------------------------------------------------
// TABELA DA GERÊNCIA — mesmo HTML na tela e na impressão
// -----------------------------------------------------------------------------
// Larguras da planilha: SEQ 5 | O QUE 32 | POR QUE 29,5 | COMO 42 | QUEM 16 |
// Prev 8 | Real 8 | Status 14,5 | Observação 29,5.
const PA_COLS_GER = [5, 32, 29.5, 42, 16, 8.2, 8.2, 14.5, 29.5];
function paBlocoGerencia(filial, acoes, opc) {
  opc = opc || {};
  const tela = !!opc.tela;
  const comResumo = !tela; // na tela o resumo vai para os cards
  const r = paResumoGer(acoes);
  const B = 'border:1px solid #000;';
  const cab = 'background:#D6DCE4;font-family:\'Times New Roman\',serif;font-weight:bold;text-align:center;vertical-align:middle;' + B;
  const txt = 'font-family:Calibri,Arial,sans-serif;font-size:1.1em;text-align:left;vertical-align:middle;white-space:pre-wrap;padding:4px 6px;' + B;
  const ctr = 'font-family:\'Times New Roman\',serif;text-align:center;vertical-align:middle;white-space:pre-wrap;padding:3px;' + B;
  const linhaRes = (k, rotulo, bg) => {
    const q = k === 'ANDAMENTO' ? r.c.ANDAMENTO + r.c.VENCENDO : (k ? r.c[k] : r.total);
    const p = k ? r.pct(q) : (r.total ? 100 : 0);
    return `<td style="${ctr}font-weight:bold">${p}%</td><td style="${ctr}">${q}</td><td style="${ctr}${bg ? 'background:' + bg + ';' : ''}">${rotulo}</td>`;
  };
  const titulo = `<div style="display:flex;align-items:center;gap:12px">
      <img src="${paEsc(opc.logo || PA_LOGO)}" style="height:${tela ? 48 : 54}px;flex-shrink:0" alt="JR">
      <div style="flex:1;text-align:center;font-family:'Arial Black','Aptos Black',Arial,sans-serif;font-weight:900;font-size:22px;color:#002060">PLANO DE AÇÃO - ${paEsc(PA_FILIAIS[filial])}</div>
    </div>`;
  const topo = comResumo ? `
    <tr>
      <td colspan="5" rowspan="4" style="${B}vertical-align:middle;padding:4px 8px">${titulo}</td>
      ${linhaRes('EXECUTADO', 'Executado', '#3AFA06')}
      <td rowspan="4" style="${B}text-align:center;vertical-align:middle;font-family:'Arial Black','Aptos Black',Arial,sans-serif;font-weight:900;color:#C00000;font-size:1.05em;line-height:1.5">${PA_LEMA.map(paEsc).join('<br>')}</td>
    </tr>
    <tr>${linhaRes('ANDAMENTO', 'Andamento', '#FFFFC1')}</tr>
    <tr>${linhaRes('PENDENTE', 'Pendente', '#FF0000')}</tr>
    <tr>${linhaRes('', 'TOTAL', '')}</tr>` : `
    <tr><td colspan="9" style="${B}vertical-align:middle;padding:4px 8px">${titulo}</td></tr>`;
  const linhas = acoes.map(a => {
    const g = PA_GER[paStatusGer(a)];
    const itens = paLinhasOque(a);
    const oque = `<b>${paEsc(a.acao)}</b>${itens.length ? '\n' + itens.map(paEsc).join('\n') : ''}`;
    const clique = tela ? ` onclick="paAbrirFormAcao(${Number(a.id)})" style="cursor:pointer" onmouseover="this.style.background='#F2F6FC'" onmouseout="this.style.background=''" title="Clique para editar"` : '';
    return `<tr class="evitar"${clique}>
      <td style="${ctr}font-size:1.1em">${paSeq(a)}</td>
      <td style="${txt}">${oque}</td>
      <td style="${txt}font-family:'Times New Roman',serif;font-size:1em">${paEsc(a.por_que || '')}</td>
      <td style="${txt}">${paLinhasComo(a).map(paEsc).join('\n')}</td>
      <td style="${ctr}">${paQuem(a).map(paEsc).join('<br>')}</td>
      <td style="${ctr}font-size:.92em">${paDataCurta(a.prazo)}</td>
      <td style="${ctr}font-size:.92em">${paDataCurta(a.data_realizada)}</td>
      <td style="${ctr}font-size:.8em;background:${g.bg};color:${g.cor}">${g.label}</td>
      <td style="${ctr}font-size:1.05em;font-weight:bold;color:#00B050">${paEsc(a.observacao || '')}</td>
    </tr>`;
  }).join('');
  const vazio = `<tr><td colspan="9" style="${ctr}color:#777;padding:14px">Nenhum plano desta filial com os filtros atuais.</td></tr>`;
  return `<table class="pa-planilha no-auto-sort" style="border-collapse:collapse;width:100%;table-layout:fixed;background:#fff;color:#000;font-size:${tela ? '12px' : '10px'}">
    <colgroup>${PA_COLS_GER.map(w => `<col style="width:${(w * 100 / PA_COLS_GER.reduce((x, y) => x + y, 0)).toFixed(2)}%">`).join('')}</colgroup>
    <thead>
      ${topo}
      <tr>
        <th rowspan="2" style="${cab}font-size:1.05em">SEQ</th>
        <th rowspan="2" style="${cab}font-size:1.2em">O QUE FAZER</th>
        <th rowspan="2" style="${cab}font-size:1.2em">POR QUE</th>
        <th rowspan="2" style="${cab}font-size:1.2em">COMO FAZER</th>
        <th rowspan="2" style="${cab}font-size:1.2em">QUEM<br><span style="font-size:.85em">Envolvidos</span></th>
        <th colspan="2" style="${cab}font-size:1.2em">Prazos</th>
        <th rowspan="2" style="${cab}font-size:1.05em">Status</th>
        <th rowspan="2" style="${cab}font-size:1.2em">Observação</th>
      </tr>
      <tr><th style="${cab}font-size:1.1em">Prev</th><th style="${cab}font-size:1.1em">Real</th></tr>
    </thead>
    <tbody>${linhas || vazio}</tbody>
  </table>`;
}

// -----------------------------------------------------------------------------
// TELA (7.21.0): mesmas colunas da planilha, mas no visual do sistema. A cara
// de planilha fica só na impressão e no Excel (paBlocoGerencia/paAbaGerencia).
// -----------------------------------------------------------------------------
const PA_SELO_GER = {
  EXECUTADO: 'bg-emerald-950 text-emerald-300 border-emerald-700',
  ANDAMENTO: 'bg-amber-950 text-amber-200 border-amber-700',
  VENCENDO:  'bg-orange-950 text-orange-300 border-orange-700',
  PENDENTE:  'bg-red-950 text-red-300 border-red-700'
};
const PA_BARRA_GER = { EXECUTADO: 'border-l-emerald-500', ANDAMENTO: 'border-l-amber-400', VENCENDO: 'border-l-orange-500', PENDENTE: 'border-l-red-500' };
// Texto longo na tela: mostra 4 linhas e "ver mais" (clique não abre o cadastro).
// Larguras fixas (table-layout:fixed) para uma coluna não espremer as outras.
function paTextoLongo(id, campo, texto, cls) {
  const t = String(texto || '').trim();
  if (!t) return '';
  const chave = id + ':' + campo;
  const aberto = !!(window._pa.abertos || {})[chave];
  const longo = t.length > 160 || t.split('\n').length > 4;
  const corte = longo && !aberto ? 'display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;' : '';
  return `<div class="${cls} whitespace-pre-wrap break-words" style="${corte}">${paEsc(t)}</div>${longo ? `<button onclick="event.stopPropagation();paAlternarTexto('${chave}')" class="text-[10px] font-bold text-sky-400 hover:text-sky-300 mt-0.5">${aberto ? '▴ ver menos' : '▾ ver mais'}</button>` : ''}`;
}
function paAlternarTexto(chave) {
  const st = window._pa;
  st.abertos = st.abertos || {};
  st.abertos[chave] = !st.abertos[chave];
  renderApp();
}
window.paAlternarTexto = paAlternarTexto;

// 7.22.0: status direto na linha. O status continua automático pelo Real
// (como a planilha); "Executar" grava o Real e "Reabrir" limpa.
async function paMarcarExecutado(id, ev) {
  if (ev) ev.stopPropagation();
  const a0 = paAcao(id);
  if (!a0) return;
  const d = (prompt(`Executado em (dd/mm/aaaa):\n${a0.acao}`, paData(paHoje())) || '').trim();
  if (!d) return;
  const m = d.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) { alert('Data inválida. Use dd/mm/aaaa.'); return; }
  const real = `${m[3]}-${m[2]}-${m[1]}`;
  await paExecutar(async () => {
    const salvo = await paSalvarAcao(Object.assign({}, a0, { data_realizada: real, status: 'REALIZADA' }));
    await paEvento(salvo.id, 'STATUS', { de: a0.status, para: 'REALIZADA', texto: `Executado em ${paData(real)}` });
  }, '✅ Marcado como Executado.');
}
window.paMarcarExecutado = paMarcarExecutado;
async function paReabrir(id, ev) {
  if (ev) ev.stopPropagation();
  const a0 = paAcao(id);
  if (!a0 || !confirm(`Reabrir "${a0.acao}"? A data Real (${paData(a0.data_realizada)}) será apagada e o status volta a ser calculado pelo prazo.`)) return;
  await paExecutar(async () => {
    const salvo = await paSalvarAcao(Object.assign({}, a0, { data_realizada: null, status: 'EM_ANDAMENTO' }));
    await paEvento(salvo.id, 'STATUS', { de: a0.status, para: 'EM_ANDAMENTO', texto: `Reaberto (Real ${paData(a0.data_realizada)} apagado)` });
  }, '↺ Plano reaberto.');
}
window.paReabrir = paReabrir;

function paTabelaTela(filial, acoes) {
  const r = paResumoGer(acoes);
  const mini = (k) => r.c[k] ? `<span class="border rounded px-2 py-0.5 text-[10px] font-bold ${PA_SELO_GER[k]}">${r.c[k]} ${PA_GER[k].label}</span>` : '';
  const linhas = acoes.map(a => {
    const g = paStatusGer(a);
    const itens = paItens(a);
    const htmlItens = itens.length ? `<ol class="mt-1 space-y-0.5">${itens.map((it, i) => `
        <li class="flex gap-1.5 text-[11px] ${it.feito ? 'text-slate-500' : 'text-slate-300'}">
          <span class="${it.feito ? 'text-emerald-400' : 'text-slate-500'} font-bold w-4 shrink-0 text-right">${it.feito ? '✔' : (i + 1) + '.'}</span>
          <span class="break-words min-w-0 ${it.feito ? 'line-through decoration-slate-600' : ''}">${paEsc(it.o_que)}</span>
        </li>`).join('')}</ol>` : '';
    const como = [];
    if (String(a.descricao || '').trim()) como.push(paTextoLongo(a.id, 'como', a.descricao, 'text-slate-300'));
    itens.forEach((it, i) => {
      const c = String(it.como || '').trim();
      if (c || it.feito) como.push(`<div class="flex gap-1.5 text-[11px]"><span class="text-slate-500 font-bold w-4 shrink-0 text-right">${i + 1}.</span><span class="text-slate-300">${paEsc(c || it.o_que)}${it.feito ? ' <span class="text-emerald-400 font-bold">OK</span>' : ''}</span></div>`);
    });
    const realCls = a.data_realizada ? (a.prazo && String(a.data_realizada).slice(0, 10) > String(a.prazo).slice(0, 10) ? 'text-amber-300' : 'text-emerald-300') : 'text-slate-600';
    return `<tr onclick="paAbrirFormAcao(${Number(a.id)})" title="Clique para editar" class="border-b border-slate-800 hover:bg-slate-800/60 cursor-pointer align-top border-l-4 ${PA_BARRA_GER[g]}">
      <td class="py-2.5 px-2 text-center font-mono font-bold text-amber-300">${paSeq(a)}</td>
      <td class="py-2.5 px-2"><div class="font-bold text-white break-words">${paEsc(a.acao)}</div>${htmlItens}</td>
      <td class="py-2.5 px-2">${paTextoLongo(a.id, 'pq', a.por_que, 'text-slate-400 text-[11px]')}</td>
      <td class="py-2.5 px-2 space-y-0.5">${como.join('') || '<span class="text-slate-600">—</span>'}</td>
      <td class="py-2.5 px-2">${paQuem(a).map((n, i) => `<div class="${i ? 'text-slate-400 text-[11px]' : 'text-slate-200 font-bold'}">${paEsc(n)}</div>`).join('')}</td>
      <td class="py-2.5 px-2 text-center whitespace-nowrap text-slate-200">${paData(a.prazo)}${a.qtd_adiamentos ? `<div class="text-[10px] text-amber-400">adiado ${a.qtd_adiamentos}x</div>` : ''}</td>
      <td class="py-2.5 px-2 text-center whitespace-nowrap ${realCls}">${a.data_realizada ? paData(a.data_realizada) : '—'}</td>
      <td class="py-2.5 px-2 text-center">
        <span class="inline-block border px-2 py-0.5 rounded text-[10px] font-bold whitespace-nowrap ${PA_SELO_GER[g]}">${PA_GER[g].label}</span>
        <div class="mt-1.5">${g === 'EXECUTADO'
          ? `<button onclick="paReabrir(${Number(a.id)}, event)" title="Apagar a data Real e voltar ao status pelo prazo" class="text-[10px] text-slate-400 hover:text-amber-300 border border-slate-700 hover:border-amber-600 rounded px-1.5 py-0.5">↺ Reabrir</button>`
          : `<button onclick="paMarcarExecutado(${Number(a.id)}, event)" title="Gravar a data Real (vira Executado)" class="text-[10px] font-bold text-emerald-300 bg-emerald-950/60 hover:bg-emerald-900 border border-emerald-700 rounded px-1.5 py-0.5">✔ Executar</button>`}</div>
      </td>
      <td class="py-2.5 px-2">${paTextoLongo(a.id, 'obs', a.observacao, 'text-[11px] text-slate-300')}</td>
    </tr>`;
  }).join('');
  return `
  <div class="bg-slate-900 border border-slate-800 rounded-lg overflow-hidden">
    <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 bg-slate-950 border-b border-slate-800">
      <div class="flex items-center gap-2">
        <span class="text-sky-300 text-base">📍</span>
        <h2 class="font-black text-white text-sm tracking-wide">PLANO DE AÇÃO · ${paEsc(PA_FILIAIS[filial])}</h2>
        <span class="text-slate-500 text-xs">${acoes.length} plano(s)</span>
      </div>
      <div class="flex flex-wrap gap-1.5">${PA_ORDEM_GER.map(mini).join('')}</div>
    </div>
    <div class="overflow-x-auto">
      <table class="w-full text-xs text-slate-300 no-auto-sort" style="min-width:1100px;table-layout:fixed">
        <colgroup><col style="width:44px"><col style="width:17%"><col style="width:13%"><col style="width:17%"><col style="width:10%"><col style="width:84px"><col style="width:84px"><col style="width:96px"><col></colgroup>
        <thead class="bg-slate-950/60 text-slate-400 text-[10px] uppercase tracking-wide">
          <tr>
            <th class="py-2 px-2">SEQ</th>
            <th class="py-2 px-2 text-left">O que fazer</th>
            <th class="py-2 px-2 text-left">Por que</th>
            <th class="py-2 px-2 text-left">Como fazer</th>
            <th class="py-2 px-2 text-left">Quem</th>
            <th class="py-2 px-2">Prev</th>
            <th class="py-2 px-2">Real</th>
            <th class="py-2 px-2">Status</th>
            <th class="py-2 px-2 text-left">Observação</th>
          </tr>
        </thead>
        <tbody>${linhas || '<tr><td colspan="9" class="p-6 text-center text-slate-500">Nenhum plano desta filial com os filtros atuais.</td></tr>'}</tbody>
      </table>
    </div>
  </div>`;
}

// -----------------------------------------------------------------------------
// TELA
// -----------------------------------------------------------------------------
function renderPlanoAcaoView() {
  const st = window._pa;
  paGarantirDados();
  if (!st.acoes) {
    return `<div class="p-6 text-center text-slate-400 text-sm">${st.erro ? '❌ ' + paEsc(st.erro) : '⏳ Carregando o plano de ação…'}</div>`;
  }
  const f = st.filtros;
  const lista = paFiltrar();
  const r = paResumoGer(paFiltrar(true)); // cards: todos os status, demais filtros valendo
  const pessoas = [];
  (st.acoes || []).forEach(a => paQuem(a).forEach(n => { const k = paNorm(n); if (k && !pessoas.some(x => x.k === k)) pessoas.push({ k, n: String(n).toUpperCase() }); }));
  pessoas.sort((a, b) => a.n.localeCompare(b.n));

  const card = (ativo, onclick, titulo, qtd, pct, cls) => `
    <button onclick="${onclick}" class="text-left rounded-lg border p-3 transition ${ativo ? 'ring-2 ring-amber-400' : ''} ${cls}">
      <div class="text-[11px] font-bold uppercase tracking-wide opacity-90">${titulo}</div>
      <div class="flex items-baseline gap-2 mt-1"><span class="text-2xl font-black">${qtd}</span><span class="text-xs opacity-80">${pct}%</span></div>
    </button>`;
  const cards = card(!f.status, `paSetFiltro('status','')`, 'Total', r.total, r.total ? 100 : 0, 'bg-slate-900 text-slate-100 border-slate-700')
    + PA_ORDEM_GER.map(k => card(f.status === k, `paAlternarFiltro('status','${k}')`, PA_GER[k].label, r.c[k], r.pct(r.c[k]), PA_GER[k].card)).join('');

  const blocos = paFiliaisDoRelatorio(lista).map(fil => paTabelaTela(fil, lista.filter(a => paFilial(a) === fil))).join('');

  return `
  <div class="space-y-4">
    <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
      <div>
        <h1 class="text-xl font-black text-white flex items-center gap-2"><span>🎯</span> Plano de Ação</h1>
        <p class="text-xs text-slate-400 mt-0.5">Uma linha por plano (ex.: um por veículo), com os itens do que fazer dentro. Clique na linha para editar.</p>
      </div>
      <div class="flex gap-2 flex-wrap">
        <button onclick="paAbrirFormAcao()" class="bg-emerald-600 hover:bg-emerald-500 text-white ${PA_BTN}">➕ Novo plano</button>
        <button onclick="paImprimirPainel()" class="bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 ${PA_BTN}">🖨️ Imprimir</button>
        <button onclick="paExportarXlsx()" class="bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 ${PA_BTN}">📊 Excel</button>
        <button onclick="paCarregar(true)" title="Atualizar" class="bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 ${PA_BTN}">🔄</button>
      </div>
    </div>
    ${st.erro ? `<div class="bg-red-950/60 border border-red-800 text-red-200 text-xs rounded p-2">❌ ${paEsc(st.erro)}</div>` : ''}

    <div class="flex gap-1.5 flex-wrap">
      ${[['', 'Todas as filiais']].concat(PA_ORDEM_FILIAIS.map(k => [k, PA_FILIAIS[k]])).map(([k, n]) => `<button onclick="paSetFiltro('filial','${k}')" class="${PA_BTN} border ${f.filial === k ? 'bg-sky-700 border-sky-500 text-white' : 'bg-slate-800 border-slate-600 text-slate-300 hover:bg-slate-700'}">${n}</button>`).join('')}
    </div>

    <div class="bg-slate-900 border border-slate-800 rounded-lg p-3 grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-2 text-xs">
      <label><span class="text-slate-400 text-[10px] font-bold">Data por</span>
        <select class="${PA_INPUT}" onchange="paSetFiltro('campoData', this.value)">
          <option value="prazo" ${f.campoData === 'prazo' ? 'selected' : ''}>Prev</option>
          <option value="data_realizada" ${f.campoData === 'data_realizada' ? 'selected' : ''}>Real</option>
        </select></label>
      <label><span class="text-slate-400 text-[10px] font-bold">De</span><input type="date" class="${PA_INPUT}" value="${f.de}" onchange="paSetFiltro('de', this.value)"></label>
      <label><span class="text-slate-400 text-[10px] font-bold">Até</span><input type="date" class="${PA_INPUT}" value="${f.ate}" onchange="paSetFiltro('ate', this.value)"></label>
      <label><span class="text-slate-400 text-[10px] font-bold">Status</span>
        <select class="${PA_INPUT}" onchange="paSetFiltro('status', this.value)"><option value="">Todos</option>
          ${PA_ORDEM_GER.map(k => `<option value="${k}" ${f.status === k ? 'selected' : ''}>${PA_GER[k].label}</option>`).join('')}</select></label>
      <label><span class="text-slate-400 text-[10px] font-bold">Quem</span>
        <select class="${PA_INPUT}" onchange="paSetFiltro('resp', this.value)"><option value="">Todos</option>
          ${pessoas.map(x => `<option value="${paEsc(x.k)}" ${f.resp === x.k ? 'selected' : ''}>${paEsc(x.n)}</option>`).join('')}</select></label>
      <label><span class="text-slate-400 text-[10px] font-bold">Buscar</span><input class="${PA_INPUT}" placeholder="placa, item, nome…" value="${paEsc(f.busca)}" onchange="paSetFiltro('busca', this.value)"></label>
      <div class="flex items-end"><button onclick="paLimparFiltros()" class="w-full bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-600 ${PA_BTN}">✖ Limpar</button></div>
    </div>

    <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">${cards}</div>

    <div class="space-y-4">${blocos}</div>
    <p class="text-[10px] text-slate-500">Status automático, como na planilha: <b>Executado</b> = tem data Real; <b>Vencendo</b> = Prev é hoje; <b>Pendente</b> = Prev vencido; <b>Andamento</b> = dentro do prazo.</p>
  </div>`;
}
window.renderPlanoAcaoView = renderPlanoAcaoView;

// -----------------------------------------------------------------------------
// CADASTRO DO PLANO (novo / editar) — só os campos da planilha + itens
// -----------------------------------------------------------------------------
function paAbrirFormAcao(id) {
  const st = window._pa;
  const a = id ? paAcao(id) : null;
  const mc = document.getElementById('modal-container');
  if (!mc) return;
  st.form = {
    env: a ? paEnvolvidos(a).slice() : [],
    itens: a ? paItens(a).map(it => ({ o_que: it.o_que || '', como: it.como || '', feito: !!it.feito })) : [{ o_que: '', como: '', feito: false }]
  };
  const filialPadrao = a ? paFilial(a) : (st.filtros.filial || st.ultimaFilial || 'ARAGUAINA');
  const lbl = t => `<span class="text-slate-400 font-bold">${t}</span>`;
  mc.innerHTML = `
  <div id="pa-form" onclick="event.stopPropagation()" class="bg-slate-900 border border-slate-700 rounded-xl p-5 max-w-3xl w-full shadow-2xl space-y-3 max-h-[94vh] overflow-y-auto text-xs">
    <div class="flex justify-between items-center border-b border-slate-800 pb-2">
      <h3 class="font-bold text-white text-base">${a ? `✏️ ${PA_FILIAIS[paFilial(a)]} · SEQ ${paSeq(a)}` : '➕ Novo plano'}</h3>
      <button onclick="closeModal()" class="text-slate-400 hover:text-white font-bold text-xl leading-none">✕</button>
    </div>
    <datalist id="pa-pessoas">${paPessoasConhecidas().map(n => `<option value="${paEsc(n)}"></option>`).join('')}</datalist>
    <div class="grid grid-cols-1 sm:grid-cols-4 gap-2">
      <label>${lbl('Filial *')}<select id="pa-f-filial" class="${PA_INPUT}">${PA_ORDEM_FILIAIS.map(k => `<option value="${k}" ${filialPadrao === k ? 'selected' : ''}>${PA_FILIAIS[k]}</option>`).join('')}</select></label>
      <label class="sm:col-span-3">${lbl('O que fazer * <span class="font-normal text-slate-500">(título da linha — ex.: a placa do veículo)</span>')}<input id="pa-f-acao" class="${PA_INPUT}" value="${paEsc(a ? a.acao : '')}" placeholder="OLI-0E88"></label>
    </div>
    <label class="block">${lbl('Por que')}<textarea id="pa-f-porque" rows="2" class="${PA_INPUT}">${paEsc(a ? a.por_que || '' : '')}</textarea></label>

    <div class="border border-slate-700 rounded-lg p-2 space-y-1.5">
      <div class="flex justify-between items-center gap-2">
        ${lbl('Itens <span class="font-normal text-slate-500">— o que fazer e como fazer, um por linha; marque ✔ quando estiver feito</span>')}
        <button type="button" onclick="paItemAdd()" class="bg-slate-700 hover:bg-slate-600 text-white ${PA_BTN} whitespace-nowrap">➕ Item</button>
      </div>
      <div id="pa-f-itens" class="space-y-1.5">${paHtmlItens()}</div>
    </div>
    <label class="block">${lbl('Como fazer (texto geral, opcional)')}<textarea id="pa-f-desc" rows="2" class="${PA_INPUT}">${paEsc(a ? a.descricao || '' : '')}</textarea></label>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
      <label>${lbl('Quem — responsável *')}<input id="pa-f-resp" list="pa-pessoas" class="${PA_INPUT}" placeholder="escolha ou digite um nome" value="${paEsc(a ? a.responsavel_nome || '' : '')}"></label>
      <div>
        ${lbl('Envolvidos')}
        <div class="flex gap-2"><input id="pa-f-env" list="pa-pessoas" class="${PA_INPUT}" placeholder="nome e Enter" onkeydown="if(event.key==='Enter'){event.preventDefault();paAddEnvolvido();}">
          <button type="button" onclick="paAddEnvolvido()" class="bg-slate-700 hover:bg-slate-600 text-white ${PA_BTN}">➕</button></div>
        <div id="pa-f-env-lista" class="flex flex-wrap gap-1.5 mt-1">${paChipsEnvolvidos()}</div>
      </div>
    </div>
    ${a ? `<div class="flex flex-wrap items-center gap-2 bg-slate-950 border border-slate-800 rounded-lg p-2">
      <span class="text-slate-400 font-bold">Status:</span>
      <span class="inline-block border px-2 py-0.5 rounded text-[10px] font-bold ${PA_SELO_GER[paStatusGer(a)]}">${PA_GER[paStatusGer(a)].label}</span>
      <span class="text-slate-500 text-[11px]">automático, como na planilha — para <b>Executado</b> preencha o Prazo Real (ou use o botão); para reabrir, apague o Real.</span>
      <button type="button" onclick="document.getElementById('pa-f-real').value='${paHoje()}'" class="ml-auto text-[11px] font-bold text-emerald-300 bg-emerald-950/60 hover:bg-emerald-900 border border-emerald-700 rounded px-2 py-1">✔ Executado hoje</button>
      <button type="button" onclick="document.getElementById('pa-f-real').value=''" class="text-[11px] text-slate-300 border border-slate-600 hover:border-amber-600 rounded px-2 py-1">↺ Limpar Real</button>
    </div>` : ''}
    <div class="grid grid-cols-2 gap-2">
      <label>${lbl('Prazo Prev *')}<input id="pa-f-prazo" type="date" class="${PA_INPUT}" value="${a && a.prazo ? String(a.prazo).slice(0, 10) : ''}"></label>
      <label>${lbl('Prazo Real <span class="font-normal text-slate-500">(preencher = Executado)</span>')}<input id="pa-f-real" type="date" class="${PA_INPUT}" value="${a && a.data_realizada ? String(a.data_realizada).slice(0, 10) : ''}"></label>
    </div>
    <label class="block">${lbl('Observação')}<textarea id="pa-f-obs" rows="2" class="${PA_INPUT}" placeholder="ex.: Itens 1 e 2 executados">${paEsc(a ? a.observacao || '' : '')}</textarea></label>

    <div class="flex justify-between gap-2 pt-2 border-t border-slate-800">
      <div>${a ? `<button onclick="paExcluirAcao(${Number(a.id)})" class="bg-red-950 hover:bg-red-900 text-red-300 border border-red-800 ${PA_BTN}">🗑️ Excluir</button>` : ''}</div>
      <div class="flex gap-2">
        <button onclick="closeModal()" class="bg-slate-800 hover:bg-slate-700 text-slate-300 ${PA_BTN}">Cancelar</button>
        <button onclick="paSalvarFormAcao(${a ? Number(a.id) : 'null'})" class="bg-emerald-600 hover:bg-emerald-500 text-white ${PA_BTN}">💾 Salvar</button>
      </div>
    </div>
  </div>`;
  mc.classList.remove('hidden');
}
window.paAbrirFormAcao = paAbrirFormAcao;

function paHtmlItens() {
  const itens = window._pa.form.itens;
  if (!itens.length) return '<div class="text-slate-500">Nenhum item. Use ➕ Item.</div>';
  return itens.map((it, i) => `
    <div class="grid grid-cols-12 gap-1.5 items-center">
      <span class="col-span-12 sm:col-span-1 text-slate-400 font-bold text-center">${i + 1}</span>
      <input class="${PA_INPUT} col-span-12 sm:col-span-5" placeholder="O que fazer (ex.: Falha elétrica no aparelho)" value="${paEsc(it.o_que)}" oninput="paItemSet(${i},'o_que',this.value)">
      <input class="${PA_INPUT} col-span-12 sm:col-span-4" placeholder="Como fazer (ex.: Diagnóstico e corretiva)" value="${paEsc(it.como)}" oninput="paItemSet(${i},'como',this.value)">
      <label class="col-span-8 sm:col-span-1 flex items-center justify-center gap-1 text-slate-300 cursor-pointer" title="Item feito (aparece - OK)"><input type="checkbox" ${it.feito ? 'checked' : ''} onchange="paItemSet(${i},'feito',this.checked)"> ✔</label>
      <button type="button" onclick="paItemDel(${i})" title="Remover item" class="col-span-4 sm:col-span-1 text-slate-500 hover:text-red-400">🗑️</button>
    </div>`).join('');
}
function paRedesenharItens() { const b = document.getElementById('pa-f-itens'); if (b) b.innerHTML = paHtmlItens(); }
function paItemSet(i, campo, valor) { const it = window._pa.form.itens[i]; if (it) it[campo] = valor; }
window.paItemSet = paItemSet;
function paItemAdd() { window._pa.form.itens.push({ o_que: '', como: '', feito: false }); paRedesenharItens(); }
window.paItemAdd = paItemAdd;
function paItemDel(i) { window._pa.form.itens.splice(i, 1); paRedesenharItens(); }
window.paItemDel = paItemDel;

function paChipsEnvolvidos() {
  return (window._pa.form.env || []).map((n, i) => `<span class="bg-slate-800 border border-slate-600 text-slate-200 rounded px-2 py-0.5">${paEsc(n)} <button type="button" onclick="paRemoverEnvolvido(${i})" class="text-slate-400 hover:text-red-400 ml-1">✕</button></span>`).join('');
}
function paAddEnvolvido() {
  const inp = document.getElementById('pa-f-env');
  if (!inp || !String(inp.value || '').trim()) return;
  const nome = paNomePessoa(inp.value);
  const env = window._pa.form.env;
  if (!env.some(x => paNorm(x) === paNorm(nome))) env.push(nome);
  inp.value = '';
  const box = document.getElementById('pa-f-env-lista');
  if (box) box.innerHTML = paChipsEnvolvidos();
  inp.focus();
}
window.paAddEnvolvido = paAddEnvolvido;
function paRemoverEnvolvido(i) {
  window._pa.form.env.splice(i, 1);
  const box = document.getElementById('pa-f-env-lista');
  if (box) box.innerHTML = paChipsEnvolvidos();
}
window.paRemoverEnvolvido = paRemoverEnvolvido;

async function paSalvarFormAcao(id) {
  const val = k => String((document.getElementById(k) || {}).value || '').trim();
  if (val('pa-f-env')) paAddEnvolvido();
  const titulo = val('pa-f-acao');
  const respTxt = val('pa-f-resp');
  const prazo = val('pa-f-prazo');
  const real = val('pa-f-real');
  if (!titulo) { alert('Preencha O que fazer (o título da linha).'); return; }
  if (!respTxt) { alert('Informe o responsável.'); return; }
  if (!prazo) { alert('Informe o prazo Prev.'); return; }
  const resp = paNomePessoa(respTxt);
  const u = paResolverUsuario(resp);
  const itens = window._pa.form.itens
    .map(it => ({ o_que: String(it.o_que || '').trim(), como: String(it.como || '').trim(), feito: !!it.feito }))
    .filter(it => it.o_que || it.como);
  const filial = val('pa-f-filial') || 'ARAGUAINA';
  const novo = !id;
  const antes = novo ? null : Object.assign({}, paAcao(id));
  if (!novo && !antes.id) { alert('Plano não encontrado (talvez excluído). Atualize a tela.'); return; }
  const a = novo
    ? { id: paNovoId(), prazo_original: prazo, qtd_adiamentos: 0, criado_por: paUsuario(), criado_em: paAgora(), is_deleted: false, inicio: paHoje() }
    : Object.assign({}, antes);
  if (!novo) {
    const velho = antes.prazo ? String(antes.prazo).slice(0, 10) : '';
    if (velho && velho !== prazo) {
      if (!a.prazo_original) a.prazo_original = velho;
      if (prazo > velho) a.qtd_adiamentos = (Number(a.qtd_adiamentos) || 0) + 1;
    }
  }
  Object.assign(a, {
    filial, acao: titulo, por_que: val('pa-f-porque'), descricao: val('pa-f-desc'), observacao: val('pa-f-obs'),
    itens, envolvidos: window._pa.form.env.filter(n => paNorm(n) !== paNorm(resp)),
    responsavel_nome: resp, responsavel_usuario_id: u ? Number(u.id) || null : null,
    prazo, data_realizada: real || null, status: real ? 'REALIZADA' : 'EM_ANDAMENTO', motivo_status: null
  });
  await paExecutar(async () => {
    const salvo = await paSalvarAcao(a);
    window._pa.ultimaFilial = filial;
    closeModal();
    if (novo) {
      await paEvento(salvo.id, 'CRIACAO', { para: salvo.status, texto: `Plano criado · ${PA_FILIAIS[filial]} · ${salvo.acao} · ${itens.length} item(ns) · Prev ${paData(prazo)}` });
    } else {
      const mud = [];
      const rot = { filial: 'Filial', acao: 'O que fazer', por_que: 'Por que', descricao: 'Como fazer', observacao: 'Observação', responsavel_nome: 'Responsável', prazo: 'Prev', data_realizada: 'Real' };
      Object.keys(rot).forEach(k => {
        const x = String(antes[k] || '').slice(0, k === 'prazo' || k === 'data_realizada' ? 10 : 9999);
        const y = String(salvo[k] || '').slice(0, k === 'prazo' || k === 'data_realizada' ? 10 : 9999);
        if (x !== y) mud.push(['prazo', 'data_realizada', 'filial', 'responsavel_nome'].includes(k) ? `${rot[k]}: ${x || '—'} → ${y || '—'}` : rot[k]);
      });
      if (JSON.stringify(paItens(antes)) !== JSON.stringify(paItens(salvo))) mud.push('Itens');
      if (paEnvolvidos(antes).join(',') !== paEnvolvidos(salvo).join(',')) mud.push('Envolvidos');
      if (mud.length) await paEvento(salvo.id, 'EDICAO', { texto: 'Editado: ' + mud.join('; ') });
    }
  }, novo ? '✅ Plano criado.' : '✅ Plano atualizado.');
}
window.paSalvarFormAcao = paSalvarFormAcao;

async function paExcluirAcao(id) {
  const a0 = paAcao(id);
  if (!a0) return;
  if (!confirm(`Excluir o plano "${a0.acao}" (${PA_FILIAIS[paFilial(a0)]} · SEQ ${paSeq(a0)})?\nOs SEQ seguintes da filial sobem um número.`)) return;
  await paExecutar(async () => {
    await paSalvarAcao(Object.assign({}, a0, { is_deleted: true, deleted_at: paAgora(), deleted_by_nome: paUsuario() }));
    closeModal();
    await paEvento(id, 'EXCLUSAO', { texto: 'Plano excluído' });
  }, '🗑️ Plano excluído.');
}
window.paExcluirAcao = paExcluirAcao;

// -----------------------------------------------------------------------------
// IMPRESSÃO — igual à planilha da gerência (com resumo e lema), uma folha por filial
// -----------------------------------------------------------------------------
function paAbrirImpressao(html, titulo) {
  const mc = document.getElementById('modal-container');
  if (!mc) return;
  mc.innerHTML = `
  <div onclick="event.stopPropagation()" class="bg-slate-900 border border-slate-700 rounded-xl p-4 max-w-6xl w-full h-[92vh] shadow-2xl flex flex-col gap-3 text-xs">
    <div class="flex justify-between items-center">
      <h3 class="font-bold text-white text-base">🖨️ ${paEsc(titulo)}</h3>
      <button onclick="closeModal()" class="text-slate-400 hover:text-white font-bold text-xl leading-none">✕</button>
    </div>
    <p class="text-[11px] text-slate-400">Confira a prévia e clique em Imprimir. Para guardar em arquivo, escolha <b>Salvar como PDF</b> como impressora.</p>
    <iframe id="pa-impressao-frame" class="bg-white rounded flex-1 w-full border-0"></iframe>
    <div class="flex justify-end gap-2">
      <button onclick="closeModal()" class="bg-slate-800 hover:bg-slate-700 text-slate-300 ${PA_BTN}">Fechar</button>
      <button onclick="paImprimirFrame()" class="bg-amber-600 hover:bg-amber-500 text-white ${PA_BTN}">🖨️ Imprimir</button>
    </div>
  </div>`;
  mc.classList.remove('hidden');
  document.getElementById('pa-impressao-frame').srcdoc = html;
}
function paImprimirFrame() {
  const f = document.getElementById('pa-impressao-frame');
  if (!f || !f.contentWindow) return;
  f.contentWindow.focus();
  f.contentWindow.print();
}
window.paImprimirFrame = paImprimirFrame;

function paImprimirPainel() {
  const lista = paFiltrar();
  if (!lista.length && !window._pa.filtros.filial) { alert('Nenhum plano com os filtros atuais.'); return; }
  const logo = new URL(PA_LOGO, location.href).href;
  const filiais = paFiliaisDoRelatorio(lista);
  const folhas = filiais.map((fil, i) => `<div style="${i ? 'page-break-before:always;break-before:page;' : ''}">${paBlocoGerencia(fil, lista.filter(a => paFilial(a) === fil), { logo })}</div>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>PLANO DE AÇÃO ${filiais.map(k => PA_FILIAIS[k]).join(' e ')}</title><style>@page{size:A4 landscape;margin:7mm}
    *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    html,body{margin:0;background:#fff;color:#000}
    @media screen{body{padding:10px}}
    thead{display:table-header-group} tr.evitar{page-break-inside:avoid;break-inside:avoid}
    .rod{font-family:Arial,sans-serif;font-size:8px;color:#666;margin-top:4px;text-align:right}
  </style></head><body>${folhas}
    <div class="rod">${paEsc(paTextoFiltros())} · impresso em ${paDataHora(paAgora())} por ${paEsc(paUsuario())}</div>
  </body></html>`;
  paAbrirImpressao(html, `Imprimir plano de ação · ${filiais.map(k => PA_FILIAIS[k]).join(' e ')}`);
}
window.paImprimirPainel = paImprimirPainel;

// -----------------------------------------------------------------------------
// EXCEL — abas no padrão exato da planilha (B:J, título B2:F5, resumo G2:I5,
// lema J2:J5, cabeçalho 6-7, dados a partir da linha 8)
// -----------------------------------------------------------------------------
function paNomeArquivo(base, ext) {
  const d = new Date();
  return `${base} ${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}.${ext}`;
}
function paCarregarExcelJS() {
  if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
  return new Promise((ok, erro) => {
    const s = document.createElement('script');
    s.src = './js/exceljs.min.js';
    s.onload = () => window.ExcelJS ? ok(window.ExcelJS) : erro(new Error('ExcelJS não carregou.'));
    s.onerror = () => erro(new Error('Não foi possível carregar a biblioteca do Excel. Confira a internet e recarregue.'));
    document.head.appendChild(s);
  });
}
async function paLogoBase64() {
  const blob = await (await fetch(PA_LOGO)).blob();
  return new Promise((ok, erro) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = erro; r.readAsDataURL(blob); });
}
function paDataXls(iso) {
  if (!iso) return null;
  const p = String(iso).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2]));
}
async function paEntregar(blob, nome) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nome;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  showToast(`Arquivo baixado (${nome}).`);
}
function paAbaGerencia(wb, filial, acoes, logoId) {
  const ws = wb.addWorksheet(filial === 'PALMAS' ? 'Plano de Ação Palmas' : 'Plano de Ação Arag', {
    views: [{ state: 'frozen', ySplit: 7, showGridLines: false, zoomScale: 85 }],
    pageSetup: { paperSize: 9, orientation: 'landscape', scale: 76, horizontalCentered: true, margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 } }
  });
  ws.pageSetup.printTitlesRow = '6:7';
  ws.columns = [0.45, 5, 32.27, 29.54, 41.82, 15.9, 8.18, 8.18, 14.54, 29.54].map(w => ({ width: w }));
  const fino = { style: 'thin', color: { argb: 'FF000000' } };
  const grosso = { style: 'medium', color: { argb: 'FF000000' } };
  const caixa = (c, b) => { c.border = { top: b || fino, left: b || fino, bottom: b || fino, right: b || fino }; };
  const TNR = (sz, extra) => Object.assign({ name: 'Times New Roman', size: sz }, extra || {});
  const meio = h => ({ horizontal: h || 'center', vertical: 'middle', wrapText: true });
  const CAB = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD6DCE4' } };
  [2, 3, 4, 5].forEach(r => { ws.getRow(r).height = r === 5 ? 16.5 : 15.75; });

  ws.mergeCells('B2:F5');
  const t = ws.getCell('B2');
  t.value = 'PLANO DE AÇÃO - ' + PA_FILIAIS[filial];
  t.font = { name: 'Aptos Black', size: 22, bold: true, color: { argb: 'FF002060' } };
  t.alignment = meio();
  caixa(t, grosso);
  if (logoId !== null && logoId !== undefined) ws.addImage(logoId, { tl: { col: 1.15, row: 1.15 }, ext: { width: 110, height: 60 } });

  const r = paResumoGer(acoes);
  [['Executado', 'FF3AFA06', r.c.EXECUTADO], ['Andamento', 'FFFFFFC1', r.c.ANDAMENTO + r.c.VENCENDO], ['Pendente', 'FFFF0000', r.c.PENDENTE]].forEach(([rot, cor, q], i) => {
    const lin = 2 + i;
    const cp = ws.getCell(lin, 7); cp.value = r.total ? q / r.total : 0; cp.numFmt = '0%'; cp.font = TNR(10, { bold: true }); cp.alignment = meio(); caixa(cp);
    const cq = ws.getCell(lin, 8); cq.value = q; cq.font = TNR(10); cq.alignment = meio(); caixa(cq);
    const cl = ws.getCell(lin, 9); cl.value = rot; cl.font = TNR(10); cl.alignment = meio(); cl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cor } }; caixa(cl);
  });
  const tp = ws.getCell(5, 7); tp.value = r.total ? 1 : 0; tp.numFmt = '0%'; tp.font = TNR(10); tp.alignment = meio(); caixa(tp);
  const tq = ws.getCell(5, 8); tq.value = r.total; tq.font = TNR(10); tq.alignment = meio(); caixa(tq);
  const tl = ws.getCell(5, 9); tl.value = 'TOTAL'; tl.font = TNR(10); tl.alignment = meio(); caixa(tl);

  ws.mergeCells('J2:J5');
  const l = ws.getCell('J2');
  l.value = PA_LEMA.join('\n');
  l.font = { name: 'Aptos Black', size: 12, bold: true, color: { argb: 'FFC00000' } };
  l.alignment = meio();
  caixa(l, grosso);

  ws.getRow(6).height = 17.5; ws.getRow(7).height = 25.5;
  [['B', 'SEQ', 12], ['C', 'O QUE FAZER', 14], ['D', 'POR QUE', 14], ['E', 'COMO FAZER', 14], ['F', 'QUEM\nEnvolvidos', 14], ['I', 'Status', 12], ['J', 'Observação', 14]].forEach(([col, txt, sz]) => {
    ws.mergeCells(`${col}6:${col}7`);
    const c = ws.getCell(`${col}6`);
    c.value = txt; c.font = TNR(sz, { bold: true }); c.alignment = meio(); c.fill = CAB; caixa(c);
  });
  ws.mergeCells('G6:H6');
  const pz = ws.getCell('G6'); pz.value = 'Prazos'; pz.font = TNR(14, { bold: true }); pz.alignment = meio(); pz.fill = CAB; caixa(pz);
  [['G7', 'Prev'], ['H7', 'Real']].forEach(([ref, txt]) => { const c = ws.getCell(ref); c.value = txt; c.font = TNR(14, { bold: true }); c.alignment = meio(); c.fill = CAB; caixa(c); });

  const nLinhas = (txt, larg) => String(txt || '').split('\n').reduce((n, p) => n + Math.max(1, Math.ceil(p.length / larg)), 0);
  acoes.forEach((a, i) => {
    const row = ws.getRow(8 + i);
    const g = PA_GER[paStatusGer(a)];
    const itensOque = paLinhasOque(a);
    const como = paLinhasComo(a).join('\n');
    const fonteCal = { name: 'Calibri', size: 12 };
    row.getCell(2).value = Number(paSeq(a)) || null;
    row.getCell(3).value = itensOque.length
      ? { richText: [{ text: a.acao || '', font: Object.assign({ bold: true }, fonteCal) }, { text: '\n' + itensOque.join('\n'), font: fonteCal }] }
      : (a.acao || '');
    row.getCell(4).value = a.por_que || '';
    row.getCell(5).value = como;
    row.getCell(6).value = paQuem(a).join('\n');
    row.getCell(7).value = paDataXls(a.prazo);
    row.getCell(8).value = paDataXls(a.data_realizada);
    row.getCell(9).value = g.label;
    row.getCell(10).value = a.observacao || '';
    for (let j = 2; j <= 10; j++) {
      const c = row.getCell(j);
      caixa(c);
      if (j === 3) { c.font = Object.assign({ bold: !itensOque.length }, fonteCal); c.alignment = meio('left'); }
      else if (j === 5) { c.font = fonteCal; c.alignment = meio('left'); }
      else if (j === 4) { c.font = TNR(11); c.alignment = meio('left'); }
      else if (j === 2) { c.font = TNR(12); c.numFmt = '00'; c.alignment = meio(); }
      else if (j === 7 || j === 8) { c.font = TNR(10); c.numFmt = 'dd/mm/yy;@'; c.alignment = meio(); }
      else if (j === 9) { c.font = TNR(8); c.alignment = meio(); c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: g.xls } }; }
      else if (j === 10) { c.font = TNR(12, { bold: true, color: { argb: 'FF00B050' } }); c.alignment = meio(); }
      else { c.font = TNR(11); c.alignment = meio(); }
    }
    const h = Math.max(nLinhas([a.acao].concat(itensOque).join('\n'), 30), nLinhas(a.por_que, 30), nLinhas(como, 40), paQuem(a).length, nLinhas(a.observacao, 24));
    row.height = Math.max(31, Math.min(400, h * 16 + 6));
  });
  ws.pageSetup.printArea = `A1:J${Math.max(8, 7 + acoes.length)}`;
  return ws;
}
async function paExportarXlsx() {
  const lista = paFiltrar();
  if (!lista.length && !window._pa.filtros.filial) { alert('Nenhum plano com os filtros atuais.'); return; }
  showToast('⏳ Gerando Excel…', 'warning');
  try {
    const ExcelJS = await paCarregarExcelJS();
    const wb = new ExcelJS.Workbook();
    wb.creator = 'JR-Oper';
    let logoId = null;
    try { logoId = wb.addImage({ base64: await paLogoBase64(), extension: 'png' }); } catch (_) { /* sai sem logo */ }
    paFiliaisDoRelatorio(lista).forEach(fil => paAbaGerencia(wb, fil, lista.filter(a => paFilial(a) === fil), logoId));
    const buf = await wb.xlsx.writeBuffer();
    await paEntregar(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), paNomeArquivo('PLANO DE AÇÃO', 'xlsx'));
  } catch (e) { alert('❌ ' + (e.message || e)); }
}
window.paExportarXlsx = paExportarXlsx;
