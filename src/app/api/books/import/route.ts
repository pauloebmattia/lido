import { createClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';
import { upsertCatalogCandidate } from '@/lib/catalog/upsert';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';
import type { CatalogSource } from '@/lib/catalog/types';

// POST - Import a book into the canonical catalog (Admin only)
export async function POST(request: Request) {
    const supabase = await createClient();

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: profile } = await supabase
        .from('profiles')
        .select('role, level')
        .eq('id', user.id)
        .single();

    if (profile?.role !== 'admin' && (profile?.level ?? 0) < 10) {
        return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const body = await request.json();
    const {
        source,
        external_edition_id,
        external_work_id,
        google_books_id,
        title,
        subtitle,
        authors,
        publisher,
        published_date,
        description,
        page_count,
        language,
        categories,
        cover_url,
        cover_thumbnail,
        isbn,
        isbn_13,
        raw_payload,
    } = body;

    if (!title) {
        return NextResponse.json({ error: 'Title is required' }, { status: 400 });
    }

    try {
        const resolvedSource: CatalogSource =
            source && source !== 'local'
                ? source
                : typeof google_books_id === 'string' && google_books_id.startsWith('/')
                  ? 'open_library'
                  : 'google_books';

        const result = await upsertCatalogCandidate({
            source: resolvedSource,
            externalEditionId:
                external_edition_id ||
                (resolvedSource === 'google_books' ? google_books_id : null),
            externalWorkId:
                external_work_id ||
                (resolvedSource === 'open_library' && typeof google_books_id === 'string' && google_books_id.startsWith('/works/')
                    ? google_books_id
                    : null),
            rawPayload: raw_payload || null,
            isbnRaw: isbn_13 || isbn || null,
            title,
            subtitle: subtitle || null,
            authors: Array.isArray(authors) ? authors : [],
            publisher: publisher || null,
            publishedDate: published_date || null,
            pageCount: page_count || null,
            pageCountIsEditionSpecific: resolvedSource !== 'open_library',
            language: language || 'pt',
            coverUrl: cover_url || null,
            coverThumbnail: cover_thumbnail || cover_url || null,
            coverResolutionScore: cover_url ? 600 : 0,
            categories: Array.isArray(categories) ? categories : [],
            description: description || null,
            actorUserId: user.id,
        });

        return NextResponse.json({
            success: true,
            matchedBy: result.matchedBy,
            message: `"${result.edition.title}" sincronizado no catálogo canônico!`,
            book: mapEditionRowToBook({ ...result.edition, work: result.work }),
        });
    } catch (error) {
        console.error('Import error:', error);
        return NextResponse.json({ error: 'Failed to import book' }, { status: 500 });
    }
}
