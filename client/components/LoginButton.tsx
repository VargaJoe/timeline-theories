import { useState } from 'react';
import { setRepositoryAccessToken } from '../services/displayRepository';
import { useSharedAuth } from '../context/useSharedAuth';
import { useAuthType } from '../context/authTypeContext';

export function LoginButton() {
  const { authType } = useAuthType();
  const { user, isAuthenticated, login, logout, error } = useSharedAuth();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');

  async function signIn() {
    setPending(true);
    setFailure('');
    try {
      await login();
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason));
      setPending(false);
    }
  }

  async function signOut() {
    setRepositoryAccessToken('');
    try {
      await logout();
    } catch (reason) {
      console.error('Logout failed', reason);
    } finally {
      window.location.reload();
    }
  }

  if (isAuthenticated && user) {
    const name = [user.DisplayName, user.UserName, user.Name, user.name, user.preferred_username, user.Email, user.email]
      .find((value): value is string => typeof value === 'string' && value.length > 0) || 'User';
    return <button type="button" className="tt-button tt-logout" onClick={signOut} title={name}>
      Logout <span>({name})</span>
    </button>;
  }
  return <>
    {(failure || error) && <span className="tt-auth-error" role="alert">{failure || error}</span>}
    <button type="button" className="tt-button" onClick={signIn} disabled={pending || isAuthenticated === undefined}
      aria-label={pending ? 'Redirecting' : `Login with ${authType}`}>
      {pending ? 'Redirecting…' : 'Login'}
    </button>
  </>;
}
