import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// the demo copy (no database settings) skips the offline cache so it never mixes with the live app
if ('serviceWorker' in navigator && import.meta.env.PROD && import.meta.env.VITE_SUPABASE_URL) {
  window.addEventListener('load', () => navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {}));
}
