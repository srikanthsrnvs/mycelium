import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const root = createRoot(document.getElementById('root')!);
const Page = /^\/docs(?:\/|$)/.test(location.pathname)
  ? import('./docs/Docs').then(module => module.default)
  : import('./App').then(module => module.App);

Page.then(Component => root.render(<React.StrictMode><Component /></React.StrictMode>));
