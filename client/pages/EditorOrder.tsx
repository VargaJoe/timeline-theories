import { useState } from 'react';
import { DragDropContext, Draggable, Droppable } from 'react-beautiful-dnd';
import { captureOperationContext } from '../services/sensenet';
import { directEditor, saveEditorOrder, UnconfirmedWrite } from '../services/snEditor';
import { TimelineEntryService, type TimelineEntry } from '../services/timelineEntryService';
import { moveOccurrence } from './moveOccurrence';

interface DropArea {
  innerRef: React.Ref<HTMLDivElement>;
  droppableProps: React.HTMLAttributes<HTMLDivElement>;
  placeholder: React.ReactNode;
}
interface DragItem {
  innerRef: React.Ref<HTMLDivElement>;
  draggableProps: React.HTMLAttributes<HTMLDivElement>;
  dragHandleProps: React.HTMLAttributes<HTMLSpanElement> | null;
}

export function EditorOrder({ name, entries, onSaved, onCancel }: {
  name: string;
  entries: TimelineEntry[];
  onSaved: (rows: TimelineEntry[]) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(entries);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const locked = saving || uncertain;
  const changed = draft.some((item, index) => entries[index].id !== item.id);
  function move(from: number, to: number) {
    if (!locked) setDraft(rows => moveOccurrence(rows, from, to));
  }
  async function save() {
    if (locked || !changed) return;
    const check = captureOperationContext();
    setSaving(true);
    setError('');
    try {
      let rows = draft;
      if (directEditor()) rows = await saveEditorOrder(name, draft);
      else {
        rows = draft.map(item => ({ ...item }));
        await TimelineEntryService.updateEntryPositions(rows);
      }
      check();
      onSaved(rows);
    } catch (reason) {
      setUncertain(reason instanceof UnconfirmedWrite);
      setError(reason instanceof Error ? reason.message : 'Could not save this order.');
      setSaving(false);
    }
  }

  return <section aria-label="Reorder entries">
    <div className="tt-row tt-order-bar">
      <strong>Curated order</strong>
      <button className="tt-button tt-primary" title="Save New Order" disabled={locked || !changed} onClick={save}>
        {saving ? 'Saving…' : 'Save order'}
      </button>
      <button className="tt-button" disabled={saving} onClick={onCancel}>Cancel</button>
    </div>
    <p>Drag a handle or use the arrows. Only the curated order will change.</p>
    {error && <p role="alert">{error}</p>}
    <DragDropContext onDragEnd={(result: { source: { index: number }; destination?: { index: number } | null }) => {
      if (result.destination) move(result.source.index, result.destination.index);
    }}>
      <Droppable droppableId="timeline-entries">{(area: DropArea) =>
        <div ref={area.innerRef} {...area.droppableProps}>
          {draft.map((entry, index) => {
            const title = entry.mediaItem?.DisplayName || entry.displayName;
            return <Draggable key={entry.id} draggableId={entry.id} index={index} isDragDisabled={locked}>
              {(provided: DragItem) => <div ref={provided.innerRef} {...provided.draggableProps} className="tt-move">
                <span {...provided.dragHandleProps} aria-label={'Drag entry ' + (index + 1)} className="tt-grip">
                  <svg width="16" height="22" aria-hidden="true" fill="currentColor">
                    {[5, 11, 17].map(y => <g key={y}><circle cx="5" cy={y} r="2"/><circle cx="11" cy={y} r="2"/></g>)}
                  </svg>
                </span>
                <span className="tt-number">{index + 1}</span>
                <div><strong>{title}</strong>{entry.notes && <small>{entry.notes}</small>}</div>
                {([-1, 1] as const).map(delta => <button key={delta} className="tt-button"
                  aria-label={'Move entry ' + (index + 1) + (delta === -1 ? ' up' : ' down')}
                  disabled={locked || !draft[index + delta]} onClick={() => move(index, index + delta)}>
                  {delta === -1 ? '↑' : '↓'}
                </button>)}
              </div>}
            </Draggable>;
          })}
          {area.placeholder}
        </div>}
      </Droppable>
    </DragDropContext>
  </section>;
}
