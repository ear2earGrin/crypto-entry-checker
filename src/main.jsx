import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter, Routes, Route } from 'react-router-dom'
import './index.css'
import './ui/theme.css'
import App from './App.jsx'
import Nav from './components/Nav.jsx'
import Scanner from './pages/Scanner.jsx'
import Backtest from './pages/Backtest.jsx'
import TradeLog from './pages/TradeLog.jsx'
import PaperTrack from './pages/PaperTrack.jsx'
import Scout from './pages/Scout.jsx'
import Levels from './pages/Levels.jsx'
import DayTrade from './pages/DayTrade.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <HashRouter>
      <Nav />
      <Routes>
        <Route path="/" element={<App />} />
        <Route path="/scanner" element={<Scanner />} />
        <Route path="/levels" element={<Levels />} />
        <Route path="/backtest" element={<Backtest />} />
        <Route path="/log" element={<TradeLog />} />
        <Route path="/paper" element={<PaperTrack />} />
        <Route path="/scout" element={<Scout />} />
        <Route path="/daytrade" element={<DayTrade />} />
      </Routes>
    </HashRouter>
  </StrictMode>,
)
