import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMaintenance } from './MaintenanceReview';
import { cloneTimeline, readCatalogTags, updateCatalogTags } from '../domain/catalog.mjs';
import { listAdapter } from '../services/listAdapter';
import { nativeSnapshot } from '../services/nativeApi';
import type { TimelineEntry } from '../services/timelineEntryService';
import { timelinesPath } from '../projectPaths';
import { safeName } from '../domain/content.mjs';
import { routeSegment } from '../routeSegment.mjs';
import './editorTools.css';

type Related = { id: number; label: string; name?: string };
type Props = {
  timelineId: number;
  title: string;
  entries: TimelineEntry[];
  refresh: (message: string) => void;
  section?: 'copy' | 'links' | 'bulk';
  selection?: number[];
};

function useAction() {
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function run(label: string, action: () => Promise<string>) {
    if (busy) return;
    setBusy(label);
    setMessage('');
    setError('');
    try { setMessage(await action()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Check saved items before retrying.'); }
    finally { setBusy(''); }
  }

  return {
    busy: !!busy, run,
    feedback: <>
      <div role="status">{busy || message}</div>
      {error && <div role="alert">{error}</div>}
    </>,
  };
}

function IndependentCopy({ timelineId, title }: Props) {
  const [copyTitle, setCopyTitle] = useState(title + ' (copy)');
  const [short, setShort] = useState(false);
  const [copy, setCopy] = useState('');
  const { busy, run, feedback } = useAction();

  async function create() {
    setCopy('');
    const adapter = listAdapter();
    const result = await cloneTimeline(adapter, timelineId, { title: copyTitle, skipOptional: short });
    setCopy((await adapter.read(result.timelineId)).Name);
    return 'Copied ' + result.entryIds.length + ' entries.';
  }

  return <details className="tt-panel tt-tool">
    <summary>Independent copy</summary>
    <p>Reuse the same media with separate notes and ordering. The copy starts unlisted and inherits folder permissions.</p>
    <fieldset disabled={busy} className="tt-row" aria-label="Independent copy">
      <label className="tt-field">Copy title
        <input value={copyTitle} onChange={event => setCopyTitle(event.target.value)} />
      </label>
      <label className="tt-row"><input type="checkbox" checked={short} onChange={event => setShort(event.target.checked)} /> Skip optional entries</label>
      <button type="button" className="tt-button tt-primary" disabled={!copyTitle.trim()} onClick={() => void run('Creating copy…', create)}>Create copy</button>
    </fieldset>
    {feedback}
    {copy && <Link to={'/timelines/' + routeSegment(copy)}>Open copy</Link>}
  </details>;
}

function TagsAndLinks({ timelineId, refresh }: Props) {
  const [related, setRelated] = useState<Related[]>([]);
  const [tags, setTags] = useState('');
  const [legacy, setLegacy] = useState('');
  const [revision, setRevision] = useState('');
  const [link, setLink] = useState('');
  const { busy, run, feedback } = useAction();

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

  async function save() {
    await updateCatalogTags(listAdapter(), timelineId, {
      expectedRevision: revision, tags: tags.split(',').map(value => value.trim()).filter(Boolean), links: related.map(item => item.id),
    });
    refresh('Tags and links saved.');
    return 'Tags and links saved.';
  }

  return <details className="tt-panel tt-tool">
    <summary>Tags and related timelines</summary>
    <fieldset disabled={busy} aria-label="Tags and related timelines">
      {!revision ? <button type="button" className="tt-button" onClick={() => void run('Loading tags and links…', load)}>Load tags and links</button> : <>
        {legacy && <p>Existing tags kept separately · {legacy}</p>}
        <label className="tt-field">Timeline tags
          <input placeholder="Separate tags with commas" value={tags} onChange={event => setTags(event.target.value)} />
        </label>
        <div className="tt-row tt-tool-fields">
          <label className="tt-field">Related timeline link
            <input placeholder="/timelines/…" value={link} onChange={event => setLink(event.target.value)} />
          </label>
          <button type="button" className="tt-button" disabled={!link.trim()} onClick={() => void run('Checking link…', addLink)}>Add link</button>
        </div>
        {related.map(item => <div className="tt-row" key={item.id}>
          {item.name ? <Link to={'/timelines/' + routeSegment(item.name)}>{item.label}</Link> : item.label}
          <button type="button" className="tt-button" aria-label={'Remove link to ' + item.label}
            onClick={() => setRelated(items => items.filter(row => row.id !== item.id))}>Remove link</button>
        </div>)}
        <button type="button" className="tt-button tt-primary" onClick={() => void run('Saving tags and links…', save)}>Save tags and links</button>
      </>}
    </fieldset>
    {feedback}
  </details>;
}

function BulkActions({ timelineId, selection = [], refresh }: Props) {
  const [arc, setArc] = useState('');
  const [optional, setOptional] = useState('');
  const [importance, setImportance] = useState('');
  const [label, setLabel] = useState('');
  const { preview, panel, locked } = useMaintenance(timelineId, refresh);
  const fields = {
    ...(arc.trim() && { ArcGroup: arc.trim() }), ...(optional && { IsOptional: optional === 'yes' }),
    ...(importance && { Importance: importance }), ...(label && { EntryLabel: label }),
  };
  return <div className="tt-tool">
    <fieldset disabled={locked || !selection.length} className="tt-row tt-tool-fields" aria-label="Group selected entries">
      <label className="tt-field">Story arc
        <input placeholder="Keep current arc" value={arc} onChange={event => setArc(event.target.value)} />
      </label>
      <label className="tt-field">Optional setting
        <select value={optional} onChange={event => setOptional(event.target.value)}>
          <option value="">Keep optional setting</option><option value="yes">Optional</option><option value="no">Required</option>
        </select>
      </label>
      <label className="tt-field">Importance
        <select value={importance} onChange={event => setImportance(event.target.value)}>
          <option value="">Keep importance</option>
          <option value="essential">Essential</option><option value="important">Important</option>
          <option value="optional">Optional</option><option value="skipok">OK to skip</option>
        </select>
      </label>
      <label className="tt-field">Entry label
        <select value={label} onChange={event => setLabel(event.target.value)}>
          <option value="">Keep label</option>
          <option value="mainstory">Main story</option><option value="firstappearance">First appearance</option>
          <option value="flashback">Flashback</option><option value="cameo">Cameo</option>
          <option value="reference">Reference</option><option value="other">Other</option>
        </select>
      </label>
      <button type="button" className="tt-button tt-primary" disabled={!Object.keys(fields).length}
        onClick={() => void preview({ kind: 'bulk', entryIds: selection, fields })}>Preview changes ({selection.length})</button>
    </fieldset>
    {panel}
  </div>;
}

export function CatalogTools(props: Props) {
  const { timelineId, section, entries } = props;
  return <>
    {(!section || section === 'links') && <TagsAndLinks key={'links-' + timelineId} {...props} />}
    {(!section || section === 'copy') && <IndependentCopy key={'copy-' + timelineId} {...props} />}
    {(!section || section === 'bulk') && entries.length > 0 && <BulkActions key={'bulk-' + timelineId + '-' + props.selection?.join(',')} {...props} />}
  </>;
}
