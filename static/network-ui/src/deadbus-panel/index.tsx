import React from 'react';
import { createRoot } from 'react-dom/client';
import '@atlaskit/css-reset';
import '../shared/tokens.css';
import '../shared/controls.css';
import '../shared/diagram/diagram.css';
import './panel.css';
import { enableJiraTheme } from '../shared/theme';
import App from './App';

void enableJiraTheme();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
