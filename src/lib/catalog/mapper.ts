import type { Book } from '@/lib/supabase/types';
import type { EditionRecord, WorkRecord } from './types';
import { normalizeCatalogCategories } from './categories';
import { upgradeCoverUrl } from './cover';

type EditionWithWork = Partial<EditionRecord> & {
    id: string;
    title: string;
    authors?: string[];
    work_id?: string;
    work?: Partial<WorkRecord> | null;
    // Suporte também para resposta plana da RPC search_catalog_editions
    isbn_13?: string | null;
    isbn_10?: string | null;
    readers_count?: number;
    avg_rating?: number;
    ratings_count?: number;
    reviews_count?: number;
};

export function mapEditionRowToBook(row: EditionWithWork): Book {
    const work = row.work ?? null;

    const rawCategories =
        row.categories && row.categories.length > 0
            ? row.categories
            : work?.categories ?? [];
    const categories = normalizeCatalogCategories(rawCategories, row.title);

    const avgRatingRaw = work?.avg_rating ?? row.avg_rating ?? 0;

    return {
        id: row.id,
        work_id: row.work_id ?? work?.id,
        isbn: row.isbn_13 ?? row.isbn_10 ?? null,
        isbn_13: row.isbn_13 ?? null,
        isbn_10: row.isbn_10 ?? null,
        google_books_id: null,
        title: row.title,
        subtitle: row.subtitle ?? null,
        authors: row.authors ?? work?.authors ?? [],
        publisher: row.publisher ?? null,
        published_date: row.published_date ?? null,
        description: row.description ?? work?.description ?? null,
        page_count: row.page_count ?? null,
        language: row.language ?? work?.original_language ?? 'pt',
        cover_url: upgradeCoverUrl(row.cover_url),
        cover_thumbnail: upgradeCoverUrl(row.cover_thumbnail ?? row.cover_url),
        categories,
        avg_rating: Number(avgRatingRaw) || 0,
        ratings_count: Number(work?.ratings_count ?? row.ratings_count ?? 0) || 0,
        reviews_count: Number(work?.reviews_count ?? row.reviews_count ?? 0) || 0,
        readers_count: Number(work?.readers_count ?? row.readers_count ?? 0) || 0,
        currently_reading_count: Number(work?.currently_reading_count ?? 0) || 0,
        want_to_read_count: Number(work?.want_to_read_count ?? 0) || 0,
        confidence: row.confidence ?? 'medium',
        verified_by: row.verified_by ?? [],
        is_indie: Boolean(row.is_indie),
        added_by: row.created_by ?? null,
        is_verified: row.confidence === 'high' || row.confidence === 'medium',
        created_at: row.created_at ?? new Date().toISOString(),
        updated_at: row.updated_at ?? new Date().toISOString(),
        work: work as WorkRecord | undefined,
    };
}
