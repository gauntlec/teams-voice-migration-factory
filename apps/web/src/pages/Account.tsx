import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Badge,
  Body1,
  Button,
  Card,
  CardHeader,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  MessageBar,
  MessageBarBody,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { DeleteRegular, KeyRegular, ShieldKeyholeRegular } from '@fluentui/react-icons';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import type { AccountSecurity, SecurityKeyInfo } from '@tvmf/shared';
import { ApiError, api } from '../api';
import { useAuth } from '../auth';
import { Dialog } from '../components/AppDialog';
import { Page } from '../components/Page';
import { DangerText, MutedText } from '../components/ui';
import { TableSkeleton } from '../components/states';
import { useNotify } from '../hooks/useNotify';
import { downloadText } from '../lib/download';
import { browserSupportsKeys, keyPromptProblem, recoveryCodesText } from '../lib/securityKeys';

const useStyles = makeStyles({
  card: { ...shorthands.padding('20px'), ...shorthands.gap('12px') },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', ...shorthands.gap('8px') },
  form: { display: 'grid', ...shorthands.gap('12px') },
  codes: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    ...shorthands.gap('6px', '24px'),
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase400,
    ...shorthands.padding('12px'),
    backgroundColor: tokens.colorNeutralBackground3,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
  },
});

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'Never');

/** The password, or a 6-digit code: whichever the person typed. */
const proofFrom = (value: string) => (/^\d{6}$/.test(value.trim()) ? { totp: value.trim() } : { password: value });

/**
 * One field for "prove it is you": the password or a current authenticator code. Used before adding or removing a key and before
 * making recovery codes (docs/SECURITY.md, "Security keys and recovery codes").
 */
function ProofField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Your password, or the 6-digit code from your authenticator app" required>
      <Input type="password" value={value} onChange={(_, d) => onChange(d.value)} autoComplete="current-password" />
    </Field>
  );
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : 'That did not work.');

/** Account > Security: the signed-in person's own second factors. */
export function Account() {
  const s = useStyles();
  const { me } = useAuth();
  const notify = useNotify();
  const qc = useQueryClient();
  const security = useQuery({
    queryKey: ['account-security'],
    queryFn: () => api<AccountSecurity>(`/auth/security?origin=${encodeURIComponent(window.location.origin)}`),
  });
  const data = security.data;
  const refresh = () => qc.invalidateQueries({ queryKey: ['account-security'] });

  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<SecurityKeyInfo | null>(null);
  const [makingCodes, setMakingCodes] = useState(false);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const [suggestCodes, setSuggestCodes] = useState(false);

  const supported = browserSupportsKeys();

  return (
    <Page title="Account and security" subtitle="How you sign in to Voxshift" platform narrow>
      {security.isLoading && <TableSkeleton rows={3} cols={3} label="Loading your sign-in settings" />}
      {security.error && <DangerText>{messageOf(security.error)}</DangerText>}
      {data?.signInMethod === 'sso' && (
        <MessageBar intent="info">
          <MessageBarBody>
            You signed in through {data.ssoProviderName ?? 'single sign-on'}. Your provider asks for the second step, so there is nothing to set up
            here. Security keys and recovery codes are for signing in with a password.
          </MessageBarBody>
        </MessageBar>
      )}
      {data?.signInMethod === 'local' && (
        <>
          <Card className={s.card}>
            <CardHeader header={<Text weight="semibold">Authenticator app</Text>} />
            <Body1>
              {data.totpEnrolled ? 'Set up.' : 'Not set up.'} You enter its 6-digit code after your password. It always works, at any address you
              reach Voxshift on. If you lose your phone, use a recovery code or a security key, or ask an administrator to reset your two-factor.
            </Body1>
          </Card>

          <Card className={s.card}>
            <CardHeader
              header={<Text weight="semibold">Security keys</Text>}
              description={<MutedText size={200}>A key or passkey can be used instead of the authenticator code. You still need your password.</MutedText>}
            />
            {!supported && (
              <MessageBar intent="warning">
                <MessageBarBody>This browser cannot use security keys on this page. Use a current browser, at an https address.</MessageBarBody>
              </MessageBar>
            )}
            {data.addKeyProblem && (
              <MessageBar intent="warning">
                <MessageBarBody>{data.addKeyProblem}</MessageBarBody>
              </MessageBar>
            )}
            {suggestCodes && (
              <MessageBar intent="info">
                <MessageBarBody>Make recovery codes too, below, so you can still get in if you lose the key and your phone.</MessageBarBody>
              </MessageBar>
            )}
            {data.keys.length === 0 ? (
              <MutedText>No security keys yet.</MutedText>
            ) : (
              <Table aria-label="Your security keys" size="small">
                <TableHeader>
                  <TableRow>
                    <TableHeaderCell>Name</TableHeaderCell>
                    <TableHeaderCell>Added</TableHeaderCell>
                    <TableHeaderCell>Last used</TableHeaderCell>
                    <TableHeaderCell>Works at</TableHeaderCell>
                    <TableHeaderCell />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.keys.map((k) => (
                    <TableRow key={k.id}>
                      <TableCell>{k.name}</TableCell>
                      <TableCell>{when(k.createdAt)}</TableCell>
                      <TableCell>{when(k.lastUsedAt)}</TableCell>
                      <TableCell>
                        {k.registeredAt}{' '}
                        {!k.usableHere && (
                          <Badge appearance="tint" color="warning" size="small">
                            Not at this address
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        <Button size="small" appearance="subtle" icon={<DeleteRegular />} onClick={() => setRemoving(k)} aria-label={`Remove ${k.name}`}>
                          Remove
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            <div className={s.row}>
              <Button appearance="primary" icon={<KeyRegular />} disabled={!supported || !data.canAddKeyHere} onClick={() => setAdding(true)}>
                Add a security key
              </Button>
              <MutedText size={200}>Keys work at {data.keyAddress}.</MutedText>
            </div>
          </Card>

          <Card className={s.card}>
            <CardHeader
              header={<Text weight="semibold">Recovery codes</Text>}
              description={<MutedText size={200}>Ten codes for when you have lost your phone or key. Each works once, instead of the code.</MutedText>}
            />
            <Body1>
              {data.recoveryCodes.generatedAt
                ? `${data.recoveryCodes.remaining} of 10 left, made ${when(data.recoveryCodes.generatedAt)}.`
                : 'You have not made any yet.'}
            </Body1>
            {data.recoveryCodes.generatedAt && data.recoveryCodes.remaining <= 3 && (
              <MessageBar intent="warning">
                <MessageBarBody>You are running out of recovery codes. Make a new set.</MessageBarBody>
              </MessageBar>
            )}
            <div className={s.row}>
              <Button icon={<ShieldKeyholeRegular />} onClick={() => setMakingCodes(true)}>
                {data.recoveryCodes.generatedAt ? 'Make new codes' : 'Make recovery codes'}
              </Button>
              {data.recoveryCodes.generatedAt && <MutedText size={200}>Making new codes stops the old ones from working.</MutedText>}
            </div>
          </Card>
        </>
      )}

      {adding && data && (
        <AddKeyDialog
          onClose={() => setAdding(false)}
          onAdded={(name) => {
            setAdding(false);
            notify(`Security key "${name}" added`, { body: 'Next time you sign in, choose "Use a security key" after your password.' });
            if (!data.recoveryCodes.remaining) setSuggestCodes(true);
            void refresh();
          }}
        />
      )}
      {removing && (
        <ProofDialog
          title={`Remove "${removing.name}"?`}
          intro="You will no longer be able to sign in with this key."
          confirm="Remove key"
          run={(proof) => api(`/auth/security-keys/${removing.id}/remove`, { method: 'POST', body: JSON.stringify(proof) })}
          onClose={() => setRemoving(null)}
          onDone={() => {
            notify(`Security key "${removing.name}" removed`);
            setRemoving(null);
            void refresh();
          }}
        />
      )}
      {makingCodes && (
        <ProofDialog
          title="Make recovery codes"
          intro={
            data?.recoveryCodes.generatedAt
              ? 'You get ten new codes, shown once. Your old codes stop working, used or not.'
              : 'You get ten codes, shown once. Save them somewhere safe: a password manager, or printed and put away.'
          }
          confirm="Make codes"
          run={(proof) => api<{ codes: string[] }>('/auth/recovery-codes', { method: 'POST', body: JSON.stringify(proof) })}
          onClose={() => setMakingCodes(false)}
          onDone={(r) => {
            setMakingCodes(false);
            setSuggestCodes(false);
            setNewCodes((r as { codes: string[] }).codes);
            void refresh();
          }}
        />
      )}
      {newCodes && (
        <Dialog open onOpenChange={(_, d) => !d.open && setNewCodes(null)}>
          <DialogSurface>
            <DialogBody>
              <DialogTitle>Your recovery codes</DialogTitle>
              <DialogContent className={s.form}>
                <Body1>This is the only time they are shown. Save them now. Each code works once, instead of the code from your authenticator app.</Body1>
                <div className={s.codes} aria-label="Recovery codes">
                  {newCodes.map((c) => (
                    <span key={c}>{c}</span>
                  ))}
                </div>
              </DialogContent>
              <DialogActions>
                <Button
                  onClick={() => downloadText('voxshift-recovery-codes.txt', recoveryCodesText(newCodes, window.location.origin, me?.email ?? ''), { mime: 'text/plain;charset=utf-8' })}
                >
                  Download
                </Button>
                <Button
                  onClick={() =>
                    void navigator.clipboard.writeText(newCodes.join('\n')).then(
                      () => notify('Codes copied'),
                      () => notify('Could not copy', { intent: 'error', body: 'Select them and copy by hand, or download them.' }),
                    )
                  }
                >
                  Copy
                </Button>
                <Button appearance="primary" onClick={() => setNewCodes(null)}>
                  I have saved them
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </Page>
  );
}

/** Asks for the password or a code, then runs the action. Wrong ones count toward the sign-in lock-out, so it says so plainly. */
function ProofDialog({
  title,
  intro,
  confirm,
  run,
  onClose,
  onDone,
}: {
  title: string;
  intro: string;
  confirm: string;
  run: (proof: { password?: string; totp?: string }) => Promise<unknown>;
  onClose: () => void;
  onDone: (result: unknown) => void;
}) {
  const s = useStyles();
  const [value, setValue] = useState('');
  const go = useMutation({ mutationFn: () => run(proofFrom(value)), onSuccess: onDone });
  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (value) go.mutate();
          }}
        >
          <DialogBody>
            <DialogTitle>{title}</DialogTitle>
            <DialogContent className={s.form}>
              <Body1>{intro}</Body1>
              <ProofField value={value} onChange={setValue} />
              {go.error && <DangerText>{messageOf(go.error)}</DangerText>}
            </DialogContent>
            <DialogActions>
              <Button onClick={onClose}>Cancel</Button>
              <Button appearance="primary" type="submit" disabled={!value || go.isPending}>
                {go.isPending ? <Spinner size="tiny" /> : confirm}
              </Button>
            </DialogActions>
          </DialogBody>
        </form>
      </DialogSurface>
    </Dialog>
  );
}

/** Name the key, prove it is you, then touch the key. */
function AddKeyDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (name: string) => void }) {
  const s = useStyles();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [step, setStep] = useState<'form' | 'touch'>('form');
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    setError(null);
    try {
      const started = await api<{ pendingId: string; options: PublicKeyCredentialCreationOptionsJSON }>('/auth/security-keys/register/start', {
        method: 'POST',
        body: JSON.stringify(proofFrom(value)),
      });
      setStep('touch');
      const { startRegistration } = await import('@simplewebauthn/browser');
      const response = await startRegistration({ optionsJSON: started.options });
      await api('/auth/security-keys/register/finish', { method: 'POST', body: JSON.stringify({ pendingId: started.pendingId, name: name.trim(), response }) });
      onAdded(name.trim());
    } catch (err) {
      setStep('form');
      setError(err instanceof ApiError ? err.message : keyPromptProblem(err, true).message);
    }
  };

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && value && step === 'form') void add();
          }}
        >
          <DialogBody>
            <DialogTitle>Add a security key</DialogTitle>
            <DialogContent className={s.form}>
              {step === 'form' ? (
                <>
                  <Field label="Name" hint='So you can tell your keys apart, for example "Blue YubiKey" or "Work laptop".' required>
                    <Input value={name} maxLength={60} onChange={(_, d) => setName(d.value)} autoFocus />
                  </Field>
                  <ProofField value={value} onChange={setValue} />
                </>
              ) : (
                <div className={s.row}>
                  <Spinner size="tiny" />
                  <Body1>Follow your browser's prompt: insert or touch the key, or confirm on your device.</Body1>
                </div>
              )}
              {error && <DangerText>{error}</DangerText>}
            </DialogContent>
            <DialogActions>
              <Button onClick={onClose}>Cancel</Button>
              <Button appearance="primary" type="submit" disabled={!name.trim() || !value || step !== 'form'}>
                Continue
              </Button>
            </DialogActions>
          </DialogBody>
        </form>
      </DialogSurface>
    </Dialog>
  );
}
