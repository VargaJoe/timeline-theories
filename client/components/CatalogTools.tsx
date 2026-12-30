import { useState } from 'react';
import { Link } from 'react-router-dom';
import { bulkUpdateEntries, cloneTimeline, readCatalogTags, updateCatalogTags } from '../domain/catalog.mjs';
import { listAdapter } from '../services/listAdapter';
import { nativeSnapshot } from '../services/nativeApi';
import type { TimelineEntry } from '../services/timelineEntryService';
import { timelinesPath } from '../projectPaths';
import { safeName } from '../domain/content.mjs';

type Related = { id: number; label: string; name?: string };
type Props = { timelineId: number; title: string; entries: TimelineEntry[]; refresh: () => void };
const input = { padding: 8, maxWidth: '100%', minWidth: 0, border: '1px solid #8797aa', borderRadius: 6 };
const group = { display: 'flex', flexWrap: 'wrap' as const, gap: 10, alignItems: 'center' };

export function CatalogTools({ timelineId, title, entries, refresh }: Props) {
  const [copyTitle, setCopyTitle] = useState(title + ' (copy)');
  const [short, setShort] = useState(false);
  const [copy, setCopy] = useState('');
  const [related, setRelated] = useState<Related[]>([]);
  const [tags, setTags] = useState('');
  const [legacy, setLegacy] = useState('');
  const [revision, setRevision] = useState('');
  const [link, setLink] = useState('');
  const [selection, setSelection] = useState<number[]>([]);
  const [arc, setArc] = useState('');
  const [optional, setOptional] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setMessage('');
    try { setMessage(await action()); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Check saved items before retrying.'); }
    finally { setBusy(false); }
  }
  async function load() {
    const adapter = listAdapter();
    const row = await adapter.read(timelineId);
    const catalog = readCatalogTags(row.Tags);
    const links = await Promise.all(catalog.links.map(async id => {
      try {
        const target = await adapter.read(id);
        if (target.Type === 'Timeline') return { id, label: String(target.DisplayName), name: target.Name };
      } catch { /* Keep unavailable references until explicitly removed. */ }
      return { id, label: 'Unavailable timeline #' + id };
    }));
    setRevision(row.revision);
    setTags(catalog.tags.join(', '));
    setLegacy(catalog.legacy);
    setRelated(links);
    return '';
  }
  async function addLink() {
    const url = new URL(link, window.location.origin);
    const match = /^\/timelines\/([^/]+)\/?$/.exec(url.pathname);
    if (!match || url.origin !== window.location.origin || url.searchParams.has('with')) throw new Error('Paste a single timeline link from this site.');
    const row = await nativeSnapshot(timelinesPath + '/' + safeName(decodeURIComponent(match[1])), { refresh: true });
    if (row.Type !== 'Timeline' || row.Id === timelineId || related.some(item => item.id === row.Id)) throw new Error('Choose a different timeline.');
    setRelated(current => [...current, { id: row.Id, label: String(row.DisplayName), name: row.Name }]);
    setLink('');
    return 'Save tags and links to keep this change.';
  }
  return <details style={{ margin: '16px 0', padding: 16, background: '#fff', color: '#193453', borderRadius: 10 }}>
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Copy, group and link timelines</summary>
    {message && <p role="status">{message}</p>}
    <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0 }}>
      <h3>Independent copy</h3>
      <p>Reuse the same media with a new order and notes. The copy starts unlisted and inherits the folder permissions.</p>
      <div style={group}>
        <input style={input} aria-label="Copy title" value={copyTitle} onChange={event => setCopyTitle(event.target.value)} />
        <label><input type="checkbox" checked={short} onChange={event => setShort(event.target.checked)} /> Skip optional entries</label>
        <button type="button" disabled={!copyTitle.trim()} onClick={() => void run(async () => {
          const adapter = listAdapter();
          const result = await cloneTimeline(adapter, timelineId, { title: copyTitle, skipOptional: short });
          setCopy((await adapter.read(result.timelineId)).Name);
          return 'Copied ' + result.entryIds.length + ' entries.';
        })}>Create copy</button>
        {copy && <Link to={'/timelines/' + encodeURIComponent(copy)}>Open copy</Link>}
      </div>
      <h3>Tags and related timelines</h3>
      {!revision ? <button type="button" onClick={() => void run(load)}>Load tags and links</button> : <>
        {legacy && <p>Existing tags kept separately · {legacy}</p>}
        <div style={group}>
          <input style={input} placeholder="Tags, comma separated" aria-label="Timeline tags" value={tags} onChange={event => setTags(event.target.value)} />
          <input style={input} placeholder="Timeline link" aria-label="Related timeline link" value={link} onChange={event => setLink(event.target.value)} />
          <button type="button" disabled={!link.trim()} onClick={() => void run(addLink)}>Add link</button>
        </div>
        {related.map(item => <p key={item.id}>
          {item.name ? <Link to={'/timelines/' + encodeURIComponent(item.name)}>{item.label}</Link> : item.label}
          {' '}<button type="button" onClick={() => setRelated(items => items.filter(row => row.id !== item.id))}>Remove link</button>
        </p>)}
        <button type="button" onClick={() => void run(async () => {
          await updateCatalogTags(listAdapter(), timelineId, {
            expectedRevision: revision, tags: tags.split(',').map(value => value.trim()).filter(Boolean), links: related.map(item => item.id),
          });
          await load();
          refresh();
          return 'Tags and links saved.';
        })}>Save tags and links</button>
      </>}
      {!!entries.length && <>
        <h3>Group entries</h3>
        <div style={{ maxHeight: 220, overflowY: 'auto', marginBottom: 10 }}>
          {entries.map((entry, index) => <label key={entry.id} style={{ display: 'block', padding: 6 }}>
            <input type="checkbox" checked={selection.includes(Number(entry.id))} onChange={event => {
              const id = Number(entry.id);
              setSelection(event.target.checked ? [...selection, id] : selection.filter(value => value !== id));
            }} /> {index + 1}. {entry.displayName} {entry.isOptional && ' · Optional'} {entry.arcGroup && ' · ' + entry.arcGroup}
          </label>)}
        </div>
        <div style={group}>
          <input style={input} placeholder="Story arc" aria-label="Story arc" value={arc} onChange={event => setArc(event.target.value)} />
          <select style={input} aria-label="Optional setting" value={optional} onChange={event => setOptional(event.target.value)}>
            <option value="">Keep optional setting</option><option value="yes">Optional</option><option value="no">Required</option>
          </select>
          <button type="button" disabled={!selection.length || (!optional && !arc.trim())} onClick={() => void run(async () => {
            const ids = await bulkUpdateEntries(listAdapter(), timelineId, selection, {
              ...(arc.trim() && { ArcGroup: arc.trim() }), ...(optional && { IsOptional: optional === 'yes' }),
            });
            if (ids.length) refresh();
            return 'Updated ' + ids.length + ' entries.';
          })}>Update selected ({selection.length})</button>
        </div>
      </>}
    </fieldset>
  </details>;
}
