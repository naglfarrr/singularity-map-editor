// 玩家端独立入口：只挂玩家/观众入口，不 import App/Editor，避免把主持人端代码带进玩家包。
import { createRoot } from 'react-dom/client';
import { RoomEntry } from './components/RoomEntry';
import './styles.css';

createRoot(document.getElementById('root')!).render(<RoomEntry />);
