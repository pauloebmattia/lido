import { createHash } from 'node:crypto';
import { createServiceClient } from '@/lib/supabase/service';
import {
    extractBestIsbn,
    normalizeCatalogText,
    parsePublishedDate,
    trigramSimilarity,
} from './normalization';
import { normalizeCatalogCategories } from './categories';
import { upgradeCoverUrl } from './cover';
import type {
    CatalogCandidateInput,
    CatalogConfidence,
    CatalogSource,
    EditionRecord,
    FieldProvenanceEntry,
    UpsertCatalogResult,
    WorkRecord,
} from './types';

const TRUSTED_EXTERNAL_SOURCES = new Set<CatalogSource>([
    'google_books',
    'open_library',
    'hardcover',
    'wikidata',
]);

function computeConfidence(
    verifiedBy: CatalogSource[],
    options: {
        existingConfidence?: CatalogConfidence;
        isIndie?: boolean;
        manualConfirmations?: number;
        approvedIndie?: boolean;
    } = {}
): CatalogConfidence {
    const trustedCount = verifiedBy.filter((s) => TRUSTED_EXTERNAL_SOURCES.has(s)).length;

    let computed: CatalogConfidence = 'pending';
    if (trustedCount >= 2) {
        computed = 'high';
    } else if (trustedCount === 1) {
        computed = 'medium';
    } else if (options.approvedIndie || (options.manualConfirmations ?? 0) >= 3) {
        computed = 'medium';
    } else if (options.isIndie) {
        computed = 'pending';
    }

    // Nunca faz downgrade de confiança já validada
    const rank: Record<CatalogConfidence, number> = {
        pending: 0,
        low: 1,
        medium: 2,
        high: 3,
    };

    if (
        options.existingConfidence &&
        rank[options.existingConfidence] > rank[computed]
    ) {
        return options.existingConfidence;
    }

    return computed;
}

function mergeSources(existing: CatalogSource[], incoming: CatalogSource): CatalogSource[] {
    const set = new Set<CatalogSource>(existing || []);
    set.add(incoming);
    return Array.from(set);
}

function isTrusted(source: CatalogSource): boolean {
    return TRUSTED_EXTERNAL_SOURCES.has(source);
}

async function saveRawSourcePayload(
    supabase: ReturnType<typeof createServiceClient>,
    source: CatalogSource,
    externalId: string,
    rawPayload: Record<string, unknown>
): Promise<void> {
    try {
        const serialized = JSON.stringify(rawPayload);
        const payloadHash = createHash('sha256').update(serialized).digest('hex');
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

        await supabase.from('source_payloads').upsert(
            {
                source,
                external_id: externalId,
                raw_payload: rawPayload,
                payload_hash: payloadHash,
                fetched_at: new Date().toISOString(),
                expires_at: expiresAt,
            },
            { onConflict: 'source,external_id' }
        );
    } catch (err) {
        console.warn('source_payloads cache warning:', err);
    }
}

async function resolveAliasId(
    supabase: ReturnType<typeof createServiceClient>,
    entityType: 'work' | 'edition',
    id: string
): Promise<string> {
    const { data } = await supabase.rpc('resolve_catalog_alias', {
        p_entity_type: entityType,
        p_id: id,
    });
    return (data as string) || id;
}

/**
 * Mescla metadados de Edição campo a campo preservando provenance e qualidade:
 * - Título/Autor por maioria de fontes confiáveis (manual não sobrescreve confiável)
 * - Capa pela maior resolução real
 * - Nº de páginas dando prioridade à edição com ISBN confirmado e dado específico de edição
 */
function buildEditionMergeUpdate(
    existing: EditionRecord,
    candidate: CatalogCandidateInput,
    isbn13: string | null,
    isbn10: string | null
): Record<string, unknown> {
    const verifiedBy = mergeSources(existing.verified_by || [], candidate.source);
    const provenance: Record<string, FieldProvenanceEntry> = {
        ...(existing.field_provenance || {}),
    };
    const now = new Date().toISOString();
    const incomingTrusted = isTrusted(candidate.source);
    const existingHasTrusted = (existing.verified_by || []).some(isTrusted);

    // 1. Título e Autores (votação majoritária; manual não sobrescreve confiável)
    let nextTitle = existing.title;
    let nextSubtitle = existing.subtitle;
    const titleVotes = new Set<CatalogSource>(provenance.title?.votes || existing.verified_by || []);
    if (candidate.title && candidate.title.trim()) {
        titleVotes.add(candidate.source);
        const canOverrideTitle =
            !existing.title ||
            (!existingHasTrusted && incomingTrusted);

        if (canOverrideTitle) {
            nextTitle = candidate.title.trim();
            provenance.title = {
                source: candidate.source,
                votes: Array.from(titleVotes),
                updated_at: now,
            };
        } else {
            provenance.title = {
                ...(provenance.title || { source: existing.verified_by[0] || candidate.source }),
                votes: Array.from(titleVotes),
                updated_at: now,
            };
        }
    }

    if (!nextSubtitle && candidate.subtitle) {
        nextSubtitle = candidate.subtitle;
    }

    let nextAuthors = existing.authors || [];
    const cleanedIncomingAuthors = (candidate.authors || []).map((a) => a.trim()).filter(Boolean);
    if (cleanedIncomingAuthors.length > 0) {
        const shouldReplaceAuthors =
            nextAuthors.length === 0 ||
            (!existingHasTrusted && incomingTrusted) ||
            (incomingTrusted && cleanedIncomingAuthors.length > nextAuthors.length);

        if (shouldReplaceAuthors) {
            nextAuthors = cleanedIncomingAuthors;
            provenance.authors = {
                source: candidate.source,
                votes: Array.from(new Set([...(provenance.authors?.votes || []), candidate.source])),
                updated_at: now,
            };
        }
    }

    // 2. Capa pela maior resolução
    let nextCoverUrl = existing.cover_url;
    let nextCoverThumb = existing.cover_thumbnail;
    let nextCoverScore = existing.cover_resolution_score || 0;
    const incomingScore = candidate.coverResolutionScore ?? (candidate.coverUrl ? 400 : 0);

    const normalizedCoverUrl = upgradeCoverUrl(candidate.coverUrl);
    const normalizedCoverThumb = upgradeCoverUrl(candidate.coverThumbnail || candidate.coverUrl);

    if (
        normalizedCoverUrl &&
        (!nextCoverUrl || incomingScore > nextCoverScore)
    ) {
        nextCoverUrl = normalizedCoverUrl;
        nextCoverThumb = normalizedCoverThumb;
        nextCoverScore = incomingScore;
        provenance.cover_url = {
            source: candidate.source,
            resolution_score: incomingScore,
            updated_at: now,
        };
    } else if (nextCoverUrl) {
        nextCoverUrl = upgradeCoverUrl(nextCoverUrl);
        nextCoverThumb = upgradeCoverUrl(nextCoverThumb);
    }

    // 3. Páginas com preferência por edição específica + ISBN confirmado
    let nextPageCount = existing.page_count;
    const incomingIsbnConfirmed = Boolean(isbn13 && (existing.isbn_13 === isbn13 || !existing.isbn_13));
    const incomingEditionSpecific = Boolean(candidate.pageCountIsEditionSpecific);

    if (candidate.pageCount && candidate.pageCount > 0) {
        const prevProv = provenance.page_count;
        const prevSpecific = Boolean(prevProv?.edition_specific);
        const prevIsbnConfirmed = Boolean(prevProv?.isbn_confirmed);

        const shouldUpdatePages =
            !nextPageCount ||
            (!existingHasTrusted && incomingTrusted) ||
            (incomingEditionSpecific && !prevSpecific) ||
            (incomingIsbnConfirmed && incomingEditionSpecific && !prevIsbnConfirmed);

        if (shouldUpdatePages) {
            nextPageCount = candidate.pageCount;
            provenance.page_count = {
                source: candidate.source,
                isbn_confirmed: incomingIsbnConfirmed,
                edition_specific: incomingEditionSpecific,
                updated_at: now,
            };
        }
    }

    // 4. Metadados complementares (preenche lacunas sem perder dado melhor)
    const { isoDate, year } = parsePublishedDate(candidate.publishedDate);
    const nextPublisher = existing.publisher || candidate.publisher || null;
    const nextPublishedDate = existing.published_date || isoDate;
    const nextPublishedYear = existing.published_year || year;

    const existingDescLen = existing.description?.trim().length || 0;
    const incomingDescLen = candidate.description?.trim().length || 0;
    const nextDescription =
        incomingDescLen > existingDescLen + 40 && (incomingTrusted || existingDescLen === 0)
            ? candidate.description!.trim()
            : existing.description;

    const normalizedIncomingCategories = normalizeCatalogCategories(
        candidate.categories || [],
        candidate.title
    );
    const mergedCategories = normalizeCatalogCategories(
        [...(existing.categories || []), ...normalizedIncomingCategories],
        existing.title || candidate.title
    );

    const nextIsbn13 = existing.isbn_13 || isbn13;
    const nextIsbn10 = existing.isbn_10 || isbn10;
    const nextManualConfirmations =
        candidate.source === 'user_manual'
            ? (existing.manual_confirmations_count || 0) + 1
            : existing.manual_confirmations_count || 0;

    const confidence = computeConfidence(verifiedBy, {
        existingConfidence: existing.confidence,
        isIndie: existing.is_indie || candidate.isIndie,
        manualConfirmations: nextManualConfirmations,
    });

    return {
        isbn_13: nextIsbn13,
        isbn_10: nextIsbn10,
        title: nextTitle,
        subtitle: nextSubtitle,
        authors: nextAuthors,
        primary_author: nextAuthors[0] || existing.primary_author || '',
        publisher: nextPublisher,
        published_date: nextPublishedDate,
        published_year: nextPublishedYear,
        page_count: nextPageCount,
        cover_url: nextCoverUrl,
        cover_thumbnail: nextCoverThumb,
        cover_resolution_score: nextCoverScore,
        description: nextDescription,
        categories: mergedCategories,
        verified_by: verifiedBy,
        source_count: verifiedBy.filter(isTrusted).length,
        manual_confirmations_count: nextManualConfirmations,
        confidence,
        field_provenance: provenance,
        updated_at: now,
    };
}

function buildWorkMergeUpdate(
    existing: WorkRecord,
    candidate: CatalogCandidateInput
): Record<string, unknown> {
    const verifiedBy = mergeSources(existing.verified_by || [], candidate.source);
    const incomingTrusted = isTrusted(candidate.source);
    const existingHasTrusted = (existing.verified_by || []).some(isTrusted);
    const now = new Date().toISOString();

    const cleanedAuthors = (candidate.authors || []).map((a) => a.trim()).filter(Boolean);
    const nextAuthors =
        existing.authors.length === 0 || (!existingHasTrusted && incomingTrusted)
            ? cleanedAuthors.length > 0
                ? cleanedAuthors
                : existing.authors
            : existing.authors;

    const existingDescLen = existing.description?.trim().length || 0;
    const incomingDescLen = candidate.description?.trim().length || 0;
    const nextDescription =
        incomingDescLen > existingDescLen + 40 && (incomingTrusted || existingDescLen === 0)
            ? candidate.description!.trim()
            : existing.description;

    const { year } = parsePublishedDate(candidate.publishedDate);
    const nextYear =
        year && (!existing.first_publish_year || year < existing.first_publish_year)
            ? year
            : existing.first_publish_year;

    const normalizedWorkCategories = normalizeCatalogCategories(
        candidate.categories || [],
        candidate.title
    );
    const mergedCategories = normalizeCatalogCategories(
        [...(existing.categories || []), ...normalizedWorkCategories],
        existing.canonical_title || candidate.title
    );

    const confidence = computeConfidence(verifiedBy, {
        existingConfidence: existing.confidence,
        isIndie: candidate.isIndie,
    });

    return {
        authors: nextAuthors,
        primary_author: nextAuthors[0] || existing.primary_author || '',
        description: nextDescription,
        categories: mergedCategories,
        first_publish_year: nextYear,
        verified_by: verifiedBy,
        source_count: verifiedBy.filter(isTrusted).length,
        confidence,
        updated_at: now,
    };
}

/**
 * Pipeline canônica de upsert com hierarquia de deduplicação:
 * 1) external_ids (source, external_id) + resolução de aliases
 * 2) isbn_13 normalizado (convertendo ISBN-10 -> ISBN-13)
 * 3) Chave fuzzy pg_trgm em Works + compatibilidade de Edição dentro da Work
 * 4) Criação controlada (nunca criando Work/Edition duplicada)
 * 5) Merge campo a campo + cálculo de confidence + fila de enriquecimento
 */
export async function upsertCatalogCandidate(
    candidate: CatalogCandidateInput
): Promise<UpsertCatalogResult> {
    const supabase = createServiceClient();
    const { isbn13, isbn10 } = extractBestIsbn(candidate.isbnRaw);
    const cleanAuthors = (candidate.authors || []).map((a) => a.trim()).filter(Boolean);
    const primaryAuthor = cleanAuthors[0] || '';
    const lang = (candidate.language || 'pt').toLowerCase().slice(0, 5) || 'pt';

    // 0. Salvar payload bruto em cache para eventual reprocessamento
    if (candidate.rawPayload && (candidate.externalEditionId || candidate.externalWorkId)) {
        const cacheKey = candidate.externalEditionId || candidate.externalWorkId!;
        await saveRawSourcePayload(supabase, candidate.source, cacheKey, candidate.rawPayload);
    }

    let edition: EditionRecord | null = null;
    let work: WorkRecord | null = null;
    let matchedBy: UpsertCatalogResult['matchedBy'] = 'created_new';

    // -------------------------------------------------------------------------
    // PASSO 1: Buscar por external_ids (source, externalEditionId / externalWorkId)
    // -------------------------------------------------------------------------
    if (candidate.externalEditionId) {
        const { data: extRow } = await supabase
            .from('external_ids')
            .select('edition_id, work_id')
            .eq('source', candidate.source)
            .eq('external_id', candidate.externalEditionId)
            .maybeSingle();

        if (extRow?.edition_id) {
            const canonicalEdId = await resolveAliasId(supabase, 'edition', extRow.edition_id);
            const { data: ed } = await supabase
                .from('editions')
                .select('*')
                .eq('id', canonicalEdId)
                .maybeSingle();
            if (ed) {
                edition = ed as EditionRecord;
                matchedBy = canonicalEdId !== extRow.edition_id ? 'alias_resolved' : 'external_id';
            }
        }
    }

    if (!work && candidate.externalWorkId) {
        const { data: extWorkRow } = await supabase
            .from('external_ids')
            .select('work_id')
            .eq('source', candidate.source)
            .eq('external_id', candidate.externalWorkId)
            .maybeSingle();

        if (extWorkRow?.work_id) {
            const canonicalWorkId = await resolveAliasId(supabase, 'work', extWorkRow.work_id);
            const { data: w } = await supabase
                .from('works')
                .select('*')
                .eq('id', canonicalWorkId)
                .maybeSingle();
            if (w) work = w as WorkRecord;
        }
    }

    // -------------------------------------------------------------------------
    // PASSO 2: Buscar por ISBN-13 normalizado (chave primária de identidade da edição)
    // -------------------------------------------------------------------------
    if (!edition && isbn13) {
        const { data: edByIsbn } = await supabase
            .from('editions')
            .select('*')
            .eq('isbn_13', isbn13)
            .maybeSingle();

        if (edByIsbn) {
            edition = edByIsbn as EditionRecord;
            matchedBy = 'isbn_13';
        }
    }

    if (edition && !work) {
        const canonicalWorkId = await resolveAliasId(supabase, 'work', edition.work_id);
        const { data: w } = await supabase
            .from('works')
            .select('*')
            .eq('id', canonicalWorkId)
            .maybeSingle();
        if (w) work = w as WorkRecord;
    }

    // -------------------------------------------------------------------------
    // PASSO 3: Match fuzzy de Work via pg_trgm (livros sem ISBN ou nova edição)
    // -------------------------------------------------------------------------
    if (!work && !candidate.isIndie) {
        const { data: fuzzyMatches } = await supabase.rpc('find_fuzzy_work_match', {
            p_title: candidate.title,
            p_primary_author: primaryAuthor,
        });

        const bestFuzzy = (fuzzyMatches as Array<{
            work_id: string;
            title_sim: number;
            author_sim: number;
            combined_score: number;
        }> | null)?.[0];

        if (bestFuzzy && bestFuzzy.combined_score >= 0.76) {
            const canonicalWorkId = await resolveAliasId(supabase, 'work', bestFuzzy.work_id);
            const { data: w } = await supabase
                .from('works')
                .select('*')
                .eq('id', canonicalWorkId)
                .maybeSingle();
            if (w) work = w as WorkRecord;
        }
    }

    // Se encontramos a Work mas não a Edição, verificamos se já há uma Edição compatível nela
    if (!edition && work) {
        const { data: siblingEditions } = await supabase
            .from('editions')
            .select('*')
            .eq('work_id', work.id);

        if (siblingEditions && siblingEditions.length > 0) {
            const normCandidatePub = normalizeCatalogText(candidate.publisher);
            const compatible = (siblingEditions as EditionRecord[]).find((sib) => {
                // Dois ISBNs-13 distintos nunca são a mesma edição
                if (isbn13 && sib.isbn_13 && isbn13 !== sib.isbn_13) return false;
                if (sib.is_indie !== Boolean(candidate.isIndie)) return false;

                // Se um tem ISBN-13 e o outro não, ainda verificamos idioma/editora/páginas
                const sameLang = sib.language === lang;
                const normSibPub = normalizeCatalogText(sib.publisher);
                const compatiblePublisher =
                    !normCandidatePub ||
                    !normSibPub ||
                    trigramSimilarity(normCandidatePub, normSibPub) >= 0.72;
                const compatiblePages =
                    !candidate.pageCount ||
                    !sib.page_count ||
                    Math.abs(candidate.pageCount - sib.page_count) <= 8;

                // Se candidato veio manualmente e já existe edição idêntica criada por usuário, ou mesma edição sem ISBN
                const compatibleNoIsbn =
                    !isbn13 || !sib.isbn_13
                        ? trigramSimilarity(
                              normalizeCatalogText(sib.title, { stripSubtitle: true, stripLeadingArticle: true }),
                              normalizeCatalogText(candidate.title, { stripSubtitle: true, stripLeadingArticle: true })
                          ) >= 0.85
                        : true;

                return sameLang && compatiblePublisher && compatiblePages && compatibleNoIsbn;
            });

            if (compatible) {
                edition = compatible;
                matchedBy = 'fuzzy_work_same_edition';
            } else {
                matchedBy = 'fuzzy_work_new_edition';
            }
        }
    }

    // -------------------------------------------------------------------------
    // PASSO 4: Criar ou Mesclar Work
    // -------------------------------------------------------------------------
    const initialSources: CatalogSource[] = [candidate.source];
    const initialConfidence = computeConfidence(initialSources, {
        isIndie: candidate.isIndie,
    });
    const { isoDate, year } = parsePublishedDate(candidate.publishedDate);

    if (!work) {
        const { data: newWork, error: workErr } = await supabase
            .from('works')
            .insert({
                canonical_title: candidate.title.trim(),
                authors: cleanAuthors,
                primary_author: primaryAuthor,
                description: candidate.description || null,
                categories: normalizeCatalogCategories(candidate.categories || [], candidate.title),
                original_language: lang,
                first_publish_year: year,
                confidence: initialConfidence,
                verified_by: initialSources,
                source_count: isTrusted(candidate.source) ? 1 : 0,
                created_by: candidate.actorUserId || null,
            })
            .select('*')
            .single();

        if (workErr || !newWork) {
            throw new Error(`Falha ao criar Work canônica: ${workErr?.message || 'desconhecido'}`);
        }
        work = newWork as WorkRecord;
    } else {
        const workUpdate = buildWorkMergeUpdate(work, candidate);
        const { data: updatedWork, error: updWorkErr } = await supabase
            .from('works')
            .update(workUpdate)
            .eq('id', work.id)
            .select('*')
            .single();

        if (!updWorkErr && updatedWork) {
            work = updatedWork as WorkRecord;
        }
    }

    // -------------------------------------------------------------------------
    // PASSO 5: Criar ou Mesclar Edition (tratando corrida de ISBN-13 único)
    // -------------------------------------------------------------------------
    if (!edition) {
        const coverScore = candidate.coverResolutionScore ?? (candidate.coverUrl ? 400 : 0);
        const insertPayload = {
            work_id: work.id,
            isbn_13: isbn13,
            isbn_10: isbn10,
            title: candidate.title.trim(),
            subtitle: candidate.subtitle || null,
            authors: cleanAuthors,
            primary_author: primaryAuthor,
            publisher: candidate.publisher || null,
            published_date: isoDate,
            published_year: year,
            page_count: candidate.pageCount && candidate.pageCount > 0 ? candidate.pageCount : null,
            language: lang,
            format: candidate.format || null,
            cover_url: upgradeCoverUrl(candidate.coverUrl || candidate.coverThumbnail),
            cover_thumbnail: upgradeCoverUrl(candidate.coverThumbnail || candidate.coverUrl),
            cover_resolution_score: coverScore,
            categories: normalizeCatalogCategories(candidate.categories || [], candidate.title),
            description: candidate.description || null,
            confidence: initialConfidence,
            verified_by: initialSources,
            source_count: isTrusted(candidate.source) ? 1 : 0,
            manual_confirmations_count: candidate.source === 'user_manual' ? 1 : 0,
            field_provenance: {
                ...(candidate.title ? { title: { source: candidate.source, votes: [candidate.source] } } : {}),
                ...(candidate.pageCount
                    ? {
                          page_count: {
                              source: candidate.source,
                              isbn_confirmed: Boolean(isbn13),
                              edition_specific: Boolean(candidate.pageCountIsEditionSpecific),
                          },
                      }
                    : {}),
                ...(candidate.coverUrl
                    ? { cover_url: { source: candidate.source, resolution_score: coverScore } }
                    : {}),
            },
            is_indie: Boolean(candidate.isIndie),
            created_by: candidate.actorUserId || null,
        };

        const { data: insertedEdition, error: edErr } = await supabase
            .from('editions')
            .insert(insertPayload)
            .select('*')
            .single();

        if (edErr) {
            // Tratamento de corrida se outro request inseriu mesmo isbn_13 em paralelo
            if (edErr.code === '23505' && isbn13) {
                const { data: raced } = await supabase
                    .from('editions')
                    .select('*')
                    .eq('isbn_13', isbn13)
                    .single();
                if (raced) {
                    const racedEd = raced as EditionRecord;
                    const mergeUpdate = buildEditionMergeUpdate(racedEd, candidate, isbn13, isbn10);
                    const { data: merged } = await supabase
                        .from('editions')
                        .update(mergeUpdate)
                        .eq('id', racedEd.id)
                        .select('*')
                        .single();
                    edition = (merged as EditionRecord) || racedEd;
                    matchedBy = 'isbn_13';
                }
            }
            if (!edition) {
                throw new Error(`Falha ao criar Edition canônica: ${edErr.message}`);
            }
        } else {
            edition = insertedEdition as EditionRecord;
        }

        if (!work.default_edition_id) {
            await supabase
                .from('works')
                .update({ default_edition_id: edition.id })
                .eq('id', work.id);
            work.default_edition_id = edition.id;
        }
    } else {
        const mergeUpdate = buildEditionMergeUpdate(edition, candidate, isbn13, isbn10);
        const { data: updatedEdition, error: updEdErr } = await supabase
            .from('editions')
            .update(mergeUpdate)
            .eq('id', edition.id)
            .select('*')
            .single();

        if (!updEdErr && updatedEdition) {
            edition = updatedEdition as EditionRecord;
        }
    }

    // -------------------------------------------------------------------------
    // PASSO 6: Gravar external_ids com constraint única (source, external_id)
    // -------------------------------------------------------------------------
    if (candidate.externalEditionId) {
        await supabase.from('external_ids').upsert(
            {
                source: candidate.source,
                external_id: candidate.externalEditionId,
                entity_type: 'edition',
                edition_id: edition.id,
                work_id: work.id,
                isbn_13_reported: isbn13,
                last_synced_at: new Date().toISOString(),
            },
            { onConflict: 'source,external_id' }
        );
    }

    if (candidate.externalWorkId) {
        await supabase.from('external_ids').upsert(
            {
                source: candidate.source,
                external_id: candidate.externalWorkId,
                entity_type: 'work',
                work_id: work.id,
                isbn_13_reported: isbn13,
                last_synced_at: new Date().toISOString(),
            },
            { onConflict: 'source,external_id' }
        );
    }

    // -------------------------------------------------------------------------
    // PASSO 7: Fila de enriquecimento em background se ainda houver < 2 fontes
    // -------------------------------------------------------------------------
    const trustedSources = (edition.verified_by || []).filter(isTrusted);
    if (trustedSources.length < 2 && candidate.source !== 'indie_upload' && !edition.is_indie) {
        const missingSources = (['google_books', 'open_library', 'hardcover', 'wikidata'] as CatalogSource[]).filter(
            (s) => !trustedSources.includes(s)
        );
        try {
            await supabase.from('enrichment_queue').upsert(
                {
                    edition_id: edition.id,
                    work_id: work.id,
                    isbn_13: edition.isbn_13,
                    target_sources: missingSources,
                    status: 'pending',
                    next_retry_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                },
                { onConflict: 'edition_id' }
            );
        } catch (queueErr) {
            console.warn('enrichment_queue warning:', queueErr);
        }
    } else if (trustedSources.length >= 2) {
        // Se já atingiu confiança alta, finaliza qualquer pendência na fila
        await supabase
            .from('enrichment_queue')
            .update({ status: 'done', updated_at: new Date().toISOString() })
            .eq('edition_id', edition.id);
    }

    return {
        editionId: edition.id,
        workId: work.id,
        confidence: edition.confidence,
        verifiedBy: edition.verified_by || [],
        matchedBy,
        edition,
        work,
    };
}
