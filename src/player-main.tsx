// 玩家端独立入口：只挂玩家/观众界面，不 import App/Editor，避免把主持人端代码带进玩家包。
import { createRoot } from 'react-dom/client';
import { PlayerView } from './components/PlayerView';
import { SpectatorView } from './components/SpectatorView';
import './styles.css';

const spectate = new URLSearchParams(location.search).get('spectate') === '1';
createRoot(document.getElementById('root')!).render(spectate ? <SpectatorView /> : <PlayerView />);
