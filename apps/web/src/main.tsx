import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeSavedTheme } from './components/ThemeProvider';
import './index.css';
import { App } from './App';

initializeSavedTheme();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
