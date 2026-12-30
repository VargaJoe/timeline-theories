import { Link, NavLink } from 'react-router-dom';
import { LoginButton } from './LoginButton';
import { siteConfig } from '../configuration';
import { EditorModeButton } from '../context/EditorModeControls';
import './catalog.css';

export function TopNavigationBar() {
  return <header className="tt-header">
    <div className="tt-bar">
      <Link to="/timelines" className="tt-brand">
        <svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="2.8" aria-hidden="true">
          <path d="M2 23h6l6-14h9l-6 14h13" />
          <circle cx="5" cy="9" r="2" /><circle cx="27" cy="9" r="2" />
        </svg>
        {siteConfig.siteTitle}
      </Link>
      <nav aria-label="Main">
        <NavLink to="/timelines">Timelines</NavLink>
        <NavLink to="/media-library">Media Library</NavLink>
      </nav>
      <div className="tt-account">
        <EditorModeButton />
        <LoginButton />
      </div>
    </div>
  </header>;
}
