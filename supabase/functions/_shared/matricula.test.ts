/**
 * Testes da orquestração de matrícula.
 *
 *     node --test supabase/functions/_shared/matricula.test.ts
 *
 * Nenhum teste toca a rede. O que importa aqui é a **idempotência**: sem
 * `Delete*` na API do Sponte, repetir um passo cria duplicata que ninguém
 * consegue apagar.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  contatoNoSponte,
  type DadosMatricula,
  ehMenorDeIdade,
  executarMatricula,
  idadeEm,
  nascimentoDoResponsavel,
  pagamentoConfirmado,
  PASSOS,
  precisaDeResponsavel,
  problemaNoResponsavelDoMenor,
  progressoVazio,
  promoverMatricula,
  ROTULO_PASSO,
  ajustarVencimentos,
  SITUACAO_ALUNO,
  SITUACAO_TURMA,
} from "./matricula.ts";

const CRED = { codigoCliente: 489528, token: "tokenfalso12" };

const DADOS: DadosMatricula = {
  nome: "Maria da Silva Souza",
  cpf: "529.982.247-25",
  dataNascimento: "1995-05-20",
  email: "maria@exemplo.com",
  celular: "(11) 98765-4321",
  sponteTurmaId: 135,
  sponteCursoId: 18,
  planoCursoId: 14,
  bolsaId: null,
  valorParcela: 129,
  parcelas: 10,
  formaCobrancaId: -29,   // Pix Sponte Pay 2.0
  parcelasCartao: 1,
};

/** `fetch` falso que devolve um envelope SOAP por operação. */
function fetchFalso(porOperacao: Record<string, string>) {
  const chamadas: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const corpo = String(init.body);
    const op = corpo.match(/<(\w+) xmlns="http:\/\/api\.sponteeducacional\.net\.br\/">/)?.[1] ?? "?";
    chamadas.push(op);
    const interno = porOperacao[op] ?? "<wsVazio><RetornoOperacao>01 - OK</RetornoOperacao></wsVazio>";
    const escapado = interno
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return new Response(
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>` +
      `<${op}Response xmlns="http://api.sponteeducacional.net.br/">` +
      `<${op}Result>${escapado}</${op}Result></${op}Response></soap:Body></soap:Envelope>`,
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, chamadas };
}

const CPF_LIVRE =
  "<wsAluno><RetornoOperacao>43 - Nenhum registro foi encontrado para os parâmetros de busca informados.</RetornoOperacao><AlunoID>0</AlunoID></wsAluno>";

/* ------------------------------------------------------------------ *
 * Situações
 * ------------------------------------------------------------------ */

test("as situações usadas batem com a base real", () => {
  // Levantadas de GetSituacoesAlunosTurma e GetSituacoesAlunos em 05/10/2026.
  assert.equal(SITUACAO_TURMA.PRE_MATRICULA, -11);
  assert.equal(SITUACAO_TURMA.CURSANDO, -3);
  assert.equal(SITUACAO_ALUNO.INTERESSADO, -3);
  assert.equal(SITUACAO_ALUNO.ATIVO, -1);
});

test("todo passo tem rótulo para a tela", () => {
  for (const p of PASSOS) {
    assert.ok(ROTULO_PASSO[p], `passo ${p} sem rótulo`);
  }
});

/* ------------------------------------------------------------------ *
 * Simulação — o padrão
 * ------------------------------------------------------------------ */

test("simular é o padrão: nada é escrito sem pedir", async () => {
  // A trava existe porque o token é de produção e não há Delete* na API.
  const { fetchImpl, chamadas } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl });

  assert.equal(chamadas.includes("InsertAlunos3"), false);
  assert.equal(chamadas.includes("InsertMatricula"), false);
  assert.equal(chamadas.includes("InsertPlano"), false);
});

test("simulação percorre todos os passos e devolve link", async () => {
  const { fetchImpl } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl });

  assert.equal(p.erro, null);
  assert.equal(p.ultimoPasso, "gerar_link");
  assert.ok(p.sponteAlunoId);
  assert.ok(p.contratoId);
  assert.ok(p.contaReceberId);
  assert.ok(p.linkPagamento);
});

test("ids simulados são negativos — nunca se confundem com reais", async () => {
  const { fetchImpl } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl });

  assert.ok(p.sponteAlunoId! < 0, "AlunoID simulado deveria ser negativo");
  assert.ok(p.contratoId! < 0);
  assert.ok(p.contaReceberId! < 0);
});

/* ------------------------------------------------------------------ *
 * Responsável financeiro
 * ------------------------------------------------------------------ */

test("aluno sem responsável informado não ganha cadastro de responsável", () => {
  // O segundo cadastro com o mesmo CPF quebrava o cartão recorrente.
  assert.equal(precisaDeResponsavel(DADOS), false);
  assert.equal(precisaDeResponsavel({ ...DADOS, responsavelNome: "  " }), false);
});

test("responsável com o CPF do próprio aluno conta como sem responsável", () => {
  assert.equal(precisaDeResponsavel({
    ...DADOS, responsavelNome: "Maria", responsavelCpf: "52998224725",
  }), false);
});

test("menor com responsável de outro CPF continua com responsável", () => {
  assert.equal(precisaDeResponsavel({
    ...DADOS, responsavelNome: "Joana Souza", responsavelCpf: "111.444.777-35",
  }), true);
});

/* ------------------------------------------------------------------ *
 * Menor com o CPF do aluno no lugar do responsável (fichas 614 e 654)
 * ------------------------------------------------------------------ */

const HOJE_MENOR = new Date(2026, 11, 18);

/** A ficha 654 como chegou: o CPF do responsável é o do aluno. */
const MENOR_CPF_REPETIDO: DadosMatricula = {
  ...DADOS,
  nome: "Gabriel Teste", dataNascimento: "2013-08-17",
  responsavelNome: "Henrique Teste", responsavelCpf: "529.982.247-25",
  responsavelDataNascimento: "1973-06-20",
};

test("idadeEm conta o aniversário que ainda não chegou", () => {
  assert.equal(idadeEm("2008-12-18", HOJE_MENOR), 18, "faz 18 hoje");
  assert.equal(idadeEm("2008-12-19", HOJE_MENOR), 17, "faz 18 amanhã");
  assert.equal(idadeEm("2013-08-17", HOJE_MENOR), 13);
});

test("idadeEm devolve null para data ausente ou inexistente", () => {
  for (const v of [null, undefined, "", "17/08/2013", "2013-02-30"]) {
    assert.equal(idadeEm(v, HOJE_MENOR), null, String(v));
  }
});

test("ehMenorDeIdade: 18 completos já não é menor; sem data, também não", () => {
  assert.equal(ehMenorDeIdade("2008-12-19", HOJE_MENOR), true);
  assert.equal(ehMenorDeIdade("2008-12-18", HOJE_MENOR), false);
  assert.equal(ehMenorDeIdade(null, HOJE_MENOR), false);
});

test("menor com o CPF do aluno no responsável é apontado", () => {
  assert.equal(problemaNoResponsavelDoMenor(MENOR_CPF_REPETIDO, HOJE_MENOR),
    "responsavel_com_cpf_do_aluno");
  // Com e sem máscara é o mesmo CPF.
  assert.equal(problemaNoResponsavelDoMenor(
    { ...MENOR_CPF_REPETIDO, responsavelCpf: "52998224725" }, HOJE_MENOR),
    "responsavel_com_cpf_do_aluno");
});

test("menor sem responsável é apontado; com responsável de outro CPF, não", () => {
  assert.equal(problemaNoResponsavelDoMenor(
    { ...MENOR_CPF_REPETIDO, responsavelNome: " " }, HOJE_MENOR), "responsavel_ausente");
  assert.equal(problemaNoResponsavelDoMenor(
    { ...MENOR_CPF_REPETIDO, responsavelCpf: "111.444.777-35" }, HOJE_MENOR), null);
});

test("adulto com o próprio CPF no responsável continua aceito", () => {
  // A regra de 11/11/2026: o adulto não ganha um segundo cadastro.
  assert.equal(problemaNoResponsavelDoMenor(
    { ...MENOR_CPF_REPETIDO, dataNascimento: "1995-05-20" }, HOJE_MENOR), null);
  assert.equal(problemaNoResponsavelDoMenor(
    { ...DADOS, dataNascimento: "1995-05-20" }, HOJE_MENOR), null);
});

test("menor com o CPF do aluno no responsável: nada é escrito no Sponte", async () => {
  const { fetchImpl, chamadas } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p = await executarMatricula(CRED, MENOR_CPF_REPETIDO, progressoVazio(),
    { fetchImpl, simular: false });

  assert.deepEqual(chamadas, [], "nem a leitura do CPF chega a rodar");
  assert.equal(p.sponteAlunoId, null);
  assert.equal(p.contratoId, null);
  assert.match(p.erro ?? "", /CPF do responsável é o mesmo do aluno/);
});

test("ficha que já passou do responsável não é barrada na retomada", async () => {
  // A 654 tem matrícula e cobrança: reabrir o checkout não pode virar erro.
  const feita = {
    ...progressoVazio(),
    sponteAlunoId: 1163, contratoId: 1297, ultimoPasso: "criar_matricula" as const,
  };
  const { fetchImpl } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p = await executarMatricula(CRED, MENOR_CPF_REPETIDO, feita, { fetchImpl });

  assert.equal(p.erro, null);
  assert.ok(p.linkPagamento);
});

test("aluno maior: nenhuma chamada de responsável chega ao Sponte", async () => {
  const { fetchImpl, chamadas } = fetchFalso({
    GetAlunos4: "<wsAluno><RetornoOperacao>01 - OK</RetornoOperacao><AlunoID>4321</AlunoID></wsAluno>",
  });
  const p = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl, simular: false });

  assert.equal(chamadas.includes("InsertResponsaveis2"), false);
  assert.equal(chamadas.includes("GetResponsaveis2"), false);
  assert.equal(chamadas.includes("GetResponsavelFinanceiro"), false);
  assert.equal(p.responsavelId, null);
  assert.notEqual(p.erroPasso, "criar_responsavel");
});

test("menor: o responsável é procurado e criado", async () => {
  const { fetchImpl, chamadas } = fetchFalso({
    GetAlunos4: "<wsAluno><RetornoOperacao>01 - OK</RetornoOperacao><AlunoID>4321</AlunoID></wsAluno>",
    InsertResponsaveis2: "<wsResponsavel><RetornoOperacao>01 - OK</RetornoOperacao><ResponsavelID>77</ResponsavelID></wsResponsavel>",
  });
  const p = await executarMatricula(CRED, {
    ...DADOS, responsavelNome: "Joana Souza", responsavelCpf: "111.444.777-35",
  }, progressoVazio(), { fetchImpl, simular: false });

  assert.equal(chamadas.includes("InsertResponsaveis2"), true);
  assert.equal(p.responsavelId, 77);
});

/** O corpo SOAP de cada `InsertResponsaveis2` que chegou ao Sponte. */
function capturandoResponsavel() {
  const { fetchImpl: base } = fetchFalso({
    GetAlunos4: "<wsAluno><RetornoOperacao>01 - OK</RetornoOperacao><AlunoID>4321</AlunoID></wsAluno>",
    InsertResponsaveis2: "<wsResponsavel><RetornoOperacao>01 - OK</RetornoOperacao><ResponsavelID>77</ResponsavelID></wsResponsavel>",
  });
  const corpos: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (String(init.body).includes("<InsertResponsaveis2 ")) corpos.push(String(init.body));
    return base(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, corpos };
}

test("menor: o responsável vai ao Sponte com o nascimento dele, não o do aluno", async () => {
  // Em 13/11/2026 o contrato não pôde ser assinado: o responsável tinha
  // sido criado com a data do aluno, e a assinatura o via como menor.
  const { fetchImpl, corpos } = capturandoResponsavel();
  await executarMatricula(CRED, {
    ...DADOS, dataNascimento: "2012-05-20",
    responsavelNome: "Joana Souza", responsavelCpf: "111.444.777-35",
    responsavelDataNascimento: "1980-03-10",
  }, progressoVazio(), { fetchImpl, simular: false });

  assert.equal(corpos.length, 1);
  assert.match(corpos[0], /<dDataNascimento>1980-03-10/);
  assert.doesNotMatch(corpos[0], /2012-05-20/);
});

/* ------------------------------------------------------------------ *
 * Responsável que já existe (irmão, ex-aluno)
 * ------------------------------------------------------------------ */

const RESP_EXISTENTE =
  "<wsResponsavel><RetornoOperacao>01 - OK</RetornoOperacao><ResponsavelID>610</ResponsavelID>"
  + "<Nome>Renata Ribeiro</Nome><CPFCNPJ>111.444.777-35</CPFCNPJ><DataNascimento>10/03/1980</DataNascimento>"
  + "<CEP>30.000-000</CEP><Endereco>Rua A</Endereco><NumeroEndereco>10</NumeroEndereco>"
  + "<Email>renata@exemplo.com</Email><Celular>(31) 99999-0000</Celular><TipoPessoa>Física</TipoPessoa>"
  + "<Alunos><wsAlunos><AlunoID>1096</AlunoID></wsAlunos></Alunos></wsResponsavel>";

/**
 * O Sponte de um aluno novo cujo responsável já é de um irmão.
 *
 * `GetResponsavelFinanceiro` responde "nenhum" até o `UpdateResponsaveis2`
 * passar, e o responsável depois — a menos que `naoGrava`, que imita o
 * "sucesso" que não grava nada.
 */
function sponteComIrmao(o: { recusa?: boolean; naoGrava?: boolean; semLista?: boolean } = {}) {
  const chamadas: string[] = [];
  const corpos: Record<string, string> = {};
  let vinculado = false;
  const responder = (op: string): string => {
    switch (op) {
      case "GetAlunos4":
        // Vinculado de verdade, o responsável aparece na lista do aluno; com
        // `semLista`, imita o parentesco 0: financeiro certo, lista vazia.
        return "<wsAluno><RetornoOperacao>01 - OK</RetornoOperacao><AlunoID>1097</AlunoID>"
          + (vinculado && !o.semLista
            ? "<Responsaveis><wsResponsaveis><ResponsavelID>610</ResponsavelID></wsResponsaveis></Responsaveis>"
            : "<Responsaveis />")
          + "</wsAluno>";
      case "GetResponsaveis2": return RESP_EXISTENTE;
      case "GetResponsavelFinanceiro":
        return vinculado
          ? "<wsResponsavel><RetornoOperacao>01 - OK</RetornoOperacao><ResponsavelID>610</ResponsavelID></wsResponsavel>"
          : "<wsResponsavel><RetornoOperacao>43 - Nenhum registro</RetornoOperacao><ResponsavelID>0</ResponsavelID></wsResponsavel>";
      case "UpdateResponsaveis2":
        if (o.recusa) return "<wsVazio><RetornoOperacao>05 - Object reference not set</RetornoOperacao></wsVazio>";
        vinculado = !o.naoGrava;
        return "<wsVazio><RetornoOperacao>01 - Operação Realizada com Sucesso.</RetornoOperacao></wsVazio>";
      default: return "<wsVazio><RetornoOperacao>01 - OK</RetornoOperacao></wsVazio>";
    }
  };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const corpo = String(init.body);
    const op = corpo.match(/<(\w+) xmlns="http:\/\/api\.sponteeducacional\.net\.br\/">/)?.[1] ?? "?";
    chamadas.push(op);
    corpos[op] = corpo;
    const interno = responder(op).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return new Response(
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>`
      + `<${op}Response xmlns="http://api.sponteeducacional.net.br/"><${op}Result>${interno}`
      + `</${op}Result></${op}Response></soap:Body></soap:Envelope>`, { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, chamadas, corpos };
}

const IRMAO: DadosMatricula = {
  ...DADOS, responsavelNome: "Renata Ribeiro", responsavelCpf: "111.444.777-35",
  responsavelEmail: "outro@exemplo.com",
};

test("responsável de um irmão: é ligado ao aluno novo, sem criar outro", async () => {
  // 16/11/2026, fichas 602 e 607: reusado sem vínculo, o aluno ficou com
  // "(Aluno)" como responsável — boleto no nome dele, e o Sponte Pay
  // recusou o link porque o e-mail já era de outro sacado.
  const { fetchImpl, chamadas, corpos } = sponteComIrmao();
  const p = await executarMatricula(CRED, IRMAO, progressoVazio(), { fetchImpl, simular: false });

  assert.equal(chamadas.includes("InsertResponsaveis2"), false);
  assert.equal(chamadas.includes("UpdateResponsaveis2"), true);
  assert.equal(p.responsavelId, 610);
  assert.equal(p.responsavelReusado, false);

  const corpo = corpos.UpdateResponsaveis2;
  assert.match(corpo, /<nResponsavelID>610</);
  assert.match(corpo, /<nAlunoID>1097</);
  assert.match(corpo, /<lResponsavelFinanceiro>true</);
  // -3 = "Responsável". Com 0 a ficha do aluno quebra na tela do Sponte.
  assert.match(corpo, /<nParentesco>-3</);
  // Os dados são os que já estão no ERP, não os do formulário do irmão.
  assert.match(corpo, /<sEmail>renata@exemplo.com</);
  assert.match(corpo, /<sCPFCNPJ>11144477735</);
  assert.match(corpo, /<dDataNascimento>1980-03-10/);
});

test("vínculo recusado: a matrícula segue e a ficha fica marcada para a mão", async () => {
  const { fetchImpl } = sponteComIrmao({ recusa: true });
  const p = await executarMatricula(CRED, IRMAO, progressoVazio(), { fetchImpl, simular: false });

  // O Sponte falso não simula os passos seguintes; o que importa é que o
  // do responsável não seja o que parou.
  assert.notEqual(p.erroPasso, "criar_responsavel");
  assert.equal(p.responsavelId, 610);
  assert.equal(p.responsavelReusado, true);
  assert.match(p.erroVinculoResponsavel ?? "", /Object reference/);
});

test("\"sucesso\" que não grava conta como falha: vale o que se relê", async () => {
  const { fetchImpl } = sponteComIrmao({ naoGrava: true });
  const p = await executarMatricula(CRED, IRMAO, progressoVazio(), { fetchImpl, simular: false });

  assert.notEqual(p.erroPasso, "criar_responsavel");
  assert.equal(p.responsavelReusado, true);
  assert.match(p.erroVinculoResponsavel ?? "", /ficou com o responsável 0/);
});

test("financeiro certo mas fora da lista do aluno conta como falha", async () => {
  // O que o parentesco 0 fazia em 16/11/2026: sucesso, financeiro gravado,
  // lista vazia — e a ficha do aluno com erro 500 na tela.
  const { fetchImpl } = sponteComIrmao({ semLista: true });
  const p = await executarMatricula(CRED, IRMAO, progressoVazio(), { fetchImpl, simular: false });

  assert.notEqual(p.erroPasso, "criar_responsavel");
  assert.equal(p.responsavelReusado, true);
  assert.match(p.erroVinculoResponsavel ?? "", /lista de responsáveis/);
});

test("ficha antiga, sem o nascimento do responsável: vai em branco, nunca o do aluno", () => {
  const menor = { dataNascimento: "2012-05-20", responsavelNome: "Joana Souza" };
  assert.equal(nascimentoDoResponsavel(menor), null);
  assert.equal(
    nascimentoDoResponsavel({ ...menor, responsavelDataNascimento: "1980-03-10" }), "1980-03-10");
  // Sem responsável, o próprio aluno é o responsável financeiro.
  assert.equal(nascimentoDoResponsavel({ dataNascimento: "1995-05-20" }), "1995-05-20");
});

/* ------------------------------------------------------------------ *
 * Deduplicação
 * ------------------------------------------------------------------ */

test("CPF existente reaproveita o aluno em vez de criar outro", async () => {
  const { fetchImpl, chamadas } = fetchFalso({
    GetAlunos4: "<wsAluno><RetornoOperacao>01 - OK</RetornoOperacao><AlunoID>4321</AlunoID></wsAluno>",
  });
  const p = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl, simular: false });

  assert.equal(p.sponteAlunoId, 4321);
  assert.equal(p.alunoJaExistia, true);
  assert.equal(chamadas.includes("InsertAlunos3"), false);
});

test("código 43 no CPF libera o cadastro — não é erro", async () => {
  // É a resposta desejada: "esse aluno ainda não existe".
  const { fetchImpl } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl });

  assert.equal(p.erro, null);
  assert.equal(p.alunoJaExistia, false);
});

/* ------------------------------------------------------------------ *
 * Idempotência — o requisito mais caro
 * ------------------------------------------------------------------ */

test("rodar duas vezes não repete nenhuma escrita", async () => {
  const { fetchImpl } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p1 = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl });

  const { fetchImpl: f2, chamadas: c2 } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p2 = await executarMatricula(CRED, DADOS, p1, { fetchImpl: f2, simular: false });

  // Nada a fazer: o progresso já está completo.
  assert.deepEqual(c2, []);
  assert.equal(p2.sponteAlunoId, p1.sponteAlunoId);
  assert.equal(p2.contratoId, p1.contratoId);
  assert.equal(p2.linkPagamento, p1.linkPagamento);
});

test("retoma do ponto onde parou, sem refazer o que já passou", async () => {
  // Cenário real: o aluno e a matrícula foram criados, a geração do plano caiu.
  const parcial = {
    ...progressoVazio(),
    sponteAlunoId: 999, contratoId: 777, ultimoPasso: "criar_matricula" as const,
  };
  const { fetchImpl, chamadas } = fetchFalso({ GetAlunos4: CPF_LIVRE });
  const p = await executarMatricula(CRED, DADOS, parcial, { fetchImpl });

  assert.equal(p.sponteAlunoId, 999, "não pode recriar o aluno");
  assert.equal(p.contratoId, 777, "não pode recriar a matrícula");
  assert.equal(chamadas.includes("InsertAlunos3"), false);
  assert.equal(chamadas.includes("InsertMatricula"), false);
  assert.ok(p.linkPagamento);
});

/* ------------------------------------------------------------------ *
 * Falhas
 * ------------------------------------------------------------------ */

test("falha preserva o que já foi criado e aponta o passo", async () => {
  // Sem Delete*, perder o rastro do que já existe é o pior desfecho possível.
  const { fetchImpl } = fetchFalso({
    GetAlunos4: CPF_LIVRE,
    InsertAlunos3: "<wsRetorno><RetornoOperacao>99 - Falha inesperada</RetornoOperacao></wsRetorno>",
  });
  const p = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl, simular: false });

  assert.ok(p.erro);
  assert.equal(p.erroPasso, "criar_aluno");
  assert.equal(p.ultimoPasso, "verificar_cpf");
  assert.equal(p.linkPagamento, null);
});

test("aluno criado sem AlunoID legível vira erro explícito", async () => {
  // O pior caso: criou no ERP e não sabemos o id. A mensagem precisa dizer isso.
  const { fetchImpl } = fetchFalso({
    GetAlunos4: CPF_LIVRE,
    InsertAlunos3: "<wsRetorno><RetornoOperacao>01 - OK</RetornoOperacao></wsRetorno>",
  });
  const p = await executarMatricula(CRED, DADOS, progressoVazio(), { fetchImpl, simular: false });

  assert.ok(p.erro?.includes("AlunoID"));
  assert.equal(p.erroPasso, "criar_aluno");
});

/* ------------------------------------------------------------------ *
 * Pagamento
 * ------------------------------------------------------------------ */

const PARCELA = (dataPg: string) =>
  `<wsParcela><RetornoOperacao>01 - OK</RetornoOperacao><ContaReceberID>1060</ContaReceberID>` +
  `<NumeroParcela>1</NumeroParcela><DataPagamento>${dataPg}</DataPagamento>` +
  `<ValorParcela>129,00</ValorParcela><ValorPago>${dataPg ? "129,00" : ""}</ValorPago>` +
  `<AlunoID>999</AlunoID></wsParcela>`;

test("pagamentoConfirmado detecta parcela paga", async () => {
  const { fetchImpl } = fetchFalso({ GetParcelas: PARCELA("04/01/2026") });
  const r = await pagamentoConfirmado(CRED, 1060, "1", 999, { fetchImpl });

  assert.equal(r.pago, true);
  assert.equal(r.dataPagamento, "04/01/2026");
  assert.equal(r.valorPago, "129,00");
});

test("pagamentoConfirmado trata parcela em aberto", async () => {
  const { fetchImpl } = fetchFalso({ GetParcelas: PARCELA("") });
  const r = await pagamentoConfirmado(CRED, 1060, "1", 999, { fetchImpl });

  assert.equal(r.pago, false);
  assert.equal(r.dataPagamento, null);
});

test("pagamentoConfirmado não confunde parcelas de contas diferentes", async () => {
  const { fetchImpl } = fetchFalso({ GetParcelas: PARCELA("04/01/2026") });
  const r = await pagamentoConfirmado(CRED, 9999, "1", 999, { fetchImpl });

  assert.equal(r.pago, false);
});

test("promoverMatricula não escreve em simulação", async () => {
  const { fetchImpl, chamadas } = fetchFalso({});
  await promoverMatricula(CRED, 777, { fetchImpl });
  assert.deepEqual(chamadas, []);
});

test("promoverMatricula usa a situação Cursando quando liberado", async () => {
  const { fetchImpl, chamadas } = fetchFalso({});
  await promoverMatricula(CRED, 777, { fetchImpl, simular: false });
  assert.deepEqual(chamadas, ["UpdateMatriculaV2"]);
});

test("contatoNoSponte usa o contato do responsável quando há um", () => {
  // A régua do Sponte cobra pelo contato do aluno: com o do menor ali, o link
  // ia para a criança (cadastro 566).
  const menor: DadosMatricula = {
    ...DADOS, dataNascimento: "2011-03-10",
    responsavelNome: "Joana Souza", responsavelEmail: " joana@exemplo.com ",
    responsavelCelular: "(31) 99999-1015",
  };
  assert.deepEqual(contatoNoSponte(menor), { email: "joana@exemplo.com", celular: "31999991015" });
});

test("contatoNoSponte usa o contato do próprio aluno sem responsável", () => {
  assert.deepEqual(contatoNoSponte(DADOS), { email: "maria@exemplo.com", celular: "11987654321" });
});

/* ------------------------------------------------------------------ *
 * Mover as parcelas 2 a N — contra um Sponte falso com estado
 * ------------------------------------------------------------------ */

/**
 * Sponte falso que guarda as parcelas e se comporta como o real no ponto
 * que já mordeu: valor com ponto de milhar é cortado no ponto ("1.272,36"
 * vira 1,00 — ficha 575, 11/11/2026).
 */
function sponteComParcelas(parcelas: Array<{ n: number; venc: string; valor: string }>, vaziasAntes = 0) {
  const estado = parcelas.map((p) => ({ ...p }));
  let vazias = vaziasAntes;
  const enviados: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const corpo = String(init.body);
    const op = corpo.match(/<(\w+) xmlns="http:\/\/api\.sponteeducacional\.net\.br\/">/)?.[1] ?? "?";
    const tag = (n: string) => corpo.match(new RegExp(`<${n}>([^<]*)</${n}>`))?.[1] ?? "";
    let interno = "<wsVazio><RetornoOperacao>01 - OK</RetornoOperacao></wsVazio>";
    if (op === "GetParcelas") {
      interno = vazias-- > 0 ? "" : estado.map((p) =>
        `<wsParcela><RetornoOperacao>01 - OK</RetornoOperacao><ContaReceberID>1859</ContaReceberID>` +
        `<NumeroParcela>${p.n}</NumeroParcela><ValorParcela>${p.valor}</ValorParcela>` +
        `<Vencimento>${p.venc}</Vencimento><CategoriaID>3</CategoriaID></wsParcela>`).join("");
    }
    if (op === "UpdateParcela") {
      const p = estado.find((x) => x.n === Number(tag("nNumeroParcela")))!;
      const v = tag("nValor");
      enviados.push(v);
      const reais = v.includes(".") ? 1 : Number(v.replace(",", "."));   // o corte do Sponte
      p.valor = reais.toLocaleString("pt-BR", { minimumFractionDigits: 2 });
      const [a, m, d] = tag("dDataVencimento").slice(0, 10).split("-");
      p.venc = `${d}/${m}/${a}`;
    }
    const esc = interno.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return new Response(
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>` +
      `<${op}Response xmlns="http://api.sponteeducacional.net.br/"><${op}Result>${esc}</${op}Result>` +
      `</${op}Response></soap:Body></soap:Envelope>`, { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, estado, enviados };
}

const ESPERADO_575: Array<[number, string]> = [[2, "2027-03-01"], [3, "2027-04-01"]];

test("mover parcelas: valor acima de mil chega intacto", async () => {
  const s = sponteComParcelas([
    { n: 1, venc: "16/11/2026", valor: "1.272,36" },
    { n: 2, venc: "16/12/2026", valor: "1.272,36" },
    { n: 3, venc: "18/01/2027", valor: "1.272,36" },
  ]);
  await ajustarVencimentos(CRED, 1068, { formaCobrancaId: -21 }, ESPERADO_575, { fetchImpl: s.fetchImpl });

  assert.deepEqual(s.enviados, ["1272,36", "1272,36"]);
  assert.deepEqual(s.estado.map((p) => `${p.n} ${p.venc} ${p.valor}`), [
    "1 16/11/2026 1.272,36", "2 01/03/2027 1.272,36", "3 01/04/2027 1.272,36",
  ]);
});

test("mover parcelas: resposta vazia do GetParcelas é tentada de novo", async () => {
  const s = sponteComParcelas([
    { n: 1, venc: "16/11/2026", valor: "636,18" },
    { n: 2, venc: "16/12/2026", valor: "636,18" },
  ], 2);
  await ajustarVencimentos(CRED, 1, { formaCobrancaId: -21 }, [[2, "2027-03-01"]], { fetchImpl: s.fetchImpl });
  assert.equal(s.estado[1].venc, "01/03/2027");
});

test("mover parcelas: sem conseguir ler o plano, para com erro em vez de seguir", async () => {
  const s = sponteComParcelas([{ n: 2, venc: "16/12/2026", valor: "636,18" }], 99);
  await assert.rejects(
    ajustarVencimentos(CRED, 1, { formaCobrancaId: -21 }, [[2, "2027-03-01"]], { fetchImpl: s.fetchImpl }),
    /não devolveu as mensalidades/,
  );
});

test("mover parcelas: já nas datas certas, nada é regravado", async () => {
  const s = sponteComParcelas([
    { n: 1, venc: "16/11/2026", valor: "1.272,36" },
    { n: 2, venc: "01/03/2027", valor: "1.272,36" },
    { n: 3, venc: "01/04/2027", valor: "1.272,36" },
  ]);
  await ajustarVencimentos(CRED, 1068, { formaCobrancaId: -21 }, ESPERADO_575, { fetchImpl: s.fetchImpl });
  assert.deepEqual(s.enviados, []);
});
