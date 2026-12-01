import { createServiceClient } from '@/lib/supabase/service';
import { getBookByISBN, searchGoogleBooksCandidates, toGoogleBookCandidate } from '@/lib/google-books';
import { getOpenLibraryEditionByIsbn, searchOpenLibraryCandidates } from '@/lib/openlibrary';
import { lookupHardcoverByIsbn } from '@/lib/hardcover';
import { lookupWikidataByIsbn } from '@/lib/wikidata';
import { normalizeCatalogText, trigramSimilarity } from './normalization';
import { upsertCatalogCandidate } from './upsert';
import type { CatalogCandidateInput, CatalogSource, EditionRecord } from './types';

interface EnrichmentQueueRow {
    id: string;
    edition_id: string;
    work_id: string;
    isbn_13: string | null;
    target_sources: CatalogSource[];
    attempts: number;
}

const SLEEP = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isStrictFuzzyConfirm(edition: EditionRecord, candidate: CatalogCandidateInput): boolean {
    const edTitle = normalizeCatalogText(edition.title, {
        stripSubtitle: true,
        stripLeadingArticle: true,
    });
    const candTitle = normalizeCatalogText(candidate.title, {
        stripSubtitle: true,
        stripLeadingArticle: true,
    });
    if (!edTitle || !candTitle) return false;

    const titleSim = trigramSimilarity(edTitle, candTitle);
    if (titleSim < 0.88) return false;

    const edAuthor = normalizeCatalogText(edition.primary_author);
    const candAuthor = normalizeCatalogText(candidate.authors[0]);
    if (!edAuthor || !candAuthor) return false;

    const authorSim = trigramSimilarity(edAuthor, candAuthor);
    return authorSim >= 0.8;
}

export async function enrichEditionById(editionId: string): Promise<{
    enriched: boolean;
    sourcesAdded: CatalogSource[];
    confidence: string;
}> {
    const supabase = createServiceClient();
    const { data: edRow } = await supabase
        .from('editions')
        .select('*')
        .eq('id', editionId)
        .single();

    if (!edRow) {
        return { enriched: false, sourcesAdded: [], confidence: 'pending' };
    }

    const edition = edRow as EditionRecord;
    const existingSources = new Set<CatalogSource>(edition.verified_by || []);
    const sourcesAdded: CatalogSource[] = [];
    const matchesToUpsert: CatalogCandidateInput[] = [];

    if (edition.isbn_13) {
        // 1. Confirmação forte por ISBN-13 nas demais fontes
        const tasks: Array<Promise<CatalogCandidateInput | null>> = [];

        if (!existingSources.has('open_library')) {
            tasks.push(getOpenLibraryEditionByIsbn(edition.isbn_13));
        }
        if (!existingSources.has('google_books')) {
            tasks.push(getBookByISBN(edition.isbn_13).then((v) => (v ? toGoogleBookCandidate(v) : null)));
        }
        if (!existingSources.has('hardcover')) {
            tasks.push(lookupHardcoverByIsbn(edition.isbn_13));
        }
        if (!existingSources.has('wikidata')) {
            tasks.push(lookupWikidataByIsbn(edition.isbn_13));
        }

        const results = await Promise.allSettled(tasks);
        for (const res of results) {
            if (res.status === 'fulfilled' && res.value) {
                matchesToUpsert.push(res.value);
            }
        }
    } else if (edition.title && edition.primary_author) {
        // 2. Fallback restrito para registros sem ISBN (limiar rigoroso >= 0.88 título + >= 0.80 autor)
        const query = `${edition.title} ${edition.primary_author}`.trim();

        if (!existingSources.has('google_books')) {
            const gbResults = await searchGoogleBooksCandidates(query, 3).catch(() => []);
            const strictMatch = gbResults.find((c) => isStrictFuzzyConfirm(edition, c));
            if (strictMatch) matchesToUpsert.push(strictMatch);
        }

        if (!existingSources.has('open_library')) {
            const olResults = await searchOpenLibraryCandidates(query, 3).catch(() => []);
            const strictMatch = olResults.find((c) => isStrictFuzzyConfirm(edition, c));
            if (strictMatch) matchesToUpsert.push(strictMatch);
        }
    }

    let finalConfidence = edition.confidence;
    for (const match of matchesToUpsert) {
        const upserted = await upsertCatalogCandidate(match);
        sourcesAdded.push(match.source);
        finalConfidence = upserted.confidence;
    }

    return {
        enriched: sourcesAdded.length > 0,
        sourcesAdded,
        confidence: finalConfidence,
    };
}

/**
 * Processa um lote da `enrichment_queue` respeitando rate limits (Open Library <= 3 req/s).
 */
export async function processEnrichmentQueue(batchSize = 5): Promise<{
    processed: number;
    promoted: number;
    errors: string[];
}> {
    const supabase = createServiceClient();
    const nowIso = new Date().toISOString();

    const { data: queueItems, error } = await supabase
        .from('enrichment_queue')
        .select('*')
        .in('status', ['pending', 'failed'])
        .lte('next_retry_at', nowIso)
        .lt('attempts', 5)
        .order('created_at', { ascending: true })
        .limit(batchSize);

    if (error || !queueItems || queueItems.length === 0) {
        return { processed: 0, promoted: 0, errors: error ? [error.message] : [] };
    }

    let processed = 0;
    let promoted = 0;
    const errors: string[] = [];

    for (const row of queueItems as EnrichmentQueueRow[]) {
        await supabase
            .from('enrichment_queue')
            .update({ status: 'processing', updated_at: new Date().toISOString() })
            .eq('id', row.id);

        try {
            const result = await enrichEditionById(row.edition_id);
            processed++;
            if (result.confidence === 'high' || (result.enriched && result.confidence === 'medium')) {
                promoted++;
            }

            const stillNeedsEnrichment = result.confidence !== 'high' && row.attempts + 1 < 5;
            await supabase
                .from('enrichment_queue')
                .update({
                    status: stillNeedsEnrichment ? 'pending' : 'done',
                    attempts: row.attempts + 1,
                    next_retry_at: stillNeedsEnrichment
                        ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
                        : new Date().toISOString(),
                    last_error: null,
                    updated_at: new Date().toISOString(),
                })
                .eq('id', row.id);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : 'Erro desconhecido';
            errors.push(`${row.edition_id}: ${msg}`);

            const backoffMinutes = Math.pow(2, row.attempts + 1) * 15;
            await supabase
                .from('enrichment_queue')
                .update({
                    status: 'failed',
                    attempts: row.attempts + 1,
                    next_retry_at: new Date(Date.now() + backoffMinutes * 60 * 1000).toISOString(),
                    last_error: msg,
                    updated_at: new Date().toISOString(),
                })
                .eq('id', row.id);
        }

        // Respeita limite da Open Library (3 req/s com User-Agent) e Wikidata
        await SLEEP(400);
    }

    return { processed, promoted, errors };
}
