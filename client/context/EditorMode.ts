import { createContext, useContext } from 'react';

export const EditorMode = createContext<{ enabled: boolean; toggle?: () => void }>({ enabled: false });
export function useEditorMode() {
  return useContext(EditorMode).enabled;
}
