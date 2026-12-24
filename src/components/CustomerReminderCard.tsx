import { useEffect, useState } from 'react';
import {
  Alert, Box, Button, FormControl, FormControlLabel, InputLabel, MenuItem, Paper,
  Select, Stack, Switch, TextField, Typography, useTheme,
} from '@mui/material';
import { NotificationsActive, Sms } from '@mui/icons-material';
import { useAppContext } from '../context/AppContext';
import type { Customer } from '../types';

// Compact reminder-prefs panel shown on CustomerDetails. One card per customer, carries:
// - reminderEnabled master toggle for THIS customer
// - "opted out" soft flag (same effect as disabled, but user-communication reason — kept
//   distinct so a future export / activity view can tell the difference)
// - interval: Default (null) / 1 / 3 / 7 / 15 / 30 / custom
// - last sent / next sent summary
// - "Remind now" button
// - server-reported errors surfaced as an Alert
//
// Everything mutates through AppContext.updateCustomerReminder / remindCustomerNow, which
// resync the local customers list — so the surrounding CustomerDetails page picks up the
// change without an extra fetch.

const INTERVAL_PRESETS = [1, 3, 7, 15, 30] as const;

type Mode = 'default' | 'preset' | 'custom';

function relative(iso?: string | null): string {
  if (!iso) return 'Never';
  const d = Date.parse(iso);
  if (Number.isNaN(d)) return 'Never';
  const diff = Math.round((Date.now() - d) / 1000);
  if (diff < 0) {
    // Future — "in 3 days"
    const ahead = -diff;
    if (ahead < 3600) return `in ${Math.max(1, Math.round(ahead / 60))} min`;
    if (ahead < 86400) return `in ${Math.max(1, Math.round(ahead / 3600))} h`;
    return `in ${Math.max(1, Math.round(ahead / 86400))} d`;
  }
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  return `${Math.round(diff / 86400)} d ago`;
}

export default function CustomerReminderCard({ customer }: { customer: Customer }) {
  const theme = useTheme();
  const { updateCustomerReminder, remindCustomerNow } = useAppContext();

  const initialMode: Mode = customer.intervalDays == null
    ? 'default'
    : INTERVAL_PRESETS.includes(customer.intervalDays as 1 | 3 | 7 | 15 | 30)
      ? 'preset'
      : 'custom';
  const [mode, setMode] = useState<Mode>(initialMode);
  const [presetValue, setPresetValue] = useState<number>(customer.intervalDays ?? 7);
  const [customValue, setCustomValue] = useState<number>(customer.intervalDays ?? 7);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Re-sync when the customer prop updates (e.g. SSE picks up changes from another tab).
  useEffect(() => {
    if (customer.intervalDays == null) setMode('default');
    else if (INTERVAL_PRESETS.includes(customer.intervalDays as 1 | 3 | 7 | 15 | 30)) {
      setMode('preset');
      setPresetValue(customer.intervalDays);
    } else {
      setMode('custom');
      setCustomValue(customer.intervalDays);
    }
  }, [customer.intervalDays]);

  const persist = async (patch: Parameters<typeof updateCustomerReminder>[1]) => {
    setSaving(true); setError('');
    try {
      await updateCustomerReminder(customer.id, patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  const handleModeChange = async (next: Mode) => {
    setMode(next);
    if (next === 'default') {
      await persist({ useDefaultInterval: true });
    } else if (next === 'preset') {
      await persist({ intervalDays: presetValue });
    } else {
      // Only persist custom when the user types a value — leave untouched here.
    }
  };

  const handleRemindNow = async () => {
    setSaving(true); setError('');
    try {
      await remindCustomerNow(customer.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not queue the reminder');
    } finally {
      setSaving(false);
    }
  };

  const reminderOn = customer.reminderEnabled !== false && customer.optedOut !== true;

  return (
    <Paper elevation={0} sx={{ p: 2.5, border: `1px solid ${theme.palette.divider}`, borderRadius: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
        <Sms sx={{ color: '#F0B90B' }} />
        <Typography variant="h6" sx={{ fontWeight: 700 }}>SMS Payment Reminders</Typography>
      </Box>
      <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>
        Automatic reminders go out from the business's sender phone (see the Reminder Activity tab).
      </Typography>

      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}

      <Stack spacing={2}>
        <FormControlLabel
          control={
            <Switch
              checked={reminderOn}
              disabled={saving}
              onChange={e => persist({ reminderEnabled: e.target.checked, optedOut: false })}
            />
          }
          label={reminderOn ? 'Reminders enabled for this customer' : 'Reminders paused for this customer'}
        />

        <FormControlLabel
          control={
            <Switch
              size="small"
              checked={customer.optedOut === true}
              disabled={saving}
              onChange={e => persist({ optedOut: e.target.checked })}
            />
          }
          label={<Typography variant="body2">Customer opted out of SMS (stops reminders even if enabled)</Typography>}
        />

        <FormControl size="small" fullWidth disabled={!reminderOn || saving}>
          <InputLabel>Reminder interval</InputLabel>
          <Select
            label="Reminder interval"
            value={mode === 'default' ? 'default' : mode === 'custom' ? 'custom' : String(presetValue)}
            onChange={e => {
              const v = e.target.value;
              if (v === 'default') { void handleModeChange('default'); return; }
              if (v === 'custom') { void handleModeChange('custom'); return; }
              const n = Number(v);
              setPresetValue(n);
              void persist({ intervalDays: n });
            }}
          >
            <MenuItem value="default">Default (business setting)</MenuItem>
            {INTERVAL_PRESETS.map(d => <MenuItem key={d} value={String(d)}>{`Every ${d} day${d > 1 ? 's' : ''}`}</MenuItem>)}
            <MenuItem value="custom">Custom…</MenuItem>
          </Select>
        </FormControl>

        {mode === 'custom' && (
          <TextField
            label="Custom interval (days)"
            type="number"
            size="small"
            value={customValue}
            disabled={!reminderOn || saving}
            onChange={e => setCustomValue(Number(e.target.value))}
            onBlur={() => {
              if (customValue > 0 && customValue !== customer.intervalDays) {
                void persist({ intervalDays: customValue });
              }
            }}
            inputProps={{ min: 1 }}
            fullWidth
          />
        )}

        <Box sx={{ display: 'flex', gap: 3, flexWrap: 'wrap' }}>
          <Box>
            <Typography variant="caption" sx={{ color: 'text.secondary', fontWeight: 700 }}>Last sent</Typography>
            <Typography variant="body2">{relative(customer.lastRemindedAt)}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ color: 'text.secondary', fontWeight: 700 }}>Next reminder</Typography>
            <Typography variant="body2">{reminderOn ? relative(customer.nextRemindedAt) : 'Off'}</Typography>
          </Box>
        </Box>

        <Box>
          <Button
            variant="contained"
            startIcon={<NotificationsActive />}
            onClick={handleRemindNow}
            disabled={saving || !reminderOn}
            sx={{ color: 'primary.contrastText', fontWeight: 700 }}
          >
            Remind now
          </Button>
        </Box>
      </Stack>
    </Paper>
  );
}
