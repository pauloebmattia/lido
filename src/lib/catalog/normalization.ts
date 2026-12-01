// =============================================================================
// Normalização Canônica de ISBN e Chaves Textuais (espelha funções SQL)
// =============================================================================

const SYNTHETIC_ISBN_PREFIX = /^(GBOOKS|OPENLIBRARY)-/i;

export function isValidIsbn10Checksum(isbn10: string): boolean {
    if (!/^[0-9]{9}[0-9X]$/.test(isbn10)) return false;
    let sum = 0;
    for (let i = 0; i < 9; i++) {
        sum += Number(isbn10[i]) * (10 - i);
    }
    const last = isbn10[9] === 'X' ? 10 : Number(isbn10[9]);
    sum += last;
    return sum % 11 === 0;
}

export function isValidIsbn13Checksum(isbn13: string): boolean {
    if (!/^(978|979)[0-9]{10}$/.test(isbn13)) return false;
    let sum = 0;
    for (let i = 0; i < 12; i++) {
        sum += Number(isbn13[i]) * (i % 2 === 0 ? 1 : 3);
    }
    const expected = (10 - (sum % 10)) % 10;
    return expected === Number(isbn13[12]);
}

export function convertIsbn10To13(isbn10: string): string | null {
    const clean = isbn10.replace(/[^0-9Xx]/g, '').toUpperCase();
    if (!isValidIsbn10Checksum(clean)) return null;

    const core = '978' + clean.slice(0, 9);
    let sum = 0;
    for (let i = 0; i < 12; i++) {
        sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
    }
    const check = (10 - (sum % 10)) % 10;
    return core + String(check);
}

export function normalizeIsbn(raw?: string | null): {
    isbn13: string | null;
    isbn10: string | null;
} {
    if (!raw) return { isbn13: null, isbn10: null };
    const trimmed = raw.trim();
    if (!trimmed || SYNTHETIC_ISBN_PREFIX.test(trimmed)) {
        return { isbn13: null, isbn10: null };
    }

    const cleaned = trimmed.replace(/[^0-9Xx]/g, '').toUpperCase();

    if (cleaned.length === 13 && isValidIsbn13Checksum(cleaned)) {
        return { isbn13: cleaned, isbn10: null };
    }

    if (cleaned.length === 10 && isValidIsbn10Checksum(cleaned)) {
        return {
            isbn13: convertIsbn10To13(cleaned),
            isbn10: cleaned,
        };
    }

    return { isbn13: null, isbn10: null };
}

/**
 * Seleciona o melhor ISBN a partir de uma lista ou string única.
 * Prioriza prefixos brasileiros (97885 / 97865) e ISBN-13 direto sobre ISBN-10.
 */
export function extractBestIsbn(raw?: string | string[] | null): {
    isbn13: string | null;
    isbn10: string | null;
} {
    if (!raw) return { isbn13: null, isbn10: null };
    const list = Array.isArray(raw) ? raw : [raw];

    let bestIsbn13: string | null = null;
    let bestIsbn10: string | null = null;
    let bestScore = -1;

    for (const candidate of list) {
        const { isbn13, isbn10 } = normalizeIsbn(candidate);
        if (!isbn13) continue;

        let score = 1;
        if (!isbn10) score += 2; // Veio originalmente como ISBN-13
        if (isbn13.startsWith('97885') || isbn13.startsWith('97865')) {
            score += 5; // Prefixo editorial brasileiro
        }

        if (score > bestScore) {
            bestScore = score;
            bestIsbn13 = isbn13;
            if (isbn10) bestIsbn10 = isbn10;
        } else if (isbn10 && !bestIsbn10 && isbn13 === bestIsbn13) {
            bestIsbn10 = isbn10;
        }
    }

    return { isbn13: bestIsbn13, isbn10: bestIsbn10 };
}

const LEADING_ARTICLES_REGEX =
    /^(o|a|os|as|um|uma|uns|umas|the|an|el|la|los|las|un|una|le|les)\s+/i;

/**
 * Normalização textual equivalente à função SQL `normalize_catalog_text`:
 * minúsculas, sem diacríticos, remoção opcional de subtítulo e artigo inicial.
 */
export function normalizeCatalogText(
    input?: string | null,
    options: { stripSubtitle?: boolean; stripLeadingArticle?: boolean } = {}
): string {
    if (!input) return '';
    let value = input.trim();
    if (!value) return '';

    if (options.stripSubtitle) {
        value = value.replace(/\s*[:\-–—]\s+.*$/, '');
    }

    value = value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/æ/gi, 'ae')
        .replace(/œ/gi, 'oe')
        .replace(/ß/g, 'ss')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (options.stripLeadingArticle) {
        value = value.replace(LEADING_ARTICLES_REGEX, '').trim();
    }

    return value;
}

/**
 * Similaridade de trigramas compatível com a semântica do pg_trgm (padding `  str `).
 */
export function trigramSimilarity(a: string, b: string): number {
    if (!a || !b) return 0;
    if (a === b) return 1;

    const toTrigrams = (str: string): Set<string> => {
        const padded = `  ${str} `;
        const set = new Set<string>();
        for (let i = 0; i <= padded.length - 3; i++) {
            set.add(padded.slice(i, i + 3));
        }
        return set;
    };

    const tA = toTrigrams(a);
    const tB = toTrigrams(b);
    if (tA.size === 0 || tB.size === 0) return 0;

    let intersection = 0;
    for (const trigram of tA) {
        if (tB.has(trigram)) intersection++;
    }

    // pg_trgm usa coeficiente de Jaccard sobre conjuntos de trigramas únicos
    const union = tA.size + tB.size - intersection;
    return union === 0 ? 0 : intersection / union;
}

export function parsePublishedDate(raw?: string | null): {
    isoDate: string | null;
    year: number | null;
} {
    if (!raw) return { isoDate: null, year: null };
    const trimmed = raw.trim();

    const yearMatch = trimmed.match(/\b(1[0-9]{3}|20[0-9]{2})\b/);
    const year = yearMatch ? Number(yearMatch[1]) : null;

    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        return { isoDate: trimmed, year };
    }
    if (/^\d{4}-\d{2}$/.test(trimmed)) {
        return { isoDate: `${trimmed}-01`, year };
    }
    if (/^\d{4}$/.test(trimmed)) {
        return { isoDate: `${trimmed}-01-01`, year };
    }
    if (year) {
        return { isoDate: `${year}-01-01`, year };
    }

    return { isoDate: null, year: null };
}

export function isUuid(value?: string | null): boolean {
    if (!value) return false;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
