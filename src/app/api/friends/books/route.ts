import { createClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';

export async function GET() {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
        return NextResponse.json({ books: [] });
    }

    const { data: following } = await supabase
        .from('follows')
        .select('following_id')
        .eq('follower_id', user.id);

    if (!following || following.length === 0) {
        return NextResponse.json({ books: [] });
    }

    const followingIds = following.map((f) => f.following_id);

    const { data: activity } = await supabase
        .from('user_books')
        .select(`
            status,
            updated_at,
            book:editions!book_id(*, work:works!editions_work_id_fkey(*)),
            user:profiles!user_id(username, display_name, avatar_url)
        `)
        .in('user_id', followingIds)
        .order('updated_at', { ascending: false })
        .limit(20);

    if (!activity) {
        return NextResponse.json({ books: [] });
    }

    const bookMap = new Map();

    activity.forEach((item: any) => {
        if (!item.book) return;
        const mappedBook = mapEditionRowToBook(item.book);

        if (!bookMap.has(mappedBook.id)) {
            bookMap.set(mappedBook.id, {
                book: mappedBook,
                friends: [],
                last_interaction: item.updated_at,
            });
        }

        const entry = bookMap.get(mappedBook.id);
        if (!entry.friends.some((f: any) => f.username === item.user.username)) {
            entry.friends.push({
                user: item.user,
                status: item.status,
            });
        }
    });

    return NextResponse.json({ books: Array.from(bookMap.values()) });
}
