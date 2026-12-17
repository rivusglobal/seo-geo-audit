import { handle } from './src/web.js';
import { workerTransport } from './src/net.js';

export default { fetch: (request) => handle(request, workerTransport()) };
