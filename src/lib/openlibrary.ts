// =============================================================================
// Open Library API Integration (Ingestion Source)
// Exige User-Agent identificado para elevar limite de 1 req/s para 3 req/s.
// =============================================================================
import { extractBestIsbn, normalizeCatalogText } from '@/lib/catalog/normalization';
import { normalizeCatalogCategories } from '@/lib/catalog/categories';
import type { CatalogCandidateInput } from '@/lib/catalog/types';
import type { CleanBookData } from './google-books';

const OPEN_LIBRARY_BASE = 'https://openlibrary.org';
const OPEN_LIBRARY_USER_AGENT =
    process.env.OPEN_LIBRARY_USER_AGENT || 'LidoApp/1.0 (https://lido.app; contato@lido.app)';

interface OpenLibrarySearchDoc {
    key: string; // Ex: "/works/OL123W"
    title: string;
    subtitle?: string;
    author_name?: string[];
    first_publish_year?: number;
    isbn?: string[];
    publisher?: string[];
    language?: string[];
    cover_i?: number;
    cover_edition_key?: string;
    edition_key?: string[];
    subject?: string[];
    number_of_pages_median?: number;
    first_sentence?: string[];
}

interface OpenLibraryEditionJson {
    key?: string; // "/books/OL...M"
    title?: string;
    subtitle?: string;
    publishers?: string[];
    publish_date?: string;
    number_of_pages?: number;
    isbn_13?: string[];
    isbn_10?: string[];
    covers?: number[];
    works?: Array<{ key: string }>;
    authors?: Array<{ key: string }>;
    languages?: Array<{ key: string }>;
    description?: string | { value?: string };
}

function getHeaders(): HeadersInit {
    return {
        'User-Agent': OPEN_LIBRARY_USER_AGENT,
        Accept: 'application/json',
    };
}

function normalizeOlLanguage(langs?: string[]): string {
    if (!langs || langs.length === 0) return 'pt';
    const raw = langs[0].toLowerCase();
    if (raw === 'por' || raw === '/languages/por') return 'pt';
    if (raw === 'eng' || raw === '/languages/eng') return 'en';
    if (raw === 'spa' || raw === '/languages/spa') return 'es';
    if (raw.startsWith('/languages/')) return raw.replace('/languages/', '').slice(0, 2);
    return raw.slice(0, 2) || 'pt';
}

export async function searchOpenLibraryCandidates(
    query: string,
    limit: number = 10
): Promise<CatalogCandidateInput[]> {
    if (!query.trim()) return [];

    try {
        const fields = [
            'key',
            'title',
            'subtitle',
            'author_name',
            'first_publish_year',
            'isbn',
            'publisher',
            'language',
            'cover_i',
            'cover_edition_key',
            'edition_key',
            'subject',
            'number_of_pages_median',
            'first_sentence',
        ].join(',');

        const fetchDocs = async (q: string): Promise<OpenLibrarySearchDoc[]> => {
            const fetchLimit = Math.min(Math.max(limit * 2, 12), 24);
            const searchUrl = `${OPEN_LIBRARY_BASE}/search.json?q=${encodeURIComponent(q)}&limit=${fetchLimit}&fields=${fields}`;
            const res = await fetch(searchUrl, {
                headers: getHeaders(),
                next: { revalidate: 3600 },
                signal: AbortSignal.timeout(5500),
            });
            if (!res.ok) return [];
            const data = await res.json();
            return data.docs || [];
        };

        let docs = await fetchDocs(query);

        // Fallback sem acentos caso a busca com diacríticos retorne poucos resultados
        const unaccented = normalizeCatalogText(query);
        if (docs.length < 3 && unaccented && unaccented !== query.trim().toLowerCase()) {
            const extraDocs = await fetchDocs(unaccented);
            const seenKeys = new Set(docs.map((d) => d.key));
            for (const d of extraDocs) {
                if (!seenKeys.has(d.key)) {
                    docs.push(d);
                    seenKeys.add(d.key);
                }
            }
        }

        const ranked = docs
            .map((doc) => {
                const { isbn13, isbn10 } = extractBestIsbn(doc.isbn || []);
                const langs = doc.language || [];
                const hasPor = langs.some((l) => l.toLowerCase() === 'por' || l.toLowerCase() === 'pt');
                const hasBrIsbn = Boolean(isbn13 && (isbn13.startsWith('97885') || isbn13.startsWith('97865')));

                let rank = 0;
                if (hasPor) rank += 3;
                if (hasBrIsbn) rank += 2.5;
                if (doc.cover_i) rank += 1.5;
                if (doc.author_name && doc.author_name.length > 0) rank += 1;
                if (isbn13) rank += 0.5;

                const editionKey = doc.cover_edition_key || doc.edition_key?.[0] || null;
                const externalEditionId = editionKey ? `/books/${editionKey.replace(/^\/books\//, '')}` : null;

                const coverUrl = doc.cover_i
                    ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`
                    : null;
                const coverThumbnail = doc.cover_i
                    ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-M.jpg`
                    : null;

                const candidate: CatalogCandidateInput = {
                    source: 'open_library',
                    externalEditionId,
                    externalWorkId: doc.key || null,
                    rawPayload: doc as unknown as Record<string, unknown>,
                    isbnRaw: isbn13 || isbn10 || doc.isbn || null,
                    title: doc.title,
                    subtitle: doc.subtitle || null,
                    authors: doc.author_name || [],
                    publisher: doc.publisher?.[0] || null,
                    publishedDate: doc.first_publish_year ? String(doc.first_publish_year) : null,
                    pageCount: doc.number_of_pages_median || null,
                    pageCountIsEditionSpecific: false,
                    language: hasPor ? 'pt' : normalizeOlLanguage(langs),
                    coverUrl,
                    coverThumbnail,
                    coverResolutionScore: doc.cover_i ? 700 : 0,
                    categories: normalizeCatalogCategories(doc.subject?.slice(0, 12) || [], doc.title),
                    description: doc.first_sentence?.[0] || null,
                };

                return { candidate, rank };
            })
            .sort((a, b) => b.rank - a.rank)
            .slice(0, limit)
            .map((entry) => entry.candidate);

        return ranked;
    } catch (error) {
        console.error('OpenLibrary Search Error:', error);
        return [];
    }
}

/**
 * Busca detalhes específicos de uma Edição no Open Library por ISBN ou OLID (/books/OL...M).
 */
export async function getOpenLibraryEditionByIsbn(isbn: string): Promise<CatalogCandidateInput | null> {
    const { isbn13, isbn10 } = extractBestIsbn(isbn);
    const target = isbn13 || isbn10;
    if (!target) return null;

    try {
        const res = await fetch(`${OPEN_LIBRARY_BASE}/isbn/${target}.json`, {
            headers: getHeaders(),
            next: { revalidate: 3600 },
        });
        if (!res.ok) return null;

        const edition: OpenLibraryEditionJson = await res.json();
        const workKey = edition.works?.[0]?.key || null;

        // Opcionalmente resolve nomes de autores e descrição via Work/Authors
        let authors: string[] = [];
        let description: string | null =
            typeof edition.description === 'string'
                ? edition.description
                : edition.description?.value ?? null;

        if (edition.authors && edition.authors.length > 0) {
            const authorNames = await Promise.all(
                edition.authors.slice(0, 3).map(async (a) => {
                    try {
                        const aRes = await fetch(`${OPEN_LIBRARY_BASE}${a.key}.json`, {
                            headers: getHeaders(),
                            next: { revalidate: 86400 },
                        });
                        if (!aRes.ok) return null;
                        const aJson = await aRes.json();
                        return (aJson.name as string) || null;
                    } catch {
                        return null;
                    }
                })
            );
            authors = authorNames.filter((n): n is string => Boolean(n));
        }

        if (!description && workKey) {
            try {
                const wRes = await fetch(`${OPEN_LIBRARY_BASE}${workKey}.json`, {
                    headers: getHeaders(),
                    next: { revalidate: 86400 },
                });
                if (wRes.ok) {
                    const wJson = await wRes.json();
                    description =
                        typeof wJson.description === 'string'
                            ? wJson.description
                            : wJson.description?.value ?? null;
                }
            } catch {
                // ignora falha de enriquecimento secundário
            }
        }

        const coverId = edition.covers?.find((c) => c > 0) ?? null;
        const coverUrl = coverId ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg` : null;
        const coverThumbnail = coverId ? `https://covers.openlibrary.org/b/id/${coverId}-M.jpg` : null;

        const isbns = [...(edition.isbn_13 || []), ...(edition.isbn_10 || [])];
        const bestIsbn = extractBestIsbn(isbns.length ? isbns : target);

        return {
            source: 'open_library',
            externalEditionId: edition.key || `/isbn/${target}`,
            externalWorkId: workKey,
            rawPayload: edition as unknown as Record<string, unknown>,
            isbnRaw: bestIsbn.isbn13 || bestIsbn.isbn10 || target,
            title: edition.title || 'Sem título',
            subtitle: edition.subtitle || null,
            authors,
            publisher: edition.publishers?.[0] || null,
            publishedDate: edition.publish_date || null,
            pageCount: edition.number_of_pages && edition.number_of_pages > 0 ? edition.number_of_pages : null,
            pageCountIsEditionSpecific: Boolean(edition.number_of_pages && edition.number_of_pages > 0),
            language: normalizeOlLanguage(edition.languages?.map((l) => l.key)),
            coverUrl,
            coverThumbnail,
            coverResolutionScore: coverId ? 700 : 0,
            categories: [],
            description,
        };
    } catch (error) {
        console.error('OpenLibrary ISBN Lookup Error:', error);
        return null;
    }
}

/**
 * Busca detalhes por Work key (/works/OL...W) ou Edition key (/books/OL...M).
 */
export async function getOpenLibraryByKey(key: string): Promise<CatalogCandidateInput | null> {
    const normalized = key.startsWith('/') ? key : `/books/${key}`;
    if (normalized.startsWith('/books/')) {
        try {
            const res = await fetch(`${OPEN_LIBRARY_BASE}${normalized}.json`, {
                headers: getHeaders(),
                next: { revalidate: 3600 },
            });
            if (!res.ok) return null;
            const edition: OpenLibraryEditionJson = await res.json();
            const isbns = [...(edition.isbn_13 || []), ...(edition.isbn_10 || [])];
            if (isbns[0]) {
                const full = await getOpenLibraryEditionByIsbn(isbns[0]);
                if (full) return full;
            }
            const coverId = edition.covers?.find((c) => c > 0) ?? null;
            return {
                source: 'open_library',
                externalEditionId: edition.key || normalized,
                externalWorkId: edition.works?.[0]?.key || null,
                rawPayload: edition as unknown as Record<string, unknown>,
                isbnRaw: isbns,
                title: edition.title || 'Sem título',
                subtitle: edition.subtitle || null,
                authors: [],
                publisher: edition.publishers?.[0] || null,
                publishedDate: edition.publish_date || null,
                pageCount: edition.number_of_pages || null,
                pageCountIsEditionSpecific: Boolean(edition.number_of_pages),
                language: normalizeOlLanguage(edition.languages?.map((l) => l.key)),
                coverUrl: coverId ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg` : null,
                coverThumbnail: coverId ? `https://covers.openlibrary.org/b/id/${coverId}-M.jpg` : null,
                coverResolutionScore: coverId ? 700 : 0,
                categories: [],
                description:
                    typeof edition.description === 'string'
                        ? edition.description
                        : edition.description?.value ?? null,
            };
        } catch {
            return null;
        }
    }

    // Caso seja Work key (/works/OL...W)
    const results = await searchOpenLibraryCandidates(`key:${normalized}`, 1);
    return results[0] || null;
}

/**
 * Wrapper legado mantido para compatibilidade.
 */
export async function searchOpenLibrary(query: string, limit: number = 10): Promise<CleanBookData[]> {
    const candidates = await searchOpenLibraryCandidates(query, limit);
    return candidates.map((c) => {
        const bestIsbn = extractBestIsbn(c.isbnRaw);
        return {
            google_books_id: c.externalEditionId || c.externalWorkId || '',
            isbn: bestIsbn.isbn13 || bestIsbn.isbn10,
            isbn_10: bestIsbn.isbn10,
            title: c.title,
            subtitle: c.subtitle ?? null,
            authors: c.authors,
            publisher: c.publisher ?? null,
            published_date: c.publishedDate ?? null,
            description: c.description ?? null,
            page_count: c.pageCount ?? null,
            language: c.language || 'pt',
            cover_url: c.coverUrl ?? null,
            cover_thumbnail: c.coverThumbnail ?? null,
            categories: c.categories ?? [],
        };
    });
}
