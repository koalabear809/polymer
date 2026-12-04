// Handing a link to the system's browser or mail program.

import { invoke, isTauri, appInfo } from './host.js';
import { message } from './echo.js';
import { PolymerError } from './errors.js';

/** Open a web or mail link in the system's browser / mail program. */
export async function openExternal(url) {
  if (!/^(https?|mailto):/i.test(url)) throw new PolymerError('user-error', `Not opening ${url}`);
  if (!isTauri) { message('%s', url); return; }
  const { platform } = await appInfo();
  const [program, args] = platform === 'windows' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : platform === 'macos' ? ['open', [url]] : ['xdg-open', [url]];
  await invoke('run_process', { options: { program, args } });
  message('Opened %s', url);
}
