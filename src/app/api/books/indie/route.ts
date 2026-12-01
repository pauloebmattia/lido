import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { upsertCatalogCandidate } from '@/lib/catalog/upsert';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';

/**
 * POST /api/books/indie
 * Registra publicação independente criando Work + Edition (`is_indie = true`, `confidence = 'pending'`)
 * e o registro correspondente em `early_access_books`.
 */
export async function POST(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Usuário não autenticado' }, { status: 401 });
    }

    try {
        const body = await request.json();
        const {
            title,
            description,
            cover_url,
            file_path,
            file_type,
            file_size_bytes,
            page_count,
            isbn,
        } = body;

        if (!title || !description || !file_path || !file_type) {
            return NextResponse.json({ error: 'Campos obrigatórios ausentes' }, { status: 400 });
        }

        const authorName =
            (user.user_metadata?.name as string) ||
            user.email?.split('@')[0] ||
            'Autor Independente';

        const upserted = await upsertCatalogCandidate({
            source: 'indie_upload',
            isbnRaw: isbn || null,
            title: String(title).trim(),
            authors: [authorName],
            description: String(description).trim(),
            coverUrl: cover_url || null,
            coverThumbnail: cover_url || null,
            coverResolutionScore: cover_url ? 500 : 0,
            pageCount: page_count ? Number(page_count) : null,
            pageCountIsEditionSpecific: Boolean(page_count),
            language: 'pt',
            isIndie: true,
            actorUserId: user.id,
        });

        const service = createServiceClient();
        const { data: eaBook, error: eaError } = await service
            .from('early_access_books')
            .insert({
                book_id: upserted.editionId,
                author_id: user.id,
                file_path,
                file_type,
                file_size_bytes: file_size_bytes || null,
                xp_bonus: 50,
                is_approved: false,
            })
            .select()
            .single();

        if (eaError) {
            throw eaError;
        }

        return NextResponse.json({
            success: true,
            edition: upserted.edition,
            earlyAccess: eaBook,
            book: mapEditionRowToBook({ ...upserted.edition, work: upserted.work }),
        });
    } catch (error) {
        console.error('POST /api/books/indie error:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Erro ao publicar livro' },
            { status: 500 }
        );
    }
}
