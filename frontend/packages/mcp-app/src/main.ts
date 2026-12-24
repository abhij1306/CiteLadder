import { startApp } from './app';
import './analytics.css';

const root = document.getElementById('root');
if (!root) throw new Error('The MCP app document has no #root element.');
await startApp({ root, browse: (url) => window.open(url, '_blank', 'noopener,noreferrer') });
