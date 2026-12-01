import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { processEnrichmentQueue } from '@/lib/catalog/enrichment';

/**
 * POST /api/catalog/enrich
 * Executa um lote da fila de enriquecimento em background (admin ou cron secret).
 */
export async function POST(request: Request) {
    const authHeader = request.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;

    let authorized = Boolean(cronSecret && authHeader === `Bearer ${cronSecret}`);

    if (!authorized) {
        const supabase = await createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
            const { data: profile } = await supabase
                .from('profiles')
                .select('role, level')
                .eq('id', user.id)
                .single();
            authorized = profile?.role === 'admin' || (profile?.level ?? 0) >= 10;
        }
    }

    if (!authorized) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const batchSize = Math.min(Math.max(parseInt(searchParams.get('limit') || '10', 10), 1), 25);

    const summary = await processEnrichmentQueue(batchSize);
    return NextResponse.json({ success: true, ...summary });
}
