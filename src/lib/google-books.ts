// =============================================================================
// Google Books API Integration (Ingestion Source)
// =============================================================================
import { extractBestIsbn } from '@/lib/catalog/normalization';
import type { CatalogCandidateInput } from '@/lib/catalog/types';

const GOOGLE_BOOKS_API = 'https://www.googleapis.com/books/v1/volumes';

// Circuit-breaker curto em memória caso a cota (HTTP 429) seja atingida
let googleQuotaBlockedUntil = 0;

function isGoogleQuotaBlocked(): boolean {
    return Date.now() < googleQuotaBlockedUntil;
}

function tripGoogleQuotaBreaker(status: number): void {
    if (status === 429 || status === 403) {
        googleQuotaBlockedUntil = Date.now() + 5 * 60 * 1000;
        console.warn(`Google Books API atingiu limite (${status}); pausando chamadas por 5 minutos.`);
    }
}

export interface GoogleBookResult {
    id: string;
    volumeInfo: {
        title: string;
        subtitle?: string;
        authors?: string[];
        publisher?: string;
        publishedDate?: string;
        description?: string;
        industryIdentifiers?: Array<{
            type: string;
            identifier: string;
        }>;
        pageCount?: number;
        categories?: string[];
        imageLinks?: {
            thumbnail?: string;
            smallThumbnail?: string;
            small?: string;
            medium?: string;
            large?: string;
            extraLarge?: string;
        };
        language?: string;
    };
}

export interface CleanBookData {
    google_books_id: string;
    isbn: string | null;
    isbn_10?: string | null;
    title: string;
    subtitle: string | null;
    authors: string[];
    publisher: string | null;
    published_date: string | null;
    description: string | null;
    page_count: number | null;
    language: string;
    cover_url: string | null;
    cover_thumbnail: string | null;
    categories: string[];
}

function cleanGoogleCoverUrl(url: string | undefined | null): string | null {
    if (!url) return null;
    return url
        .replace(/^http:/, 'https:')
        .replace('&edge=curl', '')
        .replace(/&zoom=\d/, '');
}

function pickBestGoogleCover(imageLinks?: GoogleBookResult['volumeInfo']['imageLinks']): {
    coverUrl: string | null;
    coverThumbnail: string | null;
    resolutionScore: number;
} {
    if (!imageLinks) {
        return { coverUrl: null, coverThumbnail: null, resolutionScore: 0 };
    }

    const tiers: Array<[string | undefined, number]> = [
        [imageLinks.extraLarge, 1000],
        [imageLinks.large, 800],
        [imageLinks.medium, 600],
        [imageLinks.small, 400],
        [imageLinks.thumbnail, 250],
        [imageLinks.smallThumbnail, 120],
    ];

    let coverUrl: string | null = null;
    let resolutionScore = 0;

    for (const [raw, score] of tiers) {
        const cleaned = cleanGoogleCoverUrl(raw);
        if (cleaned) {
            coverUrl = cleaned;
            resolutionScore = score;
            break;
        }
    }

    const coverThumbnail =
        cleanGoogleCoverUrl(imageLinks.thumbnail) ||
        cleanGoogleCoverUrl(imageLinks.smallThumbnail) ||
        coverUrl;

    return { coverUrl, coverThumbnail, resolutionScore };
}

/**
 * Search books using Google Books API
 */
export async function searchGoogleBooks(
    query: string,
    maxResults = 10,
    options: { langRestrict?: string | null } = { langRestrict: 'pt' }
): Promise<GoogleBookResult[]> {
    if (isGoogleQuotaBlocked()) {
        return [];
    }

    const params = new URLSearchParams({
        q: query,
        maxResults: String(Math.min(Math.max(maxResults, 1), 40)),
        printType: 'books',
    });

    if (options.langRestrict) {
        params.append('langRestrict', options.langRestrict);
    }

    const apiKey = process.env.GOOGLE_BOOKS_API_KEY;
    if (apiKey) {
        params.append('key', apiKey);
    }

    try {
        const response = await fetch(`${GOOGLE_BOOKS_API}?${params}`, {
            next: { revalidate: 3600 },
            signal: AbortSignal.timeout(4500),
        });

        if (!response.ok) {
            tripGoogleQuotaBreaker(response.status);
            return [];
        }

        const data = await response.json();
        return data.items || [];
    } catch (error) {
        console.warn('Google Books search failed:', error);
        return [];
    }
}

/**
 * Get book details by ISBN (searches all languages since ISBN identifies exact edition)
 */
export async function getBookByISBN(isbn: string): Promise<GoogleBookResult | null> {
    const { isbn13, isbn10 } = extractBestIsbn(isbn);
    const target = isbn13 || isbn10 || isbn.replace(/[^0-9Xx]/g, '');
    if (!target) return null;

    const results = await searchGoogleBooks(`isbn:${target}`, 3, { langRestrict: null });
    return results[0] || null;
}

/**
 * Get book details by Google Books Volume ID
 */
export async function getBookById(googleBooksId: string): Promise<GoogleBookResult | null> {
    const apiKey = process.env.GOOGLE_BOOKS_API_KEY;
    const url = apiKey
        ? `${GOOGLE_BOOKS_API}/${encodeURIComponent(googleBooksId)}?key=${apiKey}`
        : `${GOOGLE_BOOKS_API}/${encodeURIComponent(googleBooksId)}`;

    const response = await fetch(url, {
        next: { revalidate: 3600 },
    });

    if (!response.ok) {
        if (response.status === 404) return null;
        throw new Error(`Google Books API error: ${response.status} ${response.statusText}`);
    }

    return response.json();
}

/**
 * Converte GoogleBookResult no formato canônico de ingestão do catálogo.
 */
export function toGoogleBookCandidate(book: GoogleBookResult): CatalogCandidateInput {
    const info = book.volumeInfo;
    const rawIsbns = (info.industryIdentifiers || []).map((i) => i.identifier);
    const { isbn13, isbn10 } = extractBestIsbn(rawIsbns);
    const { coverUrl, coverThumbnail, resolutionScore } = pickBestGoogleCover(info.imageLinks);

    return {
        source: 'google_books',
        externalEditionId: book.id,
        externalWorkId: null,
        rawPayload: book as unknown as Record<string, unknown>,
        isbnRaw: isbn13 || isbn10 || rawIsbns,
        title: info.title,
        subtitle: info.subtitle || null,
        authors: info.authors || [],
        publisher: info.publisher || null,
        publishedDate: info.publishedDate || null,
        pageCount: info.pageCount && info.pageCount > 0 ? info.pageCount : null,
        pageCountIsEditionSpecific: Boolean(info.pageCount && info.pageCount > 0),
        language: info.language || 'pt',
        coverUrl,
        coverThumbnail,
        coverResolutionScore: resolutionScore,
        categories: info.categories || [],
        description: info.description || null,
    };
}

/**
 * Clean and normalize Google Books data (mantido para compatibilidade)
 */
export function cleanBookData(book: GoogleBookResult): CleanBookData {
    const candidate = toGoogleBookCandidate(book);
    const { isbn13, isbn10 } = extractBestIsbn(candidate.isbnRaw);

    return {
        google_books_id: book.id,
        isbn: isbn13 || isbn10,
        isbn_10: isbn10,
        title: candidate.title,
        subtitle: candidate.subtitle ?? null,
        authors: candidate.authors,
        publisher: candidate.publisher ?? null,
        published_date: candidate.publishedDate ?? null,
        description: candidate.description ?? null,
        page_count: candidate.pageCount ?? null,
        language: candidate.language || 'pt',
        cover_url: candidate.coverUrl ?? null,
        cover_thumbnail: candidate.coverThumbnail ?? null,
        categories: candidate.categories ?? [],
    };
}

/**
 * Busca candidatos do Google Books no formato de ingestão (com fallback sem langRestrict).
 */
export async function searchGoogleBooksCandidates(
    query: string,
    maxResults = 10
): Promise<CatalogCandidateInput[]> {
    const isIsbnQuery = /^isbn:/i.test(query.trim());
    let results = await searchGoogleBooks(query, maxResults, {
        langRestrict: isIsbnQuery ? null : 'pt',
    });

    if (results.length < Math.min(3, maxResults) && !isIsbnQuery) {
        const globalResults = await searchGoogleBooks(query, maxResults, { langRestrict: null });
        const seenIds = new Set(results.map((r) => r.id));
        for (const item of globalResults) {
            if (!seenIds.has(item.id)) {
                results.push(item);
                seenIds.add(item.id);
            }
            if (results.length >= maxResults) break;
        }
    }

    return results.map(toGoogleBookCandidate);
}

/**
 * Search and clean books in one call
 */
export async function searchAndCleanBooks(query: string, maxResults = 10): Promise<CleanBookData[]> {
    const results = await searchGoogleBooks(query, maxResults);
    return results.map(cleanBookData);
}
