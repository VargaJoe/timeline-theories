import { EditorModeProvider } from './context/EditorModeControls';
import { Fragment, lazy, Suspense, useEffect, type ReactNode } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigationType, useParams } from 'react-router-dom';
import { AppProviders } from './AppProviders';
import { TopNavigationBar } from './components/TopNavigationBar';
const PermissionContent = lazy(() => import('./components/PermissionContent').then(module => ({ default: module.PermissionContent })));
import { environment } from './configuration';
import { timelinesPath, mediaLibraryPath } from './projectPaths';
import { useSharedAuth } from './context/useSharedAuth';

function IdentityBoundary({ children }: { children: ReactNode }) {
  const { accessToken, isAuthenticated, user } = useSharedAuth();
  // Remount read pages on identity changes, discarding previous data and async results.
  return <Fragment key={JSON.stringify([accessToken, isAuthenticated, user])}>{children}</Fragment>;
}
function MediaReadRoute() {
  const { id } = useParams();
  return <MediaItemViewPage key={id} />;
}
function EntryCreateRoute() {
  const { timelineId } = useParams();
  const target = timelineId && /^\d+$/.test(timelineId) ? Number(timelineId) : `${timelinesPath}/${timelineId}`;
  return <PermissionContent operations={[{ target, action: 'create', contentType: 'TimelineEntry' }]}><TimelineEntryCreatePage /></PermissionContent>;
}

import { TimelineListPage } from './pages/TimelineListPage.tsx';
import { OidcTokenInjector } from './components/OidcTokenInjector';
const TimelineViewPage = lazy(() => import('./pages/TimelineViewPage').then(m => ({ default: m.TimelineViewPage })));
const TimelineCreatePage = lazy(() => import('./pages/TimelineCreatePage').then(m => ({ default: m.TimelineCreatePage })));
const MediaItemViewPage = lazy(() => import('./pages/MediaItemViewPage').then(m => ({ default: m.MediaItemViewPage })));
const MediaLibraryPage = lazy(() => import('./pages/MediaLibraryPage'));
const MediaItemCreatePage = lazy(() => import('./pages/MediaItemCreatePage'));
const TimelineEntryCreatePage = lazy(() => import('./pages/TimelineEntryCreatePage'));
const AuthCallbackPage = lazy(() => import('./pages/AuthCallbackPage'));

function ScrollToTopOnRouteChange() {
  const location = useLocation();
  const navigationType = useNavigationType();
  useEffect(() => {
    // Only scroll to top on PUSH or REPLACE (not POP/back/forward)
    if (navigationType === 'PUSH' || navigationType === 'REPLACE') {
      window.scrollTo(0, 0);
    }
  }, [location, navigationType]);
  return null;
}

function App() {
  // Ensure browser doesn't interfere with polyfill
  if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
    window.history.scrollRestoration = 'manual';
  }

  return (
    <AppProviders>
      <OidcTokenInjector />
      <BrowserRouter>
        <ScrollToTopOnRouteChange />
        <IdentityBoundary><EditorModeProvider>
        <div style={{ minHeight: '100vh', background: '#f8f9fa' }}>
          <TopNavigationBar />
          {import.meta.env.DEV && <div role="status" style={{ padding: '8px 16px', fontSize: 12, background: environment.writable ? '#e9f5ec' : '#fff0ce', overflowWrap: 'anywhere' }}>
            {environment.mode} · {environment.writable ? 'Writes enabled' : 'Read only'} · Repository: {environment.repositoryUrl} · Auth: {environment.authority}
          </div>}
          <main>
            <Suspense fallback={<p role="status">Loading…</p>}><Routes>
              <Route path="/authentication/callback" element={<AuthCallbackPage />} />
              <Route path="/timelines" element={<TimelineListPage />} />
              <Route path="/timelines/:id" element={<TimelineViewPage />} />
              <Route path="/media-library" element={<MediaLibraryPage />} />
              <Route path="/media-library/:id" element={<MediaReadRoute />} />
              <Route
                path="/media-library/create"
                element={
                  <PermissionContent operations={[{ target: mediaLibraryPath, action: 'create', contentType: 'MediaItem' }]}>
                    <MediaItemCreatePage />
                  </PermissionContent>
                }
              />
              <Route
                path="/create"
                element={
                  <PermissionContent operations={[{ target: timelinesPath, action: 'create', contentType: 'Timeline' }]}>
                    <TimelineCreatePage />
                  </PermissionContent>
                }
              />
              <Route path="/timelines/:timelineId/add-entry" element={<EntryCreateRoute />} />
              <Route path="*" element={<Navigate to="/timelines" />} />
            </Routes></Suspense>
          </main>
        </div>
        </EditorModeProvider></IdentityBoundary>
      </BrowserRouter>
    </AppProviders>
  );
}

export default App;
