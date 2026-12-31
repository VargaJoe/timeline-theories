import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';

export function useCatalogFilter(letters: boolean, allowAll: boolean) {
  const [params, setParams] = useSearchParams();
  const query = params.get('q')?.trim() || '';
  const initial = letters && !allowAll ? 'a' : '';
  const filter = params.get('filter')?.toLowerCase();
  const letter = query || !letters || filter === 'all' ? ''
    : filter && /^[a-z#]$/.test(filter) ? filter : initial;
  const [draft, setDraft] = useState(query);
  useEffect(() => setDraft(query), [query, letter]);

  function apply(term: string, value: string) {
    setDraft(term);
    if (term === query && value === letter) return;
    const next = new URLSearchParams(params);
    next.delete('filter');
    next.delete('q');
    if (term) next.set('q', term);
    else next.set('filter', value || 'all');
    setParams(next);
  }

  return {
    query, letter, letters, allowAll, draft, setDraft,
    choose: (value: string) => apply('', value),
    clear: () => apply('', initial),
    submit(event: FormEvent) {
      event.preventDefault();
      const term = draft.trim();
      apply(term, term ? '' : initial);
    },
  };
}
