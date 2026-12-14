import { render, screen, waitFor } from '@testing-library/react';
import { PipelineHealth } from '@/components/PipelineHealth';
import { api } from '@/lib/api';

jest.mock('@/lib/api', () => ({
  api: { get: jest.fn() },
}));

const payload = {
  windowDays: 14,
  lastSignal: { createdAt: '2026-12-14T08:00:00Z', signal: 'BUY', confidence: 82 },
  silenceHours: 3.5,
  healthy: true,
  daily: [
    { day: '2026-12-14', signals: 6, actionable: 4, max_confidence: 85 },
    { day: '2026-12-13', signals: 0, actionable: 0, max_confidence: null },
  ],
  rejectionsDaily: [{ day: '2026-12-14', n: 9 }],
};

describe('PipelineHealth', () => {
  beforeEach(() => jest.clearAllMocks());

  it('renders daily production and last signal', async () => {
    (api.get as jest.Mock).mockResolvedValue({ data: payload });
    render(<PipelineHealth />);
    await waitFor(() => expect(screen.getByText('Pipeline de signaux')).toBeInTheDocument());
    expect(screen.getByText('Actif')).toBeInTheDocument();
    expect(screen.getByText(/BUY 82%/)).toBeInTheDocument();
    expect(screen.getByText('4/6 · 85%')).toBeInTheDocument();
  });

  it('shows silence badge when unhealthy', async () => {
    (api.get as jest.Mock).mockResolvedValue({
      data: { ...payload, healthy: false, silenceHours: 260, daily: [] },
    });
    render(<PipelineHealth />);
    await waitFor(() => expect(screen.getByText(/Silence 260h/)).toBeInTheDocument());
    expect(screen.getByText(/Aucun signal sur 14 jours/)).toBeInTheDocument();
  });

  it('renders nothing on API error', async () => {
    (api.get as jest.Mock).mockRejectedValue(new Error('down'));
    const { container } = render(<PipelineHealth />);
    await waitFor(() => expect(container.firstChild).toBeNull());
  });

  it('renders nothing on malformed payload', async () => {
    (api.get as jest.Mock).mockResolvedValue({ data: { unexpected: true } });
    const { container } = render(<PipelineHealth />);
    await waitFor(() => expect(container.firstChild).toBeNull());
  });
});
