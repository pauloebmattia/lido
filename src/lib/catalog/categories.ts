// =============================================================================
// Normalização Canônica de Categorias e Gêneros Literários (PT-BR)
// Unifica strings hierárquicas do Google Books ("Fiction / Fantasy / Epic"),
// subjects da Open Library ("Fantasy fiction", "Children's fiction") e Hardcover.
// =============================================================================

export const EXPLORE_CATEGORIES = [
    'Todos',
    'Ficção',
    'Fantasia',
    'Ficção Científica',
    'Romance',
    'Mistério',
    'Suspense',
    'Terror',
    'Clássicos',
    'Literatura Brasileira',
    'Infantojuvenil',
    'Jovem Adulto',
    'Não-Ficção',
    'Biografia',
    'História',
    'Autoajuda',
    'Filosofia',
    'Poesia',
] as const;

interface CategoryRule {
    canonical: string;
    pattern: RegExp;
}

const CATEGORY_RULES: CategoryRule[] = [
    {
        canonical: 'Fantasia',
        pattern: /\b(fantasy|fantasia|magic|magia|wizard|witch|dragon|fae|epic fantasy|high fantasy|urban fantasy|sword and sorcery|fairy tales)\b/i,
    },
    {
        canonical: 'Ficção Científica',
        pattern: /\b(science fiction|sci-fi|ficcao cientifica|ficção científica|cyberpunk|space opera|time travel|aliens|dystopian|dystopia|distopia)\b/i,
    },
    {
        canonical: 'Romance',
        pattern: /\b(romance|love stories|romantic|chick lit|historical romance|contemporary romance)\b/i,
    },
    {
        canonical: 'Mistério',
        pattern: /\b(mystery|misterio|mistério|detective|crime fiction|whodunit|murder|sleuth|policial)\b/i,
    },
    {
        canonical: 'Suspense',
        pattern: /\b(thriller|suspense|espionage|psychological fiction|action & adventure)\b/i,
    },
    {
        canonical: 'Terror',
        pattern: /\b(horror|terror|ghost|ghosts|vampire|vampires|supernatural|gothic|occult|macabre)\b/i,
    },
    {
        canonical: 'Literatura Brasileira',
        pattern: /\b(brazilian literature|literatura brasileira|brazilian fiction|brazil|brasil|romance brasileiro|contos brasileiros|poesia brasileira)\b/i,
    },
    {
        canonical: 'Clássicos',
        pattern: /\b(classics|classic|classicos|clássicos|classic literature|world literature|19th century|victorian)\b/i,
    },
    {
        canonical: 'Infantojuvenil',
        pattern: /\b(juvenile|children|children's|infantil|infantojuvenil|middle grade|picture books)\b/i,
    },
    {
        canonical: 'Jovem Adulto',
        pattern: /\b(young adult|ya fiction|teen|jovem adulto|coming of age|bildungsroman|bildungsromans)\b/i,
    },
    {
        canonical: 'Biografia',
        pattern: /\b(biography|autobiography|memoir|memoirs|biografia|diaries)\b/i,
    },
    {
        canonical: 'História',
        pattern: /\b(history|historical|historia|história|civilization|ancient)\b/i,
    },
    {
        canonical: 'Autoajuda',
        pattern: /\b(self-help|self help|autoajuda|personal growth|motivation|habits|mindfulness)\b/i,
    },
    {
        canonical: 'Filosofia',
        pattern: /\b(philosophy|filosofia|ethics|existentialism|stoicism)\b/i,
    },
    {
        canonical: 'Poesia',
        pattern: /\b(poetry|poesia|poems|verse)\b/i,
    },
    {
        canonical: 'Drama',
        pattern: /\b(drama|plays|theater|theatre|tragedy)\b/i,
    },
    {
        canonical: 'Aventura',
        pattern: /\b(adventure|aventura|expeditions|pirates)\b/i,
    },
    {
        canonical: 'Quadrinhos',
        pattern: /\b(comics|graphic novels|manga|quadrinhos|hq)\b/i,
    },
    {
        canonical: 'Negócios',
        pattern: /\b(business|economics|finance|leadership|management|negocios|negócios)\b/i,
    },
    {
        canonical: 'Psicologia',
        pattern: /\b(psychology|psicologia|mental health|psychoanalysis)\b/i,
    },
    {
        canonical: 'Ciência',
        pattern: /\b(science|ciencia|ciência|physics|biology|astronomy)\b/i,
    },
    {
        canonical: 'Tecnologia',
        pattern: /\b(computers|technology|software|programming|tecnologia|artificial intelligence)\b/i,
    },
    {
        canonical: 'Não-Ficção',
        pattern: /\b(nonfiction|non-fiction|nao-ficcao|não-ficção|essays|journalism)\b/i,
    },
    {
        canonical: 'Ficção',
        pattern: /\b(fiction|ficcao|ficção|novel|novels|short stories|conto|contos|literary fiction)\b/i,
    },
];

// Palavras-chave extras por título quando a API retorna o livro sem categorias úteis
const TITLE_HINT_RULES: CategoryRule[] = [
    {
        canonical: 'Natal / Clássicos',
        pattern: /\b(conto de natal|cantico de natal|christmas carol)\b/i,
    },
    {
        canonical: 'Fantasia',
        pattern: /\b(senhor dos aneis|lord of the rings|hobbit|harry potter|cronicas de narnia|narnia|game of thrones|guerra dos tronos|feitic|dragao|mistborn|stormlight)\b/i,
    },
];

/**
 * Mapeia uma string bruta de categoria (ou subcategoria) para categorias canônicas em PT.
 */
export function mapRawCategoryToCanonical(raw: string): string[] {
    if (!raw || !raw.trim()) return [];
    const clean = raw
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();

    const matched = new Set<string>();

    // Avalia string completa e também segmentos ("Fiction / Fantasy / Epic")
    for (const rule of CATEGORY_RULES) {
        if (rule.pattern.test(clean) || rule.pattern.test(raw)) {
            matched.add(rule.canonical);
        }
    }

    // Remove "Ficção" redundante apenas se já for um subgênero super claro? Não: manter ambos ajuda quem filtra por "Ficção" OU "Fantasia"!
    return Array.from(matched);
}

/**
 * Normaliza array de categorias brutas para lista canônica deduplicada em português.
 */
export function normalizeCatalogCategories(
    rawCategories: string[] = [],
    title?: string | null
): string[] {
    const result = new Set<string>();

    for (const raw of rawCategories) {
        const mapped = mapRawCategoryToCanonical(raw);
        if (mapped.length > 0) {
            mapped.forEach((c) => result.add(c));
        } else {
            const trimmed = raw.split('/').pop()?.trim();
            if (trimmed && trimmed.length <= 28 && !trimmed.includes('(') && !/\d{3,}/.test(trimmed)) {
                result.add(trimmed);
            }
        }
    }

    if (result.size === 0 && title) {
        const cleanTitle = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        for (const hint of TITLE_HINT_RULES) {
            if (hint.pattern.test(cleanTitle)) {
                if (hint.canonical === 'Natal / Clássicos') {
                    result.add('Clássicos');
                    result.add('Ficção');
                } else {
                    result.add(hint.canonical);
                }
            }
        }
    }

    // Ordena deixando subgêneros específicos (Fantasia, Romance, etc.) antes do genérico "Ficção"
    const arr = Array.from(result);
    arr.sort((a, b) => {
        if (a === 'Ficção' && b !== 'Ficção') return 1;
        if (b === 'Ficção' && a !== 'Ficção') return -1;
        return 0;
    });

    return arr.slice(0, 8);
}

export function bookMatchesCategory(
    bookCategories: string[] | null | undefined,
    selectedCategory: string
): boolean {
    if (!selectedCategory || selectedCategory === 'Todos') return true;
    if (!bookCategories || bookCategories.length === 0) return false;

    const normalizedTarget = selectedCategory.toLowerCase();
    for (const raw of bookCategories) {
        if (raw.toLowerCase() === normalizedTarget) return true;
        const canonicals = mapRawCategoryToCanonical(raw);
        if (canonicals.some((c) => c.toLowerCase() === normalizedTarget)) {
            return true;
        }
    }
    return false;
}
