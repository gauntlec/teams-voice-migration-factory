import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Body1,
  Button,
  Card,
  Divider,
  Field,
  Input,
  MessageBar,
  MessageBarBody,
  Spinner,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { KeyRegular } from '@fluentui/react-icons';
import type { PublicSsoProvider, PublicSsoProviders } from '@tvmf/shared';
import { useAuth } from '../auth';
import { ApiError, api } from '../api';
import { Wordmark } from '../components/Logo';
import { MutedText } from '../components/ui';
import { forgetSsoError, readSsoError } from '../lib/ssoError';
import { browserSupportsKeys, errorCode, keyPromptProblem, readSecondStep } from '../lib/securityKeys';

const providerLabel = (p: PublicSsoProvider) => `Sign in with ${p.name}`;

/** Where to come back to after signing in: the page that asked for sign-in, unless that was the front page. */
function returnToParam(): string {
  const here = `${window.location.pathname}${window.location.search}`;
  return here === '/' || window.location.pathname === '/login' ? '' : `&returnTo=${encodeURIComponent(here)}`;
}

const useLocalStyles = makeStyles({
  gridGap14: { display: "grid", ...shorthands.gap('14px') },
  danger: { color: tokens.colorPaletteRedForeground1 },
  secondStep: { display: 'grid', ...shorthands.gap('6px') },
  switchLink: { justifySelf: 'start' },
});


const useStyles = makeStyles({
  root: {
    display: 'grid',
    placeItems: 'center',
    minHeight: '100vh',
    backgroundColor: tokens.colorNeutralBackground2,
  },
  card: { width: '360px', maxWidth: 'calc(100vw - 32px)', ...shorthands.padding('28px'), ...shorthands.gap('16px') },
  providers: { display: 'grid', ...shorthands.gap('8px') },
  adminLink: { justifySelf: 'start' },
  brand: { color: tokens.colorBrandForeground1 },
});

export function Login() {
  const ls = useLocalStyles();
  const s = useStyles();
  const { login, loginWithKey } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [needMfa, setNeedMfa] = useState(false);
  // The second step can be a security key (when the account has one) or a recovery code, instead of the authenticator code.
  const [keysOffered, setKeysOffered] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ssoError] = useState(readSsoError);
  useEffect(forgetSsoError, []);
  // With single sign-on the password form can be switched off; break-glass administrators reach it from the "Administrator sign-in" link.
  const [showLocal, setShowLocal] = useState(false);
  const providers = useQuery({ queryKey: ['sso-providers'], queryFn: () => api<PublicSsoProviders>('/auth/providers'), retry: false });
  const list = providers.data?.providers ?? [];
  const localPasswords = providers.data?.localPasswords ?? true;
  const formVisible = localPasswords || showLocal;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const outcome = await login(email, password, useRecovery ? undefined : totp || undefined, useRecovery && recoveryCode ? recoveryCode : undefined);
      if (outcome === 'mfa') setNeedMfa(true);
    } catch (err) {
      const second = err instanceof ApiError && err.status === 401 ? readSecondStep(err.body) : null;
      if (second) {
        setNeedMfa(true);
        setKeysOffered(second.securityKeys);
        if (useRecovery) setError('Enter one of your recovery codes.');
      } else if (err instanceof ApiError && errorCode(err.body) === 'recovery_code_incorrect') {
        setError('That recovery code is not right, or it has already been used. Each code works once.');
      } else if (err instanceof ApiError && err.status === 401 && /MFA/i.test(err.message)) {
        setNeedMfa(true);
        setError('That code was incorrect or expired. Check your authenticator and try the current code.');
      } else {
        setError(err instanceof Error ? err.message : 'Sign in failed');
      }
    } finally {
      setBusy(false);
    }
  };

  /** "Use a security key": the key replaces only the code. Whatever goes wrong, the code box stays, so the person can carry on with it. */
  const signInWithKey = async () => {
    setBusy(true);
    setError(null);
    try {
      await loginWithKey(email, password);
    } catch (err) {
      if (err instanceof ApiError) {
        if (errorCode(err.body) === 'key_sign_in_expired') setError('That took too long. Try the key again, or enter the code from your authenticator app.');
        else setError(err.message);
      } else {
        setError(keyPromptProblem(err, false).message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.root}>
      <Card className={s.card}>
        <Wordmark size={24} />
        <Body1>Sign in to continue.</Body1>
        {ssoError && (
          <MessageBar intent="error">
            <MessageBarBody>{ssoError}</MessageBarBody>
          </MessageBar>
        )}
        {providers.isLoading && <Spinner size="tiny" />}
        {list.length > 0 && (
          <div className={s.providers}>
            {list.map((p) => (
              <Button key={p.id} as="a" href={`/api/auth/oidc/login?provider=${encodeURIComponent(p.id)}${returnToParam()}`} appearance={localPasswords || showLocal ? 'secondary' : 'primary'}>
                {providerLabel(p)}
              </Button>
            ))}
          </div>
        )}
        {list.length > 0 && formVisible && <Divider>or sign in with a password</Divider>}
        {!formVisible && !providers.isLoading && (
          <Button appearance="transparent" size="small" className={s.adminLink} onClick={() => setShowLocal(true)}>
            Administrator sign-in
          </Button>
        )}
        {showLocal && !localPasswords && <MutedText size={200}>This is for local administrator accounts only, for when single sign-on is not available.</MutedText>}
        {formVisible && (
          <form onSubmit={submit} className={ls.gridGap14}>
            <Field label="Email" required>
              <Input type="email" value={email} onChange={(_, d) => setEmail(d.value)} autoFocus />
            </Field>
            <Field label="Password" required>
              <Input
                type="password"
                value={password}
                onChange={(_, d) => setPassword(d.value)}
              />
            </Field>
            {needMfa && !useRecovery && (
              <Field label="Authenticator code" hint="6-digit code from your authenticator app" required>
                <Input
                  value={totp}
                  onChange={(_, d) => setTotp(d.value.replace(/\D/g, '').slice(0, 6))}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                />
              </Field>
            )}
            {needMfa && useRecovery && (
              <Field label="Recovery code" hint="One of the codes you saved when you made them, for example ABCDE-FGHJK. Each works once." required>
                <Input value={recoveryCode} onChange={(_, d) => setRecoveryCode(d.value.slice(0, 40))} autoComplete="off" spellCheck={false} />
              </Field>
            )}
            {needMfa && (
              <div className={ls.secondStep}>
                {keysOffered && !useRecovery && browserSupportsKeys() && (
                  <Button appearance="secondary" type="button" icon={<KeyRegular />} disabled={busy} onClick={() => void signInWithKey()}>
                    Use a security key
                  </Button>
                )}
                <Button
                  appearance="transparent"
                  size="small"
                  type="button"
                  className={ls.switchLink}
                  onClick={() => {
                    setUseRecovery((v) => !v);
                    setError(null);
                  }}
                >
                  {useRecovery ? 'Use the code from my authenticator app' : 'Use a recovery code instead'}
                </Button>
              </div>
            )}
            {error && <Body1 className={ls.danger}>{error}</Body1>}
            <Button appearance="primary" type="submit" disabled={busy}>
              {busy ? <Spinner size="tiny" /> : 'Sign in'}
            </Button>
          </form>
        )}
      </Card>
    </div>
  );
}
