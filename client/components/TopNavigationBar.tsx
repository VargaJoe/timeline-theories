import { Link, NavLink } from 'react-router-dom';
import { LoginButton } from './LoginButton';
import { siteConfig } from '../configuration';
import { EditorModeButton } from '../context/EditorModeControls';
import './catalog.css';
import '../pages/reader.css';
import '../pages/mediaDetail.css';

export function TopNavigationBar() {
  return <header className="tt-header">
    <div className="tt-bar">
      <Link to="/timelines" className="tt-brand">
        <img src="/timeline-mark.svg" width="38" height="38" alt="" />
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
