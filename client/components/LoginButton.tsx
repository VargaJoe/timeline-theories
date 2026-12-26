import React, { useState } from 'react';
import { setRepositoryAccessToken } from '../services/displayRepository';
import { useSharedAuth } from '../context/useSharedAuth';
import { useAuthType } from '../context/authTypeContext';

console.log('[LoginButton] Component loaded');

/**
 * Unified Login Button Component
 * Uses the unified useSharedAuth hook that works with both SNAuth and IdentityServer
 */
export const LoginButton: React.FC = () => {
  const { authType } = useAuthType();
  console.log('[LoginButton] Component rendering with authType:', authType);
  
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Use shared auth hook
  const auth = useSharedAuth();

  if (!auth || auth.isAuthenticated === undefined) {
    return (
      <button 
        disabled
        style={{ 
          backgroundColor: '#ccc', 
          color: '#999', 
          padding: '8px 16px', 
          border: 'none', 
          borderRadius: '4px', 
          cursor: 'not-allowed'
        }}
      >
        Auth Not Available
      </button>
    );
  }

  const { user, isAuthenticated, login, logout, error } = auth;

  console.log('[LoginButton] Auth state:', {
    authType,
    isAuthenticated,
  });

  // Login handler - unified for both auth types
  const handleLogin = async () => {
    console.log('[LoginButton] Attempting login');
    
    setIsLoggingIn(true);
    setAuthError(null);
    try {
      await login();
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error('[LoginButton] Login failed:', err);
      setAuthError(errorMessage);
      setIsLoggingIn(false);
    }
    // Note: For redirect-based auth (OIDC/SNAuth), page will navigate away on success
  };

  // Logout handler - unified for both auth types
  const handleLogout = async () => {
    console.log('[LoginButton] Logging out');
    setRepositoryAccessToken('');
    
    try {
      await logout();
    } catch (err) {
      console.error('[LoginButton] Logout error:', err);
    }
    
    // Force reload to clear session
    window.location.reload();
  };

  // Logged in state - show user and logout button
  if (isAuthenticated && user) {
    const userName = [user.DisplayName, user.UserName, user.Name, user.name, user.Email, user.email].find((value): value is string => typeof value === 'string' && value.length > 0) || 'User';
    console.log('[LoginButton] Rendering: Logout button for user', userName);
    return (
      <button 
        onClick={handleLogout} 
        style={{ 
          backgroundColor: '#d32f2f', 
          color: 'white', 
          padding: '8px 16px', 
          border: 'none', 
          borderRadius: '4px', 
          cursor: 'pointer',
          fontWeight: 'bold'
        }}
        title="Click to logout"
      >
        Logout ({userName})
      </button>
    );
  }

  // Not logged in - show login button
  console.log('[LoginButton] Rendering: Login button');
  const authTypeLabel = authType || 'Unknown';
  
  return (
    <div>
      {(authError || error) && (
        <div style={{ 
          color: '#d32f2f', 
          marginBottom: '10px', 
          padding: '8px', 
          backgroundColor: '#ffebee', 
          borderRadius: '4px',
          fontSize: '12px'
        }}>
          ❌ {authError || error}
        </div>
      )}
      <button 
        onClick={handleLogin}
        disabled={isLoggingIn}
        style={{ 
          backgroundColor: '#2a4d8f', 
          color: 'white', 
          padding: '8px 16px', 
          border: 'none', 
          borderRadius: '4px', 
          cursor: isLoggingIn ? 'not-allowed' : 'pointer',
          fontWeight: 'bold',
          opacity: isLoggingIn ? 0.6 : 1
        }}
        title={`Redirects to ${authTypeLabel} for login`}
      >
        {isLoggingIn ? `Redirecting to ${authTypeLabel}...` : `Login with ${authTypeLabel}`}
      </button>
    </div>
  );
};
