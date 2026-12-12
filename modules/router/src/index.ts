import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ConduitDefaultRouter from './Router.js';

const peerManifestRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const router = new ConduitDefaultRouter(peerManifestRoot);

// Cleanup runs from module-tools' shared SIGTERM/SIGINT handler, which drains, stops gRPC and exits.
router.registerShutdownHook(() => router.shutdown());
router.start();
