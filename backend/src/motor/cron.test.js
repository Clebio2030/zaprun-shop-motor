// O ritmo do Motor vem do servidor (ErpSettings.shopCronExpr) e vale a partir
// do ciclo seguinte, sem restart. Até a 1.3.15 só era lido no boot.
// Sem rede e sem Firebird: handshake, ERP e logger são trocados por dublês.

process.env.ZAPRUN_DISABLE_BOOTSTRAP = 'true';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

let remoto = null;
const dublê = (arquivo, exports) => {
  const id = require.resolve(path.join(__dirname, arquivo));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
dublê('../logger', { logInfo() {}, logWarn() {}, logError() {} });
dublê('./sender', {
  handshake: async () => remoto,
  enviarProdutos: async () => true,
  fatiarLote: lista => [lista]
});
dublê('./erp', {
  tipoErp: () => 'automec',
  erp: () => ({
    nome: 'Automec',
    origem: 'teste',
    dicaVazio: '',
    extrairProdutos: async () => ({ produtos: [], linhas: 0 }),
    listarEmpresasDoErp: async () => []
  })
});

const { runMotor, estadoDoMotor, pararCron } = require('./index');

test.after(() => pararCron());

test('o cron do handshake vale no ciclo seguinte, sem restart', async () => {
  remoto = { ativo: true, cronExprShop: '*/2 7-22 * * *' };
  await runMotor();
  assert.strictEqual(estadoDoMotor().cronExpr, '*/2 7-22 * * *');

  remoto = { ativo: true, cronExprShop: '*/15 8-22 * * *' };
  await runMotor();
  assert.strictEqual(estadoDoMotor().cronExpr, '*/15 8-22 * * *');
});

test('sem handshake, fica o ritmo que o servidor pediu (não volta ao default)', async () => {
  remoto = { ativo: true, cronExprShop: '*/2 7-22 * * *' };
  await runMotor();
  remoto = null;
  await runMotor();
  assert.strictEqual(estadoDoMotor().cronExpr, '*/2 7-22 * * *');
});

test('integração desligada no servidor ainda recebe o ritmo novo', async () => {
  remoto = { ativo: false, cronExprShop: '*/5 8-22 * * *' };
  await runMotor();
  assert.strictEqual(estadoDoMotor().cronExpr, '*/5 8-22 * * *');
});

test('expressão inválida do servidor é ignorada', async () => {
  remoto = { ativo: true, cronExprShop: '*/2 7-22 * * *' };
  await runMotor();
  remoto = { ativo: true, cronExprShop: 'a cada 2 minutos' };
  await runMotor();
  assert.strictEqual(estadoDoMotor().cronExpr, '*/2 7-22 * * *');
});
