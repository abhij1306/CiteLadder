import { createRoot } from 'react-dom/client';
import { App } from '@modelcontextprotocol/ext-apps';
import { Analytics } from './analytics';
import { createController } from './controller';
import { appPolicy } from './config';
import './analytics.css';

const app = new App(
  { name: 'CiteLadder analytics', version: appPolicy.version },
  {},
  { autoResize: true },
);
const controller = createController();
const openInBrowser = (url: string) => window.open(url, '_blank', 'noopener,noreferrer');
const openLink = (url: string) => {
  app.openLink({ url }).then(
    (result) => {
      if (result.isError) openInBrowser(url);
    },
    () => openInBrowser(url),
  );
};
const hostContext = (context: Record<string, unknown>) => {
  document.documentElement.dataset.theme = context.theme === 'dark' ? 'dark' : 'light';
};
app.ontoolresult = (result) => {
  if (result.isError) controller.failHostRead();
  else controller.receive(result.structuredContent);
};
app.ontoolinput = (input) =>
  controller.begin(input.arguments, app.getHostContext()?.toolInfo?.tool.name);
app.onhostcontextchanged = (context) => hostContext(context);
app.ontoolcancelled = () => controller.failHostRead();
const root = document.getElementById('root');
if (!root) throw new Error('The MCP app document has no #root element.');
createRoot(root).render(<Analytics controller={controller} openLink={openLink} />);
try {
  await app.connect(undefined, { timeout: appPolicy.requestTimeoutMs });
  hostContext(app.getHostContext() ?? {});
} catch {
  controller.disconnect();
}
