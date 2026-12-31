import { DomainError } from '../domain/content.mjs';

const normalized = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const isbn = value => String(value || '').replace(/[\s-]/g, '').toUpperCase();

// Library search returns works and editions. Never copy a random edition's
// ISBN or publisher onto a work identified by its title alone.
export async function lookupBook(service, media, sources, context) {
  const title = String(media.Title || media.DisplayName || '').trim().replace(/\s*\(\d{4}\)$/, '');
  const identifier = isbn(media.ISBN);
  const author = normalized(media.Author);
  if (!title) throw new DomainError('invalid_provider_input', 'A book title is required.');
  const result = await service.execute('books.search', {
    query: identifier || [title, media.Author].filter(Boolean).join(' '), sources, limit: 10,
  }, context);
  const matches = result.filter(book => {
    if (!book.externalId || normalized(book.title) !== normalized(title)) return false;
    if (identifier) return isbn(book.isbn) === identifier;
    if (author && author !== normalized(book.author)) return false;
    return !media.PublicationYear || !book.publicationYear || Number(media.PublicationYear) === book.publicationYear;
  });
  if (matches.length !== 1) return null;
  const book = matches[0];
  const open = book.source === 'openlibrary';
  const url = open ? 'https://openlibrary.org' + book.externalId : 'https://books.google.com/books?id=' + encodeURIComponent(book.externalId);
  return {
    title: book.title, author: book.author, publisher: identifier ? book.publisher : undefined,
    year: book.publicationYear, coverImageUrl: book.coverUrl, description: book.description,
    source: open ? 'Open Library' : 'Google Books',
    sources: [{ url, confidence: identifier ? 0.95 : author ? 0.8 : 0.6,
      note: identifier ? 'Matched title and ISBN.' : 'Work match. Check the author and edition before saving.' }],
  };
}
