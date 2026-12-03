// Diagnóstico da reserva de estoque sem Firebird: um `executar` de mentira
// responde pelo pedaço de SQL. O teste com banco de verdade (FB 2.5/3/4/5) é
// tools/fb-teste/testar-reserva.js.

const test = require('node:test');
const assert = require('node:assert');
const { diagnosticoDaReserva } = require('./automec-reserva');

const falso = respostas => async sql => {
  for (const [trecho, resposta] of respostas) {
    if (sql.includes(trecho)) {
      if (resposta instanceof Error) throw resposta;
      return resposta;
    }
  }
  return [];
};

test('acha tabela de pedido, coluna de reserva e objeto inválido', async () => {
  const r = await diagnosticoDaReserva(
    falso([
      ['FROM RDB$RELATIONS\n', [{ n: 'PEDPROD', v: 0 }, { n: 'V_ESTOQUE', v: 1 }]],
      ['FROM RDB$RELATION_FIELDS\n        WHERE TRIM', [
        { t: 'PEDPROD', c: 'NRPEDIDO' },
        { t: 'PEDPROD', c: 'QTDERESERVADA' },
        { t: 'V_ESTOQUE', c: 'DISPONIVEL' }
      ]],
      ['rf.RDB$FIELD_NAME CONTAINING', [{ t: 'PEDPROD', c: 'QTDERESERVADA' }]],
      ['RDB$TRIGGER_TYPE', [{ n: 'TG_PEDPROD', t: 'PEDPROD', tipo: 2, inativo: 0, valido: 0 }]],
      ['RDB$PROCEDURE_SOURCE CONTAINING', [{ n: 'SP_RESERVA', valido: 1, r: 1 }]],
      ['RDB$TRIGGER_SOURCE CONTAINING', [{ n: 'TG_PEDPROD', t: 'PEDPROD', valido: 0, inativo: 0, r: 0 }]],
      ['FROM RDB$PROCEDURES\n        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VALID_BLR = 0', []],
      ['FROM RDB$TRIGGERS\n        WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VALID_BLR = 0', [{ n: 'TG_PEDPROD', t: 'PEDPROD' }]],
      ['RDB$DEPENDENCIES', [{ n: 'SP_CONVERTE_ORC', tipo: 5 }]]
    ])
  );

  assert.deepStrictEqual(r.erros, []);
  assert.deepStrictEqual(r.tabelas, [
    { nome: 'PEDPROD', view: false, colunas: ['NRPEDIDO', 'QTDERESERVADA'] },
    { nome: 'V_ESTOQUE', view: true, colunas: ['DISPONIVEL'] }
  ]);
  assert.deepStrictEqual(r.colunasSuspeitas, [{ tabela: 'PEDPROD', coluna: 'QTDERESERVADA' }]);
  assert.deepStrictEqual(r.gatilhos, [{ nome: 'TG_PEDPROD', tabela: 'PEDPROD', tipo: 2, ativo: true, valido: false }]);
  assert.deepStrictEqual(r.mexemNoEstoque.map(m => [m.nome, m.tipo, m.falaDeReserva, m.valido]), [
    ['SP_RESERVA', 'procedure', true, true],
    ['TG_PEDPROD', 'gatilho', false, false]
  ]);
  assert.deepStrictEqual(r.invalidos, [{ nome: 'TG_PEDPROD', tipo: 'gatilho', tabela: 'PEDPROD' }]);
  assert.deepStrictEqual(r.dependemDoOrcamento, [{ nome: 'SP_CONVERTE_ORC', tipo: 5 }]);
});

test('consulta que falha vira linha em erros e o resto segue', async () => {
  const r = await diagnosticoDaReserva(
    falso([
      ['RDB$VALID_BLR AS VALIDO\n         FROM RDB$TRIGGERS', new Error('Column unknown RDB$VALID_BLR')],
      ['rf.RDB$FIELD_NAME CONTAINING', [{ t: 'PRODUTO', c: 'ESTOQUEBLOQ' }]]
    ])
  );
  assert.strictEqual(r.erros.length, 1);
  assert.match(r.erros[0], /^gatilhos: Column unknown/);
  assert.deepStrictEqual(r.colunasSuspeitas, [{ tabela: 'PRODUTO', coluna: 'ESTOQUEBLOQ' }]);
});

test('só lê: nenhuma instrução que escreva no banco', async () => {
  const vistos = [];
  await diagnosticoDaReserva(async sql => {
    vistos.push(sql);
    return [];
  });
  assert.ok(vistos.length >= 6);
  for (const sql of vistos) {
    assert.match(sql.trim(), /^SELECT /, `não é SELECT: ${sql.slice(0, 60)}`);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|EXECUTE)\b/i);
  }
});
