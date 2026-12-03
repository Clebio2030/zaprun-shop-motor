// motor/index.js
// Orquestrador do Motor ZapRun Shop.
//
// Ciclo:
//   1. GET /erp/handshake        → confirma o token e recebe a config de frota
//   2. Lê o catálogo do ERP desta máquina (erp/: Automec ou Linear) e agrupa
//      em produtos
//   3. Separa por empresa e compara o hash de CADA produto com o do último
//      envio confirmado — manda só os que mudaram
//   4. POST /erp/produtos/sync em lotes ordenados, com fail-fast
//   5. Só grava o estado depois que a API CONFIRMA a contagem entregue
//
// Regra de ouro herdada do Motor de Orçamentos e mantida: NUNCA confie só no
// 200. O hash é o carimbo de "chegou inteiro"; gravá-lo cedo demais faz o Motor
// esquecer alteração de preço que a API nunca recebeu.
//
// Diferença de desenho em relação ao Motor de Orçamentos: aqui NÃO há janela de
// datas. Catálogo não tem data de emissão — um preço muda sem que nenhuma
// coluna de data mude — então o ciclo LÊ o catálogo inteiro toda vez.
//
// Ler tudo não é o mesmo que ENVIAR tudo: o estado local guarda um hash por
// produto, e o envio leva só os que mudaram. Num cliente de 10 mil produtos,
// uma alteração de preço vira um POST com um produto em vez de dez mil. O
// catálogo completo vai uma vez por dia (fullACadaHoras) para reconciliar o que
// o incremental não enxerga — produto que sumiu do ERP, estado local defasado.

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const cron = require('node-cron');
const crypto = require('crypto');
const { logInfo, logWarn, logError } = require('../logger');
const { handshake, enviarProdutos, fatiarLote } = require('./sender');
const { erp, tipoErp } = require('./erp');
const {
  checkStateChanged,
  updateState,
  diffCatalogo,
  precisaFull
} = require('./syncState');

/** @typedef {import('../types/zaprun-shop').ProdutoCatalogo} ProdutoCatalogo */

const SOURCE_VERSION = require('../../package.json').version;

// Chave de estado para ERP de empresa única (view sem IDEMPRESA). Zero não é um
// IDEMPRESA válido em nenhum ERP que vimos, então não colide com empresa real.
const EMPRESA_UNICA = 0;

// Defaults usados quando o handshake não responde ou omite o campo. São
// DEFAULTS NO CÓDIGO de propósito — nunca no `.env`, que é preservado no update
// e por isso nunca propagaria uma mudança para a frota.
const PADRAO = {
  // A cada 30 minutos, das 08h às 22h.
  //
  // Mais apertado que o Motor de Orçamentos (que roda de hora em hora) porque
  // ESTOQUE muda a cada venda: de hora em hora, o "esgotado" da vitrine chega
  // até 60 minutos atrasado, e quem paga isso é o cliente final que compra o
  // que já acabou. Preço e descrição não precisariam disso — o estoque precisa.
  //
  // Este valor é só o FALLBACK de quando não se consegue falar com o servidor.
  // O ritmo real vem do handshake (`cronExprShop`), ajustável por empresa em
  // ErpSettings.shopCronExpr, sem release e sem tocar nesta máquina.
  cronExpr: '*/30 8-22 * * *',
  chunkSize: 500,           // cabe folgado no bodyParser de 5 MB do ZapRun
  // De quanto em quanto tempo mandar o catálogo COMPLETO em vez de só o que
  // mudou. O incremental é o caminho normal; o full reconcilia o que ele não
  // enxerga (produto que sumiu do ERP, estado local defasado). Uma vez por dia
  // é barato — e não tê-lo é caro no dia em que o estado local mentir.
  fullACadaHoras: 24
};

let cicloEmAndamento = false;
let cronTask = null;
let cronExprAtual = null;
let ultimoCiclo = null;

// ── Ciclo ────────────────────────────────────────────────────────────────────

async function runMotor() {
  if (cicloEmAndamento) {
    logWarn('[ZapRun] Ciclo anterior ainda em andamento. Ignorando este disparo.');
    return;
  }
  cicloEmAndamento = true;

  const inicio = Date.now();
  const dataReferencia = hojeFormatado();
  const resumo = { empresas: 0, produtos: 0, enviados: 0, inalterados: 0, falhas: 0, erro: null };

  try {
    const config = await resolverConfig();

    // O ritmo que o servidor manda vale a partir do PRÓXIMO disparo, sem
    // restart. Até a 1.3.15 o cron só era lido no boot: mudar
    // ErpSettings.shopCronExpr no painel não chegava à máquina até o serviço
    // reiniciar. Sem handshake, fica o ritmo que já estava — o default do
    // código não pode desfazer o que o servidor pediu por uma queda de rede.
    if (config.doServidor) aplicarCron(config.cronExpr);

    if (!config.ativo) {
      logWarn('[ZapRun] Integração desativada no servidor para esta empresa. Ciclo encerrado.');
      return;
    }

    const permitidas = Array.isArray(config.erpCompanyIds) && config.erpCompanyIds.length
      ? config.erpCompanyIds.map(Number)
      : null;

    logInfo(`[ZapRun] Iniciando ciclo — referência ${dataReferencia}.`);

    const { produtos, linhas } = await erp().extrairProdutos(permitidas);
    logInfo(`[ZapRun] View devolveu ${linhas} linha(s) → ${produtos.length} produto(s).`);
    resumo.produtos = produtos.length;

    if (produtos.length === 0) {
      await diagnosticarVazio(permitidas);
      return;
    }

    const porEmpresa = agruparPorEmpresa(produtos);
    resumo.empresas = porEmpresa.size;

    for (const [erpCompanyId, lista] of porEmpresa) {
      // Atalho barato: se o catálogo inteiro tem o mesmo hash do último envio
      // confirmado, nada mudou e nem vale comparar produto a produto.
      const { changed, hash } = checkStateChanged(erpCompanyId, lista);

      const { mudados, hashes, sumidos, primeiraVez } = diffCatalogo(erpCompanyId, lista);

      // Full quando é a primeira carga, quando o último full passou da validade,
      // ou quando o estado local não tem hash por produto (versão antiga do
      // Motor). Fora isso, incremental.
      const full = primeiraVez || precisaFull(erpCompanyId, config.fullACadaHoras);
      const aEnviar = full ? lista : mudados;
      const modo = full ? 'full' : 'incremental';

      if (!full && !changed && aEnviar.length === 0) {
        logInfo(
          `[ZapRun] Empresa ${erpCompanyId}: ${lista.length} produto(s), nada mudou. Pulando envio.`
        );
        resumo.inalterados++;
        continue;
      }

      // Produto que o ERP parou de mandar. O incremental não comunica isso —
      // aparece no log para alguém decidir, e o full periódico é o que dá ao
      // servidor a lista completa para reconciliar.
      if (sumidos.length > 0) {
        logWarn(
          `[ZapRun] Empresa ${erpCompanyId}: ${sumidos.length} produto(s) sumiram da view (inativados no ERP?): ${sumidos.slice(0, 10).join(', ')}`
        );
      }

      if (full) {
        logInfo(
          `[ZapRun] Empresa ${erpCompanyId}: enviando o catálogo COMPLETO — ${lista.length} produto(s). ` +
            (primeiraVez ? 'Primeira carga.' : `Reconciliação periódica (a cada ${config.fullACadaHoras}h).`)
        );
      } else {
        logInfo(
          `[ZapRun] Empresa ${erpCompanyId}: enviando ${aEnviar.length} de ${lista.length} produto(s) — só o que mudou.`
        );
      }

      const ok = await enviarEmpresa({
        erpCompanyId,
        produtos: aEnviar,
        chunkSize: config.chunkSize,
        meta: { dataReferencia, syncMode: modo }
      });

      if (ok) {
        // Os hashes do catálogo INTEIRO, não só dos enviados: os que não mudaram
        // já estavam corretos no servidor, e regravá-los mantém o estado fiel ao
        // que existe lá. Salvar só os enviados faria o ciclo seguinte achar que
        // todo o resto mudou.
        updateState(erpCompanyId, hash, hashes, full);
        resumo.enviados++;
        logInfo(`[ZapRun] Empresa ${erpCompanyId}: entrega confirmada — estado salvo.`);
      } else {
        resumo.falhas++;
        logWarn(
          `[ZapRun] Empresa ${erpCompanyId}: estado NÃO salvo. O próximo ciclo reenviará o que faltou.`
        );
      }
    }
  } catch (err) {
    resumo.erro = err.message;
    logError('[ZapRun] Erro inesperado no ciclo do motor:', err);
  } finally {
    cicloEmAndamento = false;
    const duracaoMs = Date.now() - inicio;
    ultimoCiclo = { ...resumo, dataReferencia, duracaoMs, em: new Date().toISOString() };
    logInfo(
      `[ZapRun] Ciclo concluído: empresas=${resumo.empresas}, produtos=${resumo.produtos}, enviadas=${resumo.enviados}, inalteradas=${resumo.inalterados}, falhas=${resumo.falhas}, duração=${duracaoMs}ms.`
    );
  }
}

/**
 * Envia o catálogo de UMA empresa como um stream de lotes ordenado.
 *
 * `snapshotId` identifica a entrega inteira; `expectedTotal` é congelado antes
 * do primeiro lote. Ao primeiro lote que falha, aborta (fail-fast): empurrar os
 * seguintes só gravaria metade do catálogo e mascararia a falha. Sem hash
 * salvo, o próximo ciclo refaz a entrega inteira.
 *
 * @returns {Promise<boolean>} true só se a API confirmou TODOS os produtos.
 */
async function enviarEmpresa({ erpCompanyId, produtos, chunkSize, meta }) {
  const expectedTotal = produtos.length;
  const snapshotId = crypto.randomUUID();
  const lotes = fatiarLote(produtos, chunkSize);
  let recebidosConfirmados = 0;
  // Acumulados, não os do último lote: sem isto o log mostrava "confirmou 4859
  // ... novos=359" e 359 era só o tamanho do último lote, o que parecia perda
  // de dado.
  let novos = 0;
  let atualizados = 0;
  let iguais = 0;

  for (let i = 0; i < lotes.length; i++) {
    if (lotes.length > 1) {
      logInfo(
        `[ZapRun] Empresa ${erpCompanyId}: lote ${i + 1}/${lotes.length} (${lotes[i].length} produtos)...`
      );
    }

    const resp = await enviarProdutos({
      ...meta,
      sourceVersion: SOURCE_VERSION,
      snapshotId,
      erpCompanyId: erpCompanyId === EMPRESA_UNICA ? null : erpCompanyId,
      expectedTotal,
      chunkInfo: { atual: i + 1, total: lotes.length },
      produtos: lotes[i]
    });

    if (!resp.ok) {
      logWarn(
        `[ZapRun] Empresa ${erpCompanyId}: lote ${i + 1}/${lotes.length} falhou — abortando entrega (snapshot ${snapshotId}).`
      );
      return false;
    }

    const p = resp.persisted || {};
    recebidosConfirmados += Number(p.received || 0);
    novos += Number(p.inserted || 0);
    atualizados += Number(p.updated || 0);
    iguais += Number(p.unchanged || 0);

    if (Array.isArray(p.rejected) && p.rejected.length > 0) {
      // Produto rejeitado é produto que não aparece na loja. Tem que aparecer
      // nomeado no log, senão ninguém descobre sem RDP na máquina do cliente.
      logWarn(
        `[ZapRun] Empresa ${erpCompanyId}: a API rejeitou ${p.rejected.length} produto(s): ${p.rejected.slice(0, 10).join(', ')}`
      );
      return false;
    }

    if (i + 1 === lotes.length) {
      logInfo(
        `[ZapRun] Empresa ${erpCompanyId}: API confirmou ${recebidosConfirmados} de ${expectedTotal} (novos=${novos}, atualizados=${atualizados}, iguais=${iguais}).`
      );
    }
  }

  // Verificação fim-a-fim. É ISTO que autoriza gravar o hash — não o 200.
  if (recebidosConfirmados !== expectedTotal) {
    logError(
      `[ZapRun] Empresa ${erpCompanyId}: API recebeu ${recebidosConfirmados}, esperado ${expectedTotal} — entrega truncada (snapshot ${snapshotId}).`
    );
    return false;
  }

  return true;
}

// ── Config ───────────────────────────────────────────────────────────────────

// Para qual Motor o token precisa ter sido emitido. O servidor recusa com 403
// um token de outro escopo — aqui só conferimos para AVISAR cedo, no handshake,
// em vez de o implantador descobrir pelo primeiro envio que falha horas depois.
const ESCOPO_ESPERADO = 'shop';

/** Handshake com fallback nos defaults do código. Nunca lança. */
async function resolverConfig() {
  const remoto = await handshake();

  if (remoto && remoto.escopo && remoto.escopo !== ESCOPO_ESPERADO) {
    logError(
      `[ZapRun] TOKEN ERRADO: este é o Motor do Shop, mas o ZAPRUN_TOKEN do backend/.env foi emitido para "${remoto.escopo}". ` +
        'Gere um token em Loja > Motor do ERP no painel do ZapRun e troque o ZAPRUN_TOKEN. O envio vai falhar com 403 até lá.'
    );
  }

  // O painel diz qual ERP a loja usa (Loja > Integração ERP). Se não bate com o
  // desta máquina, alguém instalou a opção errada — ou escolheu errado na tela.
  // Não bloqueia: o catálogo continua chegando, e o aviso diz onde olhar.
  if (remoto && remoto.erpSistema && remoto.erpSistema !== tipoErp()) {
    logWarn(
      `[ZapRun] O painel do ZapRun diz que esta loja usa "${remoto.erpSistema}", mas este Motor foi instalado como "${tipoErp()}". ` +
        'Confira a escolha em Loja > Integração ERP, ou reinstale o Motor com a opção certa.'
    );
  }

  if (!remoto) {
    // Servidor fora do ar não pode parar o Motor: ele segue com os defaults e
    // tenta de novo no próximo ciclo. O que NÃO fazemos é assumir `ativo` —
    // isso vem do servidor; sem resposta, mantemos ativo para não perder
    // atualização de catálogo por instabilidade de rede nossa.
    logWarn('[ZapRun] Sem handshake — seguindo com a configuração padrão do código.');
    return { ativo: true, ...PADRAO, erpCompanyIds: null, doServidor: false };
  }

  return {
    doServidor: true,
    ativo: remoto.ativo !== false,
    cronExpr: remoto.cronExprShop || remoto.cronExpr || PADRAO.cronExpr,
    chunkSize: Number(remoto.chunkSizeShop || remoto.chunkSize) || PADRAO.chunkSize,
    fullACadaHoras: Number(remoto.fullACadaHoras) || PADRAO.fullACadaHoras,
    erpCompanyIds: remoto.erpCompanyIds || null,
    empresa: remoto.empresa || null
  };
}

/**
 * Separa os produtos por empresa do ERP.
 *
 * Produto sem `erpCompanyId` (view de empresa única) cai na chave
 * EMPRESA_UNICA, para que o estado e o hash existam do mesmo jeito.
 *
 * @param {ProdutoCatalogo[]} produtos
 * @returns {Map<number, ProdutoCatalogo[]>}
 */
function agruparPorEmpresa(produtos) {
  const mapa = new Map();
  for (const p of produtos) {
    const id = p.erpCompanyId === null || p.erpCompanyId === undefined
      ? EMPRESA_UNICA
      : Number(p.erpCompanyId);
    if (!mapa.has(id)) mapa.set(id, []);
    mapa.get(id).push(p);
  }
  return mapa;
}

/**
 * Ciclo sem nenhum produto é ambíguo: pode ser "a view está vazia" ou "o token
 * autoriza outra empresa". Distinguir isso pelo log evita uma sessão de RDP na
 * máquina do cliente.
 */
async function diagnosticarVazio(permitidas) {
  try {
    const noErp = await erp().listarEmpresasDoErp();
    if (noErp.length === 0) {
      logWarn(
        `[ZapRun] Nenhum produto em ${erp().origem} — ${erp().dicaVazio}`
      );
      return;
    }
    if (permitidas && !noErp.some(id => permitidas.includes(id))) {
      logWarn(
        `[ZapRun] Nenhum produto: o token autoriza a(s) empresa(s) [${permitidas.join(', ')}], mas a view só tem [${noErp.join(', ')}]. Corrija o token no painel.`
      );
      return;
    }
    logInfo('[ZapRun] Nenhum produto na view. Nada a enviar.');
  } catch (err) {
    logWarn(`[ZapRun] Nenhum produto (diagnóstico da view falhou: ${err.message}).`);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function hojeFormatado() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Estado exposto em GET /status do servidor local. */
function estadoDoMotor() {
  return {
    erp: tipoErp(),
    cicloEmAndamento,
    cronExpr: cronExprAtual,
    ultimoCiclo,
    sourceVersion: SOURCE_VERSION
  };
}

// ── Cron ─────────────────────────────────────────────────────────────────────

/**
 * (Re)agenda o cron. A expressão vem do handshake, então o servidor pode mudar
 * o ritmo da frota inteira sem release e sem tocar no `.env` de ninguém.
 */
function aplicarCron(expr) {
  if (!cron.validate(expr)) {
    logWarn(
      `[ZapRun] Expressão de cron inválida vinda do servidor ("${expr}"). Mantendo "${cronExprAtual || PADRAO.cronExpr}".`
    );
    return;
  }
  if (expr === cronExprAtual) return;

  if (cronTask) cronTask.stop();
  cronTask = cron.schedule(expr, () => {
    logInfo(`[ZapRun] Cron disparado (${expr}).`);
    runMotor();
  });
  cronExprAtual = expr;
  logInfo(`[ZapRun] Motor agendado — cron: ${expr}.`);
}

// ── Bootstrap ────────────────────────────────────────────────────────────────
// ZAPRUN_DISABLE_BOOTSTRAP=true permite que os testes carreguem este módulo sem
// subir cron nem conectar no Firebird.
if (process.env.ZAPRUN_DISABLE_BOOTSTRAP !== 'true') {
  aplicarCron(PADRAO.cronExpr);

  // Prepara o banco antes do primeiro ciclo — no Automec, aplica as views no
  // Firebird; no Linear, nada. Falha aqui não pode derrubar o serviço: sem
  // view, o ciclo loga o erro e tenta de novo depois. Um ERP_TIPO inválido
  // também cai aqui, e fica no log com a lista do que é suportado.
  Promise.resolve()
    .then(() => {
      logInfo(`[ZapRun] ERP desta instalação: ${erp().nome}.`);
      return erp().prepararBanco();
    })
    .catch(err => logError('[ZapRun] Erro ao preparar o banco do ERP no boot:', err))
    .then(() => {
      // Roda o primeiro ciclo já, e ele mesmo reagenda com o ritmo que o
      // servidor manda. Sem isto, uma instalação nova ficaria até uma hora sem
      // enviar nada, e o implantador não teria como saber se funcionou antes de
      // ir embora.
      runMotor();
    });
}

/** Para o agendamento (testes e desligamento). */
function pararCron() {
  if (cronTask) cronTask.stop();
  cronTask = null;
  cronExprAtual = null;
}

module.exports = {
  runMotor,
  pararCron,
  enviarEmpresa,
  agruparPorEmpresa,
  estadoDoMotor,
  EMPRESA_UNICA,
  PADRAO
};
