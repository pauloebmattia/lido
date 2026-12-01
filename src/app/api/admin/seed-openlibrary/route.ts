import { NextResponse } from 'next/server';
import { searchOpenLibraryCandidates } from '@/lib/openlibrary';
import { upsertCatalogCandidate } from '@/lib/catalog/upsert';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const OPEN_LIBRARY_API = 'https://openlibrary.org/search.json';
const OPEN_LIBRARY_COVERS = 'https://covers.openlibrary.org/b';

// Portuguese/Brazilian focused search queries for Open Library
const PORTUGUESE_QUERIES = [
    // Brazilian Authors
    'Machado de Assis',
    'Clarice Lispector',
    'Jorge Amado',
    'Érico Veríssimo',
    'Graciliano Ramos',
    'Rachel de Queiroz',
    'José Saramago',
    'Fernando Pessoa',
    'Lygia Fagundes Telles',
    'Rubem Fonseca',
    'Nélida Piñon',
    'João Ubaldo Ribeiro',
    'Luis Fernando Veríssimo',
    'Ziraldo',
    'Ana Maria Machado',
    'Monteiro Lobato',
    'Carlos Drummond de Andrade',
    'Cecília Meireles',
    'Vinicius de Moraes',
    'Mario Quintana',

    // Contemporary Brazilian
    'Conceição Evaristo',
    'Djamila Ribeiro',
    'Itamar Vieira Junior',
    'Carla Madeira',
    'Jeferson Tenório',
    'Natalia Borges Polesso',
    'Milton Hatoum',
    'Adriana Lisboa',
    'Michel Laub',
    'Daniel Galera',

    // Portuguese Language Searches
    'literatura brasileira',
    'romance brasileiro',
    'poesia brasileira',
    'contos brasileiros',
    'livros em português',
];

const normalizeDate = (dateStr: string | undefined): string | null => {
    if (!dateStr) return null;
    // Handle various date formats
    const year = dateStr.match(/\d{4}/)?.[0];
    if (year) return `${year}-01-01`;
    return null;
};

export async function GET(request: Request) {
    const { searchParams } = new URL(request.url);
    const startIndex = parseInt(searchParams.get('startIndex') || '0', 10);
    const batchSize = parseInt(searchParams.get('batchSize') || '5', 10);

    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!serviceRoleKey) {
        return NextResponse.json({ error: 'Service Role Key não configurada' }, { status: 401 });
    }

    const results: any[] = [];
    const errors: string[] = [];
    const skipped: string[] = [];

    const batch = PORTUGUESE_QUERIES.slice(startIndex, startIndex + batchSize);

    for (const query of batch) {
        try {
            const candidates = await searchOpenLibraryCandidates(`${query} language:por`, 8);

            if (candidates.length === 0) {
                skipped.push(`Nenhum resultado: ${query}`);
                continue;
            }

            for (const candidate of candidates.slice(0, 5)) {
                if (!candidate.coverUrl) {
                    skipped.push(`Sem capa: ${candidate.title}`);
                    continue;
                }

                try {
                    const upserted = await upsertCatalogCandidate(candidate);
                    results.push({ id: upserted.editionId, title: upserted.edition.title });
                } catch (e: any) {
                    errors.push(`Exception: ${e.message}`);
                }
            }

            // Respeita limite Open Library (User-Agent => <= 3 req/s)
            await new Promise(resolve => setTimeout(resolve, 450));

        } catch (e: any) {
            errors.push(`Fetch error (${query}): ${e.message}`);
        }
    }

    return NextResponse.json({
        success: results.length,
        skippedCount: skipped.length,
        totalQueries: PORTUGUESE_QUERIES.length,
        startIndex,
        endIndex: startIndex + batchSize,
        results,
        skipped: skipped.slice(0, 10),
        errors
    });
}
