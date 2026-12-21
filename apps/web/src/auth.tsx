import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { Me, Permission, PlatformFeature } from '@tvmf/shared';
import { can, featureOn, permissionBlocked } from '@tvmf/shared';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { api, auth as apiAuth, tryRefresh } from './api';

type Status = 'loading' | 'anonymous' | 'pwreset' | 'enrol' | 'authenticated';

/** What POST /auth/login (and the security key sign-in) answers when it succeeds. */
type SignInAnswer =
  | { passwordResetRequired: true; accessToken: string }
  | { enrolRequired: true; accessToken: string }
  | { accessToken: string; expiresIn: number };

interface AuthContextValue {
  status: Status;
  me: Me | null;
  activeTenantId: string | null;
  setActiveTenant: (id: string | null) => void;
  login: (
    email: string,
    password: string,
    totp?: string,
    recoveryCode?: string,
  ) => Promise<'ok' | 'enrol' | 'mfa' | 'pwreset'>;
  /**
   * Sign in with a security key instead of the authenticator code: the same email and password, then the browser's key prompt.
   * Throws the browser's error when the prompt is closed or times out (see lib/securityKeys keyPromptProblem), or an ApiError.
   */
  loginWithKey: (email: string, password: string) => Promise<'ok' | 'enrol' | 'pwreset'>;
  /** Set a new password on the forced first-sign-in reset, then move to enrol. */
  changePassword: (newPassword: string) => Promise<void>;
  /** Verify the first TOTP code, adopt the returned session, and finish sign-in. */
  confirmEnrol: (code: string) => Promise<void>;
  logout: () => Promise<void>;
  can: (p: Permission) => boolean;
  /** Is an optional area on for this installation? (Administration > Platform settings > Menus and features.) */
  featureOn: (f: PlatformFeature) => boolean;
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [activeTenantId, setActiveTenantId] = useState<string | null>(
    () => localStorage.getItem('tvmf.tenant'),
  );

  const setActiveTenant = useCallback((id: string | null) => {
    setActiveTenantId(id);
    apiAuth.setActiveTenant(id);
    if (id) localStorage.setItem('tvmf.tenant', id);
    else localStorage.removeItem('tvmf.tenant');
  }, []);

  const loadMe = useCallback(async () => {
    const m = await api<Me>('/auth/me');
    setMe(m);
    setStatus('authenticated');
    // No customer chosen yet, or the chosen one is gone (deleted) or no longer open to this person: pick the first one.
    const current = apiAuth.getActiveTenant();
    if ((!current || !m.tenants.some((t) => t.id === current)) && m.tenants[0]) setActiveTenant(m.tenants[0].id);
  }, [setActiveTenant]);

  useEffect(() => {
    apiAuth.setActiveTenant(activeTenantId);
    apiAuth.onLost(() => {
      setMe(null);
      setStatus('anonymous');
    });
    (async () => {
      const t = await tryRefresh();
      if (!t) return setStatus('anonymous');
      try {
        await loadMe();
      } catch {
        setStatus('anonymous');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Takes on what a sign-in answered: a full session, or a limited one for a new password or first MFA set-up. */
  const adopt = useCallback(
    async (res: SignInAnswer): Promise<'ok' | 'enrol' | 'pwreset'> => {
      apiAuth.setToken(res.accessToken);
      if ('passwordResetRequired' in res) {
        setStatus('pwreset');
        return 'pwreset';
      }
      if ('enrolRequired' in res) {
        setStatus('enrol');
        return 'enrol';
      }
      await loadMe();
      return 'ok';
    },
    [loadMe],
  );

  const login = useCallback<AuthContextValue['login']>(
    async (email, password, totp, recoveryCode) => {
      const res = await api<SignInAnswer>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password, totp, recoveryCode }) });
      return adopt(res);
    },
    [adopt],
  );

  const loginWithKey = useCallback<AuthContextValue['loginWithKey']>(
    async (email, password) => {
      const started = await api<SignInAnswer | { pendingId: string; options: PublicKeyCredentialRequestOptionsJSON }>('/auth/login/key/start', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      if (!('pendingId' in started)) return adopt(started);
      // Loaded only when someone uses a key, so the sign-in page stays small.
      const { startAuthentication } = await import('@simplewebauthn/browser');
      const response = await startAuthentication({ optionsJSON: started.options });
      const res = await api<SignInAnswer>('/auth/login/key/finish', { method: 'POST', body: JSON.stringify({ pendingId: started.pendingId, response }) });
      return adopt(res);
    },
    [adopt],
  );

  const changePassword = useCallback(
    async (newPassword: string) => {
      const res = await api<
        { enrolRequired: true; accessToken: string } | { accessToken: string; expiresIn: number }
      >('/auth/password/change', { method: 'POST', body: JSON.stringify({ newPassword }) });
      apiAuth.setToken(res.accessToken);
      if ('enrolRequired' in res) {
        setStatus('enrol');
        return;
      }
      await loadMe();
    },
    [loadMe],
  );

  const confirmEnrol = useCallback(
    async (code: string) => {
      // Adopt the full-session access token the server hands back on a
      // successful enrolment BEFORE calling /auth/me, otherwise the request
      // still carries the limited "enrol" token and 403s.
      const res = await api<{ accessToken: string; expiresIn: number }>('/auth/totp/confirm', {
        method: 'POST',
        body: JSON.stringify({ totp: code }),
      });
      apiAuth.setToken(res.accessToken);
      await loadMe();
    },
    [loadMe],
  );

  const logout = useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
    } catch {
      /* ignore */
    }
    apiAuth.setToken(null);
    setMe(null);
    setStatus('anonymous');
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      me,
      activeTenantId,
      setActiveTenant,
      login,
      loginWithKey,
      changePassword,
      confirmEnrol,
      logout,
      // A permission that belongs to a switched-off area is treated as not granted, so its menus, pages and fields all disappear together.
      can: (p) => (me ? can(me.role, p) && !permissionBlocked(me.disabledFeatures, p) : false),
      featureOn: (f) => featureOn(me?.disabledFeatures, f),
      refreshMe: loadMe,
    }),
    [status, me, activeTenantId, setActiveTenant, login, loginWithKey, changePassword, confirmEnrol, logout, loadMe],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}
