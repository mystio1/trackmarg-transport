import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, FormControl, InputLabel, MenuItem, Paper,
  Select, Stack, Switch, Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  ToggleButton, ToggleButtonGroup, Tooltip, Typography, useTheme,
} from '@mui/material';
import {
  CheckCircle, Error as ErrorIcon, HourglassEmpty, PhoneAndroid, PhoneDisabled, PowerSettingsNew, Refresh, Warning,
} from '@mui/icons-material';
import { useAppContext } from '../context/AppContext';
import type { ReminderActivity, ReminderStatusCode } from '../types';

const AUTO_REFRESH_MS = 30_000;

type FeedFilter = 'all' | 'sms' | 'errors' | 'system';

// Hand-coded Binance palette matches the rest of the app — light-mode friendly too.
const STATUS_STYLE: Record<ReminderStatusCode, { bg: string; fg: string; icon: ReactNode; label: string }> = {
  RUNNING:       { bg: 'rgba(14,203,129,0.12)', fg: '#0ECB81', icon: <CheckCircle />,     label: 'Running' },
  WAITING:       { bg: 'rgba(33,150,243,0.12)', fg: '#2196F3', icon: <HourglassEmpty />,  label: 'Waiting' },
  OFF:           { bg: 'rgba(160,166,178,0.15)', fg: '#A0A6B2', icon: <PowerSettingsNew />, label: 'Off' },
  NO_PHONE:      { bg: 'rgba(160,166,178,0.15)', fg: '#A0A6B2', icon: <PhoneDisabled />,  label: 'No phone' },
  PHONE_OFFLINE: { bg: 'rgba(240,185,11,0.15)',  fg: '#F0B90B', icon: <Warning />,        label: 'Phone offline' },
  ERROR:         { bg: 'rgba(246,70,93,0.12)',   fg: '#F6465D', icon: <ErrorIcon />,      label: 'Error' },
};

// Relative "5 min ago" / "2 h ago" without pulling in another date lib — matches the project's
// existing lightweight approach (see src/utils/reminderTime.ts would have been it, but inlined
// here since this is the only consumer so far).
function relative(iso: string | null): string {
  if (!iso) return '—';
  const d = Date.parse(iso);
  if (Number.isNaN(d)) return '—';
  const diff = Math.max(0, Math.round((Date.now() - d) / 1000));
  if (diff < 45) return 'just now';
  if (diff < 90) return '1 min ago';
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 5400) return '1 h ago';
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  return `${Math.round(diff / 86400)} d ago`;
}

function istClock(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  // IST = UTC + 5:30; format HH:mm by hand.
  const istMin = (d.getUTCHours() * 60 + d.getUTCMinutes() + 330) % 1440;
  return `${String(Math.floor(istMin / 60)).padStart(2, '0')}:${String(istMin % 60).padStart(2, '0')} IST`;
}

const StatCard = ({ label, value, color }: { label: string; value: number | string; color?: string }) => {
  const theme = useTheme();
  return (
    <Paper elevation={0} sx={{ p: 2.5, border: `1px solid ${theme.palette.divider}`, flex: 1, minWidth: 140 }}>
      <Typography variant="caption" sx={{ color: 'text.secondary', textTransform: 'uppercase', fontWeight: 700, letterSpacing: 0.5 }}>
        {label}
      </Typography>
      <Typography variant="h4" sx={{ mt: 0.5, fontWeight: 800, color: color ?? 'text.primary' }}>{value}</Typography>
    </Paper>
  );
};

const ReminderActivityPage = () => {
  const theme = useTheme();
  const { fetchReminderActivity, updateReminderSettings, simulateReminderCheckIn, simulateReminderSendAllDue, reminderDemoMode } = useAppContext();
  const [simulating, setSimulating] = useState<'none' | 'check-in' | 'send'>('none');
  const [simMessage, setSimMessage] = useState<string>('');
  const [data, setData] = useState<ReminderActivity | null>(null);
  const [error, setError] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [togglingMaster, setTogglingMaster] = useState(false);
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('all');

  // Guard against overlapping refreshes from the 30 s timer AND the manual Refresh button.
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const next = await fetchReminderActivity();
      setData(next);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load reminder activity');
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [fetchReminderActivity]);

  useEffect(() => {
    load();
    const id = window.setInterval(load, AUTO_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [load]);

  const handleToggleMaster = async (next: boolean) => {
    setTogglingMaster(true);
    try {
      await updateReminderSettings({ remindersEnabled: next });
      // Push the refresh ahead of the 30 s timer so the banner updates instantly.
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update the master switch');
    } finally {
      setTogglingMaster(false);
    }
  };

  if (loading && !data) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', p: 8 }}>
        <CircularProgress />
      </Box>
    );
  }

  if (!data) {
    return (
      <Box sx={{ p: 3 }}>
        <Alert severity="error" action={<Button size="small" onClick={load}>Retry</Button>}>{error || 'No data'}</Alert>
      </Box>
    );
  }

  const style = STATUS_STYLE[data.status.code];
  const feed = data.feed.filter(row => {
    if (feedFilter === 'all') return true;
    if (feedFilter === 'sms') return row.kind === 'sms';
    if (feedFilter === 'errors') return row.kind === 'sms' && row.log.status === 'FAILED';
    if (feedFilter === 'system') return row.kind === 'event';
    return true;
  });

  return (
    <Box sx={{ p: { xs: 2, sm: 3 }, maxWidth: 1200, mx: 'auto', display: 'flex', flexDirection: 'column', gap: 3 }}>
      {/* Status banner */}
      <Paper elevation={0} sx={{ p: 3, border: `1px solid ${theme.palette.divider}`, bgcolor: style.bg }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
          <Box sx={{ color: style.fg, display: 'flex', fontSize: 40 }}>{style.icon}</Box>
          <Box sx={{ flex: 1, minWidth: 220 }}>
            <Typography variant="overline" sx={{ color: style.fg, fontWeight: 800, letterSpacing: 1 }}>
              {style.label}
            </Typography>
            <Typography variant="h6" sx={{ color: 'text.primary', fontWeight: 700 }}>{data.status.message}</Typography>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              Send window {data.status.window.startIst}–{data.status.window.endIst} IST · {data.status.inWindow ? 'in window' : 'outside window'}
            </Typography>
          </Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Typography variant="body2" sx={{ color: 'text.secondary', fontWeight: 600 }}>Master switch</Typography>
            <Tooltip title={data.status.remindersEnabled ? 'Turn reminders OFF' : 'Turn reminders ON'}>
              <Switch
                checked={data.status.remindersEnabled}
                onChange={e => handleToggleMaster(e.target.checked)}
                disabled={togglingMaster}
              />
            </Tooltip>
            <Tooltip title="Refresh">
              <Button size="small" onClick={load} startIcon={<Refresh />}>Refresh</Button>
            </Tooltip>
          </Box>
        </Box>
      </Paper>

      {error && <Alert severity="warning" onClose={() => setError('')}>{error}</Alert>}

      {/* Stat cards */}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} useFlexGap sx={{ flexWrap: 'wrap' }}>
        <StatCard label="Sent today"       value={data.stats.sentToday} color="#0ECB81" />
        <StatCard label="Failed today"     value={data.stats.failedToday} color={data.stats.failedToday > 0 ? '#F6465D' : undefined} />
        <StatCard label="Due now"          value={data.stats.dueNow} />
        <StatCard label="Due in next 24 h" value={data.stats.dueNext24h} />
        <StatCard label="Customers paused" value={data.stats.customersPaused} />
      </Stack>

      {/* Sender phone card */}
      <Paper elevation={0} sx={{ p: 3, border: `1px solid ${theme.palette.divider}` }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 2 }}>
          <PhoneAndroid sx={{ color: '#F0B90B' }} />
          <Typography variant="h6" sx={{ fontWeight: 700 }}>Sender phone</Typography>
          <Chip
            size="small"
            label={data.phone.online ? 'Online' : 'Offline'}
            sx={{
              ml: 1, fontWeight: 700,
              bgcolor: data.phone.online ? 'rgba(14,203,129,0.12)' : 'rgba(160,166,178,0.15)',
              color: data.phone.online ? '#0ECB81' : '#A0A6B2',
            }}
          />
        </Box>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={3} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Box sx={{ minWidth: 180 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>Phone</Typography>
            <Typography sx={{ fontWeight: 600 }}>{data.phone.name || '—'}</Typography>
          </Box>
          <Box sx={{ minWidth: 140 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>Sending SIM</Typography>
            <Typography sx={{ fontWeight: 600 }}>{data.phone.sim || '—'}</Typography>
          </Box>
          <Box sx={{ minWidth: 140 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>Last check</Typography>
            <Typography sx={{ fontWeight: 600 }}>{relative(data.phone.lastSeen)}</Typography>
          </Box>
          <Box sx={{ minWidth: 180 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>Next check (approx.)</Typography>
            <Typography sx={{ fontWeight: 600 }}>
              {data.phone.nextCheckApproxMinutes > 0 ? `in ~${data.phone.nextCheckApproxMinutes} min` : '—'}
            </Typography>
          </Box>
          <Box sx={{ minWidth: 220 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>Last run</Typography>
            <Typography sx={{ fontWeight: 600 }}>
              {data.phone.lastRunSummary ? `${data.phone.lastRunSummary} (${relative(data.phone.lastRunAt)})` : '—'}
            </Typography>
          </Box>
          <Box sx={{ minWidth: 100 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>App</Typography>
            <Typography sx={{ fontWeight: 600 }}>{data.phone.appVersion || '—'}</Typography>
          </Box>
        </Stack>
        {data.phone.error && (
          <Alert severity="error" sx={{ mt: 2 }}>Phone reports: {data.phone.error}</Alert>
        )}
        {/* Demo-mode simulators — only shown when the app was built with VITE_REMINDER_DEMO=true.
            In production the Activity tab reflects the real gateway + webhook state. */}
        {reminderDemoMode && (
        <Box sx={{ mt: 2, pt: 2, borderTop: `1px dashed ${theme.palette.divider}`, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Typography variant="caption" sx={{ color: 'text.secondary', mr: 1 }}>
            Dev tools (local mode):
          </Typography>
          <Button
            size="small"
            variant="outlined"
            disabled={simulating !== 'none'}
            onClick={async () => {
              setSimulating('check-in');
              setSimMessage('');
              try {
                await simulateReminderCheckIn();
                setSimMessage('Simulated phone check-in.');
                await load();
              } catch (e) {
                setSimMessage(e instanceof Error ? e.message : 'Simulation failed');
              } finally {
                setSimulating('none');
              }
            }}
          >
            {simulating === 'check-in' ? 'Simulating…' : 'Simulate check-in'}
          </Button>
          <Button
            size="small"
            variant="outlined"
            disabled={simulating !== 'none'}
            onClick={async () => {
              setSimulating('send');
              setSimMessage('');
              try {
                const result = await simulateReminderSendAllDue();
                setSimMessage(`Simulated run — ${result.sent} sent, ${result.failed} failed.`);
                await load();
              } catch (e) {
                setSimMessage(e instanceof Error ? e.message : 'Simulation failed');
              } finally {
                setSimulating('none');
              }
            }}
          >
            {simulating === 'send' ? 'Simulating…' : 'Simulate send all due'}
          </Button>
          {simMessage && (
            <Typography variant="caption" sx={{ color: 'text.secondary', ml: 1 }}>{simMessage}</Typography>
          )}
        </Box>
        )}
      </Paper>

      {/* Recent errors table — hidden when empty */}
      {data.errors.length > 0 && (
        <Paper elevation={0} sx={{ p: 3, border: `1px solid ${theme.palette.divider}` }}>
          <Typography variant="h6" sx={{ fontWeight: 700, mb: 2 }}>Recent errors</Typography>
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>When</TableCell>
                  <TableCell>Customer</TableCell>
                  <TableCell>To</TableCell>
                  <TableCell>SIM</TableCell>
                  <TableCell>Error</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.errors.map(e => (
                  <TableRow key={e.id}>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{istClock(e.createdAt)}<br /><Typography variant="caption" sx={{ color: 'text.secondary' }}>{relative(e.createdAt)}</Typography></TableCell>
                    <TableCell>{e.customerName || '—'}</TableCell>
                    <TableCell>{e.toPhone}</TableCell>
                    <TableCell>{e.sender || '—'}</TableCell>
                    <TableCell sx={{ color: '#F6465D' }}>{e.error || '—'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </Paper>
      )}

      {/* Activity feed */}
      <Paper elevation={0} sx={{ p: 3, border: `1px solid ${theme.palette.divider}` }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2, mb: 2 }}>
          <Typography variant="h6" sx={{ fontWeight: 700 }}>Activity</Typography>
          <ToggleButtonGroup
            size="small" exclusive
            value={feedFilter}
            onChange={(_, v: FeedFilter | null) => v && setFeedFilter(v)}
          >
            <ToggleButton value="all">All</ToggleButton>
            <ToggleButton value="sms">SMS</ToggleButton>
            <ToggleButton value="errors">Errors</ToggleButton>
            <ToggleButton value="system">System</ToggleButton>
          </ToggleButtonGroup>
        </Box>
        {feed.length === 0 ? (
          <Typography variant="body2" sx={{ color: 'text.secondary', textAlign: 'center', py: 4 }}>
            No activity yet.
          </Typography>
        ) : (
          <Stack spacing={1}>
            {feed.map(row => (
              row.kind === 'sms' ? (
                <Box key={`sms-${row.log.id}`} sx={{ display: 'flex', gap: 2, p: 1.5, borderLeft: `3px solid ${row.log.status === 'SENT' ? '#0ECB81' : '#F6465D'}`, bgcolor: 'action.hover', borderRadius: 1 }}>
                  <Box sx={{ minWidth: 100, flexShrink: 0 }}>
                    <Typography variant="caption" sx={{ color: 'text.secondary', fontWeight: 700 }}>{istClock(row.log.createdAt)}</Typography>
                    <Typography variant="caption" sx={{ display: 'block', color: 'text.secondary' }}>{relative(row.log.createdAt)}</Typography>
                  </Box>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>
                      {row.log.status === 'SENT' ? 'Sent' : 'Failed'} to {row.log.customerName || row.log.toPhone}
                      {row.log.sender ? <> via {row.log.sender}</> : null}
                    </Typography>
                    <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', wordBreak: 'break-word' }}>
                      {row.log.message}
                    </Typography>
                    {row.log.error && <Typography variant="caption" sx={{ color: '#F6465D' }}>{row.log.error}</Typography>}
                  </Box>
                </Box>
              ) : (
                <Box key={`evt-${row.event.id}`} sx={{ display: 'flex', gap: 2, p: 1.5, borderLeft: `3px solid ${row.event.level === 'ERROR' ? '#F6465D' : row.event.level === 'WARN' ? '#F0B90B' : '#A0A6B2'}`, bgcolor: 'action.hover', borderRadius: 1 }}>
                  <Box sx={{ minWidth: 100, flexShrink: 0 }}>
                    <Typography variant="caption" sx={{ color: 'text.secondary', fontWeight: 700 }}>{istClock(row.event.createdAt)}</Typography>
                    <Typography variant="caption" sx={{ display: 'block', color: 'text.secondary' }}>{relative(row.event.createdAt)}</Typography>
                  </Box>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>
                      {row.event.source} · {row.event.level}
                    </Typography>
                    <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', wordBreak: 'break-word' }}>
                      {row.event.message}
                    </Typography>
                  </Box>
                </Box>
              )
            ))}
          </Stack>
        )}
      </Paper>

      {/* Settings subform (compact) */}
      <ReminderSettingsPanel onAfterSave={load} />
    </Box>
  );
};

// A compact reminder-settings editor embedded on the Activity page itself — nothing fancy, just
// the fields the spec wants (default interval, send window, max/run, template with a live
// preview). Deliberately not duplicated into /settings so there's one source of truth.
const ReminderSettingsPanel = ({ onAfterSave }: { onAfterSave: () => void }) => {
  const theme = useTheme();
  const { fetchReminderSettings, updateReminderSettings } = useAppContext();
  const [defaultIntervalDays, setDefaultIntervalDays] = useState(7);
  const [windowStartMinutes, setWindowStartMinutes] = useState(540);
  const [windowEndMinutes, setWindowEndMinutes] = useState(1200);
  const [maxPerRun, setMaxPerRun] = useState(25);
  const [messageTemplate, setMessageTemplate] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    (async () => {
      const s = await fetchReminderSettings();
      setDefaultIntervalDays(s.defaultIntervalDays);
      setWindowStartMinutes(s.windowStartMinutes);
      setWindowEndMinutes(s.windowEndMinutes);
      setMaxPerRun(s.maxPerRun);
      setMessageTemplate(s.messageTemplate);
    })().catch(() => { /* surfaced at the Activity page level */ });
  }, [fetchReminderSettings]);

  const save = async () => {
    setSaving(true); setMessage(null);
    try {
      await updateReminderSettings({ defaultIntervalDays, windowStartMinutes, windowEndMinutes, maxPerRun, messageTemplate });
      setMessage({ type: 'success', text: 'Settings saved.' });
      onAfterSave();
    } catch (e) {
      setMessage({ type: 'error', text: e instanceof Error ? e.message : 'Could not save' });
    } finally {
      setSaving(false);
    }
  };

  const preview = messageTemplate
    .replace(/\{name\}/g, 'Rajesh')
    .replace(/\{amount\}/g, '12,500')
    .replace(/\{shop\}/g, 'Shivam Transport');

  const minutesToSelect = (value: number) =>
    `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;

  // 30-min slots from 00:00 to 24:00 — plenty for the "send window" UX.
  const slots: { value: number; label: string }[] = [];
  for (let m = 0; m <= 1440; m += 30) {
    slots.push({ value: m, label: minutesToSelect(m) });
  }

  return (
    <Paper elevation={0} sx={{ p: 3, border: `1px solid ${theme.palette.divider}` }}>
      <Typography variant="h6" sx={{ fontWeight: 700, mb: 1 }}>Reminder settings</Typography>
      <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>
        SMS go out from the SIM of whichever phone is logged in to the Android sender app.
      </Typography>
      {message && <Alert severity={message.type} sx={{ mb: 2 }}>{message.text}</Alert>}
      <Stack spacing={2}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
          <FormControl fullWidth size="small">
            <InputLabel>Default interval</InputLabel>
            <Select
              label="Default interval"
              value={defaultIntervalDays}
              onChange={e => setDefaultIntervalDays(Number(e.target.value))}
            >
              {[1, 3, 7, 15, 30].map(d => <MenuItem key={d} value={d}>{d} day{d > 1 ? 's' : ''}</MenuItem>)}
            </Select>
          </FormControl>
          <FormControl fullWidth size="small">
            <InputLabel>Max SMS per run</InputLabel>
            <Select
              label="Max SMS per run"
              value={maxPerRun}
              onChange={e => setMaxPerRun(Number(e.target.value))}
            >
              {[10, 25, 50, 100].map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
            </Select>
          </FormControl>
        </Stack>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
          <FormControl fullWidth size="small">
            <InputLabel>Send window — start (IST)</InputLabel>
            <Select
              label="Send window — start (IST)"
              value={windowStartMinutes}
              onChange={e => setWindowStartMinutes(Number(e.target.value))}
            >
              {slots.filter(s => s.value < 1440).map(s => <MenuItem key={s.value} value={s.value}>{s.label}</MenuItem>)}
            </Select>
          </FormControl>
          <FormControl fullWidth size="small">
            <InputLabel>Send window — end (IST)</InputLabel>
            <Select
              label="Send window — end (IST)"
              value={windowEndMinutes}
              onChange={e => setWindowEndMinutes(Number(e.target.value))}
            >
              {slots.filter(s => s.value > 0).map(s => <MenuItem key={s.value} value={s.value}>{s.label}</MenuItem>)}
            </Select>
          </FormControl>
        </Stack>
        <Box>
          <Typography variant="caption" sx={{ color: 'text.secondary', fontWeight: 700 }}>Message template</Typography>
          <Box
            component="textarea"
            value={messageTemplate}
            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setMessageTemplate(e.target.value)}
            rows={3}
            style={{
              width: '100%', boxSizing: 'border-box', marginTop: 4, padding: 10,
              fontFamily: 'inherit', fontSize: 14, border: `1px solid ${theme.palette.divider}`,
              borderRadius: 6, background: theme.palette.background.default, color: theme.palette.text.primary,
            }}
          />
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            Use <code>{'{name}'}</code>, <code>{'{amount}'}</code>, <code>{'{shop}'}</code>.
          </Typography>
        </Box>
        <Box sx={{ p: 2, bgcolor: 'action.hover', borderRadius: 1 }}>
          <Typography variant="caption" sx={{ color: 'text.secondary', fontWeight: 700 }}>Preview</Typography>
          <Typography sx={{ mt: 0.5, fontFamily: 'monospace' }}>{preview || <em>(empty)</em>}</Typography>
        </Box>
        <Box>
          <Button variant="contained" onClick={save} disabled={saving} sx={{ color: 'primary.contrastText', fontWeight: 800 }}>
            {saving ? 'Saving…' : 'Save settings'}
          </Button>
        </Box>
      </Stack>
    </Paper>
  );
};

export default ReminderActivityPage;
