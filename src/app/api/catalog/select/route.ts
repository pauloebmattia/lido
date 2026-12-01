import { after, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { getBookById, toGoogleBookCandidate } from '@/lib/google-books';
import { getOpenLibraryByKey, getOpenLibraryEditionByIsbn } from '@/lib/openlibrary';
import { lookupHardcoverByIsbn } from '@/lib/hardcover';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';
import { isUuid, normalizeIsbn } from '@/lib/catalog/normalization';
import { upsertCatalogCandidate } from '@/lib/catalog/upsert';
import { enrichEditionById } from '@/lib/catalog/enrichment';
import type { CatalogCandidateInput, CatalogSource } from '@/lib/catalog/types';

/**
 * POST /api/catalog/select
 * Ponto único e canônico para selecionar um livro do catálogo local ou ingerir
 * um resultado externo sob demanda via upsert com deduplicação.
 */
export async function POST(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Você precisa estar logado.' }, { status: 401 });
    }

    try {
        const body = await request.json();
        const service = createServiceClient();

        // Caso 1: Seleção de uma edição que já existe no catálogo local (ou via alias)
        const localId = body.local_edition_id || body.edition_id;
        if (localId && isUuid(localId)) {
            const { data: resolvedId } = await service.rpc('resolve_catalog_alias', {
                p_entity_type: 'edition',
                p_id: localId,
            });
            const canonicalId = (resolvedId as string) || localId;

            const { data: edRow, error } = await service
                .from('editions')
                .select('*, work:works!editions_work_id_fkey(*)')
                .eq('id', canonicalId)
                .single();

            if (error || !edRow) {
                return NextResponse.json({ error: 'Edição não encontrada no catálogo' }, { status: 404 });
            }

            return NextResponse.json({
                success: true,
                matchedBy: 'local',
                edition: edRow,
                work: edRow.work,
                book: mapEditionRowToBook(edRow),
            });
        }

        // Caso 2: Candidato vindo de fonte externa -> enriquecer detalhes se necessário e fazer upsert
        const source: CatalogSource = body.source || 'google_books';
        const externalEditionId: string | null = body.external_edition_id || null;
        const externalWorkId: string | null = body.external_work_id || null;
        const { isbn13 } = normalizeIsbn(body.isbn_13 || body.isbn);

        let candidate: CatalogCandidateInput | null = null;

        if (source === 'google_books' && externalEditionId) {
            const rawVolume = await getBookById(externalEditionId).catch(() => null);
            if (rawVolume) {
                candidate = toGoogleBookCandidate(rawVolume);
            }
        } else if (source === 'open_library') {
            if (isbn13) {
                candidate = await getOpenLibraryEditionByIsbn(isbn13);
            }
            if (!candidate && (externalEditionId || externalWorkId)) {
                candidate = await getOpenLibraryByKey((externalEditionId || externalWorkId)!);
            }
        } else if (source === 'hardcover' && isbn13) {
            candidate = await lookupHardcoverByIsbn(isbn13);
        }

        // Fallback usando dados normalizados enviados pelo resultado de busca
        if (!candidate) {
            if (!body.title) {
                return NextResponse.json({ error: 'Dados do livro inválidos ou incompletos' }, { status: 400 });
            }
            candidate = {
                source,
                externalEditionId,
                externalWorkId,
                rawPayload: body.raw_payload || null,
                isbnRaw: body.isbn_13 || body.isbn || null,
                title: body.title,
                subtitle: body.subtitle || null,
                authors: Array.isArray(body.authors) ? body.authors : [],
                publisher: body.publisher || null,
                publishedDate: body.published_date || null,
                pageCount: body.page_count || null,
                pageCountIsEditionSpecific: Boolean(body.page_count_is_edition_specific),
                language: body.language || 'pt',
                coverUrl: body.cover_url || null,
                coverThumbnail: body.cover_thumbnail || body.cover_url || null,
                coverResolutionScore: body.cover_resolution_score || (body.cover_url ? 400 : 0),
                categories: Array.isArray(body.categories) ? body.categories : [],
                description: body.description || null,
            };
        }

        candidate.actorUserId = user.id;

        const upserted = await upsertCatalogCandidate(candidate);

        // Dispara enriquecimento pós-resposta se ainda não tiver 2+ fontes confiáveis
        if (upserted.confidence !== 'high') {
            after(async () => {
                try {
                    await enrichEditionById(upserted.editionId);
                } catch (err) {
                    console.warn('Background enrichment failed:', err);
                }
            });
        }

        return NextResponse.json({
            success: true,
            matchedBy: upserted.matchedBy,
            confidence: upserted.confidence,
            verifiedBy: upserted.verifiedBy,
            edition: upserted.edition,
            work: upserted.work,
            book: mapEditionRowToBook({ ...upserted.edition, work: upserted.work }),
        });
    } catch (error) {
        console.error('POST /api/catalog/select error:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Erro ao selecionar livro' },
            { status: 500 }
        );
    }
}
