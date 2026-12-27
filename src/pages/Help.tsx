import { Box, Button, Paper, Stack, Typography, useTheme } from '@mui/material';
import { Mail, AccessTime, LocationOn, HeadsetMic, ArrowBack } from '@mui/icons-material';
import { useNavigate } from 'react-router-dom';

// TrackMarg's own customer-support page. Open to every signed-in admin and driver — distinct from
// the internal /support console (that one is password-gated and manages other businesses).
const SUPPORT_EMAIL = 'Trackmarg@gmail.com';
const SUPPORT_HOURS = '24/7, every day';
const SUPPORT_ADDRESS = 'Pune, Maharashtra';

const supportMailto = (subject: string) => `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`;

export default function Help() {
  const theme = useTheme();
  const navigate = useNavigate();

  const row = (icon: React.ReactNode, label: string, value: React.ReactNode) => (
    <Stack direction="row" alignItems="center" spacing={2}>
      <Box sx={{
        width: 40, height: 40, borderRadius: 2, display: 'flex', alignItems: 'center', justifyContent: 'center',
        bgcolor: 'rgba(240,185,11,0.12)', color: '#F0B90B', flexShrink: 0,
      }}>
        {icon}
      </Box>
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>{label}</Typography>
        <Typography variant="body1" sx={{ fontWeight: 600 }}>{value}</Typography>
      </Box>
    </Stack>
  );

  return (
    <Box sx={{ maxWidth: 560, mx: 'auto', px: { xs: 2, sm: 3 }, py: 3 }}>
      <Button startIcon={<ArrowBack />} onClick={() => navigate(-1)} sx={{ mb: 2 }}>Back</Button>

      <Stack direction="row" alignItems="center" spacing={2} sx={{ mb: 3 }}>
        <Box sx={{
          width: 48, height: 48, borderRadius: 2, display: 'flex', alignItems: 'center', justifyContent: 'center',
          bgcolor: 'primary.main', color: 'primary.contrastText',
        }}>
          <HeadsetMic />
        </Box>
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 800 }}>Help &amp; Support</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>We're here 24/7. Write to us any time.</Typography>
        </Box>
      </Stack>

      <Paper elevation={0} sx={{ p: 3, border: `1px solid ${theme.palette.divider}`, mb: 2 }}>
        <Stack spacing={2.5}>
          {row(<Mail fontSize="small" />, 'Email', (
            <a href={supportMailto('Help with TrackMarg')} style={{ color: theme.palette.primary.main, textDecoration: 'underline', wordBreak: 'break-all' }}>
              {SUPPORT_EMAIL}
            </a>
          ))}
          {row(<AccessTime fontSize="small" />, 'Support hours', SUPPORT_HOURS)}
          {row(<LocationOn fontSize="small" />, 'Address', SUPPORT_ADDRESS)}
        </Stack>
        <Button
          variant="contained"
          size="large"
          fullWidth
          href={supportMailto('Help with TrackMarg')}
          sx={{ mt: 3, fontWeight: 700, py: 1.3 }}
        >
          Email Support
        </Button>
      </Paper>

      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        Please write your business name and phone number, and what you need help with. Never send your password or PIN.
      </Typography>
    </Box>
  );
}
