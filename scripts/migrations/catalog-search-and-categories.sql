-- =============================================================================
-- LIDO - Incremental Upgrade: Busca Multi-Autor/Fuzzy + Backfill de Categorias
-- Execute no SQL Editor do Supabase após canonical-catalog.sql
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.join_authors_immutable(p_authors TEXT[])
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
AS $$
  SELECT COALESCE(array_to_string(p_authors, ' '), '');
$$;

-- Colunas combinadas (título + subtítulo + todos os autores + editora) sem acentos
ALTER TABLE public.works
  ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    public.normalize_catalog_text(
      COALESCE(canonical_title, '') || ' ' || public.join_authors_immutable(authors),
      FALSE,
      FALSE
    )
  ) STORED;

ALTER TABLE public.editions
  ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    public.normalize_catalog_text(
      COALESCE(title, '') || ' ' ||
      COALESCE(subtitle, '') || ' ' ||
      public.join_authors_immutable(authors) || ' ' ||
      COALESCE(publisher, ''),
      FALSE,
      FALSE
    )
  ) STORED;

CREATE INDEX IF NOT EXISTS idx_works_search_text_trgm ON public.works USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_editions_search_text_trgm ON public.editions USING gin (search_text gin_trgm_ops);

-- Atualiza RPC de busca local para suportar qualquer autor/coautor, busca parcial e título+autor juntos
CREATE OR REPLACE FUNCTION public.search_catalog_editions(
  p_query TEXT,
  p_user_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 20
)
RETURNS TABLE (
  edition_id UUID,
  work_id UUID,
  isbn_13 TEXT,
  isbn_10 TEXT,
  title TEXT,
  subtitle TEXT,
  authors TEXT[],
  publisher TEXT,
  published_date DATE,
  page_count INTEGER,
  language TEXT,
  cover_url TEXT,
  cover_thumbnail TEXT,
  categories TEXT[],
  description TEXT,
  confidence public.catalog_confidence,
  verified_by public.catalog_source[],
  is_indie BOOLEAN,
  readers_count INTEGER,
  avg_rating DECIMAL,
  ratings_count INTEGER,
  reviews_count INTEGER,
  match_score REAL
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
AS $$
DECLARE
  v_isbn13 TEXT;
  v_norm_raw TEXT;
  v_norm_q TEXT;
  v_tokens TEXT[];
  v_tsq tsquery;
BEGIN
  v_isbn13 := public.normalize_isbn13(p_query);
  v_norm_raw := public.normalize_catalog_text(p_query, FALSE, FALSE);
  v_norm_q := public.normalize_catalog_text(p_query, FALSE, TRUE);
  v_tokens := ARRAY(
    SELECT t FROM unnest(regexp_split_to_array(v_norm_raw, '\s+')) AS t
    WHERE length(t) >= 2
  );
  v_tsq := websearch_to_tsquery('portuguese', p_query);

  RETURN QUERY
  SELECT
    e.id AS edition_id,
    e.work_id,
    e.isbn_13,
    e.isbn_10,
    e.title,
    e.subtitle,
    e.authors,
    e.publisher,
    e.published_date,
    e.page_count,
    e.language,
    e.cover_url,
    e.cover_thumbnail,
    CASE WHEN CARDINALITY(e.categories) > 0 THEN e.categories ELSE w.categories END AS categories,
    COALESCE(e.description, w.description) AS description,
    e.confidence,
    e.verified_by,
    e.is_indie,
    w.readers_count,
    w.avg_rating,
    w.ratings_count,
    w.reviews_count,
    (
      CASE WHEN v_isbn13 IS NOT NULL AND e.isbn_13 = v_isbn13 THEN 12.0 ELSE 0.0 END
      + CASE WHEN e.normalized_title = v_norm_q OR w.normalized_title = v_norm_q THEN 3.0 ELSE 0.0 END
      + CASE WHEN v_norm_raw <> '' AND e.search_text LIKE '%' || v_norm_raw || '%' THEN 2.0 ELSE 0.0 END
      + GREATEST(
          word_similarity(v_norm_raw, e.search_text),
          similarity(e.normalized_title, v_norm_q),
          similarity(w.normalized_title, v_norm_q)
        ) * 2.5
      + COALESCE(ts_rank(to_tsvector('portuguese', coalesce(e.title, '') || ' ' || public.join_authors_immutable(e.authors)), v_tsq), 0.0)
      + CASE WHEN e.confidence = 'high' THEN 0.25 WHEN e.confidence = 'medium' THEN 0.15 ELSE 0.0 END
      + CASE WHEN e.language = 'pt' THEN 0.20 ELSE 0.0 END
    )::REAL AS match_score
  FROM public.editions e
  JOIN public.works w ON w.id = e.work_id
  WHERE
    (
      e.confidence IN ('high', 'medium')
      OR (p_user_id IS NOT NULL AND e.created_by = p_user_id)
    )
    AND (
      (v_isbn13 IS NOT NULL AND e.isbn_13 = v_isbn13)
      OR (
        v_norm_raw <> '' AND (
          v_norm_raw <% e.search_text
          OR v_norm_raw <% w.search_text
          OR e.normalized_title % v_norm_q
          OR w.normalized_title % v_norm_q
          OR e.search_text LIKE '%' || v_norm_raw || '%'
          OR (
            CARDINALITY(v_tokens) > 0 AND NOT EXISTS (
              SELECT 1 FROM unnest(v_tokens) AS tok
              WHERE e.search_text NOT LIKE '%' || tok || '%'
            )
          )
          OR to_tsvector('portuguese', coalesce(e.title, '') || ' ' || public.join_authors_immutable(e.authors)) @@ v_tsq
        )
      )
    )
  ORDER BY match_score DESC, w.readers_count DESC, e.created_at DESC
  LIMIT GREATEST(1, LEAST(p_limit, 50));
END;
$$;

-- Normaliza/enriquece categorias já armazenadas para PT canônico (desbloqueia filtro Fantasia, Romance, etc.)
CREATE OR REPLACE FUNCTION public.normalize_categories_pt(p_cats TEXT[], p_title TEXT DEFAULT '')
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_joined TEXT;
  v_res TEXT[] := '{}';
BEGIN
  v_joined := public.normalize_catalog_text(COALESCE(array_to_string(p_cats, ' '), '') || ' ' || COALESCE(p_title, ''), FALSE, FALSE);

  IF v_joined ~ '(fantasy|fantasia|magic|magia|wizard|witch|dragon|fae|hobbit|narnia)' THEN
    v_res := ARRAY_APPEND(v_res, 'Fantasia');
  END IF;
  IF v_joined ~ '(science fiction|sci fi|ficcao cientifica|cyberpunk|dystop|distopia)' THEN
    v_res := ARRAY_APPEND(v_res, 'Ficção Científica');
  END IF;
  IF v_joined ~ '(romance|love stor|romantic)' THEN
    v_res := ARRAY_APPEND(v_res, 'Romance');
  END IF;
  IF v_joined ~ '(mystery|misterio|detective|crime fiction|policial|whodunit)' THEN
    v_res := ARRAY_APPEND(v_res, 'Mistério');
  END IF;
  IF v_joined ~ '(thriller|suspense|espionage|psychological fiction)' THEN
    v_res := ARRAY_APPEND(v_res, 'Suspense');
  END IF;
  IF v_joined ~ '(horror|terror|ghost|vampire|gothic|occult)' THEN
    v_res := ARRAY_APPEND(v_res, 'Terror');
  END IF;
  IF v_joined ~ '(brazilian|brasil|brasileira|machado de assis|clarice lispector|guimaraes rosa|jorge amado)' THEN
    v_res := ARRAY_APPEND(v_res, 'Literatura Brasileira');
  END IF;
  IF v_joined ~ '(classic|classico|19th century|victorian|dickens|dostoevsky|austen|tolstoy|shakespeare)' THEN
    v_res := ARRAY_APPEND(v_res, 'Clássicos');
  END IF;
  IF v_joined ~ '(juvenile|children|infantil|infantojuvenil)' THEN
    v_res := ARRAY_APPEND(v_res, 'Infantojuvenil');
  END IF;
  IF v_joined ~ '(young adult|teen|jovem adulto|coming of age|bildungsroman)' THEN
    v_res := ARRAY_APPEND(v_res, 'Jovem Adulto');
  END IF;
  IF v_joined ~ '(biography|autobiography|memoir|biografia)' THEN
    v_res := ARRAY_APPEND(v_res, 'Biografia');
  END IF;
  IF v_joined ~ '(self help|autoajuda|personal growth|habit)' THEN
    v_res := ARRAY_APPEND(v_res, 'Autoajuda');
  END IF;
  IF v_joined ~ '(history|historical|historia)' THEN
    v_res := ARRAY_APPEND(v_res, 'História');
  END IF;
  IF v_joined ~ '(philosophy|filosofia|stoicism|ethics)' THEN
    v_res := ARRAY_APPEND(v_res, 'Filosofia');
  END IF;
  IF v_joined ~ '(poetry|poesia|poems)' THEN
    v_res := ARRAY_APPEND(v_res, 'Poesia');
  END IF;
  IF v_joined ~ '(nonfiction|non fiction|nao ficcao)' THEN
    v_res := ARRAY_APPEND(v_res, 'Não-Ficção');
  END IF;
  IF v_joined ~ '(fiction|ficcao|novel|conto)' THEN
    v_res := ARRAY_APPEND(v_res, 'Ficção');
  END IF;

  -- Preserva categorias originais já limpas caso nada acima tenha batido
  IF CARDINALITY(v_res) = 0 AND p_cats IS NOT NULL THEN
    RETURN p_cats;
  END IF;

  RETURN ARRAY(SELECT DISTINCT unnest(v_res));
END;
$$;

UPDATE public.editions
SET categories = public.normalize_categories_pt(categories, title);

UPDATE public.works
SET categories = public.normalize_categories_pt(categories, canonical_title);

COMMIT;
