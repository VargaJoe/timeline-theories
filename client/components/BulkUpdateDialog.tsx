import { useEffect, useRef, useState } from 'react';
import { MediaUpdateService, type BulkUpdateProgress, type MediaUpdateResult, type UpdateOptions, type MetadataSelection } from '../services/mediaUpdateService';
import { DEFAULT_MEDIA_SOURCES, MEDIA_SOURCES } from '../domain/media-sources.mjs';
import { usePermissions } from '../hooks/usePermissions';

const sourceNames = { omdb: 'OMDb', tmdb: 'TMDB', wikidata: 'Wikidata', tvmaze: 'TVmaze', trakt: 'Trakt (optional)' };
const fieldNames: Record<string, string> = {
  DisplayName: 'Title', PublicationYear: 'Publication year', ReleaseDate: 'Release date',
};

const choices = [
  ['updateTitles', 'Title, release details and book credits'],
  ['updateDescriptions', 'Description'],
  ['updateCoverImages', 'Cover'],
  ['onlyMissing', 'Fill empty fields only'],
] as const;

export function BulkUpdateDialog({ mediaItems, isOpen, onClose, onUpdateComplete }: {
  mediaItems: MetadataSelection[]; isOpen: boolean; onClose: () => void; onUpdateComplete: (count: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [options, setOptions] = useState<UpdateOptions & { coverImageMode: 'url' | 'binary' }>({
    updateTitles: true, updateDescriptions: true, updateCoverImages: true, onlyMissing: true,
    preferredSources: [...DEFAULT_MEDIA_SOURCES], bookSources: ['openlibrary'], coverImageMode: 'url',
  });
  const [rows, setRows] = useState<MediaUpdateResult[]>();
  const [selected, setSelected] = useState<number[]>([]);
  const [progress, setProgress] = useState<BulkUpdateProgress>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<number>();
  const approved = rows?.filter(row => row.hasChanges && selected.includes(row.mediaItem.Id)) ?? [];
  const canSave = usePermissions(approved.flatMap(row => [
    { target: row.mediaItem.Id, action: 'update' as const },
    ...(row.binaryCoverUrl ? [{ target: row.mediaItem.Id, action: 'upload' as const }] : []),
  ]));
  useEffect(() => {
    const node = dialog.current;
    if (!node || !isOpen) return;
    node.showModal();
    return () => node.close();
  }, [isOpen]);

  function close() {
    if (busy) return;
    onClose();
    if (saved) onUpdateComplete(saved);
  }

  async function run(apply: boolean) {
    if (busy || (apply && (!canSave || !approved.length))) return;
    setError('');
    setProgress(undefined);
    setBusy(apply ? 'Saving' : 'Searching');
    try {
      if (apply) {
        const results = await MediaUpdateService.applyApprovedUpdates(approved, setProgress);
        setSaved(results.filter(row => !row.error).length);
        setRows(results);
      } else {
        const results = await MediaUpdateService.processBulkUpdate(mediaItems, options, setProgress);
        setRows(results);
        setSelected([]);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Check saved media before trying again.');
      if (apply) setSelected([]);
    } finally { setBusy(''); }
  }

  if (!isOpen) return null;
  return <dialog ref={dialog} className="tt-panel tt-entry-dialog tt-tool tt-lookup" aria-labelledby="lookup-heading"
    onCancel={event => { event.preventDefault(); close(); }}>
    <h2 id="lookup-heading">Update shared media</h2>
    <p>{mediaItems.length} selected · Changes appear in every timeline using these works.</p>
    {!rows && <fieldset className="tt-stack" disabled={!!busy}>
      {choices.map(([key, label]) => <label key={key}>
        <input type="checkbox" checked={options[key]} onChange={() => setOptions({ ...options, [key]: !options[key] })} /> {label}
      </label>)}
      {!options.onlyMissing && <strong>Selected proposals can replace existing metadata.</strong>}
      {options.updateCoverImages && <label className="tt-row">Cover storage
        <select value={options.coverImageMode} onChange={e => setOptions({ ...options, coverImageMode: e.target.value === 'url' ? 'url' : 'binary' })}>
          <option value="url">External URL</option><option value="binary">Save a copy</option>
        </select>
      </label>}
      <details>
        <summary>Film and TV sources</summary>
        <div className="tt-row">{MEDIA_SOURCES.map(source => <label key={source}>
          <input type="checkbox" checked={options.preferredSources.includes(source)}
            onChange={e => setOptions({ ...options, preferredSources: e.target.checked
              ? [...options.preferredSources, source] : options.preferredSources.filter(s => s !== source) })} /> {sourceNames[source]}
        </label>)}</div>
        <p>Series data from <a href="https://www.tvmaze.com/" target="_blank" rel="noreferrer">TVmaze</a> is available under <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA</a>.</p>
      </details>
      <label className="tt-row">Books
        <select value={options.bookSources?.[0]} onChange={e => setOptions({ ...options, bookSources: [e.target.value === 'googlebooks' ? 'googlebooks' : 'openlibrary'] })}>
          <option value="openlibrary">Open Library</option><option value="googlebooks">Google Books</option>
        </select>
      </label>
      <p>Search sends titles and matching details to the selected services. Review sources and image rights before saving.</p>
    </fieldset>}
    {rows && saved === undefined && <>
      <p>Choose the proposals to save. Check the title, year and edition first.</p>
      {rows.map(({ mediaItem: item, proposal, binaryCoverUrl, error, updateData }) =>
        <article className="tt-proposal" key={item.Id}>
          {proposal ? <>
            <label><input type="checkbox" disabled={!!busy} checked={selected.includes(item.Id)}
              onChange={e => setSelected(e.target.checked ? [...selected, item.Id] : selected.filter(id => id !== item.Id))} />
              <strong> {item.DisplayName}</strong> · #{item.Id}
            </label>
            {Object.entries(proposal.fields).map(([field, value]) => {
              const old = item[field as keyof typeof item];
              if (field === 'CoverImageUrl') {
                const url = binaryCoverUrl || String(value);
                return <div key={field} className="tt-row">
                  {updateData?.coverImageUrl && <img src={updateData.coverImageUrl} alt="Proposed cover" width="92"
                    referrerPolicy="no-referrer" onError={event => { event.currentTarget.hidden = true; }} />}
                  <p><b>{binaryCoverUrl ? 'Save a copy' : 'Link cover'}</b><br />
                    {typeof old === 'string' && /^https?:\/\//i.test(old) && <><a href={old} target="_blank" rel="noreferrer">Current cover</a> → </>}
                    <a href={url} target="_blank" rel="noreferrer">View proposed cover</a>
                  </p>
                </div>;
              }
              const before = field === 'ReleaseDate' && String(old).startsWith('0001-01-01') ? '' : old;
              return <p key={field}><b>{fieldNames[field] || field}</b> {before ? String(before) + ' → ' : ''}{String(value)}</p>;
            })}
            {proposal.sources.map(src => <p key={src.url}>
              <a href={src.url} target="_blank" rel="noreferrer">{new URL(src.url).hostname}</a> · {src.note}
            </p>)}
          </> : <p>{item.DisplayName} · {error || 'No changes needed.'}</p>}
        </article>)}
    </>}
    {saved !== undefined && <>
      <strong>Updated {saved} {saved === 1 ? 'work' : 'works'}.</strong>
      {rows?.filter(row => row.error).map(row => <p key={row.mediaItem.Id} role="alert">{row.mediaItem.DisplayName} · {row.error}</p>)}
    </>}
    {busy && <p role="status">{busy}… {progress && [progress.current, '/', progress.total, ' ', progress.currentItem]}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="tt-row tt-dialog-footer">
      <button className="tt-button" disabled={!!busy} onClick={close}>{saved !== undefined ? 'Done' : 'Cancel'}</button>
      {saved === undefined && (rows ? <>
        <button className="tt-button" disabled={!!busy} onClick={() => { setRows(undefined); setError(''); }}>Back</button>
        <button className="tt-button tt-primary" disabled={!!busy || !canSave || !approved.length} onClick={() => void run(true)}>Save selected ({approved.length})</button>
      </> : <button className="tt-button tt-primary" disabled={!!busy || !options.preferredSources.length ||
          !(options.updateTitles || options.updateDescriptions || options.updateCoverImages)} onClick={() => void run(false)}>Preview metadata</button>)}
    </div>
  </dialog>;
}
