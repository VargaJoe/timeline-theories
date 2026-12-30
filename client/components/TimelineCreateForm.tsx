import { routeSegment } from '../routeSegment.mjs';
import React, { useState, useRef } from 'react';
import { NativeCreationIntent } from '../services/nativeApi';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import { useNavigate } from 'react-router-dom';
import { createTimeline } from '../services/timelineService';
import { timelinesPath } from '../projectPaths';
import { TIMELINE_CONTENT_TYPE } from '../contentTypes';
import { assertOperations, captureOperationContext } from '../services/sensenet';
import { usePermissions } from '../hooks/usePermissions';
import { addTimeline, directEditor, UnconfirmedWrite } from '../services/snEditor';

export const TimelineCreateForm: React.FC = () => {
  const [name, setName] = useState('');
  const customName = useRef(false);
  const creation = useRef(new NativeCreationIntent());
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [sortOrder, setSortOrder] = useState<'chronological' | 'release'>('chronological');
  const [timelineType, setTimelineType] = useState<'chronological' | 'publisher-series'>('chronological');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const navigate = useNavigate();

  const operations = [{ target: timelinesPath, action: 'create' as const, contentType: TIMELINE_CONTENT_TYPE }];
  const canCreate = usePermissions(operations);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreate || loading || unconfirmed) return;
    const checkContext = captureOperationContext();
    setError('');
    if (!displayName.trim()) {
      setError('Title is required');
      return;
    }
    if (name.trim().length < 3) {
      setError('Use at least three characters for the URL name.');
      return;
    }
    setLoading(true);
    try {
      if (!directEditor()) {
        await assertOperations(operations);
        checkContext();
      }
      const timeline = directEditor()
        ? { name: (await addTimeline(name, displayName, description, sortOrder, timelineType)).Name }
        : await createTimeline({
            name: name.trim(), displayName: displayName.trim(), description: description.trim() || undefined,
            sortOrder, timelineType,
          }, creation.current);
      checkContext();
      navigate(`/timelines/${routeSegment(timeline.name)}`);
    } catch (err) {
      if (err instanceof UnconfirmedWrite) setUnconfirmed(true);
      setLoading(false);
      setError(err instanceof Error ? err.message : 'Failed to create timeline');
    }
  };

  return <form className="tt-panel tt-stack" onSubmit={handleSubmit}>
    <label className="tt-field">Title
      <input value={displayName} onChange={event => {
        const value = event.target.value;
        setDisplayName(value);
        if (!customName.current) setName(value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, ''));
      }} placeholder="Enter timeline title..." required />
    </label>
    <label className="tt-field">URL name
      <input value={name} onChange={event => { customName.current = true; setName(event.target.value); }}
        placeholder="Enter timeline url slug..." required minLength={3} />
      <small>/timelines/{name || '…'}</small>
    </label>
    <div className="tt-fields">
      <label className="tt-field">Sort order
        <select value={sortOrder} onChange={event => setSortOrder(event.target.value === 'release' ? 'release' : 'chronological')}>
          <option value="chronological">Chronological</option>
          <option value="release">Release order</option>
        </select>
      </label>
      <label className="tt-field">Timeline type
        <select value={timelineType} onChange={event => setTimelineType(event.target.value === 'publisher-series' ? 'publisher-series' : 'chronological')}>
          <option value="chronological">Chronological</option>
          <option value="publisher-series">Publisher series</option>
        </select>
      </label>
    </div>
    <div className="tt-field">Description
      <ReactQuill value={description} onChange={setDescription} theme="snow" />
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="tt-row">
      <button className="tt-button tt-primary" type="submit" disabled={loading || unconfirmed || !canCreate}>
        {loading ? 'Creating timeline…' : 'Create Timeline'}
      </button>
      <button className="tt-button" type="button" disabled={loading} onClick={() => navigate('/timelines')}>Cancel</button>
    </div>
  </form>;
};
