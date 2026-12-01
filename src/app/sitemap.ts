import { MetadataRoute } from 'next';
import { createClient } from '@supabase/supabase-js';

const BASE_URL = 'https://lido.app';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
    const routes = ['', '/login', '/register', '/feed', '/books'].map((route) => ({
        url: `${BASE_URL}${route}`,
        lastModified: new Date(),
        changeFrequency: 'daily' as const,
        priority: route === '' ? 1 : 0.8,
    }));

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseKey) {
        return routes;
    }

    const supabase = createClient(supabaseUrl, supabaseKey);
    const { data: books } = await supabase
        .from('editions')
        .select('id, updated_at')
        .in('confidence', ['high', 'medium'])
        .limit(50);

    const bookRoutes = (books || []).map((book) => ({
        url: `${BASE_URL}/books/${book.id}`,
        lastModified: new Date(book.updated_at),
        changeFrequency: 'weekly' as const,
        priority: 0.7,
    }));

    return [...routes, ...bookRoutes];
}
