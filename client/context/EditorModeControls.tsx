import { useContext, useState, type ReactNode } from 'react';
import { EditorMode } from './EditorMode';
import { environment } from '../configuration';
import { useSharedAuth } from './useSharedAuth';


// The provider lives inside IdentityBoundary. Switching accounts closes all
// editor tools. This opt-in controls UI loading, never write authorization.
export function EditorModeProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, accessToken, isLoading } = useSharedAuth();
  const [enabled, setEnabled] = useState(false);
  const available = environment.writable && isAuthenticated && !!accessToken && !isLoading;
  return <EditorMode.Provider value={{ enabled: available && enabled,
    toggle: available ? () => setEnabled(value => !value) : undefined }}>{children}</EditorMode.Provider>;
}



export function EditorModeButton() {
  const { enabled, toggle } = useContext(EditorMode);
  if (!toggle) return null;
  return <button type="button" aria-pressed={enabled} onClick={toggle}
    style={{ background: enabled ? '#fff' : 'transparent', color: enabled ? '#2a4d8f' : 'white',
      border: '1px solid currentColor', padding: '6px 10px', cursor: 'pointer', borderRadius: 6 }}>
    {enabled ? 'View mode' : 'Edit mode'}
  </button>;
}
