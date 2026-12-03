// tools/fb-teste/testar-reserva.js
// O diagnóstico da reserva de estoque (v1.3.16) roda em FB 2.5/3/4/5 e acha o
// que procura: tabela de pedido, coluna de reserva, procedimento que fala de
// reserva, gatilho que mexe em QTDEATUAL. Cria e apaga os próprios objetos
// (prefixo ZRT_) no banco de TESTE.
//
//   FB_PORT=3056 FB_DATABASE=/firebird/data/automec.fdb node tools/fb-teste/testar-reserva.js

process.env.FB_HOST = process.env.FB_HOST || '127.0.0.1';
process.env.FB_PORT = process.env.FB_PORT || '3055';
process.env.FB_DATABASE = process.env.FB_DATABASE || '/firebird/data/automec.fdb';

const assert = require('node:assert');
const path = require('path');
const { executar } = require(path.join(__dirname, '../../backend/src/motor/firebirdEscrita'));
const { diagnosticoDaReserva } = require(path.join(__dirname, '../../backend/src/motor/erp/automec-reserva'));

const existe = async (sql, n) => Number((await executar(sql, [n]))[0].q) > 0;
const tabela = n => existe('SELECT COUNT(*) AS Q FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?', n);
const proc = n => existe('SELECT COUNT(*) AS Q FROM RDB$PROCEDURES WHERE TRIM(RDB$PROCEDURE_NAME) = ?', n);
const gatilho = n => existe('SELECT COUNT(*) AS Q FROM RDB$TRIGGERS WHERE TRIM(RDB$TRIGGER_NAME) = ?', n);

async function limpar() {
  if (await gatilho('ZRT_PEDPROD_AI')) await executar('DROP TRIGGER ZRT_PEDPROD_AI');
  if (await proc('ZRT_RESERVAR')) await executar('DROP PROCEDURE ZRT_RESERVAR');
  if (await tabela('ZRT_PEDPROD')) await executar('DROP TABLE ZRT_PEDPROD');
}

(async () => {
  await limpar();
  await executar('CREATE TABLE ZRT_PEDPROD (NRPEDIDO INTEGER, CDPRODUTO VARCHAR(10), QTDERESERVADA NUMERIC(15,3))');
  await executar(
    "CREATE PROCEDURE ZRT_RESERVAR AS DECLARE VARIABLE X INTEGER; BEGIN /* separa a RESERVA do pedido */ X = 1; END"
  );
  await executar(
    'CREATE TRIGGER ZRT_PEDPROD_AI FOR ZRT_PEDPROD ACTIVE AFTER INSERT AS BEGIN /* baixa QTDEATUAL */ END'
  );

  try {
    const r = await diagnosticoDaReserva(executar);
    assert.deepStrictEqual(r.erros, [], `consultas com erro: ${r.erros.join(' | ')}`);

    const t = r.tabelas.find(x => x.nome === 'ZRT_PEDPROD');
    assert.ok(t, 'tabela de pedido não apareceu');
    assert.deepStrictEqual(t.colunas, ['NRPEDIDO', 'CDPRODUTO', 'QTDERESERVADA']);
    assert.ok(r.tabelas.some(x => x.nome === 'ORCAMENTO'), 'ORCAMENTO entra sempre');

    assert.ok(r.colunasSuspeitas.some(c => c.tabela === 'ZRT_PEDPROD' && c.coluna === 'QTDERESERVADA'));

    const p = r.mexemNoEstoque.find(x => x.nome === 'ZRT_RESERVAR');
    assert.ok(p && p.tipo === 'procedure' && p.falaDeReserva === true, 'procedimento de reserva não apareceu');
    const g = r.mexemNoEstoque.find(x => x.nome === 'ZRT_PEDPROD_AI');
    assert.ok(g && g.tabela === 'ZRT_PEDPROD' && g.ativo && g.falaDeReserva === false, 'gatilho de QTDEATUAL não apareceu');
    assert.ok(r.gatilhos.some(x => x.nome === 'ZRT_PEDPROD_AI' && x.valido !== false));

    assert.ok(Array.isArray(r.invalidos));
    assert.ok(Array.isArray(r.dependemDoOrcamento));
    console.log(
      `OK FB porta ${process.env.FB_PORT}: ${r.tabelas.length} tabela(s), ${r.colunasSuspeitas.length} coluna(s) suspeita(s), ` +
        `${r.mexemNoEstoque.length} objeto(s) no estoque, ${r.invalidos.length} inválido(s), ` +
        `${r.dependemDoOrcamento.length} dependente(s) de ORCAMENTO, ${JSON.stringify(r).length} bytes.`
    );
  } finally {
    await limpar();
  }
})().catch(err => {
  console.error('FALHOU:', err.message);
  process.exit(1);
});
