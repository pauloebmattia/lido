import test from 'node:test';
import assert from 'node:assert/strict';
import {
    convertIsbn10To13,
    extractBestIsbn,
    isValidIsbn10Checksum,
    isValidIsbn13Checksum,
    normalizeCatalogText,
    normalizeIsbn,
    parsePublishedDate,
    trigramSimilarity,
} from '../src/lib/catalog/normalization.ts';
import {
    bookMatchesCategory,
    normalizeCatalogCategories,
} from '../src/lib/catalog/categories.ts';
import { upgradeCoverUrl } from '../src/lib/catalog/cover.ts';

test('normaliza ISBN-13 com hífens e rejeita inválidos ou sintéticos', () => {
    assert.deepEqual(normalizeIsbn('978-85-359-0277-8'), {
        isbn13: '9788535902778',
        isbn10: null,
    });
    assert.deepEqual(normalizeIsbn('OPENLIBRARY-OL123W'), {
        isbn13: null,
        isbn10: null,
    });
    assert.deepEqual(normalizeIsbn('GBOOKS-abc123'), {
        isbn13: null,
        isbn10: null,
    });
    assert.equal(isValidIsbn13Checksum('9788535902779'), false);
});

test('converte ISBN-10 válido (inclusive com X) para ISBN-13 canônico', () => {
    assert.equal(isValidIsbn10Checksum('8535902775'), true);
    assert.equal(convertIsbn10To13('85-359-0277-5'), '9788535902778');
    assert.deepEqual(normalizeIsbn('0-306-40615-2'), {
        isbn13: '9780306406157',
        isbn10: '0306406152',
    });
    assert.deepEqual(normalizeIsbn('043942089X'), {
        isbn13: '9780439420891',
        isbn10: '043942089X',
    });
});

test('extractBestIsbn prioriza prefixos brasileiros 97885 / 97865', () => {
    const picked = extractBestIsbn(['0141439513', '978-85-359-0277-8', '9780141439518']);
    assert.equal(picked.isbn13, '9788535902778');

    const br65 = extractBestIsbn(['9780306406157', '978-65-5552-111-5']);
    assert.equal(br65.isbn13, '9786555521115');
});

test('normalizeCatalogText remove acentos, pontuação, subtítulo e artigos iniciais', () => {
    assert.equal(
        normalizeCatalogText('Dom Casmurro: Edição Comentada e Anotada', {
            stripSubtitle: true,
            stripLeadingArticle: true,
        }),
        'dom casmurro'
    );
    assert.equal(
        normalizeCatalogText('A Hora da Estrela', {
            stripSubtitle: true,
            stripLeadingArticle: true,
        }),
        'hora da estrela'
    );
    assert.equal(
        normalizeCatalogText('O Cortiço — Coleção Clássicos', {
            stripSubtitle: true,
            stripLeadingArticle: true,
        }),
        'cortico'
    );
    assert.equal(normalizeCatalogText('Machado de Assis'), 'machado de assis');
});

test('trigramSimilarity aproxima variantes tipográficas e distingue títulos distintos', () => {
    const a = normalizeCatalogText('Memorias Postumas de Bras Cubas', {
        stripSubtitle: true,
        stripLeadingArticle: true,
    });
    const b = normalizeCatalogText('Memórias Póstumas de Brás Cubas: Ed. Especial', {
        stripSubtitle: true,
        stripLeadingArticle: true,
    });
    assert.equal(trigramSimilarity(a, b), 1);

    const typo = normalizeCatalogText('Memoria Postuma de Bras Cubas', {
        stripSubtitle: true,
        stripLeadingArticle: true,
    });
    assert.ok(trigramSimilarity(a, typo) > 0.72);

    const unrelated = normalizeCatalogText('Grande Sertao Veredas');
    assert.ok(trigramSimilarity(a, unrelated) < 0.25);
});

test('parsePublishedDate normaliza ano, ano-mês e data completa', () => {
    assert.deepEqual(parsePublishedDate('1899'), { isoDate: '1899-01-01', year: 1899 });
    assert.deepEqual(parsePublishedDate('2021-07'), { isoDate: '2021-07-01', year: 2021 });
    assert.deepEqual(parsePublishedDate('15 May 1998'), { isoDate: '1998-01-01', year: 1998 });
});

test('normalizeCatalogCategories traduz subgêneros hierárquicos e subjects para PT canônico', () => {
    const fantasy = normalizeCatalogCategories([
        'Fiction / Fantasy / Epic',
        'Juvenile Fiction / Fantasy & Magic',
    ]);
    assert.ok(fantasy.includes('Fantasia'));
    assert.ok(fantasy.includes('Ficção'));
    assert.equal(bookMatchesCategory(['Fiction / Fantasy / Epic'], 'Fantasia'), true);
    assert.equal(bookMatchesCategory(['Fantasy fiction'], 'Fantasia'), true);

    const xmas = normalizeCatalogCategories([], 'Um Conto de Natal');
    assert.ok(xmas.includes('Clássicos'));
});

test('upgradeCoverUrl promove capas Google Books e Open Library para alta resolução', () => {
    assert.equal(
        upgradeCoverUrl('http://books.google.com/books/content?id=abc&printsec=frontcover&img=1&zoom=1&edge=curl'),
        'https://books.google.com/books/content?id=abc&printsec=frontcover&img=1&zoom=3'
    );
    assert.equal(
        upgradeCoverUrl('http://covers.openlibrary.org/b/id/12345-M.jpg'),
        'https://covers.openlibrary.org/b/id/12345-L.jpg'
    );
});
