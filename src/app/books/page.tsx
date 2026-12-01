'use client';

import { useState, useEffect, Suspense } from 'react';
import {
    Search,
    SlidersHorizontal,
    Grid,
    List,
    BookPlus,
    Sparkles,
    Plus,
    Loader2,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams, useRouter } from 'next/navigation';
import { NavBar } from '@/components/NavBar';
import { BookCard } from '@/components/BookCard';
import { DEFAULT_VIBES } from '@/components/VibeBadge';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { createClient } from '@/lib/supabase/client';
import { mapEditionRowToBook } from '@/lib/catalog/mapper';
import { bookMatchesCategory, EXPLORE_CATEGORIES } from '@/lib/catalog/categories';
import { normalizeCatalogText } from '@/lib/catalog/normalization';
import type { CatalogSearchCandidate } from '@/lib/catalog/types';
import type { Book, Profile, Vibe } from '@/lib/supabase/types';

const SORT_OPTIONS = [
    { value: 'popular', label: 'Mais Populares (Avaliação e Leitores)' },
    { value: 'recent', label: 'Mais Recentes' },
    { value: 'title', label: 'Título (A-Z)' },
];

export default function BooksPage() {
    return (
        <Suspense fallback={<div className="min-h-screen bg-paper flex items-center justify-center"><Loader2 className="animate-spin text-accent" /></div>}>
            <BooksContent />
        </Suspense>
    );
}

function BooksContent() {
    const searchParams = useSearchParams();
    const router = useRouter();
    const initialQuery = searchParams.get('query') || '';
    const initialVibeSlug = searchParams.get('vibe');

    const [searchQuery, setSearchQuery] = useState(initialQuery);
    const [selectedCategory, setSelectedCategory] = useState('Todos');

    const initialVibes = initialVibeSlug
        ? DEFAULT_VIBES.filter((v) => v.slug === initialVibeSlug).map((v) => v.id)
        : [];

    const [selectedVibes, setSelectedVibes] = useState<number[]>(initialVibes);
    const [sortBy, setSortBy] = useState('popular');
    const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
    const [showFilters, setShowFilters] = useState(true);
    const [visibleLimit, setVisibleLimit] = useState(40);

    // Data states
    const [books, setBooks] = useState<Book[]>([]);
    const [user, setUser] = useState<Profile | null>(null);
    const [userBookIds, setUserBookIds] = useState<Set<string>>(new Set());
    const [loading, setLoading] = useState(true);
    const [vibeCatalog, setVibeCatalog] = useState<Map<number, Vibe>>(
        () => new Map(DEFAULT_VIBES.map((v) => [v.id, v]))
    );
    const [bookVibesMap, setBookVibesMap] = useState<Map<string, Set<number>>>(new Map());
    const [workVibesMap, setWorkVibesMap] = useState<Map<string, Set<number>>>(new Map());

    // Busca híbrida externa quando usuário pesquisa no Explorar
    const [externalCandidates, setExternalCandidates] = useState<CatalogSearchCandidate[]>([]);
    const [searchingExternal, setSearchingExternal] = useState(false);

    const [supabase] = useState(() => createClient());

    useEffect(() => {
        const loadData = async () => {
            setLoading(true);

            const { data: { user: authUser } } = await supabase.auth.getUser();
            if (authUser) {
                const { data: profile } = await supabase
                    .from('profiles')
                    .select('*')
                    .eq('id', authUser.id)
                    .single();
                setUser(profile);

                const { data: userBooks } = await supabase
                    .from('user_books')
                    .select('book_id')
                    .eq('user_id', authUser.id);
                if (userBooks) setUserBookIds(new Set(userBooks.map((ub) => ub.book_id)));
            }

            // Carrega catálogo verificado (editions + works) em paralelo com vibes
            const [{ data: booksData }, { data: vibesDb }, { data: reviewsData }] = await Promise.all([
                supabase
                    .from('editions')
                    .select('*, work:works!editions_work_id_fkey(*)')
                    .in('confidence', ['high', 'medium'])
                    .order('created_at', { ascending: false })
                    .limit(300),
                supabase.from('vibes').select('*'),
                supabase.from('reviews').select('book_id, work_id, review_vibes(vibe_id)').limit(2000),
            ]);

            if (vibesDb && vibesDb.length > 0) {
                const map = new Map(DEFAULT_VIBES.map((v) => [v.id, v]));
                vibesDb.forEach((v: Vibe) => map.set(v.id, v));
                setVibeCatalog(map);
            }

            if (booksData) {
                setBooks(booksData.map(mapEditionRowToBook));
            }

            if (reviewsData) {
                const byEdition = new Map<string, Set<number>>();
                const byWork = new Map<string, Set<number>>();

                reviewsData.forEach((review: any) => {
                    if (!review.review_vibes || review.review_vibes.length === 0) return;

                    if (review.book_id) {
                        if (!byEdition.has(review.book_id)) byEdition.set(review.book_id, new Set());
                        review.review_vibes.forEach((rv: any) => byEdition.get(review.book_id)?.add(rv.vibe_id));
                    }
                    if (review.work_id) {
                        if (!byWork.has(review.work_id)) byWork.set(review.work_id, new Set());
                        review.review_vibes.forEach((rv: any) => byWork.get(review.work_id)?.add(rv.vibe_id));
                    }
                });
                setBookVibesMap(byEdition);
                setWorkVibesMap(byWork);
            }

            setLoading(false);
        };

        loadData();
    }, [supabase]);

    // Busca remota complementar quando o usuário pesquisa >= 2 caracteres no Explorar
    useEffect(() => {
        const q = searchQuery.trim();
        if (q.length < 2) {
            setExternalCandidates([]);
            setSearchingExternal(false);
            return;
        }

        const timer = setTimeout(async () => {
            setSearchingExternal(true);
            try {
                const res = await fetch(`/api/books/search?q=${encodeURIComponent(q)}&limit=12`);
                if (res.ok) {
                    const data = await res.json();
                    const candidates: CatalogSearchCandidate[] = data.books || [];
                    // Exibe os que ainda não estão no catálogo local carregado
                    const localIds = new Set(books.map((b) => b.id));
                    setExternalCandidates(
                        candidates.filter((c) => !c.local_edition_id || !localIds.has(c.local_edition_id))
                    );
                }
            } catch {
                setExternalCandidates([]);
            } finally {
                setSearchingExternal(false);
            }
        }, 450);

        return () => clearTimeout(timer);
    }, [searchQuery, books]);

    const getVibeIdsForBook = (book: Book): Set<number> => {
        const merged = new Set<number>();
        bookVibesMap.get(book.id)?.forEach((id) => merged.add(id));
        if (book.work_id) {
            workVibesMap.get(book.work_id)?.forEach((id) => merged.add(id));
        }
        return merged;
    };

    const getVibesForBook = (book: Book): Vibe[] => {
        const ids = getVibeIdsForBook(book);
        const list: Vibe[] = [];
        ids.forEach((id) => {
            const vibe = vibeCatalog.get(id);
            if (vibe) list.push(vibe);
        });
        return list;
    };

    const normalizedQuery = normalizeCatalogText(searchQuery);

    const filteredBooks = books
        .filter((book) => {
            let matchesSearch = true;
            if (normalizedQuery) {
                const haystack = normalizeCatalogText(
                    `${book.title} ${book.subtitle || ''} ${(book.authors || []).join(' ')} ${book.publisher || ''} ${(book.categories || []).join(' ')} ${book.isbn_13 || book.isbn || ''}`
                );
                const tokens = normalizedQuery.split(' ').filter(Boolean);
                matchesSearch = tokens.every((tok) => haystack.includes(tok));
            }

            const matchesCategory = bookMatchesCategory(book.categories, selectedCategory);

            const bookVibeIds = getVibeIdsForBook(book);
            const matchesVibes =
                selectedVibes.length === 0 ||
                selectedVibes.some((vId) => bookVibeIds.has(vId));

            return matchesSearch && matchesCategory && matchesVibes;
        })
        .sort((a, b) => {
            if (sortBy === 'popular') {
                const scoreA = (a.readers_count || 0) * 2 + (a.ratings_count || 0) + (a.avg_rating || 0);
                const scoreB = (b.readers_count || 0) * 2 + (b.ratings_count || 0) + (b.avg_rating || 0);
                return scoreB - scoreA;
            }
            if (sortBy === 'recent') {
                return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
            }
            if (sortBy === 'title') {
                return a.title.localeCompare(b.title);
            }
            return 0;
        });

    const displayedBooks = filteredBooks.slice(0, visibleLimit);

    const handleVibeToggle = (vibe: Vibe) => {
        setSelectedVibes((prev) =>
            prev.includes(vibe.id) ? prev.filter((id) => id !== vibe.id) : [...prev, vibe.id]
        );
    };

    const handleBookmark = async (bookId: string) => {
        if (!user) {
            window.location.href = '/login';
            return;
        }

        try {
            if (userBookIds.has(bookId)) {
                await fetch(`/api/user-books?book_id=${bookId}`, { method: 'DELETE' });
                setUserBookIds((prev) => {
                    const next = new Set(prev);
                    next.delete(bookId);
                    return next;
                });
            } else {
                await fetch('/api/user-books', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ book_id: bookId, status: 'want-to-read' }),
                });
                setUserBookIds((prev) => new Set(prev).add(bookId));
            }
        } catch (error) {
            console.error('Error bookmarking:', error);
        }
    };

    const handleOpenCandidate = (cand: CatalogSearchCandidate) => {
        if (cand.local_edition_id) {
            router.push(`/books/add?edition_id=${encodeURIComponent(cand.local_edition_id)}`);
            return;
        }
        const extId = cand.external_edition_id || cand.external_work_id || cand.google_books_id;
        const params = new URLSearchParams({
            source: cand.source === 'local' ? 'google_books' : cand.source,
            external_id: extId,
        });
        router.push(`/books/add?${params.toString()}`);
    };

    return (
        <div className="min-h-screen bg-paper">
            <NavBar user={user} />

            <main className="pt-20 pb-16">
                <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
                    <div className="py-8 animate-fade-in flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
                        <div>
                            <h1 className="font-serif text-3xl sm:text-4xl font-bold text-ink">
                                Explorar Livros
                            </h1>
                            <p className="mt-2 text-fade">
                                Descubra sua próxima grande leitura por gênero, autor ou vibe
                            </p>
                        </div>
                        <Link href={`/books/add/manual${searchQuery.trim() ? `?q=${encodeURIComponent(searchQuery.trim())}` : ''}`}>
                            <Button variant="secondary" size="sm" className="gap-2">
                                <BookPlus size={16} />
                                Adicionar por ISBN / Manual
                            </Button>
                        </Link>
                    </div>

                    {/* Search & Filters Bar */}
                    <div className="flex flex-col sm:flex-row gap-4 mb-6">
                        <div className="flex-1">
                            <Input
                                type="search"
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                placeholder="Buscar por título, autor, gênero ou ISBN..."
                                icon={<Search size={18} />}
                            />
                        </div>
                        <div className="flex items-center gap-3">
                            <Button
                                variant="secondary"
                                onClick={() => setShowFilters(!showFilters)}
                                className="gap-2"
                            >
                                <SlidersHorizontal size={18} />
                                {showFilters ? 'Ocultar filtros' : 'Filtros'}
                            </Button>
                            <div className="flex items-center border border-stone-200 rounded-full p-1">
                                <button
                                    onClick={() => setViewMode('grid')}
                                    className={`p-2 rounded-full transition-colors ${
                                        viewMode === 'grid' ? 'bg-ink text-paper' : 'text-fade hover:text-ink'
                                    }`}
                                    aria-label="Visualização em grade"
                                >
                                    <Grid size={18} />
                                </button>
                                <button
                                    onClick={() => setViewMode('list')}
                                    className={`p-2 rounded-full transition-colors ${
                                        viewMode === 'list' ? 'bg-ink text-paper' : 'text-fade hover:text-ink'
                                    }`}
                                    aria-label="Visualização em lista"
                                >
                                    <List size={18} />
                                </button>
                            </div>
                        </div>
                    </div>

                    {/* Filters Panel */}
                    {showFilters && (
                        <div className="card p-6 mb-8 space-y-6 animate-fade-in">
                            <div>
                                <h3 className="font-medium text-ink mb-3">Gêneros & Categorias</h3>
                                <div className="flex flex-wrap gap-2">
                                    {EXPLORE_CATEGORIES.map((category) => (
                                        <button
                                            key={category}
                                            onClick={() => {
                                                setSelectedCategory(category);
                                                setVisibleLimit(40);
                                            }}
                                            className={`px-4 py-1.5 rounded-full text-sm transition-colors ${
                                                selectedCategory === category
                                                    ? 'bg-ink text-paper font-medium'
                                                    : 'bg-stone-100 text-fade hover:bg-stone-200 hover:text-ink'
                                            }`}
                                        >
                                            {category}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
                                <div>
                                    <h3 className="font-medium text-ink mb-3">Vibes</h3>
                                    <div className="flex flex-wrap gap-2">
                                        {DEFAULT_VIBES.map((vibe) => (
                                            <button
                                                key={vibe.id}
                                                onClick={() => handleVibeToggle(vibe)}
                                                className={`vibe-tag ${vibe.color} transition-all ${
                                                    selectedVibes.includes(vibe.id)
                                                        ? 'ring-2 ring-ink ring-offset-2'
                                                        : 'opacity-75 hover:opacity-100'
                                                }`}
                                            >
                                                {vibe.emoji} {vibe.name}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                <div>
                                    <h3 className="font-medium text-ink mb-2">Ordenar por</h3>
                                    <select
                                        value={sortBy}
                                        onChange={(e) => setSortBy(e.target.value)}
                                        className="px-4 py-2 rounded-xl border border-stone-200 bg-white text-ink focus:outline-none focus:border-accent"
                                    >
                                        {SORT_OPTIONS.map((option) => (
                                            <option key={option.value} value={option.value}>
                                                {option.label}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Results Count */}
                    <div className="flex items-center justify-between mb-6">
                        <p className="text-fade text-sm">
                            {filteredBooks.length} livro{filteredBooks.length !== 1 ? 's' : ''} no catálogo
                        </p>
                        {(searchQuery || selectedCategory !== 'Todos' || selectedVibes.length > 0) && (
                            <button
                                onClick={() => {
                                    setSearchQuery('');
                                    setSelectedCategory('Todos');
                                    setSelectedVibes([]);
                                }}
                                className="text-xs text-accent hover:underline"
                            >
                                Limpar filtros
                            </button>
                        )}
                    </div>

                    {/* Loading State */}
                    {loading && (
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4 sm:gap-6">
                            {[...Array(10)].map((_, i) => (
                                <div key={i} className="aspect-[2/3] bg-stone-100 rounded-lg animate-pulse" />
                            ))}
                        </div>
                    )}

                    {/* Local Catalog Grid */}
                    {!loading && displayedBooks.length > 0 && (
                        <>
                            <div
                                className={
                                    viewMode === 'grid'
                                        ? 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4 sm:gap-6 stagger-children'
                                        : 'space-y-4 stagger-children'
                                }
                            >
                                {displayedBooks.map((book) => (
                                    <BookCard
                                        key={book.id}
                                        book={book}
                                        vibes={getVibesForBook(book)}
                                        variant={viewMode === 'list' ? 'compact' : 'default'}
                                        isBookmarked={userBookIds.has(book.id)}
                                        onBookmark={() => handleBookmark(book.id)}
                                    />
                                ))}
                            </div>

                            {filteredBooks.length > displayedBooks.length && (
                                <div className="mt-8 text-center">
                                    <Button
                                        variant="secondary"
                                        onClick={() => setVisibleLimit((prev) => prev + 40)}
                                    >
                                        Carregar mais livros ({filteredBooks.length - displayedBooks.length} restantes)
                                    </Button>
                                </div>
                            )}
                        </>
                    )}

                    {/* Empty Local Catalog State */}
                    {!loading && filteredBooks.length === 0 && (
                        <div className="text-center py-12 card p-8 mb-8">
                            <p className="text-ink font-medium text-lg">
                                Nenhum livro local corresponde aos filtros atuais.
                            </p>
                            <p className="text-fade text-sm mt-1">
                                Veja abaixo os resultados das fontes externas ou adicione pelo ISBN.
                            </p>
                            <div className="mt-4 flex flex-wrap justify-center gap-3">
                                <Button
                                    variant="ghost"
                                    onClick={() => {
                                        setSearchQuery('');
                                        setSelectedCategory('Todos');
                                        setSelectedVibes([]);
                                    }}
                                >
                                    Limpar filtros
                                </Button>
                                <Link href={`/books/add/manual${searchQuery.trim() ? `?q=${encodeURIComponent(searchQuery.trim())}` : ''}`}>
                                    <Button variant="secondary" className="gap-2">
                                        <BookPlus size={16} />
                                        Buscar por ISBN ou cadastrar
                                    </Button>
                                </Link>
                            </div>
                        </div>
                    )}

                    {/* Busca Híbrida nas APIs Externas quando houver query */}
                    {searchQuery.trim().length >= 2 && (
                        <section className="mt-12 pt-8 border-t border-stone-200">
                            <div className="flex items-center justify-between mb-4">
                                <div className="flex items-center gap-2">
                                    <Sparkles size={18} className="text-accent" />
                                    <h2 className="font-serif text-xl font-semibold text-ink">
                                        Mais resultados em bases literárias para &ldquo;{searchQuery.trim()}&rdquo;
                                    </h2>
                                </div>
                                {searchingExternal && <Loader2 size={18} className="animate-spin text-accent" />}
                            </div>

                            {!searchingExternal && externalCandidates.length === 0 ? (
                                <div className="p-6 bg-stone-50 rounded-xl border border-stone-200 flex flex-col sm:flex-row items-center justify-between gap-4">
                                    <p className="text-sm text-fade">
                                        Não encontrou essa edição? Adicione diretamente pelo ISBN ou cadastro manual.
                                    </p>
                                    <Link href={`/books/add/manual?q=${encodeURIComponent(searchQuery.trim())}`}>
                                        <Button size="sm" variant="secondary" className="gap-2">
                                            <BookPlus size={16} />
                                            Adicionar agora
                                        </Button>
                                    </Link>
                                </div>
                            ) : (
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                                    {externalCandidates.map((cand) => (
                                        <button
                                            key={`${cand.source}-${cand.external_edition_id || cand.external_work_id || cand.google_books_id}`}
                                            onClick={() => handleOpenCandidate(cand)}
                                            className="flex gap-3 p-4 rounded-xl bg-white border border-stone-200 hover:border-accent text-left transition-all group"
                                        >
                                            {cand.cover_thumbnail ? (
                                                <img
                                                    src={cand.cover_thumbnail}
                                                    alt={cand.title}
                                                    className="w-12 h-18 rounded object-cover flex-shrink-0 shadow-sm"
                                                />
                                            ) : (
                                                <div className="w-12 h-18 rounded bg-stone-100 flex items-center justify-center text-[10px] text-fade flex-shrink-0">
                                                    Livro
                                                </div>
                                            )}
                                            <div className="flex-1 min-w-0">
                                                <h3 className="font-medium text-ink line-clamp-1 group-hover:text-accent">
                                                    {cand.title}
                                                </h3>
                                                <p className="text-xs text-fade line-clamp-1">
                                                    {cand.authors.join(', ') || 'Autor não informado'}
                                                </p>
                                                <div className="flex flex-wrap gap-1 mt-1.5">
                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-stone-100 text-stone-600">
                                                        {cand.local_edition_id || cand.source === 'local'
                                                            ? 'No Catálogo'
                                                            : cand.source === 'open_library'
                                                              ? 'Open Library'
                                                              : cand.source === 'hardcover'
                                                                ? 'Hardcover'
                                                                : 'Google Books'}
                                                    </span>
                                                    {cand.categories.slice(0, 1).map((cat) => (
                                                        <span
                                                            key={cat}
                                                            className="text-[10px] px-2 py-0.5 rounded-full bg-accent/10 text-accent"
                                                        >
                                                            {cat}
                                                        </span>
                                                    ))}
                                                </div>
                                            </div>
                                            <Plus size={18} className="text-fade group-hover:text-accent self-center flex-shrink-0" />
                                        </button>
                                    ))}
                                </div>
                            )}
                        </section>
                    )}
                </div>
            </main>
        </div>
    );
}
