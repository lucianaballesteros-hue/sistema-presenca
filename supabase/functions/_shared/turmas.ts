/**
 * Operação `GetTurmas` do WSAPIEdu e a tradução do XML para o nosso modelo.
 *
 * A tradução não é cosmética — ela absorve as peculiaridades da origem para que
 * o resto do sistema não precise conhecê-las (todas verificadas contra a
 * produção em 24/09/2026, ver `docs/API-SPONTE.md`):
 *
 *   - datas chegam em `dd/mm/aaaa`, não ISO;
 *   - `ProfessorRegenteID` é `0` — e não nulo — quando a turma não tem professor;
 *   - `Sigla` vem truncada na origem (`"Avançado ("`), então não é exposta;
 *   - `Horario` é texto livre (`"(Migração)"`), serve para exibir e nada mais.
 */

import {
  chamarSoap,
  type CredenciaisSponte,
  credenciais,
  desescaparXml,
  lerRetornoOperacao,
  type OpcoesChamada,
  RETORNO_SEM_REGISTROS,
} from "./soap.ts";

export interface TurmaSponte {
  turmaId: number;
  nome: string;
  situacao: string;
  turno: string;
  moduloAtual: number;
  cursoId: number;
  curso: string;
  anoLetivo: number;
  /** ISO `aaaa-mm-dd`, ou `null` se a origem não trouxe data válida. */
  dataInicio: string | null;
  dataTermino: string | null;
  maxAlunos: number;
  vagasOcupadas: number;
  /** Derivado. Nunca negativo — a origem já traz turma acima da lotação. */
  vagasLivres: number;
  matrizCurricular: string;
  observacao: string;
  /** Texto livre. Para exibir, nunca para lógica de agendamento. */
  horario: string;
  professorRegente: string | null;
  professorRegenteId: number | null;
}

/* ------------------------------------------------------------------ *
 * Leitura de campos
 * ------------------------------------------------------------------ */

/**
 * Lê um campo do bloco XML de uma turma.
 *
 * Devolve `""` tanto para campo auto-fechado (`<Observacao />`) quanto para
 * campo ausente: para o consumidor as duas situações significam a mesma coisa,
 * e distingui-las só empurraria a checagem para quem chama.
 */
function lerCampo(bloco: string, nome: string): string {
  const vazio = new RegExp(`<${nome}(?:\\s[^>]*)?/>`);
  if (vazio.test(bloco)) return "";

  const achado = bloco.match(
    new RegExp(`<${nome}(?:\\s[^>]*)?>([\\s\\S]*?)</${nome}>`),
  );
  return achado ? desescaparXml(achado[1]).trim() : "";
}

function lerInteiro(bloco: string, nome: string): number {
  const bruto = lerCampo(bloco, nome);
  const n = Number.parseInt(bruto, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Converte `dd/mm/aaaa` para ISO `aaaa-mm-dd`.
 *
 * Valida os intervalos em vez de confiar na `Date`, que aceita "31/02" e
 * silenciosamente devolve 3 de março — transformando dado inválido em dado
 * plausível, que é o pior resultado possível.
 */
export function dataBrParaIso(bruto: string): string | null {
  const m = bruto.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;

  const [, dia, mes, ano] = m;
  const d = Number(dia), mn = Number(mes), a = Number(ano);
  if (mn < 1 || mn > 12 || d < 1 || d > 31 || a < 1900) return null;

  const diasNoMes = new Date(a, mn, 0).getDate();
  if (d > diasNoMes) return null;

  return `${ano}-${mes}-${dia}`;
}

/* ------------------------------------------------------------------ *
 * Parse
 * ------------------------------------------------------------------ */

/** Converte o XML interno de `GetTurmas` na lista de turmas. */
export function parsearTurmas(xmlInterno: string): TurmaSponte[] {
  // 43 = "nenhum registro". Vem acompanhado de um <wsTurma> fantasma, com
  // todos os campos zerados, que não representa turma nenhuma.
  if (lerRetornoOperacao(xmlInterno)?.codigo === RETORNO_SEM_REGISTROS) return [];

  const blocos = xmlInterno.match(/<wsTurma>[\s\S]*?<\/wsTurma>/g) ?? [];

  return blocos
    .map((bloco): TurmaSponte => {
      const maxAlunos = lerInteiro(bloco, "MaxAlunos");
      const vagasOcupadas = lerInteiro(bloco, "VagasOcupadas");
      const professorId = lerInteiro(bloco, "ProfessorRegenteID");
      const professorNome = lerCampo(bloco, "ProfessorRegente");

      return {
        turmaId: lerInteiro(bloco, "TurmaID"),
        nome: lerCampo(bloco, "Nome"),
        situacao: lerCampo(bloco, "Situacao"),
        turno: lerCampo(bloco, "Turno"),
        moduloAtual: lerInteiro(bloco, "ModuloAtual"),
        cursoId: lerInteiro(bloco, "CursoID"),
        curso: lerCampo(bloco, "Curso"),
        anoLetivo: lerInteiro(bloco, "AnoLetivo"),
        dataInicio: dataBrParaIso(lerCampo(bloco, "DataInicio")),
        dataTermino: dataBrParaIso(lerCampo(bloco, "DataTermino")),
        maxAlunos,
        vagasOcupadas,
        vagasLivres: Math.max(0, maxAlunos - vagasOcupadas),
        matrizCurricular: lerCampo(bloco, "MatrizCurricular"),
        observacao: lerCampo(bloco, "Observacao"),
        horario: lerCampo(bloco, "Horario"),
        professorRegente: professorNome === "" ? null : professorNome,
        professorRegenteId: professorId === 0 ? null : professorId,
      };
    })
    // Descarta o registro fantasma de resposta vazia, que chega com TurmaID=0.
    .filter((t) => t.turmaId > 0);
}

/* ------------------------------------------------------------------ *
 * Filtro
 * ------------------------------------------------------------------ */

/**
 * Chaves de `sParametrosBusca` que `GetTurmas` reconhece.
 *
 * Testadas uma a uma contra a produção. `Curso`, `Sigla`, `ProfessorRegenteID`
 * e `SituacaoTurma` **não** são aceitas e devolvem erro 21 — `SituacaoTurma` é
 * a pegadinha, porque é o nome que a API REST 1.0 usa para a mesma ideia.
 */
export const CHAVES_FILTRO_TURMA = [
  "Nome",
  "TurmaID",
  "CursoID",
  "AnoLetivo",
  "Turno",
  "Situacao",
] as const;

export type ChaveFiltroTurma = typeof CHAVES_FILTRO_TURMA[number];

export type FiltroTurmas = Partial<Record<ChaveFiltroTurma, string | number>>;

/**
 * Monta a string de `sParametrosBusca`.
 *
 * Duas decisões vêm do comportamento observado do servidor:
 *
 * - **Filtro vazio vira `Nome=`**, porque string vazia é recusada com erro 21,
 *   enquanto uma chave válida sem valor devolve tudo.
 * - **O separador é `;`**. Usar `&` não dá erro: o servidor aceita e ignora
 *   silenciosamente os filtros seguintes, devolvendo mais registros do que o
 *   pedido. Por isso `;` está fixo aqui e não é configurável.
 *
 * Chave que o Sponte não conhece é **descartada**, não repassada. O tipo já
 * diz quais existem, mas nem todo chamador passa pelo compilador: a Edge
 * Function roda em Deno e fica fora do `tsc`. Em 23/10/2026 um
 * `{ timeoutMs: 60000 }` na posição do filtro virou "timeoutMs=60000", o
 * Sponte recusou com erro 21, e a data de início da turma deixou de chegar
 * ao checkout sem que nada parecesse quebrado.
 */
export function montarFiltroTurmas(filtro: FiltroTurmas = {}): string {
  const partes = Object.entries(filtro)
    .filter(([k]) => (CHAVES_FILTRO_TURMA as readonly string[]).includes(k))
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
    .map(([k, v]) => `${k}=${String(v).trim()}`);

  return partes.length > 0 ? partes.join(";") : "Nome=";
}

/* ------------------------------------------------------------------ *
 * Operação
 * ------------------------------------------------------------------ */

/**
 * As datas de uma turma, em ISO. Campo vazio no Sponte vem `null`.
 *
 * Mora aqui, e não na Edge Function, de propósito: o `index.ts` está fora
 * do `tsc` (roda em Deno), e foi exatamente ali que `{ timeoutMs }` acabou
 * na posição do **filtro** de `getTurmas` em vez da de opções. O filtro
 * virou "timeoutMs=60000", o Sponte recusou com "21 - Informe pelo menos
 * um parâmetro de busca", e a data da turma nunca chegou ao checkout —
 * calado, porque o `catch` tratava a falha como aceitável.
 *
 * Num arquivo que o compilador lê, a mesma troca de argumentos não passa.
 */
export async function datasDaTurma(
  cred: CredenciaisSponte,
  turmaId: number | null,
  opcoes: OpcoesChamada = {},
): Promise<{ inicio: string | null; termino: string | null }> {
  if (!turmaId) return { inicio: null, termino: null };

  // Só a turma pedida: 0,16 s, contra até 0,8 s para baixar as 192 e
  // procurar (medido em 11/11/2026). Se o filtro não a trouxer, cai na
  // busca completa — a data errada aqui faz o aluno pagar antes da hora.
  const porId = await getTurmas(cred, { TurmaID: turmaId }, opcoes).catch(() => []);
  const t = porId.find((x) => x.turmaId === turmaId)
    ?? (await getTurmas(cred, {}, opcoes)).find((x) => x.turmaId === turmaId);
  return { inicio: t?.dataInicio ?? null, termino: t?.dataTermino ?? null };
}

export async function getTurmas(
  cred: CredenciaisSponte,
  filtro: FiltroTurmas = {},
  opcoes: OpcoesChamada = {},
): Promise<TurmaSponte[]> {
  const xml = await chamarSoap(
    "GetTurmas",
    [...credenciais(cred), ["sParametrosBusca", montarFiltroTurmas(filtro)]],
    opcoes,
  );
  return parsearTurmas(xml);
}

/**
 * Turmas que podem receber matrícula por um link de cadastro.
 *
 * ⚠️ O filtro de situação é aplicado **aqui, do nosso lado** — e não no
 * `sParametrosBusca` — porque a chave `Situacao` do WSAPIEdu não aceita o mesmo
 * texto que devolve: ela retorna `"Encerrada"`, mas buscar por `Situacao=Encerrada`
 * responde "nenhum registro". Enquanto a Sponte não informar o domínio correto
 * (`docs/API-SPONTE.md`, seção 10), filtrar localmente é o único caminho
 * confiável.
 *
 * `situacoesAbertas` é deliberadamente uma lista de **exclusão** por negação do
 * que conhecemos: qualquer situação diferente de "Encerrada" conta como aberta,
 * para que uma situação nova na origem não faça turmas sumirem da tela sem
 * ninguém entender por quê.
 */
/**
 * A turma está encerrada no Sponte?
 *
 * O Sponte usa exatamente dois valores — `Aberta` e `Encerrada` — e esta é
 * a pergunta que decide **acesso**: turma encerrada não deve dar login no
 * LeagueInvest nem presença ativa, mesmo que o aluno tenha pago.
 *
 * Valor desconhecido conta como **não encerrada**. Se o Sponte um dia
 * passar a devolver "Suspensa", tirar o acesso de todo mundo por causa de
 * uma palavra nova seria pior que não agir: o erro silencioso aqui tranca
 * aluno pagante para fora.
 */
export function turmaEncerrada(t: { situacao?: string | null }): boolean {
  return (t.situacao ?? "").trim().toLowerCase() === "encerrada";
}

/**
 * O ano em que a turma aparece no filtro do painel.
 *
 * É o **maior** entre o ano letivo e o ano de início, e não o ano letivo
 * sozinho. Em 10/11/2026 as 15 turmas que começam em 2027 (as "1/27")
 * estavam no Sponte com `AnoLetivo` 2026: o campo é preenchido à mão e
 * ficou com o ano em que a turma foi criada. Pelo ano letivo, 2027 nem
 * aparecia na lista de anos.
 *
 * Não é o ano de início sozinho porque o caso inverso também existe: 22
 * turmas com ano letivo 2026 começaram em 2025 e estão em andamento — o
 * ano de início as tiraria de 2026. O maior dos dois acerta os dois casos.
 */
export function anoDaTurma(t: { anoLetivo: number; dataInicio?: string | null }): number {
  const inicio = Number(t.dataInicio?.slice(0, 4));
  return Number.isInteger(inicio) && inicio > t.anoLetivo ? inicio : t.anoLetivo;
}

export function filtrarMatriculaveis(
  turmas: TurmaSponte[],
  opcoes: { anoLetivo?: number; exigirVaga?: boolean } = {},
): TurmaSponte[] {
  const { anoLetivo, exigirVaga = true } = opcoes;

  // Meia-noite de hoje: turma que termina hoje ainda vale o dia inteiro.
  const hoje = new Date().toISOString().slice(0, 10);

  return turmas.filter((t) => {
    if (turmaEncerrada(t)) return false;

    // Terminou, mas ninguém encerrou no Sponte.
    //
    // A situação é preenchida à mão, e a turma só vira "Encerrada" quando
    // alguém se lembra. Em 21/10/2026 havia 4 turmas "Abertas" cujo
    // término já tinha passado — a mais antiga em junho. Vender matrícula
    // para uma delas cria contrato num curso que acabou.
    //
    // A data de término é fato; a situação é lembrança. Entre as duas, a
    // data decide.
    if (t.dataTermino && t.dataTermino < hoje) return false;
    if (anoLetivo !== undefined && t.anoLetivo !== anoLetivo) return false;
    if (exigirVaga && t.maxAlunos > 0 && t.vagasLivres <= 0) return false;
    return true;
  });
}

/**
 * A turma está sem matriz curricular no Sponte?
 *
 * Sem ela o `InsertMatricula` recusa com "40 - Curso não possui matriz
 * curricular". A mensagem fala do curso, mas a falta é da **turma**: em
 * 16/12/2026 o curso 16 (Master) tinha matriz, a turma 210 dele matriculava
 * normalmente, e só a 222 — criada sem matriz — recusava. Antes, em
 * 23/10/2026, o mesmo erro já tinha acontecido com o curso 21.
 *
 * Quando a recusa chega, o aluno e o responsável já foram criados no ERP,
 * que não apaga nada pela API. Por isso a turma é barrada antes do link
 * existir, e não descoberta pelo aluno no fim do formulário.
 */
export function turmaSemMatriz(t: { matrizCurricular?: string | null }): boolean {
  return !(t.matrizCurricular ?? "").trim();
}

/** O que dizer a quem tentou usar uma turma sem matriz, e como resolver. */
export function avisoTurmaSemMatriz(nomeTurma: string): string {
  return `A turma "${nomeTurma}" está sem matriz curricular no Sponte, e o ` +
    `Sponte recusa qualquer matrícula nela. Abra a turma no Sponte, preencha ` +
    `a Matriz Curricular e tente de novo daqui a um minuto.`;
}
