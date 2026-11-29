import ReactDOM from 'react-dom/client';
import '../../styles/globals.css';
import { App } from './App';

// No StrictMode: the RoomSession owns live sockets and peer connections, and StrictMode's
// mount/unmount/mount cycle in development would tear them down.
ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
