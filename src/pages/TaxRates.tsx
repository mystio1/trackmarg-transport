import { useState } from 'react';
import {
  Box, Typography, Paper, Button, Dialog, DialogTitle, DialogContent, DialogActions,
  TextField, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Chip, Switch, useTheme,
  Tooltip, Stack, InputAdornment,
} from '@mui/material';
import { Add, Edit, Delete, Receipt } from '@mui/icons-material';
import { useAppContext } from '../context/AppContext';
import { useToast } from '../components/ToastProvider';
import EmptyState from '../components/EmptyState';
import { ListRowsSkeleton } from '../components/Skeletons';
import type { TaxRate } from '../types';

type EditState = { id: string | null; name: string; percent: string };

const EMPTY_FORM: EditState = { id: null, name: '', percent: '' };

function validate(form: EditState): string | null {
  const name = form.name.trim();
  if (!name) return 'Name is required';
  if (name.length > 50) return 'Name is too long';
  const percent = Number(form.percent);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return 'Percent must be between 0 and 100';
  return null;
}

export default function TaxRates() {
  const theme = useTheme();
  const toast = useToast();
  const { taxRates, isLoading, addTaxRate, updateTaxRate, deleteTaxRate } = useAppContext();

  const [dialog, setDialog] = useState<EditState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const showSkeleton = isLoading && taxRates.length === 0;

  const openCreate = () => setDialog({ ...EMPTY_FORM });
  const openEdit = (tax: TaxRate) => setDialog({ id: tax.id, name: tax.name, percent: String(tax.percent) });
  const close = () => setDialog(null);

  const handleSubmit = async () => {
    if (!dialog) return;
    const error = validate(dialog);
    if (error) { toast.error(error); return; }
    const percent = Math.round(Number(dialog.percent) * 100) / 100;
    setSubmitting(true);
    try {
      if (dialog.id) {
        await updateTaxRate(dialog.id, { name: dialog.name.trim(), percent });
        toast.success('Tax rate updated');
      } else {
        await addTaxRate({ name: dialog.name.trim(), percent });
        toast.success('Tax rate added');
      }
      close();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSubmitting(false);
    }
  };

  const toggleActive = async (tax: TaxRate) => {
    try {
      await updateTaxRate(tax.id, { isActive: !tax.isActive });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update');
    }
  };

  const handleDelete = async (tax: TaxRate) => {
    if (!window.confirm(`Delete "${tax.name}"? Bills already using this tax keep their own copy.`)) return;
    setDeletingId(tax.id);
    try {
      await deleteTaxRate(tax.id);
      toast.success('Tax rate deleted');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <Box sx={{ maxWidth: 900, mx: 'auto', px: { xs: 2, sm: 3 }, py: 3 }}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems={{ sm: 'center' }} justifyContent="space-between" sx={{ mb: 3 }}>
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 700, color: 'text.primary' }}>GST Tax Rates</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.5 }}>
            Presets shown in the GST bill form's rate dropdown. Change or disable them any time — bills already made keep their saved rate.
          </Typography>
        </Box>
        <Button variant="contained" startIcon={<Add />} onClick={openCreate}>Add Tax</Button>
      </Stack>

      <Paper elevation={0} sx={{ bgcolor: 'background.paper', border: `1px solid ${theme.palette.divider}`, overflow: 'hidden' }}>
        {showSkeleton ? (
          <Box sx={{ p: 2 }}><ListRowsSkeleton rows={4} /></Box>
        ) : taxRates.length === 0 ? (
          <EmptyState
            icon={<Receipt sx={{ fontSize: 48, color: 'text.secondary' }} />}
            title="No tax rates yet"
            description='Add your first GST rate (e.g. "GST 18%") so it appears in the bill form dropdown.'
          />
        ) : (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 700 }}>Name</TableCell>
                <TableCell sx={{ fontWeight: 700 }} align="right">Percent</TableCell>
                <TableCell sx={{ fontWeight: 700 }} align="center">Active</TableCell>
                <TableCell sx={{ fontWeight: 700 }} align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {taxRates.map(tax => (
                <TableRow key={tax.id} hover>
                  <TableCell>
                    <Typography variant="body2" sx={{ fontWeight: 500 }}>{tax.name}</Typography>
                  </TableCell>
                  <TableCell align="right">
                    <Chip
                      label={`${tax.percent}%`}
                      size="small"
                      sx={{ fontWeight: 600, bgcolor: tax.percent === 0 ? 'action.hover' : 'primary.main', color: tax.percent === 0 ? 'text.primary' : 'primary.contrastText' }}
                    />
                  </TableCell>
                  <TableCell align="center">
                    <Switch checked={tax.isActive} onChange={() => toggleActive(tax)} size="small" />
                  </TableCell>
                  <TableCell align="right">
                    <Tooltip title="Edit">
                      <IconButton size="small" onClick={() => openEdit(tax)}><Edit fontSize="small" /></IconButton>
                    </Tooltip>
                    <Tooltip title="Delete">
                      <IconButton size="small" onClick={() => handleDelete(tax)} disabled={deletingId === tax.id}>
                        <Delete fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Paper>

      <Dialog open={dialog !== null} onClose={close} fullWidth maxWidth="xs">
        <DialogTitle>{dialog?.id ? 'Edit Tax Rate' : 'Add Tax Rate'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField
              label="Name"
              value={dialog?.name ?? ''}
              onChange={e => setDialog(d => d ? { ...d, name: e.target.value } : d)}
              placeholder="e.g. GST 18%"
              fullWidth
              autoFocus
            />
            <TextField
              label="Percent"
              type="number"
              value={dialog?.percent ?? ''}
              onChange={e => setDialog(d => d ? { ...d, percent: e.target.value } : d)}
              InputProps={{ endAdornment: <InputAdornment position="end">%</InputAdornment> }}
              placeholder="e.g. 18"
              inputProps={{ step: '0.01', min: 0, max: 100 }}
              fullWidth
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close} disabled={submitting}>Cancel</Button>
          <Button onClick={handleSubmit} variant="contained" disabled={submitting}>
            {dialog?.id ? 'Save' : 'Add'}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
