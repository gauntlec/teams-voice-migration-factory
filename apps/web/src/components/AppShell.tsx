import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  Avatar,
  Badge,
  Button,
  CounterBadge,
  Dropdown,
  Menu,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Option,
  Text,
  Toaster,
  Tooltip,
  makeStyles,
  shorthands,
  tokens,

  mergeClasses,
} from '@fluentui/react-components';
import {
  ClipboardTaskListLtr24Regular,
  DocumentBulletListMultiple24Regular,
  DocumentFolder24Regular,
  Board24Regular,
  CloudArrowUp24Regular,
  DataBarVertical24Regular,
  Home24Regular,
  People24Regular,
  BuildingMultiple24Regular,
  Location24Regular,
  Mail24Regular,
  History24Regular,
  Lightbulb24Regular,
  Bug24Regular,
  Alert24Regular,
  Eye24Regular,
  HeartPulse24Regular,
  Search24Regular,
  TicketDiagonal24Regular,
  AlertUrgent24Regular,
  BotSparkle24Regular,
  Globe24Regular,
  TaskListSquareLtr24Regular,
  ShieldCheckmark24Regular,
  AlertOn24Regular,
  Navigation24Regular,
  Dismiss24Regular,
} from '@fluentui/react-icons';
import { SSO_PUBLIC_ERRORS, type MaintenanceNoticeView, type Permission, type StaffAccessOverview } from '@tvmf/shared';
import { api } from '../api';
import { useAuth } from '../auth';
import { TOASTER_ID } from '../hooks/useNotify';
import { forgetSsoError, readSsoErrorCode } from '../lib/ssoError';
import { useThemeMode } from '../ThemeMode';
import { ErrorBoundary } from './ErrorBoundary';
import { Wordmark } from './Logo';

const useLocalStyles = makeStyles({
  inlineFlexItemsCenterGap8: { display: "inline-flex", alignItems: "center", ...shorthands.gap('8px') },
  onBrand: { color: tokens.colorNeutralForegroundOnBrand, opacity: 0.7 },
  onBrand2: { color: tokens.colorNeutralForegroundOnBrand, opacity: 0.85 },
  ml6: { marginLeft: '6px' },
  onBrand3: { color: tokens.colorNeutralForegroundOnBrand, opacity: 0.8 },
  styled: { outline: "none" },
  mb16: { marginBottom: '16px' },
});


const useStyles = makeStyles({
  root: { display: 'grid', gridTemplateRows: '48px 1fr', height: '100vh', backgroundColor: tokens.colorNeutralBackground2 },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    ...shorthands.padding('0', '16px'),
    backgroundColor: tokens.colorBrandBackground,
    color: tokens.colorNeutralForegroundOnBrand,
  },
  brand: { fontWeight: tokens.fontWeightSemibold, color: tokens.colorNeutralForegroundOnBrand },
  headerRight: { display: 'flex', alignItems: 'center', ...shorthands.gap('12px') },
  skip: {
    position: 'absolute',
    left: '8px',
    top: '-48px',
    zIndex: 1000,
    ...shorthands.padding('8px', '12px'),
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorBrandForegroundLink,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    boxShadow: tokens.shadow8,
    ':focus': { top: '8px' },
  },
  menuButton: { display: 'none', '@media (max-width: 900px)': { display: 'inline-flex' }, color: tokens.colorNeutralForegroundOnBrand },
  brandRow: { display: 'flex', alignItems: 'center', ...shorthands.gap('8px'), minWidth: 0 },
  hideSmall: { '@media (max-width: 900px)': { display: 'none' } },
  picker: { minWidth: '220px', '@media (max-width: 900px)': { minWidth: '140px', maxWidth: '45vw' } },
  scrim: {
    display: 'none',
    '@media (max-width: 900px)': { display: 'block', position: 'fixed', top: '48px', left: 0, right: 0, bottom: 0, zIndex: 20, backgroundColor: 'rgba(0, 0, 0, 0.4)' },
  },
  body: { display: 'grid', gridTemplateColumns: '224px minmax(0, 1fr)', minHeight: 0, '@media (max-width: 900px)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
  nav: {
    backgroundColor: tokens.colorNeutralBackground1,
    ...shorthands.borderRight('1px', 'solid', tokens.colorNeutralStroke2),
    ...shorthands.padding('8px', '0'),
    overflowY: 'auto',
    // Under 900px the nav is a drawer from the left, over the page, opened by the menu button.
    '@media (max-width: 900px)': {
      position: 'fixed',
      top: '48px',
      bottom: 0,
      left: 0,
      width: '272px',
      zIndex: 30,
      boxShadow: tokens.shadow28,
      transform: 'translateX(-100%)',
      visibility: 'hidden',
      transitionProperty: 'transform, visibility',
      transitionDuration: '200ms',
      transitionTimingFunction: 'ease-out',
    },
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '1ms' },
  },
  navOpen: { '@media (max-width: 900px)': { transform: 'translateX(0)', visibility: 'visible' } },
  navSectionLabel: {
    ...shorthands.padding('12px', '16px', '4px'),
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    textTransform: 'uppercase',
    letterSpacing: '.04em',
  },
  // Sits between navSectionLabel's siblings within Administration - lighter
  // weight and no uppercase, so the section still reads as one "Administration"
  // area at a glance, just split into its actual purposes (tenancy vs.
  // observability vs. feedback) instead of one flat 8-item list.
  navGroupLabel: {
    ...shorthands.padding('10px', '16px', '2px'),
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
  },
  navItem: {
    display: 'flex',
    alignItems: 'center',
    ...shorthands.gap('10px'),
    ...shorthands.padding('8px', '16px'),
    color: tokens.colorNeutralForeground1,
    textDecoration: 'none',
    fontSize: tokens.fontSizeBase300,
    ...shorthands.borderLeft('3px', 'solid', 'transparent'),
  },
  navCount: { marginLeft: 'auto' },
  navItemActive: {
    backgroundColor: tokens.colorNeutralBackground1Selected,
    borderLeftColor: tokens.colorBrandStroke1,
    fontWeight: tokens.fontWeightSemibold,
  },
  content: { minWidth: 0, overflowY: 'auto', ...shorthands.padding('24px', '32px'), '@media (max-width: 900px)': { ...shorthands.padding('16px') } },
});

interface NavDef {
  to: string;
  label: string;
  icon: ReactNode;
  permission?: Permission;
  /** Only shown when the active customer has Managed Services switched on. */
  requiresManagedServices?: boolean;
  /** Only shown when Monitoring is switched on for the active customer (Administration > Customers). */
  requiresMonitoring?: boolean;
  /** Only shown to someone who works across more than one customer (or a Super Admin). */
  requiresMultiCustomer?: boolean;
  /** A count shown on the item (see `navCounts`): what needs attention there. */
  countKey?: 'handoverOverdue';
}

const MIGRATION: NavDef[] = [
  { to: '/', label: 'Home', icon: <Home24Regular /> },
  { to: '/reports', label: 'Reports', icon: <DataBarVertical24Regular /> },
  { to: '/data-collection', label: 'Site Data', icon: <ClipboardTaskListLtr24Regular />, permission: 'discovery:read' },
  { to: '/discovery', label: 'Discovery', icon: <Search24Regular />, permission: 'tenantdiscovery:read' },
  { to: '/build', label: 'Design & Build', icon: <Board24Regular />, permission: 'build:read' },
  { to: '/deployment', label: 'Deployment', icon: <CloudArrowUp24Regular />, permission: 'deployment:read' },
  { to: '/handover', label: 'Service Handover', icon: <DocumentBulletListMultiple24Regular />, permission: 'handover:read', countKey: 'handoverOverdue' },
  { to: '/files', label: 'Files', icon: <DocumentFolder24Regular />, permission: 'files:read' },
];

/** Monitoring: whether the customer's equipment is answering. */
const MONITORING: NavDef[] = [
  { to: '/monitoring/devices', label: 'Devices', icon: <HeartPulse24Regular />, permission: 'monitoring:read', requiresMonitoring: true },
  { to: '/monitoring/watch-list', label: 'Watch list', icon: <Eye24Regular />, permission: 'monitoring:manage', requiresMonitoring: true },
  { to: '/monitoring/alerts', label: 'Alerts', icon: <Alert24Regular />, permission: 'monitoring:manage', requiresMonitoring: true },
];

/** The managed service for the active customer. The whole section is hidden unless that customer has Managed Services switched on. */
const OPERATIONS: NavDef[] = [
  { to: '/incidents', label: 'Incidents', icon: <AlertUrgent24Regular />, permission: 'inc:read', requiresManagedServices: true },
  { to: '/service-requests', label: 'Service Requests', icon: <TicketDiagonal24Regular />, permission: 'sr:read', requiresManagedServices: true },
];

/** Cross-customer views for an MSP's own staff (and Super Admins). */
const MSP_ITEMS: NavDef[] = [
  { to: '/msp/incidents', label: 'Incident console', icon: <AlertOn24Regular />, permission: 'inc:msp' },
  { to: '/msp/service-requests', label: 'Service request admin', icon: <TaskListSquareLtr24Regular />, permission: 'sr:msp' },
  { to: '/msp/reporting', label: 'Customer reporting', icon: <DataBarVertical24Regular />, permission: 'insights:portfolio', requiresMultiCustomer: true },
];

/**
 * Split into sub-groups by purpose rather than one flat 8-item list - tenancy
 * management, platform observability and user feedback are different jobs
 * that happened to share one "Administration" label with no visual
 * separation beyond it.
 */
const ADMIN_GROUPS: { label: string; items: NavDef[] }[] = [
  {
    label: 'Tenancy',
    items: [
      { to: '/admin/users', label: 'Users', icon: <People24Regular />, permission: 'user:read' },
      { to: '/admin/tenants', label: 'Customers', icon: <BuildingMultiple24Regular />, permission: 'tenant:create' },
      { to: '/admin/msps', label: 'MSPs', icon: <BuildingMultiple24Regular />, permission: 'msp:read' },
      { to: '/admin/sites', label: 'Sites', icon: <Location24Regular />, permission: 'discovery:sites:manage' },
      { to: '/admin/agents', label: 'Assistants', icon: <BotSparkle24Regular />, permission: 'agent:manage' },
      { to: '/admin/settings', label: 'Platform settings', icon: <Globe24Regular />, permission: 'platform:operate' },
    ],
  },
  {
    label: 'Observability',
    items: [
      { to: '/admin/release-check', label: 'Release check', icon: <ShieldCheckmark24Regular />, permission: 'platform:operate' },
      { to: '/admin/email', label: 'Email log', icon: <Mail24Regular />, permission: 'audit:read:platform' },
      { to: '/admin/audit', label: 'Platform Audit', icon: <History24Regular />, permission: 'audit:read:platform' },
    ],
  },
  {
    label: 'Feedback',
    items: [
      { to: '/feature-requests', label: 'Feature requests', icon: <Lightbulb24Regular />, permission: 'feature:read' },
      { to: '/bug-reports', label: 'Bug reports', icon: <Bug24Regular />, permission: 'bug:read' },
    ],
  },
];

export function AppShell({ children }: { children: ReactNode }) {
  const ls = useLocalStyles();
  const s = useStyles();
  const navigate = useNavigate();
  const { me, can, activeTenantId, setActiveTenant, logout } = useAuth();
  const { pathname } = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  // A refused or failed single sign-on lands here (not on the sign-in page) when this browser already has a session: say so, once.
  const [ssoError, setSsoError] = useState(readSsoErrorCode);
  useEffect(forgetSsoError, []);
  const { mode, setMode } = useThemeMode();

  // The drawer closes when you go somewhere, and on Escape.
  useEffect(() => setNavOpen(false), [pathname]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setNavOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navOpen]);

  const tenants = me?.tenants ?? [];

  // Keep a valid customer selected whenever the user has any (covers first login,
  // a customer just created this session, and a stale/removed selection).
  useEffect(() => {
    if (tenants.length === 0) return;
    if (!activeTenantId || !tenants.some((t) => t.id === activeTenantId)) {
      setActiveTenant(tenants[0].id);
    }
  }, [tenants, activeTenantId, setActiveTenant]);

  // Maintenance notice banner - staff only (customers have no live sessions to lose).
  const maintenance = useQuery({
    queryKey: ['maintenance'],
    queryFn: () => api<MaintenanceNoticeView | null>('/platform/maintenance'),
    enabled: !!me && me.role !== 'CUSTOMER',
    refetchInterval: 60_000,
  });

  // Service Handover: outstanding actions open longer than the customer's reminder interval (docs/HANDOVER-VIEW.md step 4), staff only.
  const handoverOverdue = useQuery({
    queryKey: ['handover-overdue', activeTenantId],
    queryFn: () => api<{ reminderDays: number; overdue: number }>(`/t/${activeTenantId}/handover/overdue`),
    enabled: !!activeTenantId && can('handover:generate'),
    refetchInterval: 5 * 60_000,
  });
  const navCounts: Record<NonNullable<NavDef['countKey']>, { count: number; label: string }> = {
    handoverOverdue: { count: handoverOverdue.data?.overdue ?? 0, label: `${handoverOverdue.data?.overdue ?? 0} outstanding actions overdue` },
  };

  // Super Admins are told while the email switch is off, so it is not left off by mistake.
  const platformSettings = useQuery({
    queryKey: ['platform-settings'],
    queryFn: () => api<{ emailEnabled: boolean } | null>('/platform/settings'),
    enabled: !!me && can('platform:operate'),
    refetchInterval: 5 * 60_000,
  });

  // Administrators are told while Voxshift staff are waiting for them to approve a sign-in (docs/SSO.md 4.3a).
  const staffAccess = useQuery({
    queryKey: ['sso-access'],
    queryFn: () => api<StaffAccessOverview>('/sso/access'),
    enabled: !!me && can('sso:manage'),
    refetchInterval: 30_000,
  });

  // Which release is running (written at image build, served by the web container); shown at the foot of the account menu.
  const release = useQuery({
    queryKey: ['release'],
    queryFn: async () => {
      const r = await fetch('/version.json', { cache: 'no-store' });
      if (!r.ok) throw new Error('no version');
      return (await r.json()) as { version?: string };
    },
    staleTime: 5 * 60_000,
    retry: false,
  });

  if (!me) return null;

  const activeTenant = tenants.find((t) => t.id === activeTenantId) ?? tenants[0];
  const visibleAdminGroups = ADMIN_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((i) => !i.permission || can(i.permission)),
  })).filter((g) => g.items.length > 0);
  // Staff (ENGINEER/PROJECT_MANAGER) see their own MSP's branding, not the
  // customer tenant's - see BrandTheme.tsx. Switching the customer dropdown
  // below must not change this.
  const logoUrl =
    me.role === 'CUSTOMER'
      ? activeTenant?.branding?.logo
        ? `/api/public/tenants/${activeTenant.id}/logo?v=${activeTenant.branding.logo.version}`
        : null
      : me.mspBranding?.logo
        ? `/api/public/msps/${me.mspId}/logo?v=${me.mspBranding.logo.version}`
        : null;

  const managedServices = tenants.find((t) => t.id === activeTenantId)?.managedServices ?? false;
  const monitoringOn = tenants.find((t) => t.id === activeTenantId)?.monitoring ?? true;
  const multiCustomer = me?.role === 'SUPER_ADMIN' || (me?.tenants.length ?? 0) > 1;
  const navVisible = (i: NavDef) =>
    (!i.permission || can(i.permission)) && (!i.requiresManagedServices || managedServices) && (!i.requiresMonitoring || monitoringOn) && (!i.requiresMultiCustomer || multiCustomer);
  // No Operations heading unless there is something under it (Managed Services on for this customer, and a permission to see it).
  const operationsVisible = OPERATIONS.some(navVisible);
  const renderNav = (items: NavDef[]) =>
    items
      .filter(navVisible)
      .map((i) => (
        <NavLink
          key={i.to}
          to={i.to}
          end={i.to === '/'}
          className={({ isActive }) => `${s.navItem} ${isActive ? s.navItemActive : ''}`}
        >
          {i.icon}
          <span>{i.label}</span>
          {i.countKey && navCounts[i.countKey].count > 0 && (
            <CounterBadge className={s.navCount} count={navCounts[i.countKey].count} size="small" color="danger" aria-label={navCounts[i.countKey].label} title={navCounts[i.countKey].label} />
          )}
        </NavLink>
      ));

  return (
    <div className={s.root}>
      <Toaster toasterId={TOASTER_ID} position="bottom-end" />
      <a href="#main" className={s.skip}>
        Skip to content
      </a>
      <header className={s.header}>
        <div className={s.brandRow}>
          <Button
            className={s.menuButton}
            appearance="transparent"
            icon={navOpen ? <Dismiss24Regular /> : <Navigation24Regular />}
            aria-label={navOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={navOpen}
            aria-controls="app-nav"
            onClick={() => setNavOpen((o) => !o)}
          />
          <Wordmark tone="onDark" size={18} logoUrl={logoUrl} />
          {logoUrl && (
            <span className={mergeClasses(s.hideSmall, ls.inlineFlexItemsCenterGap8)}>
              <Text size={100} className={ls.onBrand}>
                Powered by
              </Text>
              <Wordmark tone="onDark" size={11} />
            </span>
          )}
        </div>
        <div className={s.headerRight}>
          {activeTenant?.siteScoped && (
            <Text size={200} className={mergeClasses(s.hideSmall, ls.onBrand2)}>
              Site contact
            </Text>
          )}
          {activeTenant?.sandbox && (
            <Tooltip content="A test customer: its emails go to whoever triggered them, not to the real recipients." relationship="description">
              <Badge appearance="filled" color="warning" className={s.hideSmall}>
                Test customer
              </Badge>
            </Tooltip>
          )}
          {tenants.length > 0 ? (
            <Dropdown
              appearance="filled-lighter"
              size="small"
              placeholder="Select a customer"
              selectedOptions={activeTenant ? [activeTenant.id] : []}
              value={activeTenant?.name ?? ''}
              onOptionSelect={(_, d) => d.optionValue && setActiveTenant(d.optionValue)}
              className={s.picker}
              aria-label="Active customer"
            >
              {tenants.map((t) => (
                <Option key={t.id} value={t.id} text={t.name}>
                  {t.name}
                  {t.sandbox && (
                    <Badge appearance="tint" color="warning" size="small" className={ls.ml6}>
                      Test customer
                    </Badge>
                  )}
                </Option>
              ))}
            </Dropdown>
          ) : can('tenant:create') ? (
            <Button
              size="small"
              appearance="primary"
              icon={<BuildingMultiple24Regular />}
              onClick={() => navigate('/admin/tenants')}
            >
              Add a customer
            </Button>
          ) : (
            <Text size={200} className={ls.onBrand3}>
              No customers assigned
            </Text>
          )}
          <Menu checkedValues={{ theme: [mode] }} onCheckedValueChange={(_, d) => d.name === 'theme' && d.checkedItems[0] && setMode(d.checkedItems[0] as typeof mode)}>
            <MenuTrigger disableButtonEnhancement>
              <Tooltip content={`${me.displayName} · ${me.role}`} relationship="label">
                <Avatar name={me.displayName} size={28} color="colorful" />
              </Tooltip>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem disabled>{me.email}</MenuItem>
                <MenuItem disabled>Role: {me.role}</MenuItem>
                <MenuItem onClick={() => navigate('/account')}>Account and security</MenuItem>
                <MenuDivider />
                <MenuGroup>
                  <MenuGroupHeader>Appearance</MenuGroupHeader>
                  <MenuItemRadio name="theme" value="system">
                    Match my computer
                  </MenuItemRadio>
                  <MenuItemRadio name="theme" value="light">
                    Light
                  </MenuItemRadio>
                  <MenuItemRadio name="theme" value="dark">
                    Dark
                  </MenuItemRadio>
                </MenuGroup>
                <MenuDivider />
                <MenuItem onClick={() => void logout()}>Sign out</MenuItem>
                {release.data?.version && (
                  <>
                    <MenuDivider />
                    <MenuItem disabled>Voxshift {release.data.version}</MenuItem>
                  </>
                )}
              </MenuList>
            </MenuPopover>
          </Menu>
        </div>
      </header>

      <div className={s.body}>
        {navOpen && <div className={s.scrim} onClick={() => setNavOpen(false)} aria-hidden />}
        <nav id="app-nav" aria-label="Main" className={navOpen ? `${s.nav} ${s.navOpen}` : s.nav}>
          <div className={s.navSectionLabel}>Migration</div>
          {renderNav(MIGRATION)}
          {MONITORING.some(navVisible) && (
            <>
              <div className={s.navSectionLabel}>Monitoring</div>
              {renderNav(MONITORING)}
            </>
          )}
          {operationsVisible && (
            <>
              <div className={s.navSectionLabel}>Operations</div>
              {renderNav(OPERATIONS)}
            </>
          )}
          {MSP_ITEMS.some(navVisible) && (
            <>
              <div className={s.navSectionLabel}>MSP</div>
              {renderNav(MSP_ITEMS)}
            </>
          )}
          {visibleAdminGroups.length > 0 && (
            <>
              <div className={s.navSectionLabel}>Administration</div>
              {visibleAdminGroups.map((g) => (
                <div key={g.label}>
                  <div className={s.navGroupLabel}>{g.label}</div>
                  {renderNav(g.items)}
                </div>
              ))}
            </>
          )}
        </nav>
        <main id="main" tabIndex={-1} className={mergeClasses(s.content, ls.styled)}>
          {ssoError && (
            // The person is signed in already (this page needs a session), so the refused sign-in did not lock them out: say that
            // first. The usual case is email_exists - opened from the hub before an administrator linked the hub identity to the
            // account (bug report "Single Sign On Error").
            <MessageBar layout="multiline" intent="warning" className={ls.mb16}>
              <MessageBarBody>
                <MessageBarTitle>You are signed in, but single sign-on did not work</MessageBarTitle>
                {ssoError === 'email_exists'
                  ? 'You are still signed in to your account here, so you can carry on. Signing in through the hub did not work because your hub sign-in is not linked to this account yet. To open Voxshift from the hub without signing in again, ask an administrator to link them (Users > Link to provider identity).'
                  : `You are still signed in to your account here, so you can carry on. ${SSO_PUBLIC_ERRORS[ssoError]}`}
              </MessageBarBody>
              <MessageBarActions>
                <Button size="small" onClick={() => setSsoError(null)}>
                  Dismiss
                </Button>
              </MessageBarActions>
            </MessageBar>
          )}
          {staffAccess.data && staffAccess.data.pending.length > 0 && (
            <MessageBar layout="multiline" intent="warning" className={ls.mb16}>
              <MessageBarBody>
                <MessageBarTitle>
                  {staffAccess.data.pending.length === 1 ? 'Someone from Voxshift is waiting for you to approve their sign-in' : `${staffAccess.data.pending.length} people from Voxshift are waiting for you to approve their sign-in`}
                </MessageBarTitle>
                {staffAccess.data.pending.map((r) => r.displayName ?? r.email).join(', ')}. <NavLink to="/admin/settings/sso">Review the request</NavLink>
              </MessageBarBody>
            </MessageBar>
          )}
          {platformSettings.data?.emailEnabled === false && (
            <MessageBar intent="warning" className={ls.mb16}>
              <MessageBarBody>
                <MessageBarTitle>Email is switched off</MessageBarTitle>
                No email is being generated or sent by the platform. <NavLink to="/admin/settings">Platform settings</NavLink>
              </MessageBarBody>
            </MessageBar>
          )}
          {maintenance.data && (
            <MessageBar intent={maintenance.data.phase === 'freeze' ? 'warning' : 'info'} className={ls.mb16}>
              <MessageBarBody>
                <MessageBarTitle>
                  {maintenance.data.phase === 'freeze'
                    ? 'Platform update imminent - new deployments, discovery runs and sign-ins are paused'
                    : `Platform update scheduled for ${new Date(maintenance.data.startsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`}
                </MessageBarTitle>
                {maintenance.data.message}
              </MessageBarBody>
            </MessageBar>
          )}
          <ErrorBoundary key={pathname}>{children}</ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
