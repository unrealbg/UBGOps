import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import DetachedEditorApp from './features/editor/DetachedEditorApp';
import '@ubgops/ui/styles.css';
import './styles/fonts.css';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Detached editor root is missing.');
createRoot(root).render(
  <StrictMode>
    <DetachedEditorApp />
  </StrictMode>,
);
