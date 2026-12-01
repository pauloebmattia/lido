// =============================================================================
// Wikidata SPARQL Integration (CC0 — validação cruzada de Obra/Autor via ISBN)
// Exige cabeçalho User-Agent identificado segundo política da Wikimedia.
// =============================================================================
import { extractBestIsbn } from '@/lib/catalog/normalization';
import type { CatalogCandidateInput } from '@/lib/catalog/types';

const WIKIDATA_SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';
const WIKIDATA_USER_AGENT =
    process.env.WIKIDATA_USER_AGENT || 'LidoApp/1.0 (https://lido.app; contato@lido.app)';

export async function lookupWikidataByIsbn(isbn: string): Promise<CatalogCandidateInput | null> {
    const { isbn13, isbn10 } = extractBestIsbn(isbn);
    if (!isbn13 && !isbn10) return null;

    // P212 = ISBN-13, P957 = ISBN-10 (consulta exata removendo hífens no SPARQL)
    const target13 = isbn13 || '';
    const target10 = isbn10 || '';

    const sparql = `
      SELECT ?item ?itemLabel ?authorLabel ?pubYear ?pages WHERE {
        {
          ?item wdt:P212 ?isbn13Raw .
          FILTER(REPLACE(?isbn13Raw, "-", "") = "${target13}")
        }
        ${
            target10
                ? `UNION {
          ?item wdt:P957 ?isbn10Raw .
          FILTER(REPLACE(?isbn10Raw, "-", "") = "${target10}")
        }`
                : ''
        }
        OPTIONAL { ?item wdt:P50 ?author . }
        OPTIONAL { ?item wdt:P577 ?pubDate . BIND(YEAR(?pubDate) AS ?pubYear) }
        OPTIONAL { ?item wdt:P1104 ?pages . }
        SERVICE wikibase:label { bd:serviceParam wikibase:language "pt,en,es". }
      }
      LIMIT 3
    `;

    try {
        const url = `${WIKIDATA_SPARQL_ENDPOINT}?format=json&query=${encodeURIComponent(sparql)}`;
        const res = await fetch(url, {
            headers: {
                'User-Agent': WIKIDATA_USER_AGENT,
                Accept: 'application/sparql-results+json',
            },
        });

        if (!res.ok) return null;
        const json = await res.json();
        const bindings = json?.results?.bindings;
        if (!bindings || bindings.length === 0) return null;

        const first = bindings[0];
        const qidMatch = String(first.item?.value || '').match(/Q\d+$/);
        if (!qidMatch) return null;

        const authors = Array.from(
            new Set(
                bindings
                    .map((b: { authorLabel?: { value?: string } }) => b.authorLabel?.value)
                    .filter((v: string | undefined): v is string => Boolean(v && !/^Q\d+$/.test(v)))
            )
        ) as string[];

        const pageCountRaw = first.pages?.value ? Number(first.pages.value) : null;
        const pubYear = first.pubYear?.value ? String(first.pubYear.value) : null;

        return {
            source: 'wikidata',
            externalEditionId: null,
            externalWorkId: qidMatch[0],
            rawPayload: { bindings },
            isbnRaw: [target13, target10].filter(Boolean),
            title: first.itemLabel?.value || '',
            subtitle: null,
            authors,
            publisher: null,
            publishedDate: pubYear,
            pageCount: pageCountRaw && Number.isFinite(pageCountRaw) && pageCountRaw > 0 ? pageCountRaw : null,
            pageCountIsEditionSpecific: false,
            language: 'pt',
            coverUrl: null,
            coverThumbnail: null,
            coverResolutionScore: 0,
            categories: [],
            description: null,
        };
    } catch (error) {
        console.warn('Wikidata lookup failed:', error);
        return null;
    }
}
