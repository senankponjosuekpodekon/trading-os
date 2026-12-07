import { render, screen, waitFor } from '@testing-library/react';
import { GateRejections } from '@/components/GateRejections';
import { api } from '@/lib/api';

jest.mock('@/lib/api', () => ({
  api: { get: jest.fn() },
}));

const payload = {
  windowDays: 7,
  byLayer: [
    { layer: 'quality_gate:volume', n: 38, symbols: 4, day: '2026-12-07' },
    { layer: 'quality_gate:session', n: 12, symbols: 2, day: '2026-12-07' },
  ],
  topSymbolLayers: [{ symbol: 'XAU/USD', layer: 'quality_gate:volume', n: 20 }],
  recent: [
    {
      symbol: 'XAU/USD', timeframe: '4h', direction: 'BUY',
      layer: 'quality_gate:volume', reason: 'low volume ratio 0.10',
      strategy_name: 'Gold Specialist', entry_price: 2400.5,
      quality_score: 55, price_source: 'mt5', rejected_at: '2026-12-07T08:00:00Z',
    },
  ],
};

describe('GateRejections', () => {
  beforeEach(() => jest.clearAllMocks());

  it('renders layer totals and recent rejections', async () => {
    (api.get as jest.Mock).mockResolvedValue({ data: payload });
    render(<GateRejections />);
    await waitFor(() => expect(screen.getByText(/signaux neutralis/)).toBeInTheDocument());
    expect(screen.getAllByText('volume').length).toBeGreaterThan(0);
    expect(screen.getByText('session')).toBeInTheDocument();
    expect(screen.getByText('XAU/USD')).toBeInTheDocument();
    expect(screen.getByText('low volume ratio 0.10')).toBeInTheDocument();
    expect(screen.getByText('mt5')).toBeInTheDocument();
  });

  it('renders empty state when no rejections', async () => {
    (api.get as jest.Mock).mockResolvedValue({
      data: { windowDays: 7, byLayer: [], topSymbolLayers: [], recent: [] },
    });
    render(<GateRejections />);
    await waitFor(() =>
      expect(screen.getByText(/Aucun rejet/)).toBeInTheDocument());
  });

  it('renders nothing on API error without crashing', async () => {
    (api.get as jest.Mock).mockRejectedValue(new Error('500'));
    const { container } = render(<GateRejections />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('renders nothing on malformed payload', async () => {
    (api.get as jest.Mock).mockResolvedValue({ data: { unexpected: true } });
    const { container } = render(<GateRejections />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
