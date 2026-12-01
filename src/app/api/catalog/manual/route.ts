import { after, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { normalizeCatalogText, normalizeIsbn } from '@/lib/catalog/normalization';
import { findPotentialManualDuplicates, lookupExternalByIsbn } from '@/lib/catalog/search';
import { upsertCatalogCandidate } from '@/lib/catalog/upsert';
import { enrichEditionById } from '@/lib/catalog/enrichment';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';
import type { EditionRecord, WorkRecord } from '@/lib/catalog/types';

/**
 * POST /api/catalog/manual
 * Entrada manual segura em 3 etapas:
 *  - Step 'check_isbn': valida/normaliza ISBN, checa catálogo local + APIs externas
 *  - Step 'check_duplicates': busca fuzzy ("Você quis dizer...?") incluindo `pending`
 *  - Step 'confirm_existing_pending': usuário confirma que é um `pending` já existente (reuso/promoção)
 *  - Step 'create_pending': último recurso após checagem de duplicidade
 */
export async function POST(request: Request) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ error: 'Você precisa estar logado.' }, { status: 401 });
    }

    try {
        const body = await request.json();
        const action: string = body.action || 'create_pending';
        const service = createServiceClient();

        // ---------------------------------------------------------------------
        // ETAPA 1: Resolver por ISBN (local primeiro -> APIs externas depois)
        // ---------------------------------------------------------------------
        if (body.isbn) {
            const { isbn13, isbn10 } = normalizeIsbn(body.isbn);
            if (!isbn13) {
                if (action === 'check_isbn') {
                    return NextResponse.json(
                        { error: 'ISBN inválido. Verifique os 10 ou 13 dígitos.' },
                        { status: 400 }
                    );
                }
            } else {
                // 1a. Checa no catálogo local (inclusive pending!)
                const { data: localEd } = await service
                    .from('editions')
                    .select('*, work:works!editions_work_id_fkey(*)')
                    .eq('isbn_13', isbn13)
                    .maybeSingle();

                if (localEd) {
                    return NextResponse.json({
                        status: 'resolved_local',
                        isbn13,
                        isbn10,
                        book: mapEditionRowToBook(localEd),
                        edition: localEd,
                    });
                }

                // 1b. Consulta APIs externas por ISBN e ingere na hora se encontrar
                const externalMatches = await lookupExternalByIsbn(isbn13);
                if (externalMatches.length > 0) {
                    let latest = null;
                    for (const match of externalMatches) {
                        match.actorUserId = user.id;
                        latest = await upsertCatalogCandidate(match);
                    }
                    if (latest) {
                        return NextResponse.json({
                            status: 'ingested_from_isbn',
                            isbn13,
                            isbn10,
                            book: mapEditionRowToBook({ ...latest.edition, work: latest.work }),
                            edition: latest.edition,
                        });
                    }
                }

                if (action === 'check_isbn') {
                    return NextResponse.json({
                        status: 'isbn_not_found',
                        isbn13,
                        isbn10,
                    });
                }
            }
        }

        // ---------------------------------------------------------------------
        // ETAPA 2a: Reutilizar um cadastro `pending` compatível encontrado
        // ---------------------------------------------------------------------
        if (action === 'confirm_existing' && body.edition_id) {
            const { data: existingEd } = await service
                .from('editions')
                .select('*, work:works!editions_work_id_fkey(*)')
                .eq('id', body.edition_id)
                .single();

            if (!existingEd) {
                return NextResponse.json({ error: 'Livro não encontrado' }, { status: 404 });
            }

            const ed = existingEd as EditionRecord & { work: WorkRecord };
            // Se outro usuário confirmou o mesmo registro `pending`, incrementa consenso e promove se >= 3
            if (ed.confidence === 'pending' && ed.created_by !== user.id) {
                const nextCount = (ed.manual_confirmations_count || 1) + 1;
                const nextConfidence = nextCount >= 3 ? 'medium' : 'pending';

                await service
                    .from('editions')
                    .update({
                        manual_confirmations_count: nextCount,
                        confidence: nextConfidence,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', ed.id);

                if (nextConfidence === 'medium') {
                    await service
                        .from('works')
                        .update({ confidence: 'medium', updated_at: new Date().toISOString() })
                        .eq('id', ed.work_id)
                        .eq('confidence', 'pending');
                }
            }

            return NextResponse.json({
                status: 'reused_existing',
                book: mapEditionRowToBook(ed),
                edition: ed,
            });
        }

        // ---------------------------------------------------------------------
        // ETAPA 2b: Checagem fuzzy antes de permitir criação manual ("Você quis dizer...?")
        // ---------------------------------------------------------------------
        const title = String(body.title || '').trim();
        const authorsInput: string[] = Array.isArray(body.authors)
            ? body.authors.map((a: unknown) => String(a).trim()).filter(Boolean)
            : String(body.authors || '')
                  .split(',')
                  .map((a) => a.trim())
                  .filter(Boolean);

        if (!title || authorsInput.length === 0) {
            return NextResponse.json(
                { error: 'Título e autor principal são obrigatórios.' },
                { status: 400 }
            );
        }

        if (action === 'check_duplicates' || !body.confirmNotDuplicate) {
            const duplicates = await findPotentialManualDuplicates(title, authorsInput[0], 6);
            if (duplicates.length > 0 && action === 'check_duplicates') {
                return NextResponse.json({
                    status: 'duplicates_found',
                    suggestions: duplicates,
                });
            }
            if (duplicates.length > 0 && !body.confirmNotDuplicate) {
                return NextResponse.json({
                    status: 'duplicates_found',
                    suggestions: duplicates,
                });
            }
        }

        if (action === 'check_duplicates') {
            return NextResponse.json({
                status: 'no_duplicates',
                suggestions: [],
            });
        }

        // ---------------------------------------------------------------------
        // ETAPA 3: Último recurso — criar (ou reaproveitar pending idêntico) como `pending`
        // ---------------------------------------------------------------------
        const { isbn13 } = normalizeIsbn(body.isbn);
        const normTitle = normalizeCatalogText(title, {
            stripSubtitle: true,
            stripLeadingArticle: true,
        });
        const normAuthor = normalizeCatalogText(authorsInput[0]);

        // Evita criar novo `pending` se já existe exatamente um `pending` idêntico no título+autor+idioma
        const { data: exactPending } = await service
            .from('editions')
            .select('*, work:works!editions_work_id_fkey(*)')
            .eq('normalized_title', normTitle)
            .eq('normalized_primary_author', normAuthor)
            .eq('confidence', 'pending')
            .limit(1)
            .maybeSingle();

        if (exactPending) {
            const nextCount =
                exactPending.created_by !== user.id
                    ? (exactPending.manual_confirmations_count || 1) + 1
                    : exactPending.manual_confirmations_count || 1;
            const nextConfidence = nextCount >= 3 ? 'medium' : 'pending';

            const { data: updated } = await service
                .from('editions')
                .update({
                    manual_confirmations_count: nextCount,
                    confidence: nextConfidence,
                    updated_at: new Date().toISOString(),
                })
                .eq('id', exactPending.id)
                .select('*, work:works!editions_work_id_fkey(*)')
                .single();

            if (nextConfidence === 'medium') {
                await service
                    .from('works')
                    .update({ confidence: 'medium', updated_at: new Date().toISOString() })
                    .eq('id', exactPending.work_id)
                    .eq('confidence', 'pending');
            }

            return NextResponse.json({
                status: 'reused_pending',
                book: mapEditionRowToBook(updated || exactPending),
                edition: updated || exactPending,
            });
        }

        const pageCountParsed = body.page_count ? parseInt(String(body.page_count), 10) : null;
        const result = await upsertCatalogCandidate({
            source: 'user_manual',
            isbnRaw: isbn13 || body.isbn || null,
            title,
            subtitle: body.subtitle ? String(body.subtitle).trim() : null,
            authors: authorsInput,
            publisher: body.publisher ? String(body.publisher).trim() : null,
            publishedDate: body.published_date ? String(body.published_date).trim() : null,
            pageCount: pageCountParsed && Number.isFinite(pageCountParsed) && pageCountParsed > 0 ? pageCountParsed : null,
            pageCountIsEditionSpecific: Boolean(pageCountParsed && pageCountParsed > 0),
            language: body.language || 'pt',
            coverUrl: body.cover_url ? String(body.cover_url).trim() : null,
            coverThumbnail: body.cover_url ? String(body.cover_url).trim() : null,
            coverResolutionScore: body.cover_url ? 300 : 0,
            description: body.description ? String(body.description).trim() : null,
            categories: Array.isArray(body.categories) ? body.categories : [],
            actorUserId: user.id,
        });

        after(async () => {
            try {
                await enrichEditionById(result.editionId);
            } catch (err) {
                console.warn('Manual entry enrichment attempt failed:', err);
            }
        });

        return NextResponse.json({
            status: 'created_pending',
            confidence: result.confidence,
            book: mapEditionRowToBook({ ...result.edition, work: result.work }),
            edition: result.edition,
        });
    } catch (error) {
        console.error('POST /api/catalog/manual error:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Erro no cadastro manual' },
            { status: 500 }
        );
    }
}
