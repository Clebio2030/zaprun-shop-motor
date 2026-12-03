// motor/erp/automec-reserva.js
// Diagnóstico SÓ DE LEITURA: como o Automec da casa segura estoque para pedido.
//
// Por quê (JB Morais, 01–02/12/2026): a venda feita pelo ZapRun vira ORÇAMENTO
// no Automec, e orçamento não mexe no estoque. A loja diz que a tela de PEDIDOS
// do Automec "segura o estoque" — e que parou de segurar (o caixa vendeu o
// último Mineirinho que estava num pedido). O estoque que o Shop mostra tem de
// partir do sistema; para isso é preciso saber ONDE o Automec guarda o que o
// pedido segura, e se algum objeto do banco ficou inválido.
//
// Só lê o catálogo do Firebird (RDB$). Nenhum dado de cliente, nenhuma escrita.
// Cada consulta tem o próprio try: o que falhar vira uma linha em `erros` e o
// resto do relatório segue.

const PALAVRAS_TABELA = ['PED', 'RESERV', 'SAIDA', 'ESTOQ', 'EMPENH'];
const PALAVRAS_COLUNA = ['RESERV', 'EMPENH', 'COMPROM', 'DISPON', 'BLOQ'];
const PALAVRAS_FONTE = ['RESERV', 'QTDEATUAL', 'EMPENH'];
// As tabelas que o Motor já conhece e que entram sempre na lista de gatilhos.
const TABELAS_FIXAS = ['MOVIMENTO', 'PRODUTO', 'ORCAMENTO', 'ORCPROD', 'SAIDAESTOQUE'];

const MAX_TABELAS = 40;
const MAX_COLUNAS_POR_TABELA = 120;
const MAX_LINHAS = 80;

const NOME_VALIDO = /^[A-Z0-9_$]{1,63}$/i;

const contem = (coluna, palavras) => palavras.map(p => `${coluna} CONTAINING '${p}'`).join(' OR ');
const marcas = lista => lista.map(() => '?').join(', ');
/** @param {any} v @returns {string} */
const nome = v => (v === null || v === undefined ? '' : String(v).trim());
// RDB$VALID_BLR: 1 válido, 0 inválido (ficou quebrado depois de um ALTER), NULL desconhecido.
const validade = v => (v === null || v === undefined ? null : Number(v) === 1);

/**
 * @param {(sql: string, params?: any[]) => Promise<any[]>} executar
 */
async function diagnosticoDaReserva(executar) {
  /** @type {any} */
  const saida = {
    tabelas: [],
    colunasSuspeitas: [],
    gatilhos: [],
    mexemNoEstoque: [],
    invalidos: [],
    dependemDoOrcamento: [],
    erros: []
  };
  const passo = async (rotulo, fn) => {
    try {
      await fn();
    } catch (err) {
      saida.erros.push(`${rotulo}: ${err && err.message ? err.message : err}`);
    }
  };

  // 1. Tabelas e views com cara de pedido/reserva/estoque, com as colunas.
  await passo('tabelas', async () => {
    const linhas = await executar(
      `SELECT FIRST ${MAX_TABELAS} TRIM(RDB$RELATION_NAME) AS N, IIF(RDB$VIEW_BLR IS NULL, 0, 1) AS V
         FROM RDB$RELATIONS
        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND (${contem('RDB$RELATION_NAME', PALAVRAS_TABELA)})
        ORDER BY 1`
    );
    const nomes = [...new Set([...TABELAS_FIXAS, ...linhas.map(l => nome(l.n)).filter(Boolean)])].filter(n =>
      NOME_VALIDO.test(n)
    );
    const ehView = new Map(linhas.map(l => [nome(l.n), Number(l.v) === 1]));
    const colunas = await executar(
      `SELECT TRIM(RDB$RELATION_NAME) AS T, TRIM(RDB$FIELD_NAME) AS C
         FROM RDB$RELATION_FIELDS
        WHERE TRIM(RDB$RELATION_NAME) IN (${marcas(nomes)})
        ORDER BY RDB$RELATION_NAME, RDB$FIELD_POSITION`,
      nomes
    );
    /** @type {Map<string, string[]>} */
    const porTabela = new Map();
    for (const c of colunas) {
      const t = nome(c.t);
      const lista = porTabela.get(t) || [];
      if (lista.length < MAX_COLUNAS_POR_TABELA) lista.push(nome(c.c));
      porTabela.set(t, lista);
    }
    saida.tabelas = nomes
      .filter(n => porTabela.has(n))
      .map(n => ({ nome: n, view: !!ehView.get(n), colunas: porTabela.get(n) }));
  });

  // 2. Colunas com nome de reserva/empenho/disponível em qualquer tabela.
  await passo('colunasSuspeitas', async () => {
    const linhas = await executar(
      `SELECT FIRST ${MAX_LINHAS} TRIM(rf.RDB$RELATION_NAME) AS T, TRIM(rf.RDB$FIELD_NAME) AS C
         FROM RDB$RELATION_FIELDS rf
         JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = rf.RDB$RELATION_NAME
        WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0 AND (${contem('rf.RDB$FIELD_NAME', PALAVRAS_COLUNA)})
        ORDER BY 1, 2`
    );
    saida.colunasSuspeitas = linhas.map(l => ({ tabela: nome(l.t), coluna: nome(l.c) }));
  });

  // 3. Gatilhos dessas tabelas: ativo? válido?
  await passo('gatilhos', async () => {
    const tabelas = [...new Set([...TABELAS_FIXAS, ...saida.tabelas.map(t => t.nome)])];
    const linhas = await executar(
      `SELECT TRIM(RDB$TRIGGER_NAME) AS N, TRIM(RDB$RELATION_NAME) AS T, RDB$TRIGGER_TYPE AS TIPO,
              COALESCE(RDB$TRIGGER_INACTIVE, 0) AS INATIVO, RDB$VALID_BLR AS VALIDO
         FROM RDB$TRIGGERS
        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND TRIM(RDB$RELATION_NAME) IN (${marcas(tabelas)})
        ORDER BY 2, 1`,
      tabelas
    );
    saida.gatilhos = linhas.map(l => ({
      nome: nome(l.n),
      tabela: nome(l.t),
      tipo: Number(l.tipo),
      ativo: Number(l.inativo) === 0,
      valido: validade(l.valido)
    }));
  });

  // 4. Procedimentos e gatilhos cujo código fala de reserva ou mexe no saldo
  //    (QTDEATUAL é a coluna que a view do Shop soma).
  await passo('mexemNoEstoque', async () => {
    const procs = await executar(
      `SELECT FIRST ${MAX_LINHAS} TRIM(RDB$PROCEDURE_NAME) AS N, RDB$VALID_BLR AS VALIDO,
              IIF(RDB$PROCEDURE_SOURCE CONTAINING 'RESERV', 1, 0) AS R
         FROM RDB$PROCEDURES
        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND (${contem('RDB$PROCEDURE_SOURCE', PALAVRAS_FONTE)})
        ORDER BY 1`
    );
    const gats = await executar(
      `SELECT FIRST ${MAX_LINHAS} TRIM(RDB$TRIGGER_NAME) AS N, TRIM(RDB$RELATION_NAME) AS T, RDB$VALID_BLR AS VALIDO,
              COALESCE(RDB$TRIGGER_INACTIVE, 0) AS INATIVO, IIF(RDB$TRIGGER_SOURCE CONTAINING 'RESERV', 1, 0) AS R
         FROM RDB$TRIGGERS
        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND (${contem('RDB$TRIGGER_SOURCE', PALAVRAS_FONTE)})
        ORDER BY 1`
    );
    saida.mexemNoEstoque = [
      ...procs.map(l => ({ nome: nome(l.n), tipo: 'procedure', valido: validade(l.valido), falaDeReserva: Number(l.r) === 1 })),
      ...gats.map(l => ({
        nome: nome(l.n),
        tipo: 'gatilho',
        tabela: nome(l.t),
        ativo: Number(l.inativo) === 0,
        valido: validade(l.valido),
        falaDeReserva: Number(l.r) === 1
      }))
    ];
  });

  // 5. Tudo o que está INVÁLIDO no banco (RDB$VALID_BLR = 0). Um ALTER TABLE
  //    pode deixar procedimento ou gatilho dependente quebrado.
  await passo('invalidos', async () => {
    const procs = await executar(
      `SELECT FIRST ${MAX_LINHAS} TRIM(RDB$PROCEDURE_NAME) AS N FROM RDB$PROCEDURES
        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VALID_BLR = 0 ORDER BY 1`
    );
    const gats = await executar(
      `SELECT FIRST ${MAX_LINHAS} TRIM(RDB$TRIGGER_NAME) AS N, TRIM(RDB$RELATION_NAME) AS T FROM RDB$TRIGGERS
        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VALID_BLR = 0 ORDER BY 1`
    );
    saida.invalidos = [
      ...procs.map(l => ({ nome: nome(l.n), tipo: 'procedure' })),
      ...gats.map(l => ({ nome: nome(l.n), tipo: 'gatilho', tabela: nome(l.t) }))
    ];
  });

  // 6. Quem depende de ORCAMENTO (a tabela onde o Motor criou ZR_PEDIDO).
  //    RDB$DEPENDENT_TYPE: 1 view, 2 gatilho, 5 procedure.
  await passo('dependemDoOrcamento', async () => {
    const linhas = await executar(
      `SELECT FIRST ${MAX_LINHAS} DISTINCT TRIM(RDB$DEPENDENT_NAME) AS N, RDB$DEPENDENT_TYPE AS TIPO
         FROM RDB$DEPENDENCIES
        WHERE TRIM(RDB$DEPENDED_ON_NAME) = 'ORCAMENTO'
        ORDER BY 1`
    );
    saida.dependemDoOrcamento = linhas.map(l => ({ nome: nome(l.n), tipo: Number(l.tipo) }));
  });

  return saida;
}

module.exports = { diagnosticoDaReserva, PALAVRAS_TABELA, PALAVRAS_COLUNA, PALAVRAS_FONTE };
