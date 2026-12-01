import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { NextResponse } from 'next/server';
import { toGoogleBookCandidate } from '@/lib/google-books';
import { upsertCatalogCandidate } from '@/lib/catalog/upsert';

export async function GET(request: Request) {
    const { searchParams } = new URL(request.url);
    const query = searchParams.get('query') || '';
    const author = searchParams.get('author');
    const publisher = searchParams.get('publisher');
    const year = searchParams.get('year');
    const isbn = searchParams.get('isbn');
    const lang = searchParams.get('lang');
    const count = parseInt(searchParams.get('count') || '5');

    const supabase = await createClient();

    // Auth check
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    if (!query && !author && !publisher && !isbn) {
        // Fallback: Seed Badges
        const { data: badges } = await supabase.from('badges').select('id').limit(2);
        if (badges && badges.length > 0) {
            const inserts = badges.map(b => ({
                user_id: user.id,
                badge_id: b.id
            }));
            await supabase.from('user_badges').insert(inserts);
        }
        return NextResponse.json({ success: true, message: 'Badges seeded (no query provided)' });
    }

    // 1. Construct Advanced Google Books Query
    const parts = [];
    if (query) parts.push(query);
    if (author) parts.push(`inauthor:${author}`);
    if (publisher) parts.push(`inpublisher:${publisher}`);
    if (isbn) parts.push(`isbn:${isbn}`);

    const finalQuery = parts.join('+');

    const GOOGLE_API_KEY = process.env.NEXT_PUBLIC_GOOGLE_BOOKS_API_KEY || '';
    let apiUrl = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(finalQuery)}&maxResults=${count}&key=${GOOGLE_API_KEY}`;

    // Add Language Restriction
    if (lang) {
        apiUrl += `&langRestrict=${lang}`;
    }

    console.log('Fetching Google Books:', apiUrl); // Debug log

    const res = await fetch(apiUrl);
    const data = await res.json();

    if (data.error) {
        console.error('Google API Error:', data.error);
        return NextResponse.json({ error: data.error.message || 'Google Books API Error' }, { status: res.status });
    }

    if (!data.items) {
        return NextResponse.json({ error: 'No books found for these filters' }, { status: 404 });
    }

    let addedCount = 0;

    const service = createServiceClient();

    for (const item of data.items) {
        const volumeInfo = item.volumeInfo;

        // Year filter check (soft filter if API didn't perfectly respect it)
        if (year && !volumeInfo.publishedDate?.includes(year)) {
            continue;
        }

        // 2. Canonical Work/Edition upsert + indie entry
        const candidate = toGoogleBookCandidate(item);
        candidate.isIndie = true;
        candidate.actorUserId = user.id;

        const upserted = await upsertCatalogCandidate(candidate).catch(() => null);

        if (upserted) {
            const { error: indieError } = await service.from('early_access_books').insert({
                book_id: upserted.editionId,
                author_id: user.id,
                file_path: 'https://example.com/dummy.pdf',
                file_type: 'pdf',
                xp_bonus: 100,
                is_approved: false,
            });
            if (!indieError) addedCount++;
        }
    }

    return NextResponse.json({ success: true, count: addedCount, message: `Seeded ${addedCount} indie books from query '${query}'` });
}
