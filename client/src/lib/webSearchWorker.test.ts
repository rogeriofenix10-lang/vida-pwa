import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanSearchText,
  decodeSearchUrl,
  parseBingRssResults,
  parseDuckDuckGoResults,
  runFreeWebSearch,
  webSearchRequested,
} from "../../../worker/worker-iris-gmail.js";

function makeDb(state: { cached?: { results_json: string; expires_at: number }; searches: number }) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.startsWith("SELECT results_json")) return state.cached ?? null;
              if (sql.startsWith("SELECT searches")) return { searches: state.searches };
              if (sql.startsWith("SELECT COALESCE")) return { searches: state.searches };
              return null;
            },
            async run() {
              if (sql.startsWith("UPDATE iris_web_search_usage")) {
                if (state.searches >= 20) return { meta: { changes: 0 } };
                state.searches += 1;
                return { meta: { changes: 1 } };
              }
              if (sql.startsWith("INSERT OR REPLACE INTO iris_web_search_cache")) {
                state.cached = { results_json: String(args[2]), expires_at: Number(args[4]) };
              }
              return { meta: { changes: 1 } };
            },
            async all() { return { results: [] }; },
          };
        },
      };
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("pesquisa web gratuita", () => {
  it("detecta pedidos atuais, mas não conversa comum", () => {
    expect(webSearchRequested("Quais são as próximas peças nos teatros de Londrina?")) .toBe(true);
    expect(webSearchRequested("Explique como organizar minhas finanças")) .toBe(false);
  });

  it("limpa consulta e aceita somente URLs http(s)", () => {
    expect(cleanSearchText("  teatro\n Londrina\u0000  ")).toBe("teatro Londrina");
    expect(decodeSearchUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(decodeSearchUrl("javascript:alert(1)")).toBeNull();
  });

  it("extrai resultados de RSS Bing e HTML DuckDuckGo", () => {
    const rss = `<rss><channel><item><title><![CDATA[Teatro Londrina]]></title><link>https://example.com/teatro</link><description><![CDATA[Agenda atualizada]]></description></item></channel></rss>`;
    expect(parseBingRssResults(rss)).toEqual([{ title: "Teatro Londrina", url: "https://example.com/teatro", snippet: "Agenda atualizada" }]);
    const html = `<a class="result__a" href="https://example.com/a">Resultado</a><a class="result__snippet" href="#">Trecho</a>`;
    expect(parseDuckDuckGoResults(html)[0]).toMatchObject({ title: "Resultado", url: "https://example.com/a", snippet: "Trecho" });
  });

  it("usa quota uma vez e depois atende pelo cache", async () => {
    const state = { searches: 0 } as { searches: number; cached?: { results_json: string; expires_at: number } };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<rss><channel><item><title>Fonte</title><link>https://example.com</link><description>Trecho</description></item></channel></rss>", { status: 200 }));
    const env = { IRIS_DB: makeDb(state) } as never;
    const first = await runFreeWebSearch("teatro Londrina", env, "owner");
    const second = await runFreeWebSearch("teatro Londrina", env, "owner");
    expect(first.ok).toBe(true);
    expect(second.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bloqueia antes de chamar o provedor ao atingir quota diária", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const env = { IRIS_DB: makeDb({ searches: 20 }) } as never;
    const result = await runFreeWebSearch("notícias atuais", env, "owner");
    expect(result.blocked).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
