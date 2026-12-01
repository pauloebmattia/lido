// =============================================================================
// Hardcover GraphQL Integration (3ª fonte / desempate na fila de enriquecimento)
// =============================================================================
import { extractBestIsbn } from '@/lib/catalog/normalization';
import { normalizeCatalogCategories } from '@/lib/catalog/categories';
import type { CatalogCandidateInput } from '@/lib/catalog/types';

const HARDCOVER_GRAPHQL_ENDPOINT = 'https://api.hardcover.app/v1/graphql';

export async function searchHardcoverCandidates(
    rawQuery: string,
    limit = 8
): Promise<CatalogCandidateInput[]> {
    const apiKey = process.env.HARDCOVER_API_KEY;
    const queryText = rawQuery.trim();
    if (!apiKey || queryText.length < 2) return [];

    const graphqlQuery = `
      query SearchHardcoverBooks($query: String!, $perPage: Int!) {
        search(query: $query, query_type: "Book", per_page: $perPage, page: 1) {
          results
        }
      }
    `;

    try {
        const res = await fetch(HARDCOVER_GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                query: graphqlQuery,
                variables: { query: queryText, perPage: Math.min(Math.max(limit, 1), 15) },
            }),
            signal: AbortSignal.timeout(4500),
        });

        if (!res.ok) return [];
        const json = await res.json();
        const rawResults = json?.data?.search?.results;
        const parsed = typeof rawResults === 'string' ? JSON.parse(rawResults) : rawResults;
        const hits: Array<{ document?: Record<string, any> }> = parsed?.hits || [];

        const candidates: CatalogCandidateInput[] = [];
        for (const hit of hits) {
            const doc = hit.document;
            if (!doc?.title) continue;

            const isbns: string[] = Array.isArray(doc.isbns) ? doc.isbns : [];
            const authors: string[] = Array.isArray(doc.author_names)
                ? doc.author_names
                : typeof doc.author_names === 'string'
                  ? [doc.author_names]
                  : [];
            const coverUrl = doc.image?.url || doc.cached_image?.url || null;
            const rawTags: string[] = Array.isArray(doc.genres)
                ? doc.genres
                : Array.isArray(doc.tags)
                  ? doc.tags
                  : [];

            candidates.push({
                source: 'hardcover',
                externalEditionId: null,
                externalWorkId: doc.id ? String(doc.id) : null,
                rawPayload: doc,
                isbnRaw: isbns,
                title: String(doc.title),
                subtitle: doc.subtitle ? String(doc.subtitle) : null,
                authors,
                publisher: null,
                publishedDate: doc.release_year ? String(doc.release_year) : null,
                pageCount: typeof doc.pages === 'number' && doc.pages > 0 ? doc.pages : null,
                pageCountIsEditionSpecific: false,
                language: 'pt',
                coverUrl,
                coverThumbnail: coverUrl,
                coverResolutionScore: coverUrl ? 750 : 0,
                categories: normalizeCatalogCategories(rawTags, String(doc.title)),
                description: doc.description ? String(doc.description) : null,
            });
        }

        return candidates;
    } catch (error) {
        console.warn('Hardcover search failed:', error);
        return [];
    }
}

export async function lookupHardcoverByIsbn(isbn: string): Promise<CatalogCandidateInput | null> {
    const apiKey = process.env.HARDCOVER_API_KEY;
    if (!apiKey) return null;

    const { isbn13, isbn10 } = extractBestIsbn(isbn);
    const target = isbn13 || isbn10;
    if (!target) return null;

    const query = `
      query LookupEditionByIsbn($isbn13: String, $isbn10: String) {
        editions(
          where: {
            _or: [
              { isbn_13: { _eq: $isbn13 } },
              { isbn_10: { _eq: $isbn10 } }
            ]
          },
          limit: 1
        ) {
          id
          title
          subtitle
          isbn_13
          isbn_10
          pages
          release_date
          image { url }
          publisher { name }
          language { code2 }
          book {
            id
            title
            description
            contributions {
              author { name }
            }
          }
        }
      }
    `;

    try {
        const res = await fetch(HARDCOVER_GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                query,
                variables: { isbn13: isbn13 || target, isbn10: isbn10 || '' },
            }),
        });

        if (!res.ok) return null;
        const json = await res.json();
        const ed = json?.data?.editions?.[0];
        if (!ed) return null;

        const authors =
            (ed.book?.contributions || [])
                .map((c: { author?: { name?: string } }) => c.author?.name)
                .filter((n: string | undefined): n is string => Boolean(n)) || [];

        return {
            source: 'hardcover',
            externalEditionId: String(ed.id),
            externalWorkId: ed.book?.id ? String(ed.book.id) : null,
            rawPayload: ed,
            isbnRaw: [ed.isbn_13, ed.isbn_10].filter(Boolean),
            title: ed.title || ed.book?.title || 'Sem título',
            subtitle: ed.subtitle || null,
            authors,
            publisher: ed.publisher?.name || null,
            publishedDate: ed.release_date || null,
            pageCount: ed.pages && ed.pages > 0 ? ed.pages : null,
            pageCountIsEditionSpecific: Boolean(ed.pages && ed.pages > 0),
            language: ed.language?.code2 || 'pt',
            coverUrl: ed.image?.url || null,
            coverThumbnail: ed.image?.url || null,
            coverResolutionScore: ed.image?.url ? 750 : 0,
            categories: [],
            description: ed.book?.description || null,
        };
    } catch (error) {
        console.warn('Hardcover lookup failed:', error);
        return null;
    }
}
