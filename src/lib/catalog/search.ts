import { createServiceClient } from '@/lib/supabase/service';
import { getBookByISBN, searchGoogleBooksCandidates, toGoogleBookCandidate } from '@/lib/google-books';
import { getOpenLibraryEditionByIsbn, searchOpenLibraryCandidates } from '@/lib/openlibrary';
import { lookupHardcoverByIsbn, searchHardcoverCandidates } from '@/lib/hardcover';
import { normalizeCatalogCategories } from '@/lib/catalog/categories';
import { upgradeCoverUrl } from '@/lib/catalog/cover';
import {
    extractBestIsbn,
    normalizeCatalogText,
    normalizeIsbn,
    trigramSimilarity,
} from './normalization';
import type {
    CatalogCandidateInput,
    CatalogConfidence,
    CatalogSearchCandidate,
    CatalogSource,
} from './types';

interface SearchCatalogOptions {
    userId?: string | null;
    limit?: number;
    localOnly?: boolean;
}

interface RpcSearchRow {
    edition_id: string;
    work_id: string;
    isbn_13: string | null;
    isbn_10: string | null;
    title: string;
    subtitle: string | null;
    authors: string[];
    publisher: string | null;
    published_date: string | null;
    page_count: number | null;
    language: string;
    cover_url: string | null;
    cover_thumbnail: string | null;
    categories: string[];
    description: string | null;
    confidence: CatalogConfidence;
    verified_by: CatalogSource[];
    is_indie: boolean;
    readers_count: number;
    avg_rating: number;
    ratings_count: number;
    reviews_count: number;
    match_score: number;
}

function candidateFromLocalRow(row: RpcSearchRow): CatalogSearchCandidate {
    return {
        local_edition_id: row.edition_id,
        local_work_id: row.work_id,
        source: 'local',
        external_edition_id: null,
        external_work_id: null,
        confidence: row.confidence,
        verified_by: row.verified_by || [],
        isbn: row.isbn_13 || row.isbn_10,
        isbn_13: row.isbn_13,
        isbn_10: row.isbn_10,
        title: row.title,
        subtitle: row.subtitle,
        authors: row.authors || [],
        publisher: row.publisher,
        published_date: row.published_date,
        description: row.description,
        page_count: row.page_count,
        language: row.language || 'pt',
        cover_url: upgradeCoverUrl(row.cover_url),
        cover_thumbnail: upgradeCoverUrl(row.cover_thumbnail || row.cover_url),
        categories: row.categories || [],
        is_indie: row.is_indie,
        readers_count: row.readers_count || 0,
        avg_rating: Number(row.avg_rating) || 0,
        ratings_count: row.ratings_count || 0,
        reviews_count: row.reviews_count || 0,
        google_books_id: row.edition_id,
    };
}

function candidateFromExternal(input: CatalogCandidateInput): CatalogSearchCandidate {
    const { isbn13, isbn10 } = extractBestIsbn(input.isbnRaw);
    return {
        local_edition_id: null,
        local_work_id: null,
        source: input.source,
        external_edition_id: input.externalEditionId ?? null,
        external_work_id: input.externalWorkId ?? null,
        confidence: 'medium',
        verified_by: [input.source],
        isbn: isbn13 || isbn10,
        isbn_13: isbn13,
        isbn_10: isbn10,
        title: input.title,
        subtitle: input.subtitle ?? null,
        authors: input.authors || [],
        publisher: input.publisher ?? null,
        published_date: input.publishedDate ?? null,
        description: input.description ?? null,
        page_count: input.pageCount ?? null,
        page_count_is_edition_specific: input.pageCountIsEditionSpecific,
        language: input.language || 'pt',
        cover_url: upgradeCoverUrl(input.coverUrl),
        cover_thumbnail: upgradeCoverUrl(input.coverThumbnail ?? input.coverUrl),
        cover_resolution_score: input.coverResolutionScore,
        categories: normalizeCatalogCategories(input.categories ?? [], input.title),
        raw_payload: input.rawPayload ?? null,
        google_books_id: input.externalEditionId || input.externalWorkId || `${input.source}:${input.title}`,
    };
}

function isSameBookCandidate(a: CatalogSearchCandidate, b: CatalogSearchCandidate): boolean {
    if (a.isbn_13 && b.isbn_13) {
        return a.isbn_13 === b.isbn_13;
    }

    const titleA = normalizeCatalogText(a.title, { stripSubtitle: true, stripLeadingArticle: true });
    const titleB = normalizeCatalogText(b.title, { stripSubtitle: true, stripLeadingArticle: true });
    if (!titleA || !titleB) return false;

    const titleSim = trigramSimilarity(titleA, titleB);
    if (titleSim < 0.84) return false;

    const authA = normalizeCatalogText(a.authors[0]);
    const authB = normalizeCatalogText(b.authors[0]);
    if (authA && authB && trigramSimilarity(authA, authB) < 0.65) {
        return false;
    }

    // Se ambos tiverem page_count específico muito discrepante, mantém como edições separadas
    if (a.page_count && b.page_count && Math.abs(a.page_count - b.page_count) > 25) {
        return false;
    }

    return true;
}

/**
 * Fluxo de busca híbrida:
 * 1. Busca local no Postgres (ISBN exato + pg_trgm + full-text português)
 * 2. Se insuficiente, consulta APIs externas (Google Books + Open Library) como candidatos
 * 3. Agrupa e deduplica resultados locais vs externos sem gravar antes da escolha do usuário
 */
export async function searchCatalog(
    rawQuery: string,
    options: SearchCatalogOptions = {}
): Promise<CatalogSearchCandidate[]> {
    const query = rawQuery.trim();
    const limit = Math.min(Math.max(options.limit ?? 12, 1), 30);
    if (query.length < 2) return [];

    const supabase = createServiceClient();
    const { isbn13 } = normalizeIsbn(query);

    // 1. Busca local primeiro
    const { data: localData, error: rpcErr } = await supabase.rpc('search_catalog_editions', {
        p_query: query,
        p_user_id: options.userId || null,
        p_limit: limit,
    });

    if (rpcErr) {
        console.error('search_catalog_editions RPC error:', rpcErr);
    }

    const results: CatalogSearchCandidate[] = ((localData as RpcSearchRow[]) || []).map(
        candidateFromLocalRow
    );

    // Se for ISBN exato e já achou localmente com confiança, ou já preencheu resultados suficientes
    const hasEnoughLocal =
        options.localOnly ||
        (isbn13 && results.some((r) => r.isbn_13 === isbn13 && r.confidence !== 'pending')) ||
        results.length >= Math.min(limit, 8);

    if (hasEnoughLocal) {
        return results.slice(0, limit);
    }

    // 2. Busca externa sob demanda (somente candidatos ainda não presentes)
    const remaining = Math.max(limit - results.length, 6);
    let externalInputs: CatalogCandidateInput[] = [];

    if (isbn13) {
        const [gbRes, olRes, hcRes] = await Promise.allSettled([
            getBookByISBN(isbn13).then((v) => (v ? [toGoogleBookCandidate(v)] : [])),
            getOpenLibraryEditionByIsbn(isbn13).then((c) => (c ? [c] : [])),
            lookupHardcoverByIsbn(isbn13).then((c) => (c ? [c] : [])),
        ]);
        if (gbRes.status === 'fulfilled') externalInputs.push(...gbRes.value);
        if (olRes.status === 'fulfilled') externalInputs.push(...olRes.value);
        if (hcRes.status === 'fulfilled') externalInputs.push(...hcRes.value);
    } else {
        const [gbRes, olRes, hcRes] = await Promise.allSettled([
            searchGoogleBooksCandidates(query, remaining),
            searchOpenLibraryCandidates(query, Math.min(remaining, 10)),
            searchHardcoverCandidates(query, Math.min(remaining, 8)),
        ]);
        if (gbRes.status === 'fulfilled') externalInputs.push(...gbRes.value);
        if (olRes.status === 'fulfilled') externalInputs.push(...olRes.value);
        if (hcRes.status === 'fulfilled') externalInputs.push(...hcRes.value);
    }

    // 3. Deduplicar candidatos externos contra os locais e entre si
    for (const rawExt of externalInputs) {
        const ext = candidateFromExternal(rawExt);
        const existingMatch = results.find((r) => isSameBookCandidate(r, ext));

        if (existingMatch) {
            if (!existingMatch.verified_by.includes(rawExt.source)) {
                existingMatch.verified_by = [...existingMatch.verified_by, rawExt.source];
                if (!existingMatch.local_edition_id && existingMatch.verified_by.length >= 2) {
                    existingMatch.confidence = 'high';
                }
            }
            if (!existingMatch.cover_url && ext.cover_url) {
                existingMatch.cover_url = ext.cover_url;
                existingMatch.cover_thumbnail = ext.cover_thumbnail;
            }
            if (existingMatch.authors.length === 0 && ext.authors.length > 0) {
                existingMatch.authors = ext.authors;
            }
            if (!existingMatch.page_count && ext.page_count) {
                existingMatch.page_count = ext.page_count;
            }
            if (ext.categories.length > 0) {
                existingMatch.categories = normalizeCatalogCategories(
                    [...existingMatch.categories, ...ext.categories],
                    existingMatch.title
                );
            }
            continue;
        }

        results.push(ext);
        if (results.length >= limit + 8) break;
    }

    return results.slice(0, limit);
}

/**
 * Busca direta por ISBN entre fontes externas para o fluxo manual / resolução imediata.
 */
export async function lookupExternalByIsbn(isbn: string): Promise<CatalogCandidateInput[]> {
    const { isbn13, isbn10 } = extractBestIsbn(isbn);
    const target = isbn13 || isbn10;
    if (!target) return [];

    const [gbRes, olRes, hcRes] = await Promise.allSettled([
        getBookByISBN(target).then((v) => (v ? toGoogleBookCandidate(v) : null)),
        getOpenLibraryEditionByIsbn(target),
        lookupHardcoverByIsbn(target),
    ]);

    const found: CatalogCandidateInput[] = [];
    if (gbRes.status === 'fulfilled' && gbRes.value) found.push(gbRes.value);
    if (olRes.status === 'fulfilled' && olRes.value) found.push(olRes.value);
    if (hcRes.status === 'fulfilled' && hcRes.value) found.push(hcRes.value);
    return found;
}

/**
 * Busca possíveis duplicatas locais (incluindo `pending`) para "Você quis dizer...?"
 */
export async function findPotentialManualDuplicates(
    title: string,
    author: string = '',
    limit: number = 6
) {
    const supabase = createServiceClient();
    const { data, error } = await supabase.rpc('find_duplicate_candidates', {
        p_title: title,
        p_author: author,
        p_limit: limit,
    });

    if (error) {
        console.error('find_duplicate_candidates error:', error);
        return [];
    }

    return (data || []) as Array<{
        edition_id: string;
        work_id: string;
        isbn_13: string | null;
        title: string;
        authors: string[];
        publisher: string | null;
        published_year: number | null;
        page_count: number | null;
        cover_thumbnail: string | null;
        confidence: CatalogConfidence;
        similarity_score: number;
    }>;
}
