// Harness de teste dos cadastros mestres — roda store.js fora do navegador.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RAIZ = path.join(__dirname, '..');

function novoLocalStorage() {
  const mapa = new Map();
  return {
    getItem: k => (mapa.has(k) ? mapa.get(k) : null),
    setItem: (k, v) => mapa.set(k, String(v)),
    removeItem: k => mapa.delete(k),
    get length() { return mapa.size; },
    key: i => [...mapa.keys()][i],
    _mapa: mapa,
    _chaves: () => [...mapa.keys()]
  };
}

const INITIAL_DATA = {
  usuarios: [{ id: 1, nome: 'ADMIN', email: 'a@a.com', senha_hash: '123', role: 'ADMIN', ativo: true }],
  roles_disponiveis: ['ADMIN'],
  departamentos: [], separadores_conferentes: [], colaboradores_cd: [], setores: [],
  motoristas: [], ajudantes: [], veiculos: [],
  rotas: ['ROTA A', 'ROTA B'],
  cargas: [],
  produtos: [
    { id: 567, codigo_produto: '567', descricao: 'ASA DE FRANGO', categoria: 'Frios', valor_unitario_padrao: 0 },
    { id: 568, codigo_produto: '568', descricao: 'FILE DE PEITO', categoria: 'Frios', valor_unitario_padrao: 0 }
  ],
  clientes: [
    { id: '1', codigo: '1', codigo_cliente: '1', nome: 'CONSUMIDOR FINAL', razao_social: 'CONSUMIDOR FINAL', cidade: 'Araguaína', uf: 'TO' },
    { id: '2', codigo: '2', codigo_cliente: '2', nome: 'MERCADO X', razao_social: 'MERCADO X', cidade: 'Palmas', uf: 'TO' }
  ],
  clientes_full: [],
  motivos_devolucao: ['AVARIA', 'PRODUTO VENCIDO'],
  causas_raiz: [], ocorrencias_devolucao: [], itens_devolucao: [], ocorrencias_rota: [],
  relatorios_divergencia: [], auditoria_produtividade: [], controle_viagens: [],
  ocorrencias_viagens: [], motivos_ocorrencia: [], resumo_diario_cd: [], trocas_veiculos: [],
  audit_logs: [], retencoes_frota: [], reentregas: [], registro_versoes: [],
  medidas_disciplinares: [], orientacoes_feedback: [], atestados_medicos: [],
  ausencias_registros: [], sinistros: [], itens_avulsos_destinacao: []
};

INITIAL_DATA.veiculos = [{ id: 7, placa: 'TVD0F56', tipo: 'TOCO', situacao: 'Ativo' }];

function carregarStore(localStorage) {
  const codigo = fs.readFileSync(path.join(RAIZ, 'js/store.js'), 'utf8');
  const sandbox = { agoraIsoBrasilia: () => '2026-11-09T14:30:00', hojeIsoBrasilia: () => '2026-11-09', localStorage, console, INITIAL_DATA: JSON.parse(JSON.stringify(INITIAL_DATA)), setTimeout, clearTimeout,
    alert: msg => { throw new Error('alert() inesperado: ' + msg); } };
  vm.createContext(sandbox);
  vm.runInContext(codigo, sandbox, { filename: 'store.js' });
  return sandbox;
}
let falhas = 0;
const ok = (c, t, d) => { console.log((c ? '  PASS  ' : '  FALHA ') + t + (c || !d ? '' : '\n        -> ' + d)); if (!c) falhas++; };

const { db } = carregarStore(novoLocalStorage());

// 7.17.0 — preventiva agendada
const a = db.addRetencaoFrota({ veiculo_id: 7, placa: 'tvd0f56', tipo_veiculo: 'TOCO', data_parada: '2026-11-15',
  motivo: 'revisao 50 mil', tipo_os: 'PREVENTIVA', agendada: true });
ok(a.success && a.retencao.status === 'AGENDADO', 'nasce AGENDADO', JSON.stringify(a.retencao));
ok(a.retencao.data_parada_prevista === '2026-11-15' && a.retencao.tipo_os === 'PREVENTIVA', 'guarda data prevista e tipo PREVENTIVA');
ok(db.getRetencoesFrota().length === 0, 'não aparece na lista padrão (cards/SLA/escala)');
ok(db.getAgendadasRetencaoFrota().length === 1, 'aparece nas agendadas');
const u = db.updateRetencaoFrota(a.retencao.id, { data_parada: '2026-11-16', data_parada_prevista: '2026-11-16' });
ok(u.success && db.getAgendadasRetencaoFrota()[0].data_parada_prevista === '2026-11-16', 'edição troca a data prevista');
const c = db.confirmarParadaAgendada(a.retencao.id, '2026-11-09');
ok(c.success && c.retencao.status === 'RETIDO' && c.retencao.data_parada === '2026-11-09', 'confirmar vira RETIDO com a data real', JSON.stringify(c.retencao));
ok(c.retencao.parada_confirmada_em === '2026-11-09T14:30:00', 'parada_confirmada_em = agora quando é hoje', c.retencao.parada_confirmada_em);
ok(c.retencao.data_parada_prevista === '2026-11-16', 'mantém a data prevista original');
ok(db.getRetencoesFrota().length === 1 && db.getAgendadasRetencaoFrota().length === 0, 'sai das agendadas e entra nos retidos');
ok(!db.confirmarParadaAgendada(a.retencao.id, '2026-11-09').success, 'confirmar de novo é recusado');
const b = db.addRetencaoFrota({ veiculo_id: 7, placa: 'TVD0F56', data_parada: '2026-11-20', motivo: 'x', agendada: true });
const c2 = db.confirmarParadaAgendada(b.retencao.id, '2026-11-07');
ok(c2.retencao.parada_confirmada_em === '2026-11-07T08:00:00', 'data passada: 08h daquele dia');
const n = db.addRetencaoFrota({ veiculo_id: 7, placa: 'TVD0F56', data_parada: '2026-11-09', motivo: 'y', tipo_os: 'CORRETIVA' });
ok(n.retencao.status === 'RETIDO' && n.retencao.data_parada_prevista === null, 'retenção comum não muda');
console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTUDO OK');
process.exit(falhas ? 1 : 0);
