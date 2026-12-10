import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initPortalI18n } from './translations/i18n';
import './index.css';
import App from './App.tsx';

void initPortalI18n()
  .catch(() => {})
  .finally(() => {
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <App />
      </StrictMode>
    );
  });
