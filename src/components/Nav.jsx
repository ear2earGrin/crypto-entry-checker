import { Link, useLocation } from 'react-router-dom';

const NAV_LINKS = [
  { to: '/', label: 'CHECKER' },
  { to: '/scanner', label: 'SCANNER' },
  { to: '/levels', label: 'LEVELS' },
  { to: '/backtest', label: 'BACKTEST' },
  { to: '/log', label: 'TRADE LOG' },
  { to: '/paper', label: 'PAPER' },
  { to: '/scout', label: 'SCOUT' },
  { to: '/daytrade', label: 'DAY TRADE' },
];

export default function Nav() {
  const { pathname } = useLocation();

  return (
    <nav style={{
      position: 'sticky',
      top: 0,
      zIndex: 100,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: '6px 12px',
      padding: '8px 16px',
      minHeight: '52px',
      boxSizing: 'border-box',
      // Dark navy so the bar sits between pm-brief's header (#05080F) and the
      // slate pages (src/ui/theme.css) instead of reading as a grey stripe.
      background: '#0A0E1A',
      borderBottom: '1px solid #1d2731',
    }}>
      <span style={{
        fontFamily: 'monospace',
        fontSize: '13px',
        fontWeight: 700,
        letterSpacing: '0.15em',
        color: '#2cff9c',
      }}>
        CRYPTO SYSTEM v2.0
      </span>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
        {NAV_LINKS.map(({ to, label }) => {
          const active = to === '/' ? pathname === '/' : pathname.startsWith(to);
          return (
            <Link
              key={to}
              to={to}
              style={{
                fontFamily: 'monospace',
                fontSize: '11px',
                fontWeight: 600,
                letterSpacing: '0.12em',
                padding: '6px 14px',
                borderRadius: '4px',
                textDecoration: 'none',
                color: active ? '#111' : '#888',
                background: active ? '#2cff9c' : 'transparent',
                transition: 'all 0.15s',
              }}
            >
              {label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
