import { mount } from './analytics';
import { appPolicy } from './config';
import { createController } from './controller';
import { connectHost, type HostContext, type HostPort } from './host';
import { isRecord } from './read';

const toolName = (context: HostContext) => {
  const info = isRecord(context.toolInfo) ? context.toolInfo.tool : null;
  return isRecord(info) && typeof info.name === 'string' ? info.name : undefined;
};

export function startApp({
  root,
  browse,
  port,
}: Readonly<{ root: HTMLElement; browse: (url: string) => void; port?: HostPort }>) {
  const controller = createController();
  const page = root.ownerDocument.documentElement;
  const connecting = connectHost({
    app: { name: 'CiteLadder analytics', version: appPolicy.version },
    timeoutMs: appPolicy.requestTimeoutMs,
    linkTimeoutMs: appPolicy.linkTimeoutMs,
    browse,
    port,
    events: {
      toolInput: (input, context) => controller.begin(input, toolName(context)),
      toolResult: (result) => {
        if (result.isError) controller.failHostRead();
        else controller.receive(result.structuredContent);
      },
      toolCancelled: () => controller.failHostRead(),
      contextChanged: (context) => {
        page.dataset.theme = context.theme === 'dark' ? 'dark' : 'light';
      },
    },
  });
  mount(root, {
    controller,
    openLink: (url) => {
      connecting.then((host) => host.openLink(url)).catch(() => browse(url));
    },
  });
  return connecting.then(
    () => undefined,
    () => controller.disconnect(),
  );
}
