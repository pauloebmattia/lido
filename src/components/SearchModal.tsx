'use client';

import { useState, useEffect, useCallback } from 'react';
import {
    Search,
    X,
    Loader2,
    Plus,
    Book,
    List as ListIcon,
    Users,
    User,
    ChevronRight,
    CheckCircle2,
    BookPlus,
} from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/Button';
import type { CatalogSearchCandidate } from '@/lib/catalog/types';
import type { Profile } from '@/lib/supabase/types';

interface SearchList {
    id: string;
    name: string;
    description: string | null;
    cover_url: string | null;
    owner: {
        username: string;
        display_name: string | null;
        avatar_url: string | null;
    };
    items: { count: number }[];
}

interface SearchModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSelectBook?: (book: CatalogSearchCandidate) => void;
}

type SearchTab = 'books' | 'lists' | 'users';

function getSourceBadge(book: CatalogSearchCandidate) {
    if (book.local_edition_id) {
        if (book.confidence === 'high') {
            return { label: 'Catálogo • Verificado', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
        }
        if (book.confidence === 'pending') {
            return { label: 'Pendente (seu cadastro)', cls: 'bg-amber-50 text-amber-700 border-amber-200' };
        }
        return { label: 'No Catálogo', cls: 'bg-stone-100 text-stone-700 border-stone-200' };
    }

    if (book.verified_by?.length >= 2) {
        return { label: 'Multi-fonte', cls: 'bg-sky-50 text-sky-700 border-sky-200' };
    }
    if (book.source === 'open_library') {
        return { label: 'Open Library', cls: 'bg-stone-100 text-stone-600 border-stone-200' };
    }
    if (book.source === 'hardcover') {
        return { label: 'Hardcover', cls: 'bg-stone-100 text-stone-600 border-stone-200' };
    }
    return { label: 'Google Books', cls: 'bg-stone-100 text-stone-600 border-stone-200' };
}

export function SearchModal({ isOpen, onClose, onSelectBook }: SearchModalProps) {
    const [activeTab, setActiveTab] = useState<SearchTab>('books');
    const [query, setQuery] = useState('');
    const [bookResults, setBookResults] = useState<CatalogSearchCandidate[]>([]);
    const [listResults, setListResults] = useState<SearchList[]>([]);
    const [userResults, setUserResults] = useState<Profile[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [hasSearched, setHasSearched] = useState(false);

    const setResults = useCallback(
        (data: any[], tab: SearchTab = activeTab) => {
            if (tab === 'books') setBookResults(data);
            if (tab === 'lists') setListResults(data);
            if (tab === 'users') setUserResults(data);
        },
        [activeTab]
    );

    const handleSearch = useCallback(
        async (searchQuery: string, tab: SearchTab) => {
            if (searchQuery.trim().length < 2) {
                setResults([], tab);
                setHasSearched(false);
                return;
            }

            setIsLoading(true);
            setHasSearched(true);

            try {
                let endpoint = '';
                if (tab === 'books') endpoint = `/api/books/search?q=${encodeURIComponent(searchQuery)}`;
                if (tab === 'lists') endpoint = `/api/lists/search?q=${encodeURIComponent(searchQuery)}`;
                if (tab === 'users') endpoint = `/api/users/search?q=${encodeURIComponent(searchQuery)}`;

                const response = await fetch(endpoint);
                const data = await response.json();

                if (tab === 'books') setBookResults(data.books || []);
                if (tab === 'lists') setListResults(data.lists || []);
                if (tab === 'users') setUserResults(data.users || []);
            } catch (error) {
                console.error('Error searching:', error);
                setResults([], tab);
            } finally {
                setIsLoading(false);
            }
        },
        [setResults]
    );

    useEffect(() => {
        setResults([], activeTab);
        setHasSearched(false);
        if (query.trim().length >= 3) {
            handleSearch(query, activeTab);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab]);

    useEffect(() => {
        const timer = setTimeout(() => {
            if (query.trim().length >= 2) {
                handleSearch(query, activeTab);
            } else {
                setBookResults([]);
                setListResults([]);
                setUserResults([]);
                setHasSearched(false);
            }
        }, 450);

        return () => clearTimeout(timer);
    }, [query, activeTab, handleSearch]);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };

        if (isOpen) {
            document.addEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'hidden';
        }

        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'unset';
        };
    }, [isOpen, onClose]);

    if (!isOpen) return null;

    const renderResults = () => {
        if (isLoading) {
            return (
                <div className="flex items-center justify-center py-12">
                    <Loader2 className="animate-spin text-accent" size={32} />
                </div>
            );
        }

        if (hasSearched) {
            const isEmpty =
                (activeTab === 'books' && bookResults.length === 0) ||
                (activeTab === 'lists' && listResults.length === 0) ||
                (activeTab === 'users' && userResults.length === 0);

            if (isEmpty) {
                return (
                    <div className="py-12 px-6 text-center space-y-4">
                        <p className="text-fade">Nenhum resultado encontrado para &ldquo;{query}&rdquo;</p>
                        {activeTab === 'books' && (
                            <Link
                                href={`/books/add/manual${query.trim() ? `?q=${encodeURIComponent(query.trim())}` : ''}`}
                                onClick={onClose}
                            >
                                <Button variant="secondary" size="sm">
                                    <BookPlus size={16} className="mr-2" />
                                    Buscar por ISBN ou cadastrar manualmente
                                </Button>
                            </Link>
                        )}
                    </div>
                );
            }

            if (activeTab === 'books') {
                return (
                    <div>
                        <div className="divide-y divide-stone-100">
                            {bookResults.map((book) => {
                                const badge = getSourceBadge(book);
                                const year = book.published_date?.slice(0, 4);
                                const editionMeta = [
                                    book.publisher,
                                    year,
                                    book.page_count ? `${book.page_count} págs.` : null,
                                    book.isbn_13 ? `ISBN ${book.isbn_13}` : null,
                                ]
                                    .filter(Boolean)
                                    .join(' • ');

                                return (
                                    <div
                                        key={`${book.source}-${book.local_edition_id || book.external_edition_id || book.external_work_id || book.google_books_id}`}
                                        className="flex gap-4 p-4 hover:bg-stone-50 transition-colors cursor-pointer group"
                                        onClick={() => onSelectBook?.(book)}
                                    >
                                        <div className="flex-shrink-0">
                                            {book.cover_thumbnail ? (
                                                <img
                                                    src={book.cover_thumbnail}
                                                    alt={book.title}
                                                    className="w-12 h-18 rounded-lg object-cover shadow-sm group-hover:scale-105 transition-transform"
                                                />
                                            ) : (
                                                <div className="w-12 h-18 rounded-lg bg-stone-200 flex items-center justify-center">
                                                    <span className="text-[10px] text-fade text-center px-1">Sem capa</span>
                                                </div>
                                            )}
                                        </div>
                                        <div className="flex-1 min-w-0 self-center">
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <h3 className="font-medium text-ink line-clamp-1">{book.title}</h3>
                                                <span
                                                    className={`inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full border ${badge.cls}`}
                                                >
                                                    {book.local_edition_id && book.confidence === 'high' && (
                                                        <CheckCircle2 size={10} />
                                                    )}
                                                    {badge.label}
                                                </span>
                                            </div>
                                            <p className="text-sm text-fade line-clamp-1">
                                                {book.authors.length > 0 ? book.authors.join(', ') : 'Autor não informado'}
                                            </p>
                                            {editionMeta && (
                                                <p className="text-xs text-stone-400 line-clamp-1 mt-0.5">
                                                    {editionMeta}
                                                </p>
                                            )}
                                        </div>
                                        <div className="flex-shrink-0 self-center">
                                            <Button variant="ghost" size="sm">
                                                <Plus size={16} className="mr-1" />
                                                Selecionar
                                            </Button>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                        <div className="p-4 bg-stone-50 border-t border-stone-100 flex items-center justify-between gap-4">
                            <span className="text-xs text-fade">
                                Não encontrou sua edição exata?
                            </span>
                            <Link
                                href={`/books/add/manual${query.trim() ? `?q=${encodeURIComponent(query.trim())}` : ''}`}
                                onClick={onClose}
                                className="text-xs font-medium text-accent hover:underline flex items-center gap-1"
                            >
                                <BookPlus size={14} />
                                Buscar por ISBN / Cadastro manual
                            </Link>
                        </div>
                    </div>
                );
            }

            if (activeTab === 'lists') {
                return (
                    <div className="divide-y divide-stone-100">
                        {listResults.map((list) => (
                            <Link href={`/lists/${list.id}`} key={list.id} onClick={onClose}>
                                <div className="flex gap-4 p-4 hover:bg-stone-50 transition-colors group">
                                    <div className="w-12 h-12 bg-stone-100 rounded-lg flex items-center justify-center text-stone-400 flex-shrink-0">
                                        {list.cover_url ? (
                                            <img src={list.cover_url} alt={list.name} className="w-full h-full object-cover rounded-lg" />
                                        ) : (
                                            <ListIcon size={20} />
                                        )}
                                    </div>
                                    <div className="flex-1 min-w-0 self-center">
                                        <h3 className="font-medium text-ink line-clamp-1">{list.name}</h3>
                                        <p className="text-xs text-fade mt-0.5">
                                            por @{list.owner?.username} • {list.items?.[0]?.count || 0} livros
                                        </p>
                                    </div>
                                    <div className="self-center">
                                        <ChevronRight size={16} className="text-fade group-hover:text-accent" />
                                    </div>
                                </div>
                            </Link>
                        ))}
                    </div>
                );
            }

            if (activeTab === 'users') {
                return (
                    <div className="divide-y divide-stone-100">
                        {userResults.map((user) => (
                            <Link href={`/profile/${user.username}`} key={user.id} onClick={onClose}>
                                <div className="flex items-center gap-4 p-4 hover:bg-stone-50 transition-colors group">
                                    <div className="flex-shrink-0">
                                        {user.avatar_url ? (
                                            <img src={user.avatar_url} alt={user.username} className="w-10 h-10 rounded-full object-cover ring-2 ring-stone-100" />
                                        ) : (
                                            <div className="w-10 h-10 rounded-full bg-stone-200 flex items-center justify-center text-stone-500">
                                                <User size={20} />
                                            </div>
                                        )}
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <h3 className="font-medium text-ink truncate">{user.display_name || user.username}</h3>
                                        <p className="text-xs text-fade">@{user.username}</p>
                                    </div>
                                    <div className="self-center">
                                        <ChevronRight size={16} className="text-fade group-hover:text-accent" />
                                    </div>
                                </div>
                            </Link>
                        ))}
                    </div>
                );
            }
        }

        return (
            <div className="py-12 text-center text-fade space-y-3">
                <p>
                    Comece a digitar {activeTab === 'books' ? 'título, autor ou ISBN' : activeTab === 'lists' ? 'o nome da lista' : 'nome ou @usuário'}...
                </p>
                {activeTab === 'books' && (
                    <Link
                        href="/books/add/manual"
                        onClick={onClose}
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
                    >
                        <BookPlus size={14} />
                        Tenho o ISBN do livro
                    </Link>
                )}
            </div>
        );
    };

    return (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-20 px-4">
            <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />

            <div className="relative w-full max-w-2xl bg-paper rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[80vh]">
                <div className="p-6 border-b border-stone-200 bg-white z-10">
                    <h2 className="text-lg font-serif font-medium text-ink mb-4">O que você deseja pesquisar?</h2>

                    <div className="flex items-center gap-3 bg-stone-50 border border-stone-200 rounded-2xl px-5 py-4 mb-6 transition-all focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/10 focus-within:bg-white">
                        <Search size={22} className="text-fade flex-shrink-0" />
                        <input
                            type="text"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            placeholder={
                                activeTab === 'books'
                                    ? 'Buscar por título, autor ou ISBN...'
                                    : activeTab === 'lists'
                                      ? 'Buscar listas...'
                                      : 'Buscar pessoas...'
                            }
                            className="flex-1 bg-transparent text-lg text-ink placeholder:text-fade/70 outline-none"
                            autoFocus
                        />
                        {query && (
                            <button onClick={() => setQuery('')} className="p-1 text-fade hover:text-ink">
                                <X size={18} />
                            </button>
                        )}
                    </div>

                    <button
                        onClick={onClose}
                        className="absolute top-6 right-6 p-2 text-fade hover:text-ink hover:bg-stone-100 rounded-full transition-colors"
                    >
                        <span className="sr-only">Fechar</span>
                        <X size={24} />
                    </button>

                    <div className="flex items-center gap-2">
                        <button
                            onClick={() => setActiveTab('books')}
                            className={`flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium transition-all ${
                                activeTab === 'books'
                                    ? 'bg-ink text-paper'
                                    : 'bg-stone-100 text-fade hover:bg-stone-200 hover:text-ink'
                            }`}
                        >
                            <Book size={16} />
                            Livros
                        </button>
                        <button
                            onClick={() => setActiveTab('lists')}
                            className={`flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium transition-all ${
                                activeTab === 'lists'
                                    ? 'bg-ink text-paper'
                                    : 'bg-stone-100 text-fade hover:bg-stone-200 hover:text-ink'
                            }`}
                        >
                            <ListIcon size={16} />
                            Listas
                        </button>
                        <button
                            onClick={() => setActiveTab('users')}
                            className={`flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium transition-all ${
                                activeTab === 'users'
                                    ? 'bg-ink text-paper'
                                    : 'bg-stone-100 text-fade hover:bg-stone-200 hover:text-ink'
                            }`}
                        >
                            <Users size={16} />
                            Pessoas
                        </button>
                    </div>
                </div>

                <div className="overflow-y-auto flex-1 min-h-[300px]">{renderResults()}</div>
            </div>
        </div>
    );
}
