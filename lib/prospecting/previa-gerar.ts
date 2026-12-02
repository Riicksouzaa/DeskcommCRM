/**
 * GERAR A PRÉVIA DE UM CANDIDATO — a morada única (B2).
 *
 * Duas portas chegam aqui: o CLIQUE do operador (rota `prever_abordagem`) e o
 * PREPARO AUTOMÁTICO (`preparo.ts`, a cada minuto, sem ninguém olhando). As duas
 * precisam entregar ao modelo EXATAMENTE os mesmos argumentos para o mesmo
 * candidato — se escrevessem cada uma o seu, a copy que o operador revisa na tela
 * e a que o sistema guardou sozinho seriam de autores diferentes. Prova em par:
 * `app/api/v1/prospecting/previa-em-par.test.ts`.
 *
 * Fica FORA daqui, de propósito, o que é de cada porta: a gravação
 * (`gravarPrevia`) e a auditoria. A rota audita `prospecting.preview_saved` por
 * clique; o preparo audita `prospecting.previews_generated` uma vez por rodada.
 *
 * A prévia gera DO ZERO: `montarDadosDeAbordagem(data, site)` sem o rascunho
 * guardado. Mandar o rascunho de volta ao modelo faria cada clique reescrever em
 * cima do anterior, e o operador nunca veria uma copy nova.
 */
import type pg from "pg";

import { gerarAbordagemDeFormulario } from "@/lib/agent-engine/agent/abordagem-de-formulario";
import { llmEdgeConfigFromEnv } from "@/lib/agent-engine/edge/llm/credentials";
import { env } from "@/lib/env";
import {
  entradasDaAbordagem,
  estrategiaDoCandidato,
  pontuarCandidato,
  type EstrategiaDoLead,
  type OfertaDaCampanha,
  type Pontuacao,
} from "./estrategia-site";
import {
  blocoVozVendedor,
  personalizacaoDaOrganizacao,
  type PersonalizacaoProspeccao,
} from "./personalizar";
import { ANCORA_DA_FONTE_AGENTE, chaveDaAuditoria, type PreviaSalva } from "./previa";
import { campaignConfigSchema, type Prospect } from "./schema";
import { montarRoteiroDoCandidato } from "./produto/roteiro-do-candidato";
import type { ProdutoSnapshot } from "./produto/snapshot";
import { siteEfetivo } from "./site-efetivo";

/** O que a função precisa de um candidato (a rota e o preparo leem o mesmo recorte). */
export interface LinhaParaPrevia {
  id: string;
  data: Prospect;
  status: string;
  contact_id: string | null;
  /** `prospecting_campaigns.config` CRU: quem decide se está completa é o schema, aqui. */
  config: unknown;
  search: { niche?: string } | null;
}

/** Por que não saiu prévia — a rota traduz em 409/422, o preparo só registra. */
export type MotivoSemPrevia =
  | "auditoria_pendente"
  | "sem_agente"
  | "ia_falhou"
  // Campanha com produto: a empresa não tem achado citável com solução / o texto montado seria barrado.
  | "sem_achado"
  | "texto_barrado";

export type ResultadoDaPrevia =
  | {
      ok: true;
      texto: string;
      previa: PreviaSalva;
      /** `null` quando a campanha usa o prompt do agente e o site ainda não tem veredito. */
      estrategia: EstrategiaDoLead | null;
      score: Pontuacao | null;
      /** Só campanha com produto: a Msg 2 que o agente enviará literal se a pessoa aceitar. */
      mensagem2?: string;
    }
  | { ok: false; motivo: MotivoSemPrevia; detalhe?: string };

export async function gerarPreviaDoCandidato(
  pool: pg.Pool,
  org: string,
  linha: LinhaParaPrevia,
  opcoes: {
    /** Já lida pelo chamador (o preparo lê UMA vez por rodada, não por candidato). */
    personalizacao?: PersonalizacaoProspeccao;
    /**
     * Retrato de produto para a PRÉVIA de uma campanha ainda em rascunho (o operador escolheu o
     * produto, mas a ativação — que grava o retrato — ainda não aconteceu). Campanha ativa usa o
     * retrato dela e este campo é ignorado.
     */
    snapshotDeRascunho?: ProdutoSnapshot | null;
  } = {},
): Promise<ResultadoDaPrevia> {
  // A prévia usa o MESMO veredito que a tela mostra. Quem não tem site próprio
  // já tem `sem-site` derivado (sem rede); o "pendente" fica só para quem tem
  // site na web e ainda espera a auditoria.
  const site = siteEfetivo(linha.data, new Date().toISOString());
  // Config parcial salva pelo meio (sem `agent_id`) não é campanha configurada.
  const cfg = linha.config ? campaignConfigSchema.safeParse(linha.config) : null;
  const peloAgente = cfg?.success === true && cfg.data.fonte_da_abordagem === "agente";
  // Só a estratégia do site depende da auditoria: pelo prompt do agente, a prévia sai
  // mesmo com o site ainda à espera do veredito.
  if (!site && !peloAgente) return { ok: false, motivo: "auditoria_pendente" };
  if (!cfg?.success || !cfg.data.agent_id) return { ok: false, motivo: "sem_agente" };

  const ofertas = (cfg.data.ofertas ?? ["site"]) as OfertaDaCampanha[];
  const snapshot = cfg.data.product_snapshot ?? opcoes.snapshotDeRascunho ?? null;
  // Mesmos fios do envio (voz + vocabulário da org + estratégia): a prévia só
  // vale se for byte a byte o que o tick mandaria. A estratégia vem da MESMA
  // fonte que o worker usa (`estrategiaDoCandidato`), e a decisão de instrução e
  // dados também (`entradasDaAbordagem`).
  const personalizacao = opcoes.personalizacao ?? (await personalizacaoDaOrganizacao(pool, org));
  // A estratégia continua sendo o diagnóstico que a TELA mostra. Se ela sobe para a
  // instrução (sem ficha digital ou pelo prompt do agente, não sobe) quem decide é
  // `entradasDaAbordagem`, a mesma decisão do envio.
  const estrategia = site
    ? estrategiaDoCandidato(linha.data, site, {
        ofertas,
        nicho: linha.search?.niche ?? linha.data.category ?? "",
        sobrescritaVocabulario: personalizacao.vocabulario ?? null,
        status: linha.status,
      })
    : null;
  // A prévia gera DO ZERO: sem rascunho guardado (ver o cabeçalho).
  const { instrucao, dados, comContextoDaEquipe, semFichaDigital } = entradasDaAbordagem({
    config: cfg.data,
    data: linha.data,
    site,
    estrategia,
    voz: blocoVozVendedor(personalizacao),
    previa: null,
  });
  // CAMPANHA COM PRODUTO: a Msg 1 e a Msg 2 saem de `montarRoteiroDoCandidato` — a MESMA função
  // que o worker chama no envio. Sem IA, sem custo, e a prévia é o texto que o tick mandaria.
  if (snapshot) {
    const locale =
      (
        await pool.query<{ locale: string | null }>("select locale from organizations where id=$1", [org])
      ).rows[0]?.locale ?? null;
    const roteiro = montarRoteiroDoCandidato({
      data: linha.data,
      snapshot,
      locale,
      agoraIso: new Date().toISOString(),
    });
    if (roteiro.estado === "pendente" || !site) return { ok: false, motivo: "auditoria_pendente" };
    if (roteiro.estado === "inelegivel")
      return { ok: false, motivo: "sem_achado", detalhe: roteiro.motivo };
    if (roteiro.barrada.length > 0)
      return { ok: false, motivo: "texto_barrado", detalhe: roteiro.barrada.join(" ") };
    return {
      ok: true,
      texto: roteiro.msg1,
      mensagem2: roteiro.msg2,
      previa: {
        texto: roteiro.msg1,
        baseada_em: chaveDaAuditoria(linha.data) ?? `${site.classe}@derivado`,
        gerada_em: new Date().toISOString(),
        agente_id: cfg.data.agent_id,
      },
      estrategia,
      score: pontuarCandidato(
        linha.data.rating,
        linha.data.reviews,
        site.classe,
        ofertas[0] ?? "site",
        site.provisorio ?? false,
      ),
    };
  }
  const gerado = await gerarAbordagemDeFormulario(pool, llmEdgeConfigFromEnv(env), {
    tenantId: org,
    agentId: cfg.data.agent_id,
    leadId: linha.contact_id ?? null,
    instrucao,
    origem: "Pesquisa de empresas",
    origemDaAbordagem: "prospeccao_fria",
    dados,
    comContextoDaEquipe,
    semFichaDigital,
  });
  if (!gerado.ok) return { ok: false, motivo: "ia_falhou", detalhe: gerado.reason };

  const score = site
    ? pontuarCandidato(
        linha.data.rating,
        linha.data.reviews,
        site.classe,
        ofertas[0] ?? "site",
        site.provisorio ?? false,
      )
    : null;
  // A prévia é ancorada na CHAVE da auditoria (sobre qual veredito ela foi
  // escrita), nunca num instante solto. A do prompt do agente não cita auditoria
  // e ancora na própria fonte.
  const previa: PreviaSalva = {
    texto: gerado.texto,
    baseada_em: peloAgente
      ? ANCORA_DA_FONTE_AGENTE
      : (chaveDaAuditoria(linha.data) ?? `${site!.classe}@derivado`),
    gerada_em: new Date().toISOString(),
    agente_id: cfg.data.agent_id,
    ...(peloAgente ? { fonte: "agente" as const } : {}),
    // O carimbo do texto com que a prévia foi escrita (#4570): o envio só a usa se ainda for o atual.
    ...(cfg.data.briefing_editado_em ? { briefing_editado_em: cfg.data.briefing_editado_em } : {}),
  };
  return { ok: true, texto: gerado.texto, previa, estrategia, score };
}
