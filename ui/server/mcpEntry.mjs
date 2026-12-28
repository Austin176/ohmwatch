// SPDX-License-Identifier: AGPL-3.0-only
import { startMcpStdioServer } from '../../src/mcp/server.ts';
import { version } from '../../package.json';

await startMcpStdioServer(version);
