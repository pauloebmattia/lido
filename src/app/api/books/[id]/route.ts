import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { getBookById, toGoogleBookCandidate } from '@/lib/google-books';
import { getOpenLibraryByKey, getOpenLibraryEditionByIsbn } from '@/lib/openlibrary';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';
import { isUuid, normalizeIsbn } from '@/lib/catalog/normalization';

async function canModifyEdition(userId: string, createdBy: string | null, isIndie: boolean, confidence: string) {
    const supabase = await createClient();
    const { data: profile } = await supabase
        .from('profiles')
        .select('role, level')
        .eq('id', userId)
        .single();

    const isAdmin = profile?.role === 'admin' || (profile?.level ?? 0) >= 10;
    const isCreatorAllowed = createdBy === userId && (isIndie || confidence === 'pending');
    return { isAdmin, allowed: isAdmin || isCreatorAllowed };
}

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params;
        const sourceParam = request.nextUrl.searchParams.get('source');

        if (!id) {
            return NextResponse.json({ error: 'Book ID is required' }, { status: 400 });
        }

        // Caso 1: UUID -> busca canônica na tabela editions + resolução de alias + edições irmãs
        if (isUuid(id)) {
            const service = createServiceClient();
            const { data: resolvedId } = await service.rpc('resolve_catalog_alias', {
                p_entity_type: 'edition',
                p_id: id,
            });
            const canonicalId = (resolvedId as string) || id;

            const { data: edRow, error } = await service
                .from('editions')
                .select('*, work:works!editions_work_id_fkey(*)')
                .eq('id', canonicalId)
                .single();

            if (error || !edRow) {
                return NextResponse.json({ error: 'Book not found' }, { status: 404 });
            }

            // Bloqueia acesso de terceiros a livros `pending` que não são deles
            if (edRow.confidence === 'pending' || edRow.confidence === 'low') {
                const supabase = await createClient();
                const { data: { user } } = await supabase.auth.getUser();
                const { data: profile } = user
                    ? await supabase.from('profiles').select('role, level').eq('id', user.id).single()
                    : { data: null };
                const isAdmin = profile?.role === 'admin' || (profile?.level ?? 0) >= 10;
                if (!user || (edRow.created_by !== user.id && !isAdmin)) {
                    return NextResponse.json({ error: 'Book not found' }, { status: 404 });
                }
            }

            const { data: siblingEditions } = await service
                .from('editions')
                .select('id, title, publisher, published_year, page_count, isbn_13, language, cover_thumbnail, confidence')
                .eq('work_id', edRow.work_id)
                .in('confidence', ['high', 'medium'])
                .order('page_count', { ascending: false, nullsFirst: false });

            return NextResponse.json({
                source: 'local',
                redirectTo: canonicalId !== id ? canonicalId : null,
                book: mapEditionRowToBook(edRow),
                edition: edRow,
                work: edRow.work,
                siblingEditions: siblingEditions || [],
            });
        }

        // Caso 2: ID externo (Google Books ou Open Library) -> retorna candidato normalizado
        if (sourceParam === 'open_library' || id.startsWith('OL') || id.startsWith('/')) {
            const { isbn13 } = normalizeIsbn(id);
            const olCandidate = isbn13
                ? await getOpenLibraryEditionByIsbn(isbn13)
                : await getOpenLibraryByKey(id);

            if (!olCandidate) {
                return NextResponse.json({ error: 'Book not found' }, { status: 404 });
            }

            return NextResponse.json({
                book: {
                    local_edition_id: null,
                    source: 'open_library',
                    external_edition_id: olCandidate.externalEditionId,
                    external_work_id: olCandidate.externalWorkId,
                    google_books_id: olCandidate.externalEditionId || olCandidate.externalWorkId || id,
                    isbn: isbn13 || null,
                    isbn_13: isbn13 || null,
                    title: olCandidate.title,
                    subtitle: olCandidate.subtitle,
                    authors: olCandidate.authors,
                    publisher: olCandidate.publisher,
                    published_date: olCandidate.publishedDate,
                    description: olCandidate.description,
                    page_count: olCandidate.pageCount,
                    page_count_is_edition_specific: olCandidate.pageCountIsEditionSpecific,
                    language: olCandidate.language || 'pt',
                    cover_url: olCandidate.coverUrl,
                    cover_thumbnail: olCandidate.coverThumbnail,
                    cover_resolution_score: olCandidate.coverResolutionScore,
                    categories: olCandidate.categories || [],
                },
            });
        }

        // Default: Google Books Volume ID
        const rawBook = await getBookById(id);
        if (!rawBook) {
            return NextResponse.json({ error: 'Book not found' }, { status: 404 });
        }

        const candidate = toGoogleBookCandidate(rawBook);
        const { isbn13 } = normalizeIsbn(
            Array.isArray(candidate.isbnRaw) ? candidate.isbnRaw[0] : candidate.isbnRaw
        );

        return NextResponse.json({
            book: {
                local_edition_id: null,
                source: 'google_books',
                external_edition_id: rawBook.id,
                external_work_id: null,
                google_books_id: rawBook.id,
                isbn: isbn13,
                isbn_13: isbn13,
                title: candidate.title,
                subtitle: candidate.subtitle,
                authors: candidate.authors,
                publisher: candidate.publisher,
                published_date: candidate.publishedDate,
                description: candidate.description,
                page_count: candidate.pageCount,
                page_count_is_edition_specific: candidate.pageCountIsEditionSpecific,
                language: candidate.language || 'pt',
                cover_url: candidate.coverUrl,
                cover_thumbnail: candidate.coverThumbnail,
                cover_resolution_score: candidate.coverResolutionScore,
                categories: candidate.categories || [],
                raw_payload: rawBook,
            },
        });
    } catch (error) {
        console.error('Error fetching book:', error);
        return NextResponse.json({ error: 'Failed to fetch book details' }, { status: 500 });
    }
}

export async function PATCH(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    const { id } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const service = createServiceClient();
    const { data: existing } = await service
        .from('editions')
        .select('id, work_id, created_by, is_indie, confidence, cover_url, cover_resolution_score')
        .eq('id', id)
        .single();

    if (!existing) {
        return NextResponse.json({ error: 'Edição não encontrada' }, { status: 404 });
    }

    const body = await request.json();
    const { isAdmin, allowed } = await canModifyEdition(
        user.id,
        existing.created_by,
        existing.is_indie,
        existing.confidence
    );

    // Qualquer usuário logado só pode preencher capa se a edição ainda NÃO tiver capa nenhuma;
    // edições de metadados exigem admin ou criador de livro indie/pendente.
    const isCoverFillOnly =
        Object.keys(body).every((k) => k === 'cover_url' || k === 'cover_thumbnail') &&
        !existing.cover_url;

    if (!allowed && !isCoverFillOnly) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (body.cover_url !== undefined && (allowed || !existing.cover_url)) {
        updates.cover_url = body.cover_url;
        updates.cover_thumbnail = body.cover_thumbnail || body.cover_url;
        updates.cover_resolution_score = Math.max(existing.cover_resolution_score || 0, 600);
    }

    if (allowed) {
        if (typeof body.title === 'string' && body.title.trim()) updates.title = body.title.trim();
        if (Array.isArray(body.authors)) {
            updates.authors = body.authors;
            updates.primary_author = body.authors[0] || '';
        }
        if (body.description !== undefined) updates.description = body.description;
        if (body.page_count !== undefined) updates.page_count = body.page_count ? Number(body.page_count) : null;
        if (body.publisher !== undefined) updates.publisher = body.publisher;
        if (body.published_date !== undefined && /^\d{4}(-\d{2}-\d{2})?$/.test(String(body.published_date))) {
            const d = String(body.published_date);
            updates.published_date = d.length === 4 ? `${d}-01-01` : d;
        }
        if (isAdmin && body.confidence) updates.confidence = body.confidence;
    }

    const { data: updated, error } = await service
        .from('editions')
        .update(updates)
        .eq('id', id)
        .select('*, work:works!editions_work_id_fkey(*)')
        .single();

    if (error || !updated) {
        return NextResponse.json({ error: error?.message || 'Erro ao atualizar' }, { status: 500 });
    }

    return NextResponse.json({
        success: true,
        book: mapEditionRowToBook(updated),
    });
}

export async function DELETE(
    _request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    const { id } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const service = createServiceClient();
    const { data: existing } = await service
        .from('editions')
        .select('id, work_id, created_by, is_indie, confidence')
        .eq('id', id)
        .single();

    if (!existing) {
        return NextResponse.json({ error: 'Edição não encontrada' }, { status: 404 });
    }

    const { allowed } = await canModifyEdition(
        user.id,
        existing.created_by,
        existing.is_indie,
        existing.confidence
    );

    if (!allowed) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { error } = await service.from('editions').delete().eq('id', id);
    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Se a Obra ficou sem nenhuma edição, remove a Obra também
    const { count } = await service
        .from('editions')
        .select('id', { count: 'exact', head: true })
        .eq('work_id', existing.work_id);

    if (count === 0) {
        await service.from('works').delete().eq('id', existing.work_id);
    }

    return NextResponse.json({ success: true });
}
